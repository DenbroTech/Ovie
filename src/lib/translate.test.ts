import { afterEach, describe, expect, it, vi } from 'vitest';
import { langOf, parseGoogle, pickVoice, translateText } from './translate';

describe('parseGoogle', () => {
  it('joins the translated pieces', () => {
    expect(parseGoogle([[['Hello love, ', 'Hola amor, '], ['how are you?', '¿cómo estás?']], null, 'es'])).toBe('Hello love, how are you?');
  });
  it('copes with rubbish', () => {
    expect(parseGoogle(null)).toBe('');
    expect(parseGoogle({})).toBe('');
  });
});

describe('pickVoice', () => {
  const voices = [
    { lang: 'en-US', name: 'Samantha' },
    { lang: 'es-ES', name: 'Monica' },
    { lang: 'es-MX', name: 'Google español' },
    { lang: 'es_CO', name: 'Colombia' },
  ];
  it('prefers the exact accent', () => expect(pickVoice(voices, 'es-CO')?.name).toBe('Colombia'));
  it('falls back to the same language, best voice first', () => expect(pickVoice(voices.slice(0, 3), 'es-CO')?.name).toBe('Google español'));
  it('gives nothing for a missing language', () => expect(pickVoice(voices, 'ja-JP')).toBeUndefined());
});

describe('translateText', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('uses Google first', async () => {
    const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => [[['Hello', 'Hola']]] });
    vi.stubGlobal('fetch', fetch);
    expect(await translateText('Hola', 'es', 'en')).toBe('Hello');
    expect(fetch.mock.calls[0][0]).toContain('translate.googleapis.com');
  });
  it('falls back to MyMemory', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 429 })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ responseStatus: 200, responseData: { translatedText: 'Hello' } }) });
    vi.stubGlobal('fetch', fetch);
    expect(await translateText('Hola', 'es', 'en')).toBe('Hello');
    expect(fetch.mock.calls[1][0]).toContain('mymemory');
  });
  it('does nothing for empty text or the same language', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    expect(await translateText('  ', 'es', 'en')).toBe('');
    expect(await translateText('Hi', 'en', 'en')).toBe('Hi');
    expect(fetch).not.toHaveBeenCalled();
  });
  it('knows its languages', () => {
    expect(langOf('es').speech).toBe('es-CO');
    expect(langOf('en').speech).toBe('en-GB');
  });
});
