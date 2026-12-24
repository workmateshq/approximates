(() => {
  const net = window.ApproximatesNet.createNet();
  const Engine = window.ApproximatesEngine;
  const Ideas = window.ApproximatesIdeas;
  const Draw = window.ApproximatesDraw;
  const PARAMS = new URLSearchParams(location.search);
  const DEBUG = PARAMS.has('debug');
  // ?debug&prompt=N / &draw=N shorten the writing / drawing timers; ?debug&nointro skips the intros;
  // ?debug&min=N needs N players to start; ?debug&nofinal plays just the two head-to-head rounds.
  const startOptions = () => {
    const o = {};
    if (DEBUG && PARAMS.has('prompt')) o.promptSeconds = Number(PARAMS.get('prompt')) || undefined;
    if (DEBUG && PARAMS.has('draw')) o.drawSeconds = Number(PARAMS.get('draw')) || undefined;
    if (DEBUG && PARAMS.has('nointro')) o.intro = false;
    if (DEBUG && PARAMS.has('min')) o.minPlayers = Number(PARAMS.get('min')) || 1;
    if (DEBUG && PARAMS.has('nofinal')) o.finalRound = false;
    return Object.keys(o).length ? o : undefined;
  };
  const MIN_PLAYERS = DEBUG && PARAMS.has('min') ? Number(PARAMS.get('min')) || 1 : Engine.MIN_PLAYERS;

  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const reduceMotion = () => window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  // Screen readers hear phase changes and results.
  function announce(text) {
    const live = $('live');
    if (!live) return;
    live.textContent = '';
    setTimeout(() => { live.textContent = text; }, 60);
  }

  const state = {
    playerId: null,
    hostId: null,
    linkRoom: false, // entered via a link like /approximates/mate: no room code UI
    lobby: { players: [], crowd: [], started: false },
    game: null, // { order, totals }
    phase: null, // the latest phase payload from the host
    over: null, // the latest results
    away: false, // pressed Home mid-game: still in the room, not watching
  };

  // ---------- Sound ----------
  // One AudioContext: sound effects through the sfx gain (no music for now).
  let ac = null;
  let sfxGain = null;
  const soundPrefs = (() => {
    const read = (k) => { try { return localStorage.getItem(`approximates-${k}`) !== 'off'; } catch { return true; } };
    return { sfx: read('sfx') };
  })();

  function getAudioCtx() {
    if (!ac) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return null;
      ac = new Ctx({ latencyHint: 'interactive' });
      const comp = ac.createDynamicsCompressor();
      comp.threshold.value = -10;
      comp.ratio.value = 4;
      comp.connect(ac.destination);
      sfxGain = ac.createGain();
      sfxGain.connect(comp);
      applySoundPrefs();
    }
    if (ac.state === 'suspended') ac.resume().catch(() => {});
    return ac;
  }
  // Browsers only allow audio after a user gesture.
  ['pointerdown', 'keydown'].forEach((ev) => window.addEventListener(ev, () => { if (!ac || ac.state !== 'running') getAudioCtx(); }, true));

  function env(t, peak, attack, decay, dest = sfxGain) {
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(peak, t + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t + attack + decay);
    g.connect(dest);
    return g;
  }
  function tone(t, type, f0, f1, dur, peak, attack = 0.005, dest = sfxGain) {
    const o = ac.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(f0, t);
    if (f1 !== f0) o.frequency.exponentialRampToValueAtTime(f1, t + dur);
    o.connect(env(t, peak, attack, dur, dest));
    o.start(t);
    o.stop(t + attack + dur + 0.05);
    return o;
  }
  let noiseBuf = null;
  function noiseSource() {
    if (!noiseBuf) {
      noiseBuf = ac.createBuffer(1, ac.sampleRate * 2, ac.sampleRate);
      const d = noiseBuf.getChannelData(0);
      for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    }
    const src = ac.createBufferSource();
    src.buffer = noiseBuf;
    return src;
  }
  function noise(t, dur, type, freq, peak, q = 1, dest = sfxGain) {
    const src = noiseSource();
    const f = ac.createBiquadFilter();
    f.type = type;
    f.frequency.value = freq;
    f.Q.value = q;
    src.connect(f).connect(env(t, peak, 0.003, dur, dest));
    src.start(t, Math.random() * 0.5);
    src.stop(t + dur + 0.05);
  }

  // Recorded sounds (public/sound/), fetched and decoded once you're in a room.
  const samples = {}; // name -> AudioBuffer
  const sampleLoads = {};
  function loadSample(name) {
    const a = getAudioCtx();
    if (!a) return Promise.resolve(null);
    if (!sampleLoads[name]) {
      sampleLoads[name] = fetch(`sound/${name}.mp3`)
        .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(r.status))))
        .then((ab) => new Promise((res, rej) => a.decodeAudioData(ab, res, rej)))
        .then((b) => { samples[name] = b; return b; })
        .catch(() => { delete sampleLoads[name]; return null; });
    }
    return sampleLoads[name];
  }
  function playSample(name, gain = 1) {
    const buf = samples[name];
    if (!buf) return false;
    const src = ac.createBufferSource();
    src.buffer = buf;
    const g = ac.createGain();
    g.gain.value = gain;
    src.connect(g).connect(sfxGain);
    src.start();
    return true;
  }

  // Cartoon sound effects, synthesised.
  const sfx = {
    uiHover() { tone(ac.currentTime, 'sine', 1900, 1600, 0.035, 0.05, 0.002); },
    uiClick() {
      const t = ac.currentTime;
      tone(t, 'triangle', 520, 880, 0.07, 0.18, 0.002);
      noise(t, 0.02, 'highpass', 3000, 0.06, 0.7);
    },
    // Slide whistle up: the prompt arrives.
    whistle() { tone(ac.currentTime, 'sine', 500, 1900, 0.45, 0.16, 0.02); },
    // A springy boing: "Need an idea?".
    boing() {
      const t = ac.currentTime;
      const o = ac.createOscillator();
      o.type = 'triangle';
      o.frequency.setValueAtTime(180, t);
      for (let i = 1; i <= 8; i++) o.frequency.linearRampToValueAtTime(180 + (i % 2 ? 160 : 40) * (1 - i / 9), t + i * 0.04);
      o.connect(env(t, 0.25, 0.005, 0.4));
      o.start(t);
      o.stop(t + 0.5);
    },
    pop() { tone(ac.currentTime, 'sine', 900, 300, 0.08, 0.2, 0.002); },
    bloop() {
      const t = ac.currentTime;
      const o = ac.createOscillator();
      o.type = 'sine';
      o.frequency.setValueAtTime(260, t);
      o.frequency.exponentialRampToValueAtTime(1100, t + 0.07);
      o.frequency.exponentialRampToValueAtTime(700, t + 0.12);
      const g = ac.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.13, t + 0.012);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.16);
      o.connect(g).connect(sfxGain);
      o.start(t);
      o.stop(t + 0.18);
      noise(t, 0.012, 'bandpass', 3200, 0.05, 1.2);
    },
    submit() {
      const t = ac.currentTime;
      [0, 4, 7, 12].forEach((s, i) => tone(t + i * 0.06, 'square', 523 * 2 ** (s / 12), 523 * 2 ** (s / 12), 0.09, 0.07));
    },
    // The clock: a tick, louder and higher in the last 3 seconds.
    tick(fast) {
      const t = ac.currentTime;
      tone(t, 'square', fast ? 1800 : 1300, fast ? 1800 : 1300, 0.025, fast ? 0.12 : 0.07, 0.001);
      noise(t, 0.02, 'highpass', 5000, fast ? 0.12 : 0.07, 0.7);
    },
    // A pencil scratching across paper: a drawing starts replaying.
    scribble() {
      const t = ac.currentTime;
      for (let i = 0; i < 5; i++) noise(t + i * 0.07, 0.05, 'bandpass', 3500 + Math.random() * 1500, 0.06, 2);
    },
    // The loser gets scrunched into a ball: the recording (sound/paper-scrunch.mp3), or if it hasn't loaded
    // yet, crinkly synthesised bursts and a thud as it's tossed.
    crumple() {
      if (playSample('paper-scrunch')) return;
      const t = ac.currentTime;
      for (let i = 0; i < 14; i++) noise(t + Math.random() * 0.45, 0.03 + Math.random() * 0.05, 'bandpass', 1500 + Math.random() * 3500, 0.12 + Math.random() * 0.18, 1.5);
      tone(t + 0.75, 'sine', 160, 70, 0.18, 0.35, 0.003);
      noise(t + 0.75, 0.08, 'lowpass', 700, 0.25, 1);
    },
    // A rubber stamp on the winner. A low thump with a papery slap.
    stamp() {
      const t = ac.currentTime;
      tone(t, 'sine', 120, 50, 0.22, 0.6, 0.002);
      noise(t, 0.06, 'lowpass', 1200, 0.4, 0.8);
      noise(t + 0.01, 0.03, 'highpass', 4000, 0.15, 0.7);
    },
    // Game-show fanfare: a rising run into a held chord with sparkle on top.
    // A clean sweep: a gentle three-note chime (G, C, E), each struck like a bell and left to ring.
    win() {
      const t0 = ac.currentTime + 0.02;
      // A bell: a sine fundamental with a few inharmonic overtones that fade faster than it does.
      const bell = (t, freq, peak) => {
        [[1, 1, 2.4], [2.76, 0.3, 1.1], [5.4, 0.12, 0.6], [8.93, 0.05, 0.35]].forEach(([k, amp, ring]) => {
          const o = ac.createOscillator();
          o.type = 'sine';
          o.frequency.value = freq * k;
          const g = ac.createGain();
          g.gain.setValueAtTime(0.0001, t);
          g.gain.exponentialRampToValueAtTime(peak * amp, t + 0.006);
          g.gain.exponentialRampToValueAtTime(0.0001, t + ring);
          o.connect(g).connect(sfxGain);
          o.start(t);
          o.stop(t + ring + 0.05);
        });
      };
      [783.99, 1046.5, 1318.5].forEach((f, i) => bell(t0 + i * 0.18, f, 0.16));
    },
  };
  function playSfx(name, ...args) {
    if (!ac || ac.state !== 'running') return;
    sfx[name](...args);
  }

  // ---------- Sound effects on/off ----------
  function applySoundPrefs() {
    if (sfxGain) sfxGain.gain.value = soundPrefs.sfx ? 0.8 : 0;
    [['sfx-toggle', soundPrefs.sfx, 'Sound effects and voice']].forEach(([id, on, label]) => {
      const btn = $(id);
      btn.querySelector('.sfx-label').textContent = `SFX ${on ? 'on' : 'off'}`;
      btn.classList.toggle('off', !on);
      btn.title = `${label} ${on ? 'on' : 'off'} (click to turn ${on ? 'off' : 'on'})`;
    });
  }
  [['sfx-toggle', 'sfx']].forEach(([id, key]) => {
    $(id).addEventListener('click', (e) => {
      soundPrefs[key] = !soundPrefs[key];
      try { localStorage.setItem(`approximates-${key}`, soundPrefs[key] ? 'on' : 'off'); } catch { /* private mode */ }
      applySoundPrefs();
      if (e.detail) e.currentTarget.blur();
    });
  });
  applySoundPrefs();

  // ---------- Avatars ----------
  // DiceBear's "Initial Face" (CC0, https://www.dicebear.com/styles/initial-face/), seeded by name so everyone
  // sees the same face, in a disc of the player's colour.
  const avatarUrl = (name) => `https://api.dicebear.com/10.x/initial-face/svg?seed=${encodeURIComponent(name || 'Player')}`;
  const avatarImg = (name, cls = '', color = '') => `<img class="av ${cls}" src="${avatarUrl(name)}" alt="" draggable="false" decoding="async"${color ? ` style="--pc:${color}"` : ''}>`;
  function replay(el, cls) {
    if (!el) return;
    el.classList.remove(cls);
    void el.offsetWidth;
    el.classList.add(cls);
  }


  // ---------- Lobby ----------

  function showError(msg) { $('error-msg').textContent = msg || ''; }
  const isHost = () => state.playerId && state.playerId === state.hostId;
  const everyone = () => [...state.lobby.players, ...state.lobby.crowd];
  const me = () => everyone().find((m) => m.id === state.playerId);
  const nameOf = (m) => (m && m.id === state.playerId ? 'You' : (m && m.name) || 'Someone');
  const PREVIEW = { id: 'preview', number: 1, name: 'You', color: Engine.PLAYER_COLORS[0] };

  function buildSlots() {
    $('slots').replaceChildren(...Array.from({ length: Engine.MAX_PLAYERS }, (_, i) => i + 1).map((n) => {
      const slot = document.createElement('div');
      slot.className = 'slot';
      slot.innerHTML = `<span class="slot-num">P${n}</span><span class="avatar" aria-hidden="true"></span><span class="slot-name"></span><span class="slot-tag"></span>`;
      return slot;
    }));
  }
  function slotTag(p, isYou) {
    if (!p || p === PREVIEW) return '';
    return [isYou && 'You', !state.linkRoom && p.id === state.hostId && 'Host'].filter(Boolean).join(' · ');
  }
  function renderSlots() {
    const players = state.playerId ? state.lobby.players : [PREVIEW];
    [...$('slots').children].forEach((slot, i) => {
      const p = players.find((pl) => pl.number === i + 1);
      const isYou = p && (p.id === state.playerId || p === PREVIEW);
      const key = p ? `${p.id}|${p.name}` : '';
      if (slot.dataset.key !== key) {
        slot.dataset.key = key;
        slot.classList.toggle('filled', !!p);
        slot.classList.toggle('you', !!isYou);
        slot.classList.toggle('editable', !!isYou && p !== PREVIEW);
        if (isYou && p !== PREVIEW) slot.title = 'Change your name';
        else slot.removeAttribute('title');
        slot.style.setProperty('--pc', p ? p.color : '#ccc');
        slot.querySelector('.avatar').innerHTML = p ? avatarImg(p === PREVIEW ? savedName() || p.name : p.name) : '<span class="av av-empty"></span>';
        slot.querySelector('.slot-name').textContent = p ? p.name : 'Open seat';
      }
      slot.querySelector('.slot-tag').textContent = slotTag(p, isYou);
    });
    const crowd = state.lobby.crowd;
    $('crowd-line').hidden = !state.playerId || !crowd.length;
    $('crowd-line').innerHTML = `<b>Crowd: ${crowd.length}</b> `
      + crowd.map((m) => `<span class="chip${m.id === state.playerId ? ' you' : ''}">${esc(m.name)}${m.id === state.playerId ? ' (you)' : ''}</span>`).join('');
  }

  function applyLobby(payload) {
    state.hostId = payload.hostId;
    state.lobby = { players: payload.players || [], crowd: payload.crowd || [], started: !!payload.started };
    $('setup-view').style.display = 'none';
    $('room-view').style.display = 'block';
    $('room-code-txt').textContent = payload.roomCode;
    ['intro-vo', 'final-round-vo', 'golf-clap', 'paper-scrunch', 'reveal-01', 'reveal-02'].forEach(loadSample);
    $('lobby-card').classList.toggle('link-room', state.linkRoom);
    renderSlots();
    const count = state.lobby.players.length;
    const host = everyone().find((m) => m.id === state.hostId);
    const enough = count >= MIN_PLAYERS;
    $('start-btn').textContent = !enough ? `Need ${MIN_PLAYERS - count} more player${MIN_PLAYERS - count === 1 ? '' : 's'}` : count === 1 ? 'Start solo' : `Start with ${count} players`;
    $('start-btn').disabled = !enough;
    $('start-btn').style.display = isHost() && !state.lobby.started ? 'block' : 'none';
    $('rejoin-btn').style.display = state.lobby.started && state.away ? 'block' : 'none';
    let wait = '';
    if (state.lobby.started) wait = state.away ? 'A game is on right now.' : '';
    else if (!isHost()) wait = `Waiting for ${host ? host.name : 'the host'} to start...`;
    if (!state.lobby.started && me() && me().role === 'crowd') wait = `You're in the crowd: you'll vote on every matchup. ${wait}`;
    $('wait-msg').textContent = wait;
    $('room-code-txt').classList.toggle('long', payload.roomCode.length > 6);
    $('share-link').value = shareLink(payload.roomCode);
    history.replaceState(null, '', `${basePath()}?room=${encodeURIComponent(payload.roomCode.toLowerCase())}`);
    if (state.game) renderChips();
    updateResultsButtons();
  }

  function showLobby() {
    clearGameScreens();
    $('game-view').style.display = 'none';
    $('lobby-card').style.display = 'block';
    document.body.classList.remove('in-game');
  }
  function enterGame() {
    $('lobby-card').style.display = 'none';
    $('game-view').style.display = 'flex';
    document.body.classList.add('in-game');
  }
  // Directory the game is served from, e.g. "/approximates/" on GitHub Pages or "/" locally.
  const basePath = () => location.pathname.replace(/[^/]*$/, '');
  const shareLink = (roomCode) => `${location.origin}${basePath()}${roomCode.toLowerCase()}`;

  function resetToSetup() {
    history.replaceState(null, '', basePath());
    state.linkRoom = false;
    $('lobby-card').classList.remove('link-room');
    state.playerId = null;
    state.hostId = null;
    state.lobby = { players: [], crowd: [], started: false };
    state.game = null;
    state.phase = null;
    state.away = false;
    renderSlots();
    $('room-view').style.display = 'none';
    $('setup-view').style.display = 'block';
    showLobby();
  }
  function setConnecting(connecting) {
    if (connecting) showError('');
    $('connecting-hint').textContent = 'Connecting...';
    $('connecting-hint').style.display = connecting ? 'block' : 'none';
  }
  function handleJoinResponse(res) {
    setConnecting(false);
    if (!res.ok) {
      if (state.linkRoom || $('room-view').style.display === 'block') resetToSetup();
      return showError(res.error);
    }
    showError('');
    state.playerId = res.playerId;
    applyLobby(res);
  }

  // ---------- Your name ----------
  // Everyone picks their name in a pop-up when creating, joining or opening a room link (filled in with the
  // last one used on this device).
  const NAME_KEY = 'approximates-name';
  function savedName() {
    try { return Engine.sanitizeName(localStorage.getItem(NAME_KEY) || ''); } catch { return ''; }
  }
  function saveName(name) {
    const clean = Engine.sanitizeName(name);
    try { localStorage.setItem(NAME_KEY, clean); } catch { /* private mode */ }
    net.setName(clean);
    return clean;
  }
  net.setName(savedName());
  let afterName = null;
  function withName(then, editing = false) {
    afterName = then;
    $('name-kicker').textContent = editing ? 'Change your name' : 'Welcome to Approximates';
    $('name-submit').textContent = editing ? 'Save' : "Let's go";
    $('name-modal-input').value = editing && me() ? me().name : savedName();
    $('name-overlay').classList.add('show');
    setTimeout(() => { $('name-modal-input').focus(); $('name-modal-input').select(); }, 50);
  }
  function cancelName() {
    afterName = null;
    $('name-overlay').classList.remove('show');
  }
  $('name-overlay').addEventListener('click', (e) => { if (e.target === $('name-overlay')) cancelName(); });
  $('name-modal-input').addEventListener('keydown', (e) => { if (e.key === 'Escape') cancelName(); });
  $('name-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const name = Engine.sanitizeName($('name-modal-input').value);
    if (!name) return $('name-modal-input').focus();
    saveName(name);
    $('name-overlay').classList.remove('show');
    const then = afterName;
    afterName = null;
    if (then) then();
  });

  // Your own tile in the lobby: change your name.
  $('slots').addEventListener('click', (e) => {
    if (!e.target.closest('.slot.editable') || !state.playerId) return;
    withName(() => {
      if (me() && me().name !== savedName()) net.emit('input', { type: 'rename', name: savedName() });
    }, true);
  });

  $('create-btn').addEventListener('click', () => withName(() => {
    setConnecting(true);
    net.emit('createRoom', handleJoinResponse);
  }));
  $('join-btn').addEventListener('click', () => {
    const code = $('room-input').value.trim().toUpperCase();
    if (!/^[A-Z]{4}$/.test(code)) return showError('Enter a 4-letter room code.');
    // Like a room link: join the room if someone's hosting it (including its backup slots), otherwise open it
    // and host it, so shared rooms like MATE always work.
    withName(() => {
      setConnecting(true);
      net.emit('enterRoom', code, handleJoinResponse);
    });
  });
  $('room-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('join-btn').click(); });

  // Menu sounds on the home screen, lobby and name prompt.
  const UI_TARGETS = '.btn';
  ['lobby-card', 'name-overlay'].forEach((id) => {
    const root = $(id);
    let hovered = null;
    root.addEventListener('pointerover', (e) => {
      const el = e.target.closest(UI_TARGETS);
      if (el === hovered) return;
      hovered = el;
      if (el && !el.disabled && e.pointerType === 'mouse') playSfx('uiHover');
    });
    root.addEventListener('pointerleave', () => { hovered = null; });
    root.addEventListener('click', (e) => {
      const el = e.target.closest(UI_TARGETS);
      if (el && !el.disabled) playSfx('uiClick');
    });
  });

  $('start-btn').addEventListener('click', () => {
    getAudioCtx();
    net.emit('startGame', startOptions());
  });
  $('again-btn').addEventListener('click', () => {
    getAudioCtx();
    net.emit('startGame', startOptions());
  });
  $('rejoin-btn').addEventListener('click', () => {
    getAudioCtx();
    state.away = false;
    $('rejoin-btn').style.display = 'none';
    enterGame();
    renderChips();
    if (state.phase) applyPhase(state.phase, true);
  });
  $('leave-btn').addEventListener('click', () => {
    stopPodiumSounds();
    net.emit('leaveRoom');
    resetToSetup();
  });
  $('exit-btn').addEventListener('click', () => {
    stopPodiumSounds();
    state.over = null;
    showLobby();
    applyLobby({ ...state.lobby, hostId: state.hostId, roomCode: $('room-code-txt').textContent });
  });
  // Home: back to the lobby (still in the room; the show goes on until you press "Back to the show").
  $('game-home').addEventListener('click', () => {
    state.away = !!state.lobby.started;
    showLobby();
    $('rejoin-btn').style.display = state.away ? 'block' : 'none';
  });
  $('home-btn').addEventListener('click', () => {
    net.emit('leaveRoom');
    resetToSetup();
  });

  net.on('lobbyUpdate', (payload) => applyLobby(payload));
  net.on('disconnect', (reason) => {
    resetToSetup();
    showError(reason || 'Disconnected.');
  });
  net.on('status', (text) => {
    if ($('connecting-hint').style.display === 'block') $('connecting-hint').textContent = text;
    if ($('reconnect-hint').style.display === 'block') $('reconnect-hint').textContent = text;
  });
  net.on('reconnecting', (message) => {
    state.game = null;
    state.phase = null;
    state.away = false;
    showLobby();
    $('start-btn').style.display = 'none';
    $('rejoin-btn').style.display = 'none';
    showError('');
    $('reconnect-hint').textContent = message;
    $('reconnect-hint').style.display = 'block';
  });
  net.on('rejoined', (res) => {
    $('reconnect-hint').style.display = 'none';
    handleJoinResponse(res);
  });

  $('copy-btn').addEventListener('click', async () => {
    const input = $('share-link');
    try {
      await navigator.clipboard.writeText(input.value);
    } catch {
      input.select();
      document.execCommand('copy');
    }
    $('copy-btn').textContent = 'Copied!';
    setTimeout(() => { $('copy-btn').textContent = 'Copy link'; }, 1500);
  });

  // Apps that embed the game pass their own session id as ?group=<id>; it's hashed into a 4-letter code.
  const GROUP_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  function groupRoom(id) {
    if (!id) return null;
    let h1 = 0xdeadbeef;
    let h2 = 0x41c6ce57;
    for (let i = 0; i < id.length; i++) {
      const ch = id.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    let hash = 4294967296 * (2097151 & h2) + (h1 >>> 0);
    let code = '';
    for (let i = 0; i < 4; i++) {
      code += GROUP_LETTERS[hash % GROUP_LETTERS.length];
      hash = Math.floor(hash / GROUP_LETTERS.length);
    }
    return code;
  }
  // Links like /approximates/mate (or ?room=mate) open that room: join it if someone is hosting, otherwise host it.
  function enterRoomFromUrl() {
    const requested = PARAMS.get('room') || groupRoom(PARAMS.get('group'));
    if (!requested) return;
    if (!window.ApproximatesNet.normaliseRoomName(requested)) {
      history.replaceState(null, '', basePath());
      return showError('Room names are 2-16 letters, numbers or dashes.');
    }
    state.linkRoom = true;
    $('lobby-card').classList.add('link-room');
    withName(() => {
      setConnecting(true);
      net.emit('enterRoom', requested, handleJoinResponse);
    });
  }


  // ---------- Game: phases from the host ----------

  net.on('gameStarted', (payload) => {
    stopPodiumSounds();
    state.away = false;
    state.over = null;
    state.game = { id: payload.game, order: payload.order, totals: payload.totals || [] };
    if (gallery.game !== payload.game) { gallery.game = payload.game; gallery.items = new Map(); }
    applyLobby(payload);
    $('reconnect-hint').style.display = 'none';
    enterGame();
    renderChips();
    applyPhase({ ...payload, players: payload.order }, true); // `players` here is the lobby's member list
  });
  net.on('phase', (p) => {
    if (!state.game) return;
    applyPhase(p);
  });
  net.on('gameOver', (over) => {
    state.over = over;
    state.phase = { phase: 'results' };
    state.lobby.started = false;
    if (state.away) return;
    showResults(over);
  });

  function hideOverlays() {
    document.querySelectorAll('#game-view .overlay').forEach((o) => o.classList.remove('show'));
  }
  // Everything game-screen goes away (back to the lobby, or between screens).
  function clearGameScreens() {
    hideOverlays();
    hidePrompt();
    hideDraw();
    hideMatchup();
    hideIntro();
  }

  function applyPhase(p, force = false) {
    state.phase = p;
    if (state.game && p.totals) state.game.totals = p.totals;
    if (state.away) return;
    renderChips();
    if (p.phase === 'results') {
      if (state.over) showResults(state.over);
      return;
    }
    if (p.phase !== 'intro') hideIntro();
    if (p.phase !== 'prompt') hidePrompt();
    if (p.phase !== 'draw' && p.phase !== 'between') hideDraw();
    if (p.phase !== 'matchup') hideMatchup();
    if (p.phase !== 'standings') $('standings-overlay').classList.remove('show');
    $('between-overlay').classList.toggle('show', p.phase === 'between');
    if (p.phase === 'intro') showIntro(p);
    else if (p.phase === 'prompt') showPrompt(p);
    else if (p.phase === 'draw' || p.phase === 'between') showDraw(p);
    else if (p.phase === 'matchup') showMatchup(p, force);
    else if (p.phase === 'standings') showStandings(p);
    tickClocks();
  }

  function renderChips() {
    const chips = $('chips');
    if (!state.game) return chips.replaceChildren();
    const totals = new Map((state.game.totals || []).map((t) => [t.id, t.total]));
    const players = state.lobby.players.filter((p) => totals.has(p.id) || (state.game.order || []).includes(p.id));
    chips.classList.toggle('many', players.length > 4);
    chips.replaceChildren(...players.map((p) => {
      const chip = document.createElement('div');
      chip.className = 'chip-p';
      chip.style.setProperty('--pc', p.color);
      chip.innerHTML = `${avatarImg(p.name, 'chip-av')}<span class="name">${esc(p.name)}${p.id === state.playerId ? ' (you)' : ''}</span><span class="score">${totals.get(p.id) || 0}</span>`;
      return chip;
    }));
    const crowd = state.lobby.crowd.length;
    if (crowd) {
      const chip = document.createElement('div');
      chip.className = 'chip-p crowd';
      chip.innerHTML = `<span class="dot">👥</span><span>Crowd: ${crowd}</span>`;
      chips.append(chip);
    }
  }
  const amPlaying = (p) => !!(p && p.players && p.players.includes(state.playerId));
  const memberById = (id) => everyone().find((m) => m.id === id) || (state.game.totals || []).find((t) => t.id === id) || { name: 'Someone', color: '#888' };
  // A row of player pills, ticked when they're done.
  function readyPills(box, ids, done) {
    const set = new Set(done || []);
    box.replaceChildren(...ids.map((id) => {
      const m = memberById(id);
      const chip = document.createElement('div');
      chip.className = `chip-p${set.has(id) ? ' in' : ''}`;
      chip.style.setProperty('--pc', m.color);
      chip.innerHTML = `${avatarImg(m.name, 'chip-av')}<span class="name">${esc(id === state.playerId ? 'You' : m.name)}</span>`;
      return chip;
    }));
  }
  // Seconds left on a phase's clock; ticks in the last 5 (louder in the last 3).
  function runClock(el, endsAt, key, store) {
    const left = Math.max(0, endsAt - net.hostNow());
    const secs = Math.ceil(left / 1000);
    el.textContent = String(secs);
    el.classList.toggle('panic', secs <= 10); // red and pulsing for the last 10 seconds; the ticks are the last 5
    if (store.tick !== `${key}:${secs}` && secs >= 1 && secs <= 5 && left > 0) playSfx('tick', secs <= 3);
    store.tick = `${key}:${secs}`;
    return left;
  }

  // ---------- Intros: how to play (start of the game) and the final round ----------
  // `at` is when each line appears (seconds in).
  const INTROS = {
    rules: {
      sound: 'intro-vo',
      kicker: 'How to play',
      title: 'Approximates',
      rules: [
        // Timed to the voiceover (sound/intro-vo.mp3, 25.3 s)
        [2.6, 'Write something for someone else to draw (40 seconds). Keep it suitable for work!'],
        [8.0, 'Then draw whatever you\'re given: two drawings, 60 seconds each. No undo. Make every line count.'],
        [16.0, 'The drawings go head to head, and everyone else votes for the best one.'],
        [19.9, 'The winning doodle gets points (double in round 2, triple in the final). The loser gets screwed up and chucked in the bin.'],
      ],
      cta: [24.5, 'Ready to doodle?'],
    },
    final: {
      sound: 'final-round-vo',
      kicker: 'Round 3',
      title: 'The final',
      rules: [
        // Timed to the voiceover (sound/final-round-vo.mp3, 13.3 s)
        [5.0, 'Everyone draws the exact same prompt.'],
        [7.4, 'All the drawings go up together. Vote for up to 3 favourites, not your own. (I will be checking.)'],
        [10.4, 'Every vote is worth triple points.'],
      ],
      cta: [11.9, 'Heads down!'],
    },
  };
  let intro = null;
  function showIntro(p) {
    const kind = INTROS[p.introKind] ? p.introKind : 'rules';
    const def = INTROS[kind];
    const key = `${kind}:${p.endsAt}`;
    $('intro-skip').hidden = !isHost();
    $('intro-overlay').classList.add('show');
    if (intro && intro.key === key) return;
    hideIntro();
    $('intro-overlay').classList.add('show');
    $('intro-kicker').textContent = def.kicker;
    $('intro-title').textContent = def.title;
    const started = p.endsAt - p.phaseMs;
    const elapsed = Math.max(0, (net.hostNow() - started) / 1000);
    const total = Math.max(0.1, p.phaseMs / 1000);
    $('intro-rules').innerHTML = def.rules.map(([at, text]) => `<li style="animation-delay:${Math.max(0, at - elapsed).toFixed(2)}s">${esc(text)}</li>`).join('');
    $('intro-cta').textContent = def.cta[1];
    $('intro-cta').style.animationDelay = `${Math.max(0, def.cta[0] - elapsed).toFixed(2)}s`;
    const bar = $('intro-progress');
    bar.style.transition = 'none';
    bar.style.width = `${Math.min(100, (elapsed / total) * 100)}%`;
    void bar.offsetWidth;
    bar.style.transition = `width ${Math.max(0, total - elapsed).toFixed(2)}s linear`;
    bar.style.width = '100%';
    intro = { key, src: null, gain: null };
    const mine = intro;
    // A voiceover, if one's been recorded (sound/intro-vo.mp3, sound/final-round-vo.mp3).
    loadSample(def.sound).then((buf) => {
      const a = getAudioCtx();
      if (intro !== mine || !buf || !a) return;
      const offset = Math.max(0, (net.hostNow() - started) / 1000);
      if (offset >= buf.duration - 0.3) return;
      const src = a.createBufferSource();
      src.buffer = buf;
      const g = a.createGain();
      g.gain.value = 1.15;
      src.connect(g).connect(sfxGain);
      src.start(a.currentTime + 0.02, offset);
      mine.src = src;
      mine.gain = g;
    });
  }
  function hideIntro() {
    $('intro-overlay').classList.remove('show');
    if (!intro) return;
    const { src, gain } = intro;
    if (src && ac) {
      const n = ac.currentTime;
      gain.gain.setValueAtTime(gain.gain.value, n);
      gain.gain.linearRampToValueAtTime(0.0001, n + 0.25);
      try { src.stop(n + 0.3); } catch { /* already stopped */ }
    }
    intro = null;
  }
  $('intro-skip').addEventListener('click', () => {
    $('intro-skip').disabled = true;
    net.emit('input', { type: 'skipIntro' });
    setTimeout(() => { $('intro-skip').disabled = false; }, 1500);
  });

  // ---------- Writing a prompt for someone else ----------
  const wr = { key: null, text: '', done: false, timer: null, tick: null };
  function showPrompt(p) {
    $('prompt-view').hidden = false;
    const key = `${state.game.id}:${p.round}`;
    const writing = amPlaying(p);
    if (wr.key !== key) {
      wr.key = key;
      wr.text = '';
      wr.done = false;
      $('prompt-input').value = '';
      playSfx('whistle');
      if (writing) setTimeout(() => $('prompt-input').focus({ preventScroll: true }), 300);
      announce(writing ? 'Write something for someone else to draw.' : 'The players are writing prompts.');
    }
    wr.done = (p.done || []).includes(state.playerId);
    $('prompt-round').innerHTML = `Round <b>${p.round}</b> of ${p.rounds}`;
    $('prompt-card').hidden = !writing;
    $('prompt-watch').hidden = writing;
    $('prompt-input').disabled = wr.done;
    $('prompt-idea').disabled = wr.done;
    $('prompt-done').textContent = wr.done ? 'Edit' : 'Done';
    $('prompt-help').innerHTML = !writing ? 'The players are writing prompts for each other.'
      : wr.done ? '<b>Done!</b> Waiting for everyone else...'
        : 'Make it drawable in 60 seconds, but fun to fail at. It goes to two other players.';
    readyPills($('prompt-ready'), p.players || [], p.done);
  }
  function hidePrompt() {
    $('prompt-view').hidden = true;
  }
  function sendPrompt(extra = {}) {
    const p = state.phase;
    if (!p || p.phase !== 'prompt') return;
    clearTimeout(wr.timer);
    net.emit('input', { type: 'prompt', round: p.round, text: wr.text, ...extra });
  }
  $('prompt-input').addEventListener('input', () => {
    wr.text = $('prompt-input').value;
    clearTimeout(wr.timer);
    wr.timer = setTimeout(() => sendPrompt(), 300);
  });
  $('prompt-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('prompt-done').click(); });
  $('prompt-idea').addEventListener('click', () => {
    const options = Ideas.IDEAS.filter((i) => i !== wr.text);
    wr.text = options[Math.floor(Math.random() * options.length)];
    $('prompt-input').value = wr.text;
    sendPrompt();
    playSfx('boing');
    $('prompt-input').focus();
  });
  $('prompt-done').addEventListener('click', () => {
    const p = state.phase;
    if (!p || p.phase !== 'prompt') return;
    if (!wr.done && !wr.text.trim()) {
      $('prompt-idea').click();
      return;
    }
    wr.done = !wr.done;
    sendPrompt({ done: wr.done });
    if (state.phase !== p) return; // the last Done can start the drawing there and then (on the host)
    showPrompt({ ...p, done: wr.done ? [...(p.done || []), state.playerId] : (p.done || []).filter((id) => id !== state.playerId) });
    if (wr.done) playSfx('submit');
    else $('prompt-input').focus();
  });

  // ---------- Drawing ----------
  const dr = { key: null, pad: null, done: false, locked: false, undone: 0, sendTimer: null, lastSend: 0, tick: null };
  function drawPad() {
    if (!dr.pad) {
      dr.pad = Draw.createPad($('draw-canvas'), { onChange: () => queueDrawing(), onStart: () => backToDrawing() });
      buildTools();
    }
    return dr.pad;
  }
  function buildTools() {
    const swatches = Draw.PALETTE.map((c, i) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `swatch${i === Draw.ERASER ? ' eraser' : ''}`;
      b.style.setProperty('--c', c);
      b.dataset.c = i;
      b.title = Engine.COLOUR_NAMES[i];
      b.setAttribute('aria-label', Engine.COLOUR_NAMES[i]);
      b.addEventListener('click', () => { dr.pad.color = i; renderTools(); playSfx('pop'); });
      return b;
    });
    // The rainbow: any colour you like. Tapping it opens the colour picker (the input covers the swatch, so
    // it's a real tap on the picker, which Safari needs); whatever you pick is your pen until you change it.
    const rainbow = document.createElement('label');
    rainbow.className = 'swatch rainbow';
    rainbow.title = 'Any colour';
    rainbow.innerHTML = '<i aria-hidden="true"></i><input type="color" id="draw-custom" value="#7b3fe4" aria-label="Pick any colour">';
    const pick = rainbow.querySelector('input');
    const useCustom = () => { dr.pad.color = pick.value; renderTools(); };
    pick.addEventListener('input', useCustom);
    pick.addEventListener('change', useCustom);
    pick.addEventListener('click', () => { useCustom(); playSfx('pop'); });
    swatches.splice(Draw.ERASER, 0, rainbow);
    $('draw-colours').replaceChildren(...swatches);
    $('draw-sizes').replaceChildren(...Draw.SIZES.map((z, i) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'size';
      b.dataset.z = i;
      b.title = ['Fine', 'Medium', 'Thick'][i];
      b.setAttribute('aria-label', b.title);
      b.innerHTML = `<i style="width:${Math.max(4, z)}px;height:${Math.max(4, z)}px"></i>`;
      b.addEventListener('click', () => { dr.pad.size = i; renderTools(); playSfx('pop'); });
      return b;
    }));
    renderTools();
  }
  function renderTools() {
    const custom = typeof dr.pad.color === 'string';
    document.querySelectorAll('#draw-colours .swatch[data-c]').forEach((b) => b.classList.toggle('on', Number(b.dataset.c) === dr.pad.color));
    const rainbow = document.querySelector('#draw-colours .rainbow');
    if (rainbow) {
      rainbow.classList.toggle('on', custom);
      rainbow.style.setProperty('--pick', $('draw-custom').value);
    }
    document.querySelectorAll('#draw-sizes .size').forEach((b) => b.classList.toggle('on', Number(b.dataset.z) === dr.pad.size));
  }
  // Drafts go to the host every few seconds while you draw, so a dropped connection doesn't lose everything.
  function queueDrawing() {
    const now = performance.now();
    clearTimeout(dr.sendTimer);
    const send = () => { dr.lastSend = performance.now(); sendDrawing(); };
    if (now - dr.lastSend > 3000) send();
    else dr.sendTimer = setTimeout(send, 3000 - (now - dr.lastSend));
  }
  function sendDrawing(extra = {}) {
    const p = state.phase;
    if (!p || p.phase !== 'draw' || !dr.pad) return;
    clearTimeout(dr.sendTimer);
    net.emit('input', { type: 'drawing', round: p.round, step: p.drawStep, strokes: dr.pad.strokes, ...extra });
  }
  // "I'm done" doesn't lock the page: keep tweaking until the clock runs out (drawing again un-marks you, so
  // the round can't end mid-stroke). When everyone's done, it moves on early.
  function markDone() {
    const p = state.phase;
    if (dr.done || dr.locked || !p || p.phase !== 'draw' || !p.assigned[state.playerId]) return;
    dr.done = true;
    sendDrawing({ done: true });
    if (state.phase !== p) return;
    renderDraw(p);
  }
  function backToDrawing() {
    const p = state.phase;
    if (!dr.done || dr.locked || !p || p.phase !== 'draw') return;
    dr.done = false;
    dr.undone = performance.now();
    sendDrawing({ done: false });
    renderDraw(p);
  }
  // Time's up: the page is locked and sent as it is.
  function finishDrawing() {
    const p = state.phase;
    if (dr.locked || !p || p.phase !== 'draw' || !p.assigned[state.playerId]) return;
    dr.locked = true;
    dr.done = true;
    dr.pad.enabled = false;
    sendDrawing({ done: true });
    if (state.phase !== p) return;
    renderDraw(p);
  }
  function showDraw(p) {
    $('draw-view').hidden = false;
    const prompt = p.assigned && p.assigned[state.playerId];
    const key = `${state.game.id}:${p.round}:${p.drawStep}`;
    if (p.phase === 'between') {
      $('between-text').textContent = p.drawStep === 2 ? 'Drawing 2 of 2 coming up.' : '';
      return;
    }
    if (dr.key !== key) {
      dr.key = key;
      const pad = drawPad();
      pad.reset();
      pad.enabled = !!prompt;
      dr.done = false;
      dr.locked = false;
      dr.undone = 0;
      dr.lastSend = 0;
      playSfx('whistle');
      if (prompt) {
        announce(`Drawing ${p.drawStep} of ${p.drawSteps}. Draw: ${prompt}. You have ${Math.round(p.phaseMs / 1000)} seconds.`);
      } else announce('The players are drawing.');
      requestAnimationFrame(() => pad.redraw());
    }
    renderDraw(p);
  }
  function renderDraw(p) {
    const prompt = p.assigned && p.assigned[state.playerId];
    // The host's list can lag a moment behind going back to drawing; trust your own state for a second.
    if (dr.pad && !dr.locked && performance.now() - (dr.undone || 0) > 1000) dr.done = (p.done || []).includes(state.playerId);
    $('draw-round').innerHTML = p.final ? `The final · round <b>${p.round}</b>` : `Round <b>${p.round}</b> · drawing ${p.drawStep} of ${p.drawSteps}`;
    $('draw-card').hidden = !prompt;
    $('draw-watch').hidden = !!prompt;
    $('draw-prompt-text').textContent = prompt || '';
    $('draw-view').classList.toggle('finished', dr.locked);
    $('draw-view').classList.toggle('marked-done', dr.done && !dr.locked);
    // I'm done, then Edit (back to drawing) until time's up.
    const btn = $('draw-done');
    btn.disabled = dr.locked;
    btn.classList.toggle('ghost', dr.done && !dr.locked);
    btn.textContent = dr.locked ? 'Pencils down' : dr.done ? 'Edit' : "I'm done";
    $('draw-help').innerHTML = !prompt ? 'The artists are at work. Get ready to vote.'
      : dr.locked ? `<b>Time's up!</b> Pencils down.`
        : dr.done ? `<b>Done!</b> Press Edit (or just draw) to keep tweaking it until time's up.`
        : p.drawSteps === 2 && (p.players || []).length < Engine.SCORING_PLAYERS ? (p.drawStep === 1 ? 'Practice: you get two attempts at this one. No undo.' : 'Attempt 2: same prompt, draw it again. No undo.')
          : 'No undo. Commit to every line.';
    readyPills($('draw-ready'), Object.keys(p.assigned || {}), p.done);
  }
  function hideDraw() {
    $('draw-view').hidden = true;
    $('between-overlay').classList.remove('show');
  }
  $('draw-done').addEventListener('click', () => {
    if (dr.done) { backToDrawing(); playSfx('pop'); } else { markDone(); playSfx('submit'); }
  });
  window.addEventListener('resize', () => { if (dr.pad && !$('draw-view').hidden) dr.pad.redraw(); });

  // The clocks: writing and drawing count down; at 0 your drawing is sent as it is.
  function tickClocks() {
    const p = state.phase;
    if (!p || state.away) return;
    if (p.phase === 'prompt') runClock($('prompt-clock'), p.endsAt, wr.key, wr);
    if (p.phase === 'draw') {
      const left = runClock($('draw-clock'), p.endsAt, dr.key, dr);
      if (left <= 0) {
        finishDrawing();
        // The last drawing of the round is done: "Time's up..." (fills the pause before the reveal), for
        // everyone, once; the two recordings take turns round by round.
        if (p.drawStep === p.drawSteps && dr.revealVo !== dr.key && p.endsAt - net.hostNow() > -1500) {
          dr.revealVo = dr.key;
          dr.revealAt = performance.now();
          playSample(p.round % 2 ? 'reveal-01' : 'reveal-02', 1.1);
        }
      }
    }
    if (p.phase === 'matchup') tickMatchupClock(p);
  }
  setInterval(tickClocks, 100);

  // ---------- Matchups: two drawings head to head (or everyone's, in the final) ----------
  const mu = { key: null, step: null, timers: [], stops: [], picks: new Set(), cast: false, strokes: null, discussing: false };
  const later = (ms, fn) => { mu.timers.push(setTimeout(fn, Math.max(0, ms))); };
  function clearMuTimers() {
    mu.timers.forEach(clearTimeout);
    mu.timers = [];
    mu.stops.forEach((s) => s());
    mu.stops = [];
  }
  function hideMatchup() {
    clearMuTimers();
    mu.key = null;
    mu.step = null;
    $('matchup-view').hidden = true;
  }
  // Seconds into the current step (late joiners pick it up part-way).
  const stepElapsed = (m) => Math.max(0, (m.stepMs - Math.max(0, m.stepEndsAt - net.hostNow())) / 1000);
  const frames = () => [...document.querySelectorAll('#mu-drawings .frame')];

  function showMatchup(p, force) {
    const m = p.matchup;
    if (!m) return;
    $('matchup-view').hidden = false;
    const key = `${state.game.id}:${p.round}:${m.index}`;
    const fresh = mu.key !== key;
    if (fresh) {
      clearMuTimers();
      mu.key = key;
      mu.step = null;
      mu.picks = new Set();
      mu.cast = false;
      mu.discussing = false;
      mu.strokes = m.drawings.map((d) => d.strokes || []);
      buildMatchup(p, m);
    } else if (m.drawings.some((d) => d.strokes)) {
      mu.strokes = m.drawings.map((d) => d.strokes || []);
    }
    if (mu.step !== m.step || force) {
      mu.step = m.step;
      if (m.step === 'show') runShow(m);
      if (m.step === 'vote') runVote(m);
      if (m.step === 'reveal') runReveal(m);
    }
    renderVotes(m);
  }

  function buildMatchup(p, m) {
    $('mu-count').innerHTML = m.final ? `The final · round <b>${p.round}</b>` : `Round <b>${p.round}</b> · ${m.index + 1} of ${m.count}`;
    $('mu-by').textContent = m.writer ? (m.writer.id === state.playerId ? (isArtist(m) ? 'Your own prompt' : 'You asked them to draw') : `${m.writer.name} asked them to draw`) : (m.final ? 'Everyone drew' : 'From the ideas jar');
    $('mu-by').style.setProperty('--pc', m.writer ? m.writer.color : '');
    $('mu-prompt-text').textContent = m.prompt;
    const box = $('mu-drawings');
    box.classList.toggle('final', !!m.final);
    box.classList.toggle('many', m.drawings.length > 4);
    const cards = m.drawings.map((d, i) => {
      const el = document.createElement('button');
      el.type = 'button';
      el.className = `frame${d.empty ? ' empty' : ''}`;
      el.dataset.i = i;
      el.disabled = true;
      el.innerHTML = `<span class="paper"><canvas aria-hidden="true"></canvas>${d.empty ? '<span class="blank-note">(blank page)</span>' : ''}</span><span class="stamp" aria-hidden="true"></span>
        <span class="frame-letter">${m.final ? i + 1 : 'AB'[i]}</span>
        <span class="frame-voters"></span>
        <span class="frame-author"></span>
        <span class="frame-points"></span>`;
      el.setAttribute('aria-label', `Drawing ${m.final ? i + 1 : 'AB'[i]}`);
      el.addEventListener('click', () => pick(i));
      return el;
    });
    if (!m.final && cards.length === 2) {
      const or = document.createElement('span');
      or.className = 'mu-or';
      or.setAttribute('aria-hidden', 'true');
      or.textContent = 'OR';
      cards.splice(1, 0, or);
    }
    box.replaceChildren(...cards);
    $('mu-cast').hidden = true;
    $('mu-help').textContent = '';
    $('mu-banner').hidden = true;
  }

  function runShow(m) {
    const t = stepElapsed(m);
    const fs = frames();
    fs.forEach((f) => f.classList.remove('in', 'picked', 'mine', 'win', 'lose', 'crumpled', 'tie', 'queued', 'live'));
    const or = document.querySelector('#mu-drawings .mu-or');
    if (or) or.classList.remove('in');
    if (t < 0.3) {
      replay($('mu-prompt'), 'pop');
      if (performance.now() - (dr.revealAt || 0) > 3500) playSfx('whistle'); // not over the time's-up voice
      announce(`${m.writer ? `${m.writer.name}'s prompt` : 'The prompt'}: ${m.prompt}`);
    }
    // Head to head: drawing A replays, then OR, then drawing B. The final: every page goes up blank, then each
    // drawing replays in turn (outlined while it's being drawn).
    const plan = Engine.finalShowPlan(fs.length);
    const slots = m.final ? fs.map((_, i) => [plan.start + i * plan.per, plan.per - 0.4]) : [[1.8, 4], [6.6, 4]];
    if (m.final) {
      later((0.4 - t) * 1000, () => fs.forEach((f, i) => {
        f.classList.add('in');
        if (t < slots[i][0]) f.classList.add('queued');
      }));
    }
    fs.forEach((f, i) => {
      const [at, secs] = slots[i] || [1.8, 4];
      later((at - t) * 1000, () => {
        f.classList.add('in');
        f.classList.remove('queued');
        const canvas = f.querySelector('canvas');
        const into = Math.max(0, t - at) * 1000;
        if (into >= secs * 1000) Draw.render(canvas, mu.strokes[i]);
        else {
          if (into < 200) playSfx('scribble');
          if (m.final) {
            f.classList.add('live');
            later((at + secs - t) * 1000, () => f.classList.remove('live'));
          }
          mu.stops.push(Draw.replay(canvas, mu.strokes[i], secs * 1000, into));
        }
      });
    });
    if (or) later((6.2 - t) * 1000, () => { or.classList.add('in'); if (6.2 - t > -0.2) playSfx('pop'); });
    $('mu-title').textContent = 'Watch closely...';
  }

  const isArtist = (m) => (m.artists || []).includes(state.playerId);
  const canVote = (m) => (m.voters || []).includes(state.playerId);
  const myDrawing = (m) => (m.final ? m.drawings.findIndex((d) => d.authorId === state.playerId) : -1);
  // Makes sure every drawing is on screen in full (for anyone arriving after the replay).
  function settleDrawings() {
    frames().forEach((f, i) => {
      const waiting = f.classList.contains('queued');
      f.classList.remove('queued', 'live');
      if (f.classList.contains('in') && !waiting) return;
      f.classList.add('in');
      Draw.render(f.querySelector('canvas'), mu.strokes[i]);
    });
    document.querySelectorAll('#mu-drawings .mu-or').forEach((o) => o.classList.add('in'));
  }

  function runVote(m) {
    clearMuTimers();
    settleDrawings();
    const fs = frames();
    const mine = myDrawing(m);
    if (mine >= 0) fs[mine].classList.add('mine');
    const voting = canVote(m) && !(m.voted || []).includes(state.playerId);
    fs.forEach((f, i) => { f.disabled = !voting || i === mine; });
    $('mu-title').textContent = m.final ? 'Pick your favourites!' : 'Vote!';
    if (isArtist(m) && canVote(m)) $('mu-help').textContent = 'Both attempts are yours. Which one is closer?';
    else if (isArtist(m)) $('mu-help').textContent = "That's your drawing up there. Sit tight while the others vote!";
    else if (!canVote(m)) $('mu-help').textContent = 'Watch the votes come in...';
    else if (m.final) $('mu-help').textContent = m.picks === 1 ? 'Pick your favourite (not your own), then cast your vote.' : `Pick up to ${m.picks} favourites (not your own), then cast your votes.`;
    else $('mu-help').textContent = 'Tap the better drawing!';
    $('mu-cast').hidden = !(m.final && voting);
    $('mu-cast').disabled = true;
    announce(isArtist(m) && canVote(m) ? 'Pick your closer attempt.' : isArtist(m) ? 'Your drawing is up. The others are voting.' : m.final ? (m.picks === 1 ? 'Pick your favourite.' : `Pick up to ${m.picks} favourites.`) : 'Vote for the better drawing.');
  }

  function pick(i) {
    const m = state.phase && state.phase.matchup;
    if (!m || m.step !== 'vote' || !canVote(m) || mu.cast) return;
    if (m.final) {
      if (mu.picks.has(i)) mu.picks.delete(i);
      else if (mu.picks.size < m.picks) mu.picks.add(i);
      frames().forEach((f, j) => f.classList.toggle('picked', mu.picks.has(j)));
      $('mu-cast').disabled = !mu.picks.size;
      $('mu-cast').textContent = mu.picks.size ? `Cast my ${mu.picks.size} vote${mu.picks.size > 1 ? 's' : ''}` : 'Cast my votes';
      playSfx('pop');
      return;
    }
    mu.cast = true;
    net.emit('input', { type: 'vote', matchup: m.index, choice: i === 0 ? 'a' : 'b' });
    frames().forEach((f, j) => {
      f.classList.toggle('picked', j === i);
      f.disabled = true;
    });
    $('mu-help').textContent = 'Vote in. Fingers crossed...';
    playSfx('pop');
  }
  $('mu-cast').addEventListener('click', () => {
    const m = state.phase && state.phase.matchup;
    if (!m || !m.final || !mu.picks.size || mu.cast) return;
    mu.cast = true;
    net.emit('input', { type: 'vote', matchup: m.index, choices: [...mu.picks] });
    frames().forEach((f) => { f.disabled = true; });
    $('mu-cast').hidden = true;
    $('mu-help').textContent = 'Votes in. Fingers crossed...';
    playSfx('submit');
  });

  // Voters' faces on the drawings they picked (live while voting, final at the reveal).
  function renderVotes(m) {
    const fs = frames();
    m.drawings.forEach((d, i) => {
      const box = fs[i] && fs[i].querySelector('.frame-voters');
      if (!box) return;
      const ids = d.voters.map((v) => v.id).join();
      if (box.dataset.ids === ids) return;
      const before = box.dataset.ids ? box.dataset.ids.split(',').filter(Boolean).length : 0;
      box.dataset.ids = ids;
      box.innerHTML = d.voters.map((v, k) => `<span class="voter${k >= before ? ' new' : ''}" title="${esc(v.name)}" style="--pc:${v.color}">${avatarImg(v.name)}</span>`).join('');
      if (d.voters.length > before && m.step === 'vote') playSfx('bloop');
    });
  }

  // Creases for a crumpled page: random folds (a dark valley with a light ridge beside it) and shaded facets
  // between them, in three layers that appear as the paper is screwed up tighter.
  function creaseSvg(folds) {
    const rnd = (a, b) => a + Math.random() * (b - a);
    const edge = () => {
      const side = Math.floor(Math.random() * 4);
      const t = rnd(0, 1);
      const W = Draw.W;
      const H = Draw.H;
      return side === 0 ? [t * W, 0] : side === 1 ? [W, t * H] : side === 2 ? [t * W, H] : [0, t * H];
    };
    let facets = '';
    let lines = '';
    for (let f = 0; f < folds; f++) {
      const [x0, y0] = edge();
      const [x1, y1] = edge();
      const pts = [[x0, y0]];
      const steps = 2 + Math.floor(Math.random() * 3);
      for (let j = 1; j < steps; j++) {
        const t = j / steps;
        pts.push([x0 + (x1 - x0) * t + rnd(-60, 60), y0 + (y1 - y0) * t + rnd(-60, 60)]);
      }
      pts.push([x1, y1]);
      const d = pts.map(([x, y]) => `${x.toFixed(0)},${y.toFixed(0)}`).join(' ');
      const off = pts.map(([x, y]) => `${(x + 5).toFixed(0)},${(y + 5).toFixed(0)}`).join(' ');
      // A facet: a sliver off the fold, in shadow or catching the light.
      const [ax, ay] = pts[Math.floor(Math.random() * pts.length)];
      const [bx, by] = pts[Math.min(pts.length - 1, 1 + Math.floor(Math.random() * (pts.length - 1)))];
      const cx = (ax + bx) / 2 + rnd(-220, 220);
      const cy = (ay + by) / 2 + rnd(-170, 170);
      facets += Math.random() < 0.6
        ? `<polygon points="${ax.toFixed(0)},${ay.toFixed(0)} ${bx.toFixed(0)},${by.toFixed(0)} ${cx.toFixed(0)},${cy.toFixed(0)}" fill="rgba(31,42,68,${rnd(0.08, 0.22).toFixed(2)})"/>`
        : `<polygon points="${ax.toFixed(0)},${ay.toFixed(0)} ${bx.toFixed(0)},${by.toFixed(0)} ${cx.toFixed(0)},${cy.toFixed(0)}" fill="rgba(255,255,255,${rnd(0.35, 0.6).toFixed(2)})"/>`;
      lines += `<polyline points="${off}" fill="none" stroke="rgba(255,255,255,0.95)" stroke-width="5" stroke-linejoin="round"/>`
        + `<polyline points="${d}" fill="none" stroke="rgba(31,42,68,${rnd(0.35, 0.6).toFixed(2)})" stroke-width="${rnd(3, 5.5).toFixed(1)}" stroke-linejoin="round"/>`;
    }
    return `<svg viewBox="0 0 ${Draw.W} ${Draw.H}" preserveAspectRatio="none" aria-hidden="true">${facets}${lines}</svg>`;
  }
  function addCreases(paper) {
    if (!paper) return;
    paper.querySelectorAll('.creases').forEach((c) => c.remove());
    [5, 6, 8].forEach((n, i) => {
      const layer = document.createElement('span');
      layer.className = `creases c${i + 1}`;
      layer.innerHTML = creaseSvg(n);
      paper.append(layer);
    });
  }

  // The reveal: who drew what, the points, an "X wins!" stamp for the winner, and the loser crumpled up.
  function runReveal(m) {
    keepForGallery(m);
    clearMuTimers();
    settleDrawings();
    const fs = frames();
    fs.forEach((f) => { f.disabled = true; f.classList.remove('picked'); });
    $('mu-cast').hidden = true;
    $('mu-title').textContent = 'The verdict';
    $('mu-help').textContent = '';
    const elapsed = stepElapsed(m);
    const k = elapsed < 1 ? 1 : 0; // late arrivals see it settled
    m.drawings.forEach((d, i) => {
      const f = fs[i];
      if (!f) return;
      const who = d.author;
      f.querySelector('.frame-author').innerHTML = who ? `${avatarImg(who.name, 'author-av', who.color)}<span>${esc(who.id === state.playerId ? 'You' : who.name)}${d.attempt ? ` · attempt ${d.attempt}` : ''}</span>` : '';
      f.style.setProperty('--pc', who ? who.color : '#888');
      f.querySelector('.frame-points').textContent = d.points ? `+${d.points}` : '';
    });
    const winners = m.drawings.map((d, i) => (d.winner ? i : -1)).filter((i) => i >= 0);
    const tie = winners.length > 1;
    later(k * 900, () => {
      fs.forEach((f, i) => f.classList.add('named'));
      if (m.practice) return;
      winners.forEach((i) => {
        const f = fs[i];
        f.classList.add('win');
        const d = m.drawings[i];
        const who = d.author;
        const text = tie ? 'Dead heat' : d.attempt ? `Attempt ${d.attempt} wins!`
          : !who ? 'Winner!' : who.id === state.playerId ? 'You win!' : `${who.name} wins!`;
        const stamp = f.querySelector('.stamp');
        stamp.textContent = text;
        stamp.classList.toggle('long', text.length > 14);
      });
      if (winners.length && k) playSfx('stamp');
    });
    // The loser (no votes in the final) is screwed up into a ball and tossed.
    const losers = m.practice ? [] : m.final ? m.drawings.map((d, i) => (!d.voters.length ? i : -1)).filter((i) => i >= 0)
      : tie ? [] : m.drawings.map((_, i) => i).filter((i) => !winners.includes(i));
    later(k * 1900, () => {
      losers.forEach((i) => {
        const paper = fs[i].querySelector('.paper');
        if (k) {
          addCreases(paper);
          // Once it's been thrown, it's gone (no leftover box below the screen).
          paper.addEventListener('animationend', (e) => {
            if (e.animationName === 'crumple') fs[i].classList.replace('crumple', 'crumpled');
          });
        }
        fs[i].classList.add(k ? 'crumple' : 'crumpled');
      });
      if (losers.length && k) playSfx('crumple');
    });
    // Banners: a clean sweep, the writer's close-fight bonus, or practice.
    const notes = [];
    if (m.practice) notes.push(m.friendly ? 'Practice: nobody to vote, no points.' : 'Nobody voted. No points this time.');
    else if (m.friendly) {
      const short = Engine.SCORING_PLAYERS - ((state.phase && state.phase.players) || []).length;
      notes.push(`Practice round: no points. Invite ${short > 1 ? `${short} more mates` : 'one more mate'} to play for real.`);
    }
    if (m.cleanSweep) notes.push(`Clean sweep! +${Engine.CLEAN_SWEEP_BONUS} bonus.`);
    if (m.writerPoints && m.writer) notes.push(`A close one! +${m.writerPoints} for ${m.writer.id === state.playerId ? 'you' : m.writer.name}, for a great prompt.`);
    later(k * 2600, () => {
      $('mu-banner').hidden = !notes.length;
      $('mu-banner').innerHTML = notes.map((n) => `<span>${esc(n)}</span>`).join('');
      if (m.cleanSweep && k) playSfx('win');
    });
    const winNames = winners.map((i) => m.drawings[i].author && m.drawings[i].author.name).filter(Boolean);
    announce(m.practice ? 'Nobody voted.' : tie ? `A dead heat between ${winNames.join(' and ')}.` : winNames.length ? `${winNames[0]} wins this one.` : 'No winner.');
    // Then time to talk it over, with Continue.
    later(k * 4000, () => { mu.discussing = true; tickClocks(); });
  }

  // The corner: the vote countdown; at the reveal, Continue for players (the host moves everyone on at once;
  // anyone else is marked ready) and the countdown for the crowd.
  function tickMatchupClock(p) {
    const m = p.matchup;
    const clock = $('mu-clock');
    const btn = $('next-btn');
    const left = Math.max(0, m.stepEndsAt - net.hostNow());
    const secs = Math.ceil(left / 1000);
    btn.hidden = true;
    if (m.step === 'vote') {
      clock.textContent = String(secs);
      clock.classList.toggle('panic', secs <= 3);
    } else if (m.step === 'reveal' && mu.discussing) {
      const canContinue = amPlaying(p);
      clock.textContent = canContinue ? '' : String(secs);
      clock.classList.remove('panic');
      btn.hidden = !canContinue;
      $('next-secs').textContent = String(Math.max(1, secs));
      const ready = m.ready || [];
      const waiting = !isHost() && ready.includes(state.playerId);
      $('next-label').textContent = waiting ? `Ready ${ready.length}/${(p.players || []).length}` : 'Continue';
      btn.classList.toggle('waiting', waiting);
      btn.disabled = waiting;
    } else {
      clock.textContent = '';
      clock.classList.remove('panic');
    }
  }
  $('next-btn').addEventListener('click', () => {
    const p = state.phase;
    if (!p || !p.matchup) return;
    if (isHost()) $('next-btn').hidden = true;
    net.emit('input', { type: 'next', matchup: p.matchup.index });
  });

  // ---------- Scoreboard ----------
  let nextRoundTimer = null;
  function showStandings(p) {
    const last = p.round >= p.rounds;
    $('standings-kicker').textContent = `Round ${p.round} of ${p.rounds}`;
    $('standings-title').textContent = last ? 'Final scores' : 'Scoreboard';
    $('standings-table').innerHTML = p.roundResults.map((r, i) => `<div class="standing" style="--pc:${r.color};animation-delay:${0.08 * i}s">`
      + `<span class="pl">${i + 1}</span>${avatarImg(r.name, 'st-av', r.color)}<span class="nm">${esc(r.id === state.playerId ? `${r.name} (You)` : r.name)}</span>`
      + `<span class="gain">+${r.gained}</span><span class="tot">${r.total}</span></div>`).join('');
    $('standings-next').textContent = last ? 'And the winner is...' : (p.round + 1 === p.rounds ? 'Next up: the final!' : `Round ${p.round + 1} is next: fresh prompts.`);
    renderNextRound(p);
    $('standings-overlay').classList.add('show');
  }
  function renderNextRound(p) {
    const box = $('next-round');
    const between = p.round < p.rounds && Array.isArray(p.nextPlayers);
    box.hidden = !between;
    clearInterval(nextRoundTimer);
    if (!between) return;
    const amPlayer = p.nextPlayers.includes(state.playerId);
    const ready = p.nextReady || [];
    const imIn = ready.includes(state.playerId);
    const btn = $('next-round-btn');
    btn.hidden = !amPlayer;
    btn.disabled = imIn;
    btn.textContent = imIn ? 'Ready ✓' : "I'm ready";
    const tick = () => {
      if (state.phase !== p) return clearInterval(nextRoundTimer);
      const secs = Math.max(0, Math.ceil((p.standingsEndsAt - net.hostNow()) / 1000));
      const waiting = p.nextPlayers.length - ready.length;
      $('next-round-status').innerHTML = `${ready.length} of ${p.nextPlayers.length} ready · starts in <b>${secs}s</b>${waiting ? ' or when everyone is ready' : ''}`;
    };
    tick();
    nextRoundTimer = setInterval(tick, 250);
  }
  $('next-round-btn').addEventListener('click', () => {
    const p = state.phase;
    if (!p || p.phase !== 'standings') return;
    $('next-round-btn').disabled = true;
    net.emit('input', { type: 'nextRound', round: p.round });
    playSfx('submit');
  });

  // ---------- The drawings, to take home ----------
  // Every revealed matchup is kept (with the artists' names), so the results can offer them all as a zip of
  // labelled PNGs. Only what this browser saw: someone joining late gets the drawings from then on.
  const gallery = { game: null, items: new Map() };
  function keepForGallery(m) {
    const p = state.phase;
    if (!p || !state.game) return;
    const key = `${p.round}:${m.index}`;
    if (gallery.items.has(key)) return;
    gallery.items.set(key, {
      round: p.round,
      final: !!m.final,
      prompt: m.prompt,
      drawings: m.drawings.map((d, i) => ({
        name: d.author ? d.author.name : 'Someone',
        attempt: d.attempt,
        winner: !!d.winner && !m.practice,
        tie: m.drawings.filter((x) => x.winner).length > 1,
        strokes: (mu.strokes && mu.strokes[i]) || [],
      })),
    });
  }

  const CARD_W = Draw.W + 100;
  const CARD_H = 840;
  async function drawingCard(item, d) {
    await Promise.all(['40px Schoolbell', '800 26px Archivo', '900 30px Archivo'].map((f) => document.fonts.load(f).catch(() => {})));
    const c = document.createElement('canvas');
    c.width = CARD_W;
    c.height = CARD_H;
    const ctx = c.getContext('2d');
    // Exercise-book paper with the red margin
    ctx.fillStyle = '#fbfaf4';
    ctx.fillRect(0, 0, CARD_W, CARD_H);
    ctx.strokeStyle = 'rgba(43, 95, 180, 0.11)';
    ctx.lineWidth = 1;
    for (let x = 0.5; x < CARD_W; x += 26) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, CARD_H); ctx.stroke(); }
    for (let y = 0.5; y < CARD_H; y += 26) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(CARD_W, y); ctx.stroke(); }
    ctx.fillStyle = 'rgba(214, 51, 42, 0.36)';
    ctx.fillRect(25, 0, 3, CARD_H);
    // The drawing on its white page (painted on its own layer, so the rubber only rubs out ink)
    const ink = document.createElement('canvas');
    ink.width = Draw.W;
    ink.height = Draw.H;
    Draw.paint(ink.getContext('2d'), d.strokes);
    ctx.save();
    ctx.shadowColor = 'rgba(31, 42, 68, 0.18)';
    ctx.shadowBlur = 24;
    ctx.shadowOffsetY = 8;
    ctx.fillStyle = '#fff';
    ctx.fillRect(50, 50, Draw.W, Draw.H);
    ctx.restore();
    ctx.drawImage(ink, 50, 50);
    // The prompt in handwriting, then who drew it
    const fitText = (text, font, max) => {
      ctx.font = font;
      if (ctx.measureText(text).width <= max) return text;
      let t = text;
      while (t.length > 1 && ctx.measureText(`${t}…`).width > max) t = t.slice(0, -1);
      return `${t.trimEnd()}…`;
    };
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = '#2b5fb4';
    ctx.fillText(fitText(item.prompt, '40px Schoolbell', Draw.W), 50, 710);
    ctx.fillStyle = '#1f2a44';
    const by = `Drawn by ${d.name}${d.attempt ? ` (attempt ${d.attempt})` : ''}`;
    ctx.fillText(fitText(by, '800 26px Archivo', Draw.W), 50, 758);
    ctx.fillStyle = '#6b7388';
    ctx.font = '700 20px Archivo';
    ctx.fillText(`${item.final ? `The final · round ${item.round}` : `Round ${item.round}`} · Approximates`, 50, 792);
    // The winner's stamp
    if (d.winner) {
      const label = (d.tie ? 'Dead heat' : d.attempt ? `Attempt ${d.attempt} wins!` : `${d.name} wins!`).toUpperCase();
      ctx.save();
      ctx.font = '900 24px Archivo';
      const w = Math.min(ctx.measureText(label).width, 300) + 28;
      ctx.translate(50 + Draw.W - w / 2 + 14, 50);
      ctx.rotate(0.14);
      ctx.fillStyle = '#fff';
      ctx.strokeStyle = '#2f8f4e';
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.roundRect(-w / 2, -22, w, 44, 9);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#2f8f4e';
      ctx.textAlign = 'center';
      ctx.fillText(label, 0, 9, 300);
      ctx.restore();
    }
    const blob = await new Promise((res) => c.toBlob(res, 'image/png'));
    return new Uint8Array(await blob.arrayBuffer());
  }

  // A minimal zip (stored, no compression: PNGs are compressed already).
  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();
  const crc32 = (data) => {
    let c = 0xffffffff;
    for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  function zip(files) {
    const enc = new TextEncoder();
    const parts = [];
    const central = [];
    let offset = 0;
    const now = new Date();
    const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
    const date = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
    files.forEach(({ name, data }) => {
      const nameBytes = enc.encode(name);
      const crc = crc32(data);
      const local = new DataView(new ArrayBuffer(30));
      local.setUint32(0, 0x04034b50, true);
      local.setUint16(4, 20, true);
      local.setUint16(6, 0x0800, true); // UTF-8 names
      local.setUint16(10, time, true);
      local.setUint16(12, date, true);
      local.setUint32(14, crc, true);
      local.setUint32(18, data.length, true);
      local.setUint32(22, data.length, true);
      local.setUint16(26, nameBytes.length, true);
      parts.push(local, nameBytes, data);
      const cen = new DataView(new ArrayBuffer(46));
      cen.setUint32(0, 0x02014b50, true);
      cen.setUint16(4, 20, true);
      cen.setUint16(6, 20, true);
      cen.setUint16(8, 0x0800, true);
      cen.setUint16(12, time, true);
      cen.setUint16(14, date, true);
      cen.setUint32(16, crc, true);
      cen.setUint32(20, data.length, true);
      cen.setUint32(24, data.length, true);
      cen.setUint16(28, nameBytes.length, true);
      cen.setUint32(42, offset, true);
      central.push(cen, nameBytes);
      offset += 30 + nameBytes.length + data.length;
    });
    const size = central.reduce((n, p) => n + p.byteLength, 0);
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, files.length, true);
    end.setUint16(10, files.length, true);
    end.setUint32(12, size, true);
    end.setUint32(16, offset, true);
    return new Blob([...parts, ...central, end], { type: 'application/zip' });
  }

  async function downloadDrawings() {
    const items = [...gallery.items.values()].sort((a, b) => a.round - b.round);
    if (!items.length) return;
    const btn = $('download-btn');
    btn.disabled = true;
    $('download-label').textContent = 'Packing up the drawings...';
    try {
      const clean = (t) => t.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '').replace(/\s+/g, ' ').trim().slice(0, 50);
      const files = [];
      let n = 0;
      for (const item of items) {
        for (const d of [...item.drawings].sort((x, y) => (x.attempt || 0) - (y.attempt || 0))) {
          if (!d.strokes.length) continue;
          n += 1;
          const name = `${String(n).padStart(2, '0')} ${item.final ? 'Final' : `Round ${item.round}`} - ${clean(d.name)}${d.attempt ? ` (attempt ${d.attempt})` : ''} - ${clean(item.prompt)}.png`;
          files.push({ name, data: await drawingCard(item, d) });
        }
      }
      if (!files.length) return;
      const url = URL.createObjectURL(zip(files));
      const a = document.createElement('a');
      a.href = url;
      const d = new Date();
      a.download = `approximates-drawings-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}.zip`;
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      playSfx('submit');
    } finally {
      btn.disabled = false;
      $('download-label').textContent = 'Download the drawings (zip)';
    }
  }
  $('download-btn').addEventListener('click', downloadDrawings);

  // ---------- Results ----------
  function updateResultsButtons() {
    $('again-btn').style.display = isHost() ? 'block' : 'none';
    $('download-btn').hidden = ![...gallery.items.values()].some((it) => it.drawings.some((d) => d.strokes.length));
    const host = everyone().find((m) => m.id === state.hostId);
    $('results-wait').textContent = isHost() ? '' : `${host ? host.name : 'The host'} can start another game.`;
  }
  function showResults({ standings, winnerIds }) {
    clearGameScreens();
    const winners = standings.filter((r) => winnerIds.includes(r.id));
    let title = standings.length === 1 ? 'Practice over. Invite some mates to score points!' : 'Nobody scored... not even approximately!';
    if (winners.length === 1) title = winners[0].id === state.playerId ? 'You drew the room!' : `${winners[0].name} drew the room!`;
    else if (winners.length > 1) title = `It's a tie! ${winners.map((w) => nameOf(w)).join(' & ')} share the glory!`;
    $('results-title').textContent = title;
    const places = standings.map((r, i) => (i && r.total === standings[i - 1].total ? null : i + 1));
    for (let i = 1; i < places.length; i++) if (places[i] === null) places[i] = places[i - 1];
    const ranked = standings.map((r, i) => ({ ...r, place: places[i] }));
    const display = ranked.length >= 2 ? [ranked[1], ranked[0], ...ranked.slice(2)] : ranked;
    const HEIGHTS = { 1: 150, 2: 112, 3: 84, 4: 62 };
    $('podium').classList.toggle('many', display.length > 4);
    $('podium').replaceChildren(...display.map((r, i) => {
      const step = document.createElement('div');
      step.className = 'step';
      step.style.setProperty('--pc', r.color);
      step.style.animationDelay = `${0.15 * (display.length - i)}s`;
      step.innerHTML = `<span class="avatar">${avatarImg(r.name, r.place === 1 ? 'hello' : '')}</span><span class="who">${esc(nameOf(r))}</span>`
        + `<div class="block" style="height:${HEIGHTS[r.place] || 60}px"><span class="place">${r.place}</span><span class="avg">${r.total}</span></div>`;
      return step;
    }));
    updateResultsButtons();
    $('results-overlay').classList.add('show');
    if (winners.length) confetti();
    // The clap always; the winner voiceover only when there's a real winner among 2 or more players (not solo).
    playWinnerSounds(winners.length && standings.length > 1 ? state.over && state.over.winnerVo : null);
  }

  // The podium: a golf clap, then a winner voiceover a couple of seconds in (the clap dips under it). The host
  // picks which voiceover so the whole room hears the same one.
  const WINNER_VO_DELAY = 2.2;
  let podiumSounds = [];
  function stopPodiumSounds() {
    podiumToken += 1;
    podiumSounds.forEach((s) => { try { s.stop(); } catch { /* done */ } });
    podiumSounds = [];
  }
  // Waits for the clap and voiceover if they're still loading, and wakes the audio up if the browser paused it,
  // so the voiceover always plays (as long as sound effects are on).
  let podiumToken = 0;
  async function playWinnerSounds(n) {
    stopPodiumSounds();
    const token = ++podiumToken;
    const a = getAudioCtx();
    if (!a) return;
    if (a.state !== 'running') await a.resume().catch(() => {});
    const voName = n ? `winner-vo-0${Math.min(Engine.WINNER_VOS, Math.max(1, n))}` : null;
    const [clap, vo] = await Promise.all([loadSample('golf-clap'), voName ? loadSample(voName) : null]);
    if (token !== podiumToken || a.state !== 'running') return;
    const t = a.currentTime + 0.05;
    const clapGain = a.createGain();
    clapGain.connect(sfxGain);
    if (vo) {
      const v = t + WINNER_VO_DELAY;
      clapGain.gain.setValueAtTime(1, v - 0.2);
      clapGain.gain.linearRampToValueAtTime(0.25, v + 0.15);
    }
    [[clap, t, clapGain], [vo, t + WINNER_VO_DELAY, sfxGain]].forEach(([buf, at, dest]) => {
      if (!buf) return;
      const src = a.createBufferSource();
      src.buffer = buf;
      src.connect(dest);
      src.start(at);
      podiumSounds.push(src);
    });
  }

  function confetti(emoji) {
    const box = $('confetti');
    if (reduceMotion()) return;
    const colours = ['#d6332a', '#2b5fb4', '#f2b82e', '#2f8f4e', '#ffffff'];
    for (let i = 0; i < (emoji ? 60 : 140); i++) {
      const c = document.createElement('div');
      c.className = emoji ? 'confetto emoji' : 'confetto';
      c.style.left = `${Math.random() * 100}%`;
      if (emoji) c.textContent = emoji[i % emoji.length];
      else c.style.background = colours[i % colours.length];
      c.style.setProperty('--dx', `${(Math.random() - 0.5) * 300}px`);
      c.style.setProperty('--rot', `${Math.random() * 1440 - 720}deg`);
      c.style.animationDuration = `${2.4 + Math.random() * 2.2}s`;
      c.style.animationDelay = `${Math.random() * 0.8}s`;
      if (!emoji && Math.random() < 0.4) { c.style.width = '8px'; c.style.height = '8px'; c.style.borderRadius = '50%'; }
      box.append(c);
    }
    setTimeout(() => box.replaceChildren(), 5600);
  }


  if (DEBUG) {
    window.__approximatesDebug = { state, net, getAudioCtx, mu, dr, wr, Draw, addCreases, get podiumSounds() { return podiumSounds; } };
    $('debug-info').hidden = false;
    setInterval(() => { $('debug-info').textContent = `${state.playerId ? state.playerId.slice(-6) : '-'} ${state.phase ? state.phase.phase : '-'} r${state.phase ? state.phase.round || 0 : 0}`; }, 500);
  }

  buildSlots();
  renderSlots();
  enterRoomFromUrl();
})();
