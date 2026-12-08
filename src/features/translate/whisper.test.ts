import { describe, expect, it } from 'vitest';
import { isJunk } from './whisper';

describe('isJunk', () => {
  it('drops what the model imagines in silence', () => {
    for (const t of ['', ' . ', '[Music]', '(aplausos)', 'Subtítulos realizados por la comunidad de Amara.org', 'Thanks for watching!', 'faud '.repeat(20)]) expect(isJunk(t)).toBe(true);
  });
  it('keeps real talk, even short', () => {
    for (const t of ['Gracias.', 'Thank you', 'Sí', '¿Dónde está el baño?', 'no no no, I said no, not that one, the other one please']) expect(isJunk(t)).toBe(false);
  });
});
