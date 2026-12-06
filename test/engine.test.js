import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as E from '../js/engine.js';
import { commitBids, verifyCommit, randomSalt } from '../js/commit.js';

const place = (state, player, cells) => {
  const board = state.board.slice();
  for (const [r, c] of cells) board[E.cellIndex(state.size, r, c)] = player + 1;
  return { ...state, board };
};
const row = (r, c0, n) => Array.from({ length: n }, (_, i) => [r, c0 + i]);

test('valid three-point selection: horizontal, vertical, both diagonals, any order', () => {
  const g = E.createGame();
  assert.ok(E.isValidSelection(g, [[5, 5], [5, 6], [5, 7]]));
  assert.ok(E.isValidSelection(g, [[7, 5], [5, 5], [6, 5]]));
  assert.ok(E.isValidSelection(g, [[1, 1], [2, 2], [3, 3]]));
  assert.ok(E.isValidSelection(g, [[2, 4], [3, 3], [4, 2]]));
  assert.deepEqual(E.normalizeSelection([[5, 7], [5, 5], [5, 6]]), [[5, 5], [5, 6], [5, 7]]);
});

test('invalid selections are rejected', () => {
  let g = E.createGame();
  assert.ok(!E.isValidSelection(g, [[5, 5], [5, 6]]), 'two points');
  assert.ok(!E.isValidSelection(g, [[5, 5], [5, 6], [5, 8]]), 'gap');
  assert.ok(!E.isValidSelection(g, [[5, 5], [5, 6], [6, 7]]), 'bent');
  assert.ok(!E.isValidSelection(g, [[5, 5], [5, 5], [5, 6]]), 'duplicate');
  assert.ok(!E.isValidSelection(g, [[0, 13], [0, 14], [0, 15]]), 'off board');
  assert.ok(!E.isValidSelection(g, [[1, 1], [2, 3], [3, 5]]), 'knight steps');
  g = place(g, 0, [[5, 6]]);
  assert.ok(!E.isValidSelection(g, [[5, 5], [5, 6], [5, 7]]), 'occupied');
  assert.throws(() => E.selectPoints(E.createGame(), 1, [[0, 0], [0, 1], [0, 2]]), /selector/);
});

test('selection candidates follow the line once two points are picked', () => {
  const g = E.createGame();
  const c = E.selectionCandidates(g, [[5, 5], [5, 6]]).map(String).sort();
  assert.deepEqual(c, ['5,4', '5,7']);
  assert.equal(E.selectionCandidates(g, [[0, 0]]).length, 6);
});

test('bid validation', () => {
  assert.ok(E.validateBids([1, 1, 1], 10).ok);
  assert.ok(E.validateBids([8, 1, 1], 10).ok, 'max on one slot is available minus 2');
  assert.ok(!E.validateBids([9, 1, 1], 10).ok, 'over available');
  assert.ok(!E.validateBids([0, 5, 5], 10).ok, 'zero');
  assert.ok(!E.validateBids([-1, 5, 5], 10).ok, 'negative');
  assert.ok(!E.validateBids([1.5, 1, 1], 10).ok, 'decimal');
  assert.ok(!E.validateBids(['3', 1, 1], 10).ok, 'string');
  assert.ok(!E.validateBids([1, 1], 10).ok, 'two bids');
  assert.equal(E.validateBids([2, 3, 1], 10).remaining, 4);
});

test('timeout auto bids', () => {
  assert.deepEqual(E.autoBids(10), [4, 3, 3]);
  assert.deepEqual(E.autoBids(14), [6, 4, 4]);
  assert.deepEqual(E.autoBids(12), [4, 4, 4]);
});

const bidGame = (selector = 0) => E.selectPoints(E.createGame({ firstSelector: selector }), selector, [[7, 6], [7, 7], [7, 8]]);
const owner = (s, r, c) => s.board[E.cellIndex(s.size, r, c)];

test('higher bid wins each slot', () => {
  const s = E.resolveRound(bidGame(0), [[5, 1, 2], [2, 3, 1]]);
  assert.deepEqual(s.last.winners, [0, 1, 0]);
  assert.equal(owner(s, 7, 6), 1);
  assert.equal(owner(s, 7, 7), 2);
  assert.equal(owner(s, 7, 8), 1);
  assert.equal(s.phase, 'reveal');
});

test('ties go to the player who was not the selector', () => {
  assert.deepEqual(E.resolveRound(bidGame(0), [[3, 3, 3], [3, 3, 3]]).last.winners, [1, 1, 1]);
  assert.deepEqual(E.resolveRound(bidGame(0), [[3, 2, 1], [3, 1, 2]]).last.reasons, ['tie', 'higher', 'higher']);
  assert.deepEqual(E.resolveRound(bidGame(1), [[3, 3, 3], [3, 3, 3]]).last.winners, [0, 0, 0]);
});

test('carryover is half the unspent points, rounded down, and alternates selector', () => {
  assert.equal(E.carryover(4), 2);
  assert.equal(E.carryover(5), 2);
  assert.equal(E.carryover(0), 0);
  let s = E.resolveRound(bidGame(0), [[2, 2, 2], [1, 1, 3]]); // unspent 4 and 5
  assert.deepEqual(s.last.unspent, [4, 5]);
  assert.deepEqual(s.carry, [2, 2]);
  s = E.nextRound(s);
  assert.equal(E.available(s, 0), 12);
  assert.equal(s.selector, 1);
  assert.equal(s.round, 2);
  assert.throws(() => E.resolveRound(E.selectPoints(s, 1, [[0, 0], [0, 1], [0, 2]]), [[11, 1, 1], [1, 1, 1]]));
});

test('exactly five wins', () => {
  const g = place(E.createGame(), 0, row(3, 2, 5));
  const out = E.checkOutcome(g.board, g.size);
  assert.equal(out.winner, 0);
  assert.equal(out.lines[0].length, 1);
  const diag = place(E.createGame(), 1, [[0, 4], [1, 3], [2, 2], [3, 1], [4, 0]]);
  assert.equal(E.checkOutcome(diag.board, diag.size).winner, 1);
});

test('six or more in a row does not win', () => {
  const six = place(E.createGame(), 0, row(3, 2, 6));
  assert.equal(E.checkOutcome(six.board, six.size).decided, false);
  const seven = place(E.createGame(), 1, row(0, 0, 7));
  assert.equal(E.findFives(seven.board, seven.size, 1).length, 0);
  const four = place(E.createGame(), 0, row(3, 2, 4));
  assert.equal(E.checkOutcome(four.board, four.size).decided, false);
});

test('a five ending a round wins through resolveRound', () => {
  let g = E.createGame({ firstSelector: 1 });
  g = place(g, 0, [[7, 3], [7, 4]]);
  g = E.selectPoints(g, 1, [[7, 5], [7, 6], [7, 7]]);
  const s = E.resolveRound(g, [[3, 3, 3], [1, 1, 1]]);
  assert.equal(s.phase, 'over');
  assert.equal(s.result.type, 'win');
  assert.equal(s.result.winner, 0);
  assert.equal(s.result.lines[0].length, 5);
});

test('simultaneous fives: more lines wins, equal is a draw', () => {
  let g = place(E.createGame(), 0, row(1, 0, 5));
  g = place(g, 1, row(10, 0, 5));
  let out = E.checkOutcome(g.board, g.size);
  assert.equal(out.draw, true);
  assert.equal(out.winner, null);

  // Player 1 makes two fives crossing at one stone; player 0 makes one.
  let h = place(E.createGame(), 0, row(1, 0, 5));
  h = place(h, 1, [...row(8, 3, 5), [6, 5], [7, 5], [9, 5], [10, 5]]);
  out = E.checkOutcome(h.board, h.size);
  assert.equal(out.lines[1].length, 2);
  assert.equal(out.winner, 1);
});

test('board with no valid triple left ends in a draw', () => {
  let g = E.createGame({ size: 13 });
  // Fill so nothing wins: alternate owners in a pattern with no five, leave three
  // empty points that are not consecutive.
  const board = g.board.map((_, i) => {
    const r = Math.floor(i / 13), c = i % 13;
    return ((Math.floor(c / 2) + r) % 2) + 1;
  });
  board[0] = 0; board[1] = 0; board[2] = 0; // the selection
  board[E.cellIndex(13, 12, 12)] = 0;
  g = { ...g, board, phase: 'select' };
  assert.equal(E.checkOutcome(board, 13).decided, false);
  g = E.selectPoints(g, 0, [[0, 0], [0, 1], [0, 2]]);
  const s = E.resolveRound(g, [[1, 2, 1], [2, 1, 2]]);
  assert.equal(s.phase, 'over');
  assert.equal(s.result.type, 'draw');
  assert.equal(s.result.reason, 'board');
});

test('sealed bids verify, and a copied commitment fails for the other player', async () => {
  const salt = randomSalt();
  const c = await commitBids(3, 0, [4, 3, 3], salt);
  assert.ok(await verifyCommit(c, 3, 0, [4, 3, 3], salt));
  assert.ok(!(await verifyCommit(c, 3, 0, [4, 3, 2], salt)), 'changed bids');
  assert.ok(!(await verifyCommit(c, 4, 0, [4, 3, 3], salt)), 'other round');
  assert.ok(!(await verifyCommit(c, 3, 1, [4, 3, 3], salt)), 'copied by the other player');
});
