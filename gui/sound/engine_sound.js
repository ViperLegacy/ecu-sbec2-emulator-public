// V10 exhaust, intake and mechanical sound from a small gas-dynamics simulation. No samples, DOM-free.
//
// The method and most of the equations are ported from "Firing Order" by Meenic
// (https://github.com/Meenic/firing-order, firing-order.cpp), which is:
//
//   MIT License
//   Copyright (c) 2026 Meenic
//   Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
//   documentation files (the "Software"), to deal in the Software without restriction, including without limitation
//   the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and
//   to permit persons to whom the Software is furnished to do so, subject to the following conditions:
//   The above copyright notice and this permission notice shall be included in all copies or substantial portions of
//   the Software.
//   THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO
//   THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
//   AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF
//   CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS
//   IN THE SOFTWARE.
//
// What it does, 96,000 times a second: every cylinder has a volume, pressure, temperature and gas mass; valves open by
// crank angle; fuel burns over a range of crank angle; pressure waves run both ways through runners, headers, side
// pipes and mufflers and reflect at every joint.
//
// What differs from the original: only the four-stroke path is here, the crank does not turn itself (speed, throttle,
// manifold pressure and the share of fuelled cylinders come from the emulator), volume and valve-lift curves are
// tables, and the engine description is an 8.0 L Viper V10 with the odd 54/90 degree firing gaps of a 90 degree block
// on shared crankpins and separate side pipes. Pipe sizes and valve timing are estimates tuned by ear and by spectrum.

const PI = Math.PI;
export const RATE = 48000;
const PATM = 101325, RGAS = 287, GAM = 1.33;
const clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);

/** Firing order and crank angle of each firing (degrees after cylinder 1). Odd cylinders are the left bank. */
export const FIRING = [[1, 0], [10, 54], [9, 144], [4, 198], [3, 288], [6, 342], [5, 432], [8, 486], [7, 576], [2, 630]]
  .map(([cyl, deg]) => ({ cyl, deg, bank: cyl & 1 ? 0 : 1 }));

export const VIPER = {
  litres: 8.0, boreStroke: 1.031, compression: 9.1, rodRatio: 1.60, redline: 6000,
  breath: 1.0, evo: 116, evc: 384, ivo: 340, ivc: 600, burnVar: 0.11, burnDur: 54,
  headerDia: 0.045, headerLen: [0.62, 0.71, 0.58, 0.66, 0.60, 0.63, 0.68, 0.59, 0.73, 0.70],
  // collector, catalyst, sill muffler, side outlet: one line per bank, nothing joins them
  exhaust: [[0.34, 0.070, 8000, 0.95], [0.23, 0.096, 3400, 0.86], [0.28, 0.066, 8000, 0.97], [0.46, 0.115, 2800, 0.87], [0.24, 0.064, 8000, 0.98]],
  steep: 0.52, exNoise: 0.48, airHz: 3900,
  idleAir: 0.8,                          // rush of air at idle; 1 = level measured in a recording
  idleBurble: 0.8,                       // how much of the deep 65 Hz firing note stays at idle, 0..1
  idlePurr: 1,                           // evens out the idle into clear low notes, 0..1; 1 = matched to a recorded SRT idle
  runnerLen: 0.36, plenum: 9, ductLen: 0.40, crackle: 0.35,
  coast: 1,                              // rumble as the revs fall with the throttle shut and the fuel cut
  fall: 1,                               // note of the falling revs with the throttle shut and fuel still on, matched to a recorded SRT
  howl: 1,                               // mid-range howl under throttle, matched to a recorded full-throttle pull
  exLevel: 1, inLevel: 0.22, mechLevel: 0.075, block: [780, 1750, 3300],
};

class Rng {
  constructor(seed = 0x9E3779B9) { this.s = seed | 0; }
  uni() { let s = this.s; s ^= s << 13; s ^= s >>> 17; s ^= s << 5; this.s = s; return (s >>> 0) * (1 / 4294967296); }
  bi() { return this.uni() * 2 - 1; }
  gauss() { return (this.uni() + this.uni() + this.uni() + this.uni() - 2) * 1.732; }
}
class OnePole {
  constructor(fc, sr) { this.a = 1 - Math.exp(-2 * PI * fc / sr); this.z = 0; }
  lp(x) { return (this.z += this.a * (x - this.z)); }
  hp(x) { this.z += this.a * (x - this.z); return x - this.z; }
}
class Biquad {
  constructor(type, f, q, sr) {
    const w = 2 * PI * f / sr, al = Math.sin(w) / (2 * q), a0 = 1 + al, c = Math.cos(w);
    this.a1 = -2 * c / a0; this.a2 = (1 - al) / a0; this.z1 = 0; this.z2 = 0;
    if (type === 'bandpass') { this.b0 = al / a0; this.b1 = 0; this.b2 = -this.b0; }
    else { this.b1 = (1 - c) / a0; this.b0 = this.b2 = this.b1 / 2; }
  }
  run(x) {
    const y = this.b0 * x + this.z1;
    this.z1 = this.b1 * x - this.a1 * y + this.z2;
    this.z2 = this.b2 * x - this.a2 * y;
    return y;
  }
}
class Delay {
  constructor(maxSamples) {
    let n = 16; while (n < maxSamples + 8) n <<= 1;
    this.buf = new Float32Array(n); this.mask = n - 1; this.w = 0;
  }
  write(x) { this.buf[this.w] = x; this.w = (this.w + 1) & this.mask; }
  read(d) {
    const i = d | 0, f = d - i, b = this.buf, m = this.mask, k = this.w - i;
    return b[k & m] * (1 - f) + b[(k - 1) & m] * f;
  }
}

class Pipe {
  constructor(len, area, c, rho, lossHz, gain, steep, sr) {
    this.Z = rho * c / area; this.Y = 1 / this.Z;
    this.D = Math.max(3, len / c * sr);
    this.fwd = new Delay(this.D * 1.5 + 8); this.bwd = new Delay(this.D * 1.5 + 8);
    this.a = 1 - Math.exp(-2 * PI * lossHz / sr); this.zF = 0; this.zB = 0;
    this.g = gain; this.steep = steep * 8.9e-6; this.shF = 0;
    this.outF = 0; this.outB = 0;
  }
  arrive(speed) {
    const d = this.D / speed;
    // finite-amplitude waves: crests catch up with troughs and form shock fronts
    if (this.steep > 0) this.shF += 0.25 * (clamp(this.outF * this.steep, -0.14, 0.14) - this.shF);
    const df = d * (1 - this.shF);
    this.zF += this.a * (this.fwd.read(df < 1 ? 1 : df) - this.zF); this.outF = this.zF * this.g;
    this.zB += this.a * (this.bwd.read(d < 1 ? 1 : d) - this.zB); this.outB = this.zB * this.g;
  }
  send(inF, inB) { this.fwd.write(inF); this.bwd.write(inB); }
}

const N_TAB = 2880;                      // 0.25 degree steps over 720
export class EngineSound {
  constructor(spec = VIPER, { oversample = 2, calibrate = true, seed } = {}) {
    this.spec = spec; this.over = oversample;
    this.sr = RATE * oversample; this.dt = 1 / this.sr;
    this.rng = new Rng(seed);
    const sr = this.sr, s = spec, rng = this.rng, n = FIRING.length;
    const Vd = this.Vd = s.litres * 1e-3 / n, Vc = Vd / (s.compression - 1);
    const bore = Math.cbrt(4 * Vd * s.boreStroke / PI), area = this.pistonA = PI * bore * bore / 4;
    const R = Vd / area / 2, L = 2 * R * s.rodRatio;
    this.Aex = 0.120 * area * s.breath; this.Ain = 0.155 * area * s.breath;
    this.Athr = 0.085 * area * n * s.breath; this.Vpl = s.plenum * 1e-3;

    // Tables by degrees after firing TDC: cylinder volume, exhaust and intake valve area
    this.tV = new Float64Array(N_TAB + 2); this.tE = new Float64Array(N_TAB + 2); this.tI = new Float64Array(N_TAB + 2);
    const lift = (ph, open, close) => { const u = (ph - open) / (close - open); if (u <= 0 || u >= 1) return 0; const k = Math.sin(PI * u); return k * k * (1.35 - 0.35 * k * k); };
    for (let i = 0; i < N_TAB + 2; i++) {
      const deg = i * 720 / N_TAB, a = deg * PI / 180, q = R * Math.sin(a);
      this.tV[i] = Vc + area * (R + L - R * Math.cos(a) - Math.sqrt(L * L - q * q));
      this.tE[i] = this.Aex * lift(deg, s.evo, s.evc);
      this.tI[i] = this.Ain * lift(deg, s.ivo, s.ivc);
    }

    const cEx = 575, rhoEx = 0.40, cIn = 345, rhoIn = 1.19, Sh = PI * s.headerDia ** 2 / 4;
    this.cyls = FIRING.map((f, i) => ({
      fire: f.deg, bank: f.bank, arm: (f.cyl - 5) / 4,
      V: this.tV[0], P: PATM, T: 400, m: PATM * this.tV[0] / (RGAS * 400), mf: 0, back: 0,
      Q: 0, xb: 0, burnStart: 0, burnDur: 50, burning: false, Ux: 0, lastPh: 0, trim: 1 + 0.012 * rng.bi(),
      runner: new Pipe(s.runnerLen * (1 + 0.008 * rng.bi()), 0.28 * area * s.breath, cIn, rhoIn, 6500, 1, 0, sr),
      header: new Pipe(s.headerLen[i % s.headerLen.length], Sh, cEx * 1.06, rhoEx, 14000, 0.985, s.steep, sr),
      U: 0, Ulast: 0,
    }));
    this.banks = [0, 1].map((b) => {
      const rTip = s.exhaust[s.exhaust.length - 1][1] / 2, pan = (b ? 1 : -1) * 0.55;
      return {
        cyls: this.cyls.filter((c) => c.bank === b),
        // small left/right length differences keep the two sides from sounding cloned
        pipes: s.exhaust.map(([len, dia, hz, g]) => new Pipe(len * (1 + 0.018 * b), PI * dia * dia / 4, cEx * 0.95, rhoEx, hz, g, s.steep, sr)),
        tip: new OnePole(clamp(0.18 * cEx / rTip, 800, 9000), sr), n1: new OnePole(3200, sr), n2: new OnePole(260, sr), air: new OnePole(s.airHz, sr),
        drone: new Biquad('bandpass', 65, 1.25, sr), idleAir: new Biquad('lowpass', 600, 0.68, sr), rumble: new Biquad('bandpass', 101, 4.2, sr),
        flow: new OnePole(7, sr), throat: new Biquad('bandpass', 220 + b * 55, 3, sr), boxy: new Biquad('bandpass', 588, 2.26, sr),
        // air rushing through the pipes at idle: [gain, two band-passes in series], on its own random stream
        airRng: new Rng(0x2545F + b * 7919),
        rush: [[58, 201 * (1 + 0.04 * b), 3.87, 3.87], [45, 305 * (1 + 0.04 * b), 6, 6], [6, 880, 1.2, 1.6]]
          .map(([g, f, q1, q2]) => ({ g, a: new Biquad('bandpass', f, q1, sr), b: new Biquad('bandpass', f, q2, sr) })),
        purrComb: new Delay(sr * 0.06), purr: new Biquad('bandpass', 104, 2, sr),
        coastComb: new Delay(sr * 0.03), coastHp: new OnePole(110, sr), coastBp: new Biquad('bandpass', 330, 0.7, sr),
        fallComb: new Delay(sr * 0.03), fallEven: new Delay(sr * 0.03), fallBp: new Biquad('bandpass', 230, 0.7, sr), fallPeak: new OnePole(8, sr),
        octHi: new Biquad('bandpass', 455, 3, sr), octLo: new Biquad('bandpass', 240, 3, sr),
        fallHp: new OnePole(60, sr),
        fallRng: new Rng(0x7A31D + b * 15485), fallLevel: new OnePole(12, sr), fallAir: new Biquad('bandpass', 320, 0.8, sr),
        comb: new Delay(sr * 0.03), roarRng: new Rng(0x3C6EF + b * 104729), roarLevel: new OnePole(12, sr), roar: new Biquad('bandpass', 560, 0.9, sr),
        howlLo: new Biquad('bandpass', 560 * (1 + 0.05 * b), 1.1, sr), howlHi: new Biquad('bandpass', 700 * (1 + 0.05 * b), 1.4, sr),
        bite: new Biquad('bandpass', 2000, 1.2, sr), biteLp: new Biquad('lowpass', 2600, 0.7, sr),
        reflection: new Delay(sr * 0.005), loss: new OnePole(950, sr),
        rasp: new Biquad('bandpass', 790 + b * 70, 5, sr),
        pulse: 0, shell: new Biquad('bandpass', 138, 1.18, sr), edge: new OnePole(1550, sr),
        crackHp: new OnePole(250, sr), crack: new Biquad('bandpass', 500, 0.8, sr), crackLp: new Biquad('lowpass', 1800, 0.7, sr),
        fuel: 0, popEnv: 0, popTail: 0, popAmp: 0, popRise: 0, popTau: 0.002,
        panL: Math.cos((pan + 1) * PI / 4), panR: Math.sin((pan + 1) * PI / 4),
      };
    });
    this.drive = this.driveTarget = this.shiftMix = this.shiftTarget = 0;
    // Loaded side pipe and block. Use a separate noise stream so driving
    // never changes the timing or strength of subsequent idle firings.
    this.driveRng = new Rng(0xCB51F);
    this.rush = new Biquad('bandpass', 118, 0.76, sr);
    this.rushLp = new OnePole(490, sr);
    this.throat = new Biquad('bandpass', 460, 2.2, sr);
    this.shiftBody = new Biquad('lowpass', 230, 0.8, sr);
    this.rockPulse = this.drivePulse = 0;
    this.blockLow = new Biquad('bandpass', 125, 1.35, sr);
    this.sill = new Biquad('bandpass', 174, 1.12, sr);
    this.sillLow = new Biquad('lowpass', 265, 0.85, sr);
    this.side = new Delay(sr * 0.002);
    this.puffSide = 0;
    this.bankBeat = new Delay(sr * 0.03);
    this.bankLow = new Biquad('lowpass', 145, 0.75, sr);
    this.bankPeak = new OnePole(9, sr);
    this.lowNote = 0;
    this.shut = {
      bark: new Biquad('bandpass', 445, 2.3, sr), edge: new Biquad('bandpass', 1450, 1.25, sr),
      revolution: new Delay(sr * 0.045),
      quarter: new Delay(sr * 0.008), amp: new OnePole(24, sr), rng: new Rng(0x19E37),
      grit: new Biquad('bandpass', 560, 0.8, sr), gritLp: new OnePole(650, sr), uneven: UNEVEN,
      body: [new Biquad('bandpass', 185, 2, sr), new Biquad('bandpass', 235, 2, sr)], bodyOct: new Biquad('bandpass', 205, 1.5, sr),
      beat: [new OnePole(30, sr), new OnePole(30, sr)], lp: [new OnePole(900, sr), new OnePole(900, sr)],
      wobble: [new OnePole(25, sr), new OnePole(25, sr)], delay: new Delay(sr * 0.01), pair: new Delay(sr * 0.03),
      level: new OnePole(12, sr), air: new Biquad('bandpass', 300, 0.6, sr), peak: new OnePole(8, sr), puff: [0, 1].map(() => new Biquad('bandpass', 1000, 0.5, sr)), puffLp: [new OnePole(1800, sr), new OnePole(1800, sr)], puffSideLp: new OnePole(1260, sr) };
    this.duct = new Pipe(s.ductLen, this.Athr * 1.7, cIn, rhoIn, 7000, 0.97, 0, sr);
    this.ductTip = new OnePole(clamp(0.18 * cIn / Math.sqrt(this.Athr * 1.7 / PI), 500, 6000), sr);
    this.inNoise = new OnePole(3500, sr);
    this.res = s.block.map((f, i) => new Biquad('bandpass', f, i ? 3 : 2.2, sr));
    this.valveTick = 0;
    this.chatter = new Biquad('bandpass', 840, 6, sr);
    this.clack = new Biquad('bandpass', 1440, 5, sr);
    // steady valve-train hiss under the ticks at idle; its own random stream leaves the other noise sources alone
    this.hissRng = new Rng(0x51F15E); this.valveHiss = new Biquad('bandpass', 1200, 0.7, sr); this.valveSoft = new Biquad('lowpass', 1800, 0.7, sr);
    this.tickLp = new OnePole(5500, sr); this.knockHp = new OnePole(700, sr); this.mechLp = new OnePole(9000, sr);
    this.exFlowRef = s.litres * 1e-3 * 1.1 * s.redline / 120 * 0.42;

    // driven by the emulator, see set()
    this.omega = 0; this.omegaTo = 0; this.thr = 0; this.mapTo = 1; this.fuel = 0; this.cranking = 0;
    this.theta = 0; this.pPlenum = PATM; this.open = 0.01; this.heat = 0.3; this.exFlow = 0; this.film = 0;
    this.tick = 0; this.phStart = 0; this.runnerFlow = 0; this.knock = 0;
    this.idle = 0; this.idleTarget = 0; this.fall = 0; this.fallTarget = 0; this.sinking = 0; this.climb = 0; this.free = 0; this.surge = 0; this.ripple = 0;
    this.pull = this.pullTarget = this.coast = this.coastTarget = 0;
    this.flowGain = 0.12; this.flowTarget = 0.12;
    this.gEx = this.gIn = this.gMech = 1;
    this.exL = this.exR = this.intake = this.mech = 0;
    if (calibrate) this._calibrate();
  }

  /** rpm; throttle 0..1; map = manifold pressure / ambient; fuel = share of cylinders getting fuel; cranking 0/1. Gear defaults to neutral. */
  set({ rpm, throttle, map, fuel, cranking, gear = 0, shifting = false }) {
    // A first report at steady speed is not a throttle blip.
    const target = rpm * 2 * PI / 60;
    this.rising = this.omegaTo > 60 && target > this.omegaTo;
    this.omegaTo = target; this.thr = throttle; this.mapTo = clamp(map, 0.15, 0.99); this.fuel = fuel; this.cranking = cranking ? 1 : 0;
    // Fuel can resume on a closed throttle while the manifold is still under deep vacuum.
    const vacuum = clamp((this.mapTo - 0.15) / 0.15, 0, 1);
    const pumping = 0.12 + 0.11 * this.thr;
    this.idleTarget = this.cranking ? 0 : clamp((rpm - 400) / 250, 0, 1) * clamp((1450 - rpm) / 500, 0, 1)
      * clamp((0.55 - this.mapTo) / 0.18, 0, 1) * fuel;
    // How hard the engine is pulling. Zero below 20 % throttle and on fuel cut, so idle, cruise and overrun have no howl.
    const open = clamp((throttle - 0.2) / 0.5, 0, 1);
    const load = open * open * (3 - 2 * open);
    // The automatic lift closes the throttle for the shift. Remember the
    // preceding load until the clutch takes up and the throttle reopens.
    if (gear && shifting) {
      this.driveTarget = Math.max(this.driveTarget, this.drive);
      this.shiftTarget = this.driveTarget;
    } else {
      this.driveTarget = gear ? Math.max(load, this.shiftMix) * clamp((rpm - 900) / 500, 0, 1) : 0;
      this.shiftTarget = 0;
    }
    this.pullTarget = load * fuel * clamp((rpm - 900) / 700, 0, 1);
    // Closed throttle on fuel cut, above idle speed. The rev limiter cuts fuel with the throttle open, so it is not included.
    this.coastTarget = (1 - fuel) * clamp((0.15 - throttle) / 0.1, 0, 1) * clamp((rpm - 900) / 600, 0, 1);
    // Closed throttle above idle with fuel still on: a neutral rev dropping back.
    // While they are really dropping it carries on almost down to idle.
    this.fallTarget = fuel * clamp((0.12 - throttle) / 0.1, 0, 1) * Math.max(clamp((rpm - 900) / 700, 0, 1), this.sinking * clamp((rpm - 860) / 640, 0, 1));
    this.flowTarget = pumping + (1 - pumping) * this.fuel * (0.3 + 0.7 * vacuum);
  }
  get rpm() { return this.omega * 60 / (2 * PI); }

  // Hold full throttle at 70 % of the redline for a moment and set every source to the same level, so exLevel,
  // inLevel and mechLevel are true proportions.
  _calibrate() {
    const t = new EngineSound({ ...this.spec, exLevel: 1, inLevel: 1, mechLevel: 1, howl: 0, coast: 0 }, { oversample: this.over, calibrate: false });
    t.set({ rpm: this.spec.redline * 0.7, throttle: 1, map: 0.98, fuel: 1 }); t.omega = t.omegaTo; t.heat = 1;
    const hp = [35, 35, 35].map((f) => new OnePole(f, t.sr));
    let e = 0, i = 0, m = 0, k = 0;
    const warm = t.sr * 0.45 | 0, total = t.sr * 0.8 | 0;
    for (let n = 0; n < total; n++) {
      t.step();
      const a = hp[0].hp(t.exL), b = hp[1].hp(t.exR), c = hp[2].hp(t.intake);
      if (n > warm) { e += a * a + b * b; i += c * c; m += t.mech * t.mech; k++; }
    }
    this.gEx = 1 / Math.sqrt(e / k + 1e-12); this.gIn = 1 / Math.sqrt(i / k + 1e-12); this.gMech = 1 / Math.sqrt(m / k + 1e-12);
  }

  /** One simulation step. Leaves the result in exL, exR, intake and mech. */
  step() {
    const dt = this.dt, s = this.spec;
    this.omega += (this.omegaTo - this.omega) * dt * 90;            // the emulator reports every ~10 ms
    // Small flywheel speed fluctuations affect only the sound crank. The firing angles stay fixed.
    this.idle += (this.idleTarget - this.idle) * dt * 20;
    const sink = clamp((this.omega - this.omegaTo) * 1.8, 0, 1);
    this.sinking += (sink - this.sinking) * dt * (sink > this.sinking ? 10 : 4);                 // blends into the idle rather than switching
    // Revs climbing faster than any gear allows (over about 4000 rpm/s): the engine is running free and hardly loaded, so it
    // already has the voice of the falling revs, and the note runs over the top in one piece.
    const rate = this.rising ? (this.omegaTo - this.omega) * 90 : 0; this.climb += ((rate < 2500 ? rate : 0) - this.climb) * dt * 40;
    const loose = !this.cranking && this.thr > 0.05 ? clamp((this.climb - 330) / 170, 0, 1) * clamp((560 - this.omega) / 130, 0, 1) : 0;
    this.free += (loose - this.free) * dt * (loose > this.free ? 65 : 6);
    // At 96 kHz even a full attack starts below 0.001. Snap only the release to zero.
    if (loose === 0 && this.free < 0.001) this.free = 0;
    this.fall += (this.fallTarget - this.fall) * dt * 25;
    this.ripple += (this.surge - this.ripple) * dt * 32;
    const dTheta = this.omega * dt * (1 + this.idle * this.ripple);
    this.theta += dTheta * (180 / PI);
    if (this.theta >= 720) this.theta -= 720;
    this.film += (this.fuel - this.film) * dt * 4;                  // port wetting: a little fuel still arrives after a cut
    this.heat += (clamp(this.exFlow / this.exFlowRef, 0, 1) - this.heat) * dt * 1.2;

    const speed = 0.86 + 0.18 * this.heat, cyls = this.cyls, banks = this.banks;
    for (let i = 0; i < cyls.length; i++) { cyls[i].header.arrive(speed); cyls[i].U = 0; }
    for (let b = 0; b < 2; b++) { const p = banks[b].pipes; for (let i = 0; i < p.length; i++) p[i].arrive(speed); }

    this.runnerFlow = 0; this.knock = 0;
    for (let i = 0; i < cyls.length; i++) this._cylinder(cyls[i], dTheta);
    this._intake(); this._exhaust(); this._mechanical();
    this.intake *= 1 - 0.43 * this.drive; this.mech *= 1 - 0.4 * this.drive;
    this.exL *= this.gEx * s.exLevel; this.exR *= this.gEx * s.exLevel; this.intake *= this.gIn * s.inLevel * this.flowGain;
  }

  // Gas flow through a valve between a volume and the end of a pipe, solved implicitly so it stays stable at any lift.
  // Returns mass flow out of the volume (kg/s); this.Up is the volume flow entering the pipe.
  _valve(Pc, Tc, V, Pp, Tp, Z, A) {
    if (Pp < 0.1 * PATM) Pp = 0.1 * PATM;
    const d = Pc - Pp, out = d >= 0;
    const Pu = out ? Pc : Pp, Tu = out ? Tc : Tp, rho = Pu / (RGAS * Tu);
    const q = Pu / (out ? Pp : Pc), rat = (q < 6 ? q : 6) * (out ? Tp / Tc : 1);
    const comp = GAM * Pc * this.dt / V, Zt = out ? Z * rat + comp : Z + comp * rat;
    const k = 2 * A * A / rho, kz = k * Zt;
    let U = 0.5 * (Math.sqrt(kz * kz + 4 * k * (out ? d : -d)) - kz);
    const sonic = 0.67 * A * Math.sqrt(RGAS * Tu);
    if (U > sonic) U = sonic;
    if (!out) { this.Up = -U; const p = Pp - Z * U; return -U * (p > 0.1 * PATM ? p : 0.1 * PATM) / (RGAS * Tp); }
    this.Up = U * rat;
    return U * rho;
  }

  _move(c, md, Tin, fresh) {
    const dm = md * this.dt;
    if (dm >= 0) {
      const f = dm / c.m < 0.5 ? dm / c.m : 0.5;
      c.P -= GAM * RGAS * c.T * dm / c.V;
      c.m *= 1 - f; c.mf *= 1 - f; if (c.mf > c.m * 0.97) c.mf = c.m * 0.97;
    } else {
      c.P -= GAM * RGAS * Tin * dm / c.V;
      c.m -= dm; c.mf -= dm * fresh;
    }
    if (c.P < 3000) c.P = 3000;
    c.T = c.P * c.V / (c.m * RGAS);
  }

  // Once per cycle: how much heat this charge releases, and when.
  _arm(c) {
    const s = this.spec, rng = this.rng, n = clamp(this.rpm / s.redline, 0, 1), bank = this.banks[c.bank];
    c.burning = false;
    const residual = 1 - clamp(c.mf / c.m, 0, 1), load = clamp(this.pPlenum / PATM, 0, 1);
    const dil = clamp((residual - 0.16) / 0.40, 0, 1);              // leftover exhaust slows and sometimes kills the burn
    const steady = 1 - 0.65 * load;
    if (rng.uni() >= this.fuel) {                                    // no injector pulse for this cylinder
      bank.fuel += c.mf * this.film * (0.3 + s.crackle);
      return;
    }
    if (rng.uni() < (dil - 0.62) * 0.9) { bank.fuel += c.mf * (0.25 + s.crackle); return; }
    const variation = (s.burnVar * steady * 1.4 + 0.16 * dil) * rng.gauss();
    const eff = 1 - 0.45 * dil + variation;
    // Let stronger and weaker burns carry over for several beats at idle.
    this.surge = 0.86 * this.surge + 0.018 * variation;
    c.Q = c.mf * 2.55e6 * clamp(eff, 0.1, 1.25) * c.trim;
    c.burnStart = -(9 + 17 * n + 6 * (1 - load) - 6 * dil);
    const scatter = clamp(0.08 + 0.24 * (1 - load) - 0.4 * n, 0.08, 0.23);
    c.burnDur = s.burnDur * (1 + 0.55 * dil) * (1 + scatter * (1 - 0.42 * this.idle) * steady * rng.gauss());
    c.burning = true; c.xb = 0; c.mf *= 0.02;
  }

  _cylinder(c, dTheta) {
    const dt = this.dt, s = this.spec;
    let a = this.theta - c.fire; if (a < 0) a += 720;
    const ph = a > 360 ? a - 720 : a;
    if (c.lastPh < -75 && ph >= -75) this._arm(c);
    // valve train ticks
    const prev = c.lastPh < 0 ? c.lastPh + 720 : c.lastPh, v = 0.25 + this.rpm / s.redline;
    if (prev < s.ivc && a >= s.ivc) {
      const impact = this.rng.uni();
      this.tick += v * v * (0.7 + 0.5 * impact);
      // Reuse the valve impact so the additional chatter leaves the burn
      // sequence alone. A few closures stand out above the quieter ones.
      this.valveTick += (c.bank ? 0.65 : 1) * (0.06 + 0.95 * impact ** 3);
    }
    if (prev < s.evc && a >= s.evc && prev > 90) this.tick += v * v * (0.5 + 0.5 * this.rng.uni());
    c.lastPh = ph;

    const x = a * (N_TAB / 720), i = x | 0, f = x - i;
    const Vn = this.tV[i] * (1 - f) + this.tV[i + 1] * f;
    // compression / expansion, heat release, wall losses
    const P0 = c.P, r = (Vn - c.V) / Vn;
    c.P *= 1 - GAM * r + 0.5 * GAM * (GAM - 1) * r * r;
    let dq = 0;
    if (c.burning && ph >= c.burnStart) {
      const u = (ph - c.burnStart) / c.burnDur;
      let xb = 1;
      if (u >= 1) c.burning = false; else xb = 1 - Math.exp(-6 * u * u * u);
      // At half burn, excite a short resonance in the block and sill. At
      // idle the individual beats stand out, with timing and strength set by the burn.
      if (c.xb < 0.5 && xb >= 0.5) {
        const hit = Math.min(c.Q, 400) * 61 / (1 + this.omega * this.omega * 0.00065);
        this.banks[c.bank].pulse += hit;
        // Each near-side firing excites the sill. Opposite ends of the
        // block rock it in opposite directions, in actual firing order.
        if (c.bank === 0 && this.drive > 0) {
          const strike = hit * clamp(c.Q / 1200, 0.3, 1.8);
          this.drivePulse += strike;
          this.rockPulse += strike * c.arm;
        }
      }
      if (xb > c.xb) { dq = c.Q * (xb - c.xb); c.xb = xb; }
    }
    c.T = c.P * Vn / (c.m * RGAS);
    dq -= 1500 * this.pistonA * (0.25 + c.P * 4e-7) * (0.4 + this.omega * 2.2e-3) * (c.T - 460) * dt * 2.2;
    c.P += (GAM - 1) * dq / Vn;
    if (c.P < 3000) c.P = 3000;
    this.knock += c.P - P0;
    c.V = Vn;

    // exhaust valve into the header
    const Ae = this.tE[i] * (1 - f) + this.tE[i + 1] * f;
    if (Ae > 1e-9) {
      const h = c.header, md = this._valve(c.P, c.T, c.V, PATM + 2 * h.outB + h.Z * (c.Ulast - c.Ux), 850, h.Z, Ae);
      const Up = this.Up * (1 + 0.04 * s.exNoise * this.rng.bi());
      this._move(c, md, 850, 0);
      c.Ux = Up; c.U += Up;
      if (md > 0) this.exFlow += md * dt * 6;
    } else c.Ux = 0;

    // intake valve from the runner
    const run = c.runner;
    run.arrive(1);
    let Up = 0;
    const Ai = this.tI[i] * (1 - f) + this.tI[i + 1] * f;
    if (Ai > 1e-9) {
      const md = this._valve(c.P, c.T, c.V, PATM + 2 * run.outB, 315, run.Z, Ai);
      Up = this.Up;
      if (md >= 0) { c.back += md * dt * (1 - c.mf / c.m); this._move(c, md, 315, 1); }
      else {
        const in_ = -md * dt, burnt = c.back < in_ ? c.back : in_, share = burnt / (in_ > 1e-12 ? in_ : 1e-12);
        c.back -= burnt;                                             // re-breathes its own exhaust first
        this._move(c, md, 315 + 250 * share, 1 - share);
      }
    }
    const inB = this.pPlenum - PATM - run.outF;
    this.runnerFlow += (run.outF - inB) * run.Y;
    run.send(run.outB + run.Z * Up, inB);
  }

  _intake() {
    const d = this.duct, dt = this.dt;
    d.arrive(1);
    // The throttle opening follows the emulator's manifold pressure, so both models breathe alike.
    this.open = clamp(this.open * (1 + dt * 30 * (this.mapTo - this.pPlenum / PATM)), 0.0006, 0.02 + 0.98 * Math.max(this.thr, 0.15));
    const Pp = PATM + 2 * d.outB;
    const md = this._valve(this.pPlenum, 320, this.Vpl, Pp, 310, d.Z, this.Athr * this.open), Ud = this.Up;
    this.pPlenum = clamp(this.pPlenum + 1.4 * dt / this.Vpl * (this.runnerFlow * this.pPlenum - md * RGAS * 312), 0.12 * PATM, 2 * PATM);
    if (this.omega < 5) this.pPlenum += (PATM - this.pPlenum) * dt * 3;
    const hiss = this.inNoise.lp(this.rng.bi()) * Math.abs(Ud) * d.Z * 0.05;
    const back = -this.ductTip.lp(d.outF) * 0.96;
    this.intake = (d.outF + back + hiss) * (1 - 0.985 * Math.min(1, this.free + this.fall));
    d.send(d.outB + d.Z * Ud, back);
  }

  _exhaust() {
    const s = this.spec;
    let L = 0, R = 0, shutSize = 0, fallL = 0, fallR = 0;
    // Leave some pumping noise on fuel cut. Ease into the cut over ~14 ms
    // so even a hard limiter transition does not step the waveform.
    this.coast += this.dt * 30 * (this.coastTarget - this.coast);
    this.pull += this.dt * 60 * (this.pullTarget - this.pull);
    this.drive += this.dt * 60 * (this.driveTarget - this.drive);
    this.shiftMix += this.dt * (this.shiftTarget ? 22 : 8) * (this.shiftTarget - this.shiftMix);
    if (!this.driveTarget && this.drive < 0.00001) this.drive = 0;
    if (!this.shiftTarget && this.shiftMix < 0.00001) this.shiftMix = 0;
    this.flowGain += this.dt * 72 * (this.flowTarget - this.flowGain);
    this.exFlow -= this.exFlow * this.dt * 6;
    for (let k = 0; k < 2; k++) {
      const b = this.banks[k], p = b.pipes, last = p.length - 1;
      let num = p[0].Y * p[0].outB, den = p[0].Y;
      for (let i = 0; i < b.cyls.length; i++) { const h = b.cyls[i].header; num += h.Y * h.outF; den += h.Y; }
      const pop = this._afterfire(b);
      const pj = (2 * num + pop) / den;
      for (let i = 0; i < b.cyls.length; i++) { const c = b.cyls[i], h = c.header; h.send(h.outB + h.Z * c.U, pj - h.outF); c.Ulast = c.U; }
      let fIn = pj - p[0].outB;
      for (let i = 0; i < last; i++) {
        const a = p[i], q = p[i + 1], j = 2 * (a.Y * a.outF + q.Y * q.outB) / (a.Y + q.Y);
        a.send(fIn, j - a.outF);
        fIn = j - q.outB;
      }
      const t = p[last], back = -b.tip.lp(t.outF) * 0.82;
      const noise = this.rng.bi();
      let nz = b.n1.lp(noise); nz -= b.n2.lp(nz);
      b.pulse -= b.pulse * this.dt * (1050 - 440 * this.idle);
      // Afterfire is a short crack around 500 Hz of its own. It must not ring the low body resonance: that made thumps.
      const edge = b.edge.lp(b.pulse * (1 + (1.8 - 1.1 * this.idle) * nz));
      const ring = b.shell.run(edge) + 0.29 * edge + 10000 * b.crackLp.run(b.crack.run(b.crackHp.hp(pop)));
      const raw = ring + this.flowGain * b.air.lp(t.outF + back + nz * Math.abs(t.outF - back) * 0.022 * this.spec.exNoise);
      // Average several pulses to sustain turbulent flow between firings.
      // The low pipe modes linger, while each attack excites a shorter rasp.
      const flow = b.flow.lp(b.pulse), hiss = flow * noise;
      const rumble = b.rumble.run(0.36 * raw) + (1 - 0.5 * s.idlePurr) * b.throat.run(0.7 * raw + 10 * hiss);
      const rasp = b.rasp.run(0.43 * edge * (1 + 1.25 * noise));
      // An inverted return from each open outlet gives the idle its hollow
      // tone. Shorten the return time as a group of stronger pulses passes.
      const trip = 0.00385 + k * 0.00075 - 2.15e-6 * Math.min(flow, 800);
      const echo = b.loss.lp(b.reflection.read(this.sr * trip));
      b.reflection.write(raw - 0.59 * echo);
      // Ease the steady 65 Hz drone, cut the boxy 600 Hz range, and round off individual pressure peaks.
      // Averaging with earlier bank firings (144 degrees apart) keeps the firing notes and drops the roughness between them.
      const beat = clamp(0.8 * PI / Math.max(this.omega, 1), 0.002, 0.058), mixed = 0.7 * s.idlePurr;
      const smooth = (1 - mixed) * (raw + rumble + rasp - 0.38 * echo) + mixed * b.purrComb.read(this.sr * beat);
      b.purrComb.write(smooth);
      const sill = smooth + 1.5 * s.idlePurr * b.purr.run(smooth);
      const wind = flow * b.airRng.bi();
      let air = 0;
      for (let i = 0; i < 3; i++) { const h = b.rush[i]; air += h.b.run(h.a.run(h.g * s.idleAir * wind)); }
      const body = air + sill - (1 - s.idleBurble) * b.drone.run(sill) - b.boxy.run(sill);
      let rad = raw + this.idle * (b.idleAir.run(1.37 * body / (1 + Math.abs(body) * 0.0011)) - 0.99 * raw);
      if (this.coast > 1e-4 || this.coastTarget > 0) {
        // The pistons still pump air through the open pipes: the outlet flow, evened out from one bank firing to the next.
        const out = t.outF + back, period = clamp(0.8 * PI / Math.max(this.omega, 1), 0.002, 0.029);
        const even = 0.6 * out * (1 + 0.02 * nz * Math.sign(out)) + 0.4 * b.coastComb.read(this.sr * period);
        b.coastComb.write(even);
        rad += s.coast * this.coast * (0.1 * b.coastHp.hp(even) + 0.18 * b.coastBp.run(even));
      }
      if (this.fall > 1e-4 || this.fallTarget > 0 || this.free > 0) {
        // Keep the pipe sound separate from the direct idle signal. Crossfading
        // through the delayed filters twice cancels the note just above idle.
        const mix = Math.max(this.fall, this.free, this.idle * this.sinking);
        const delta = s.fall * mix * (this._falling(b, t.outF + back) - (0.85 + 0.15 * this.free) * rad);
        fallL += delta * b.panL; fallR += delta * b.panR;
      }
      if (this.fall + this.coast + this.free > 1e-4 || this.fallTarget + this.coastTarget > 0) shutSize += Math.abs(t.outF + back);
      if (this.pull > 1e-4 || this.pullTarget > 0) rad += s.howl * this.pull * (1 - this.free) * (this._howl(b, raw) - raw);
      if (k === 0) {
        // A little of a slightly longer path from one sill, varying with flow. More of it cancels the
        // 130 Hz idle note between the banks.
        const delay = 0.00148 + Math.min(flow, 600) * 8e-7;
        this.side.write(rad);
        rad += 0.15 * this.idle * (this.side.read(this.sr * delay) - rad);
      }
      t.send(fIn, back);
      L += rad * b.panL; R += rad * b.panR;
    }
    if (shutSize > 0) {
      const w = Math.min(1, this.fall + this.coast + this.free);
      const mid = 0.5 * (L + fallL + R + fallR), side = 0.5 * (L + fallL - R - fallR);
      const one = (1 + 0.2 * this.coast) * this._shut(mid, shutSize);
      L += w * (one + 0.1 * side + this.puffSide - L);
      R += w * (one - 0.1 * side - this.puffSide - R);
    }
    if (this.drive > 0) {
      const body = this._loaded(), edge = (0.14 + 0.24 * clamp((this.omega - 340) / 240, 0, 1)) * (1 - 0.7 * this.shiftMix);
      L += this.drive * (body + edge * L - L);
      R += this.drive * (body + edge * R - R);
    }
    this.exL = L; this.exR = R;
  }

  // The ACR pull has a strong single-bank note under the stereo exhaust.
  // The sill gives it weight near 4000 rpm. The octave builds towards redline.
  _loaded() {
    const w = this.omega, shift = this.shiftMix;
    this.drivePulse -= this.drivePulse * this.dt * 1050;
    this.rockPulse -= this.rockPulse * this.dt * 1050;
    const hard = clamp((w - 352) / 150, 0, 1);
    const low = this.sillLow.run(this.sill.run(this.drivePulse));
    const high = this.throat.run(this.drivePulse), roll = this.blockLow.run(this.rockPulse);
    // Compensate for the weaker impulses at speed. During the lift let
    // the low outlet pressure and turbulent flow carry through the cut.
    const body = (low + (0.23 + 0.81 * hard) * high + (0.46 + 0.16 * hard) * roll) * (1 + 0.000093 * w * w);
    const pipes = this.banks[0].pipes, out = this.shiftBody.run(pipes[pipes.length - 1].outF);
    const air = this.rushLp.lp(this.rush.run(this.driveRng.bi())) * clamp((w - 90) / 230, 0, 1);
    return body * (1 - 0.81 * shift) + 0.067 * shift * out + (6300 * this.pull + 13400 * shift) * air;
  }

  // Throttle shut, in gear or neutral, or revving freely, both banks together, measured against a recorded SRT. The falling note sits in the
  // centre: two wide banks out of step make it swim between the ears. The breath above it puffs with each firing instead
  // of hissing steadily. The timing wanders slightly and the top rolls off with the revs, as clean, steady tones whine.
  _shut(mid, size) {
    const b = this.shut, rng = b.rng, w = this.omega;
    const half = clamp(0.4 * PI / Math.max(w, 1), 0.001, 0.029) * this.sr;
    const dropping = this.fall * this.sinking;
    const sweep = Math.min(1, dropping + this.free);
    // Keep the near bank audible down to about 1100 rpm. Blend back to
    // the high-speed sound between 3000 and 3500 rpm (w is in rad/s).
    const lowSpeed = clamp((366 - w) / 52, 0, 1);
    const decel = this.spec.fall * dropping * lowSpeed;
    const bankMix = this.spec.fall * dropping * clamp((w - 116) / 60, 0, 1);
    // Crossfade from rasp to rumble between about 2600 and 2000 rpm.
    const upper = clamp((w - 206) / 64, 0, 1);
    const rasp = decel * upper;
    // On a neutral blip, the throttle shuts just before the revs crest.
    // The overlap with the fading free-rev sound catches that first bark.
    const lift = this.spec.fall * this.fall * clamp(4 * this.free - 0.012, 0, 1) * upper * lowSpeed;
    const rumble = decel - rasp;
    // Let the combined firing note lead after lift. Bring the lower bank
    // note back gradually between 2000 and 1400 rpm as the exhaust quiets.
    const overrun = Math.max(decel, lift);
    const aboveIdle = clamp((w - 146) / 63, 0, 1);
    const combined = overrun * aboveIdle;
    const light = Math.min(1, this.fall + this.free);
    const blend = 0.4 - 0.22 * this.coast;                          // on fuel cut keep more of each bank's own beat
    b.pair.write(mid); const both = (1 - blend) * mid + blend * b.pair.read(half);
    b.lp[0].a = b.lp[1].a = 1 - Math.exp(-2 * PI * clamp(w * (4 - sweep * 1.7), 315, 2400) * this.dt);
    const wander = b.wobble[1].lp(b.wobble[0].lp(rng.bi())) * Math.sqrt(this.sr / 25);
    const air = 0.12 * this.coast * b.air.run(rng.bi() * 0.5 * (size + b.level.lp(size)));
    b.delay.write(both + air);
    const filtered = b.lp[1].lp(b.lp[0].lp(b.delay.read(this.sr * clamp(0.003 + (0.0002 - 0.00016 * light) * wander, 0.0005, 0.008))));
    // Average adjacent crank revolutions to soften alternating pulses on the way down.
    b.revolution.write(filtered);
    const note = filtered + (aboveIdle > 0 ? 0.44 * decel * aboveIdle * (b.revolution.read(5 * half) - filtered) : 0);
    // Estimate amplitude from two points a quarter firing cycle apart.
    // This tracks a quick sweep without pumping at twice the firing rate.
    b.quarter.write(note);
    const q = b.quarter.read(half * 0.25);
    const amp = Math.sqrt(b.amp.lp(note * note + q * q));
    const slow = 1.57 * b.peak.lp(Math.abs(note));
    // Keep turbulence from swelling when the note leaves a resonance.
    const peak = slow + sweep * (Math.min(slow, amp) - slow) + 1e-9, push = Math.max(0, note) / peak, k = Math.min(1.08, w / 290);
    const gust = (3.4 - 1.6 * this.coast) * (1 - 0.97 * light) * peak * Math.pow(k, 2.2) * Math.pow(Math.min(push, 1.4), 1.5);
    const n1 = rng.bi(), n2 = rng.bi();
    // The pipes ring at a fixed pitch around 150-250 Hz, kept going by rough air and by the pulses, while the note sinks past.
    const rough = (5 - 2 * light - 1.8 * this.free - 1.6 * decel) * peak * (0.45 + Math.min(push, 1.4)) * rng.bi();
    const bend = note * note / (slow + 1e-9);
    // The short rasp on lift is driven by the pulses. As the revs fall,
    // leave the lower pipe resonances ringing and reduce the airy noise.
    const bark = b.bark.run(bend + 0.27 * rough);
    const body = b.body[0].run(rough) + 0.8 * b.body[1].run(rough) + (0.82 + 0.65 * rumble - 0.8 * combined) * b.bodyOct.run(bend);
    const uneven = (0.4 - 0.36 * light) * clamp((w - 120) / 80, 0.3, 1);
    const odd = uneven * (1 - this.coast) * b.uneven[this.theta | 0];
    const grain = peak * (0.4 + Math.min(push, 1.2)) * (1 + odd) * rng.bi();
    const grit = (4 - 2.3 * light - 1.3 * this.free - 0.8 * rumble) * (1 - this.coast) * b.gritLp.lp(b.grit.run(grain));
    const sway = 1 + odd + (0.2 - 0.16 * light - 0.03 * decel) * clamp(b.beat[1].lp(b.beat[0].lp(rng.bi())) * Math.sqrt(this.sr / 30), -2, 2);
    this.puffSide = 0.2 * b.puffSideLp.lp(b.puff[1].run(gust * n2));
    const puff = b.puffLp[1].lp(b.puffLp[0].lp(b.puff[0].run(gust * n1)));
    const carry = 1 + sweep * (320 / (amp + 46) - 1);
    const bank = (335 + 45 * lowSpeed) * bankMix * (1 - 0.84 * combined) * this.lowNote;
    const voice = (1 - 0.53 * bankMix + 0.5 * combined + 0.14 * rumble) * sway * note;
    const resonance = 1.2 * rasp * (1 - 0.9 * lift) * bark;
    // Excite the upper resonance at pressure crests, keeping the gaps quiet.
    const crest = Math.min(push, 1.35);
    const edge = b.edge.run(peak * crest * crest * (0.6 * crest * crest + 0.62 * n1));
    const bite = lift * (0.25 * grit + 1.85 * edge + 0.6 * this.free * this.free * note);
    const airNoise = (1 - 0.7 * overrun) * (grit + puff);
    return bank + carry * (voice + resonance + bite + (1 - 0.38 * bankMix * (1 - lowSpeed)) * body + airNoise);
  }

  // One bank while the revs fall. Adding the outlet flow to itself half a bank firing (72 degrees) earlier leaves the
  // single strong note of all ten cylinders. Squaring it adds the octave above and nothing higher: a rectifier also made a
  // tone two octaves up, heard as a whine. The octave has opposite sign in the two banks so they do not cancel.
  _falling(b, out) {
    const half = clamp(0.4 * PI / Math.max(this.omega, 1), 0.001, 0.029) * this.sr;
    // A side pipe fires once for every two firings of the whole engine.
    // Subtract successive half-periods on the near bank to isolate that lower note.
    if (b === this.banks[0]) {
      const bank = 0.12 * out - 0.88 * this.bankBeat.read(half);
      this.bankBeat.write(bank);
      const low = this.bankLow.run(bank);
      this.lowNote = low / (1.57 * this.bankPeak.lp(Math.abs(low)) + 12);
    }
    const pair = 0.5 * (out + b.fallComb.read(half));
    const memory = 0.7 + 0.11 * this.sinking;
    const even = (1 - memory) * pair + memory * b.fallEven.read(half);
    b.fallComb.write(out); b.fallEven.write(even);
    const size = Math.abs(out), rough = b.fallRng.bi() * 0.5 * (b.fallLevel.lp(size) + size), note = b.fallBp.run(even);
    const peak = 1.57 * b.fallPeak.lp(Math.abs(note)) + 1e-9, sign = b === this.banks[1] ? -1 : 1;
    // the octave comes and goes as it passes the pipe resonances
    const lift = this.sinking * clamp((this.omega - 145) / 65, 0, 1);
    const strength = 1.4 - 0.78 * Math.min(1, this.sinking + this.free) - 0.4 * lift;
    const bent = strength * sign * clamp((this.omega - 90) / 130, 0.35, 1) * note * note / peak;
    const octave = 0.1 * bent + b.octHi.run(bent) + 0.2 * b.octLo.run(bent);
    const high = Math.min(1, 366 / Math.max(this.omega, 1));             // no surge when fuel returns at high revs
    return 4.5 * high * high * (b.fallHp.hp(note + octave) + 0.04 * (1 - this.free) * b.fallAir.run(rough));
  }

  // Full-throttle voice of one bank. Averaging each pulse with the one a bank firing (144 degrees) earlier keeps the firing
  // notes and drops the rough tones between them; that is then lifted around 500-800 Hz, with roar that fades as revs rise.
  _howl(b, raw) {
    const period = clamp(0.8 * PI / Math.max(this.omega, 1), 0.002, 0.029);
    const clean = 0.4 * raw + 0.6 * b.comb.read(this.sr * period);
    b.comb.write(clean);
    const size = Math.abs(raw), rough = b.roarRng.bi() * (0.4 * b.roarLevel.lp(size) + 0.6 * size);
    const roar = 1 + 3 * clamp((420 - this.omega) / 220, 0, 1);
    const voice = 6 * b.howlLo.run(clean) + 5 * b.howlHi.run(clean) + roar * b.roar.run(rough) + 1.2 * b.biteLp.run(b.bite.run(clean + 0.7 * rough));
    return 0.42 * (0.2 * raw + 0.6 * clean + voice);
  }

  // Unburnt mixture lighting up in the hot exhaust: the pops on the overrun.
  _afterfire(b) {
    const dt = this.dt, rng = this.rng;
    b.fuel -= b.fuel * dt * 1.6;
    if (b.popEnv < 0.02) {
      const unit = this.Vd * 1.2, f = b.fuel / unit;
      if (f > 0.15 && this.heat > 0.36 && this.spec.crackle > 0 && rng.uni() < dt * Math.min(f, 4) * 0.1 * (0.15 + this.spec.crackle)) {
        b.popAmp = Math.min(f, 4) * (0.25 + rng.uni()) * unit * 850;
        b.popEnv = b.popTail = 1; b.popRise = 0; b.popTau = 0.0010 + 0.0022 * rng.uni();
        b.fuel *= 0.24;
      }
    }
    if (b.popTail <= 1e-4) return 0;
    b.popEnv -= b.popEnv * dt / b.popTau;
    b.popTail -= b.popTail * dt / (b.popTau * 4);
    b.popRise += (1 - b.popRise) * dt / 0.00012;
    return clamp(b.popAmp * 1.25 * (b.popEnv - 0.25 * b.popTail) * b.popRise, -0.25, 0.60) * (1 + 0.22 * rng.bi());
  }

  _mechanical() {
    const rng = this.rng, dt = this.dt;
    // Evenly timed valve ticks ring the block as a steady high whistle once there is little combustion noise over them.
    const quiet = 1 - 0.85 * Math.min(1, this.coast + 0.7 * this.fall + this.free);
    const ex = quiet * (this.knockHp.hp(this.knock) * 2.2e-4 + this.tickLp.lp(this.tick * (0.6 + rng.bi())) * 2);
    const chatter = this.chatter.run(this.valveTick) + 0.93 * this.clack.run(this.valveTick);
    this.valveTick -= this.valveTick * dt * 2200;
    this.tick -= this.tick * dt * 2600;
    let y = this.mechLp.lp(this.res[0].run(ex) * 1.2 + this.res[1].run(ex) + this.res[2].run(ex) * 0.8) * this.gMech * this.spec.mechLevel;
    const soft = this.valveSoft.run(this.valveHiss.run(this.hissRng.bi()));
    y += this.idle * this.spec.mechLevel * (12 * chatter + 1.45 * soft);
    if (this.cranking) {                                              // starter pinion
      this.phStart += this.omega * 11.5 * dt; if (this.phStart > 2 * PI) this.phStart -= 2 * PI;
      const p = this.phStart;
      y += (Math.sin(p) + 0.6 * Math.sin(2 * p + 0.4) + 0.35 * Math.sin(5 * p) + 0.25 * rng.bi()) * 0.05 * clamp(this.omega / 20, 0, 1);
    }
    this.mech = y;
  }
}

// ---- microphone, space and level control --------------------------------------------------------------------------
const TAPS = 47;
// No two cylinders are quite alike: a fixed pattern around the 720 degree cycle, a value per degree. It surrounds the falling
// note with the fainter notes half an engine order apart that recorded cars have.
const UNEVEN = Float64Array.from({ length: 721 }, (_, d) => [0.5, 0.9, 1, 0.8, 0.9, 0.6].reduce((a, g, m) => a + g * Math.sin((m + 1) * d * PI / 360 + 2.4 * m * m), 0) / 1.4);

// Loudness of the falling note by engine speed (rpm, gain): it fades steadily instead of swelling as the level control recovers.
const FADE = [[900, 1], [1150, 1.25], [1400, 1.85], [1800, 1.92], [2200, 2.35], [2600, 2.17], [3050, 2.6], [3500, 2.4], [4000, 2.7], [4500, 2.4], [5000, 1.8], [5500, 2.4]];
function fade(rpm) {
  if (rpm <= FADE[0][0]) return FADE[0][1];
  for (let i = 1; i < FADE.length; i++) if (rpm < FADE[i][0]) { const [a, x] = FADE[i - 1], [b, y] = FADE[i]; return x + (y - x) * (rpm - a) / (b - a); }
  return FADE[FADE.length - 1][1];
}

export class Studio {
  constructor(engine) {
    this.e = engine; this.mic = 'outside'; this.cabinMix = 0; this.fade = 0; this.fadeTo = 1;
    const len = [0.0297, 0.0371, 0.0411, 0.0437].map((s) => s * RATE);
    this.fl = len; this.fdn = len.map((n) => new Delay(n)); this.fdLp = len.map(() => new OnePole(2600, RATE)); this.fv = new Float64Array(4);
    this.ground = [new Delay(400), new Delay(400)];
    this.dc = [0, 1].map(() => new OnePole(65, RATE));
    this.boom = [0, 1].map(() => new Biquad('bandpass', 95, 0.9, RATE));
    this.wall = [0, 1].map(() => new Biquad('lowpass', 620, 0.6, RATE));
    this.inLp = new Biquad('lowpass', 1500, 0.6, RATE); this.meLp = new Biquad('lowpass', 1400, 0.6, RATE);
    // half-band low-pass that takes the oversampled simulation down to the output rate
    const h = new Float64Array(TAPS); let sum = 0;
    for (let i = 0; i < TAPS; i++) {
      const x = i - (TAPS - 1) / 2, w = 0.42 - 0.5 * Math.cos(2 * PI * i / (TAPS - 1)) + 0.08 * Math.cos(4 * PI * i / (TAPS - 1));
      sum += (h[i] = (x === 0 ? 0.46 : Math.sin(PI * 0.46 * x) / (PI * x)) * w);
    }
    this.fir = h.map((v) => v / sum);
    this.hist = [0, 1, 2, 3].map(() => new Float64Array(TAPS * 2)); this.pos = 0;
    this.env = 0; this.gain = 0.3;
  }
  render(outL, outR, frames = outL.length) {
    const e = this.e, H = this.hist, fir = this.fir, cabin = this.mic === 'cabin';
    for (let n = 0; n < frames; n++) {
      for (let k = 0; k < e.over; k++) {
        e.step();
        const p = this.pos;                                          // written twice: the filter reads a straight run
        H[0][p] = H[0][p + TAPS] = e.exL; H[1][p] = H[1][p + TAPS] = e.exR;
        H[2][p] = H[2][p + TAPS] = e.intake; H[3][p] = H[3][p + TAPS] = e.mech;
        this.pos = p + 1 === TAPS ? 0 : p + 1;
      }
      let s0, s1, s2, s3;
      if (e.over > 1) {
        s0 = s1 = s2 = s3 = 0;
        for (let i = 0, j = this.pos; i < TAPS; i++, j++) { const g = fir[i]; s0 += g * H[0][j]; s1 += g * H[1][j]; s2 += g * H[2][j]; s3 += g * H[3][j]; }
      } else { s0 = e.exL; s1 = e.exR; s2 = e.intake; s3 = e.mech; }
      // Keep both microphone paths warm and crossfade over 20 ms.
      const mix = this.cabinMix = clamp(this.cabinMix + (cabin ? 1 : -1) / (RATE * 0.02), 0, 1);
      const inside = 1.2 * this.inLp.run(s2) + 1.2 * this.meLp.run(s3) + 0.10 * s2;
      let carL = this.wall[0].run(s0) * 0.85 + 0.12 * s0 + inside;
      let carR = this.wall[1].run(s1) * 0.85 + 0.12 * s1 + inside;
      carL += 0.55 * this.boom[0].run(carL); carR += 0.55 * this.boom[1].run(carR);
      const outside = 0.55 * s2 + 0.8 * s3;
      this.ground[0].write(s0 + outside); this.ground[1].write(s1 + outside);
      let L = (1 - mix) * (s0 + outside + 0.16 * this.ground[0].read(173)) + mix * carL;
      let R = (1 - mix) * (s1 + outside + 0.16 * this.ground[1].read(191)) + mix * carR;
      // Long reflections beat against the direct pitch during a fast sweep.
      const wet = (0.16 - 0.11 * mix) * (1 - 0.92 * e.fall * e.sinking) + 0.30 * e.idle;
      const f = this.fv; let sum = 0;
      for (let i = 0; i < 4; i++) sum += (f[i] = this.fdLp[i].lp(this.fdn[i].read(this.fl[i])) * 0.80);
      for (let i = 0; i < 4; i++) this.fdn[i].write((i & 1 ? R : L) * 0.5 + f[i] - 0.5 * sum);
      L += wet * (f[0] + f[2] - f[3]) * 1.4; R += wet * (f[1] + f[3] - f[2]) * 1.4;
      const shut = Math.min(1, e.fall + e.coast + e.free);
      if (shut > 0) { const half = 0.35 * shut * (L - R); L -= half; R += half; }   // the echo must not spread the falling note again
      L = this.dc[0].hp(L); R = this.dc[1].hp(R);
      // a recorder's level control: idle stays audible, full throttle does not clip
      const pk = 0.5 * (L * L + R * R);
      this.env += (pk > this.env ? 0.0009 : 0.0001) * (pk - this.env);
      const g = Math.pow((Math.sqrt(this.env) + 1e-4) / 0.9, -0.40) * 0.27;
      this.gain += 0.002 * ((g < 1.6 ? g : 1.6) - this.gain);
      this.fade += (this.fadeTo - this.fade) * 0.00055;
      // Ease the gain through the overlap between the falling note and idle.
      const falling = (1 - e.drive) * Math.min(1, e.fall + 0.75 * e.free) * (1 - Math.min(1, e.coast));
      const level = 1 + falling * (fade(e.omega * 9.5493) - 1) + 0.7 * e.fall * (1 - e.fall) * e.idle;
      // Reach silence before the worklet suspends at 1 rad/s.
      const k = this.gain * this.fade * this.fade * 1.15 * level * clamp((e.omega - 1) / 12, 0, 1);
      outL[n] = limit(L * k); outR[n] = limit(R * k);
    }
  }
}
function limit(x) {                                                   // clean to 0.6, then rounds off
  const a = x < 0 ? -x : x;
  if (a <= 0.6) return x;
  const y = 0.6 + 0.38 * Math.tanh((a - 0.6) / 0.38);
  return x < 0 ? -y : y;
}
