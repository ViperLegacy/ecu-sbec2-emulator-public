// Browser side of the V10 sound: audio context, worklet node and volume. Created on the first user gesture.
export class Sound {
  constructor() { this.volume = 0.8; this.state = 'off'; this.mic = 'outside'; }   // off | loading | on | failed
  async start() {
    if (this.ctx) { if (this.ctx.state === 'suspended') await this.ctx.resume(); return; }
    this.state = 'loading';
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      this.ctx = new Ctx({ sampleRate: 48000, latencyHint: 'interactive' });
      const resumed = this.ctx.resume();
      await this.ctx.audioWorklet.addModule(new URL('./worklet.js', import.meta.url));
      this.node = new AudioWorkletNode(this.ctx, 'viper-engine', { numberOfInputs: 0, outputChannelCount: [2] });
      this.node.onprocessorerror = () => { this.state = 'failed'; this.error = 'the sound processor stopped'; };
      this.gain = this.ctx.createGain(); this.gain.gain.value = this.volume;
      this.node.connect(this.gain).connect(this.ctx.destination);
      this.node.port.postMessage({ mic: this.mic, fade: 0 }); this.faded = 0;
      await resumed;
      this.state = 'on';
    } catch (e) { this.state = 'failed'; this.error = e.message; console.error('engine sound:', e); }
  }
  setVolume(v) { this.volume = v; this.gain?.gain.setTargetAtTime(v, this.ctx.currentTime, 0.02); }
  setMic(mic) { this.mic = mic; this.node?.port.postMessage({ mic }); }
  /** state: {rpm, throttle, map, fuel, cranking, gear, shifting}; audible false fades out. */
  update(state, audible) {
    if (this.state !== 'on') return;
    const fade = audible ? 1 : 0;
    if (fade !== this.faded) { this.faded = fade; this.node.port.postMessage({ fade }); }
    if (audible) this.node.port.postMessage(state);
  }
}
