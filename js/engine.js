// Point Gomoku rules engine. Pure functions: state in, new state out. No DOM, no timers.
// Board cells: 0 empty, 1 = player 0's stone, 2 = player 1's stone.

export const FRESH_POINTS = 10;
export const SELECT_SECONDS = 90;
export const BID_SECONDS = 60;
export const SIZES = [13, 15, 19];
const DIRS = [[0, 1], [1, 0], [1, 1], [1, -1]];

export const cellIndex = (size, r, c) => r * size + c;
export const inBounds = (size, r, c) => r >= 0 && c >= 0 && r < size && c < size;
export const coordName = (r, c) => String.fromCharCode(65 + c) + (r + 1);

export function createGame({ size = 15, names = ['Player 1', 'Player 2'], colors = ['black', 'white'], firstSelector = 0 } = {}) {
  if (!SIZES.includes(size)) throw new Error(`Unsupported board size: ${size}`);
  return {
    v: 1,
    size,
    players: [
      { name: names[0], color: colors[0] },
      { name: names[1], color: colors[1] },
    ],
    board: Array(size * size).fill(0),
    round: 1,
    firstSelector,
    selector: firstSelector,
    carry: [0, 0],
    spent: [0, 0],
    phase: 'select', // select -> bid -> reveal -> select ... -> over
    selection: null,
    history: [],
    last: null,
    result: null,
  };
}

export const available = (state, p) => FRESH_POINTS + state.carry[p];

// --- Selection -------------------------------------------------------------

// Sorts three points along their line. Returns the sorted points, or null when they
// are not three adjacent points in one straight line.
export function normalizeSelection(points) {
  if (!Array.isArray(points) || points.length !== 3) return null;
  if (!points.every((p) => Array.isArray(p) && Number.isInteger(p[0]) && Number.isInteger(p[1]))) return null;
  const pts = points.map(([r, c]) => [r, c]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const dr = pts[1][0] - pts[0][0];
  const dc = pts[1][1] - pts[0][1];
  if (Math.max(Math.abs(dr), Math.abs(dc)) !== 1) return null;
  if (pts[2][0] - pts[1][0] !== dr || pts[2][1] - pts[1][1] !== dc) return null;
  return pts;
}

export function isValidSelection(state, points) {
  const pts = normalizeSelection(points);
  if (!pts) return false;
  return pts.every(([r, c]) => inBounds(state.size, r, c) && state.board[cellIndex(state.size, r, c)] === 0);
}

// Every valid triple of consecutive empty points on the board.
export function allTriples(board, size) {
  const out = [];
  const empty = (r, c) => inBounds(size, r, c) && board[cellIndex(size, r, c)] === 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (!empty(r, c)) continue;
      for (const [dr, dc] of DIRS) {
        if (empty(r + dr, c + dc) && empty(r + 2 * dr, c + 2 * dc)) {
          out.push([[r, c], [r + dr, c + dc], [r + 2 * dr, c + 2 * dc]]);
        }
      }
    }
  }
  return out;
}

export const hasAnyTriple = (board, size) => allTriples(board, size).length > 0;

// Points that can be added to a partial selection and still lead to a valid triple.
export function selectionCandidates(state, picked) {
  if (picked.length >= 3) return [];
  const key = ([r, c]) => `${r},${c}`;
  const pickedKeys = new Set(picked.map(key));
  const result = new Map();
  for (const triple of allTriples(state.board, state.size)) {
    const keys = triple.map(key);
    if (![...pickedKeys].every((k) => keys.includes(k))) continue;
    triple.forEach((p, i) => { if (!pickedKeys.has(keys[i])) result.set(keys[i], p); });
  }
  return [...result.values()];
}

export function selectPoints(state, player, points) {
  if (state.phase !== 'select') throw new Error('Not in the selection phase');
  if (player !== state.selector) throw new Error('Only the selector can choose points');
  if (!isValidSelection(state, points)) throw new Error('Select three consecutive empty intersections');
  return { ...state, phase: 'bid', selection: normalizeSelection(points) };
}

// --- Bids ------------------------------------------------------------------

export function validateBids(bids, avail) {
  if (!Array.isArray(bids) || bids.length !== 3) return { ok: false, error: 'Enter a bid for all three slots.' };
  for (const b of bids) {
    if (typeof b !== 'number' || !Number.isInteger(b)) return { ok: false, error: 'Bids must be whole numbers.' };
    if (b < 1) return { ok: false, error: 'Each slot needs at least 1 point.' };
  }
  const total = bids[0] + bids[1] + bids[2];
  if (total > avail) return { ok: false, error: `Total ${total} is more than your ${avail} points.` };
  return { ok: true, total, remaining: avail - total };
}

// Bids for a player who ran out of time: 1 per slot, the rest shared evenly,
// any remainder on Slot 1. With 10 points this gives 4 / 3 / 3.
export function autoBids(avail) {
  const extra = avail - 3;
  const base = Math.floor(extra / 3);
  const rem = extra % 3;
  return [1 + base + rem, 1 + base, 1 + base];
}

// Who wins one slot. A tie goes to the player who was not the selector.
export function slotWinner(bid0, bid1, selector) {
  if (bid0 > bid1) return 0;
  if (bid1 > bid0) return 1;
  return 1 - selector;
}

export const carryover = (unspent) => Math.floor(unspent / 2);

// --- Winning lines -----------------------------------------------------------

// Every run of EXACTLY five stones for a player (0 or 1). Runs of six or more are ignored.
export function findFives(board, size, player) {
  const v = player + 1;
  const at = (r, c) => (inBounds(size, r, c) ? board[cellIndex(size, r, c)] : 0);
  const lines = [];
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (at(r, c) !== v) continue;
      for (const [dr, dc] of DIRS) {
        if (at(r - dr, c - dc) === v) continue; // not the start of this run
        const run = [];
        let rr = r, cc = c;
        while (at(rr, cc) === v) { run.push([rr, cc]); rr += dr; cc += dc; }
        if (run.length === 5) lines.push(run);
      }
    }
  }
  return lines;
}

// winner: 0, 1, or null. draw: true when both made the same number of fives.
export function checkOutcome(board, size) {
  const lines = [findFives(board, size, 0), findFives(board, size, 1)];
  const [a, b] = [lines[0].length, lines[1].length];
  if (a === 0 && b === 0) return { decided: false, winner: null, draw: false, lines };
  if (a === b) return { decided: true, winner: null, draw: true, lines };
  return { decided: true, winner: a > b ? 0 : 1, draw: false, lines };
}

// --- Round resolution --------------------------------------------------------

export function resolveRound(state, bids, auto = [false, false]) {
  if (state.phase !== 'bid') throw new Error('Not in the bidding phase');
  const avail = [available(state, 0), available(state, 1)];
  for (const p of [0, 1]) {
    const check = validateBids(bids[p], avail[p]);
    if (!check.ok) throw new Error(`Invalid bids for player ${p + 1}: ${check.error}`);
  }
  const board = state.board.slice();
  const winners = state.selection.map(([r, c], i) => {
    const w = slotWinner(bids[0][i], bids[1][i], state.selector);
    board[cellIndex(state.size, r, c)] = w + 1;
    return w;
  });
  // Why each slot went the way it did. Public: shown in the reveal.
  const reasons = state.selection.map((_, i) => (bids[0][i] === bids[1][i] ? 'tie' : 'higher'));
  const roundSpent = bids.map((b) => b[0] + b[1] + b[2]);
  const unspent = [avail[0] - roundSpent[0], avail[1] - roundSpent[1]];
  const carry = unspent.map(carryover);

  const record = {
    round: state.round,
    selector: state.selector,
    selection: state.selection,
    bids: [bids[0].slice(), bids[1].slice()],
    auto: auto.slice(),
    winners,
    reasons,
    avail,
    unspent,
    carry,
  };

  const next = {
    ...state,
    board,
    carry,
    spent: [state.spent[0] + roundSpent[0], state.spent[1] + roundSpent[1]],
    history: [...state.history, record],
    last: record,
    phase: 'reveal',
  };

  const outcome = checkOutcome(board, state.size);
  if (outcome.decided) {
    next.phase = 'over';
    next.result = {
      type: outcome.draw ? 'draw' : 'win',
      winner: outcome.winner,
      reason: 'five',
      lines: outcome.draw ? [...outcome.lines[0], ...outcome.lines[1]] : outcome.lines[outcome.winner],
      counts: [outcome.lines[0].length, outcome.lines[1].length],
    };
  } else if (!hasAnyTriple(board, state.size)) {
    next.phase = 'over';
    next.result = { type: 'draw', winner: null, reason: 'board', lines: [], counts: [0, 0] };
  }
  return next;
}

export function nextRound(state) {
  if (state.phase !== 'reveal') throw new Error('Round is not ready to advance');
  return { ...state, round: state.round + 1, selector: 1 - state.selector, selection: null, phase: 'select' };
}
