// Vehicle plant for the Drive page: driver pedals and gear lever -> engine, clutch, gearbox, car -> PCM sensors.
// DOM-free. It closes the loop around the firmware: the plant sets crank speed, vehicle speed, MAP and TPS, and the
// engine only makes torque on the injector events the firmware really issues. So starting needs crank sync, the rev
// limiter is the firmware's fuel cut (on above 6200 rpm, off below 5800), and lifting off uses its decel fuel cut.
//
// Everything here is a MODEL (GUESS unless noted), not a measurement of a car:
//   engine      8.0 L V10, shaped to the published 1995 figures (about 400 hp at 4600 rpm, 465 lb-ft at 3600 rpm)
//   gearbox     T56 ratios 2.66 1.78 1.30 1.00 0.74 0.50, final drive 3.07 (published); 3.44 is a common swap, chosen with setFinal().
//               The speed signal is always the true road speed, as if the sensor was corrected for the swap
//   idle        an ideal idle valve that holds the firmware's own target idle speed ($E7:$E8). The firmware's stepper
//               commands are not used: the airflow per step is not known.
//   driver      automatic clutch, and an automatic lift / rev-match during shifts

const RPM = 60 / (2 * Math.PI);
const clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);
const smooth = (x) => { x = clamp(x, 0, 1); return x * x * (3 - 2 * x); };
const toward = (now, to, maxStep) => now + clamp(to - now, -maxStep, maxStep);

export const CAR = {
  ratios: [0, 2.66, 1.78, 1.30, 1.00, 0.74, 0.50],
  final: 3.07,                 // stock
  finals: [3.07, 3.44],
  wheelRadius: 0.325,          // m, 335/35ZR17 under load
  mass: 1650,                  // kg with driver
  dragArea: 0.95,              // Cd x A, m2
  rolling: 0.014,
  grip: 0.95,                  // braking, g
  fallMap: 0.24,               // manifold pressure / ambient held while the revs fall in neutral
  inertia: 0.45,               // kg m2, crank + flywheel + clutch
  clutchTorque: 1000,          // N m
  efficiency: 0.90,
  redline: 6000,
  baroKpa: 96,                 // = MAP count $E8, the emulator's engine-off default
};

// Volumetric efficiency against rpm, relative to its peak.
const VE = [[0, 0.62], [600, 0.72], [1000, 0.80], [2000, 0.91], [3000, 0.98], [3600, 1.0], [4600, 0.995], [5200, 0.94], [6000, 0.83], [7000, 0.66]];
export function volumetric(rpm) {
  if (rpm <= VE[0][0]) return VE[0][1];
  for (let i = 1; i < VE.length; i++) {
    if (rpm < VE[i][0]) { const [a, ya] = VE[i - 1], [b, yb] = VE[i]; return ya + (yb - ya) * (rpm - a) / (b - a); }
  }
  return VE[VE.length - 1][1];
}
export const frictionTorque = (rpm) => 42 + 0.0075 * rpm + 1.9e-6 * rpm * rpm;
/** Gas torque (N m) with every cylinder firing, at manifold pressure `p` (fraction of ambient). */
export const gasTorque = (rpm, p) => 735 * volumetric(rpm) * clamp((p - 0.17) / 0.83, 0, 1.1);
/** Net torque at full throttle: what a dynamometer would show. */
export const fullLoadTorque = (rpm) => gasTorque(rpm, 0.98) - frictionTorque(rpm);

/** MAP counts for a manifold pressure in kPa (kPa = 8 + 0.38 x counts, INPUT_INFO.map). */
export const mapCountsFor = (kpa) => clamp((kpa - 8) / 0.38, 0, 255);

export class Vehicle {
  constructor() {
    this.active = false;       // true while the plant owns the crank, speed, MAP and TPS inputs
    this.gasPedal = 0;         // driver targets, 0..1
    this.brakePedal = 0;
    this.final = CAR.final;    // fitted final drive; kept across reset()
    this.reset();
  }

  reset() {
    this.gas = 0; this.brake = 0; this.throttle = 0;
    this.omega = 0;            // crank, rad/s
    this.v = 0;                // m/s
    this.accel = 0;
    this.accelRpm = 0;         // rpm per second, smoothed
    this.gear = 0;
    this.shift = null;         // {from, to, t, swapped}
    this.starter = 0;          // seconds of cranking left
    this.map = 1;              // manifold pressure / ambient
    this.idleAir = 0.012;
    this.fuel = 0;             // share of injector events with a pulse width, smoothed over a few cylinders
    this.torque = 0;
    this.clutch = 0;           // 0 open .. 1 closed
    this.launching = true;     // slipping the clutch to pull away; false once it has locked
    this.seen = null;
  }

  // ---- driver ---------------------------------------------------------------------------------------------
  /** Take over the inputs and turn the key to start. */
  start(m) {
    if (!this.active) {
      this.reset();
      this.active = true;
      this.v = m.stimulus.mph * 0.44704;
      this.omega = m.stimulus.rpm / RPM;
      m.inputs.coolantC = 90; m.inputs.airC = 30;
    }
    m.inputs.key = true;
    if (this.rpm < 450) this.starter = 4;
  }
  /** Ignition off: the firmware stops fuelling and the engine runs down. */
  stop(m) { this.starter = 0; m.inputs.key = false; }
  /** Hand the inputs back (a scenario or the Inputs page takes over). */
  release() { this.active = false; this.gasPedal = this.brakePedal = 0; this.starter = 0; this.shift = null; }

  get rpm() { return this.omega * RPM; }
  get mph() { return this.v / 0.44704; }
  get running() { return this.rpm > 400 && this.starter <= 0; }
  gearRpm(g) { return this.v / CAR.wheelRadius * CAR.ratios[g] * this.final * RPM; }

  /** Fit another final drive, even on the move. Returns 'ok', 'unknown' or 'overrev' (too fast for it in this gear). */
  setFinal(ratio) {
    if (!CAR.finals.includes(ratio)) return 'unknown';
    const g = this.shift ? this.shift.to : this.gear;
    if (ratio > this.final && g && this.gearRpm(g) * ratio / this.final > CAR.redline) return 'overrev';
    this.final = ratio;
    return 'ok';
  }

  /** Move the lever one gear. Returns 'ok', 'end' (no such gear) or 'overrev'. */
  shiftBy(dir) {
    const from = this.shift ? this.shift.to : this.gear;
    let to = from + dir;
    if (to < 0 || to >= CAR.ratios.length) return 'end';
    if (from === 0 && dir > 0) while (to < CAR.ratios.length - 1 && this.gearRpm(to) > CAR.redline * 0.85) to++;   // rolling in neutral
    if (dir < 0 && to > 0 && this.gearRpm(to) > CAR.redline) return 'overrev';
    if (this.shift && !this.shift.swapped) this.shift.to = to;
    else this.shift = { from: this.gear, to, t: 0, swapped: false };
    return 'ok';
  }

  // ---- simulation -------------------------------------------------------------------------------------------
  /** Advance the plant by `ms` of PCM time and set the sensor inputs that hold while the machine runs those ms. */
  step(m, ms) {
    if (!this.active || !(ms > 0)) return;
    this._readInjectors(m);
    const target = m.engine().targetIdle;
    this.idleTarget = target > 450 && target < 1600 ? target : 800;
    const n = Math.max(1, Math.ceil(ms)), dt = ms / 1000 / n;
    for (let i = 0; i < n; i++) this._sub(dt);
    const rpm = this.rpm;
    m.stimulus.setRpm(rpm < 20 ? 0 : rpm, { rampMs: ms });
    const mph = this.mph;
    if (mph < 0.5) { if (m.stimulus.mph) m.stimulus.setSpeedMph(0); } else m.stimulus.setSpeedMph(mph);
    m.inputs.mapCounts = mapCountsFor(this.map * CAR.baroKpa);
    m.inputs.tpsCounts = 0x30 + this.throttle * (0xE0 - 0x30);
  }

  /** Which share of the injector events since the last step carried fuel. */
  _readInjectors(m) {
    let count = 0, fuelled = 0;
    for (const s of m.outputs.inj) { count += s.count; fuelled += s.nonzero; }
    const last = this.seen;
    this.seen = { count, fuelled, cycle: last?.cycle ?? m.cycles };
    if (!last || count < last.count) { this.seen.cycle = m.cycles; return; }
    const d = count - last.count;
    if (d > 0) { this.fuel += (1 - Math.pow(0.6, d)) * ((fuelled - last.fuelled) / d - this.fuel); this.seen.cycle = m.cycles; }
    else if (m.cycles - last.cycle > m.eClock * 0.15) this.fuel = 0;      // no injector event for 150 ms
  }

  _shifting(dt, idle) {
    const s = this.shift;
    if (!s) return null;
    s.t += dt;
    if (!s.swapped) {
      if (s.t >= (s.from === 0 || s.to === 0 ? 0.05 : 0.12)) { this.gear = s.to; s.swapped = true; s.t = 0; }
      return 0;
    }
    const want = Math.max(this.gearRpm(s.to), idle), miss = want - this.rpm;
    if (s.to === 0 || Math.abs(miss) < 180 || s.t > (miss < 0 ? 0.16 : 0.45)) { this.shift = null; return null; }
    return clamp(miss / 2200, 0, 0.6);                                       // rev-match blip; 0 lets the revs drop
  }

  _sub(dt) {
    const idle = this.idleTarget ?? 800;
    this.gas = toward(this.gas, this.gasPedal, dt / (this.gasPedal > this.gas ? 0.16 : 0.09));
    this.brake = toward(this.brake, this.brakePedal, dt / 0.12);
    const blip = this._shifting(dt, idle);
    const want = blip === null ? this.gas : blip;
    this.throttle += (want - this.throttle) * Math.min(1, dt / 0.035);

    // Idle valve: holds the firmware's target speed with the throttle closed and the driveline open.
    const rpm = this.rpm, err = clamp((idle - rpm) / idle, -1, 1);
    if (this.throttle < 0.02 && this.clutch < 0.5 && this.fuel > 0.5 && rpm < idle * 1.6) this.idleAir = clamp(this.idleAir + err * 0.020 * dt, 0.003, 0.05);
    const damp = clamp(this.accelRpm / idle, -4, 4) * 0.0035;                 // opens a little as the revs fall
    let area = clamp(this.idleAir + 0.030 * err - damp, 0.001, 0.06) + Math.pow(this.throttle, 1.55) * 0.95;

    // Manifold: throttle flow in, engine pumping out. Lengths and volumes are folded into two constants.
    const pr = this.map, psi = pr < 0.53 ? 1 : Math.sqrt(Math.max(0, 1 - ((pr - 0.53) / 0.47) ** 2));
    const pump = rpm / 60 * 0.5 * 8.0 / 11.0 * volumetric(rpm);                // manifold volumes per second
    // In neutral the idle valve bleeds air in as the revs fall, so the manifold does not snap to full vacuum and the
    // engine takes about two seconds from 3000 rpm to idle, as in a recorded SRT. In gear the drivetrain sets the pace.
    if (this.gear === 0) area = Math.max(area, CAR.fallMap * pump / 260 * smooth((rpm / idle - 1.05) / 0.4));
    // semi-implicit in p, so it cannot ring at high speed or wide throttle
    const inflow = area * 260 * psi;
    this.map = clamp((pr + inflow * dt) / (1 + pump * dt), 0.12, 1);

    // Engine torque from the cylinders that got fuel
    let te = gasTorque(rpm, this.map) * this.fuel * (rpm > 60 ? 1 : 0);
    te -= (frictionTorque(rpm) + 55 * (1 - this.map)) * clamp(rpm / 60, 0, 1);
    if (this.starter > 0) {
      this.starter -= dt;
      te += clamp((255 - rpm) * 9, 0, 900);
      if (rpm > 520) this.starter = 0;
    }
    this.torque += (te - this.torque) * Math.min(1, dt / 0.05);

    // Road
    const c = CAR, moving = clamp(this.v / 0.3, 0, 1);
    let resist = 0.5 * 1.2 * c.dragArea * this.v * this.v + (c.rolling * c.mass * 9.81 + this.brake * c.grip * c.mass * 9.81) * moving;
    const before = this.v;

    // Automatic clutch: opens for shifts and below idle, slips to pull away
    let engage = 0;
    const g = this.gear, k = g ? c.ratios[g] * this.final / c.wheelRadius : 0;       // crank rad per metre
    if (g && !this.shift) {
      const shaft = this.v * k * RPM;
      if (shaft < idle * 1.12) this.launching = true;
      else if (rpm - shaft < 100 || this.gas <= 0.02) this.launching = false;
      if (!this.launching) engage = 1;
      else {
        // Start on engine speed, then release the pedal as the gearbox input
        // catches up. Using shaft speed keeps the anti-stall margin in every gear.
        const bite = idle * (1.08 + 0.56 * this.gas);
        const takeup = smooth((rpm - bite * 0.85) / (bite * 0.6));
        const progress = smooth((shaft / idle - 0.55) / 1.15);
        const antiStall = smooth((rpm / idle - 1.02) / 0.45);
        engage = this.gas > 0.02 ? takeup + progress * (antiStall - takeup) : 0;
      }
    }
    this.clutch = engage < this.clutch ? Math.max(engage, this.clutch - dt / 0.04) : Math.min(engage, this.clutch + dt / 0.16);
    let tc = 0;
    if (g && this.clutch > 0) {
      const ie = c.inertia, iv = c.mass / (k * k);                                // car inertia seen at the crank
      const lock = ((this.omega - this.v * k) / dt + te / ie + (resist / k) / iv) / (1 / ie + 1 / iv);
      const cap = c.clutchTorque * this.clutch;                                   // above peak engine torque, so it always locks; no wheelspin model
      tc = clamp(lock, -cap, cap);
    }
    const spin = (te - tc) / c.inertia;
    this.omega = Math.max(0, this.omega + spin * dt);
    this.accelRpm += (spin * RPM - this.accelRpm) * Math.min(1, dt / 0.03);
    const drive = tc * k * (tc > 0 ? c.efficiency : 1);
    this.v = Math.max(0, this.v + (drive - resist) / c.mass * dt);
    if (this.v < 0.05 && !(drive > resist)) this.v = 0;
    this.accel += ((this.v - before) / dt / 9.81 - this.accel) * Math.min(1, dt / 0.1);
  }
}
