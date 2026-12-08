// Says text out loud. Uses Google Translate's voice (much more natural than most phones' own),
// and falls back to the phone's voice if that can't play (no internet, blocked).
import { pickVoice } from './translate';

/** Google's voice takes up to about 200 characters at a time: split at sentence ends, then commas, then spaces. */
export function voiceChunks(text: string, max = 190): string[] {
  const out: string[] = [];
  let rest = text.trim();
  while (rest.length > max) {
    const part = rest.slice(0, max);
    const cut = Math.max(part.lastIndexOf('. '), part.lastIndexOf('? '), part.lastIndexOf('! '));
    const at = cut > 40 ? cut + 1 : Math.max(part.lastIndexOf(', ') + 1, part.lastIndexOf(' '));
    const end = at > 20 ? at : max;
    out.push(rest.slice(0, end).trim());
    rest = rest.slice(end).trim();
  }
  if (rest) out.push(rest);
  return out;
}

export function googleVoiceUrl(text: string, lang: string): string {
  return `https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=${encodeURIComponent(lang)}&q=${encodeURIComponent(text)}`;
}

function playUrl(url: string, rate: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const audio = new Audio();
    audio.preload = 'auto';
    let settled = false;
    const end = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(stuck);
      audio.onended = null;
      audio.onerror = null;
      if (current?.audio === audio) current = null;
      if (ok) resolve(); else reject(new Error('voice'));
    };
    const stuck = setTimeout(() => end(false), 30000);
    audio.onended = () => end(true);
    audio.onerror = () => end(false);
    current = { audio, cancel: () => { audio.pause(); end(true); } };
    audio.src = url;
    audio.playbackRate = rate;
    audio.play().catch(() => end(false));
  });
}

let current: { audio: HTMLAudioElement; cancel: () => void } | null = null;
let cancelled = 0; // bumps on every stop, so a sentence that's been stopped doesn't carry on with its next part
let googleWorks = true; // after one failure, go straight to the phone's voice for this visit

function phoneVoice(text: string, speech: string, rate: number): Promise<void> {
  return new Promise((resolve) => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window) || !text) return resolve();
    let u: SpeechSynthesisUtterance;
    try { speechSynthesis.cancel(); u = new SpeechSynthesisUtterance(text); } catch { return resolve(); }
    u.lang = speech;
    const v = pickVoice(speechSynthesis.getVoices(), speech);
    if (v) u.voice = v;
    u.rate = rate;
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    u.onend = finish;
    u.onerror = finish;
    setTimeout(finish, 2000 + text.length * 180);
    try { speechSynthesis.speak(u); } catch { finish(); }
  });
}

/** Say `text` in language `code` (e.g. 'es'); `speech` is the accent for the phone's voice (e.g. 'es-CO'). */
export async function say(text: string, code: string, speech: string, opts: { slow?: boolean; natural?: boolean } = {}): Promise<void> {
  stopSaying();
  if (!text) return;
  const mine = cancelled;
  if (opts.natural !== false && googleWorks) {
    try {
      for (const part of voiceChunks(text)) {
        if (cancelled !== mine) return;
        await playUrl(googleVoiceUrl(part, code), opts.slow ? 0.85 : 1);
      }
      return;
    } catch {
      googleWorks = false;
    }
  }
  await phoneVoice(text, speech, opts.slow ? 0.8 : 1);
}

export function stopSaying() {
  cancelled++;
  current?.cancel();
  if (typeof window !== 'undefined' && 'speechSynthesis' in window) { try { speechSynthesis.cancel(); } catch { /* fine */ } }
}
