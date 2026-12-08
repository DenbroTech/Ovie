import { describe, expect, it } from 'vitest';
import { SpeechGate, downsample, rms } from './listen';

const opts = { frameMs: 100, minLevel: 0.01, startFrames: 2, endMs: 500, minSpeechMs: 300, maxMs: 3000 };
const run = (gate: SpeechGate, levels: number[]) => levels.map((l) => gate.push(l)).filter(Boolean);

describe('SpeechGate', () => {
  it('finds a sentence: starts after two loud frames, ends after half a second of quiet', () => {
    const g = new SpeechGate(opts);
    expect(run(g, [0.002, 0.002, 0.1, 0.1, 0.1, 0.002, 0.002, 0.002, 0.002, 0.002])).toEqual(['start', 'end']);
  });
  it('drops a short knock', () => {
    const g = new SpeechGate(opts);
    expect(run(g, [0.002, 0.2, 0.2, 0.002, 0.002, 0.002, 0.002, 0.002])).toEqual(['start', 'drop']);
  });
  it('ignores a single loud frame', () => {
    expect(run(new SpeechGate(opts), [0.002, 0.2, 0.002, 0.002])).toEqual([]);
  });
  it('cuts a very long sentence', () => {
    expect(run(new SpeechGate(opts), Array(35).fill(0.1)).slice(0, 2)).toEqual(['start', 'end']);
  });
  it('gets used to a noisy room', () => {
    const g = new SpeechGate(opts);
    run(g, Array(100).fill(0.03));
    expect(g.level()).toBeGreaterThan(0.05);
    expect(g.talking).toBe(false);
  });
});

describe('audio helpers', () => {
  it('downsamples 48k to 16k by averaging', () => {
    expect(Array.from(downsample(new Float32Array([1, 1, 1, 0, 0, 0]), 48000))).toEqual([1, 0]);
  });
  it('measures loudness', () => {
    expect(rms(new Float32Array([0.5, -0.5]))).toBeCloseTo(0.5);
  });
});
