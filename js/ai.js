// Computer opponent. Pure functions over the public game state. It sees what a human
// player sees: the board, its own points, the selector, and past winners and tie reasons.
// It never reads the other player's hidden numbers, and it chooses its bids without
// seeing theirs.

import * as E from './engine.js';

export const LEVELS = ['easy', 'medium', 'hard'];
export const WIN = 1_000_000;
const DIRS = [[0, 1], [1, 0], [1, 1], [1, -1]];

// Score for a contiguous run (including the new stone) by open ends.
const PATTERN = {
  4: [0, 20000, 100000],
  3: [0, 600, 4000],
  2: [0, 60, 400],
  1: [0, 3, 15],
};
const STRONG = 4000;
// Hard's settings, found by self-play against Medium (see CLAUDE.md).
export const TUNE = { pointCost: 30, pendingSave: 8, oppWeight: 1.15 };
const FORK_BONUS = 15000;

// How much owning empty cell (r, c) is worth to player p. Exactly five is a win;
// six or more in a row counts for nothing in that direction.
export function cellValue(board, size, r, c, p) {
  const v = p + 1;
  const at = (rr, cc) => (E.inBounds(size, rr, cc) ? board[rr * size + cc] : -1);
  let total = 0;
  let strong = 0;
  for (const [dr, dc] of DIRS) {
    let a = 0;
    while (at(r + dr * (a + 1), c + dc * (a + 1)) === v) a++;
    let b = 0;
    while (at(r - dr * (b + 1), c - dc * (b + 1)) === v) b++;
    const run = a + b + 1;
    if (run === 5) return WIN;
    if (run > 5) continue;
    // Room: cells in this line that are ours or empty. Under five, the line is dead.
    let room = run;
    for (const sign of [1, -1]) {
      let k = (sign === 1 ? a : b) + 1;
      while (room < 5) {
        const cell = at(r + dr * k * sign, c + dc * k * sign);
        if (cell !== 0 && cell !== v) break;
        room++;
        k++;
      }
    }
    if (room < 5) continue;
    const open = (at(r + dr * (a + 1), c + dc * (a + 1)) === 0 ? 1 : 0)
      + (at(r - dr * (b + 1), c - dc * (b + 1)) === 0 ? 1 : 0);
    const score = PATTERN[run][open];
    if (score >= STRONG) strong++;
    total += score;
  }
  if (strong >= 2) total += FORK_BONUS;
  return total;
}

// Values of every empty cell for both players, plus a slight pull towards the centre
// so the opening is sensible.
export function valueMap(state) {
  const { board, size } = state;
  const mid = (size - 1) / 2;
  const maps = [new Float64Array(size * size), new Float64Array(size * size)];
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      const i = r * size + c;
      if (board[i] !== 0) continue;
      const centre = Math.max(0, 6 - Math.max(Math.abs(r - mid), Math.abs(c - mid))) * 0.8;
      maps[0][i] = cellValue(board, size, r, c, 0) + centre;
      maps[1][i] = cellValue(board, size, r, c, 1) + centre;
    }
  }
  return maps;
}

const rand = (rng) => (rng ? rng() : Math.random());

// The most points the opponent can have this round, worked out only from public facts:
// our own bids, who won each slot, and whether it was a tie. Each round they spent at
// least: our bid on a tied slot, our bid + 1 on a slot they won outright, and 1 elsewhere.
export function opponentMaxPoints(state, me) {
  const opp = 1 - me;
  let max = E.FRESH_POINTS;
  for (const h of state.history) {
    let minSpent = 0;
    h.winners.forEach((w, k) => {
      const ours = h.bids[me][k];
      const tie = h.reasons ? h.reasons[k] === 'tie' : false;
      if (w === opp) minSpent += tie ? ours : ours + 1;
      else minSpent += tie ? ours : 1;
    });
    max = E.FRESH_POINTS + Math.floor(Math.max(0, max - minSpent) / 2);
  }
  return max;
}

// Can we be sure of winning a slot outright? Our most is avail - 2 on one slot; theirs
// is oppMax - 2. Ties go to the non-selector.
function sureToWin(state, me) {
  const mine = E.available(state, me) - 2;
  const theirs = opponentMaxPoints(state, me) - 2;
  return state.selector === me ? mine > theirs : mine >= theirs;
}

const winCells = (map) => { const out = []; map.forEach((v, i) => { if (v >= WIN) out.push(i); }); return out; };

// --- Selection -------------------------------------------------------------------

// Triples worth considering: near existing stones, or near the centre on an empty board.
function candidateTriples(state) {
  const { board, size } = state;
  const all = E.allTriples(board, size);
  if (board.every((x) => x === 0)) {
    const mid = Math.floor(size / 2);
    return all.filter((t) => t.every(([r, c]) => Math.abs(r - mid) <= 2 && Math.abs(c - mid) <= 2));
  }
  const near = (r, c) => {
    for (let dr = -2; dr <= 2; dr++) {
      for (let dc = -2; dc <= 2; dc++) {
        if (E.inBounds(size, r + dr, c + dc) && board[(r + dr) * size + c + dc] !== 0) return true;
      }
    }
    return false;
  };
  const close = all.filter((t) => t.some(([r, c]) => near(r, c)));
  return close.length ? close : all;
}

export function chooseSelection(state, me, level = 'medium', rng = null) {
  const opp = 1 - me;
  const maps = valueMap(state);
  const idx = ([r, c]) => r * state.size + c;
  const triples = candidateTriples(state);

  if (level === 'easy') {
    // Leans towards its own good points, with plenty of randomness.
    const scored = triples.map((t) => ({ t, s: t.reduce((a, p) => a + maps[me][idx(p)], 0) * (0.3 + rand(rng)) }));
    scored.sort((a, b) => b.s - a.s);
    return scored[Math.floor(rand(rng) * Math.min(6, scored.length))].t;
  }

  // Never offer a point that completes the opponent's five, if there is any choice.
  const safe = triples.filter((t) => t.every((p) => maps[opp][idx(p)] < WIN));
  let pool = safe.length ? safe : triples;
  if (level === 'hard' && winCells(maps[me]).length) {
    const withWin = pool.filter((t) => t.some((p) => maps[me][idx(p)] >= WIN));
    if (sureToWin(state, me) && withWin.length) pool = withWin;
    else {
      // Not yet sure to outbid a block: keep the threat in reserve and save points.
      const without = pool.filter((t) => t.every((p) => maps[me][idx(p)] < WIN));
      if (without.length) pool = without;
    }
  }
  // The selector loses ties, so a point the opponent wants is likely to go to them.
  const oppWeight = level === 'hard' ? TUNE.oppWeight : 1;
  let best = null;
  for (const t of pool) {
    let s = 0;
    for (const p of t) s += maps[me][idx(p)] - oppWeight * maps[opp][idx(p)];
    if (level === 'hard') {
      // Two strong points in one offer split the opponent's points.
      const strong = t.filter((p) => maps[me][idx(p)] >= STRONG).length;
      if (strong >= 2) s += FORK_BONUS;
    }
    s *= 1 + (rand(rng) - 0.5) * 0.1;
    if (!best || s > best.s) best = { t, s };
  }
  return best.t;
}

// --- Bidding ---------------------------------------------------------------------

function allocate(extra, weights) {
  const total = weights.reduce((a, b) => a + b, 0) || 1;
  const raw = weights.map((w) => (extra * w) / total);
  const out = raw.map(Math.floor);
  let left = extra - out.reduce((a, b) => a + b, 0);
  const order = raw.map((x, i) => [x - Math.floor(x), i]).sort((a, b) => b[0] - a[0]);
  for (let k = 0; left > 0; k = (k + 1) % 3, left--) out[order[k][1]]++;
  return out;
}

export function chooseBids(state, me, level = 'medium', rng = null) {
  const opp = 1 - me;
  const avail = E.available(state, me);
  const maps = valueMap(state);
  const slots = state.selection.map(([r, c]) => r * state.size + c);
  const mine = slots.map((i) => maps[me][i]);
  const theirs = slots.map((i) => maps[opp][i]);
  const imp = slots.map((_, k) => mine[k] + theirs[k]);
  const maxExtra = avail - 3;

  if (level === 'easy') {
    const spend = Math.min(maxExtra, Math.floor(rand(rng) * 4));
    const w = [rand(rng), rand(rng), rand(rng)];
    return allocate(spend, w).map((x) => x + 1);
  }

  // A slot that wins the game, or stops the opponent winning, takes everything.
  const critical = imp.map((x, k) => (mine[k] >= WIN ? 2 : theirs[k] >= WIN ? 1 : 0));
  const top = Math.max(...critical);
  if (top > 0) {
    const k = critical.indexOf(top);
    const bids = [1, 1, 1];
    bids[k] += maxExtra;
    return bids;
  }

  if (level === 'medium') {
    const urgency = Math.min(1, Math.max(0.3, Math.max(...imp) / 4000));
    const spend = Math.round(maxExtra * urgency * (0.85 + rand(rng) * 0.3));
    return allocate(Math.min(maxExtra, spend), imp.map((x) => x + 1)).map((x) => x + 1);
  }

  return hardBids(state, me, avail, imp, rng);
}

// Hard: guess the opponent's bids from the board (they see the same importance), then
// search every legal split for the best expected result minus what the points would be
// worth carried over.
function hardBids(state, me, avail, imp, rng) {
  const iAmSelector = state.selector === me;
  const oppAvail = E.FRESH_POINTS + 3;
  const urgency = Math.min(1, Math.max(0.25, Math.max(...imp) / 5000));
  const oppSpend = 3 + (oppAvail - 3) * urgency;
  const impSum = imp.reduce((a, b) => a + b, 0) || 1;
  const est = imp.map((x) => 1 + ((oppSpend - 3) * x) / impSum);
  const tieAdj = iAmSelector ? -0.5 : 0.5; // ties go to the non-selector
  // While a five-point threat waits on the board (ours or theirs), points are worth more
  // saved: the next all-in bid decides the game.
  const maps = valueMap(state);
  const pending = winCells(maps[me]).length + winCells(maps[1 - me]).length > 0;
  const pointCost = (TUNE.pointCost + Math.max(...imp) * 0.004) * (pending ? TUNE.pendingSave : 1);

  const pWin = (b, k) => {
    const s = 1.2 + 0.18 * est[k];
    return 1 / (1 + Math.exp(-(b - est[k] + tieAdj) / s));
  };

  let best = null;
  for (let b0 = 1; b0 <= avail - 2; b0++) {
    for (let b1 = 1; b0 + b1 <= avail - 1; b1++) {
      for (let b2 = 1; b0 + b1 + b2 <= avail; b2++) {
        const b = [b0, b1, b2];
        let ev = 0;
        for (let k = 0; k < 3; k++) ev += pWin(b[k], k) * imp[k];
        ev -= (b0 + b1 + b2) * pointCost * 0.5; // unspent points carry at half value
        ev *= 1 + (rand(rng) - 0.5) * 0.04;
        if (!best || ev > best.ev) best = { b, ev };
      }
    }
  }
  return best.b;
}
