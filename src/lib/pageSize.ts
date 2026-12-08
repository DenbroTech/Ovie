// How big Ovie looks on this phone or computer. Two parts:
// 1. A fix for Chrome's "Desktop site" mode (or anything else that lays the page out wider than the
//    screen): the page is then drawn shrunk to fit, so Ovie scales itself back up to normal.
// 2. The person's own choice (Settings → This device → Size), kept on this device only.
// The wall screen has its own sizing (wallFit.ts) and doesn't use this.

const KEY = 'ovie-size';
export const SIZE_EVENT = 'ovie-size-changed';
export const SIZES = [
  { value: 0.9, label: 'Smaller' },
  { value: 1, label: 'Normal' },
  { value: 1.15, label: 'Bigger' },
  { value: 1.3, label: 'Biggest' },
] as const;

export function sizePref(): number {
  try {
    const n = Number(localStorage.getItem(KEY));
    return SIZES.some((s) => s.value === n) ? n : 1;
  } catch { return 1; }
}

export function setSizePref(n: number) {
  try { localStorage.setItem(KEY, String(n)); } catch { /* fine */ }
  window.dispatchEvent(new Event(SIZE_EVENT));
}

/** >1 when a small touch screen is being given a page laid out much wider than itself (Desktop site). */
export function desktopModeFix(pageWidth: number, screenWidth: number, touch: boolean): number {
  if (!touch || !screenWidth || screenWidth > 900) return 1;
  const ratio = pageWidth / screenWidth;
  return ratio > 1.3 ? Math.round(ratio * 100) / 100 : 1;
}

/** Applies the size to <html> and keeps it right as the window turns or the choice changes. Returns a cleanup. */
export function applyPageSize(root: HTMLElement): () => void {
  let fix = 1;
  const apply = () => {
    delete root.dataset.narrow;
    root.style.zoom = ''; // measure the page as the browser lays it out, without our own zoom
    const touch = (navigator.maxTouchPoints ?? 0) > 0;
    // Only re-check while unzoomed: our own zoom changes the measured width.
    fix = desktopModeFix(document.documentElement.clientWidth || window.innerWidth, window.screen?.width ?? 0, touch);
    const z = Math.round(fix * sizePref() * 100) / 100;
    if (z === 1) {
      root.style.removeProperty('--app-h');
      return;
    }
    root.style.zoom = String(z);
    const width = document.documentElement.clientWidth || window.innerWidth;
    if (width / z <= 520) root.dataset.narrow = '';
    root.style.setProperty('--app-h', `calc(100dvh / ${z})`);
  };
  apply();
  window.addEventListener('resize', apply);
  window.addEventListener('orientationchange', apply);
  window.addEventListener(SIZE_EVENT, apply);
  return () => {
    window.removeEventListener('resize', apply);
    window.removeEventListener('orientationchange', apply);
    window.removeEventListener(SIZE_EVENT, apply);
    root.style.zoom = '';
    delete root.dataset.narrow;
    root.style.removeProperty('--app-h');
  };
}
