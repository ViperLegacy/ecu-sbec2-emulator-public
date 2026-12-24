// V10 sound engine: stability, firing-order harmonics, level and speed.
// Run from ecu/sbec2/viper:  node emulator/tests/engine_sound.test.mjs [--wav out.wav]
import fs from 'node:fs';
import { EngineSound, Studio, FIRING, RATE, VIPER } from '../gui/sound/engine_sound.js';
import { SLOT_TO_CYL } from '../machine/outputs.js';

let passed = 0, failed = 0;
const check = (name, cond, detail = '') => { cond ? passed++ : failed++; console.log(`  ${cond ? 'ok  ' : 'FAIL'} ${name}${detail !== '' ? '  -- ' + detail : ''}`); };

// firing table
{
  const order = FIRING.map((f) => f.cyl), k = SLOT_TO_CYL.indexOf(1);
  check('firing order matches the firmware slots', order.every((c, i) => c === SLOT_TO_CYL[(k + i) % 10]), order.join('-'));
  const gaps = FIRING.map((f, i) => ((FIRING[(i + 1) % 10].deg - f.deg) + 720) % 720);
  check('gaps alternate 54 / 90 degrees', gaps.every((g, i) => g === (i & 1 ? 90 : 54)), gaps.join(' '));
  for (const b of [0, 1]) { const d = FIRING.filter((f) => f.bank === b).map((f) => f.deg); check(`bank ${b} fires evenly every 144 degrees`, d.every((x, i) => !i || x - d[i - 1] === 144)); }
}

const studio = new Studio(new EngineSound(undefined, { seed: 12345 }));
const block = 128;
function render(sec, state) {
  const n = Math.round(sec * RATE / block), L = new Float32Array(n * block), R = new Float32Array(n * block);
  for (let i = 0; i < n; i++) {
    studio.e.set(typeof state === 'function' ? state(i * block / RATE) : state);
    studio.render(L.subarray(i * block, (i + 1) * block), R.subarray(i * block, (i + 1) * block));
  }
  return [L, R];
}
const rms = (x) => Math.sqrt(x.reduce((s, v) => s + v * v, 0) / x.length);
const bad = (x) => x.some((v) => !Number.isFinite(v) || Math.abs(v) > 1);
/** Amplitude at a frequency (Hann-windowed single DFT bin, best of a small search). */
function tone(x, f) {
  let best = 0;
  for (let k = -3; k <= 3; k++) {
    const w = 2 * Math.PI * f * (1 + k * 0.002) / RATE; let c = 0, s = 0;
    for (let i = 0; i < x.length; i++) { const h = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / x.length); c += x[i] * h * Math.cos(w * i); s += x[i] * h * Math.sin(w * i); }
    best = Math.max(best, Math.hypot(c, s) * 4 / x.length);
  }
  return best;
}
function centroid(x) {                       // rough brightness: rms of the slope over rms
  let d = 0, e = 0; for (let i = 1; i < x.length; i++) { d += (x[i] - x[i - 1]) ** 2; e += x[i] ** 2; }
  return Math.sqrt(d / e) * RATE / (2 * Math.PI);
}

const all = [];
const keep = (p) => { all.push(p); return p; };
const POINTS = [['idle', 780, 0, 0.32, 0.5], ['cruise', 2200, 0.15, 0.55, 0.35], ['full 3000', 3000, 1, 0.98, 0.35], ['full 4500', 4500, 1, 0.97, 0.35], ['full 6000', 6000, 1, 0.97, 0.35]];
for (const [name, rpm, throttle, map] of POINTS) {
  keep(render(0.8, { rpm, throttle, map, fuel: 1 }));
  const [L, R] = keep(render(1.0, { rpm, throttle, map, fuel: 1 }));
  const mono = L.map((v, i) => 0.5 * (v + R[i])), f1 = rpm / 60, base = tone(L, 2.5 * f1), five = tone(mono, 5 * f1), offBeat = tone(L, 2.8 * f1);
  if (name === 'idle') {
    // Compare quiet and loud 20 ms windows to catch detached, percussive beats.
    const levels = Array.from({ length: 50 }, (_, i) => rms(mono.subarray(i * RATE / 50, (i + 1) * RATE / 50))).sort((a, b) => a - b);
    check('idle rumble carries between beats', levels[5] > 0.45 * levels[44], (levels[5] / levels[44]).toFixed(2));
    const third = tone(mono, 7.5 * f1), fourth = tone(mono, 10 * f1);
    check('idle keeps a 65 Hz burble under the bank harmonics', Math.max(third, fourth) > 1.3 * five && five > 0.35 * Math.max(third, fourth),
      [five, third, fourth].map(x => x.toFixed(3)).join(' / '));
  }
  check(`${name}: clean output`, !bad(L) && !bad(R) && rms(L) > 0.03, `rms ${rms(L).toFixed(3)}, brightness ${centroid(L).toFixed(0)} Hz, plenum ${(studio.e.pPlenum / 101325).toFixed(2)} (asked ${map})`);
  check(`${name}: bank firing tone (2.5 per rev)`, base > 3 * offBeat, `${(2.5 * f1).toFixed(0)} Hz ${base.toFixed(3)}, 5th order ${five.toFixed(3)}, off-beat ${offBeat.toFixed(4)}`);
}
{
  const [L] = keep(render(1.6, (t) => ({ rpm: 5500 - 1500 * t, throttle: 0, map: 0.2, fuel: 0 })));
  check('overrun with no fuel is clean and audible', !bad(L) && rms(L) > 0.005, `rms ${rms(L).toFixed(3)}`);
  const [S] = keep(render(1.0, { rpm: 250, throttle: 0, map: 0.9, fuel: 0, cranking: true }));
  check('cranking is audible', !bad(S) && rms(S) > 0.005, `rms ${rms(S).toFixed(3)}`);
  const [Q] = render(1.0, { rpm: 0, throttle: 0, map: 1, fuel: 0 });
  check('a stopped engine goes quiet', rms(Q.subarray(RATE / 2)) < 0.02, rms(Q.subarray(RATE / 2)).toFixed(4));
}
{
  const t0 = performance.now(); render(2, { rpm: 5000, throttle: 1, map: 0.97, fuel: 1 });
  const load = (performance.now() - t0) / 2000;
  check('runs well inside real time', load < 0.6, `${(load * 100).toFixed(0)}% of one core here`);
}

// Keep the listening WAV above unchanged. Compare load at the same speed,
// then exercise both sides of the limiter and a hot lift in stereo.
{
  const full = { rpm: 4500, throttle: 1, map: 0.97, fuel: 1 };
  const steady = (state) => render(1, state)[0].subarray(RATE / 2);
  const light = steady({ ...full, throttle: 0.12, map: 0.45 });
  const outside = steady(full);
  check('full load is louder than part throttle at 4500', rms(outside) > 1.3 * rms(light), [light, outside].map(x => rms(x).toFixed(3)).join(' -> '));
  studio.mic = 'cabin';
  const cabin = steady(full);
  check('cabin softens the rasp', !bad(cabin) && centroid(cabin) < 0.8 * centroid(outside));
  studio.mic = 'outside';
  const [L, R] = render(1.2, t => {
    const phase = (t % 0.3) / 0.3;
    return { ...full, rpm: 5800 + 800 * Math.abs(phase - 0.5), fuel: phase < 0.5 ? 0 : 1 };
  });
  // Compare the settled portion of each half-cycle across both banks.
  function levelAt(start) {
    let sum = 0;
    for (const channel of [L, R]) for (let i = 0; i < 4; i++) {
      const a = Math.round((start + 0.3 * i) * RATE);
      sum += rms(channel.subarray(a, a + 0.08 * RATE));
    }
    return sum / 8;
  }
  const cut = levelAt(0.06), firing = levelAt(0.21);
  check('limiter cuts and recovers cleanly', !bad(L) && !bad(R) && cut < firing, cut.toFixed(3) + ' -> ' + firing.toFixed(3));
  let pops = 0;
  const amps = studio.e.banks.map(b => b.popAmp);
  const coast = render(2, t => {
    studio.e.banks.forEach((b, i) => {
      if (amps[i] !== b.popAmp) { amps[i] = b.popAmp; pops++; }
    });
    return { rpm: 5800 - 1400 * t, throttle: 0, map: 0.16, fuel: 0 };
  });
  check('hot overrun pops and settles below cruise level', pops > 0 && coast.every(x => !bad(x) && rms(x.subarray(RATE)) < rms(light)), `${pops} pops, ${coast.map((x) => rms(x.subarray(RATE)).toFixed(3)).join('/')} against ${rms(light).toFixed(3)}`);
}

// full-throttle howl: lifts 400-800 Hz under load and leaves everything else alone
{
  const take = (howl, state) => {
    const st = new Studio(new EngineSound({ ...VIPER, howl }, { seed: 99 })), n = RATE * 1.2 / block | 0, L = new Float32Array(n * block), R = new Float32Array(n * block);
    for (let i = 0; i < n; i++) { st.e.set(state); st.render(L.subarray(i * block, (i + 1) * block), R.subarray(i * block, (i + 1) * block)); }
    return L.subarray(RATE / 2 | 0);
  };
  const share = (x, rpm) => { let mid = 0; const f = rpm / 24; for (let k = 1; k * f < 800; k++) if (k * f >= 400) mid += tone(x, k * f) ** 2; return 10 * Math.log10(mid / rms(x) ** 2); };
  for (const rpm of [2500, 5000]) {
    const s = { rpm, throttle: 1, map: 0.97, fuel: 1 }, on = take(1, s), off = take(0, s), gain = share(on, rpm) - share(off, rpm);
    check(`full throttle ${rpm}: howl lifts the 400-800 Hz firing notes`, gain > 4 && !bad(on), `+${gain.toFixed(1)} dB`);
  }
  for (const [name, s] of [['idle', { rpm: 785, throttle: 0, map: 0.3, fuel: 1 }], ['cruise', { rpm: 2200, throttle: 0.15, map: 0.55, fuel: 1 }], ['overrun', { rpm: 4500, throttle: 0, map: 0.2, fuel: 0 }]]) {
    const a = take(1, s), b = take(0, s); check(`${name}: no howl`, a.every((v, i) => v === b[i]));
  }
}

// idle purr: the firing notes stand further above the roughness between them
{
  const clear = (idlePurr) => {
    const st = new Studio(new EngineSound({ ...VIPER, idlePurr }, { seed: 21 })), n = RATE * 3 / block | 0, L = new Float32Array(n * block), R = new Float32Array(n * block);
    for (let i = 0; i < n; i++) { st.e.set({ rpm: 785, throttle: 0, map: 0.3, fuel: 1 }); st.render(L.subarray(i * block, (i + 1) * block), R.subarray(i * block, (i + 1) * block)); }
    const x = L.subarray(RATE), f1 = 785 / 60, sum = (o) => Math.hypot(...o.map((k) => tone(x, k * f1)));
    return sum([5, 7.5, 10, 12.5]) / sum([5.5, 6, 6.5, 8, 8.5, 9, 9.5, 11, 11.5]);
  };
  const on = clear(1), off = clear(0);
  check('idle purr: clearer notes, less roughness', on > 1.3 * off, `${off.toFixed(1)} -> ${on.toFixed(1)}`);
}

// lifting off: quieter than full throttle but not silent, and only with the throttle shut
{
  const take = (coast, before, after) => {
    const st = new Studio(new EngineSound({ ...VIPER, coast }, { seed: 21 })), n = RATE * 1.4 / block | 0, L = new Float32Array(n * block), R = new Float32Array(n * block);
    for (let i = 0; i < n; i++) { st.e.set(i * block < RATE * 0.8 ? before : after); st.render(L.subarray(i * block, (i + 1) * block), R.subarray(i * block, (i + 1) * block)); }
    return L;
  };
  const wot = { rpm: 5500, throttle: 1, map: 0.95, fuel: 1 }, lift = { rpm: 5000, throttle: 0, map: 0.22, fuel: 0 };
  const L = take(1, wot, lift), drop = 20 * Math.log10(rms(L.subarray(RATE * 0.4, RATE * 0.8)) / rms(L.subarray(RATE * 0.95 | 0, RATE * 1.3 | 0)));
  check('lifting off drops 8-16 dB', drop > 8 && drop < 16 && !bad(L), `${drop.toFixed(1)} dB`);
  const cut = { ...wot, fuel: 0 }, a = take(1, wot, cut), b = take(0, wot, cut);
  check('the rev limiter cut is not a lift', a.every((v, i) => v === b[i]));
}

// an exhaust pop on its own (engine stopped): a crack, not a bass thump
{
  const run = (pop) => {
    const e = new EngineSound(undefined, { seed: 3 }), b = e.banks[0], y = new Float32Array(RATE / 5);
    for (let i = 0; i < y.length; i++) {
      if (pop && i === y.length / 2) { b.popAmp = 0.3; b.popEnv = b.popTail = 1; b.popRise = 0; b.popTau = 0.002; }
      e.step(); y[i] = e.exL; e.step();
    }
    return y;
  };
  const quiet = run(false), x = run(true).map((v, i) => v - quiet[i]);
  const at = (f) => tone(x, f), low = Math.max(at(60), at(100), at(140)), mid = Math.max(at(450), at(600), at(750));
  check('a pop cracks instead of thumping', mid > low, `mid/low ${(mid / low).toFixed(1)}`);
}

const w = process.argv.indexOf('--wav');
if (w > 0) {
  const n = all.reduce((s, [L]) => s + L.length, 0), b = Buffer.alloc(44 + n * 4);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 4, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(2, 22);
  b.writeUInt32LE(RATE, 24); b.writeUInt32LE(RATE * 4, 28); b.writeUInt16LE(4, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 4, 40);
  let o = 44; for (const [L, R] of all) for (let i = 0; i < L.length; i++) { b.writeInt16LE(L[i] * 32767 | 0, o); b.writeInt16LE(R[i] * 32767 | 0, o + 2); o += 4; }
  fs.writeFileSync(process.argv[w + 1], b); console.log('wrote', process.argv[w + 1]);
}
console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
