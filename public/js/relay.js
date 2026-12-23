// The fallback when peer to peer is blocked (VPNs and company networks often block WebRTC and the
// public PeerJS server): the same messages, passed along by Workmates' relay
// (lib/server/mates-relay.js in the workmates repo) over a WebSocket to workmateshq.com.
//
// A relayed player looks just like a PeerJS DataConnection to net.js (peer, open, send, close, on),
// so the host's room doesn't care how a mate got in. The same file is in each Mates game.
(function () {
  const OPEN_TIMEOUT_MS = 6000;

  // workmateshq.com's relay; a local one with ?relay=ws://localhost:3999/mates-relay when testing on localhost.
  function relayUrl() {
    const local = /^(localhost|127\.0\.0\.1)$/.test(location.hostname);
    const override = new URLSearchParams(location.search).get('relay');
    if (local && override) return override;
    // Served by Workmates itself (workmateshq.com, or workmates.onrender.com where that's blocked): its own relay.
    if (location.protocol === 'https:' && !/\.github\.io$/.test(location.hostname)) return `wss://${location.host}/mates-relay`;
    return 'wss://workmateshq.com/mates-relay';
  }

  // Workmates' TURN logins (GET /mates-turn), on the same server as its relay: [] until a TURN server is set up.
  function turnUrl() {
    return relayUrl().replace(/^ws/, 'http').replace(/\/mates-relay$/, '/mates-turn');
  }

  // PeerJS-style events. A relayed connection is open from the start, so an 'open' handler runs straight
  // after it's added (on the next tick, as PeerJS would), and code written for PeerJS works unchanged.
  function emitter(isOpen) {
    const handlers = {};
    return {
      on(ev, fn) {
        (handlers[ev] = handlers[ev] || []).push(fn);
        if (ev === 'open' && isOpen()) setTimeout(() => { if (isOpen()) fn(); }, 0);
        return this;
      },
      emit(ev, arg) { (handlers[ev] || []).slice().forEach((fn) => fn(arg)); },
    };
  }

  // Opens a socket and waits for the relay's first answer ({t:'open'}, {t:'taken'}, ...); null if it can't be reached.
  function openSocket(role, room) {
    return new Promise((resolve) => {
      let ws;
      try {
        ws = new WebSocket(`${relayUrl()}?role=${role}&room=${encodeURIComponent(room)}`);
      } catch {
        return resolve(null);
      }
      const timer = setTimeout(() => { ws.close(); resolve(null); }, OPEN_TIMEOUT_MS);
      ws.onmessage = (e) => {
        clearTimeout(timer);
        ws.onmessage = null;
        let first = null;
        try { first = JSON.parse(String(e.data)); } catch { /* not ours */ }
        resolve({ ws, first });
      };
      ws.onclose = () => { clearTimeout(timer); resolve(null); };
    });
  }

  // ---------- Host ----------

  // A relayed mate, as the host sees them.
  function hostSideConn(peer, getWs) {
    const em = emitter(() => conn.open);
    const send = (m) => { const ws = getWs(); if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m)); };
    const conn = {
      peer,
      open: true,
      on: em.on,
      send(d) { if (conn.open) send({ t: 'msg', to: peer, d }); },
      close() {
        if (!conn.open) return;
        send({ t: 'kick', to: peer });
        conn.closed();
      },
      data(d) { if (conn.open) em.emit('data', d); },
      closed() {
        if (!conn.open) return;
        conn.open = false;
        em.emit('close');
      },
    };
    return conn;
  }

  // Claims `room` on the relay, alongside the host's PeerJS room: resolves to a host (with stop()),
  // 'taken' if someone else hosts it, or null if the relay can't be reached. If the relay drops
  // (a Workmates deploy, say), its mates are let go and the room is claimed again.
  async function openHost(room, onConnection) {
    const res = await openSocket('host', room);
    if (!res) return null;
    if (!res.first || res.first.t !== 'open') {
      res.ws.close();
      return res.first && res.first.t === 'taken' ? 'taken' : null;
    }
    let ws = res.ws;
    let stopped = false;
    const conns = new Map();
    const listen = () => {
      const mine = ws;
      mine.onmessage = (e) => {
        let m;
        try { m = JSON.parse(String(e.data)); } catch { return; }
        if (!m) return;
        if (m.t === 'join' && typeof m.id === 'string') {
          const c = hostSideConn(m.id, () => mine);
          conns.set(m.id, c);
          onConnection(c);
        } else if (m.t === 'msg') {
          const c = conns.get(m.from);
          if (c) c.data(m.d);
        } else if (m.t === 'leave') {
          const c = conns.get(m.id);
          conns.delete(m.id);
          if (c) c.closed();
        }
      };
      mine.onclose = () => {
        if (ws !== mine) return;
        const all = [...conns.values()];
        conns.clear();
        all.forEach((c) => c.closed());
        if (!stopped) setTimeout(reclaim, 3000);
      };
    };
    const reclaim = async () => {
      if (stopped) return;
      const again = await openSocket('host', room);
      if (stopped) { if (again) again.ws.close(); return; }
      if (again && again.first && again.first.t === 'open') {
        ws = again.ws;
        listen();
      } else {
        if (again) again.ws.close();
        setTimeout(reclaim, 10000);
      }
    };
    listen();
    return { stop() { stopped = true; ws.close(); } };
  }

  // ---------- Guest ----------

  // Joins `room` through the relay: resolves to a connection (its `peer` is this player's relay id),
  // 'nohost', or null if the relay can't be reached.
  async function connectGuest(room) {
    const res = await openSocket('guest', room);
    if (!res) return null;
    if (!res.first || res.first.t !== 'open' || typeof res.first.id !== 'string') {
      res.ws.close();
      return res.first && res.first.t === 'nohost' ? 'nohost' : null;
    }
    const ws = res.ws;
    const em = emitter(() => conn.open);
    const conn = {
      peer: res.first.id,
      open: true,
      on: em.on,
      send(d) { if (conn.open && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(d)); },
      close() { ws.close(); },
    };
    ws.onmessage = (e) => {
      let m;
      try { m = JSON.parse(String(e.data)); } catch { return; }
      if (m && m.t === 'msg') em.emit('data', m.d);
    };
    ws.onclose = () => {
      if (!conn.open) return;
      conn.open = false;
      em.emit('close');
    };
    return conn;
  }

  window.MatesRelay = { openHost, connectGuest, relayUrl, turnUrl };
})();
