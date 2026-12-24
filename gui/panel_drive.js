// Drive page: gas, brake and gear lever, an animated V10 and its sound. The vehicle model (machine/vehicle.js) runs in
// step with the PCM; this file only draws and takes the driver's input.
import { h, setText, setClass, store } from './dom.js';
import { Engine3D, CYL } from './engine3d.js';
import { Sound } from './sound/sound.js';
import { CAR } from '../machine/vehicle.js';

const TACH_MAX = 7000, CUT_RPM = 6200;             // 6200 = firmware fuel cut, word at $8C0C
const LS = 'viper04763555.drive';
const KEYS = { w: 'gas', arrowup: 'gas', s: 'brake', arrowdown: 'brake', e: 'up', arrowright: 'up', q: 'down', arrowleft: 'down' };

export function createDrivePanel(app) {
  const car = app.vehicle, sound = new Sound();
  let prefs = {}; try { prefs = JSON.parse(store.get(LS) || '{}'); } catch { /* defaults */ }
  const save = () => store.set(LS, JSON.stringify({ sound: soundOn, volume: sound.volume, mic: sound.mic, solid: engine ? !engine.seeThrough : undefined, final: car.final }));
  let soundOn = prefs.sound !== false;
  if (prefs.volume >= 0 && prefs.volume <= 1) sound.volume = prefs.volume;
  if (prefs.mic === 'cabin') sound.mic = 'cabin';

  // ---- stage ----------------------------------------------------------------------------------------------
  const canvas = h('canvas.drive-engine', { role: 'img', 'aria-label': 'Animated V10 engine. Drag to turn it.' });
  const labels = CYL.map((c) => h('span.drive-cyl', String(c.no)));
  const slow = h('span.drive-slow');
  const stage = h('div.drive-stage', canvas, labels, slow);
  let engine = null;
  try { engine = new Engine3D(canvas); } catch (e) { stage.append(h('p.drive-nogl', `The engine cannot be drawn in this browser (${e.message}). Sound and controls still work.`)); }

  const viewBtn = h('button.sm.drive-view', { type: 'button', 'aria-pressed': 'true', on: { click: () => { engine.seeThrough = !engine.seeThrough; save(); syncView(); } } }, 'See-through');
  const syncView = () => { viewBtn.setAttribute('aria-pressed', String(engine.seeThrough)); setClass(viewBtn, 'on', engine.seeThrough); };
  if (engine) { if (prefs.solid) engine.seeThrough = false; stage.append(viewBtn); syncView(); }

  const axle = h('select', { on: { change: () => {
    if (car.setFinal(Number(axle.value)) === 'overrev') app.flash(`too fast for ${axle.value} gears here (over ${CAR.redline} rpm)`);
    axle.value = String(car.final); save(); axle.blur();                     // give the driving keys back
  } } }, CAR.finals.map((r) => h('option', { value: String(r) }, r === CAR.final ? `${r} stock` : String(r))));
  car.setFinal(prefs.final); axle.value = String(car.final);
  stage.append(h('label.drive-axle', { title: 'Final drive ratio. A higher number pulls harder and revs higher at the same speed.' }, 'Rear axle', axle));

  let drag = null;
  canvas.addEventListener('pointerdown', (e) => { drag = { x: e.clientX, y: e.clientY }; canvas.setPointerCapture(e.pointerId); });
  canvas.addEventListener('pointermove', (e) => {
    if (!drag || !engine) return;
    engine.azimuth -= (e.clientX - drag.x) * 0.4;
    engine.elevation = Math.max(-15, Math.min(80, engine.elevation + (e.clientY - drag.y) * 0.3));
    drag = { x: e.clientX, y: e.clientY };
  });
  for (const ev of ['pointerup', 'pointercancel']) canvas.addEventListener(ev, () => { drag = null; });

  // ---- instruments ------------------------------------------------------------------------------------------
  const gearEl = h('strong.drive-gear', 'N'), rpmEl = h('strong', '0'), mphEl = h('strong', '0');
  const fill = h('div.tach-fill'), pct = (r) => `${r / TACH_MAX * 100}%`;
  const tach = h('div.tach', { 'aria-hidden': 'true' },
    h('div.tach-bar', h('div.tach-red', { style: { left: pct(CUT_RPM) } }), fill),
    h('div.tach-scale', Array.from({ length: 8 }, (_, i) => h('span', { style: { left: pct(i * 1000) } }, String(i)))));
  const lamps = {};
  const lamp = (id, label, title) => (lamps[id] = h('span.drive-lamp', { title }, label));
  const dash = h('div.drive-dash',
    h('div.drive-read', h('span.hint', 'Gear'), gearEl),
    h('div.drive-tach', h('div.drive-tachhead', h('span.hint', 'Engine speed × 1000'), h('span.drive-lamps',
      lamp('mil', 'Check engine', 'MIL output, $FC bit 6'),
      lamp('skip', 'Skip shift', 'The firmware is commanding the 1-to-4 skip-shift solenoid ($FC bit 4). The lever here ignores it.'),
      lamp('cut', 'Fuel cut', 'The firmware is cutting fuel: rev limiter above 6200 rpm, or closed throttle on the overrun'))), tach),
    h('div.drive-read.num', h('span.hint', 'rpm'), rpmEl),
    h('div.drive-read.num', h('span.hint', 'mph'), mphEl));

  // ---- controls ----------------------------------------------------------------------------------------------
  const startBtn = h('button.drive-start', { type: 'button', on: { click: () => toggleEngine() } }, 'Start engine');
  const up = h('button.drive-shift', { type: 'button', on: { click: () => shift(1) } }, h('span', 'Gear up'), h('kbd', 'E'));
  const down = h('button.drive-shift', { type: 'button', on: { click: () => shift(-1) } }, h('span', 'Gear down'), h('kbd', 'Q'));
  const held = { gas: new Map(), brake: new Map() };            // source -> depth, so a key and a finger can overlap
  const press = (which, source, depth) => {
    if (depth === null) held[which].delete(source); else { held[which].set(source, depth); if (which === 'gas') wake(); }
    car[which === 'gas' ? 'gasPedal' : 'brakePedal'] = Math.max(0, ...held[which].values());
  };
  const releaseAll = () => { for (const w of ['gas', 'brake']) { held[w].clear(); press(w, 'none', null); } };
  const pedal = (which, label, key) => {
    const level = h('span.pedal-level');
    const el = h(`button.pedal.${which}`, { type: 'button', title: 'Hold. Slide down for less.' }, level, h('span.pedal-name', label), h('kbd', key));
    let y0 = 0;
    el.addEventListener('pointerdown', (e) => { if (e.button) return; el.setPointerCapture(e.pointerId); y0 = e.clientY; press(which, 'pointer', 1); });
    el.addEventListener('pointermove', (e) => { if (held[which].has('pointer')) press(which, 'pointer', Math.max(0.05, Math.min(1, 1 - (e.clientY - y0) / 90))); });
    for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) el.addEventListener(ev, () => press(which, 'pointer', null));
    el.addEventListener('contextmenu', (e) => e.preventDefault());
    el.addEventListener('keydown', (e) => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); press(which, 'focus', 1); } });
    el.addEventListener('keyup', (e) => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); press(which, 'focus', null); } });
    el.addEventListener('blur', () => press(which, 'focus', null));
    return { el, level };
  };
  const gas = pedal('gas', 'Gas', 'W'), brake = pedal('brake', 'Brake', 'S');
  const soundBtn = h('button', { type: 'button', on: { click: () => { soundOn = !soundOn; if (soundOn) wake(); save(); syncSound(); } } });
  const vol = h('input', { type: 'range', min: '0', max: '1', step: '0.01', value: String(sound.volume), 'aria-label': 'Volume', on: { input: () => { sound.setVolume(Number(vol.value)); save(); } } });
  const mic = h('select', { 'aria-label': 'Listening position', on: { change: () => { sound.setMic(mic.value); save(); } } }, h('option', { value: 'outside' }, 'Outside'), h('option', { value: 'cabin' }, 'In the car'));
  mic.value = sound.mic;
  const controls = h('div.drive-controls',
    h('div.drive-key', startBtn, h('div.drive-sound', soundBtn, vol, mic)),
    h('div.drive-gears', down, up), h('div.drive-pedals', brake.el, gas.el));

  const el = h('section.panel.p-drive', h('h2', 'Drive'), stage, dash, controls,
    h('p.hint.drive-note', 'The engine only pulls when the firmware fires its injectors, so starting, idle speed, the 6200 rpm limiter and the overrun fuel cut all come from the PCM code. ',
      'Engine, gearbox and car are a model with automatic clutch; the sound is simulated, not recorded. ',
      'Keys: W or ↑ gas, S or ↓ brake, E or → gear up, Q or ← gear down.'));

  // ---- behaviour ----------------------------------------------------------------------------------------------
  const wake = () => { if (soundOn) sound.start().then(syncSound); };
  function syncSound() {
    setText(soundBtn, sound.state === 'failed' ? 'Sound unavailable' : soundOn ? 'Sound on' : 'Sound off');
    soundBtn.setAttribute('aria-pressed', String(soundOn)); soundBtn.disabled = sound.state === 'failed'; setClass(soundBtn, 'on', soundOn);
    if (sound.error) soundBtn.title = sound.error;
  }
  const engineOn = () => app.m.inputs.key && app.m.stimulus.rpm > 100;
  function toggleEngine() {
    wake();
    if (car.active && engineOn()) return car.stop(app.m);
    app.seq.cancel(); app.keyCycle = null;
    app.togglePause(false); if (app.speed !== 1) app.setSpeed(1);
    car.start(app.m);
    startBtn.blur();
  }
  function shift(dir) {
    if (!car.active) return app.flash('start the engine first');
    if (car.shiftBy(dir) === 'overrev') app.flash(`too fast for a lower gear (over ${CAR.redline} rpm)`);
  }
  const visible = () => !el.hidden && el.isConnected;
  window.addEventListener('keydown', (e) => {
    if (!visible() || e.ctrlKey || e.metaKey || e.altKey || /^(input|select|textarea)$/i.test(e.target?.tagName || '')) return;
    const act = KEYS[e.key.toLowerCase()];
    if (!act) return;
    e.preventDefault();
    if (e.repeat) return;
    if (act === 'gas' || act === 'brake') press(act, e.code, 1); else shift(act === 'up' ? 1 : -1);
  });
  window.addEventListener('keyup', (e) => { const act = KEYS[e.key.toLowerCase()]; if (act === 'gas' || act === 'brake') press(act, e.code, null); });
  window.addEventListener('blur', releaseAll);
  document.addEventListener('visibilitychange', () => { if (document.hidden) releaseAll(); });

  /** What the engine is doing, from the emulator's own inputs: works for the scenarios too, not only when driving. */
  function state() {
    const m = app.m, rpm = m.stimulus.rpm, cut = m.engine().fuelCut;
    return {
      rpm, throttle: Math.max(0, Math.min(1, (m.inputs.tpsCounts - 0x30) / 0xB0)), map: (8 + 0.38 * m.inputs.mapCounts) / CAR.baroKpa,
      fuel: car.active ? car.fuel : rpm > 400 && m.inputs.key && !(cut.revLimit || cut.speedLimit || cut.decel) ? 1 : 0,
      gear: car.active ? car.gear : 0, shifting: !!(car.active && car.shift?.from && car.shift.to),
      cranking: car.active && car.starter > 0 && rpm > 5,
    };
  }

  let last = 0, wasVisible = false;
  syncSound();
  return {
    el, sound,
    /** After every emulation slice (about every 10 ms). */
    tick() {
      const v = visible();
      if (wasVisible && !v) releaseAll();
      wasVisible = v;
      if (sound.state === 'on') sound.update(state(), v && soundOn && !app.paused && !document.hidden);
    },
    frame(t) {
      const dt = Math.min(0.1, (t - last) / 1000); last = t;
      if (!visible() || !(dt >= 0)) return;
      const m = app.m, s = state(), e = m.engine();
      if (engine) {
        const real = app.paused ? 0 : s.rpm / 60 * Math.min(1, app.speed);          // turns per second
        const shown = real <= 0.4 ? real : 0.4 * Math.pow(real / 0.4, 0.3);          // slowed down so the eye can follow
        engine.theta = (engine.theta + shown * 360 * dt) % 720;
        engine.throttle = s.throttle;
        for (const i of m.outputs.inj) engine.fired[i.cyl - 1] = s.fuel > 0.05 && i.lastPwTicks > 0 ? 0.55 + 0.45 * s.map : 0;
        engine.heat += ((s.fuel * s.map * Math.min(1, s.rpm / 5000)) - engine.heat) * Math.min(1, dt / 2.5);
        engine.render();
        CYL.forEach((c, k) => { const q = engine.label(c); labels[k].style.transform = `translate(${q.x.toFixed(1)}px, ${q.y.toFixed(1)}px) translate(-50%, -50%)`; setClass(labels[k], 'lit', q.lit > 0.25); setClass(labels[k], 'away', !q.shown); });
        const ratio = shown > 0 ? real / shown : 1;
        setText(slow, ratio > 1.5 ? `Drawn ${Math.round(ratio)}× slower than it turns` : '');
      }
      fill.style.transform = `scaleX(${Math.min(1, s.rpm / TACH_MAX)})`; setClass(fill, 'red', s.rpm > CUT_RPM - 200);
      setText(rpmEl, Math.round(s.rpm / 10) * 10); setText(mphEl, Math.round(m.stimulus.mph));
      const gear = car.active ? (car.shift ? car.shift.to : car.gear) : 0;
      setText(gearEl, gear || 'N'); setClass(gearEl, 'busy', !!(car.active && car.shift));
      gas.level.style.transform = `scaleY(${car.active ? car.gas : s.throttle})`; brake.level.style.transform = `scaleY(${car.brake})`;
      setClass(lamps.mil, 'on', e.milOn && m.inputs.key && m.outputs.fc !== null); setClass(lamps.skip, 'on', m.inputs.key && m.outputs.fc !== null && !(e.fc & 0x10));
      setClass(lamps.cut, 'on', s.rpm > 400 && (e.fuelCut.revLimit || e.fuelCut.decel || e.fuelCut.speedLimit));
      const on = car.active && engineOn();
      setText(startBtn, !on ? 'Start engine' : car.starter > 0 ? 'Cranking…' : 'Stop engine'); setClass(startBtn, 'running', on);
    },
  };
}
