// Hears when someone starts and stops talking, and hands each sentence over as 16 kHz audio.

export const RATE = 16000;

export interface GateOptions { frameMs: number; minLevel: number; startFrames: number; endMs: number; minSpeechMs: number; maxMs: number }
export const GATE: GateOptions = { frameMs: 64, minLevel: 0.012, startFrames: 2, endMs: 800, minSpeechMs: 350, maxMs: 20000 };

/** Decides, frame by frame, when talking starts and ends, from how loud each frame is.
 *  It learns the room's background noise, so a noisy café needs a louder voice than a quiet room. */
export class SpeechGate {
  private floor = 0.004;
  private loudRun = 0;
  private quietRun = 0;
  private speechFrames = 0;
  private frames = 0;
  talking = false;
  constructor(private o: GateOptions = GATE) {}

  level() { return Math.max(this.o.minLevel, this.floor * 3); }

  /** 'start' when talking begins, 'end' when a sentence is finished, 'drop' when it was only a noise. */
  push(rms: number): 'start' | 'end' | 'drop' | null {
    const loud = rms > this.level();
    // Background noise: drops quickly in quiet gaps, creeps up slowly, so a steady hum stops counting as talk.
    this.floor = rms < this.floor ? this.floor * 0.9 + rms * 0.1 : Math.min(rms, this.floor * 1.02);
    if (!this.talking) {
      this.loudRun = loud ? this.loudRun + 1 : 0;
      if (this.loudRun >= this.o.startFrames) {
        this.talking = true;
        this.speechFrames = this.loudRun;
        this.frames = this.loudRun;
        this.quietRun = 0;
        return 'start';
      }
      return null;
    }
    this.frames++;
    if (loud) { this.speechFrames++; this.quietRun = 0; } else this.quietRun++;
    const done = this.quietRun * this.o.frameMs >= this.o.endMs || this.frames * this.o.frameMs >= this.o.maxMs;
    if (!done) return null;
    this.talking = false;
    this.loudRun = 0;
    return this.speechFrames * this.o.frameMs >= this.o.minSpeechMs ? 'end' : 'drop';
  }

  reset() { this.talking = false; this.loudRun = 0; this.quietRun = 0; this.speechFrames = 0; this.frames = 0; }
}

export function rms(buf: Float32Array): number {
  let s = 0;
  for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i];
  return Math.sqrt(s / (buf.length || 1));
}

/** Turns the microphone's rate (often 48 kHz) into the 16 kHz the speech model wants, by averaging. */
export function downsample(input: Float32Array, from: number, to = RATE): Float32Array {
  if (from === to) return input.slice();
  const ratio = from / to;
  const out = new Float32Array(Math.floor(input.length / ratio));
  for (let i = 0; i < out.length; i++) {
    const a = Math.floor(i * ratio);
    const b = Math.min(input.length, Math.floor((i + 1) * ratio));
    let s = 0;
    for (let j = a; j < b; j++) s += input[j];
    out[i] = s / Math.max(1, b - a);
  }
  return out;
}

function join(parts: Float32Array[]): Float32Array {
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

export interface Listener { stop(): void; pause(on: boolean): void }

/** Opens the microphone (the Bluetooth headset's when one is connected) and calls `onSentence`
 *  with each sentence. `onTalking` says when someone starts or stops. */
export async function startListening(onSentence: (audio: Float32Array) => void, onTalking: (on: boolean) => void): Promise<Listener> {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
  const ctx = new AudioContext();
  if (ctx.state === 'suspended') await ctx.resume().catch(() => undefined);
  const source = ctx.createMediaStreamSource(stream);
  const frame = Math.round((ctx.sampleRate * GATE.frameMs) / 1000);
  const node = ctx.createScriptProcessor(frame <= 1024 ? 1024 : frame <= 2048 ? 2048 : 4096, 1, 1);
  const gate = new SpeechGate({ ...GATE, frameMs: (node.bufferSize / ctx.sampleRate) * 1000 });
  const before: Float32Array[] = []; // a little audio from just before talking started, so the first word isn't cut
  let speech: Float32Array[] = [];
  let paused = false;

  node.onaudioprocess = (ev) => {
    if (paused) return;
    const chunk = downsample(ev.inputBuffer.getChannelData(0), ctx.sampleRate);
    const said = gate.push(rms(chunk));
    if (gate.talking || said === 'end' || said === 'drop') speech.push(chunk);
    else { before.push(chunk); if (before.length > 5) before.shift(); }
    if (said === 'start') { speech = [...before, ...speech]; before.length = 0; onTalking(true); }
    if (said === 'end' || said === 'drop') {
      const audio = join(speech);
      speech = [];
      onTalking(false);
      if (said === 'end') onSentence(audio);
    }
  };
  source.connect(node);
  node.connect(ctx.destination); // needed for the processor to run; it outputs silence

  return {
    pause(on) {
      paused = on;
      if (on) { gate.reset(); speech = []; before.length = 0; }
    },
    stop() {
      node.onaudioprocess = null;
      try { source.disconnect(); node.disconnect(); } catch { /* already */ }
      stream.getTracks().forEach((t) => t.stop());
      void ctx.close().catch(() => undefined);
    },
  };
}
