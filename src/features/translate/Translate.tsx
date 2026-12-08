import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeftRight, Mic, Volume2, Send } from 'lucide-react';
import { Screen } from '../../components/Screen';
import { LANGS, langOf, translateText } from '../../lib/translate';
import { say, stopSaying } from '../../lib/voice';

// The translator: one flag button per language. Tap a flag, talk in that language; when you pause, Ovie
// translates it and says it out loud in the other language. Back and forth as often as you like.
// Nothing gets cut off: tapping a flag while a translation is being read out waits for it to finish
// before listening, and tapping the other flag while listening keeps what was heard so far.
// Listening uses the browser's own speech service (Chrome), through whatever microphone the phone is
// using (a Bluetooth headset's when connected); speech goes to whatever is playing sound.

type Side = 'mine' | 'theirs';
type MicState = 'unknown' | 'prompt' | 'granted' | 'denied' | 'none';
interface Line { id: number; side: Side; heard: string; said: string; toLang: string; failed?: boolean }

interface Rec {
  lang: string; continuous: boolean; interimResults: boolean; maxAlternatives: number;
  start(): void; stop(): void; abort(): void;
  onresult: ((e: { resultIndex: number; results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
}
type RecCtor = new () => Rec;

const recCtor = (): RecCtor | undefined => {
  const w = window as unknown as { SpeechRecognition?: RecCtor; webkitSpeechRecognition?: RecCtor };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition;
};
const PREFS = 'ovie-translate';
interface Prefs { mine: string; theirs: string; slow: boolean; natural: boolean }

function loadPrefs(): Prefs {
  const fallback: Prefs = { mine: 'en', theirs: 'es', slow: false, natural: true };
  try {
    const p = { ...fallback, ...JSON.parse(localStorage.getItem(PREFS) ?? '{}') };
    return { mine: p.mine, theirs: p.theirs, slow: !!p.slow, natural: p.natural !== false };
  } catch { return fallback; }
}

const ERRORS: Record<string, string> = {
  'not-allowed': 'Ovie isn’t allowed to use the microphone yet.',
  'service-not-allowed': 'This browser won’t let Ovie listen. Use Chrome.',
  'audio-capture': 'No microphone found. Connect the headset or check the phone’s microphone.',
  network: 'Listening needs the internet, and this browser couldn’t reach its speech service. Use Chrome.',
  'language-not-supported': 'This browser can’t listen in that language.',
};

export function TranslateScreen() {
  const [prefs, setPrefs] = useState(loadPrefs);
  const [lines, setLines] = useState<Line[]>([]);
  const [listening, setListening] = useState<Side | null>(null);
  const [next, setNext] = useState<Side | null>(null); // tapped while busy: listen once it's free
  const [busy, setBusy] = useState(0); // lines being translated or read out
  const [interim, setInterim] = useState('');
  const [error, setError] = useState('');
  const [typed, setTyped] = useState('');
  const [mic, setMic] = useState<MicState>('unknown');
  // Brave has the browser's listening switched off inside, so it never hears anything.
  const brave = typeof navigator !== 'undefined' && 'brave' in navigator;
  const canListen = !!recCtor() && !brave;

  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;
  const idRef = useRef(0);
  const listRef = useRef<HTMLDivElement>(null);
  const recRef = useRef<Rec | null>(null);
  const listeningRef = useRef<Side | null>(null);
  const nextRef = useRef<Side | null>(null);
  const busyRef = useRef(0);
  const voiceRef = useRef<Promise<void>>(Promise.resolve()); // read-outs, one after another
  const aliveRef = useRef(true);

  useEffect(() => { try { localStorage.setItem(PREFS, JSON.stringify(prefs)); } catch { /* fine */ } }, [prefs]);
  useEffect(() => { listRef.current?.scrollTo({ top: listRef.current.scrollHeight, behavior: 'smooth' }); }, [lines, interim]);

  // Is the microphone allowed already? Keep watching in case it changes.
  useEffect(() => {
    let st: PermissionStatus | undefined;
    const update = () => st && setMic(st.state as MicState);
    navigator.permissions?.query({ name: 'microphone' as PermissionName })
      .then((s) => { st = s; update(); s.addEventListener?.('change', update); })
      .catch(() => { /* this browser can't say; the button still works */ });
    return () => st?.removeEventListener?.('change', update);
  }, []);

  const setQueued = (s: Side | null) => { nextRef.current = s; setNext(s); };
  const changeBusy = (by: number) => { busyRef.current += by; setBusy(busyRef.current); };

  /** Queue a read-out after any already playing, so nothing gets cut off. */
  const readOut = useCallback((text: string, code: string) => {
    const l = langOf(code);
    const p = prefsRef.current;
    const run = voiceRef.current.then(() => (aliveRef.current ? say(text, l.voice ?? l.code, l.speech, { slow: p.slow, natural: p.natural }) : undefined));
    voiceRef.current = run.catch(() => undefined);
    return voiceRef.current;
  }, []);

  // Defined below; a ref lets the finishing steps start the next listen without a dependency loop.
  const listenRef = useRef<(s: Side) => void>(() => undefined);

  /** Once nothing is being heard, translated or read out, start the listen someone tapped for. */
  const startQueued = useCallback(() => {
    const s = nextRef.current;
    if (!s || listeningRef.current || busyRef.current > 0 || !aliveRef.current) return;
    setQueued(null);
    listenRef.current(s);
  }, []);

  /** Translate a line, show it and read it out (after anything already being read). */
  const handle = useCallback(async (s: Side, heard: string) => {
    const p = prefsRef.current;
    const from = s === 'mine' ? p.mine : p.theirs;
    const to = s === 'mine' ? p.theirs : p.mine;
    const id = ++idRef.current;
    changeBusy(1);
    setLines((ls) => [...ls, { id, side: s, heard, said: '', toLang: to }].slice(-60));
    try {
      const said = await translateText(heard, from, to);
      setLines((ls) => ls.map((l) => (l.id === id ? { ...l, said } : l)));
      await readOut(said, to);
    } catch {
      setLines((ls) => ls.map((l) => (l.id === id ? { ...l, failed: true } : l)));
      setError('Couldn’t translate that. Translating needs the internet.');
    } finally {
      changeBusy(-1);
      startQueued();
    }
  }, [readOut, startQueued]);

  const listen = useCallback((s: Side) => {
    const Ctor = recCtor();
    if (!Ctor) return;
    setError('');
    setInterim('');
    listeningRef.current = s;
    setListening(s);
    const p = prefsRef.current;
    const rec = new Ctor();
    recRef.current = rec;
    rec.lang = langOf(s === 'mine' ? p.mine : p.theirs).speech;
    rec.continuous = false; // ends when the speaker pauses
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    let final = '';
    rec.onresult = (e) => {
      let live = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal) final += r[0].transcript; else live += r[0].transcript;
      }
      setInterim((final + live).trim());
    };
    rec.onerror = (e) => {
      if (e.error === 'no-speech' || e.error === 'aborted') return;
      if (e.error === 'not-allowed') setMic('denied');
      setQueued(null);
      setError(ERRORS[e.error] ?? `The microphone stopped (${e.error}).`);
    };
    rec.onend = () => {
      if (recRef.current === rec) recRef.current = null;
      if (listeningRef.current === s) { listeningRef.current = null; setListening(null); }
      setInterim('');
      const text = final.trim();
      if (text) void handle(s, text);
      else startQueued();
    };
    try { rec.start(); } catch { setError('The microphone is busy. Try again.'); listeningRef.current = null; setListening(null); }
  }, [handle, startQueued]);
  listenRef.current = listen;

  /** A flag was tapped. */
  const tap = (s: Side) => {
    if (listeningRef.current === s) { setQueued(null); recRef.current?.stop(); return; } // done talking: translate what was heard
    if (nextRef.current === s) { setQueued(null); return; } // changed their mind
    if (listeningRef.current) { setQueued(s); recRef.current?.stop(); return; } // keep what was heard, then switch
    if (busyRef.current > 0) { setQueued(s); return; } // let the read-out finish first
    listen(s);
  };

  // Leaving the screen: stop listening and talking.
  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; try { recRef.current?.abort(); } catch { /* fine */ } stopSaying(); };
  }, []);

  const stopEverything = () => {
    setQueued(null);
    try { recRef.current?.abort(); } catch { /* fine */ }
    recRef.current = null;
    listeningRef.current = null;
    setListening(null);
    setInterim('');
  };
  const swap = () => { stopEverything(); setPrefs((p) => ({ ...p, mine: p.theirs, theirs: p.mine })); };

  const allowMic = async () => {
    setError('');
    if (!navigator.mediaDevices?.getUserMedia) { setMic('denied'); return; }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach((t) => t.stop());
      setMic('granted');
    } catch (e) {
      setMic((e as { name?: string })?.name === 'NotFoundError' ? 'none' : 'denied');
    }
  };

  const sendTyped = () => {
    const text = typed.trim();
    if (!text) return;
    setTyped('');
    void handle('mine', text);
  };

  const mine = langOf(prefs.mine);
  const theirs = langOf(prefs.theirs);
  const langFor = (s: Side) => (s === 'mine' ? mine : theirs);
  const statusText = listening ? `Listening in ${langFor(listening).name}… tap the flag again when done`
    : next ? `Will listen in ${langFor(next).name} as soon as this is read out`
    : busy > 0 ? 'Translating and reading out…'
    : 'Tap a flag, then talk in that language.';

  const flagButton = (s: Side) => {
    const l = langFor(s);
    const on = listening === s;
    const waiting = next === s;
    return (
      <button type="button" className={`tr-flag${on ? ' on' : ''}${waiting ? ' next' : ''}`} onClick={() => tap(s)} disabled={!canListen}
        aria-pressed={on} aria-label={`Talk in ${l.name}`}>
        <span className="tr-flag-icon" aria-hidden="true">{l.flag}</span>
        <span className="tr-flag-lang">{l.label}</span>
        <span className="tr-flag-sub">{on ? <><Mic size={14} /> Listening…</> : waiting ? 'Next' : 'Tap to talk'}</span>
      </button>
    );
  };

  return (
    <Screen title="Translate" sheep={busy > 0 ? 'thinking' : 'happy'}>
      <div className="tr">
        <div className="tr-langs">
          <select aria-label="First language" value={prefs.mine} onChange={(e) => { stopEverything(); setPrefs((p) => ({ ...p, mine: e.target.value })); }}>
            {LANGS.map((l) => <option key={l.code} value={l.code}>{l.flag} {l.name}</option>)}
          </select>
          <button type="button" className="btn btn-ghost btn-icon" onClick={swap} aria-label="Swap languages"><ArrowLeftRight size={24} /></button>
          <select aria-label="Second language" value={prefs.theirs} onChange={(e) => { stopEverything(); setPrefs((p) => ({ ...p, theirs: e.target.value })); }}>
            {LANGS.map((l) => <option key={l.code} value={l.code}>{l.flag} {l.name}</option>)}
          </select>
        </div>

        {brave && (
          <div className="tr-mic denied">
            <p><b>Brave can’t listen.</b> Brave has switched off the part of the browser that turns speech into words. Open Ovie from Chrome to talk; typing still works here.</p>
          </div>
        )}
        {!canListen && !brave && <p className="tr-note">This browser can’t listen. Open Ovie in Chrome to talk; you can still type below.</p>}
        {error && <p className="tr-note tr-error" role="alert">{error}</p>}
        {canListen && mic !== 'granted' && <MicHelp state={mic} onAllow={allowMic} />}

        <div className="tr-lines" ref={listRef} aria-live="polite">
          {lines.length === 0 && !interim && (
            <p className="tr-empty">Tap your flag and talk; when you pause, Ovie says it in the other language. Then the other person taps theirs. Connect a Bluetooth headset first if you’re using one.</p>
          )}
          {lines.map((l) => (
            <div key={l.id} className={`tr-line ${l.side}`}>
              <div className="tr-heard">{l.heard}</div>
              <div className="tr-said">
                {l.failed ? <em>Couldn’t translate</em> : l.said || <em>…</em>}
                {l.said && (
                  <button type="button" className="btn btn-ghost btn-icon tr-again" aria-label="Say it again" onClick={() => void readOut(l.said, l.toLang)}>
                    <Volume2 size={20} />
                  </button>
                )}
              </div>
            </div>
          ))}
          {interim && <div className={`tr-line ${listening ?? 'mine'} live`}><div className="tr-heard">{interim}</div></div>}
        </div>

        <p className={`tr-status${listening ? ' listening' : ''}`}>{statusText}</p>

        <div className="tr-talks">
          {flagButton('mine')}
          {flagButton('theirs')}
        </div>

        <div className="tr-opts">
          <label><input type="checkbox" checked={prefs.slow} onChange={(e) => setPrefs((p) => ({ ...p, slow: e.target.checked }))} /> Speak slowly</label>
          <label><input type="checkbox" checked={prefs.natural} onChange={(e) => setPrefs((p) => ({ ...p, natural: e.target.checked }))} /> Natural voice</label>
        </div>

        <form className="tr-type" onSubmit={(e) => { e.preventDefault(); sendTyped(); }}>
          <input value={typed} onChange={(e) => setTyped(e.target.value)} placeholder={`Type in ${mine.name}…`} aria-label="Type something to translate" />
          <button type="submit" className="btn btn-primary btn-icon" aria-label="Translate" disabled={!typed.trim()}><Send size={20} /></button>
        </form>
      </div>
    </Screen>
  );
}

function MicHelp({ state, onAllow }: { state: MicState; onAllow: () => void }) {
  if (state === 'none') return <p className="tr-note tr-error">No microphone found. Connect the headset or check the phone’s microphone, then tap a language.</p>;
  if (state !== 'denied') {
    return (
      <div className="tr-mic">
        <button type="button" className="btn btn-primary" onClick={onAllow}><Mic size={20} /> Allow microphone</button>
        <span>Tap it, then choose <b>Allow</b> when the phone asks.</span>
      </div>
    );
  }
  const iphone = /iPhone|iPad|iPod/i.test(navigator.userAgent);
  return (
    <div className="tr-mic denied">
      <p><b>The phone has blocked the microphone for Ovie.</b> Only the phone’s settings can undo that; Ovie isn’t allowed to change it itself. Then come back and tap the button.</p>
      {iphone ? (
        <ol>
          <li>Open the <b>Settings</b> app.</li>
          <li>Go to <b>Apps</b> → <b>Safari</b> (older iPhones: just <b>Safari</b>).</li>
          <li>Tap <b>Microphone</b> and choose <b>Allow</b> (or <b>Ask</b>).</li>
          <li>Also check <b>Settings → Siri</b> is switched on: iPhones need it to understand speech.</li>
        </ol>
      ) : (
        <ol>
          <li>Open the <b>Chrome</b> app (not Ovie).</li>
          <li>Tap <b>⋮</b> (top right) → <b>Settings</b> → <b>Site settings</b> → <b>Microphone</b>.</li>
          <li>Under <b>Blocked</b>, tap <b>denbrotech.github.io</b> and choose <b>Allow</b>.</li>
          <li>Also check: phone <b>Settings</b> → <b>Apps</b> → <b>Chrome</b> → <b>Permissions</b> → <b>Microphone</b> is allowed.</li>
        </ol>
      )}
      <button type="button" className="btn btn-primary" onClick={onAllow}><Mic size={20} /> Try again</button>
    </div>
  );
}
