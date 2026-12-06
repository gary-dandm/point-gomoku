import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as E from '../js/engine.js';
import * as AI from '../js/ai.js';

const place = (state, player, cells) => {
  const board = state.board.slice();
  for (const [r, c] of cells) board[E.cellIndex(state.size, r, c)] = player + 1;
  return { ...state, board };
};
const has = (triple, [r, c]) => triple.some((p) => p[0] === r && p[1] === c);

test('cell values: exactly five wins, six is worthless, a dead line scores nothing', () => {
  const g = place(E.createGame(), 0, [[7, 3], [7, 4], [7, 5], [7, 6]]);
  assert.equal(AI.cellValue(g.board, g.size, 7, 7, 0), AI.WIN);
  const six = place(g, 0, [[7, 8]]); // 3..6 and 8: filling 7 makes six
  assert.ok(AI.cellValue(six.board, six.size, 7, 7, 0) < AI.WIN);
  let dead = place(E.createGame(), 1, [[0, 0], [0, 4]]);
  dead = place(dead, 0, [[0, 1], [0, 2]]);
  assert.ok(AI.cellValue(dead.board, dead.size, 0, 3, 0) < 400, 'boxed in: no room for five across');
});

test('as selector, medium and hard offer their own winning point and never the opponent\'s', () => {
  for (const level of ['medium', 'hard']) {
    let g = E.createGame({ firstSelector: 1 });
    g = place(g, 1, [[3, 3], [3, 4], [3, 5], [3, 6]]); // computer threatens 3,2 and 3,7
    g = place(g, 0, [[10, 3], [10, 4], [10, 5], [10, 6]]); // so does the opponent
    g = { ...g, carry: [0, 5] }; // 15 against at most 10: sure to win
    const t = AI.chooseSelection(g, 1, level);
    assert.ok(has(t, [3, 2]) || has(t, [3, 7]), `${level} offers its win`);
    assert.ok(!has(t, [10, 2]) && !has(t, [10, 7]), `${level} hides the opponent's win`);
  }
});

test('hard keeps its threat in reserve when it cannot be sure to outbid a block', () => {
  let g = E.createGame({ firstSelector: 1 });
  g = place(g, 1, [[3, 3], [3, 4], [3, 5], [3, 6]]);
  // Equal points and the selector loses ties, so offering the win now would be blocked.
  const t = AI.chooseSelection(g, 1, 'hard');
  assert.ok(!has(t, [3, 2]) && !has(t, [3, 7]));
});

test('bids go all in on a winning or blocking slot', () => {
  let g = E.createGame({ firstSelector: 0 });
  g = place(g, 0, [[5, 0], [5, 1], [5, 2], [5, 3]]); // opponent needs 5,4
  g = E.selectPoints(g, 0, [[5, 4], [5, 5], [5, 6]]);
  for (const level of ['medium', 'hard']) assert.deepEqual(AI.chooseBids(g, 1, level), [8, 1, 1], level);
});

test('every level always makes legal moves, and the opponent bound is never too low', () => {
  for (const levels of [['easy', 'hard'], ['hard', 'medium'], ['medium', 'easy']]) {
    for (let n = 0; n < 15; n++) {
      let g = E.createGame({ size: 13, firstSelector: n % 2 });
      let guard = 0;
      while (g.phase !== 'over' && guard++ < 150) {
        for (const p of [0, 1]) assert.ok(AI.opponentMaxPoints(g, p) >= E.available(g, 1 - p), 'bound below actual');
        const pts = AI.chooseSelection(g, g.selector, levels[g.selector]);
        assert.ok(E.isValidSelection(g, pts));
        g = E.selectPoints(g, g.selector, pts);
        const bids = [AI.chooseBids(g, 0, levels[0]), AI.chooseBids(g, 1, levels[1])];
        for (const p of [0, 1]) assert.ok(E.validateBids(bids[p], E.available(g, p)).ok, `${levels[p]} ${bids[p]}`);
        g = E.resolveRound(g, bids);
        if (g.phase === 'reveal') g = E.nextRound(g);
      }
      assert.equal(g.phase, 'over');
    }
  }
});
