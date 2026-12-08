/// <reference lib="webworker" />
// Runs the speech model (Whisper) off the main thread, so the screen stays smooth.
// Messages in:  { type: 'load' } | { type: 'hear', id, audio: Float32Array (16 kHz mono), langs: string[] }
// Messages out: { type: 'progress', pct } | { type: 'ready' } | { type: 'heard', id, text, lang } | { type: 'error', id?, message }
import { AutoProcessor, AutoTokenizer, Tensor, WhisperForConditionalGeneration, env } from '@huggingface/transformers';

// Two set-ups, picked by what the phone can do:
// - a graphics chip Chrome can use (WebGPU): the more accurate "base" model, run there (fast; bigger download);
// - otherwise: the "tiny" model on the processor (slower to think, smaller download, a little less accurate).
const GPU_MODEL = 'onnx-community/whisper-base';
const CPU_MODEL = 'onnx-community/whisper-tiny';
env.allowLocalModels = false;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const post = (m: unknown) => (self as unknown as Worker).postMessage(m);

let loading: Promise<{ processor: Any; tokenizer: Any; model: Any; how: string }> | null = null;

async function gpu(): Promise<{ f16: boolean } | null> {
  try {
    const nav = navigator as unknown as { gpu?: { requestAdapter(): Promise<{ features: Set<string> } | null> } };
    const adapter = await nav.gpu?.requestAdapter();
    return adapter ? { f16: adapter.features.has('shader-f16') } : null;
  } catch { return null; }
}

function load() {
  loading ??= (async () => {
    const files: Record<string, { loaded: number; total: number }> = {};
    const progress_callback = (p: Any) => {
      if (p.status !== 'progress' || !p.total) return;
      files[p.file] = { loaded: p.loaded, total: p.total };
      const all = Object.values(files);
      const pct = Math.floor((100 * all.reduce((a, f) => a + f.loaded, 0)) / all.reduce((a, f) => a + f.total, 0));
      post({ type: 'progress', pct });
    };
    const g = await gpu();
    const name = g ? GPU_MODEL : CPU_MODEL;
    const processor = await AutoProcessor.from_pretrained(name, { progress_callback });
    const tokenizer = await AutoTokenizer.from_pretrained(name, { progress_callback });
    let model: Any;
    let how = 'processor (tiny)';
    if (g) {
      try {
        model = await WhisperForConditionalGeneration.from_pretrained(name, {
          device: 'webgpu',
          dtype: { encoder_model: g.f16 ? 'fp16' : 'fp32', decoder_model_merged: 'q4' },
          progress_callback,
        });
        how = `graphics chip (base, ${g.f16 ? 'fp16' : 'fp32'})`;
        await practise(processor, tokenizer, model, how);
      } catch {
        try { await model?.dispose?.(); } catch { /* fine */ }
        model = null; // the graphics chip wouldn't take it: use the processor set-up below
      }
    }
    if (!model) {
      const cpu = g ? await AutoProcessor.from_pretrained(CPU_MODEL, { progress_callback }) : processor;
      const cpuTok = g ? await AutoTokenizer.from_pretrained(CPU_MODEL, { progress_callback }) : tokenizer;
      model = await WhisperForConditionalGeneration.from_pretrained(CPU_MODEL, { dtype: 'q8', device: 'wasm', progress_callback });
      await practise(cpu, cpuTok, model, how);
      return { processor: cpu, tokenizer: cpuTok, model, how };
    }
    return { processor, tokenizer, model, how };
  })();
  loading.catch(() => { loading = null; }); // let a later try start again
  return loading;
}

/** Which of `langs` the model thinks is being spoken: compares its first guess for each language. */
async function whichLanguage(model: Any, encoder_outputs: Any, langs: string[]): Promise<string> {
  const gc = model.generation_config;
  const sot = gc.decoder_start_token_id;
  const out = await model({ encoder_outputs, decoder_input_ids: new Tensor('int64', BigInt64Array.from([BigInt(sot)]), [1, 1]) });
  const logits = out.logits.data as Float32Array;
  const vocab = out.logits.dims.at(-1) as number;
  const last = logits.length - vocab;
  let best = langs[0];
  let bestScore = -Infinity;
  for (const l of langs) {
    const id = gc.lang_to_id?.[`<|${l}|>`];
    if (id == null) continue;
    const score = logits[last + id];
    if (score > bestScore) { bestScore = score; best = l; }
  }
  return best;
}

/** A practice run on a second of near-silence. The first run is always slow (it sets things up), so do it
 *  while getting ready rather than on someone's first sentence; it also proves the set-up works. */
async function practise(processor: Any, tokenizer: Any, model: Any, how: string) {
  const t0 = performance.now();
  await transcribe(processor, tokenizer, model, new Float32Array(16000).map(() => (Math.random() - 0.5) * 0.001), ['en']);
  console.info('[translator] using', how, '- practice run', Math.round(performance.now() - t0), 'ms');
}

/** Writes down one sentence: listen once, then use that to tell the language and to write the words. */
async function transcribe(processor: Any, tokenizer: Any, model: Any, audio: Float32Array, langs: string[]) {
  const t0 = performance.now();
  const { input_features } = await processor(audio);
  const { encoder_outputs } = await model._prepare_encoder_decoder_kwargs_for_generation({
    inputs_tensor: input_features,
    model_inputs: { input_features },
    model_input_name: 'input_features',
    generation_config: { guidance_scale: null },
  });
  const t1 = performance.now();
  const lang = langs.length > 1 ? await whichLanguage(model, encoder_outputs, langs) : langs[0];
  const t2 = performance.now();
  // People say about 3–4 word pieces a second; allowing 8 a second stops the model rambling on noise.
  const seconds = audio.length / 16000;
  const ids = await model.generate({ inputs: input_features, encoder_outputs, language: lang, task: 'transcribe', max_new_tokens: Math.min(160, Math.ceil(seconds * 8) + 8) });
  const text = (tokenizer.batch_decode(ids, { skip_special_tokens: true })[0] ?? '').trim();
  const t3 = performance.now();
  return { text, lang, ms: { listen: Math.round(t1 - t0), language: Math.round(t2 - t1), write: Math.round(t3 - t2), seconds: Math.round(seconds * 10) / 10 } };
}

self.onmessage = async (e: MessageEvent) => {
  const msg = e.data;
  try {
    if (msg.type === 'load') {
      if (msg.host) { env.remoteHost = msg.host; env.remotePathTemplate = '{model}/'; } // testing only: a local copy of the model
      await load();
      post({ type: 'ready' });
    } else if (msg.type === 'hear') {
      const { processor, tokenizer, model } = await load();
      const langs: string[] = msg.langs.map((l: string) => l.split('-')[0].toLowerCase());
      const { text, lang, ms } = await transcribe(processor, tokenizer, model, msg.audio, langs);
      post({ type: 'heard', id: msg.id, text, lang, ms });
    }
  } catch (err) {
    post({ type: 'error', id: msg.id, message: err instanceof Error ? err.message : String(err) });
  }
};
