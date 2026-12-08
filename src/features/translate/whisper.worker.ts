/// <reference lib="webworker" />
// Runs the speech model (Whisper) off the main thread, so the screen stays smooth.
// Messages in:  { type: 'load' } | { type: 'hear', id, audio: Float32Array (16 kHz mono), langs: string[] }
// Messages out: { type: 'progress', pct } | { type: 'ready' } | { type: 'heard', id, text, lang } | { type: 'error', id?, message }
import { AutoProcessor, AutoTokenizer, Tensor, WhisperForConditionalGeneration, env } from '@huggingface/transformers';

export const MODEL = 'onnx-community/whisper-base';
env.allowLocalModels = false;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const post = (m: unknown) => (self as unknown as Worker).postMessage(m);

let loading: Promise<{ processor: Any; tokenizer: Any; model: Any }> | null = null;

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
    const processor = await AutoProcessor.from_pretrained(MODEL, { progress_callback });
    const tokenizer = await AutoTokenizer.from_pretrained(MODEL, { progress_callback });
    const model = await WhisperForConditionalGeneration.from_pretrained(MODEL, { dtype: 'q8', device: 'wasm', progress_callback });
    return { processor, tokenizer, model };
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

self.onmessage = async (e: MessageEvent) => {
  const msg = e.data;
  try {
    if (msg.type === 'load') {
      await load();
      post({ type: 'ready' });
    } else if (msg.type === 'hear') {
      const { processor, tokenizer, model } = await load();
      const langs: string[] = msg.langs.map((l: string) => l.split('-')[0].toLowerCase());
      const { input_features } = await processor(msg.audio);
      // Listen once (the "encoder"), then use it twice: to tell the language, and to write the words.
      const { encoder_outputs } = await model._prepare_encoder_decoder_kwargs_for_generation({
        inputs_tensor: input_features,
        model_inputs: { input_features },
        model_input_name: 'input_features',
        generation_config: { guidance_scale: null },
      });
      const lang = langs.length > 1 ? await whichLanguage(model, encoder_outputs, langs) : langs[0];
      const ids = await model.generate({ inputs: input_features, encoder_outputs, language: lang, task: 'transcribe', max_new_tokens: 128 });
      const text = (tokenizer.batch_decode(ids, { skip_special_tokens: true })[0] ?? '').trim();
      post({ type: 'heard', id: msg.id, text, lang });
    }
  } catch (err) {
    post({ type: 'error', id: msg.id, message: err instanceof Error ? err.message : String(err) });
  }
};
