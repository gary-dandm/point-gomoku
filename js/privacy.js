// Keeps each player's points, spend, carryover and bids private until the game ends.
// The host sends the guest viewFor(session, 1), which blanks the host's private numbers.
// At game over everything is sent, and verifyGame lets the guest replay the whole game
// against the host's sealed commitments.

import * as E from './engine.js';
import { verifyCommit } from './commit.js';

const PRIVATE = ['bids', 'unspent', 'carry', 'avail', 'auto'];

export function redactRecord(record, hidden) {
  if (!record) return record;
  const out = { ...record };
  for (const key of PRIVATE) {
    out[key] = record[key].slice();
    out[key][hidden] = null;
  }
  return out;
}

// The session as `viewer` may see it: the other player's private numbers are blanked
// and the sealed-bid proofs are held back until the game is over.
export function viewFor(session, viewer) {
  if (session.game.phase === 'over') return session;
  const hidden = 1 - viewer;
  const g = session.game;
  const carry = g.carry.slice();
  const spent = g.spent.slice();
  carry[hidden] = null;
  spent[hidden] = null;
  const { proofs, ...rest } = session;
  return {
    ...rest,
    game: {
      ...g,
      carry,
      spent,
      history: g.history.map((h) => redactRecord(h, hidden)),
      last: redactRecord(g.last, hidden),
    },
  };
}

// Replays every round from the revealed bids and checks `player`'s bids against the
// commitments they sealed. True only if every commitment matches and the replay ends
// on the same board and result.
export async function verifyGame(game, proofs, player = 0) {
  try {
    let s = E.createGame({
      size: game.size,
      names: game.players.map((p) => p.name),
      colors: game.players.map((p) => p.color),
      firstSelector: game.firstSelector,
    });
    for (const h of game.history) {
      const proof = (proofs || []).find((p) => p.round === h.round);
      if (!proof || h.round !== s.round) return false;
      if (proof.auto[player]) {
        if (h.bids[player].join() !== E.autoBids(E.available(s, player)).join()) return false;
      } else if (!(await verifyCommit(proof.commits[player], h.round, player, h.bids[player], proof.salts[player]))) {
        return false;
      }
      s = E.selectPoints(s, h.selector, h.selection);
      s = E.resolveRound(s, h.bids, h.auto);
      if (s.phase === 'reveal') s = E.nextRound(s);
    }
    return s.board.join() === game.board.join()
      && s.result?.type === game.result?.type
      && s.result?.winner === game.result?.winner;
  } catch {
    return false;
  }
}
