// The translator's helpers: which languages, how to translate a line of text, and which voice speaks it.
// Translation uses Google's free web endpoint, with MyMemory as a back-up. Neither needs a key.

/** `voice` is the accent asked of Google's voice, when it differs from `code`. */
export interface Lang { code: string; speech: string; name: string; label: string; flag: string; voice?: string }

/** `code` is for translating, `speech` for listening and speaking. `label` is what the button says (in that language). */
export const LANGS: Lang[] = [
  { code: 'en', flag: '🇬🇧', speech: 'en-GB', voice: 'en-GB', name: 'English', label: 'English' },
  { code: 'es', flag: '🇨🇴', speech: 'es-CO', name: 'Spanish', label: 'Español' },
  { code: 'pt', flag: '🇧🇷', speech: 'pt-BR', name: 'Portuguese', label: 'Português' },
  { code: 'fr', flag: '🇫🇷', speech: 'fr-FR', name: 'French', label: 'Français' },
  { code: 'it', flag: '🇮🇹', speech: 'it-IT', name: 'Italian', label: 'Italiano' },
  { code: 'de', flag: '🇩🇪', speech: 'de-DE', name: 'German', label: 'Deutsch' },
  { code: 'zh-CN', flag: '🇨🇳', speech: 'zh-CN', name: 'Chinese', label: '中文' },
  { code: 'ja', flag: '🇯🇵', speech: 'ja-JP', name: 'Japanese', label: '日本語' },
];

export const langOf = (code: string): Lang => LANGS.find((l) => l.code === code) ?? LANGS[0];

/** Google's answer is nested lists: [[["Hello","Hola",…],["…","…"]], …]. Join the translated pieces. */
export function parseGoogle(data: unknown): string {
  if (!Array.isArray(data) || !Array.isArray(data[0])) return '';
  return (data[0] as unknown[])
    .map((part) => (Array.isArray(part) && typeof part[0] === 'string' ? part[0] : ''))
    .join('')
    .trim();
}

function withTimeout(ms: number): AbortSignal {
  const c = new AbortController();
  setTimeout(() => c.abort(), ms);
  return c.signal;
}

async function viaGoogle(text: string, from: string, to: string): Promise<string> {
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&dt=t&sl=${encodeURIComponent(from)}&tl=${encodeURIComponent(to)}&q=${encodeURIComponent(text)}`;
  const res = await fetch(url, { signal: withTimeout(8000) });
  if (!res.ok) throw new Error(`google ${res.status}`);
  const out = parseGoogle(await res.json());
  if (!out) throw new Error('google empty');
  return out;
}

async function viaMyMemory(text: string, from: string, to: string): Promise<string> {
  const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text)}&langpair=${encodeURIComponent(from)}|${encodeURIComponent(to)}`;
  const res = await fetch(url, { signal: withTimeout(10000) });
  if (!res.ok) throw new Error(`mymemory ${res.status}`);
  const data = (await res.json()) as { responseData?: { translatedText?: string }; responseStatus?: number };
  const out = data.responseData?.translatedText?.trim();
  if (!out || (data.responseStatus && data.responseStatus !== 200)) throw new Error('mymemory empty');
  return out;
}

/** Translate one line. Tries Google, then MyMemory; throws if both fail (usually: no internet). */
export async function translateText(text: string, from: string, to: string): Promise<string> {
  const clean = text.trim();
  if (!clean || from === to) return clean;
  try {
    return await viaGoogle(clean, from, to);
  } catch {
    return viaMyMemory(clean, from, to);
  }
}

/** The best voice for a language: exact accent first (es-CO), then any of that language (es-*), preferring natural/online voices. */
export function pickVoice<V extends { lang: string; name: string; localService?: boolean }>(voices: V[], speech: string): V | undefined {
  const norm = (s: string) => s.replace('_', '-').toLowerCase();
  const want = norm(speech);
  const base = want.split('-')[0];
  const score = (v: V) => {
    const l = norm(v.lang);
    let s = l === want ? 100 : l.split('-')[0] === base ? 50 : -1;
    if (s < 0) return s;
    if (/natural|neural|google|online|premium|enhanced/i.test(v.name)) s += 10;
    return s;
  };
  return voices
    .map((v) => ({ v, s: score(v) }))
    .filter((x) => x.s >= 0)
    .sort((a, b) => b.s - a.s)[0]?.v;
}
