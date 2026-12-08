import { describe, expect, it } from 'vitest';
import { desktopModeFix, setSizePref, sizePref } from './pageSize';

describe('desktopModeFix', () => {
  it('scales a phone in Desktop site mode back up', () => expect(desktopModeFix(980, 412, true)).toBe(2.38));
  it('leaves a normal phone alone', () => expect(desktopModeFix(412, 412, true)).toBe(1));
  it('leaves computers alone', () => {
    expect(desktopModeFix(1920, 1920, false)).toBe(1);
    expect(desktopModeFix(1400, 1280, true)).toBe(1); // touch laptop
  });
});

describe('size choice', () => {
  it('remembers a choice and ignores rubbish', () => {
    expect(sizePref()).toBe(1);
    setSizePref(1.15);
    expect(sizePref()).toBe(1.15);
    localStorage.setItem('ovie-size', '7');
    expect(sizePref()).toBe(1);
  });
});
