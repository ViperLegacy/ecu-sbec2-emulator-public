// Drive page plant (machine/vehicle.js) in closed loop with the firmware.
// Run from ecu/sbec2/viper:  node emulator/tests/vehicle.test.mjs [--trace]
import { ViperMachine } from '../machine/viper_machine.js';
import { Vehicle, CAR, fullLoadTorque } from '../machine/vehicle.js';

let passed = 0, failed = 0;
const check = (name, cond, detail = '') => { cond ? passed++ : failed++; console.log(`  ${cond ? 'ok  ' : 'FAIL'} ${name}${detail !== '' ? '  -- ' + detail : ''}`); };
const trace = process.argv.includes('--trace');

const m = new ViperMachine(), car = new Vehicle();
function drive(ms, each) {
  for (let t = 0; t < ms; t += 5) {
    car.step(m, 5); m.run(5);
    each && each(t);
    if (trace && t % 250 === 0) {
      const e = m.engine();
      console.log(`   ${(m.ms / 1000).toFixed(2)}s rpm ${car.rpm.toFixed(0)} (fw ${e.rpm.toFixed(0)}) ${car.mph.toFixed(1)} mph g${car.gear} thr ${car.throttle.toFixed(2)} map ${car.map.toFixed(2)} fuel ${car.fuel.toFixed(2)} clutch ${car.clutch.toFixed(2)} idle ${e.targetIdle.toFixed(0)} cut ${JSON.stringify(e.fuelCut)}`);
    }
  }
}

console.log('engine model');
{
  let best = [0, 0], power = [0, 0];
  for (let r = 1000; r <= 6200; r += 50) {
    const t = fullLoadTorque(r), hp = t * r / 7127;
    if (t > best[0]) best = [t, r];
    if (hp > power[0]) power = [hp, r];
  }
  check('peak torque near 465 lb-ft (630 N m) at 3000-4200 rpm', Math.abs(best[0] - 630) < 25 && best[1] >= 3000 && best[1] <= 4200, `${best[0].toFixed(0)} N m at ${best[1]}`);
  check('peak power near 400 hp', Math.abs(power[0] - 400) < 25, `${power[0].toFixed(0)} hp at ${power[1]}`);
}

console.log('start and idle');
m.run(500);
car.start(m);
let caught = null;
drive(6000, (t) => { if (caught === null && car.running) caught = t; });
check('the engine catches on firmware fuel', caught !== null && caught < 4000, `${caught} ms`);
{
  let lo = 1e9, hi = 0;
  drive(4000, () => { lo = Math.min(lo, car.rpm); hi = Math.max(hi, car.rpm); });
  const t = m.engine().targetIdle;
  check('idles at the firmware target', lo > t - 60 && hi < t + 60, `${lo.toFixed(0)}-${hi.toFixed(0)} rpm, target ${t.toFixed(0)}`);
  check('idle MAP is a plausible vacuum', car.map > 0.25 && car.map < 0.5, (car.map * CAR.baroKpa).toFixed(0) + ' kPa');
  check('firmware reads the same speed', Math.abs(m.engine().rpm - car.rpm) < 40, m.engine().rpm.toFixed(0));
}

console.log('rev limiter in neutral');
car.gasPedal = 1;
{
  let hi = 0, lo = 1e9, cut = false, to5000 = null;
  drive(1500, (t) => { if (to5000 === null && car.rpm > 5000) to5000 = t; });
  drive(3000, () => { hi = Math.max(hi, car.rpm); lo = Math.min(lo, car.rpm); cut ||= m.engine().fuelCut.revLimit; });
  check('revs freely', to5000 !== null && to5000 > 250 && to5000 < 1100, `5000 rpm after ${to5000} ms`);
  check('the firmware fuel cut limits the revs', cut && hi > 6150 && hi < 6750, `${lo.toFixed(0)}-${hi.toFixed(0)} rpm`);
}
car.gasPedal = 0;
drive(4000);
check('settles back to idle', Math.abs(car.rpm - m.engine().targetIdle) < 90, car.rpm.toFixed(0));

console.log('drive');
check('no gear below neutral', car.shiftBy(-1) === 'end');
car.shiftBy(1);
drive(1500);
check('first gear at a standstill keeps idling', car.gear === 1 && car.rpm > 600 && car.v < 0.5, `${car.rpm.toFixed(0)} rpm, ${car.mph.toFixed(1)} mph`);
for (const pedal of [0.15, 0.83]) {
  let lockMph = null, maxSlip = 0;
  car.gasPedal = pedal;
  drive(1500, () => {
    const gap = Math.abs(car.rpm - car.gearRpm(1));
    if (lockMph === null && gap < 2) lockMph = car.mph;
    if (lockMph !== null) maxSlip = Math.max(maxSlip, gap);
  });
  check(`first gear locks at 8-12 mph with ${pedal * 100}% gas`, lockMph >= 8 && lockMph <= 12 && maxSlip < 2 && car.clutch === 1, `${lockMph?.toFixed(1)} mph`);
  car.gasPedal = 0; car.brakePedal = 1; drive(2000);
  car.brakePedal = 0; drive(1000);
  check('ready to launch again without stalling', car.v === 0 && car.running && car.clutch === 0);
}
const t0 = m.ms;
let t60 = null, minRpm = 1e9, lockedAt = null, slip = 0;
car.gasPedal = 1;
drive(14000, () => {
  minRpm = Math.min(minRpm, car.rpm);
  if (car.gear === 1 && !car.shift) {
    const gap = Math.abs(car.rpm - car.gearRpm(1));
    if (lockedAt === null && gap < 2) lockedAt = car.mph;
    if (lockedAt !== null) slip = Math.max(slip, gap);
  }
  if (car.gear < 4 && !car.shift && car.rpm > 5700) car.shiftBy(1);
  if (t60 === null && car.mph >= 60) t60 = (m.ms - t0) / 1000;
});
check('clutch locks early in first, then revs follow road speed', lockedAt >= 8 && lockedAt <= 12 && slip < 2, `locked at ${lockedAt?.toFixed(1)} mph, then within ${slip.toFixed(1)} rpm`);
check('0-60 mph like the real car (4-6 s)', t60 > 3.8 && t60 < 6, t60?.toFixed(2) + ' s');
check('shifts up to fourth', car.gear === 4 && minRpm > 600, `min ${minRpm.toFixed(0)} rpm, ${car.mph.toFixed(0)} mph`);
check('firmware sees the road speed', Math.abs(m.engine().vss / 2 - car.mph) < 3, `${m.engine().vss / 2} mph`);
{
  const results = [];
  for (let i = 0; i < 3; i++) { results.push(car.shiftBy(-1)); drive(600); }
  check('a downshift that would over-rev is refused', results.includes('overrev') && car.gear > 1 && car.gearRpm(car.gear - 1) > CAR.redline, `${results.join(' ')}, stays in ${car.gear}`);
}

console.log('overrun and stop');
car.gasPedal = 0;
{
  let decel = false, noFuel = false;
  drive(2500, () => { decel ||= m.engine().fuelCut.decel; noFuel ||= car.fuel < 0.05; });
  check('decel fuel cut on the overrun', decel && noFuel, `decel ${decel}, fuel ${car.fuel.toFixed(2)}`);
}
car.brakePedal = 1;
drive(6000);
check('brakes to a stop without stalling', car.v === 0 && car.rpm > 550, `${car.mph.toFixed(1)} mph, ${car.rpm.toFixed(0)} rpm in gear ${car.gear}`);
check('no fault codes from driving', m.storedCodes().length === 0, m.storedCodes().map((c) => c.toString(16)).join(' '));
check('no machine faults', m.faults.length === 0, m.faults.map((f) => f.kind).join(' '));
car.stop(m);
drive(4000);
check('key off stops the engine', car.rpm < 20, car.rpm.toFixed(0));
car.start(m);
drive(4000);
check('restarts', car.running, car.rpm.toFixed(0));

console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
