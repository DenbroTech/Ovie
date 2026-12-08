import { describe, expect, it } from 'vitest';
import { googleVoiceUrl, voiceChunks } from './voice';

describe('voiceChunks', () => {
  it('keeps short text whole', () => expect(voiceChunks('Hola, ¿cómo estás?')).toEqual(['Hola, ¿cómo estás?']));
  it('splits long text at sentence ends, every piece short enough', () => {
    const text = 'This is the first sentence of quite a long story. '.repeat(10);
    const parts = voiceChunks(text);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every((p) => p.length <= 190)).toBe(true);
    expect(parts.join(' ').replace(/\s+/g, ' ')).toBe(text.trim().replace(/\s+/g, ' '));
    expect(parts[0].endsWith('.')).toBe(true);
  });
  it('copes with text with no spaces', () => {
    const parts = voiceChunks('x'.repeat(400));
    expect(parts.join('')).toBe('x'.repeat(400));
  });
});

it('builds the voice address', () => {
  expect(googleVoiceUrl('dos cafés', 'es')).toBe('https://translate.google.com/translate_tts?ie=UTF-8&client=tw-ob&tl=es&q=dos%20caf%C3%A9s');
});
