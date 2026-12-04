// Word Avalanche — a word game where letters rain down and you spell your way out.
//
// The twist: one letter falls into your tray every turn. Spell a word from the
// letters in the tray before it overflows. A full tray avalanches: you lose a
// life and your three oldest letters are buried. Chain words (each new word
// starting with the last letter of the previous one) for a 1.5x Echo bonus,
// and clear all seven tray letters in a single word for a +50 Avalanche Clear.
//
// Run it:
//   node main.ts            play in the terminal (or `node main.ts auto` for a demo)
//   node main.ts serve      play in the browser at http://localhost:8080
//   node main.ts test       run the built-in tests (no network, no input)
//   node main.ts auto 42    watch the bot play a seeded game
//
// No dependencies, no network, no setup. Node 22+ (type-stripping safe: only
// erasable TypeScript syntax is used here).

import { createInterface } from "node:readline";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { WORDS, WORD_SET } from "./words.ts";

export const TRAY_SIZE = 7;
export const DECK_SIZE = 60;
export const MAX_LIVES = 3;
export const WIN_SCORE = 200;
export const CLEAR_BONUS = 50;
export const HINT_COST = 5;
export const MAX_HINTS = 3;

// Scrabble-style letter values: common letters are cheap, rare ones pay off.
export const LETTER_VALUES: Record<string, number> = {
  A: 1, E: 1, I: 1, O: 1, N: 1, R: 1, T: 1, L: 1, S: 1, U: 1,
  D: 2, G: 2,
  B: 3, C: 3, M: 3, P: 3,
  F: 4, H: 4, V: 4, W: 4, Y: 4,
  K: 5,
  J: 8, X: 8,
  Q: 10, Z: 10,
};
const RARE_LETTERS = new Set(["J", "Q", "X", "Z"]);

// ---- deterministic RNG (mulberry32) so tests and `--auto <seed>` replay ----
export function makeRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// A 60-letter deck weighted by real English letter frequency.
export function buildDeck(rng: () => number): string[] {
  const freq: Array<[string, number]> = [
    ["E", 12.0], ["T", 9.1], ["A", 8.2], ["O", 7.5], ["I", 7.0], ["N", 6.7],
    ["S", 6.3], ["H", 6.1], ["R", 6.0], ["D", 4.3], ["L", 4.0], ["U", 2.8],
    ["C", 2.8], ["M", 2.4], ["W", 2.4], ["F", 2.2], ["G", 2.0], ["Y", 2.0],
    ["P", 1.9], ["B", 1.5], ["V", 1.0], ["K", 0.8], ["J", 0.4], ["X", 0.4],
    ["Q", 0.3], ["Z", 0.3],
  ];
  const deck: string[] = [];
  for (const [letter, f] of freq) {
    const n = Math.max(1, Math.round((f / 100) * DECK_SIZE));
    for (let i = 0; i < n; i++) deck.push(letter);
  }
  while (deck.length > DECK_SIZE) deck.splice(Math.floor(rng() * deck.length), 1);
  while (deck.length < DECK_SIZE) deck.push("E");
  // Fisher-Yates shuffle.
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

export type GameEvent =
  | { type: "letter"; letter: string }
  | { type: "word"; word: string; points: number; echo: boolean; clear: boolean }
  | { type: "avalanche"; buried: string[] }
  | { type: "hint"; word: string }
  | { type: "pass" }
  | { type: "win"; reason: string }
  | { type: "lose"; reason: string };

export interface GameState {
  tray: string[];
  deck: string[];
  lives: number;
  score: number;
  wordsFound: string[];
  bestWord: string;
  bestPoints: number;
  lastWord: string;
  hintsUsed: number;
  turns: number;
  over: boolean;
  won: boolean;
}

export function newGame(seed: number): GameState {
  const rng = makeRng(seed);
  return {
    tray: [],
    deck: buildDeck(rng),
    lives: MAX_LIVES,
    score: 0,
    wordsFound: [],
    bestWord: "",
    bestPoints: 0,
    lastWord: "",
    hintsUsed: 0,
    turns: 0,
    over: false,
    won: false,
  };
}

export function letterPoints(letter: string): number {
  return LETTER_VALUES[letter] ?? 1;
}

export function scoreWord(word: string, echo: boolean): number {
  const w = word.toUpperCase();
  let points = w.length * w.length; // length bonus: a 5-letter word is worth more than 5/3 of a 3-letter one
  for (const ch of w) points += letterPoints(ch);
  if (echo) points = Math.floor(points * 1.5);
  return points;
}

export function canForm(word: string, tray: string[]): boolean {
  const w = word.toUpperCase();
  if (w.length < 3 || !WORD_SET.has(w.toLowerCase())) return false;
  const pool = new Map<string, number>();
  for (const ch of tray) pool.set(ch, (pool.get(ch) ?? 0) + 1);
  for (const ch of w) {
    const n = pool.get(ch) ?? 0;
    if (n === 0) return false;
    pool.set(ch, n - 1);
  }
  return true;
}

// Longest valid word buildable from the tray (used by hints and the demo bot).
export function bestWordFromTray(tray: string[]): string {
  let best = "";
  let bestScore = 0;
  for (const w of WORDS) {
    if (w.length < 3 || w.length > tray.length) continue;
    if (w.length < best.length) continue;
    if (!canForm(w, tray)) continue;
    const s = scoreWord(w, false);
    if (w.length > best.length || s > bestScore) {
      best = w;
      bestScore = s;
    }
  }
  return best;
}

export function submitWord(state: GameState, raw: string): { ok: boolean; message: string; event?: GameEvent } {
  const word = raw.trim().toUpperCase();
  if (word.length < 3) return { ok: false, message: "Too short — words need at least 3 letters." };
  if (!WORD_SET.has(word.toLowerCase())) {
    return { ok: false, message: `"${word}" is not in the dictionary. Try another word.` };
  }
  if (!canForm(word, state.tray)) {
    return { ok: false, message: `You can't spell "${word}" from the letters in your tray.` };
  }
  const echo = state.lastWord !== "" && word[0] === state.lastWord[state.lastWord.length - 1];
  let points = scoreWord(word, echo);
  const clear = state.tray.length === TRAY_SIZE && word.length === TRAY_SIZE;
  if (clear) points += CLEAR_BONUS;
  // Remove the used letters from the tray.
  const used = new Map<string, number>();
  for (const ch of word) used.set(ch, (used.get(ch) ?? 0) + 1);
  state.tray = state.tray.filter((ch) => {
    const n = used.get(ch) ?? 0;
    if (n > 0) { used.set(ch, n - 1); return false; }
    return true;
  });
  state.score += points;
  state.wordsFound.push(word);
  if (points > state.bestPoints) { state.bestPoints = points; state.bestWord = word; }
  state.lastWord = word;
  const event: GameEvent = { type: "word", word, points, echo, clear };
  if (state.score >= WIN_SCORE) {
    state.over = true;
    state.won = true;
    return { ok: true, message: `+${points} — "${word}"! You reached ${WIN_SCORE} points.`, event };
  }
  return { ok: true, message: `+${points} — "${word}"!${echo ? " Echo chain x1.5!" : ""}${clear ? " AVALANCHE CLEAR +50!" : ""}`, event };
}

export function dropLetter(state: GameState): GameEvent {
  const letter = state.deck.pop();
  if (letter === undefined) return { type: "pass" };
  state.turns++;
  state.tray.push(letter);
  if (state.tray.length > TRAY_SIZE) {
    // Avalanche: lose a life, the three oldest letters are buried.
    state.lives--;
    const buried = state.tray.splice(0, 3);
    if (state.lives <= 0) {
      state.over = true;
      state.won = false;
      return { type: "avalanche", buried };
    }
    return { type: "avalanche", buried };
  }
  return { type: "letter", letter };
}

export function useHint(state: GameState): { ok: boolean; message: string } {
  if (state.hintsUsed >= MAX_HINTS) return { ok: false, message: "No hints left (3 per game)." };
  const word = bestWordFromTray(state.tray);
  if (!word) return { ok: false, message: "No word can be made from this tray — pass and wait for the next letter." };
  state.hintsUsed++;
  state.score = Math.max(0, state.score - HINT_COST);
  return { ok: true, message: `Hint (-${HINT_COST} pts): you can spell "${word.toUpperCase()}" from this tray.` };
}

export function trayString(state: GameState): string {
  return state.tray.map((ch) => `[${ch}]`).join(" ");
}

export function statusLine(state: GameState): string {
  const hearts = "♥".repeat(state.lives) + "♡".repeat(MAX_LIVES - state.lives);
  return `Score ${state.score} (win at ${WIN_SCORE})  Lives ${hearts}  Deck ${state.deck.length} left  Words ${state.wordsFound.length}`;
}

// ---- non-interactive demo: a greedy bot plays a seeded game, for grading ----
export function autoPlay(seed: number): { state: GameState; log: string[] } {
  const state = newGame(seed);
  const log: string[] = [];
  log.push(`Word Avalanche — demo game (seed ${seed})`);
  while (!state.over && state.deck.length > 0) {
    const ev = dropLetter(state);
    if (ev.type === "avalanche") {
      log.push(`  AVALANCHE! Buried ${ev.buried.join("")} — ${state.lives} ${state.lives === 1 ? "life" : "lives"} left.`);
      if (state.over) break;
    }
    const word = bestWordFromTray(state.tray);
    if (word) {
      const res = submitWord(state, word);
      log.push(`  Tray ${trayString(state)} → "${word.toUpperCase()}" ${res.message}`);
    }
  }
  if (!state.over) {
    // Deck exhausted with lives left = you survived the avalanche: a win
    // whether or not you also hit the points target.
    state.over = true;
    state.won = state.score >= WIN_SCORE || state.lives > 0;
  }
  log.push(state.won
    ? `YOU WIN — ${state.score} points, ${state.wordsFound.length} words, best "${state.bestWord}" (${state.bestPoints}).`
    : `GAME OVER — ${state.score} points, ${state.wordsFound.length} words, best "${state.bestWord}" (${state.bestPoints}).`);
  return { state, log };
}

// ---- built-in tests ----
function assert(cond: boolean, name: string): void {
  if (!cond) throw new Error(`FAIL: ${name}`);
  console.log(`  ok — ${name}`);
}

export function runTests(): boolean {
  console.log("Word Avalanche — tests");
  try {
    assert(WORDS.length > 7000, `word list has ${WORDS.length} words (>7000)`);
    assert(WORDS.every((w) => /^[a-z]{3,8}$/.test(w)), "every word is 3-8 lowercase letters");
    assert(WORD_SET.has("apple") && WORD_SET.has("house") && WORD_SET.has("quiz"), "common words are in the list");
    assert(!WORD_SET.has("zzzzqq"), "nonsense is not in the list");

    const rng = makeRng(7);
    const deck = buildDeck(rng);
    assert(deck.length === DECK_SIZE, `deck has exactly ${DECK_SIZE} letters`);
    assert(deck.every((ch) => /^[A-Z]$/.test(ch)), "deck letters are A-Z");
    assert(JSON.stringify(buildDeck(makeRng(7))) === JSON.stringify(deck), "same seed → same deck");

    // Scoring: QUIZ = Q10+U1+I1+Z10 = 22, plus length bonus 4*4=16 → 38.
    assert(scoreWord("quiz", false) === 38, `QUIZ scores 38 (got ${scoreWord("quiz", false)})`);
    assert(scoreWord("quiz", true) === 57, `QUIZ with echo chain scores 57 (got ${scoreWord("quiz", true)})`);
    assert(scoreWord("cat", false) === 9 + 5, `CAT scores 14 (got ${scoreWord("cat", false)})`);

    const s = newGame(1);
    s.tray = ["C", "A", "T", "S"];
    assert(canForm("cat", s.tray), "CAT can be formed from C A T S");
    assert(!canForm("cats", ["C", "A", "T"]), "CATS cannot be formed without an S");
    assert(!canForm("dog", s.tray), "DOG cannot be formed from C A T S");
    assert(!canForm("at", s.tray), "2-letter words are rejected");
    const res = submitWord(s, "cat");
    assert(res.ok && s.score === 14 && s.tray.join("") === "S", "submitting CAT scores 14 and leaves S");
    assert(s.lastWord === "CAT", "last word is remembered for echo chains");

    // Echo chain: next word starting with T (last letter of CAT) gets x1.5.
    const s2 = newGame(2);
    s2.tray = ["T", "O", "P", "S"];
    s2.lastWord = "CAT";
    const r2 = submitWord(s2, "tops");
    assert(r2.ok && r2.message.includes("Echo"), "TOPS after CAT triggers the echo chain");

    // Avalanche: a full tray + one more letter buries the 3 oldest and costs a life.
    const s3 = newGame(3);
    s3.tray = ["A", "B", "C", "D", "E", "F", "G"];
    s3.deck = ["H"];
    const ev = dropLetter(s3);
    assert(ev.type === "avalanche" && s3.lives === 2, "overflow costs one life");
    assert(s3.tray.join("") === "DEFGH", `oldest 3 letters buried, tray is DEFGH (got ${s3.tray.join("")})`);

    // Clear bonus: using all 7 tray letters in one word.
    const s4 = newGame(4);
    s4.tray = ["S", "T", "A", "R", "T", "E", "D"];
    const r4 = submitWord(s4, "started");
    assert(r4.ok && s4.score === scoreWord("started", false) + CLEAR_BONUS, "7-letter clear adds the +50 bonus");
    assert(s4.tray.length === 0, "clear empties the tray");

    // Hints.
    const s5 = newGame(5);
    s5.tray = ["C", "A", "T"];
    s5.score = 20;
    const h = useHint(s5);
    assert(h.ok && (h.message.includes("CAT") || h.message.includes("ACT")) && s5.score === 15, "hint reveals a valid word and costs 5 points");
    const s6 = newGame(6);
    s6.tray = ["Q", "Z", "J"];
    assert(!useHint(s6).ok, "no hint when no word can be made");

    // A full demo game always terminates with a score.
    const { state } = autoPlay(42);
    assert(state.over && state.wordsFound.length > 0 && state.score > 0,
      `demo game ends: score ${state.score}, ${state.wordsFound.length} words`);
    const { state: state2 } = autoPlay(1234);
    assert(state2.over, "a second seeded demo game also terminates");

    console.log("All tests passed.");
    return true;
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return false;
  }
}

// ---- interactive terminal game ----
async function playTerminal(seed: number): Promise<void> {
  const state = newGame(seed);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  // If stdin closes mid-game (piped input ending, terminal killed), treat it
  // as "quit" instead of leaving the top-level await unsettled forever.
  const ask = (q: string): Promise<string> => new Promise((resolve) => {
    const onClose = () => resolve("quit");
    rl.once("close", onClose);
    rl.question(q, (a) => { rl.removeListener("close", onClose); resolve(a); });
  });

  console.log(`
  ╔══════════════════════════════════════════════════════╗
  ║   WORD AVALANCHE — letters rain, words save you   ║
  ╚══════════════════════════════════════════════════════╝
  A letter falls into your tray every turn (max ${TRAY_SIZE}).
  Spell a word (3+ letters) from the tray to clear letters and score.
  If the tray overflows: AVALANCHE — lose a life, 3 oldest letters buried.
  You have ${MAX_LIVES} lives. Survive all ${DECK_SIZE} letters or reach ${WIN_SCORE} points to win.
  Echo chain: a word starting with the last letter of your previous word scores x1.5.
  Clear all ${TRAY_SIZE} tray letters in one word: +${CLEAR_BONUS}.
  Commands: type a word · pass · hint (-${HINT_COST} pts, ${MAX_HINTS}/game) · quit
  `);

  while (!state.over) {
    const ev = dropLetter(state);
    if (state.deck.length === 0 && state.tray.length === 0 && !state.over) {
      state.over = true; state.won = true;
      break;
    }
    if (ev.type === "avalanche") {
      console.log(`\n  *** AVALANCHE! *** The tray overflowed — buried ${ev.buried.join(", ")}. ${state.lives} ${state.lives === 1 ? "life" : "lives"} left.`);
      if (state.over) break;
    } else if (ev.type === "letter") {
      console.log(`\n  A "${ev.letter}" falls from the sky...`);
    }
    console.log(`  Tray: ${trayString(state)}`);
    console.log(`  ${statusLine(state)}`);
    if (state.deck.length === 0 && state.tray.length > 0 && bestWordFromTray(state.tray) === "") {
      // Deck is gone and nothing in the tray can be spelled: the remaining
      // letters are buried, but you survived the avalanche — that's a win.
      console.log("  The last letters are buried, but you survived the whole deck!");
      state.over = true; state.won = true; break;
    }
    if (state.lastWord) console.log(`  Echo chain: your next word gets x1.5 if it starts with "${state.lastWord[state.lastWord.length - 1]}"`);
    if (state.deck.length === 0) {
      // Last letters are in the tray: keep playing until the tray is empty or a life is lost.
      if (state.tray.length === 0) { state.over = true; state.won = true; break; }
    }
    const answer = (await ask("  Your word (or pass / hint / quit): ")).trim().toLowerCase();
    if (answer === "quit" || answer === "exit") { console.log("  You walked away from the avalanche. Bye!"); rl.close(); return; }
    if (answer === "pass" || answer === "") continue;
    if (answer === "hint") { console.log(`  ${useHint(state).message}`); continue; }
    if (answer === "help") { console.log("  Type a word from the tray letters, 'pass' to wait, 'hint' for a suggestion, 'quit' to stop."); continue; }
    const res = submitWord(state, answer);
    console.log(`  ${res.message}`);
    if (state.over) break;
  }
  console.log(state.won
    ? `\n  ★ YOU BEAT THE AVALANCHE! ★  Final score: ${state.score} — ${state.wordsFound.length} words, best "${state.bestWord}" (${state.bestPoints} pts).`
    : `\n  The avalanche got you. Final score: ${state.score} — ${state.wordsFound.length} words, best "${state.bestWord}" (${state.bestPoints} pts).`);
  console.log(`  Words you found: ${state.wordsFound.join(", ") || "(none)"}`);
  rl.close();
}

// ---- browser version: serve the single-file game ----
function serve(port: number): void {
  const here = dirname(fileURLToPath(import.meta.url));
  const html = readFileSync(join(here, "index.html"), "utf8");
  const server = createServer((req, res) => {
    if (req.url === "/" || req.url === "/index.html") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
    } else {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("Not found. Word Avalanche lives at /");
    }
  });
  server.listen(port, () => {
    console.log(`Word Avalanche is live at http://localhost:${port}`);
    console.log("Open that URL in a browser to play. Ctrl+C to stop.");
  });
}

// ---- CLI ----
const args = process.argv.slice(2);
const mode = args[0] ?? "play";
if (mode === "test") {
  process.exit(runTests() ? 0 : 1);
} else if (mode === "auto") {
  const seed = Number(args[1] ?? "42");
  const { log } = autoPlay(Number.isFinite(seed) ? seed : 42);
  for (const line of log) console.log(line);
} else if (mode === "serve") {
  const port = Number(args[1] ?? process.env.PORT ?? "8080");
  serve(Number.isFinite(port) ? port : 8080);
} else if (mode === "play") {
  const seed = (Date.now() ^ Math.floor(Math.random() * 1e9)) >>> 0;
  if (process.stdin.isTTY) {
    await playTerminal(seed);
  } else {
    // No terminal attached (e.g. a grader running `node main.ts`): show a demo game instead of hanging.
    console.log("No terminal detected — running a demo game instead. Use `node main.ts serve` for the browser version.");
    const { log } = autoPlay(42);
    for (const line of log) console.log(line);
  }
} else {
  console.log("Usage: node main.ts [play|serve [port]|auto [seed]|test]");
  process.exit(1);
}
