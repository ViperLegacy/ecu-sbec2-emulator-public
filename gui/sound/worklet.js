// AudioWorklet wrapper around engine_sound.js. Messages in: {rpm, throttle, map, fuel, cranking, gear, shifting}, {mic}, {fade}.
import { EngineSound, Studio, RATE } from './engine_sound.js';

class EngineProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.studio = new Studio(new EngineSound());
    this.port.onmessage = ({ data }) => {
      if (data.mic) this.studio.mic = data.mic;
      if (data.fade !== undefined) this.studio.fadeTo = data.fade;
      if (data.rpm !== undefined) this.studio.e.set(data);
    };
    this.port.postMessage({ ready: true, rate: RATE });
  }
  process(_, [out]) {
    const L = out[0], R = out[1] ?? this.spare ?? (this.spare = new Float32Array(L.length));
    // nothing to hear: engine stopped or faded out
    const s = this.studio;
    if ((s.e.omegaTo < 1 && s.e.omega < 1) || (s.fadeTo === 0 && s.fade < 0.001)) { s.e.omega = s.e.omegaTo; return true; }
    s.render(L, R);
    if (out[1] === undefined) for (let i = 0; i < L.length; i++) L[i] = 0.5 * (L[i] + R[i]);
    return true;
  }
}
registerProcessor('viper-engine', EngineProcessor);
