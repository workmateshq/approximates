// Peer-to-peer networking for Approximates. No game server is needed:
// - The host's browser runs the authoritative GameRoom from engine.js and registers the PeerJS
//   id `approximates-v1-<ROOMCODE>`, so the 4-letter room code is all mates need to connect.
// - Joiners open a WebRTC data channel to the host and only send input; the host streams state back.
// - Link rooms (e.g. /approximates/mate): the first visitor hosts, later visitors join. If the host leaves,
//   the remaining players hand hosting to the next player, so the room lives while anyone is in it.
// - Clock sync: every turn is scheduled in the host's clock, so joiners keep estimating the offset
//   between their clock and the host's (NTP-style pings, keeping the lowest round trip). net.hostNow()
//   is the host's clock as seen from this browser.
// The API mirrors the Socket.IO calls client.js used: net.on(event, fn) and net.emit(event, ...args, ack).
// When peer to peer is blocked (VPNs, company networks), mates get in through Workmates' relay instead
// (relay.js): the host's room is on both, and a guest who can't reach the host directly tries the relay.
(function () {
  const PEER_PREFIX = 'approximates-v1-';
  const CONNECT_TIMEOUT_MS = 12000;
  // Once the matchmaking server's answered, how long to wait for the room's host before moving on.
  const HOST_TIMEOUT_MS = 12000;
  // With Workmates' relay to fall back on, how long to give the PeerJS server before going by the relay.
  const QUICK_TIMEOUT_MS = 6000;
  const HOST_RETRIES = 1; // a fresh attempt before giving up on a host: first tries sometimes just miss
  const GIVE_UP_MS = 60000;   // the longest anyone's left on "Connecting..."
  const SERVER_UNREACHABLE =
    "Couldn't reach the PeerJS matchmaking server. A work network, VPN or ad blocker may be blocking it.";
  const HOST_UNREACHABLE =
    "Found the room but couldn't connect to the host. A firewall or VPN may be blocking peer-to-peer connections.";
  const ENTER_ROOM_DEADLINE_MS = 45000; // a crashed host's ID can stay reserved on the PeerJS server for a while
  const HANDOVER_STAGGER_MS = 1500;
  // A link room whose host can't be reached (a crashed or frozen tab still holding the name, or a host
  // on a network nobody can connect to) would block the name. Instead everyone falls through, in the
  // same order, to backup rooms NAME_2, NAME_3... ('_' can't appear in typed room names, so these never
  // clash with a real room). Players still see the room as NAME.
  const MAX_ROOM_SLOTS = 4;
  const slotCode = (code, slot) => (slot > 1 ? `${code}_${slot}` : code);
  const splitSlot = (peerCode) => {
    const m = /^(.*)_(\d+)$/.exec(peerCode);
    return m ? [m[1], Number(m[2])] : [peerCode, 1];
  };
  const ROOM_NAME_RE = /^[A-Z0-9](?:[A-Z0-9-]{0,14}[A-Z0-9])$/;

  // ICE servers: STUN from a few providers (so one being blocked or slow doesn't stop direct connections),
  // plus TURN relays from config.js when configured. Four URLs at most; more slows down discovery.
  const STUN = [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
    { urls: 'stun:stun.cloudflare.com:3478' },
    { urls: 'stun:global.stun.twilio.com:3478' },
  ];
  let iceServersPromise = null;
  let iceServersAt = 0;
  const ICE_REFRESH_MS = 60 * 60 * 1000; // TURN logins last 6 hours: fetch fresh ones once these are an hour old
  function getIceServers() {
    if (iceServersPromise && Date.now() - iceServersAt < ICE_REFRESH_MS) return iceServersPromise;
    iceServersAt = Date.now();
    iceServersPromise = (async () => {
      const stun = STUN;
      // (config.js's own, else Workmates' /mates-turn, which answers [] until its TURN server is set up)
      const url = (window.APPROXIMATES_CONFIG || {}).turnCredentialsUrl || (window.MatesRelay && window.MatesRelay.turnUrl());
      if (!url) return stun;
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 5000);
        const res = await fetch(url, { signal: controller.signal });
        clearTimeout(timer);
        const relays = await res.json();
        return Array.isArray(relays) ? [...stun, ...relays] : stun;
      } catch (err) {
        console.warn('Relay (TURN) credentials unavailable; using direct connections only.', err);
        return stun;
      }
    })();
    return iceServersPromise;
  }
  let iceServers = null;
  const peerOptions = () => ({ debug: 0, config: { iceServers: iceServers || STUN, iceCandidatePoolSize: 4 } });

  // A monotonic wall clock in ms: comparable between browsers (both near Unix time) and never jumps back.
  const localNow = () => performance.timeOrigin + performance.now();
  const SYNC_BURST = 6;
  const SYNC_BURST_MS = 150;
  const SYNC_EVERY_MS = 4000;
  const SYNC_SAMPLES = 10;

  function normaliseRoomName(name) {
    const upper = String(name || '').trim().toUpperCase();
    return ROOM_NAME_RE.test(upper) ? upper : null;
  }
  const { GameRoom, generateRoomCode } = window.ApproximatesEngine;

  // Browsers throttle timers in background tabs to ~1/s; a worker timer keeps the host's game loop at full speed.
  function createTicker() {
    try {
      const src = 'let t=null;onmessage=(e)=>{clearInterval(t);if(e.data>0)t=setInterval(()=>postMessage(0),e.data);};';
      const worker = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
      let callback = null;
      worker.onmessage = () => callback && callback();
      return {
        setInterval(fn, ms) { callback = fn; worker.postMessage(ms); return 1; },
        clearInterval() { callback = null; worker.postMessage(0); },
        stop() { worker.terminate(); },
      };
    } catch {
      return {
        setInterval: (fn, ms) => setInterval(fn, ms),
        clearInterval: (id) => clearInterval(id),
        stop() {},
      };
    }
  }

  // PeerJS's JSON channel refuses messages over ~16 KB, and the reveal (and each submit) carries headshots, so big
  // messages travel in pieces and are put back together on arrival.
  const CHUNK_CHARS = 5000;
  let chunkSeq = 0;
  function sendMsg(conn, msg) {
    const text = JSON.stringify(msg);
    if (text.length <= CHUNK_CHARS) return conn.send(msg);
    const id = `${Math.random().toString(36).slice(2, 8)}${(chunkSeq += 1)}`;
    const n = Math.ceil(text.length / CHUNK_CHARS);
    for (let i = 0; i < n; i++) conn.send({ chunk: id, i, n, part: text.slice(i * CHUNK_CHARS, (i + 1) * CHUNK_CHARS) });
  }
  // Per connection: returns the message once it's whole (null while pieces are still arriving).
  function makeUnchunker() {
    const pending = new Map();
    return (msg) => {
      if (!msg || typeof msg !== 'object' || msg.chunk === undefined) return msg;
      const { chunk, i, n, part } = msg;
      if (typeof part !== 'string' || !(n > 0 && n <= 1000) || !(i >= 0 && i < n)) return null;
      let e = pending.get(chunk);
      if (!e) {
        if (pending.size > 20) pending.clear();
        e = { got: 0, parts: new Array(n) };
        pending.set(chunk, e);
      }
      if (e.parts[i] === undefined) {
        e.parts[i] = part;
        e.got += 1;
      }
      if (e.got < n) return null;
      pending.delete(chunk);
      try { return JSON.parse(e.parts.join('')); } catch { return null; }
    };
  }

  function createNet() {
    const handlers = {};
    let mode = null; // 'host' | 'client' | null
    let peer = null;
    let room = null;
    let ticker = null;
    let hostConn = null;
    let relayHost = null; // host only: its room on Workmates' relay
    let epoch = 0;        // bumped by teardown(), so a relay answer for an older attempt is dropped
    let localId = null;
    let lastLobby = null; // client only: latest lobby, used to decide who takes over hosting
    let clockOffset = 0; // host clock minus ours (0 when we're the host)
    let syncSamples = [];
    let syncTimer = null;
    // Each create/join/enter bumps this; an older attempt that's still running (its timer, retries,
    // backup rooms) stops as soon as it sees it's been replaced, and its answer is never delivered.
    let attempt = 0;
    let myName = ''; // the name this player picked, sent when creating, joining or entering a room
    const conns = new Map(); // host only: playerId -> DataConnection

    function dispatch(ev, data) {
      (handlers[ev] || []).forEach((fn) => fn(data));
    }

    function teardown() {
      const old = { peer, room, ticker, hostConn, relayHost, conns: [...conns.values()] };
      epoch++;
      mode = null;
      peer = null;
      room = null;
      ticker = null;
      hostConn = null;
      relayHost = null;
      localId = null;
      lastLobby = null;
      clearTimeout(syncTimer);
      syncTimer = null;
      syncSamples = [];
      conns.clear();
      if (old.room) old.room.destroy();
      if (old.ticker) old.ticker.stop();
      old.conns.forEach((c) => c.close());
      if (old.hostConn) old.hostConn.close();
      if (old.peer) old.peer.destroy();
      if (old.relayHost) old.relayHost.stop();
    }

    // ---------- Host ----------

    // The host's own view gets a copy so the UI never mutates engine state.
    function deliverLocal(ev, data) {
      dispatch(ev, typeof structuredClone === 'function' ? structuredClone(data) : JSON.parse(JSON.stringify(data)));
    }

    function hostSend(id, ev, data) {
      if (id === localId) return deliverLocal(ev, data);
      const conn = conns.get(id);
      if (conn && conn.open) sendMsg(conn, { ev, data });
    }

    function hostBroadcast(ev, data) {
      deliverLocal(ev, data);
      conns.forEach((conn) => { if (conn.open) sendMsg(conn, { ev, data }); });
    }

    function acceptConnection(conn) {
      const unchunk = makeUnchunker();
      conn.on('data', (raw) => {
        const msg = unchunk(raw);
        if (!room || !msg || typeof msg !== 'object') return;
        const id = conn.peer;
        if (msg.ev === 'joinRoom') {
          const res = room.join(id, typeof msg.name === 'string' ? msg.name : undefined);
          sendMsg(conn, { ack: msg.ack, res: res.ok ? { ok: true, ...res.payload } : res });
          if (res.ok) {
            conns.set(id, conn);
            room.announceJoin(id);
          } else {
            setTimeout(() => conn.close(), 500);
          }
          return;
        }
        if (!conns.has(id)) return;
        const args = Array.isArray(msg.args) ? msg.args : [];
        if (msg.ev === 'ping') conn.send({ pong: { t: args[0], h: localNow() } });
        else if (msg.ev === 'startGame') room.start(id, args[0]);
        else if (msg.ev === 'input') room.input(id, args[0]);
        else if (msg.ev === 'leaveRoom') conn.close();
      });
      conn.on('close', () => {
        if (conns.get(conn.peer) !== conn) return;
        conns.delete(conn.peer);
        if (room) room.leave(conn.peer);
      });
      conn.on('error', (err) => console.warn('Player connection error', err));
    }

    function createRoom(ack, attempt = 0, fixedCode = null, preferredName) {
      teardown();
      const code = fixedCode || generateRoomCode();
      dispatch('status', fixedCode ? 'Opening the room...' : 'Connecting to the matchmaking server...');
      // The relay first: it says whether the code is free even when the PeerJS server can't be reached.
      const my = epoch;
      const relayReady = window.MatesRelay ? window.MatesRelay.openHost(PEER_PREFIX + code, acceptConnection) : Promise.resolve(null);
      relayReady.then((relay) => {
        if (my !== epoch) {
          if (relay && relay.stop) relay.stop();
          return;
        }
        if (relay === 'taken') return roomTaken();
        relayHost = relay;
        openPeer();
      });

      function roomTaken() {
        if (fixedCode) {
          teardown();
          return ack({ ok: false, taken: true, error: 'That room is busy. Try again in a moment.' });
        }
        if (attempt < 5) return createRoom(ack, attempt + 1, null, preferredName);
        teardown();
        ack({ ok: false, error: "Couldn't find a free room code. Try again." });
      }

      function openPeer() {
        const p = new Peer(PEER_PREFIX + code, peerOptions());
        peer = p;
        const timer = setTimeout(() => {
          if (peer !== p || mode === 'host') return;
          serverDown();
        }, relayHost ? QUICK_TIMEOUT_MS : CONNECT_TIMEOUT_MS);
        // Can't reach the PeerJS server: host on the relay alone, if it's there.
        const serverDown = () => {
          clearTimeout(timer);
          if (!relayHost) {
            teardown();
            return ack({ ok: false, error: SERVER_UNREACHABLE });
          }
          peer = null;
          p.destroy();
          hostOpen(PEER_PREFIX + code, true);
        };

        const hostOpen = (id, relayOnly) => {
          clearTimeout(timer);
          mode = 'host';
          localId = id;
          clockOffset = 0;
          ticker = createTicker();
          room = new GameRoom(splitSlot(code)[0], {
            broadcast: hostBroadcast,
            send: hostSend,
            setInterval: ticker.setInterval,
            clearInterval: ticker.clearInterval,
            now: localNow,
          });
          const res = room.join(localId, preferredName);
          ack({ ok: true, ...res.payload });
          room.announceJoin(localId);
        };
        p.on('open', (id) => { if (peer === p) hostOpen(id, false); });
        p.on('connection', acceptConnection);
        // Losing the signalling server doesn't drop existing players; reconnect so new mates can still join.
        p.on('disconnected', () => { if (peer === p && !p.destroyed) p.reconnect(); });
        p.on('error', (err) => {
          if (peer !== p) return;
          if (mode === 'host') return console.warn('PeerJS error', err);
          clearTimeout(timer);
          if (err.type === 'unavailable-id') return roomTaken();
          if (['network', 'server-error', 'socket-error', 'socket-closed'].includes(err.type)) return serverDown();
          teardown();
          ack({ ok: false, error: `Couldn't create a room (${err.type || err.message}).` });
        });
      }
    }

    // ---------- Client ----------

    // Straight to the host if we can; through Workmates' relay if not.
    function joinRoom(code, ack, preferredName) {
      joinDirect(code, (res) => {
        if (res.ok || !window.MatesRelay) return ack(res);
        const my = epoch;
        dispatch('status', 'Trying another way in...');
        window.MatesRelay.connectGuest(PEER_PREFIX + code).then((conn) => {
          if (my !== epoch) {
            if (conn && conn.close) conn.close();
            return;
          }
          if (!conn) return ack(res);
          // (a host that answers neither way is a stale tab still holding the name on PeerJS)
          if (conn === 'nohost') return ack(res.timeout === 'host' ? res : { ok: false, notFound: true, error: 'Room not found!' });
          joinRelay(code, conn, ack, preferredName);
        });
      }, preferredName);
    }

    function joinRelay(code, conn, ack, preferredName) {
      teardown();
      const my = epoch;
      hostConn = conn;
      let settled = false;
      const finish = (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (my !== epoch) return;
        if (!res.ok) teardown();
        ack(res);
      };
      const timer = setTimeout(() => finish({ ok: false, timeout: 'host', error: HOST_UNREACHABLE }), HOST_TIMEOUT_MS);
      conn.on('open', () => {
        dispatch('status', 'Joining...');
        conn.send({ ev: 'joinRoom', ack: 1, name: preferredName });
      });
      const unchunk = makeUnchunker();
      conn.on('data', (raw) => {
        const msg = unchunk(raw);
        if (!msg || typeof msg !== 'object') return;
        if (msg.pong) return onPong(msg.pong);
        if (msg.ack) {
          if (msg.res && msg.res.ok) {
            mode = 'client';
            localId = conn.peer;
            lastLobby = msg.res;
            startClockSync(conn);
          }
          return finish(msg.res || { ok: false, error: 'Unexpected reply from host.' });
        }
        if (!msg.ev || mode !== 'client') return;
        if (msg.ev === 'lobbyUpdate' || msg.ev === 'gameStarted') lastLobby = msg.data;
        dispatch(msg.ev, msg.data);
      });
      conn.on('close', () => {
        if (hostConn !== conn) return;
        if (mode === 'client') return handOver(code);
        finish({ ok: false, timeout: 'host', error: HOST_UNREACHABLE });
      });
    }

    function joinDirect(code, ack, preferredName) {
      teardown();
      let settled = false;
      let stage = 'server'; // 'server' until PeerJS opens, then 'host' until the host answers
      dispatch('status', 'Connecting to the matchmaking server...');
      const p = new Peer(peerOptions());
      peer = p;

      const finish = (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (peer && peer !== p) return;   // replaced by a newer attempt: leave its connection alone
        if (!res.ok) teardown();
        ack(res);
      };
      let timer = setTimeout(
        () => finish({ ok: false, timeout: stage, error: stage === 'server' ? SERVER_UNREACHABLE : HOST_UNREACHABLE }),
        window.MatesRelay ? QUICK_TIMEOUT_MS : CONNECT_TIMEOUT_MS,
      );

      p.on('open', () => {
        if (peer !== p) return;
        stage = 'host';
        clearTimeout(timer);
        timer = setTimeout(() => finish({ ok: false, timeout: 'host', error: HOST_UNREACHABLE }), HOST_TIMEOUT_MS);
        dispatch('status', 'Looking for the room...');
        const conn = p.connect(PEER_PREFIX + code, { reliable: true, serialization: 'json' });
        hostConn = conn;
        conn.on('open', () => {
          dispatch('status', 'Joining...');
          conn.send({ ev: 'joinRoom', ack: 1, name: preferredName });
        });
        const unchunk = makeUnchunker();
        conn.on('data', (raw) => {
          const msg = unchunk(raw);
          if (!msg || typeof msg !== 'object') return;
          if (msg.pong) return onPong(msg.pong);
          if (msg.ack) {
            if (msg.res && msg.res.ok) {
              mode = 'client';
              localId = p.id;
              lastLobby = msg.res;
              startClockSync(conn);
            }
            return finish(msg.res || { ok: false, error: 'Unexpected reply from host.' });
          }
          if (!msg.ev || mode !== 'client') return;
          if (msg.ev === 'lobbyUpdate' || msg.ev === 'gameStarted') lastLobby = msg.data;
          dispatch(msg.ev, msg.data);
        });
        conn.on('close', () => {
          if (hostConn !== conn) return;
          if (mode === 'client') return handOver(code);
          finish({ ok: false, timeout: 'host', error: HOST_UNREACHABLE });
        });
        // Direct connection failed outright (a firewall or VPN in the way): no point waiting out the timer.
        const watchIce = () => {
          const pc = conn.peerConnection;
          if (!pc) return;
          pc.addEventListener('iceconnectionstatechange', () => {
            if (mode !== 'client' && pc.iceConnectionState === 'failed') finish({ ok: false, timeout: 'host', error: HOST_UNREACHABLE });
          });
        };
        if (conn.peerConnection) watchIce();
        else setTimeout(watchIce, 0);
      });
      p.on('error', (err) => {
        if (peer !== p) return;
        if (err.type === 'peer-unavailable') return finish({ ok: false, notFound: true, error: 'Room not found!' });
        if (mode === 'client') return handOver(code);
        const unreachable = ['network', 'server-error', 'socket-error', 'socket-closed'].includes(err.type);
        finish({ ok: false, error: unreachable ? SERVER_UNREACHABLE : `Couldn't connect (${err.type || err.message}).` });
      });
    }

    // Join by code; if the room's there but its host didn't answer, try once more with a fresh connection.
    function joinWithRetry(code, ack, preferredName, mine, retries = HOST_RETRIES) {
      joinRoom(code, (res) => {
        if (mine !== attempt) return;
        if (!res.ok && res.timeout === 'host' && retries > 0) {
          dispatch('status', "Couldn't reach the host yet. Trying again...");
          return setTimeout(() => { if (mine === attempt) joinWithRetry(code, ack, preferredName, mine, retries - 1); }, 600);
        }
        ack(res);
      }, preferredName);
    }

    // ---------- Clock sync (clients) ----------

    // Pings the host a few times straight away, then every few seconds. Each answer gives an offset
    // estimate; the one with the shortest round trip is the most accurate.
    function startClockSync(conn) {
      syncSamples = [];
      let sent = 0;
      const ping = () => {
        if (hostConn !== conn || !conn.open) return;
        conn.send({ ev: 'ping', args: [localNow()] });
        sent++;
        syncTimer = setTimeout(ping, sent < SYNC_BURST ? SYNC_BURST_MS : SYNC_EVERY_MS);
      };
      ping();
    }

    function onPong({ t, h }) {
      if (typeof t !== 'number' || typeof h !== 'number') return;
      const now = localNow();
      const rtt = now - t;
      if (rtt < 0 || rtt > 10000) return;
      syncSamples.push({ rtt, offset: h + rtt / 2 - now });
      if (syncSamples.length > SYNC_SAMPLES) syncSamples.shift();
      clockOffset = syncSamples.reduce((best, s) => (s.rtt < best.rtt ? s : best)).offset;
    }

    // ---------- Link rooms and host handover ----------

    // Join the room if someone is hosting it, otherwise become its host. If the room's host can't be
    // reached, move on to the next backup slot rather than giving up.
    function enterRoom(code, ack, preferredName, deadline = Date.now() + ENTER_ROOM_DEADLINE_MS, slot = 1, mine = attempt, retries = HOST_RETRIES) {
      const stale = () => mine !== attempt;
      if (stale()) return;
      const peerCode = slotCode(code, slot);
      const nextSlot = () => {
        if (stale()) return;
        if (slot >= MAX_ROOM_SLOTS) return ack({ ok: false, error: HOST_UNREACHABLE });
        dispatch('status', "Couldn't reach the room's host. Opening a backup room...");
        enterRoom(code, ack, preferredName, Date.now() + ENTER_ROOM_DEADLINE_MS, slot + 1, mine, HOST_RETRIES);
      };
      joinRoom(peerCode, (res) => {
        if (stale()) return;
        // Success, a real refusal (e.g. full), or PeerJS itself unreachable: nothing more to try.
        if (res.ok || res.timeout === 'server' || !(res.notFound || res.timeout)) return ack(res);
        // Someone holds this slot but we can't reach them: try once more, then skip it.
        if (res.timeout === 'host' && retries > 0) {
          dispatch('status', "Couldn't reach the room's host yet. Trying again...");
          return setTimeout(() => enterRoom(code, ack, preferredName, deadline, slot, mine, retries - 1), 600);
        }
        if (res.timeout === 'host') return nextSlot();
        createRoom((hostRes) => {
          if (stale()) return;
          if (hostRes.ok || !hostRes.taken) return ack(hostRes);
          if (Date.now() > deadline) return nextSlot();
          // Someone else claimed the room at the same moment; join them instead.
          dispatch('status', 'Someone just opened the room. Joining them...');
          setTimeout(() => enterRoom(code, ack, preferredName, deadline, slot, mine), 800 + Math.random() * 700);
        }, 0, peerCode, preferredName);
      }, preferredName);
    }

    // The host left: the lowest-numbered remaining player re-hosts first and everyone else rejoins them.
    function handOver(code) {
      const me = localId;
      const lobby = lastLobby;
      teardown();
      // Rappers in slot order first, then the crowd in the order they arrived (as the engine lists them).
      const everyone = [...((lobby && lobby.players) || []).slice().sort((a, b) => a.number - b.number), ...((lobby && lobby.crowd) || [])];
      const others = everyone.filter((p) => p.id !== lobby.hostId);
      const rank = Math.max(0, others.findIndex((p) => p.id === me));
      const myName = (everyone.find((p) => p.id === me) || {}).name;
      dispatch('reconnecting', 'The host left. Reconnecting...');
      const [base, slot] = splitSlot(code);
      const mine = ++attempt;
      setTimeout(() => {
        enterRoom(base, (res) => {
          if (res.ok) dispatch('rejoined', res);
          else dispatch('disconnect', res.error || 'The room has closed.');
        }, myName, undefined, slot, mine);
      }, rank * HANDOVER_STAGGER_MS + Math.random() * 300);
    }

    // ---------- Public API ----------

    function emit(ev, ...args) {
      const ack = typeof args[args.length - 1] === 'function' ? args.pop() : () => {};
      // Connecting needs the relay settings first (fetched once, usually before anyone clicks).
      if ((!iceServers || Date.now() - iceServersAt >= ICE_REFRESH_MS) && (ev === 'createRoom' || ev === 'joinRoom' || ev === 'enterRoom')) {
        return getIceServers().then((servers) => {
          iceServers = servers;
          emit(ev, ...args, ack);
        });
      }
      if (ev === 'createRoom' || ev === 'joinRoom' || ev === 'enterRoom' || ev === 'leaveRoom') {
        const mine = ++attempt;
        let answered = false;
        const answer = (res) => {
          if (answered || mine !== attempt) return;
          answered = true;
          clearTimeout(guard);
          ack(res);
        };
        // Whatever happens underneath (backup rooms, retries), never leave anyone waiting forever.
        const guard = ev === 'leaveRoom' ? null : setTimeout(() => {
          if (answered || mine !== attempt) return;
          attempt++;
          teardown();
          answered = true;
          ack({ ok: false, error: "Couldn't get into the room. Check your connection, then try again or enter a code." });
        }, GIVE_UP_MS);
        if (ev === 'createRoom') return createRoom(answer, 0, null, myName);
        if (ev === 'joinRoom') return joinWithRetry(String(args[0] || '').trim().toUpperCase(), answer, myName, mine);
        if (ev === 'enterRoom') {
          const name = normaliseRoomName(args[0]);
          if (!name) return answer({ ok: false, error: 'Room names are 2-16 letters, numbers or dashes.' });
          return enterRoom(name, answer, myName, undefined, 1, mine);
        }
        return teardown();
      }

      if (mode === 'host' && room) {
        if (ev === 'startGame') room.start(localId, args[0]);
        else if (ev === 'input') room.input(localId, args[0]);
      } else if (mode === 'client' && hostConn && hostConn.open) {
        sendMsg(hostConn, { ev, args });
      }
    }

    window.addEventListener('pagehide', teardown);

    return {
      on(ev, fn) {
        (handlers[ev] = handlers[ev] || []).push(fn);
      },
      emit,
      setName(name) {
        myName = typeof name === 'string' ? name : '';
      },
      get isHost() {
        return mode === 'host';
      },
      get id() {
        return localId;
      },
      // The host's clock in ms, as seen from this browser (turns are scheduled in it).
      hostNow() {
        return localNow() + (mode === 'client' ? clockOffset : 0);
      },
      get clockOffset() {
        return mode === 'client' ? clockOffset : 0;
      },
    };
  }

  getIceServers().then((servers) => { iceServers = servers; });

  window.ApproximatesNet = { createNet, normaliseRoomName, localNow };
})();
