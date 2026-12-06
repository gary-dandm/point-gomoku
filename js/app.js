// Point Gomoku controller: game flow, timers, online sync and rendering.
// Rules live in engine.js. In local play this page is the authority; online, the host's
// page is the authority and the guest sends intents. Bids are sealed (commit.js).

import * as E from './engine.js';
import { commitBids, verifyCommit, randomSalt } from './commit.js';
import { HostLink, GuestLink, makeCode, cleanCode, peerAvailable } from './net.js';
import { viewFor, verifyGame } from './privacy.js';
import * as AI from './ai.js';
import { sfx, isMuted, setMuted } from './sound.js';

const STORE = 'point-gomoku:v1';
const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
const cleanName = (s, fallback) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, 20) || fallback;
const sameCell = (a, b) => a[0] === b[0] && a[1] === b[1];

// ---------------------------------------------------------------- State

function blankApp() {
  return {
    v: 1,
    mode: null, // 'local' | 'ai' | 'host' | 'guest' (vs computer: the human is player 0)
    me: 0, // online: host is player 0, guest is player 1
    code: null,
    token: randomSalt().slice(0, 16),
    guestToken: null,
    myName: '',
    localNames: ['', ''],
    settings: { size: 15, color: 'random', aiLevel: 'medium' },
    session: null, // { id, game, deadline, stage, proofs } (the guest gets viewFor(session, 1))
    secret: null, // this player's sealed bids for the current round
    hostPrivate: { reveals: [null, null] }, // host only, never sent
    localBids: [null, null], // same-device bids, never sent
    verifiedRound: 0,
    gameCheck: null, // online, at game over: 'ok' | 'fail'
  };
}

function loadApp() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORE));
    if (saved?.v === 1) return { ...blankApp(), ...saved };
  } catch { /* corrupt save: start fresh */ }
  return blankApp();
}

let app = loadApp();
const ui = {
  tab: 'online',
  link: null,
  status: '',
  warn: '',
  draft: [],
  bid: [1, 1, 1],
  bidKey: null,
  builtSize: 0,
  animatedRound: null,
  endShownFor: null,
  viewBoard: false,
  lastTick: null,
  pendingJoin: null,
};

const save = () => localStorage.setItem(STORE, JSON.stringify(app));
const game = () => app.session?.game ?? null;
const freshStage = () => ({ turn: 0, passing: false, commits: [null, null], auto: [false, false], revealing: false });
const isOnline = () => app.mode === 'host' || app.mode === 'guest';
const playerName = (p) => game()?.players[p].name ?? `Player ${p + 1}`;

// Called after every change made by the authority (local page or host).
function commit() {
  save();
  if (app.mode === 'host') broadcast();
  render();
}

function broadcast() {
  if (!ui.link || !app.session) return;
  const deadlineIn = app.session.deadline ? app.session.deadline - Date.now() : null;
  ui.link.send({ t: 'sync', session: viewFor(app.session, 1), deadlineIn });
}

// ---------------------------------------------------------------- Authority actions

function startGame(names) {
  const { size, color } = app.settings;
  const first = color === 'random' ? (Math.random() < 0.5 ? 'black' : 'white') : color;
  const colors = first === 'black' ? ['black', 'white'] : ['white', 'black'];
  app.session = {
    id: randomSalt().slice(0, 12),
    game: E.createGame({ size, names, colors, firstSelector: Math.random() < 0.5 ? 0 : 1 }),
    deadline: Date.now() + E.SELECT_SECONDS * 1000,
    stage: freshStage(),
    proofs: [],
  };
  app.secret = null;
  app.hostPrivate = { reveals: [null, null] };
  app.localBids = [null, null];
  app.verifiedRound = 0;
  app.gameCheck = null;
  ui.draft = [];
  ui.viewBoard = false;
  ui.animatedRound = null;
  closeDialog('endDialog');
  commit();
}

function applySelect(p, pts) {
  const g = game();
  if (!g || g.phase !== 'select' || p !== g.selector || !E.isValidSelection(g, pts)) return false;
  app.session.game = E.selectPoints(g, p, pts);
  const stage = freshStage();
  if (app.mode === 'local') {
    stage.turn = g.selector;
    stage.passing = true;
    app.session.deadline = null;
  } else if (app.mode === 'ai') {
    // The computer seals its bids now, before the human's exist.
    app.localBids = [null, AI.chooseBids(app.session.game, 1, app.settings.aiLevel)];
    app.session.deadline = Date.now() + E.BID_SECONDS * 1000;
  } else {
    app.session.deadline = Date.now() + E.BID_SECONDS * 1000;
  }
  app.session.stage = stage;
  ui.draft = [];
  commit();
  return true;
}

function applyLocalBids(bids, auto = false) {
  const g = game();
  const st = app.session.stage;
  const p = st.turn;
  if (auto) {
    bids = E.autoBids(E.available(g, p));
    st.auto[p] = true;
  } else if (!E.validateBids(bids, E.available(g, p)).ok) {
    return;
  }
  app.localBids[p] = bids;
  if (!app.localBids[1 - p]) {
    st.turn = 1 - p;
    st.passing = true;
    app.session.deadline = null;
    commit();
  } else {
    resolveWith(app.localBids, null);
  }
}

function applyCommit(p, hash) {
  const g = game();
  const st = app.session?.stage;
  if (!g || g.phase !== 'bid' || st.commits[p] || st.auto[p] || st.revealing) return;
  st.commits[p] = hash;
  maybeResolve();
}

async function applyReveal(p, bids, salt) {
  const g = game();
  const st = app.session?.stage;
  if (!g || g.phase !== 'bid' || !st.revealing || st.auto[p] || app.hostPrivate.reveals[p]) return;
  const ok = Array.isArray(bids) && (await verifyCommit(st.commits[p], g.round, p, bids, salt))
    && E.validateBids(bids, E.available(g, p)).ok;
  if (game() !== g || app.hostPrivate.reveals[p]) return; // state moved on while hashing
  if (ok) {
    app.hostPrivate.reveals[p] = { bids, salt };
  } else {
    st.auto[p] = true;
    ui.warn = `${playerName(p)}'s sealed bids did not check out, so they were given automatic bids.`;
  }
  maybeResolve();
}

// Host: once both players are sealed (or timed out), open the reveal; once both
// reveals are in, resolve the round.
function maybeResolve() {
  const g = game();
  const st = app.session.stage;
  const ready = [0, 1].every((p) => st.commits[p] || st.auto[p]);
  if (!ready) { commit(); return; }
  if (!st.revealing) { st.revealing = true; app.session.deadline = null; }
  const bids = [0, 1].map((p) => (st.auto[p] ? E.autoBids(E.available(g, p)) : app.hostPrivate.reveals[p]?.bids));
  if (bids.some((b) => !b)) { commit(); return; }
  const salts = [0, 1].map((p) => (st.auto[p] ? null : app.hostPrivate.reveals[p].salt));
  resolveWith(bids, salts);
}

function resolveWith(bids, salts) {
  const g = game();
  const st = app.session.stage;
  if (app.mode === 'host') {
    app.session.proofs = [...(app.session.proofs || []), { round: g.round, commits: st.commits.slice(), salts, auto: st.auto.slice() }];
  }
  app.session.game = E.resolveRound(g, bids, st.auto);
  app.session.stage = freshStage();
  app.session.deadline = null;
  app.localBids = [null, null];
  app.hostPrivate = { reveals: [null, null] };
  app.secret = null;
  commit();
}

function applyNext(p) {
  const g = game();
  if (!g || g.phase !== 'reveal') return;
  if (isOnline() && p !== 1 - g.selector) return;
  app.session.game = E.nextRound(g);
  app.session.deadline = Date.now() + E.SELECT_SECONDS * 1000;
  ui.draft = [];
  commit();
}

function checkTimeout() {
  const s = app.session;
  if (!s?.deadline || Date.now() < s.deadline) return;
  const g = s.game;
  if (g.phase !== 'bid') return; // selection waits for the selector
  if (app.mode === 'local') {
    if (!s.stage.passing) applyLocalBids(null, true);
  } else if (app.mode === 'ai') {
    s.stage.auto[0] = true;
    resolveWith([E.autoBids(E.available(g, 0)), app.localBids[1]], null);
  } else if (app.mode === 'host' && !s.stage.revealing) {
    for (const p of [0, 1]) if (!s.stage.commits[p]) s.stage.auto[p] = true;
    if (s.stage.auto[0]) app.secret = null;
    maybeResolve();
  }
}

// ---------------------------------------------------------------- Player intents (any mode)

function confirmSelection() {
  const g = game();
  if (!g || !E.isValidSelection(g, ui.draft)) return;
  sfx.confirm();
  if (app.mode === 'guest') ui.link?.send({ t: 'select', pts: ui.draft });
  else applySelect(app.mode === 'local' ? g.selector : app.me, ui.draft);
}

async function submitBids() {
  const g = game();
  const p = app.mode === 'local' ? app.session.stage.turn : app.me;
  const bids = ui.bid.slice();
  if (!E.validateBids(bids, E.available(g, p)).ok) return;
  sfx.seal();
  if (app.mode === 'local') { applyLocalBids(bids); return; }
  if (app.mode === 'ai') { resolveWith([bids, app.localBids[1]], null); return; }
  const salt = randomSalt();
  const hash = await commitBids(g.round, app.me, bids, salt);
  if (game() !== g) return;
  app.secret = { round: g.round, bids, salt, hash };
  if (app.mode === 'host') {
    app.hostPrivate.reveals[0] = { bids, salt };
    applyCommit(0, hash);
  } else {
    save();
    ui.link?.send({ t: 'commit', round: g.round, hash });
    render();
  }
}

function continueRound() {
  sfx.confirm();
  if (app.mode === 'guest') ui.link?.send({ t: 'next' });
  else applyNext(app.mode === 'local' ? 1 - game().selector : app.me);
}

function rematch() {
  const size = Number($('#endSize').value);
  if (app.mode !== 'guest' && E.SIZES.includes(size)) app.settings.size = size;
  if (app.mode === 'guest') { ui.link?.send({ t: 'rematch' }); $('#rematchBtn').textContent = 'Rematch requested'; return; }
  const g = game();
  startGame([g.players[0].name, g.players[1].name]);
}

// ---------------------------------------------------------------- Online

function hostHandlers() {
  return {
    status: (s) => { ui.status = s; render(); },
    message: (msg, conn) => onHostMessage(msg, conn),
  };
}

function onHostMessage(msg, conn) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.t === 'hello') {
    const inProgress = app.session && game().phase !== 'over';
    if (app.guestToken && msg.token !== app.guestToken && inProgress) {
      conn.send({ t: 'full' });
      setTimeout(() => conn.close(), 500);
      return;
    }
    app.guestToken = String(msg.token || '');
    ui.link.accept(conn);
    const name = cleanName(msg.name, 'Guest');
    if (!app.session) startGame([cleanName(app.myName, 'Host'), name]);
    else { app.session.game.players[1].name = name; commit(); }
    return;
  }
  if (conn !== ui.link?.conn) return;
  const g = game();
  if (!g) return;
  switch (msg.t) {
    case 'select': applySelect(1, msg.pts); break;
    case 'commit':
      if (msg.round === g.round && typeof msg.hash === 'string' && /^[0-9a-f]{64}$/.test(msg.hash)) applyCommit(1, msg.hash);
      break;
    case 'reveal': if (msg.round === g.round) applyReveal(1, msg.bids, String(msg.salt)); break;
    case 'next': applyNext(1); break;
    case 'rematch': if (g.phase === 'over') startGame([g.players[0].name, g.players[1].name]); break;
    case 'bye': ui.status = 'left'; render(); break;
  }
}

function guestHandlers() {
  return {
    status: (s) => { ui.status = s; render(); },
    open: () => ui.link.send({ t: 'hello', name: cleanName(app.myName, 'Guest'), token: app.token }),
    message: (msg) => onGuestMessage(msg),
  };
}

async function onGuestMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.t === 'full') { ui.status = 'full'; render(); return; }
  if (msg.t === 'bye') { leaveGame(); showBanner('The host ended the game.', 'info'); return; }
  if (msg.t !== 'sync' || !msg.session?.game) return;

  const prevRound = game()?.round;
  if (app.session?.id !== msg.session.id) {
    // New game (first sync or a rematch): drop anything from the old one.
    app.secret = null;
    app.verifiedRound = 0;
    app.gameCheck = null;
    ui.viewBoard = false;
    ui.warn = '';
    ui.animatedRound = msg.session.game.last?.round ?? null;
  }
  app.session = msg.session;
  app.session.deadline = msg.deadlineIn == null ? null : Date.now() + msg.deadlineIn;
  app.me = 1;
  const g = game();
  if (g.round !== prevRound) ui.draft = [];

  // Re-send whatever the host is still waiting for. Both messages are idempotent.
  const st = app.session.stage;
  if (app.secret && app.secret.round === g.round && g.phase === 'bid' && !st.auto[1]) {
    if (!st.commits[1]) ui.link.send({ t: 'commit', round: g.round, hash: app.secret.hash });
    else if (st.revealing) ui.link.send({ t: 'reveal', round: g.round, bids: app.secret.bids, salt: app.secret.salt });
  }
  await verifyHostReveal();
  save();
  render();
}

// Guest: after each round, check the host used our bids unchanged. At game over the host's
// bids are revealed with their salts, so replay the whole game against its commitments.
async function verifyHostReveal() {
  const s = app.session;
  const g = s?.game;
  const L = g?.last;
  if (L && L.round !== app.verifiedRound) {
    if (app.secret?.round === L.round && !L.auto[1] && L.bids[1]?.join() !== app.secret.bids.join()) {
      ui.warn = 'The host did not use the bids you sealed this round. The result may not be fair.';
    }
    if (app.secret?.round === L.round) app.secret = null;
    app.verifiedRound = L.round;
  }
  if (g?.phase === 'over' && !app.gameCheck) {
    app.gameCheck = (await verifyGame(g, s.proofs, 0)) ? 'ok' : 'fail';
    if (app.gameCheck === 'fail') ui.warn = "The host's revealed bids do not match what they sealed. This result may not be fair.";
  }
}

function createOnline(form) {
  if (!peerAvailable()) { setFormError('The online library did not load. Check your connection and refresh.'); return; }
  const data = new FormData(form);
  app = { ...blankApp(), token: app.token, localNames: app.localNames };
  app.mode = 'host';
  app.me = 0;
  app.myName = cleanName(data.get('name'), '');
  app.settings = { size: Number(data.get('size')) || 15, color: data.get('color') || 'random' };
  app.code = makeCode();
  save();
  ui.link = new HostLink(app.code, hostHandlers());
  render();
}

function joinOnline(code, name) {
  if (!peerAvailable()) { setFormError('The online library did not load. Check your connection and refresh.'); return; }
  code = cleanCode(code);
  if (code.length < 4) { setFormError('Enter the game code your friend sent you.'); return; }
  app = { ...blankApp(), token: app.token, localNames: app.localNames };
  app.mode = 'guest';
  app.me = 1;
  app.code = code;
  app.myName = cleanName(name, '');
  save();
  ui.link = new GuestLink(code, guestHandlers());
  render();
}

function startLocal(form) {
  const data = new FormData(form);
  app = { ...blankApp(), token: app.token };
  app.mode = 'local';
  app.localNames = [cleanName(data.get('p1'), ''), cleanName(data.get('p2'), '')];
  app.settings = { size: Number(data.get('size')) || 15, color: data.get('color') || 'random' };
  startGame([app.localNames[0] || 'Player 1', app.localNames[1] || 'Player 2']);
}

function startAI(form) {
  const data = new FormData(form);
  const level = AI.LEVELS.includes(data.get('level')) ? data.get('level') : 'medium';
  app = { ...blankApp(), token: app.token, localNames: app.localNames };
  app.mode = 'ai';
  app.me = 0;
  app.myName = cleanName(data.get('name'), '');
  app.settings = { size: Number(data.get('size')) || 15, color: data.get('color') || 'random', aiLevel: level };
  startGame([app.myName || 'You', 'Computer']);
}

// Vs computer: when it is the computer's turn to select, it "thinks" briefly, then picks.
function scheduleComputer() {
  const g = game();
  if (app.mode !== 'ai' || !g || g.phase !== 'select' || g.selector !== 1 || ui.aiTimer) return;
  ui.aiTimer = setTimeout(() => {
    ui.aiTimer = null;
    const now = game();
    if (app.mode !== 'ai' || !now || now.phase !== 'select' || now.selector !== 1) return;
    applySelect(1, AI.chooseSelection(now, 1, app.settings.aiLevel));
  }, 900 + Math.random() * 700);
}

function leaveGame() {
  if (ui.link) {
    ui.link.send({ t: 'bye' });
    const link = ui.link;
    setTimeout(() => link.close(), 200);
    ui.link = null;
  }
  app = { ...blankApp(), token: app.token, myName: app.myName, localNames: app.localNames, settings: app.settings };
  ui.status = '';
  ui.warn = '';
  ui.draft = [];
  ui.viewBoard = false;
  closeDialog('endDialog');
  history.replaceState(null, '', location.pathname);
  save();
  render();
}

// ---------------------------------------------------------------- Rendering

function render() {
  const g = game();
  const screen = g ? 'game' : (isOnline() ? 'lobby' : 'start');
  $('#screenStart').hidden = screen !== 'start';
  $('#screenLobby').hidden = screen !== 'lobby';
  $('#screenGame').hidden = screen !== 'game';
  $('#statusStrip').hidden = screen !== 'game';
  $('#historyBtn').hidden = screen !== 'game';
  $('#newGameBtn').hidden = screen === 'start';
  $('#soundBtn').textContent = isMuted() ? 'Sound off' : 'Sound on';
  $('#soundBtn').setAttribute('aria-pressed', String(isMuted()));
  renderBanner();
  if (screen === 'start') renderStart();
  if (screen === 'lobby') renderLobby();
  if (screen === 'game') renderGame();
}

function showBanner(text, kind = '') {
  ui.flash = { text, kind };
  renderBanner();
}

function renderBanner() {
  const el = $('#banner');
  let text = '';
  let kind = '';
  const inGame = !!game();
  if (ui.warn) { text = ui.warn; kind = 'warn'; }
  else if (app.mode === 'host' && inGame) {
    if (ui.status === 'lost' || ui.status === 'waiting') { text = `${playerName(1)} is disconnected. Waiting for them to come back…`; kind = 'info'; }
    else if (ui.status === 'left') { text = `${playerName(1)} left the game.`; kind = 'warn'; }
    else if (ui.status === 'reclaiming' || ui.status === 'starting') { text = 'Reopening your game room…'; kind = 'info'; }
    else if (ui.status === 'offline') { text = 'Connection to the matchmaking server dropped. Retrying…'; kind = 'warn'; }
  } else if (app.mode === 'guest' && inGame) {
    if (['lost', 'host-missing', 'connecting', 'starting'].includes(ui.status)) { text = `Reconnecting to ${playerName(0)}…`; kind = 'info'; }
    else if (ui.status === 'offline') { text = 'Connection dropped. Retrying…'; kind = 'warn'; }
  }
  if (!text && ui.flash) { text = ui.flash.text; kind = ui.flash.kind; }
  el.hidden = !text;
  el.textContent = text;
  el.className = `banner ${kind}`;
}

function renderStart() {
  for (const [tab, id] of [['online', 'Online'], ['ai', 'Ai'], ['local', 'Local']]) {
    const on = ui.tab === tab;
    $(`#tab${id}`).setAttribute('aria-selected', String(on));
    $(`#tab${id}`).tabIndex = on ? 0 : -1;
    $(`#panel${id}`).hidden = !on;
  }
}

function fillStartForms() {
  const host = $('#panelOnline');
  host.elements.name.value = app.myName || '';
  const local = $('#panelLocal');
  local.elements.p1.value = app.localNames[0] || '';
  local.elements.p2.value = app.localNames[1] || '';
  const ai = $('#panelAi');
  ai.elements.name.value = app.myName || '';
  const level = ai.querySelector(`input[name="level"][value="${app.settings.aiLevel || 'medium'}"]`);
  if (level) level.checked = true;
  for (const form of [host, local, ai]) {
    const size = form.querySelector(`input[name="size"][value="${app.settings.size}"]`);
    if (size) size.checked = true;
    const color = form.querySelector(`input[name="color"][value="${app.settings.color}"]`);
    if (color) color.checked = true;
  }
}

function setFormError(text) {
  $('#onlineError').textContent = text;
  if (text) sfx.error();
}

function renderLobby() {
  const host = app.mode === 'host';
  $('#lobbyHost').hidden = !host;
  $('#lobbyGuest').hidden = host;
  const link = `${location.origin}${location.pathname}?join=${app.code}`;
  $('#shareLink').value = link;
  $('#lobbyCode').textContent = app.code;
  $('#guestCode').textContent = app.code;
  const msg = {
    starting: 'Opening a game room…',
    reclaiming: 'Opening a game room…',
    waiting: 'Waiting for your opponent…',
    connecting: 'Looking for the host…',
    'host-missing': 'No game found with that code yet. Still trying…',
    connected: 'Connected. Setting up the board…',
    offline: 'Could not reach the matchmaking server. Retrying…',
    full: 'That game already has two players.',
  }[ui.status] || (host ? 'Waiting for your opponent…' : 'Connecting…');
  $('#lobbyStatus span:last-child').textContent = msg;
}

function buildBoard(size) {
  const board = $('#board');
  board.style.setProperty('--n', size);
  const stars = { 13: [3, 6, 9], 15: [3, 7, 11], 19: [3, 9, 15] }[size];
  let svg = `<svg class="board-lines" viewBox="0 0 ${size} ${size}" preserveAspectRatio="none" aria-hidden="true">`;
  for (let i = 0; i < size; i++) {
    svg += `<line x1="0.5" y1="${i + 0.5}" x2="${size - 0.5}" y2="${i + 0.5}"/><line x1="${i + 0.5}" y1="0.5" x2="${i + 0.5}" y2="${size - 0.5}"/>`;
  }
  for (const r of stars) for (const c of stars) svg += `<circle cx="${c + 0.5}" cy="${r + 0.5}" r="0.11"/>`;
  svg += '</svg>';
  let cells = '';
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      cells += `<button type="button" class="cell" role="gridcell" data-r="${r}" data-c="${c}" tabindex="-1"><span class="stone"></span><span class="mark"></span></button>`;
    }
  }
  board.innerHTML = `<div class="board-grid">${svg}${cells}</div>`;
  board.querySelector('.cell').tabIndex = 0;
  ui.builtSize = size;
  sizeMarks();
}

function sizeMarks() {
  const grid = $('.board-grid');
  if (!grid || !ui.builtSize) return;
  $('#board').style.setProperty('--cell', `${grid.clientWidth / ui.builtSize}px`);
}

// Who is acting right now on this screen.
function actorFor(kind) {
  const g = game();
  if (!g) return null;
  if (kind === 'select') return app.mode === 'local' || app.me === g.selector ? g.selector : null;
  if (kind === 'bid') {
    if (app.mode === 'local') return app.session.stage.passing ? null : app.session.stage.turn;
    if (app.mode === 'ai') return 0;
    return app.me;
  }
  return null;
}

function renderGame() {
  const g = game();
  const s = app.session;
  if (ui.builtSize !== g.size) buildBoard(g.size);
  $('#screenGame').dataset.phase = g.phase;

  const phaseNames = { select: 'Selection', bid: 'Bidding', reveal: 'Reveal', over: 'Game over' };
  $('#roundLabel').textContent = `Round ${g.round}`;
  $('#phaseLabel').textContent = phaseNames[g.phase];
  renderTimer();

  renderPlayer(0);
  renderPlayer(1);
  renderBoard();
  renderPhase();
  renderPass();
  scheduleComputer();

  // Reveal animation and sound, once per resolved round.
  if (g.last && g.last.round !== ui.animatedRound) {
    if (ui.animatedRound !== null || g.phase !== 'select') {
      sfx.reveal();
      g.last.winners.forEach((_, i) => sfx.place(i));
    }
    ui.animatedRound = g.last.round;
  }

  if (g.phase !== 'over') closeDialog('endDialog');
  if (g.phase === 'over' && ui.endShownFor !== s.id) {
    ui.endShownFor = s.id;
    setTimeout(() => {
      if (game()?.phase !== 'over') return;
      if (g.result.type === 'win') sfx.win();
      openEnd();
    }, 1400);
  }
}

function renderTimer() {
  const el = $('#timer');
  const s = app.session;
  const g = s?.game;
  if (!g) return;
  el.className = 'timer';
  if (g.phase === 'select' || g.phase === 'bid') {
    if (app.mode === 'ai' && g.phase === 'select' && g.selector === 1) { el.textContent = 'Thinking'; el.classList.add('paused'); return; }
    if (g.phase === 'bid' && s.stage.revealing) { el.textContent = 'Revealing'; el.classList.add('paused'); return; }
    if (!s.deadline) { el.textContent = 'Paused'; el.classList.add('paused'); return; }
    const left = Math.max(0, Math.ceil((s.deadline - Date.now()) / 1000));
    if (left === 0 && g.phase === 'select') { el.textContent = "Time's up"; el.classList.add('expired'); return; }
    el.textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
    if (left <= 10) el.classList.add('low');
    if (left <= 5 && left > 0 && left !== ui.lastTick) { ui.lastTick = left; if (amActing()) sfx.tick(); }
  } else {
    el.textContent = '';
  }
}

function amActing() {
  const g = game();
  if (!g) return false;
  if (g.phase === 'select') return actorFor('select') !== null;
  if (g.phase === 'bid') return actorFor('bid') !== null && !mySealed();
  return false;
}

function mySealed() {
  const g = game();
  const st = app.session.stage;
  if (app.mode === 'local' || app.mode === 'ai') return false;
  return !!(st.commits[app.me] || st.auto[app.me] || (app.secret && app.secret.round === g.round));
}

// Points, spend, carryover and bids are private to their owner until the game ends.
// On a shared device nobody's numbers are on the main screen; each player sees their
// own on their bidding screen.
function canSee(p) {
  const g = game();
  return g?.phase === 'over' || ((isOnline() || app.mode === 'ai') && p === app.me);
}

function renderPlayer(p) {
  const g = game();
  const s = app.session;
  const el = $(`#player${p}`);
  const pl = g.players[p];
  const visible = canSee(p);
  const avail = visible ? E.available(g, p) : null;
  const st = s.stage;
  const chips = [];
  if (app.mode === 'ai' && p === 1) chips.push(`<span class="chip">${esc(app.settings.aiLevel)}</span>`);
  if (g.phase !== 'over') chips.push(p === g.selector ? '<span class="chip gold">Selector</span>' : '');
  let status = '';
  if (g.phase === 'bid') {
    if (st.auto[p] && visible) status = '<span class="chip red">Auto bid</span>';
    else if (st.auto[p]) status = '<span class="chip cyan">Bid sealed</span>';
    else if (app.mode === 'local' || app.mode === 'ai') status = app.localBids[p] ? '<span class="chip cyan">Bid sealed</span>' : (st.turn === p ? '<span class="chip">Bidding</span>' : '<span class="chip">Waiting</span>');
    else status = st.commits[p] ? '<span class="chip cyan">Bid sealed</span>' : '<span class="chip">Bidding…</span>';
  } else if (g.phase === 'over' && g.result) {
    if (g.result.winner === p) status = '<span class="chip gold">Winner</span>';
    else if (g.result.type === 'draw') status = '<span class="chip">Draw</span>';
  }
  const active = (g.phase === 'select' && p === g.selector) || (g.phase === 'bid' && app.mode === 'local' && st.turn === p);
  el.classList.toggle('active', active);
  const you = (isOnline() || app.mode === 'ai') && p === app.me ? '<span class="you-tag">you</span>' : '';
  el.setAttribute('aria-label', `${pl.name}, ${pl.color} stones, ${visible ? `${avail} points available` : 'points hidden'}`);
  const points = visible
    ? `<span class="points">${avail}</span><span class="points-label">points</span>`
    : '<span class="points hidden-points" aria-hidden="true">?</span><span class="points-label">points hidden</span>';
  const sub = visible
    ? `+${g.carry[p]} carried · ${g.spent[p]} spent`
    : (app.mode === 'local' ? 'Private to each player' : 'Hidden until the game ends');
  el.innerHTML = `
    <div class="player-head">
      <span class="stone-icon ${pl.color}" aria-hidden="true"></span>
      <span class="player-name">${esc(pl.name)}</span>${you}
    </div>
    <div class="points-row">${points}</div>
    <p class="player-sub">${sub}</p>
    <div class="player-status">${chips.join('')} ${status}</div>`;
}

function renderBoard() {
  const g = game();
  const board = $('#board');
  const selecting = g.phase === 'select' && actorFor('select') !== null && !ui.viewBoard;
  board.classList.toggle('selecting', selecting);
  const cands = selecting ? E.selectionCandidates(g, ui.draft) : [];
  const key = (r, c) => r * g.size + c;
  const candSet = new Set(cands.map(([r, c]) => key(r, c)));
  const draftIdx = new Map(ui.draft.map(([r, c], i) => [key(r, c), i]));
  const slotIdx = new Map((g.phase === 'bid' && g.selection ? g.selection : []).map(([r, c], i) => [key(r, c), i]));
  const lastIdx = new Map((g.last && g.phase !== 'bid' ? g.last.selection : []).map(([r, c], i) => [key(r, c), i]));
  const winSet = new Map((g.result?.lines ?? []).flat().map(([r, c], i) => [key(r, c), i % 5]));
  const animate = g.last && g.last.round !== ui.animatedRound;

  for (const cell of board.querySelectorAll('.cell')) {
    const r = Number(cell.dataset.r);
    const c = Number(cell.dataset.c);
    const k = key(r, c);
    const v = g.board[k];
    const color = v ? g.players[v - 1].color : '';
    cell.className = 'cell';
    if (color) cell.classList.add(color);
    let label = `${E.coordName(r, c)}, ${color ? `${color} stone` : 'empty'}`;
    const mark = cell.lastElementChild;
    mark.textContent = '';
    if (candSet.has(k)) cell.classList.add('cand');
    if (draftIdx.has(k)) { cell.classList.add('pick'); label += ', selected'; }
    if (slotIdx.has(k)) { cell.classList.add('slot'); mark.textContent = slotIdx.get(k) + 1; label += `, slot ${slotIdx.get(k) + 1}`; }
    if (lastIdx.has(k)) {
      cell.classList.add('last');
      if (animate) { cell.classList.add('new'); cell.style.setProperty('--d', `${350 + lastIdx.get(k) * 220}ms`); }
      label += ', just placed';
    }
    if (winSet.has(k)) { cell.classList.add('win'); cell.style.setProperty('--wd', `${winSet.get(k) * 90}ms`); label += ', winning line'; }
    cell.setAttribute('aria-label', label);
  }
}

function renderPhase() {
  const g = game();
  const s = app.session;
  const el = $('#phasePanel');
  const st = s.stage;

  if (ui.viewBoard && g.phase === 'over') {
    el.innerHTML = `
      <p class="eyebrow">Final board</p>
      <h2>${esc(resultHeadline())}</h2>
      <div class="phase-actions">
        <button class="btn btn-primary" type="button" data-action="show-result">Show result</button>
      </div>`;
    return;
  }

  if (g.phase === 'select') {
    const actor = actorFor('select');
    if (actor === null) {
      el.innerHTML = `<p class="eyebrow">Selection</p><h2>${esc(playerName(g.selector))} is choosing three points</h2><p>You will both bid once they confirm.</p>`;
      return;
    }
    const valid = E.isValidSelection(g, ui.draft);
    const expired = s.deadline && Date.now() >= s.deadline;
    el.innerHTML = `
      <p class="eyebrow">Selection</p>
      <h2>${esc(playerName(actor))}: select 3 consecutive empty intersections</h2>
      <p>Across, down or diagonal. Tap a picked point again to remove it.${expired ? ' <strong>Time is up. A selection is still required.</strong>' : ''}</p>
      <div class="pick-count" aria-label="${ui.draft.length} of 3 selected">${[0, 1, 2].map((i) => `<span class="pick-dot ${i < ui.draft.length ? 'on' : ''}"></span>`).join('')}</div>
      <div class="phase-actions">
        <button class="btn btn-ghost" type="button" data-action="undo" ${ui.draft.length ? '' : 'disabled'}>Undo</button>
        <button class="btn btn-primary" type="button" data-action="confirm-select" ${valid ? '' : 'disabled'}>Confirm selection</button>
      </div>`;
    return;
  }

  if (g.phase === 'bid') {
    if (st.revealing || (app.mode === 'local' && st.passing)) {
      el.innerHTML = `<div class="sealed"><div class="seal" aria-hidden="true">✦</div><h2>${st.revealing ? 'Opening the sealed bids…' : 'Passing the device'}</h2></div>`;
      return;
    }
    const p = actorFor('bid');
    if (mySealed()) {
      const opp = 1 - app.me;
      el.innerHTML = `<div class="sealed"><div class="seal" aria-hidden="true">✓</div><h2>Your bids are sealed</h2><p>${st.auto[app.me] ? 'Time ran out, so automatic bids were used.' : `Waiting for ${esc(playerName(opp))}…`}</p></div>`;
      return;
    }
    const avail = E.available(g, p);
    const bidKey = `${s.id}-${g.round}-${p}`;
    if (ui.bidKey !== bidKey) { ui.bidKey = bidKey; ui.bid = [1, 1, 1]; }
    renderBidForm(el, p, avail);
    return;
  }

  if (g.phase === 'reveal' || g.phase === 'over') {
    const L = g.last;
    const cols = [0, 1].filter(canSee);
    const over = g.phase === 'over';
    const rows = L.selection.map(([r, c], i) => {
      const w = L.winners[i];
      const d = (j) => `style="--d:${i * 120 + j * 60}ms"`;
      const bidCells = cols.map((p, j) => `<td class="${w === p ? 'won' : 'lost'}" ${d(j + 1)}>${L.bids[p][i]}</td>`).join('');
      return `<tr>
        <td ${d(0)}>Slot ${i + 1} <span class="slot-coord">${E.coordName(r, c)}</span></td>
        ${bidCells}
        <td ${d(cols.length + 1)}><span class="stone-icon small ${g.players[w].color}" aria-hidden="true"></span> <span class="won-name">${esc(playerName(w))}</span>${reasonChip(L, i)}</td>
      </tr>`;
    }).join('');
    const heads = cols.map((p) => `<th>${over ? esc(g.players[p].name) : 'Your bid'}</th>`).join('');
    const tie = L.selection.some((_, i) => slotReason(L, i) === 'tie');
    const carry = cols.map((p) => `<li><span>${over ? esc(playerName(p)) : 'You'}${L.auto[p] ? ' (auto)' : ''}</span><span>Unspent: <strong>${L.unspent[p]}</strong> → Carryover: <strong>${L.carry[p]}</strong></span></li>`).join('');
    const privacy = over ? ''
      : `<p>${cols.length ? 'Your opponent\'s bids and points stay hidden until the game ends.' : 'Bids, points and carryover stay private. Each player sees their own on their bidding screen.'}</p>`;
    let footer;
    if (g.phase === 'over') {
      footer = `<div class="phase-actions"><button class="btn btn-primary" type="button" data-action="show-result">Show result</button></div>`;
    } else {
      const nextSel = 1 - g.selector;
      const canGo = !isOnline() || app.me === nextSel;
      footer = `<p>Next selector: <strong>${esc(playerName(nextSel))}</strong></p>
        <div class="phase-actions">${canGo
          ? `<button class="btn btn-primary" type="button" data-action="next">Start round ${g.round + 1}</button>`
          : `<p>Waiting for ${esc(playerName(nextSel))} to start the next round…</p>`}</div>`;
    }
    el.innerHTML = `
      <p class="eyebrow">Round ${L.round} reveal</p>
      <table class="reveal-table">
        <thead><tr><th>Slot</th>${heads}<th>Won by</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
      ${tie ? `<p class="rule-note"><strong>Tie rule:</strong> equal bids go to the player who did not select, so ${esc(playerName(1 - L.selector))} took the tied slot${L.selection.filter((_, i) => slotReason(L, i) === 'tie').length > 1 ? 's' : ''}.</p>` : ''}
      ${carry ? `<ul class="carry-list">${carry}</ul>` : ''}
      ${privacy}
      ${footer}`;
  }
}

function renderBidForm(el, p, avail) {
  const g = game();
  const check = E.validateBids(ui.bid, avail);
  const total = ui.bid.reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0);
  const remaining = avail - total;
  const slots = g.selection.map(([r, c], i) => {
    const b = ui.bid[i];
    const max = avail - 2;
    return `<div class="bid-slot">
      <div><span class="slot-name">Slot ${i + 1}</span><span class="slot-coord">${E.coordName(r, c)}</span></div>
      <div class="stepper">
        <button class="step-btn" type="button" data-action="bid-dec" data-slot="${i}" aria-label="Lower Slot ${i + 1} bid" ${b <= 1 ? 'disabled' : ''}>−</button>
        <input class="bid-input ${Number.isInteger(b) && b >= 1 ? '' : 'invalid'}" type="number" inputmode="numeric" min="1" max="${max}" step="1" value="${Number.isFinite(b) ? b : ''}" data-slot="${i}" aria-label="Slot ${i + 1} bid">
        <button class="step-btn" type="button" data-action="bid-inc" data-slot="${i}" aria-label="Raise Slot ${i + 1} bid" ${remaining <= 0 ? 'disabled' : ''}>+</button>
      </div>
    </div>`;
  }).join('');
  el.innerHTML = `
    <p class="eyebrow">Bidding${app.mode === 'local' ? ` · ${esc(playerName(p))}` : ''}</p>
    <h2>Bid at least 1 on each slot</h2>
    ${privateSummary(p, avail)}
    <div class="bid-slots">${slots}</div>
    <div class="remaining ${remaining < 0 ? 'over' : ''}">
      <span>Remaining<br><span class="remaining-note">Half of what is left carries over</span></span>
      <span class="remaining-num" id="remainingNum">${remaining}</span>
    </div>
    <p class="bid-error" role="alert">${check.ok ? '' : esc(check.error)}</p>
    <button class="btn btn-primary btn-block" type="button" data-action="confirm-bids" ${check.ok ? '' : 'disabled'}>Confirm bids</button>`;
}

// 'tie' | 'higher' | null. Older saves have no reasons; work them out when both bids are known.
function slotReason(L, i) {
  if (L.reasons) return L.reasons[i];
  if (L.bids[0]?.[i] != null && L.bids[1]?.[i] != null) return L.bids[0][i] === L.bids[1][i] ? 'tie' : 'higher';
  return null;
}

function reasonChip(L, i) {
  const why = slotReason(L, i);
  if (why === 'tie') return '<span class="reason tie">Tie · non-selector wins</span>';
  if (why === 'higher') return '<span class="reason">Higher bid</span>';
  return '';
}

// The bidder's own numbers, shown only on their bidding screen.
function privateSummary(p, avail) {
  const g = game();
  const L = g.last;
  let html = `<p class="private-total"><strong>${avail}</strong> points this round <span>${E.FRESH_POINTS} fresh + ${g.carry[p]} carried</span></p>`;
  if (L && L.unspent[p] != null) {
    html += `<p>Last round: spent ${L.avail[p] - L.unspent[p]}, <span class="nowrap">unspent ${L.unspent[p]} → carried ${L.carry[p]}</span></p>`;
  }
  return `<div class="private-note">${html}</div>`;
}

function renderPass() {
  const g = game();
  const st = app.session.stage;
  const show = app.mode === 'local' && g.phase === 'bid' && st.passing;
  $('#passOverlay').hidden = !show;
  if (!show) return;
  const p = st.turn;
  $('#passRound').textContent = `Round ${g.round} · Bidding`;
  $('#passTitle').textContent = `Pass the device to ${playerName(p)}`;
  $('#passText').textContent = `${playerName(1 - p)}, look away. ${playerName(p)} has 60 seconds once they start.`;
  $('#passBtn').textContent = `I'm ${playerName(p)}, show my bids`;
}

function resultHeadline() {
  const r = game().result;
  if (r.type === 'draw') return 'Draw';
  return `${playerName(r.winner)} wins`;
}

function openEnd() {
  const g = game();
  const r = g.result;
  $('#endTitle').textContent = resultHeadline();
  let reason;
  if (r.reason === 'board') reason = 'No three empty points in a row are left.';
  else if (r.type === 'draw') reason = `Both players made ${r.counts[0]} five-in-a-row line${r.counts[0] > 1 ? 's' : ''} in the same round.`;
  else if (r.counts[0] && r.counts[1]) reason = `Both made fives in the same round. ${playerName(r.winner)} made more (${r.counts[r.winner]} to ${r.counts[1 - r.winner]}).`;
  else reason = `Exactly five in a row for ${g.players[r.winner].color}.`;
  $('#endReason').textContent = reason;
  const line = r.lines.length ? r.lines.map((l) => l.map(([rr, cc]) => E.coordName(rr, cc)).join(' ')).join(', ') : 'None';
  $('#endStats').innerHTML = `
    <div><dt>Rounds</dt><dd>${g.round}</dd></div>
    <div><dt>${esc(g.players[0].name)} spent</dt><dd>${g.spent[0]} pts</dd></div>
    <div><dt>${esc(g.players[1].name)} spent</dt><dd>${g.spent[1]} pts</dd></div>
    <div><dt>Winning line</dt><dd>${esc(line)}</dd></div>
    ${isOnline() ? `<div><dt>Sealed bids</dt><dd>${sealedCheckText()}</dd></div>` : ''}`;
  $('#endSize').value = String(app.settings.size);
  $('#endSizeField').hidden = app.mode === 'guest';
  $('#rematchBtn').textContent = app.mode === 'guest' ? 'Ask for a rematch' : 'Play again';
  openDialog('endDialog');
}

function sealedCheckText() {
  if (app.mode === 'host') return ui.warn ? 'Problem found' : 'All verified';
  return { ok: 'All verified', fail: 'Mismatch found' }[app.gameCheck] || 'Checking…';
}

function renderHistory() {
  const g = game();
  if (!g?.history.length) { $('#historyBody').innerHTML = '<p class="history-empty">No rounds played yet.</p>'; return; }
  const cols = [0, 1].filter(canSee);
  const over = g.phase === 'over';
  $('#historyBody').innerHTML = g.history.slice().reverse().map((h) => {
    const pts = h.selection.map(([r, c]) => E.coordName(r, c)).join(' ');
    const won = h.winners.map((w, i) => `<span class="stone-icon small ${g.players[w].color}" title="${slotReason(h, i) === 'tie' ? 'Tie' : 'Higher bid'}"></span>${slotReason(h, i) === 'tie' ? '<span class="reason tie inline">tie</span>' : ''}`).join(' ');
    return `<div class="history-row">
      <div class="h-top"><span>Round ${h.round}</span><span>${won}</span></div>
      <div>${esc(g.players[h.selector].name)} selected ${pts}</div>
      ${cols.length
        ? cols.map((p) => `<div>${over ? esc(g.players[p].name) : 'Your bids'}: ${h.bids[p].join(' / ')}${h.auto[p] ? ' (auto)' : ''} · carryover ${h.carry[p]}</div>`).join('')
        : '<div>Bids are private until the game ends.</div>'}
    </div>`;
  }).join('');
}

function openDialog(id) { const d = document.getElementById(id); if (!d.open) d.showModal(); }
function closeDialog(id) { const d = document.getElementById(id); if (d?.open) d.close(); }

// ---------------------------------------------------------------- Events

function onCellClick(cell) {
  const g = game();
  if (!g || g.phase !== 'select' || actorFor('select') === null || ui.viewBoard) return;
  const pt = [Number(cell.dataset.r), Number(cell.dataset.c)];
  const i = ui.draft.findIndex((d) => sameCell(d, pt));
  if (i >= 0) { ui.draft.splice(i, 1); sfx.unpick(); render(); return; }
  if (ui.draft.length >= 3 || !E.selectionCandidates(g, ui.draft).some((c) => sameCell(c, pt))) { sfx.error(); return; }
  ui.draft.push(pt);
  sfx.pick();
  render();
}

function setBid(slot, value) {
  ui.bid[slot] = value;
  renderPhase();
  const input = document.querySelector(`.bid-input[data-slot="${slot}"]`);
  return input;
}

function askConfirm(text, onOk) {
  $('#confirmText').textContent = text;
  const dlg = $('#confirmDialog');
  dlg.returnValue = '';
  dlg.onclose = () => { if (dlg.returnValue === 'ok') onOk(); };
  openDialog('confirmDialog');
}

function requestHome() {
  const g = game();
  const busy = g && g.phase !== 'over';
  if (busy || (isOnline() && !g)) {
    askConfirm(isOnline() ? 'You will leave the online game and your opponent will be told.' : 'The game in progress will be lost.', leaveGame);
  } else if (g) {
    leaveGame();
  }
}

document.addEventListener('click', (e) => {
  const cell = e.target.closest('.cell');
  if (cell) { onCellClick(cell); return; }
  const btn = e.target.closest('[data-action]');
  if (!btn || btn.disabled) return;
  const slot = Number(btn.dataset.slot);
  switch (btn.dataset.action) {
    case 'tab': ui.tab = btn.dataset.tab; render(); break;
    case 'join': {
      const form = $('#panelOnline');
      joinOnline(form.elements.code.value, form.elements.name.value);
      break;
    }
    case 'copy-link':
      navigator.clipboard?.writeText($('#shareLink').value).then(() => {
        $('#copyBtn').textContent = 'Copied';
        setTimeout(() => { $('#copyBtn').textContent = 'Copy link'; }, 1600);
      });
      break;
    case 'leave': leaveGame(); break;
    case 'home': if (game() || isOnline()) requestHome(); break;
    case 'new-game': requestHome(); break;
    case 'home-confirmed': leaveGame(); break;
    case 'rules': openDialog('rulesDialog'); break;
    case 'history': renderHistory(); openDialog('historyDialog'); break;
    case 'sound': setMuted(!isMuted()); render(); break;
    case 'undo': ui.draft.pop(); sfx.unpick(); render(); break;
    case 'confirm-select': confirmSelection(); break;
    case 'bid-inc': setBid(slot, (Number.isFinite(ui.bid[slot]) ? ui.bid[slot] : 0) + 1); sfx.pick(); break;
    case 'bid-dec': setBid(slot, Math.max(1, (Number.isFinite(ui.bid[slot]) ? ui.bid[slot] : 2) - 1)); sfx.unpick(); break;
    case 'confirm-bids': submitBids(); break;
    case 'next': continueRound(); break;
    case 'pass-ready':
      app.session.stage.passing = false;
      app.session.deadline = Date.now() + E.BID_SECONDS * 1000;
      commit();
      break;
    case 'show-result': ui.viewBoard = false; openEnd(); render(); break;
    case 'view-board': ui.viewBoard = true; closeDialog('endDialog'); render(); break;
    case 'rematch': rematch(); break;
  }
});

document.addEventListener('input', (e) => {
  const input = e.target.closest('.bid-input');
  if (!input) return;
  const slot = Number(input.dataset.slot);
  const raw = input.value.trim();
  ui.bid[slot] = raw === '' ? NaN : Number(raw);
  // Update the counter and button without rebuilding the input being typed in.
  const g = game();
  const p = actorFor('bid');
  const avail = E.available(g, p);
  const check = E.validateBids(ui.bid, avail);
  const total = ui.bid.reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0);
  $('#remainingNum').textContent = avail - total;
  $('#remainingNum').parentElement.classList.toggle('over', avail - total < 0);
  input.classList.toggle('invalid', !(Number.isInteger(ui.bid[slot]) && ui.bid[slot] >= 1));
  $('.bid-error').textContent = check.ok ? '' : check.error;
  $('[data-action="confirm-bids"]').disabled = !check.ok;
  document.querySelectorAll('[data-action="bid-inc"]').forEach((b) => { b.disabled = avail - total <= 0; });
  document.querySelectorAll('[data-action="bid-dec"]').forEach((b) => { b.disabled = !(ui.bid[Number(b.dataset.slot)] > 1); });
});

document.addEventListener('submit', (e) => {
  const form = e.target.closest('[data-form]');
  if (!form) return;
  e.preventDefault();
  setFormError('');
  if (form.dataset.form === 'host') createOnline(form);
  if (form.dataset.form === 'local') startLocal(form);
  if (form.dataset.form === 'ai') startAI(form);
});

// Arrow keys move around the board (one tab stop for the whole grid).
$('#board').addEventListener('keydown', (e) => {
  const cell = e.target.closest('.cell');
  const g = game();
  if (!cell || !g) return;
  const moves = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] };
  const m = moves[e.key];
  if (!m) return;
  e.preventDefault();
  const r = Math.min(g.size - 1, Math.max(0, Number(cell.dataset.r) + m[0]));
  const c = Math.min(g.size - 1, Math.max(0, Number(cell.dataset.c) + m[1]));
  const next = $(`#board .cell[data-r="${r}"][data-c="${c}"]`);
  cell.tabIndex = -1;
  next.tabIndex = 0;
  next.focus();
});

$('#panelOnline').elements.name.addEventListener('change', (e) => { app.myName = cleanName(e.target.value, ''); save(); });
window.addEventListener('resize', sizeMarks);

setInterval(() => {
  if (!app.session) return;
  if (app.mode === 'local' || app.mode === 'ai' || app.mode === 'host') checkTimeout();
  renderTimer();
  // Refresh the selection panel once when the selector's clock runs out.
  const g = game();
  if (g?.phase === 'select' && app.session.deadline && Date.now() >= app.session.deadline && !ui.expiredShown) {
    ui.expiredShown = true;
    renderPhase();
  }
  if (g?.phase !== 'select' || (app.session.deadline && Date.now() < app.session.deadline)) ui.expiredShown = false;
}, 250);

// ---------------------------------------------------------------- Boot

function boot() {
  fillStartForms();
  const join = cleanCode(new URLSearchParams(location.search).get('join'));
  ui.animatedRound = game()?.last?.round ?? null;
  if (game()?.phase === 'over') ui.endShownFor = app.session.id;

  const resumeOnline = () => {
    if (app.mode === 'host') ui.link = new HostLink(app.code, hostHandlers());
    if (app.mode === 'guest') ui.link = new GuestLink(app.code, guestHandlers());
  };

  if (join && !(app.mode === 'guest' && app.code === join)) {
    ui.tab = 'online';
    $('#joinCode').value = join;
    if (app.session && game().phase !== 'over') {
      // Keep the current game unless they choose to leave it.
      askConfirm('You have a game in progress. Leave it to join this new one?', () => { leaveGame(); $('#joinCode').value = join; render(); $('#panelOnline').elements.name.focus(); });
      whenPeerReady(resumeOnline);
    } else {
      if (app.mode) { app = { ...blankApp(), token: app.token, myName: app.myName, localNames: app.localNames, settings: app.settings }; save(); }
      $('#joinCode').value = join;
    }
  } else {
    whenPeerReady(resumeOnline);
  }
  render();
  if (!app.mode && join) $('#panelOnline').elements.name.focus();
}

// The PeerJS script is deferred; wait for it before reopening an online game.
function whenPeerReady(fn) {
  if (!isOnline()) return;
  if (peerAvailable()) { fn(); return; }
  window.addEventListener('load', () => (peerAvailable() ? fn() : showBanner('The online library did not load. Check your connection and refresh.', 'warn')), { once: true });
}

boot();
