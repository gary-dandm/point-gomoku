// Browser-to-browser link over WebRTC using PeerJS (loaded as a global from the CDN).
// The PeerJS public server only introduces the two browsers; game data flows directly.
// The host owns a fixed peer id built from the room code, so a refreshed host gets the
// same address back and the guest's retries find it again.

const PREFIX = 'point-gomoku-v1-';
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const RETRY_MS = 3000;

export const peerAvailable = () => typeof window !== 'undefined' && typeof window.Peer === 'function';

export function makeCode(length = 6) {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => ALPHABET[b % ALPHABET.length]).join('');
}

export const cleanCode = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12);

// handlers: { status(name), message(msg, conn) }
// Host statuses: starting, waiting, connected, lost, reclaiming, offline
export class HostLink {
  constructor(code, handlers) {
    this.code = code;
    this.h = handlers;
    this.conn = null;
    this.closed = false;
    this.start();
  }

  start() {
    this.h.status('starting');
    const peer = new window.Peer(PREFIX + this.code, { debug: 0 });
    this.peer = peer;
    peer.on('open', () => this.h.status(this.conn?.open ? 'connected' : 'waiting'));
    peer.on('connection', (conn) => {
      conn.on('data', (msg) => this.h.message(msg, conn));
      conn.on('close', () => {
        if (conn === this.conn) { this.conn = null; this.h.status('lost'); }
      });
    });
    peer.on('disconnected', () => {
      if (!this.closed && !peer.destroyed) setTimeout(() => !peer.destroyed && peer.reconnect(), RETRY_MS);
    });
    peer.on('error', (err) => {
      if (this.closed) return;
      if (err.type === 'unavailable-id') {
        // Our old session still holds the id on the signalling server. Wait and retry.
        this.h.status('reclaiming');
        peer.destroy();
        setTimeout(() => !this.closed && this.start(), RETRY_MS + 1000);
      } else if (['network', 'server-error', 'socket-error', 'socket-closed'].includes(err.type)) {
        this.h.status('offline');
      }
    });
  }

  accept(conn) {
    if (this.conn && this.conn !== conn) this.conn.close();
    this.conn = conn;
    this.h.status('connected');
  }

  send(msg) {
    if (this.conn?.open) this.conn.send(msg);
  }

  close() {
    this.closed = true;
    this.peer?.destroy();
  }
}

// Guest statuses: starting, connecting, connected, lost, host-missing, offline
export class GuestLink {
  constructor(code, handlers) {
    this.code = code;
    this.h = handlers;
    this.conn = null;
    this.closed = false;
    this.timer = null;
    this.h.status('starting');
    const peer = new window.Peer({ debug: 0 });
    this.peer = peer;
    peer.on('open', () => this.connect());
    peer.on('disconnected', () => {
      if (!this.closed && !peer.destroyed) setTimeout(() => !peer.destroyed && peer.reconnect(), RETRY_MS);
    });
    peer.on('error', (err) => {
      if (this.closed) return;
      if (err.type === 'peer-unavailable') { this.h.status('host-missing'); this.retry(); }
      else if (['network', 'server-error', 'socket-error', 'socket-closed'].includes(err.type)) { this.h.status('offline'); this.retry(); }
    });
  }

  connect() {
    if (this.closed) return;
    this.h.status('connecting');
    const conn = this.peer.connect(PREFIX + this.code, { reliable: true });
    this.conn = conn;
    conn.on('open', () => { this.h.status('connected'); this.h.open(); });
    conn.on('data', (msg) => this.h.message(msg));
    conn.on('close', () => {
      if (conn === this.conn && !this.closed) { this.h.status('lost'); this.retry(); }
    });
  }

  retry() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      if (this.closed) return;
      if (this.conn?.open) return;
      if (this.peer.disconnected) this.peer.reconnect();
      else if (this.peer.open) this.connect();
      else this.retry();
    }, RETRY_MS);
  }

  send(msg) {
    if (this.conn?.open) this.conn.send(msg);
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
    this.peer?.destroy();
  }
}
