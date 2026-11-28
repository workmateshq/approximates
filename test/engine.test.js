const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('../public/js/engine.js');
const Ideas = require('../public/js/ideas.js');

const {
  GameRoom, ringDeal, scoreMatchup, isClose, sanitizeDrawing, sanitizePrompt, PROMPT_MAX,
  PROMPT_SECONDS, DRAW_SECONDS, GRACE_MS, NEXT_DRAWING_MS, SHOW_MS, finalShowPlan, VOTE_SECONDS, REVEAL_MS,
  CLEAN_SWEEP_BONUS, WRITER_BONUS, NEXT_ROUND_SECONDS, STANDINGS_MS, ROUNDS, MIN_PLAYERS, CANVAS_W, CANVAS_H, MAX_POINTS,
} = E;

function seeded(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeRoom({ introMs = 0, seed = 7 } = {}) {
  const sent = [];
  let tickFn = null;
  let clock = 1000;
  const room = new GameRoom('TEST', {
    broadcast: (ev, data) => sent.push({ to: '*', ev, data }),
    send: (to, ev, data) => sent.push({ to, ev, data }),
    setInterval: (fn) => { tickFn = fn; return 1; },
    clearInterval: () => { tickFn = null; },
    random: seeded(seed),
    now: () => clock,
    introMs,
  });
  const advance = (ms) => { clock += ms; if (tickFn) tickFn(); };
  const last = (ev) => [...sent].reverse().find((m) => m.ev === ev);
  return { room, sent, last, advance, now: () => clock };
}
function startedGame(players = 4, options = {}, roomOptions = {}) {
  const ctx = makeRoom(roomOptions);
  for (let i = 1; i <= players; i++) ctx.room.join(`p${i}`, `P${i}`);
  assert.ok(ctx.room.start('p1', options));
  return ctx;
}
const ids = (n) => Array.from({ length: n }, (_, i) => `p${i + 1}`);
const LINE = [[0, 1, 10, 10, 200, 200]];
// Everyone writes a prompt and presses Done.
function writeAll(ctx, n) {
  ids(n).forEach((id) => ctx.room.input(id, { type: 'prompt', round: ctx.room.round, text: `Prompt by ${id}`, done: true }));
}
// Everyone draws something and presses Done (this session).
// Everyone draws and presses done; the drawing clock always runs to the end.
function drawAll(ctx, n) {
  ids(n).forEach((id) => ctx.room.input(id, { type: 'drawing', strokes: LINE, done: true }));
  ctx.advance(ctx.room.endsAt - ctx.now() + GRACE_MS + 10);
}

test('ideas: plenty of unique suggestions and final prompts', () => {
  assert.ok(Ideas.IDEAS.length >= 100);
  assert.equal(new Set(Ideas.IDEAS).size, Ideas.IDEAS.length);
  assert.ok(Ideas.FINAL_PROMPTS.length >= 15);
});

test('the deal: nobody draws their own prompt, every prompt has 2 artists, opponents differ', () => {
  for (let n = 3; n <= 8; n++) {
    const players = ids(n);
    const deal = ringDeal(players);
    players.forEach((id, i) => {
      assert.equal(deal[id].length, 2);
      assert.ok(!deal[id].includes(i), `${id} doesn't draw their own`);
    });
    for (let p = 0; p < n; p++) assert.equal(players.filter((id) => deal[id].includes(p)).length, 2, `prompt ${p} has 2 artists`);
    players.forEach((id) => {
      const opponents = deal[id].map((p) => players.find((o) => o !== id && deal[o].includes(p)));
      assert.notEqual(opponents[0], opponents[1], `${id} faces two different people (n=${n})`);
    });
  }
});

test('drawings are kept to the page, the palette and the limits', () => {
  assert.deepEqual(sanitizeDrawing('nope'), []);
  assert.deepEqual(sanitizeDrawing([[0, 0, 5.4, 9.6, -20, 9999]]), [[0, 0, 5, 10, 0, CANVAS_H]]);
  assert.deepEqual(sanitizeDrawing([[99, 0, 1, 1, 2, 2], [0, 7, 1, 1, 2, 2], [0, 0, 1], 'x']), [], 'bad colour, size or shape');
  const huge = [[0, 0, ...Array.from({ length: MAX_POINTS * 3 }, (_, i) => i % CANVAS_W)]];
  const kept = sanitizeDrawing(huge);
  assert.equal((kept[0].length - 2) / 2, MAX_POINTS);
  assert.equal(sanitizePrompt(`  ${'a'.repeat(200)} `).length, PROMPT_MAX);
});

test('scoring: votes x 100 x round, a clean-sweep bonus, a close fight', () => {
  assert.deepEqual(scoreMatchup([3, 0], 1), { points: [300 + CLEAN_SWEEP_BONUS, 0], winners: [0], cleanSweep: true });
  assert.deepEqual(scoreMatchup([2, 2], 2).winners, [0, 1]);
  assert.equal(isClose([2, 1]), true);
  assert.equal(isClose([3, 0]), false);
  assert.equal(isClose([3, 1]), false);
});

test('starting: solo is allowed (practice)', () => {
  assert.equal(MIN_PLAYERS, 1);
  const ctx = makeRoom();
  ctx.room.join('p1', 'A');
  assert.equal(ctx.room.start('p2'), false, 'only the host starts');
  assert.ok(ctx.room.start('p1'));
  assert.equal(ctx.room.phase, 'prompt');
  assert.equal(ctx.room.phaseMs, PROMPT_SECONDS * 1000);
});

test('a round: write prompts, two drawing sessions, then a matchup per prompt', () => {
  const ctx = startedGame(4);
  ctx.room.input('p1', { type: 'prompt', round: 1, text: 'A pigeon filing a complaint' });
  ctx.room.input('p2', { type: 'prompt', round: 1, text: '  A haunted toaster  ', done: true });
  assert.deepEqual(ctx.last('phase').data.done, ['p2']);
  assert.ok(!JSON.stringify(ctx.last('phase').data).includes('haunted'), 'prompts stay secret while writing');
  ctx.advance(PROMPT_SECONDS * 1000 + GRACE_MS); // time's up: blanks get an idea
  assert.equal(ctx.room.phase, 'draw');
  assert.equal(ctx.room.drawStep, 1);
  assert.equal(ctx.room.prompts[0].text, 'A pigeon filing a complaint');
  assert.equal(ctx.room.prompts[1].text, 'A haunted toaster');
  assert.ok(ctx.room.prompts[2].auto && Ideas.IDEAS.includes(ctx.room.prompts[2].text));
  const p = ctx.last('phase').data;
  assert.equal(p.drawSteps, 2);
  assert.equal(p.assigned.p1, ctx.room.prompts[1].text, 'p1 draws p2\'s prompt first');
  // Drawing 1: everyone Done ends it early; then the "Next one!" card, then drawing 2.
  drawAll(ctx, 4);
  assert.equal(ctx.room.phase, 'between');
  ctx.advance(NEXT_DRAWING_MS);
  assert.equal(ctx.room.phase, 'draw');
  assert.equal(ctx.room.drawStep, 2);
  assert.equal(ctx.last('phase').data.assigned.p1, ctx.room.prompts[2].text, 'then p3\'s');
  // Drawing 2: nobody presses Done; the clock runs out.
  ctx.room.input('p1', { type: 'drawing', step: 2, strokes: LINE });
  ctx.advance(DRAW_SECONDS * 1000 + GRACE_MS);
  assert.equal(ctx.room.phase, 'matchup');
  assert.equal(ctx.room.matchups.length, 4);
  ctx.room.matchups.forEach((m) => {
    assert.equal(m.drawings.length, 2);
    const writer = ctx.room.prompts[m.prompt].writer;
    assert.ok(!m.drawings.some((d) => d.author === writer), 'the writer never draws their own prompt');
  });
  const empties = ctx.room.matchups.flatMap((m) => m.drawings).filter((d) => d.empty).length;
  assert.equal(empties, 3, 'drawing 2: only p1 drew');
});

test('a matchup: the strokes go out once, the writer and crowd vote, the artists can\'t, and the writer gets a close-fight bonus', () => {
  const ctx = startedGame(5);
  ctx.room.join('c1', 'Crowd');
  writeAll(ctx, 5);
  drawAll(ctx, 5);
  ctx.advance(NEXT_DRAWING_MS);
  drawAll(ctx, 5);
  assert.equal(ctx.room.phase, 'matchup');
  const show = ctx.last('phase').data.matchup;
  assert.equal(show.step, 'show');
  assert.ok(Array.isArray(show.drawings[0].strokes), 'strokes sent when the matchup starts');
  assert.equal(show.drawings[0].author, null, 'artists hidden');
  const m = ctx.room.matchup;
  const writer = ctx.room.prompts[m.prompt].writer;
  const artists = m.drawings.map((d) => d.author);
  ctx.advance(SHOW_MS);
  assert.equal(ctx.room.step, 'vote');
  assert.equal(ctx.last('phase').data.matchup.drawings[0].strokes, undefined, 'votes don\'t resend the drawings');
  assert.equal(ctx.room.input(artists[0], { type: 'vote', choice: 'a' }), false, 'artists can\'t vote');
  const voters = ctx.room.eligibleVoters();
  assert.ok(voters.includes(writer) && voters.includes('c1'));
  assert.equal(voters.length, 4); // 5 players - 2 artists + 1 crowd
  // 2 v 2: a close fight.
  voters.forEach((v, k) => ctx.room.input(v, { type: 'vote', choice: k % 2 ? 'b' : 'a' }));
  const before = ctx.room.totals.get(writer).total;
  ctx.advance(VOTE_SECONDS * 1000);
  assert.equal(ctx.room.step, 'reveal');
  const r = ctx.last('phase').data.matchup;
  assert.deepEqual(r.drawings.map((d) => d.points), [200, 200]);
  assert.equal(r.writerPoints, WRITER_BONUS);
  assert.equal(ctx.room.totals.get(writer).total, before + WRITER_BONUS);
  assert.ok(r.drawings[0].author, 'artists revealed');
});

test('the reveal: Continue (everyone ready, or the host) moves on early; otherwise the clock does', () => {
  const ctx = startedGame(3);
  writeAll(ctx, 3);
  drawAll(ctx, 3);
  ctx.advance(NEXT_DRAWING_MS);
  drawAll(ctx, 3);
  ctx.advance(SHOW_MS);
  ctx.advance(VOTE_SECONDS * 1000);
  assert.equal(ctx.room.step, 'reveal');
  assert.equal(ctx.room.mu, 0);
  ctx.room.input('p2', { type: 'next', matchup: 0 });
  assert.equal(ctx.room.mu, 0, 'one player ready');
  assert.deepEqual(ctx.last('phase').data.matchup.ready, ['p2']);
  ctx.room.input('p1', { type: 'next', matchup: 0 });
  assert.equal(ctx.room.mu, 1, 'the host moves it on');
  ctx.advance(SHOW_MS);
  ctx.advance(VOTE_SECONDS * 1000);
  ctx.advance(REVEAL_MS);
  assert.equal(ctx.room.mu, 2, 'or the clock does');
});

test('a whole game: 2 rounds, the final (one shared prompt, everyone\'s drawing, top 3 picks), then results', () => {
  const ctx = startedGame(4);
  for (let r = 1; r <= ROUNDS - 1; r++) {
    assert.equal(ctx.room.round, r);
    writeAll(ctx, 4);
    drawAll(ctx, 4);
    ctx.advance(NEXT_DRAWING_MS);
    drawAll(ctx, 4);
    while (ctx.room.phase === 'matchup') ctx.advance(30000);
    assert.equal(ctx.room.phase, 'standings');
    if (r === 1) ids(4).forEach((id) => ctx.room.input(id, { type: 'nextRound', round: r }));
    else {
      // Nobody presses ready: the clock starts the next round with everyone still in it.
      ctx.room.input('p1', { type: 'nextRound', round: r });
      ctx.advance(NEXT_ROUND_SECONDS * 1000 + 50);
      assert.deepEqual(ctx.room.order, ids(4), 'nobody sits out');
    }
  }
  assert.equal(ctx.room.round, 3);
  assert.equal(ctx.room.phase, 'draw', 'the final skips writing');
  assert.ok(Ideas.FINAL_PROMPTS.includes(ctx.room.prompts[0].text));
  assert.equal(ctx.last('phase').data.drawSteps, 1);
  drawAll(ctx, 4);
  assert.equal(ctx.room.phase, 'matchup');
  assert.equal(ctx.room.matchup.drawings.length, 4);
  assert.ok(finalShowPlan(8).ms > finalShowPlan(4).ms, 'more drawings, a longer show');
  ctx.advance(finalShowPlan(4).ms);
  const m = ctx.room.matchup;
  const mine = m.drawings.findIndex((d) => d.author === 'p1');
  assert.equal(ctx.room.input('p1', { type: 'vote', choices: [mine] }), false, 'not your own');
  const others = m.drawings.map((_, i) => i).filter((i) => i !== mine);
  assert.ok(ctx.room.input('p1', { type: 'vote', choices: others.slice(0, 3) }));
  ctx.advance(60000);
  assert.equal(ctx.room.step, 'reveal');
  ctx.room.input('p1', { type: 'next' });
  assert.equal(ctx.room.phase, 'standings');
  ctx.advance(STANDINGS_MS);
  assert.equal(ctx.room.phase, 'results');
  assert.ok(ctx.last('gameOver').data.standings.length === 4);
});

test('players and the crowd: leavers don\'t hold anything up; the host hands over', () => {
  const ctx = startedGame(4);
  ['p1', 'p2', 'p3'].forEach((id) => ctx.room.input(id, { type: 'prompt', round: 1, text: 'x', done: true }));
  ctx.room.leave('p4');
  assert.equal(ctx.room.phase, 'draw', 'everyone left had written');
  ['p2', 'p3'].forEach((id) => ctx.room.input(id, { type: 'drawing', strokes: LINE, done: true }));
  ctx.room.leave('p1');
  assert.equal(ctx.room.hostId, 'p2');
  assert.equal(ctx.room.phase, 'draw', 'the clock still runs for the rest');
  ctx.room.leave('p2');
  ctx.room.leave('p3');
  assert.notEqual(ctx.room.phase, 'draw', 'nobody left drawing: no point waiting');
});

test('renaming: a clash gets a number, empty names are refused', () => {
  const ctx = makeRoom();
  ctx.room.join('p1', 'Zak');
  ctx.room.join('p2', 'Bo');
  assert.ok(ctx.room.input('p1', { type: 'rename', name: 'Ned Kelly' }));
  assert.equal(ctx.room.members.get('p1').name, 'Ned Kelly');
  assert.ok(ctx.room.input('p2', { type: 'rename', name: 'ned kelly' }));
  assert.equal(ctx.room.members.get('p2').name, 'ned kelly 2');
  assert.equal(ctx.room.input('p1', { type: 'rename', name: '  ' }), false);
});

test('the intro (host can skip) and the final intro', () => {
  const ctx = startedGame(3, {}, { introMs: 5000 });
  assert.equal(ctx.room.phase, 'intro');
  assert.equal(ctx.room.input('p2', { type: 'skipIntro' }), false);
  assert.ok(ctx.room.input('p1', { type: 'skipIntro' }));
  assert.equal(ctx.room.phase, 'prompt');
  assert.ok(NEXT_ROUND_SECONDS > 0);
});

test('solo practice: draw your prompt twice, judge your own attempts, no points', () => {
  assert.deepEqual(ringDeal(['p1']), { p1: [0, 0] });
  assert.deepEqual(ringDeal(['p1', 'p2']), { p1: [1, 1], p2: [0, 0] });
  const ctx = makeRoom();
  ctx.room.join('p1', 'A');
  ctx.room.start('p1', { intro: false });
  ctx.room.input('p1', { type: 'prompt', round: 1, text: 'A sad robot', done: true });
  assert.equal(ctx.room.phase, 'draw');
  assert.equal(ctx.room.drawSteps, 2);
  ctx.room.input('p1', { type: 'drawing', round: 1, step: 1, strokes: [[0, 0, 1, 1, 50, 50]], done: true });
  assert.equal(ctx.room.phase, 'draw', 'done, but the clock runs out first');
  ctx.advance(DRAW_SECONDS * 1000 + GRACE_MS);
  assert.equal(ctx.room.phase, 'between');
  ctx.advance(NEXT_DRAWING_MS + 50);
  assert.equal(ctx.room.phase, 'draw');
  ctx.room.input('p1', { type: 'drawing', round: 1, step: 2, strokes: [[1, 1, 9, 9, 90, 90], [2, 0, 5, 5, 6, 6]], done: true });
  ctx.advance(DRAW_SECONDS * 1000 + GRACE_MS);
  assert.equal(ctx.room.phase, 'matchup');
  assert.equal(ctx.room.matchups.length, 1);
  const m = ctx.room.matchups[0];
  assert.equal(m.drawings.length, 2);
  assert.deepEqual(m.drawings.map((d) => d.attempt).sort(), [1, 2]);
  assert.ok(m.drawings.every((d) => !d.empty), 'both attempts kept');
  ctx.advance(SHOW_MS + 50);
  assert.equal(ctx.room.step, 'vote');
  assert.deepEqual(ctx.room.eligibleVoters(), ['p1'], 'you judge yourself');
  ctx.room.input('p1', { type: 'vote', matchup: 0, choice: 'b' });
  ctx.advance(VOTE_SECONDS * 1000);
  assert.equal(ctx.room.step, 'reveal');
  const shown = ctx.last('phase').data.matchup;
  assert.equal(shown.friendly, true);
  assert.deepEqual(shown.drawings.map((d) => d.winner), [false, true], 'the pick still wins (stamp and crumple)');
  assert.deepEqual(shown.drawings.map((d) => d.points), [0, 0]);
  assert.equal(ctx.room.totals.get('p1').total, 0);
});

test('the rainbow picker: custom #rrggbb colours are kept, anything else is dropped', () => {
  assert.deepEqual(sanitizeDrawing([['#7B3FE4', 1, 1, 1, 2, 2]]), [['#7b3fe4', 1, 1, 1, 2, 2]]);
  assert.deepEqual(sanitizeDrawing([['red', 1, 1, 1, 2, 2], ['#12345', 0, 1, 1], ['url(x)', 0, 1, 1]]), []);
});

test('done is not final: drawing again un-marks you, and the round waits', () => {
  const ctx = startedGame(3);
  writeAll(ctx, 3);
  assert.equal(ctx.room.phase, 'draw');
  ctx.room.input('p1', { type: 'drawing', round: 1, step: 1, strokes: [[0, 0, 1, 1, 5, 5]], done: true });
  ctx.room.input('p2', { type: 'drawing', round: 1, step: 1, strokes: [[0, 0, 1, 1, 5, 5]], done: true });
  ctx.room.input('p1', { type: 'drawing', round: 1, step: 1, strokes: [[0, 0, 1, 1, 5, 5], [1, 1, 9, 9, 20, 20]], done: false });
  assert.deepEqual(ctx.last('phase').data.done, ['p2']);
  ctx.room.input('p3', { type: 'drawing', round: 1, step: 1, strokes: [[0, 0, 1, 1, 5, 5]], done: true });
  ctx.room.input('p1', { type: 'drawing', round: 1, step: 1, strokes: [[0, 0, 1, 1, 5, 5], [1, 1, 9, 9, 20, 20]], done: true });
  assert.equal(ctx.room.phase, 'draw', 'everyone done, but the clock still runs');
  ctx.advance(DRAW_SECONDS * 1000 + GRACE_MS);
  assert.equal(ctx.room.phase, 'between', "time's up: on to the next drawing");
  assert.equal(ctx.room.drawings.get(`${ctx.room.promptFor('p1', 1)}:p1:1`).length, 2, 'the tweak after done counts');
});
