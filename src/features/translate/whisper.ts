// Talks to the speech-model worker. The worker (and the model, once downloaded) is kept for the
// whole visit, so coming back to the translator is quick.

type Msg = { type: 'progress'; pct: number } | { type: 'ready' } | { type: 'heard'; id: number; text: string; lang: string; ms?: Record<string, number> } | { type: 'error'; id?: number; message: string };

/** How long one sentence may take before Ovie gives up on it. */
export const HEAR_TIMEOUT_MS = 45000;

let worker: Worker | null = null;
let ready: Promise<void> | null = null;
let onPct: ((n: number) => void) | null = null;
let nextId = 0;
const waiting = new Map<number, { resolve: (r: { text: string; lang: string }) => void; reject: (e: Error) => void }>();
let readyWaiters: { resolve: () => void; reject: (e: Error) => void } | null = null;

function getWorker(): Worker {
  if (worker) return worker;
  worker = new Worker(new URL('./whisper.worker.ts', import.meta.url), { type: 'module' });
  worker.onmessage = (e: MessageEvent<Msg>) => {
    const m = e.data;
    if (m.type === 'progress') onPct?.(m.pct);
    else if (m.type === 'ready') { readyWaiters?.resolve(); readyWaiters = null; }
    else if (m.type === 'heard') {
      if (m.ms) console.info('[translator] timings (ms)', m.ms);
      waiting.get(m.id)?.resolve({ text: m.text, lang: m.lang });
      waiting.delete(m.id);
    }
    else if (m.type === 'error') {
      if (m.id != null) { waiting.get(m.id)?.reject(new Error(m.message)); waiting.delete(m.id); }
      else { readyWaiters?.reject(new Error(m.message)); readyWaiters = null; ready = null; }
    }
  };
  // The worker can die (e.g. the phone runs out of memory): don't leave anyone waiting forever.
  worker.onerror = (e) => { e.preventDefault?.(); reset('The listening model stopped.'); };
  worker.onmessageerror = () => reset('The listening model stopped.');
  return worker;
}

/** Throws the worker away and fails everything waiting on it; the next use starts a fresh one. */
function reset(why: string) {
  worker?.terminate();
  worker = null;
  ready = null;
  readyWaiters?.reject(new Error(why));
  readyWaiters = null;
  for (const w of waiting.values()) w.reject(new Error(why));
  waiting.clear();
}

/** Downloads (first time) and starts the speech model. `progress` gets 0–100 while downloading. */
export function loadModel(progress?: (pct: number) => void): Promise<void> {
  onPct = progress ?? null;
  ready ??= new Promise<void>((resolve, reject) => {
    readyWaiters = { resolve, reject };
    let host: string | null = null;
    try { host = localStorage.getItem('ovie-model-host'); } catch { /* fine */ } // testing only
    getWorker().postMessage({ type: 'load', host });
  });
  ready.catch(() => { ready = null; });
  return ready;
}

/** Writes down one sentence of 16 kHz audio, and says which of `langs` it was in. */
export function hear(audio: Float32Array, langs: string[]): Promise<{ text: string; lang: string }> {
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reset('Took too long.'), HEAR_TIMEOUT_MS);
    waiting.set(id, {
      resolve: (r) => { clearTimeout(timer); resolve(r); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
    getWorker().postMessage({ type: 'hear', id, audio, langs }, [audio.buffer]);
  });
}

/** Things the speech model "hears" in noise or silence (it learnt them from subtitled videos). */
export function isJunk(text: string): boolean {
  const t = text.trim().toLowerCase();
  if (!t || /^[\s.,!?¿¡…-]*$/.test(t)) return true;
  if (/^[[(].*[\])]$/.test(t)) return true; // [Music], (applause)
  // The same word over and over ("you you you you…") is the model stuck on noise.
  const words = t.split(/\s+/);
  if (words.length >= 8 && new Set(words).size / words.length < 0.25) return true;
  return /amara\.org|subt[ií]tulos|thanks for watching|thank you for watching|suscr[ií]bete|gracias por ver/.test(t);
}
