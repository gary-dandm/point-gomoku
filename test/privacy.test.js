import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as E from '../js/engine.js';
import { commitBids, randomSalt } from '../js/commit.js';
import { viewFor, verifyGame } from '../js/privacy.js';

// Plays rounds the way the host does, keeping the sealed-bid proofs.
async function play(rounds, { firstSelector = 0 } = {}) {
  let g = E.createGame({ firstSelector });
  const proofs = [];
  for (const { pts, bids } of rounds) {
    g = E.selectPoints(g, g.selector, pts);
    const salts = [randomSalt(), randomSalt()];
    const commits = [await commitBids(g.round, 0, bids[0], salts[0]), await commitBids(g.round, 1, bids[1], salts[1])];
    proofs.push({ round: g.round, commits, salts, auto: [false, false] });
    g = E.resolveRound(g, bids);
    if (g.phase === 'reveal') g = E.nextRound(g);
  }
  return { session: { id: 'x', game: g, stage: {}, proofs }, proofs };
}

const ROUNDS = [
  { pts: [[7, 0], [7, 1], [7, 2]], bids: [[3, 3, 3], [1, 1, 1]] },
  { pts: [[0, 0], [0, 1], [0, 2]], bids: [[1, 1, 1], [2, 4, 1]] },
];

test('the guest view hides the host\'s points, spend, carryover and bids during play', async () => {
  const { session } = await play(ROUNDS);
  const v = viewFor(session, 1);
  assert.equal(v.game.carry[0], null);
  assert.equal(v.game.spent[0], null);
  assert.equal(v.proofs, undefined, 'salts held back until the end');
  for (const h of v.game.history) {
    for (const key of ['bids', 'unspent', 'carry', 'avail', 'auto']) assert.equal(h[key][0], null, key);
    assert.notEqual(h.bids[1], null, 'the guest still sees its own bids');
    assert.equal(h.winners.length, 3, 'winners stay public');
  }
  assert.equal(v.game.last.bids[0], null);
  assert.deepEqual(v.game.board, session.game.board, 'the board is public');
  assert.notEqual(session.game.history[0].bids[0], null, 'the host\'s own copy is untouched');
});

test('at game over everything is shared', async () => {
  const { session } = await play([
    ...ROUNDS,
    { pts: [[7, 3], [7, 4], [7, 5]], bids: [[3, 3, 1], [1, 1, 2]] }, // row 7: A-E => exactly five
  ]);
  assert.equal(session.game.phase, 'over');
  const v = viewFor(session, 1);
  assert.equal(v, session);
  assert.ok(v.proofs.length === 3);
});

test('replaying a genuine game verifies', async () => {
  const { session, proofs } = await play(ROUNDS);
  assert.ok(await verifyGame(session.game, proofs, 0));
  assert.ok(await verifyGame(session.game, proofs, 1));
});

test('replay catches a changed bid or a missing proof', async () => {
  const { session, proofs } = await play(ROUNDS);
  const tampered = structuredClone(session.game);
  tampered.history[1].bids[0] = [1, 1, 2];
  assert.equal(await verifyGame(tampered, proofs, 0), false);
  assert.equal(await verifyGame(session.game, proofs.slice(1), 0), false);
});
