// Sealed bids for online play. Each player first sends a SHA-256 hash of
// round + player + bids + a random salt, and only reveals the bids once both hashes
// are in. Including the player index stops one side copying the other's hash.

const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');

export function randomSalt() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return hex(bytes);
}

export async function commitBids(round, player, bids, salt) {
  const data = new TextEncoder().encode(`${round}|${player}|${bids.join(',')}|${salt}`);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return hex(new Uint8Array(digest));
}

export async function verifyCommit(commit, round, player, bids, salt) {
  if (typeof commit !== 'string' || !Array.isArray(bids) || typeof salt !== 'string') return false;
  return (await commitBids(round, player, bids, salt)) === commit;
}
