// Small synthesised sound effects. No audio files.

const KEY = 'point-gomoku:muted';
let ctx = null;
let muted = localStorage.getItem(KEY) === '1';

function tone(freq, dur, { type = 'sine', gain = 0.08, when = 0, slide = null } = {}) {
  if (muted) return;
  try {
    ctx ||= new (window.AudioContext || window.webkitAudioContext)();
    if (ctx.state === 'suspended') ctx.resume();
    const t = ctx.currentTime + when;
    const osc = ctx.createOscillator();
    const amp = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t);
    if (slide) osc.frequency.exponentialRampToValueAtTime(slide, t + dur);
    amp.gain.setValueAtTime(0.0001, t);
    amp.gain.exponentialRampToValueAtTime(gain, t + 0.012);
    amp.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    osc.connect(amp).connect(ctx.destination);
    osc.start(t);
    osc.stop(t + dur + 0.05);
  } catch { /* audio unavailable */ }
}

export const sfx = {
  pick: () => tone(660, 0.07, { type: 'triangle' }),
  unpick: () => tone(440, 0.07, { type: 'triangle', gain: 0.05 }),
  confirm: () => { tone(520, 0.09, { type: 'triangle' }); tone(780, 0.14, { type: 'triangle', when: 0.08 }); },
  seal: () => tone(260, 0.16, { type: 'square', gain: 0.035 }),
  reveal: () => tone(180, 0.4, { type: 'sawtooth', gain: 0.03, slide: 720 }),
  place: (i = 0) => tone(150, 0.14, { type: 'triangle', gain: 0.16, when: 0.35 + i * 0.22 }),
  tick: () => tone(1100, 0.035, { gain: 0.03 }),
  error: () => tone(140, 0.12, { type: 'square', gain: 0.03 }),
  win: () => [523, 659, 784, 1047].forEach((f, i) => tone(f, 0.32, { type: 'triangle', when: i * 0.13 })),
};

export const isMuted = () => muted;
export function setMuted(value) {
  muted = value;
  localStorage.setItem(KEY, value ? '1' : '0');
}
