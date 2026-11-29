// Authoritative Approximates room logic: a head-to-head drawing party game.
//
// Rounds 1 and 2: everyone writes a prompt for someone else to draw (PROMPT, 40 s). Each prompt goes to two
// players who didn't write it (a ring deal: everyone draws two prompts, against a different opponent each
// time). Then two drawing sessions, one prompt each (DRAW, 60 s each). Then each prompt is a matchup: the
// prompt (credited to its writer), the two drawings replayed stroke by stroke, everyone except the two artists
// votes (the writer and the crowd too), then the reveal (artists, the vote split, points; the loser gets
// crumpled up), then discussion time until Continue.
// Round 3 (the final): everyone draws the same prompt (one session), all the drawings go up together, and
// everyone picks up to 3 favourites (not their own).
// Points = votes received x 100 x round; a clean sweep (every vote) earns a bonus, and a prompt's writer earns
// a bonus when its matchup is close. After rounds 1 and 2 a scoreboard; everyone plays on (all ready starts it early).
//
// Runs in the host's browser (window.ApproximatesEngine) and in Node for tests (require). It knows nothing
// about networking: the caller supplies broadcast(event, data) and send(playerId, event, data). Every deadline
// is on the host's clock (now()).
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./ideas.js'));
  else root.ApproximatesEngine = factory(root.ApproximatesIdeas);
})(typeof self !== 'undefined' ? self : this, (Ideas) => {
  const TICK_RATE = 10; // phase checks per second
  const MAX_PLAYERS = 8;
  const MIN_PLAYERS = 1; // solo works, as practice
  const SCORING_PLAYERS = 3; // two artists and someone to vote; fewer is practice (no points)
  const ROUNDS = 3; // round 3 is the final
  const PROMPT_SECONDS = 40; // write a prompt for someone else
  const DRAW_SECONDS = 60; // per drawing
  const GRACE_MS = 2000; // after a clock hits 0: drawings (and prompts) sent at the buzzer still count
  const NEXT_DRAWING_MS = 2500; // the "Next one!" card between the two drawings
  const PROMPT_MAX = 70; // characters in a prompt
  const SHOW_MS = 13000; // the prompt, drawing A replayed, OR, drawing B replayed, then a moment before the vote
  // The final: everyone's drawings replay one after another (a short intro, each in turn, then a beat).
  const finalShowPlan = (n) => {
    const per = n <= 4 ? 3.5 : 2.6;
    return { start: 1.2, per, ms: Math.round((1.2 + Math.max(1, n) * per + 1.2) * 1000) };
  };
  const VOTE_SECONDS = 15;
  const FINAL_VOTE_SECONDS = 30;
  const FINAL_PICKS = 3;
  const VOTES_IN_MS = 1500; // after the last vote lands, a beat so everyone sees it before the reveal
  const REVEAL_MS = 20000; // artists, the split, the crumple, then time to talk it over (Continue moves on)
  const POINTS_PER_VOTE = 100; // x the round number
  const CLEAN_SWEEP_BONUS = 250;
  const WRITER_BONUS = 100; // x the round number, when both drawings got votes and it was within 1
  const STANDINGS_MS = 5000; // the final scoreboard, before the podium
  const NEXT_ROUND_SECONDS = 30; // between rounds: players press "Play next round"; whoever has by then plays on
  const INTRO_MS = 32500; // how to play (the host can skip it)
  const FINAL_INTRO_MS = 14500; // before the final: what's different
  const WINNER_VOS = 3;
  const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; // no I/O to avoid confusion with 1/0
  const PLAYER_COLORS = ['#E8432E', '#2E7DD7', '#F5B400', '#3BA55C', '#9B59D0', '#EE7A1F', '#E64E9B', '#1FA9A0'];
  const NAME_MAX = 16; // characters in a player's name

  // Drawings: strokes on a 960 x 600 page (16:10), each [colour, size, x0, y0, x1, y1, ...] in whole pixels.
  const CANVAS_W = 960;
  const CANVAS_H = 600;
  // Black, red, orange, yellow, green, blue, pink, brown, grey, light grey; the last one is the eraser.
  const PALETTE = ['#1c1b19', '#d6332a', '#f07c1e', '#f2c12e', '#2f8f4e', '#2b5fb4', '#ee7fb0', '#8b5a2b', '#8a8580', '#d9d6d0', '#ffffff'];
  const CUSTOM_COLOUR = /^#[0-9a-f]{6}$/i;
  const COLOUR_NAMES = ['Black', 'Red', 'Orange', 'Yellow', 'Green', 'Blue', 'Pink', 'Brown', 'Grey', 'Light grey', 'Rubber'];
  const SIZES = [4, 10, 24];
  const MAX_STROKES = 800;
  const MAX_POINTS = 8000; // points across a whole drawing

  const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
  const cleanText = (text, max) => {
    if (typeof text !== 'string') return '';
    const clean = text.replace(CONTROL_CHARS, ' ').replace(/\s+/g, ' ').trim();
    return Array.from(clean).slice(0, max).join('').trim();
  };
  const sanitizeName = (name) => cleanText(name, NAME_MAX);
  const sanitizePrompt = (text) => cleanText(text, PROMPT_MAX);

  // A drawing from a player: kept to the page, the palette and the size limits (anything else is dropped).
  function sanitizeDrawing(strokes) {
    if (!Array.isArray(strokes)) return [];
    const out = [];
    let points = 0;
    for (const s of strokes) {
      if (out.length >= MAX_STROKES || points >= MAX_POINTS) break;
      if (!Array.isArray(s) || s.length < 4 || s.length % 2) continue;
      const [c, z] = s;
      // A palette colour by index, or a custom one from the rainbow picker as '#rrggbb'.
      const custom = typeof c === 'string' && CUSTOM_COLOUR.test(c);
      if (!custom && (!Number.isInteger(c) || c < 0 || c >= PALETTE.length)) continue;
      if (!Number.isInteger(z) || z < 0 || z >= SIZES.length) continue;
      const clean = [custom ? c.toLowerCase() : c, z];
      for (let i = 2; i + 1 < s.length && points < MAX_POINTS; i += 2) {
        const x = Math.round(Number(s[i]));
        const y = Math.round(Number(s[i + 1]));
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        clean.push(Math.max(0, Math.min(CANVAS_W, x)), Math.max(0, Math.min(CANVAS_H, y)));
        points += 1;
      }
      if (clean.length >= 4) out.push(clean);
    }
    return out;
  }

  const randInt = (n, random = Math.random) => Math.floor(random() * n);

  function generateRoomCode(isTaken = () => false) {
    for (let attempt = 0; attempt < 1000; attempt++) {
      let code = '';
      for (let i = 0; i < 4; i++) code += ROOM_CODE_ALPHABET[randInt(ROOM_CODE_ALPHABET.length)];
      if (!isTaken(code)) return code;
    }
    throw new Error('Unable to allocate a unique room code');
  }

  // The deal: player i (of N) writes prompt i, and draws prompt i+1 first and prompt i+2 second (mod N). So
  // nobody draws their own prompt, every prompt has two artists, and your two opponents are different people.
  // With fewer than 3 (practice) everyone draws the next prompt along twice: solo, that's your own. Returns
  // { [playerId]: [promptIndex, ...] } in drawing order.
  function ringDeal(playerIds) {
    const n = playerIds.length;
    const deal = {};
    playerIds.forEach((id, i) => {
      deal[id] = n >= 3 ? [(i + 1) % n, (i + 2) % n] : [(i + 1) % n, (i + 1) % n];
    });
    return deal;
  }

  // Points for one matchup. Returns per-drawing points, the winners (indexes; ties share) and whether it was a
  // clean sweep (a single winner with every vote, against at least 1 rival).
  function scoreMatchup(voteCounts, round, { sweepable = true } = {}) {
    const total = voteCounts.reduce((a, b) => a + b, 0);
    const points = voteCounts.map((v) => v * POINTS_PER_VOTE * round);
    if (!total) return { points, winners: [], cleanSweep: false };
    const top = Math.max(...voteCounts);
    const winners = voteCounts.map((v, i) => (v === top ? i : -1)).filter((i) => i >= 0);
    const cleanSweep = sweepable && voteCounts.length > 1 && winners.length === 1 && top === total;
    if (cleanSweep) points[winners[0]] += CLEAN_SWEEP_BONUS;
    return { points, winners, cleanSweep };
  }

  // The writer's bonus: a close fight (both drawings got votes, within one of each other).
  const isClose = (voteCounts) => voteCounts.length === 2 && voteCounts.every((v) => v > 0) && Math.abs(voteCounts[0] - voteCounts[1]) <= 1;

  function standingsOf(totals) {
    const standings = totals.slice().sort((a, b) => b.total - a.total || a.number - b.number);
    const top = standings.length ? standings[0].total : 0;
    const winnerIds = top > 0 ? standings.filter((r) => r.total === top).map((r) => r.id) : [];
    return { standings, winnerIds };
  }

  class GameRoom {
    /**
     * @param {string} code room code
     * @param {object} hooks broadcast(event, data), send(playerId, event, data), optional
     *   setInterval/clearInterval, random, now() (the host clock, ms), maxPlayers, introMs
     */
    constructor(code, hooks) {
      this.code = code;
      this.broadcast = hooks.broadcast;
      this.send = hooks.send;
      this.setInterval = hooks.setInterval || ((fn, ms) => setInterval(fn, ms));
      this.clearInterval = hooks.clearInterval || ((id) => clearInterval(id));
      this.random = hooks.random || Math.random;
      this.now = hooks.now || (() => Date.now());
      this.introMs = hooks.introMs; // both intro screens' length (tests use 0 to skip them)
      this.maxPlayers = Math.min(MAX_PLAYERS, hooks.maxPlayers || MAX_PLAYERS);
      this.hostId = null;
      this.members = new Map(); // id -> { id, role: 'player'|'crowd', number, name, color, seq }
      this.seq = 0;
      this.started = false;
      this.loop = null;
      this.game = 0;
      this.phase = null; // 'intro' | 'prompt' | 'draw' | 'matchup' | 'standings' | 'results' | null
      this.order = [];
      this.round = 0;
      this.ideaDeck = [];
      this.finalDeck = [];
      this.prompts = []; // this round: [{ text, writer: id|null, auto }]
      this.written = new Map(); // prompt phase: id -> { text, done }
      this.deal = {}; // id -> [promptIndex, ...] in drawing order
      this.drawStep = 0; // 1 or 2
      this.drawSteps = 0;
      this.drawings = new Map(); // `${promptIndex}:${artistId}` -> strokes
      this.drawn = new Set(); // this drawing session: who's pressed Done
      this.promptMs = PROMPT_SECONDS * 1000;
      this.drawMs = DRAW_SECONDS * 1000;
      this.endsAt = 0;
      this.phaseMs = 0;
      this.matchups = [];
      this.mu = -1;
      this.step = null; // 'show' | 'vote' | 'reveal'
      this.stepEndsAt = 0;
      this.ready = new Set(); // reveal: who's pressed Continue
      this.totals = new Map();
      this.roundResults = [];
      this.nextReady = new Set();
      this.standingsEndsAt = 0;
      this.finalRound = true;
      this.winnerVoCount = 0;
    }

    get size() {
      return this.members.size;
    }

    get players() {
      return [...this.members.values()].filter((m) => m.role === 'player').sort((a, b) => a.number - b.number);
    }

    get crowd() {
      return [...this.members.values()].filter((m) => m.role === 'crowd').sort((a, b) => a.seq - b.seq);
    }

    pickName(preferredName, exceptId = null) {
      const used = new Set([...this.members.values()].filter((m) => m.id !== exceptId).map((m) => m.name.toLowerCase()));
      const base = sanitizeName(preferredName) || 'Player';
      if (!used.has(base.toLowerCase())) return base;
      for (let n = 2; ; n++) {
        const name = `${Array.from(base).slice(0, NAME_MAX - String(n).length - 1).join('').trim()} ${n}`;
        if (!used.has(name.toLowerCase())) return name;
      }
    }

    join(id, preferredName) {
      if (this.members.has(id)) return { ok: false, error: 'Already in this room.' };
      const players = this.players;
      const member = { id, name: this.pickName(preferredName), seq: ++this.seq };
      if (!this.started && players.length < this.maxPlayers) {
        const taken = new Set(players.map((p) => p.number));
        let number = 1;
        while (taken.has(number)) number++;
        Object.assign(member, { role: 'player', number, color: PLAYER_COLORS[number - 1] });
      } else {
        Object.assign(member, { role: 'crowd', number: null, color: '#8a8a8a' });
      }
      this.members.set(id, member);
      if (!this.hostId) this.hostId = id;
      return { ok: true, payload: { playerId: id, ...this.lobbyPayload() } };
    }

    announceJoin(id) {
      this.broadcastLobby();
      if (this.started) this.send(id, 'gameStarted', this.gamePayload());
    }

    leave(id) {
      if (!this.members.get(id)) return;
      this.members.delete(id);
      if (this.members.size === 0) {
        this.destroy();
        return;
      }
      if (this.hostId === id) this.hostId = this.nextHostId();
      if (!this.started) this.fillSlots();
      else this.afterLeave();
      this.broadcastLobby();
    }

    // Someone left mid-game: don't wait for them.
    afterLeave() {
      if (this.phase === 'prompt') {
        if (this.allWritten()) this.dealDrawings();
        else this.broadcastPhase();
      } else if (this.phase === 'draw') {
        if (!this.order.some((id) => this.members.has(id))) this.afterDrawing(); // nobody left drawing
        else this.broadcastPhase();
      } else if (this.phase === 'matchup' && this.step === 'vote') {
        if (this.allVoted()) this.votesIn();
        else this.broadcastPhase();
      } else if (this.phase === 'matchup' && this.step === 'reveal') {
        if (this.allReady()) this.beginMatchup(this.mu + 1);
        else this.broadcastPhase();
      } else if (this.phase === 'standings' && this.round < ROUNDS) {
        const left = this.nextRoundPlayers();
        if (left.length && left.every((pid) => this.nextReady.has(pid))) this.startNextRound();
        else this.broadcastPhase();
      }
    }

    fillSlots() {
      for (let number = 1; number <= this.maxPlayers; number++) {
        if (this.players.some((p) => p.number === number)) continue;
        const promoted = this.crowd[0];
        if (!promoted) return;
        Object.assign(promoted, { role: 'player', number, color: PLAYER_COLORS[number - 1] });
      }
    }

    nextHostId() {
      const next = this.players[0] || this.crowd[0];
      return next ? next.id : null;
    }

    // The host starts (or restarts) the game.
    // options.promptSeconds / drawSeconds: shorter timers (testing); options.intro === false skips the intros;
    // options.minPlayers: fewer players for testing alone; options.finalRound === false: no final.
    start(requesterId, options = {}) {
      if (this.started || requesterId !== this.hostId) return false;
      const min = Number.isFinite(options.minPlayers) ? Math.max(1, options.minPlayers) : MIN_PLAYERS;
      if (this.players.length < min) return false;
      this.game += 1;
      this.started = true;
      this.order = this.players.map((p) => p.id);
      this.round = 0;
      this.ideaDeck = [];
      this.finalDeck = [];
      this.totals = new Map(this.players.map((m) => [m.id, { id: m.id, name: m.name, number: m.number, color: m.color, total: 0 }]));
      this.roundResults = [];
      this.finalRound = options.finalRound !== false;
      const clamp = (v, lo, hi, d) => (Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : d);
      this.promptMs = clamp(options.promptSeconds, 5, 120, PROMPT_SECONDS) * 1000;
      this.drawMs = clamp(options.drawSeconds, 5, 180, DRAW_SECONDS) * 1000;
      this.introsOn = options.intro !== false;
      if (this.introLength('rules') > 0) this.beginIntro('rules', false);
      else this.beginRound(false);
      this.broadcast('gameStarted', this.gamePayload());
      this.stopLoop();
      this.loop = this.setInterval(() => this.gameTick(), 1000 / TICK_RATE);
      return true;
    }

    /**
     * Input from anyone in the room:
     *   { type: 'rename', name } change your name (any time).
     *   { type: 'skipIntro' } the host skips an intro screen.
     *   { type: 'prompt', round, text, done } your prompt so far (done: finished, or false to edit it again).
     *   { type: 'drawing', round, step, strokes, done } your drawing so far (done: finished).
     *   { type: 'vote', matchup, choice: 'a'|'b' } vote in a head-to-head (not your own).
     *   { type: 'vote', matchup, choices: [index, ...] } the final: up to 3 drawings (not your own).
     *   { type: 'next', matchup } Continue at a reveal: the host moves on at once; anyone else is marked ready.
     *   { type: 'nextRound', round } ready for the next round (it starts when everyone is, or on time).
     */
    input(id, msg) {
      if (msg && msg.type === 'rename') return this.rename(id, msg.name);
      if (!msg || typeof msg !== 'object' || !this.started) return false;
      if (msg.type === 'skipIntro') return this.skipIntro(id);
      if (msg.type === 'prompt') return this.writePrompt(id, msg);
      if (msg.type === 'drawing') return this.draw(id, msg);
      if (msg.type === 'vote') return this.vote(id, msg);
      if (msg.type === 'next') return this.next(id, msg);
      if (msg.type === 'nextRound') return this.readyNextRound(id, msg.round);
      return false;
    }

    introLength(kind) {
      if (!this.introsOn) return 0;
      return this.introMs ?? (kind === 'final' ? FINAL_INTRO_MS : INTRO_MS);
    }

    beginIntro(kind, announce = true) {
      this.phase = 'intro';
      this.introKind = kind;
      this.phaseMs = this.introLength(kind);
      this.endsAt = this.now() + this.phaseMs;
      if (announce) this.broadcastPhase();
    }

    skipIntro(id) {
      if (this.phase !== 'intro' || id !== this.hostId) return false;
      this.beginRound();
      return true;
    }

    destroy() {
      this.stopLoop();
      this.started = false;
      this.phase = null;
    }

    get isFinal() {
      return this.finalRound && this.round === ROUNDS;
    }

    // An idea from the deck (never the same twice in a game, until it runs out).
    drawIdea() {
      if (!this.ideaDeck.length) this.ideaDeck = Ideas.shuffledIndexes(Ideas.IDEAS.length, this.random);
      return Ideas.IDEAS[this.ideaDeck.shift()];
    }

    // ---------- A round ----------

    beginRound(announce = true) {
      this.order = this.order.filter((id) => this.members.has(id));
      if (!this.order.length) return this.endGame();
      this.round += 1;
      this.matchups = [];
      this.mu = -1;
      this.step = null;
      this.drawings = new Map();
      if (this.isFinal) {
        // The final: everyone draws the same prompt, picked from the final deck.
        if (!this.finalDeck.length) this.finalDeck = Ideas.shuffledIndexes(Ideas.FINAL_PROMPTS.length, this.random);
        this.prompts = [{ text: Ideas.FINAL_PROMPTS[this.finalDeck.shift()], writer: null, auto: true }];
        this.deal = Object.fromEntries(this.order.map((id) => [id, [0]]));
        return this.beginDrawing(1, 1, announce);
      }
      this.written = new Map(this.order.map((id) => [id, { text: '', done: false }]));
      this.phase = 'prompt';
      this.phaseMs = this.promptMs;
      this.endsAt = this.now() + this.promptMs;
      if (announce) this.broadcastPhase();
    }

    writePrompt(id, msg) {
      if (this.phase !== 'prompt') return false;
      if (msg.round !== undefined && msg.round !== this.round) return false;
      const w = this.written.get(id);
      if (!w || !this.members.has(id)) return false;
      if (typeof msg.text === 'string') w.text = sanitizePrompt(msg.text);
      if (typeof msg.done === 'boolean' && msg.done !== w.done) {
        w.done = msg.done;
        if (this.allWritten()) return this.dealDrawings() || true;
        this.broadcastPhase();
      }
      return true;
    }

    allWritten() {
      const here = [...this.written.keys()].filter((id) => this.members.has(id));
      return here.length > 0 && here.every((id) => this.written.get(id).done);
    }

    // Time's up (or everyone's done): blank prompts get an idea from the deck, then they're dealt for drawing.
    dealDrawings() {
      const writers = this.order.filter((id) => this.members.has(id));
      if (!writers.length) return this.endGame();
      this.order = writers;
      this.prompts = writers.map((id) => {
        const w = this.written.get(id);
        return w && w.text ? { text: w.text, writer: id, auto: false } : { text: this.drawIdea(), writer: id, auto: true };
      });
      this.deal = ringDeal(writers);
      const steps = Math.max(...Object.values(this.deal).map((d) => d.length));
      this.beginDrawing(1, steps);
      return true;
    }

    beginDrawing(step, steps, announce = true) {
      this.phase = 'draw';
      this.drawStep = step;
      this.drawSteps = steps;
      // Anyone with nothing to draw this session counts as done.
      this.drawn = new Set(this.order.filter((id) => this.promptFor(id, step) === undefined));
      this.phaseMs = this.drawMs;
      this.endsAt = this.now() + this.drawMs;
      if (announce) this.broadcastPhase();
    }

    // The prompt index a player draws in a session (undefined: nothing to draw this time).
    promptFor(id, step) {
      const d = this.deal[id];
      return d ? d[step - 1] : undefined;
    }

    draw(id, msg) {
      if (this.phase !== 'draw') return false;
      if (msg.round !== undefined && msg.round !== this.round) return false;
      if (msg.step !== undefined && msg.step !== this.drawStep) return false;
      const p = this.promptFor(id, this.drawStep);
      if (p === undefined || !this.members.has(id)) return false;
      if (msg.strokes !== undefined) this.drawings.set(`${p}:${id}:${this.drawStep}`, sanitizeDrawing(msg.strokes));
      // Done just shows the others you're finished: the clock always runs out, and you can keep tweaking.
      if (msg.done === true && !this.drawn.has(id)) {
        this.drawn.add(id);
        this.broadcastPhase();
      } else if (msg.done === false && this.drawn.has(id)) {
        // Back to it: done players can keep drawing until the clock runs out.
        this.drawn.delete(id);
        this.broadcastPhase();
      }
      return true;
    }

    // A drawing session is over: the next one (after a short "Next one!" card), or the matchups.
    afterDrawing() {
      if (this.drawStep < this.drawSteps) {
        this.phase = 'between';
        this.phaseMs = NEXT_DRAWING_MS;
        this.endsAt = this.now() + NEXT_DRAWING_MS;
        this.broadcastPhase();
        return;
      }
      this.beginMatchups();
    }

    // ---------- Matchups ----------

    // Every prompt becomes a matchup, in a random order; the two drawings are shuffled so A isn't always the
    // same seat. The final is one matchup with everyone's drawing.
    beginMatchups() {
      const order = Ideas.shuffledIndexes(this.prompts.length, this.random);
      // Practice (under 3 players): the same artist has two attempts at a prompt, and nobody scores.
      const practice = this.order.length < SCORING_PLAYERS;
      this.matchups = order.map((pi) => {
        const entries = [];
        this.order.forEach((id) => (this.deal[id] || []).forEach((q, k) => { if (q === pi) entries.push({ author: id, step: k + 1 }); }));
        const repeat = new Set(entries.map((e) => e.author)).size < entries.length;
        const drawings = Ideas.shuffledIndexes(entries.length, this.random).map((k) => {
          const { author, step } = entries[k];
          const strokes = this.drawings.get(`${pi}:${author}:${step}`) || [];
          return { author, attempt: repeat ? step : null, strokes, empty: !strokes.length, voters: [] };
        });
        return { prompt: pi, final: this.isFinal, practice, drawings, votes: new Map(), result: null };
      }).filter((m) => m.drawings.length);
      this.phase = 'matchup';
      this.beginMatchup(0);
    }

    beginMatchup(index) {
      if (index >= this.matchups.length) return this.closeRound();
      this.mu = index;
      this.step = 'show';
      this.ready = new Set();
      this.stepEndsAt = this.now() + (this.matchup.final ? finalShowPlan(this.matchup.drawings.length).ms : SHOW_MS);
      this.broadcastPhase();
    }

    get matchup() {
      return this.matchups[this.mu] || null;
    }

    // Who can vote: everyone here who didn't draw one of its drawings (the writer and the crowd too). In the
    // final you vote for anyone but yourself, so you need at least one drawing that isn't yours.
    eligibleVoters() {
      const m = this.matchup;
      if (!m) return [];
      const artists = new Set(m.drawings.map((d) => d.author));
      const voters = [...this.members.keys()].filter((id) => (m.final ? m.drawings.some((d) => d.author !== id) : !artists.has(id)));
      // Solo practice: you judge your own two attempts.
      if (!voters.length && m.practice && !m.final && m.drawings.length > 1) return [...this.members.keys()];
      return voters;
    }

    openVote() {
      const m = this.matchup;
      this.step = 'vote';
      this.stepEndsAt = this.now() + (m.final ? FINAL_VOTE_SECONDS : VOTE_SECONDS) * 1000;
      if (!this.eligibleVoters().length) return this.reveal();
      this.broadcastPhase();
    }

    vote(id, msg) {
      const m = this.matchup;
      if (this.phase !== 'matchup' || this.step !== 'vote' || !m) return false;
      if (msg.matchup !== undefined && msg.matchup !== this.mu) return false;
      if (!this.eligibleVoters().includes(id)) return false;
      let picks;
      if (m.final) {
        if (!Array.isArray(msg.choices)) return false;
        picks = [...new Set(msg.choices.filter((i) => Number.isInteger(i) && i >= 0 && i < m.drawings.length && m.drawings[i].author !== id))];
        if (!picks.length || picks.length > FINAL_PICKS) return false;
      } else {
        const i = msg.choice === 'a' ? 0 : msg.choice === 'b' ? 1 : -1;
        if (i < 0 || i >= m.drawings.length) return false;
        picks = [i];
      }
      m.votes.set(id, picks);
      if (this.allVoted()) this.votesIn();
      else this.broadcastPhase();
      return true;
    }

    votesIn() {
      this.stepEndsAt = Math.min(this.stepEndsAt, this.now() + VOTES_IN_MS);
      this.broadcastPhase();
    }

    allVoted() {
      const voters = this.eligibleVoters();
      const m = this.matchup;
      return voters.length > 0 && voters.every((v) => m.votes.has(v));
    }

    reveal() {
      const m = this.matchup;
      m.drawings.forEach((d) => { d.voters = []; });
      m.votes.forEach((picks, voter) => picks.forEach((i) => m.drawings[i].voters.push(voter)));
      const counts = m.drawings.map((d) => d.voters.length);
      const practice = !m.votes.size;
      const scored = scoreMatchup(counts, this.round, { sweepable: !m.final });
      if (m.practice) {
        scored.points = scored.points.map(() => 0);
        scored.cleanSweep = false;
      }
      const winners = practice ? [] : scored.winners;
      const prompt = this.prompts[m.prompt];
      const writerPoints = !m.final && !practice && !m.practice && prompt && prompt.writer && !prompt.auto && isClose(counts) ? WRITER_BONUS * this.round : 0;
      m.result = { points: scored.points, winners, cleanSweep: scored.cleanSweep, practice, writerPoints };
      m.drawings.forEach((d, i) => {
        const t = this.totals.get(d.author);
        if (t && scored.points[i]) t.total += scored.points[i];
      });
      if (writerPoints) {
        const t = this.totals.get(prompt.writer);
        if (t) t.total += writerPoints;
      }
      this.step = 'reveal';
      this.ready = new Set();
      this.stepEndsAt = this.now() + REVEAL_MS;
      this.broadcastPhase();
    }

    // Continue at a reveal: the host moves on at once; anyone else who's playing is marked ready, and it moves
    // on when every player is.
    next(id, msg) {
      if (this.phase !== 'matchup' || this.step !== 'reveal') return false;
      if (msg.matchup !== undefined && msg.matchup !== this.mu) return false;
      if (id !== this.hostId && !this.order.includes(id)) return false;
      this.ready.add(id);
      if (id === this.hostId || this.allReady()) this.beginMatchup(this.mu + 1);
      else this.broadcastPhase();
      return true;
    }

    allReady() {
      const here = this.order.filter((id) => this.members.has(id));
      return here.length > 0 && here.every((id) => this.ready.has(id));
    }

    // ---------- Between rounds ----------

    closeRound() {
      const gained = new Map();
      this.matchups.forEach((m) => {
        m.drawings.forEach((d, i) => gained.set(d.author, (gained.get(d.author) || 0) + ((m.result && m.result.points[i]) || 0)));
        const prompt = this.prompts[m.prompt];
        if (m.result && m.result.writerPoints && prompt) gained.set(prompt.writer, (gained.get(prompt.writer) || 0) + m.result.writerPoints);
      });
      this.roundResults = [...this.totals.values()].filter((t) => this.order.includes(t.id))
        .map((t) => ({ ...t, gained: gained.get(t.id) || 0 }))
        .sort((a, b) => b.total - a.total || a.number - b.number);
      this.phase = 'standings';
      this.mu = -1;
      this.step = null;
      this.nextReady = new Set();
      this.standingsEndsAt = this.now() + (this.round >= ROUNDS || (!this.finalRound && this.round >= ROUNDS - 1) ? STANDINGS_MS : NEXT_ROUND_SECONDS * 1000);
      this.broadcastPhase();
    }

    get lastRound() {
      return this.finalRound ? ROUNDS : ROUNDS - 1;
    }

    nextRoundPlayers() {
      return this.order.filter((id) => this.members.has(id));
    }

    readyNextRound(id, round) {
      if (this.phase !== 'standings' || this.round >= this.lastRound) return false;
      if (round !== undefined && round !== this.round) return false;
      if (!this.nextRoundPlayers().includes(id) || this.nextReady.has(id)) return false;
      this.nextReady.add(id);
      if (this.nextRoundPlayers().every((p) => this.nextReady.has(p))) this.startNextRound();
      else this.broadcastPhase();
      return true;
    }

    startNextRound() {
      // Everyone still here plays on; "ready" only starts it sooner.
      const going = this.nextRoundPlayers();
      if (!going.length) return this.endGame();
      this.order = going;
      if (this.finalRound && this.round + 1 === ROUNDS && this.introLength('final') > 0) this.beginIntro('final');
      else this.beginRound();
    }

    gameTick() {
      if (!this.started) return;
      const now = this.now();
      if (this.phase === 'intro') {
        if (now >= this.endsAt) this.beginRound();
      } else if (this.phase === 'prompt') {
        if (now >= this.endsAt + GRACE_MS) this.dealDrawings();
      } else if (this.phase === 'draw') {
        if (now >= this.endsAt + GRACE_MS) this.afterDrawing();
      } else if (this.phase === 'between') {
        if (now >= this.endsAt) this.beginDrawing(this.drawStep + 1, this.drawSteps);
      } else if (this.phase === 'matchup' && now >= this.stepEndsAt) {
        if (this.step === 'show') this.openVote();
        else if (this.step === 'vote') this.reveal();
        else this.beginMatchup(this.mu + 1);
      } else if (this.phase === 'standings' && now >= this.standingsEndsAt) {
        if (this.round >= this.lastRound) this.endGame();
        else this.startNextRound();
      }
    }

    endGame() {
      this.stopLoop();
      this.started = false;
      this.phase = 'results';
      this.fillSlots();
      this.winnerVoCount += 1;
      this.broadcast('gameOver', { game: this.game, winnerVo: ((this.winnerVoCount - 1) % WINNER_VOS) + 1, ...standingsOf([...this.totals.values()]) });
      this.broadcastLobby();
    }

    stopLoop() {
      if (this.loop !== null) this.clearInterval(this.loop);
      this.loop = null;
    }

    // ---------- Payloads ----------

    serializeMember(m) {
      return { id: m.id, role: m.role, number: m.number, name: m.name, color: m.color };
    }

    memberInfo(id) {
      const m = this.members.get(id) || this.totals.get(id);
      return m ? { id, name: m.name, color: m.color, number: m.number } : { id, name: 'Gone', color: '#8a8a8a', number: null };
    }

    // The current matchup as everyone sees it. Artists stay hidden until the reveal; voters show as they vote.
    // The drawings' strokes are only sent with `full` (when the matchup starts, and to anyone joining), so a
    // vote doesn't resend every drawing.
    serializeMatchup(full) {
      const m = this.matchup;
      if (!m) return null;
      const revealed = this.step === 'reveal';
      const live = new Map(m.drawings.map((_, i) => [i, []]));
      m.votes.forEach((picks, voter) => picks.forEach((i) => live.get(i).push(voter)));
      const prompt = this.prompts[m.prompt] || { text: '', writer: null, auto: true };
      return {
        index: this.mu,
        count: this.matchups.length,
        step: this.step,
        stepEndsAt: this.stepEndsAt,
        stepMs: this.step === 'show' ? (m.final ? finalShowPlan(m.drawings.length).ms : SHOW_MS)
          : this.step === 'vote' ? (m.final ? FINAL_VOTE_SECONDS : VOTE_SECONDS) * 1000 : REVEAL_MS,
        final: m.final,
        picks: m.final ? Math.min(FINAL_PICKS, Math.max(1, m.drawings.length - 1)) : 1,
        prompt: prompt.text,
        writer: prompt.writer ? this.memberInfo(prompt.writer) : null,
        auto: prompt.auto,
        drawings: m.drawings.map((d, i) => ({
          strokes: full ? d.strokes : undefined,
          empty: d.empty,
          voters: (revealed ? d.voters : live.get(i)).map((v) => this.memberInfo(v)),
          author: revealed ? this.memberInfo(d.author) : null,
          attempt: revealed ? d.attempt : null,
          // Your own drawing is marked for you (you can't vote for it); the client matches this to its id.
          authorId: m.final ? d.author : null,
          points: revealed ? m.result.points[i] : null,
          winner: revealed ? m.result.winners.includes(i) : null,
        })),
        artists: m.final ? null : m.drawings.map((d) => d.author),
        voters: this.eligibleVoters(),
        voted: [...m.votes.keys()],
        ready: revealed ? [...this.ready] : [],
        cleanSweep: revealed ? m.result.cleanSweep : null,
        practice: revealed ? !!m.result.practice : null,
        friendly: !!m.practice, // fewer than 3 players: no points
        writerPoints: revealed ? m.result.writerPoints : null,
      };
    }

    phasePayload(full = false) {
      const p = {
        phase: this.phase, round: this.round, rounds: this.lastRound, final: this.isFinal, now: this.now(),
        totals: [...this.totals.values()].map((t) => ({ ...t })), players: this.order.slice(),
      };
      if (this.phase === 'intro') Object.assign(p, { introKind: this.introKind, endsAt: this.endsAt, phaseMs: this.phaseMs });
      if (this.phase === 'prompt') {
        Object.assign(p, { endsAt: this.endsAt, phaseMs: this.phaseMs, done: [...this.written].filter(([, w]) => w.done).map(([id]) => id) });
      }
      if (this.phase === 'draw' || this.phase === 'between') {
        // Each player's prompt for this session (the client shows only its own).
        const step = this.phase === 'between' ? this.drawStep + 1 : this.drawStep;
        const assigned = {};
        this.order.forEach((id) => {
          const pi = this.promptFor(id, step);
          if (pi !== undefined) assigned[id] = this.prompts[pi].text;
        });
        Object.assign(p, {
          endsAt: this.endsAt, phaseMs: this.phaseMs, drawStep: step, drawSteps: this.drawSteps, assigned,
          done: this.phase === 'draw' ? [...this.drawn] : [],
        });
      }
      if (this.phase === 'matchup') p.matchup = this.serializeMatchup(full || this.step === 'show');
      if (this.phase === 'standings') {
        Object.assign(p, {
          standingsEndsAt: this.standingsEndsAt, roundResults: this.roundResults.map((r) => ({ ...r })),
          nextPlayers: this.nextRoundPlayers(), nextReady: [...this.nextReady],
        });
      }
      return p;
    }

    rename(id, name) {
      const m = this.members.get(id);
      if (!m || !sanitizeName(name)) return false;
      m.name = this.pickName(name, id);
      const t = this.totals.get(id);
      if (t) t.name = m.name;
      this.broadcastLobby();
      return true;
    }

    broadcastPhase() {
      this.broadcast('phase', this.phasePayload());
    }

    lobbyPayload() {
      return {
        roomCode: this.code,
        hostId: this.hostId,
        started: this.started,
        players: this.players.map((m) => this.serializeMember(m)),
        crowd: this.crowd.map((m) => this.serializeMember(m)),
      };
    }

    gamePayload() {
      return { game: this.game, order: this.order.slice(), ...this.phasePayload(true), ...this.lobbyPayload() };
    }

    broadcastLobby() {
      this.broadcast('lobbyUpdate', this.lobbyPayload());
    }
  }

  return {
    GameRoom,
    generateRoomCode,
    ringDeal,
    scoreMatchup,
    isClose,
    standingsOf,
    sanitizeName,
    sanitizePrompt,
    sanitizeDrawing,
    TICK_RATE,
    MAX_PLAYERS,
    MIN_PLAYERS,
    SCORING_PLAYERS,
    ROUNDS,
    PROMPT_SECONDS,
    DRAW_SECONDS,
    GRACE_MS,
    NEXT_DRAWING_MS,
    PROMPT_MAX,
    SHOW_MS,
    finalShowPlan,
    VOTE_SECONDS,
    FINAL_VOTE_SECONDS,
    FINAL_PICKS,
    VOTES_IN_MS,
    REVEAL_MS,
    POINTS_PER_VOTE,
    CLEAN_SWEEP_BONUS,
    WRITER_BONUS,
    STANDINGS_MS,
    NEXT_ROUND_SECONDS,
    INTRO_MS,
    FINAL_INTRO_MS,
    WINNER_VOS,
    PLAYER_COLORS,
    NAME_MAX,
    CANVAS_W,
    CANVAS_H,
    PALETTE,
    COLOUR_NAMES,
    SIZES,
    MAX_STROKES,
    MAX_POINTS,
  };
});
