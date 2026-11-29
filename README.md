# Approximates

A party drawing game for 3 to 8 mates, plus a voting crowd. Everyone writes something for someone else to draw, two players draw each prompt against the clock, and the room votes on whose drawing is closest. The winner gets the teacher's green **"Zak wins!"** stamp. The loser is screwed up into a ball and thrown away.

Play it at **https://workmateshq.github.io/approximates/**, or jump straight into a shared room at **https://workmateshq.github.io/approximates/mate**.

## How to play

- **Players and the crowd**: the first 8 people in a room get the P1–P8 seats. Everyone after that joins the **crowd**, and so does anyone who arrives mid-game. The crowd votes but doesn't write or draw.
- **Names**: everybody picks their own name (up to 16 characters) the first time they create or join a room. It's remembered on that device. Click your own lobby tile to change it.
- **Starting**: the host presses start. Scoring games need at least 3 players (two artists and someone to vote).
- **Practice (1 or 2 players)**: you draw the same prompt twice (solo, it's your own prompt; with 2, it's your mate's), then pick the closer attempt (solo) or your mate judges them. The stamp and the crumple still happen, but nobody scores.
- **Look**: a squared maths exercise book, with navy biro, a red margin line and the teacher's red pen.
- **Intro**: every game opens with a "How to play" screen. The host can skip it. A voiceover plays if `public/sound/intro-vo.mp3` exists; the same goes for the final's intro (`final-round-vo.mp3`).

### Rounds 1 and 2: head to head

1. **Writing (40 seconds)**: everyone writes one thing to draw, up to 70 characters. Stuck? **Give me an idea** picks one from the ideas jar. A blank prompt at time-up gets an idea from the jar too.
2. **Dealing**: each prompt goes to two other players, in a ring. Player _i_ draws prompt _i_ + 1 first, then prompt _i_ + 2, so nobody draws their own and your two opponents are different people.
3. **Drawing (60 seconds each, one at a time)**: draw the first prompt, then a "Next one!" card, then the second.
   - Ten felt-tip colours (black, red, orange, yellow, green, blue, pink, brown, grey, light grey), a rainbow swatch that opens a colour picker for any colour you like (change it whenever), a rubber and three nib sizes. **No undo**: commit to every line.
   - The clock always runs the full 60 seconds. **I'm done** shows the others you're finished; it then turns into **Edit** so you can keep tweaking (or just draw, which un-marks you too). Whatever's on the page at zero is used.
   - Drafts go to the host every few seconds, so a dropped connection doesn't lose your drawing.
4. **Matchups**: the prompts come up one at a time. The prompt is shown with who wrote it. Then drawing A replays stroke by stroke, then **OR**, then drawing B.
5. **Voting (15 seconds)**: everyone except the two artists votes, including the prompt's writer and the crowd. Voters' faces appear under the drawing they picked.
6. **The reveal**: the artists are named. The winner is stamped in green with their name (**"Zak wins!"**), and the loser is crumpled into a ball and tossed off the screen. A tie gets **Dead heat** and nobody is crumpled. In solo practice it's **"Attempt 2 wins!"**.
   - Then there's time to talk it over. Players press **Continue**: the host moves everyone on at once; anyone else is marked ready, and the matchup moves on when everyone is ready (or after 20 seconds).
7. **Scoreboard**: after each round, everyone still in the room plays on. Pressing **I'm ready** starts the next round early once everyone has; otherwise it starts after 30 seconds.

### Round 3: the final

- Everyone draws the **same** prompt from the final deck, in one 60-second session.
- All the drawings go up as a gallery of blank pages, then each one replays in turn (3.5 seconds each, or 2.6 with more than 4 players) so everyone can watch it being drawn. Everyone votes for **up to 3 favourites** (not their own) within 30 seconds.
- Drawings with no votes are crumpled. The final ends on the podium.
- **Take them home**: the results screen has **Download the drawings (zip)**, a zip of every drawing your browser saw as a labelled PNG (the prompt, who drew it, the round, and the winner's stamp).

### Scoring

- **Votes**: 100 points per vote × the round number (the final is worth triple).
- **Clean sweep**: +250 when the winner took every vote.
- **Writer bonus**: +100 × the round number to the prompt's writer when it was a close fight (both drawings got votes and they were within one vote). Ideas from the jar don't earn it.
- **Practice**: if nobody can vote on a matchup, it's shown with no points.

### Leaving and joining

- **A player leaves mid-draw**: whatever they'd drawn so far stays in play; a blank page shows as "(blank page)".
- **The host leaves**: the room hands over to another player.
- **Late joiners**: they watch and vote from the crowd.

## Prompts

The ideas jar and the final prompts are in [`public/js/ideas.js`](public/js/ideas.js): 120 ideas and 25 final prompts. There's no profanity filter; players write whatever they like.

## How it works

There is no game server. Approximates is peer-to-peer, so it runs on any static host, including GitHub Pages.

- **The host's browser runs the room** ([`public/js/engine.js`](public/js/engine.js), a `GameRoom`): who's in, dealing, the clocks, matchups, scoring and results.
- **Other players only send inputs**:
  - `prompt {round, text, done}`
  - `drawing {round, step, strokes, done}`
  - `vote {matchup, choice: 'a' | 'b'}`, or `{matchup, choices: [...]}` in the final
  - `next {matchup}`, `nextRound {round}`, `skipIntro`, `rename`
- **Drawings** are lists of strokes, `[colour, size, x0, y0, x1, y1, ...]` (the colour is a palette index, or `#rrggbb` from the picker), on an 800×600 page ([`public/js/draw.js`](public/js/draw.js)). The host clamps and limits every drawing (800 strokes, 8000 points) and every prompt, and every screen escapes text before showing it.
- **Connections**: players connect over WebRTC with [PeerJS](https://peerjs.com/) ([`public/js/net.js`](public/js/net.js)). Big messages (drawings) are split into chunks. For networks that can't connect directly, add a TURN relay in [`public/js/config.js`](public/js/config.js).
- **Audio**: one `AudioContext` with a sound-effect gain and toggle. The effects (whistle, pop, scribble, stamp) are synthesised in the browser; the time's-up voiceovers when the last drawing of a round ends (`reveal-01.mp3` and `reveal-02.mp3`, taking turns), the paper scrunch ([`public/sound/paper-scrunch.mp3`](public/sound/paper-scrunch.mp3)) and the podium golf clap ([`public/sound/golf-clap.mp3`](public/sound/golf-clap.mp3)) are recordings.

### Files

```
public/
  index.html        markup only
  404.html          GitHub Pages fallback: turns /approximates/<room> links into ?room=<room>
  css/              base.css, lobby.css, game.css, draw.css, matchup.css, overlays.css
  js/               config.js, ideas.js, engine.js, net.js, draw.js, client.js
  sound/            recorded sounds
test/               node --test suite for the engine
```

The deploy stamps `?v=__BUILD__` on every CSS and JS link in `index.html` with the commit, so players get fresh files straight after a deploy.

## Run locally

```
npm install
npm start
```

Open http://localhost:3000, create a room in one window, then join from two more windows or devices. An internet connection is still needed to reach the PeerJS service.

## Test

```
npm test
```

The tests cover the ring deal, prompt and drawing sanitising, scoring (clean sweeps, the writer bonus, ties), the full flow including the final, Continue, leavers, renaming and the intro.

**Debug URL options** (the host's URL decides):

| Option | What it does |
| --- | --- |
| `?debug&prompt=10` | 10-second writing clock |
| `&draw=15` | 15-second drawing clock |
| `&nointro` | Skip the intros |
| `&min=3` | Require at least that many players to start |
| `&nofinal` | Play without the final |

## Deploy

Every push to `main` runs the tests and publishes the `public/` folder to GitHub Pages ([`.github/workflows/pages.yml`](.github/workflows/pages.yml)).

## Credits

- **Avatars**: [“Initial Face”](https://www.dicebear.com/styles/initial-face/) by [DiceBear](https://www.dicebear.com), licensed under [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/).
- **Fonts**: [Archivo](https://fonts.google.com/specimen/Archivo) and [Schoolbell](https://fonts.google.com/specimen/Schoolbell), from Google Fonts under the SIL Open Font License.
- **Code**: built on the [Decimates](https://github.com/workmateshq/decimates) engine. All prompts are original.
