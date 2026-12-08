import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeftRight, Mic, Square, Volume2, Send } from 'lucide-react';
import { Screen } from '../../components/Screen';
import { LANGS, langOf, pickVoice, translateText } from '../../lib/translate';

// The translator: listens through whatever microphone the phone is using (a Bluetooth headset when one is
// connected), translates what it heard, and says it out loud in the other language through whatever is
// playing sound (the headset again, or the speaker). It pauses listening while it talks so it doesn't
// translate itself.

type Side = 'mine' | 'theirs';
type MicState = 'unknown' | 'prompt' | 'granted' | 'denied' | 'none';
type Status = 'idle' | 'listening' | 'translating' | 'speaking';
interface Line { id: number; side: Side; heard: string; said: string; fromLang: string; toLang: string; failed?: boolean }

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

function loadPrefs(): { mine: string; theirs: string; keep: boolean; slow: boolean } {
  const fallback = { mine: 'en', theirs: 'es', keep: true, slow: false };
  try { return { ...fallback, ...JSON.parse(localStorage.getItem(PREFS) ?? '{}') }; } catch { return fallback; }
}

const ERRORS: Record<string, string> = {
  'not-allowed': 'Ovie isn’t allowed to use the microphone yet.',
  'service-not-allowed': 'This browser won’t let Ovie listen. Try Chrome on a phone.',
  'audio-capture': 'No microphone found. Connect the headset or check the phone’s microphone.',
  network: 'Listening needs the internet, and this browser couldn’t reach its speech service. Try Chrome on a phone.',
  'language-not-supported': 'This browser can’t listen in that language.',
};

export function TranslateScreen() {
  const [prefs, setPrefs] = useState(loadPrefs);
  const [lines, setLines] = useState<Line[]>([]);
  const [status, setStatus] = useState<Status>('idle');
  const [side, setSide] = useState<Side | null>(null);
  const [interim, setInterim] = useState('');
  const [error, setError] = useState('');
  const [typed, setTyped] = useState('');
  // Brave has the listening feature but switched off inside, so it never hears anything: say so up front.
  const brave = typeof navigator !== 'undefined' && 'brave' in navigator;
  const canListen = !!recCtor() && !brave;
  const canSpeak = typeof window !== 'undefined' && 'speechSynthesis' in window;
  const [mic, setMic] = useState<MicState>('unknown');

  // Ask the browser whether the microphone is already allowed, and keep watching in case it changes.
  useEffect(() => {
    let status: PermissionStatus | undefined;
    const update = () => status && setMic(status.state as MicState);
    navigator.permissions?.query({ name: 'microphone' as PermissionName })
      .then((st) => { status = st; update(); st.addEventListener?.('change', update); })
      .catch(() => { /* this browser can't say; the button still works */ });
    return () => status?.removeEventListener?.('change', update);
  }, []);

  const allowMic = async () => {
    setError('');
    if (!navigator.mediaDevices?.getUserMedia) { setMic('denied'); return; }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach((t) => t.stop());
      setMic('granted');
    } catch (e) {
      const name = (e as { name?: string })?.name;
      setMic(name === 'NotFoundError' ? 'none' : 'denied');
    }
  };

  const recRef = useRef<Rec | null>(null);
  const activeRef = useRef<Side | null>(null); // the side we're meant to be listening for (null = stopped)
  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;
  const idRef = useRef(0);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => { try { localStorage.setItem(PREFS, JSON.stringify(prefs)); } catch { /* fine */ } }, [prefs]);
  useEffect(() => { listRef.current?.scrollTo({ top: listRef.current.scrollHeight, behavior: 'smooth' }); }, [lines, interim]);

  // Voices load late in Chrome; asking once wakes them up.
  useEffect(() => {
    if (!canSpeak) return;
    speechSynthesis.getVoices();
    const wake = () => speechSynthesis.getVoices();
    speechSynthesis.addEventListener?.('voiceschanged', wake);
    return () => speechSynthesis.removeEventListener?.('voiceschanged', wake);
  }, [canSpeak]);

  const langsFor = (s: Side) => {
    const p = prefsRef.current;
    return s === 'mine' ? { from: langOf(p.mine), to: langOf(p.theirs) } : { from: langOf(p.theirs), to: langOf(p.mine) };
  };

  const speak = useCallback((text: string, speech: string) => new Promise<void>((resolve) => {
    if (!canSpeak || !text) return resolve();
    let u: SpeechSynthesisUtterance;
    try { speechSynthesis.cancel(); u = new SpeechSynthesisUtterance(text); } catch { return resolve(); }
    u.lang = speech;
    const voice = pickVoice(speechSynthesis.getVoices(), speech);
    if (voice) u.voice = voice;
    u.rate = prefsRef.current.slow ? 0.8 : 1;
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    u.onend = finish;
    u.onerror = finish;
    // Some phones never fire onend; don't get stuck.
    setTimeout(finish, 2000 + text.length * 180);
    try { speechSynthesis.speak(u); } catch { finish(); }
  }), [canSpeak]);

  const stop = useCallback(() => {
    activeRef.current = null;
    setSide(null);
    setStatus('idle');
    setInterim('');
    try { recRef.current?.abort(); } catch { /* already stopped */ }
    recRef.current = null;
    if (canSpeak) speechSynthesis.cancel();
  }, [canSpeak]);

  // Translate a line, show it and say it. Returns when it has been said.
  const handle = useCallback(async (s: Side, heard: string) => {
    const { from, to } = langsFor(s);
    const id = ++idRef.current;
    setLines((ls) => [...ls, { id, side: s, heard, said: '', fromLang: from.code, toLang: to.code }].slice(-40));
    setStatus('translating');
    try {
      const said = await translateText(heard, from.code, to.code);
      setLines((ls) => ls.map((l) => (l.id === id ? { ...l, said } : l)));
      setStatus('speaking');
      await speak(said, to.speech);
    } catch {
      setLines((ls) => ls.map((l) => (l.id === id ? { ...l, failed: true } : l)));
      setError('Couldn’t translate that. Translating needs the internet.');
    }
  }, [speak]);

  const listen = useCallback((s: Side) => {
    const Ctor = recCtor();
    if (!Ctor) return;
    try { recRef.current?.abort(); } catch { /* fine */ }
    if (canSpeak) speechSynthesis.cancel();
    activeRef.current = s;
    setSide(s);
    setError('');
    setInterim('');
    setStatus('listening');

    const rec = new Ctor();
    recRef.current = rec;
    rec.lang = langsFor(s).from.speech;
    rec.continuous = false; // ends at each pause, which is when we translate
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    let final = '';
    let fatal = false;
    rec.onresult = (e) => {
      let live = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        if (r.isFinal) final += r[0].transcript; else live += r[0].transcript;
      }
      setInterim((final + live).trim());
    };
    rec.onerror = (e) => {
      if (e.error === 'no-speech' || e.error === 'aborted') return; // quiet: just go round again
      fatal = true;
      if (e.error === 'not-allowed') setMic('denied');
      setError(ERRORS[e.error] ?? `The microphone stopped (${e.error}).`);
    };
    rec.onend = async () => {
      if (recRef.current !== rec) return; // replaced or stopped
      recRef.current = null;
      setInterim('');
      const text = final.trim();
      if (text) await handle(s, text);
      if (fatal || activeRef.current !== s) { if (activeRef.current === s) stop(); return; }
      if (prefsRef.current.keep || !text) listen(s); // keep going (or nothing heard yet: wait for speech)
      else stop();
    };
    try { rec.start(); } catch { setError('The microphone is busy. Try again.'); stop(); }
  }, [canSpeak, handle, stop]);

  useEffect(() => () => { activeRef.current = null; try { recRef.current?.abort(); } catch { /* fine */ } if (canSpeak) speechSynthesis.cancel(); }, [canSpeak]);

  const tap = (s: Side) => (side === s ? stop() : listen(s));
  const swap = () => { stop(); setPrefs((p) => ({ ...p, mine: p.theirs, theirs: p.mine })); };
  const sendTyped = async () => {
    const text = typed.trim();
    if (!text) return;
    setTyped('');
    const wasListening = activeRef.current;
    if (wasListening) stop();
    await handle('mine', text);
    setStatus('idle');
  };

  const mine = langOf(prefs.mine);
  const theirs = langOf(prefs.theirs);
  const statusText = status === 'listening' ? `Listening for ${langsFor(side ?? 'mine').from.name}…`
    : status === 'translating' ? 'Translating…'
    : status === 'speaking' ? 'Speaking…'
    : 'Tap a language, then talk.';

  const sideButton = (s: Side) => {
    const l = s === 'mine' ? mine : theirs;
    const on = side === s;
    return (
      <button type="button" className={`tr-talk${on ? ' on' : ''}${s === 'theirs' ? ' theirs' : ''}`} onClick={() => tap(s)} disabled={!canListen} aria-pressed={on}>
        {on ? <Square size={34} strokeWidth={2.5} /> : <Mic size={34} strokeWidth={2.5} />}
        <span className="tr-talk-lang">{l.label}</span>
        <span className="tr-talk-sub">{on ? 'Tap to stop' : s === 'mine' ? 'I’m speaking' : 'They’re speaking'}</span>
      </button>
    );
  };

  return (
    <Screen title="Translate" sheep={status === 'translating' ? 'thinking' : 'happy'}>
      <div className="tr">
        <div className="tr-langs">
          <select aria-label="My language" value={prefs.mine} onChange={(e) => { stop(); setPrefs((p) => ({ ...p, mine: e.target.value })); }}>
            {LANGS.map((l) => <option key={l.code} value={l.code}>{l.name}</option>)}
          </select>
          <button type="button" className="btn btn-ghost btn-icon" onClick={swap} aria-label="Swap languages"><ArrowLeftRight size={24} /></button>
          <select aria-label="Their language" value={prefs.theirs} onChange={(e) => { stop(); setPrefs((p) => ({ ...p, theirs: e.target.value })); }}>
            {LANGS.map((l) => <option key={l.code} value={l.code}>{l.name}</option>)}
          </select>
        </div>

        {brave && (
          <div className="tr-mic denied">
            <p><b>Brave can’t listen.</b> Brave has switched off the part of the browser that turns speech into words, so no setting will fix it.</p>
            <p>Ovie opens in Brave because it was added to your home screen from Brave. To talk to the translator, add it again from Chrome:</p>
            <ol>
              <li>Open the <b>Chrome</b> app and go to <b>denbrotech.github.io/Ovie</b>.</li>
              <li>Tap <b>⋮</b> (top right) → <b>Add to Home screen</b> (or <b>Install app</b>).</li>
              <li>Use that new Ovie icon for the translator. Chrome will ask to use the microphone: choose <b>Allow</b>.</li>
            </ol>
            <p>Typing below still works here, and Ovie still speaks the translation.</p>
          </div>
        )}
        {!canListen && !brave && <p className="tr-note">This browser can’t listen. Open Ovie in Chrome on a phone to talk; you can still type below.</p>}
        {error && <p className="tr-note tr-error" role="alert">{error}</p>}
        {canListen && mic !== 'granted' && <MicHelp state={mic} onAllow={allowMic} />}

        <div className="tr-lines" ref={listRef} aria-live="polite">
          {lines.length === 0 && !interim && (
            <p className="tr-empty">Connect your Bluetooth headset first if you’re using one: Ovie listens through it and speaks into it. Without one it uses the phone’s microphone and speaker.</p>
          )}
          {lines.map((l) => (
            <div key={l.id} className={`tr-line ${l.side}`}>
              <div className="tr-heard">{l.heard}</div>
              <div className="tr-said">
                {l.failed ? <em>Couldn’t translate</em> : l.said || <em>…</em>}
                {l.said && canSpeak && (
                  <button type="button" className="btn btn-ghost btn-icon tr-again" aria-label="Say it again" onClick={() => speak(l.said, langOf(l.toLang).speech)}>
                    <Volume2 size={20} />
                  </button>
                )}
              </div>
            </div>
          ))}
          {interim && <div className={`tr-line ${side ?? 'mine'} live`}><div className="tr-heard">{interim}</div></div>}
        </div>

        <p className={`tr-status ${status}`}>{statusText}</p>

        <div className="tr-talks">
          {sideButton('mine')}
          {sideButton('theirs')}
        </div>

        <div className="tr-opts">
          <label><input type="checkbox" checked={prefs.keep} onChange={(e) => setPrefs((p) => ({ ...p, keep: e.target.checked }))} /> Keep listening</label>
          <label><input type="checkbox" checked={prefs.slow} onChange={(e) => setPrefs((p) => ({ ...p, slow: e.target.checked }))} /> Speak slowly</label>
        </div>

        <form className="tr-type" onSubmit={(e) => { e.preventDefault(); void sendTyped(); }}>
          <input value={typed} onChange={(e) => setTyped(e.target.value)} placeholder={`Type in ${mine.name}…`} aria-label="Type something to translate" />
          <button type="submit" className="btn btn-primary btn-icon" aria-label="Translate" disabled={!typed.trim()}><Send size={20} /></button>
        </form>
      </div>
    </Screen>
  );
}

/** The "Allow microphone" button, and, if the phone has already said no, how to change that. */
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
