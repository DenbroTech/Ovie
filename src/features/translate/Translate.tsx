import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeftRight, Mic, MessagesSquare, Square, Volume2, Send, Hand } from 'lucide-react';
import { Screen } from '../../components/Screen';
import { LANGS, langOf, translateText } from '../../lib/translate';
import { say, stopSaying } from '../../lib/voice';
import { startListening, type Listener } from '../../lib/listen';
import { hear, isJunk, loadModel } from './whisper';

// The translator. Two ways to use it:
// - Conversation: just talk, in either language. Ovie hears each sentence through the phone's microphone
//   (a Bluetooth headset's when one is connected), works out which language it was, translates it and says
//   it out loud in the other. Runs a speech model on the phone itself (downloaded once), so it works in any browser.
// - Tap to talk: tap whose turn it is first. Uses the browser's own listening (Chrome), which is quicker.
// It stops listening while it talks, so it doesn't translate itself.

type Side = 'mine' | 'theirs';
type Mode = 'auto' | 'tap';
type Status = 'idle' | 'loading' | 'waiting' | 'hearing' | 'working' | 'listening' | 'translating' | 'speaking';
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
interface Prefs { mine: string; theirs: string; keep: boolean; slow: boolean; natural: boolean; mode: Mode }

function loadPrefs(): Prefs {
  const fallback: Prefs = { mine: 'en', theirs: 'es', keep: true, slow: false, natural: true, mode: 'auto' };
  try { return { ...fallback, ...JSON.parse(localStorage.getItem(PREFS) ?? '{}') }; } catch { return fallback; }
}

const ERRORS: Record<string, string> = {
  'not-allowed': 'Ovie isn’t allowed to use the microphone yet.',
  'service-not-allowed': 'This browser won’t let Ovie listen this way. Use Conversation instead.',
  'audio-capture': 'No microphone found. Connect the headset or check the phone’s microphone.',
  network: 'This browser couldn’t reach its listening service. Use Conversation instead.',
  'language-not-supported': 'This browser can’t listen in that language.',
};

const STATUS: Record<Status, string> = {
  idle: '',
  loading: 'Getting ready…',
  waiting: 'Listening. Either of you, just talk.',
  hearing: 'Hearing you…',
  working: 'Working out what was said…',
  listening: 'Listening…',
  translating: 'Translating…',
  speaking: 'Speaking…',
};

export function TranslateScreen() {
  const [prefs, setPrefs] = useState(loadPrefs);
  const [lines, setLines] = useState<Line[]>([]);
  const [status, setStatus] = useState<Status>('idle');
  const [side, setSide] = useState<Side | null>(null); // tap mode: whose turn
  const [on, setOn] = useState(false); // conversation running
  const [pct, setPct] = useState<number | null>(null);
  const [workStart, setWorkStart] = useState<number | null>(null);
  const [, tick] = useState(0);
  useEffect(() => {
    if (workStart == null) return;
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [workStart]);
  const [interim, setInterim] = useState('');
  const [error, setError] = useState('');
  const [typed, setTyped] = useState('');
  const [mic, setMic] = useState<MicState>('unknown');
  // Brave has the browser's listening switched off inside; Conversation still works there.
  const brave = typeof navigator !== 'undefined' && 'brave' in navigator;
  const canTap = !!recCtor() && !brave;
  const canAuto = typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia && typeof Worker !== 'undefined';

  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;
  const idRef = useRef(0);
  const listRef = useRef<HTMLDivElement>(null);
  const recRef = useRef<Rec | null>(null);
  const activeRef = useRef<Side | null>(null);
  const listenerRef = useRef<Listener | null>(null);
  const runRef = useRef(0); // bumps on every start/stop so late answers from an old run are ignored
  const wakeRef = useRef<{ release(): Promise<void> } | null>(null);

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

  const speakLine = useCallback((text: string, code: string) => {
    const l = langOf(code);
    return say(text, l.code, l.speech, { slow: prefsRef.current.slow, natural: prefsRef.current.natural });
  }, []);

  /** Translate a line, show it, and say it. `fromCode` is the language it was said in. */
  const handle = useCallback(async (fromCode: string, heard: string, run: number) => {
    const p = prefsRef.current;
    const s: Side = fromCode === p.mine ? 'mine' : 'theirs';
    const to = s === 'mine' ? p.theirs : p.mine;
    const id = ++idRef.current;
    setLines((ls) => [...ls, { id, side: s, heard, said: '', toLang: to }].slice(-60));
    setStatus('translating');
    try {
      const said = await translateText(heard, fromCode, to);
      if (run !== runRef.current) return;
      setLines((ls) => ls.map((l) => (l.id === id ? { ...l, said } : l)));
      setStatus('speaking');
      await speakLine(said, to);
    } catch {
      setLines((ls) => ls.map((l) => (l.id === id ? { ...l, failed: true } : l)));
      setError('Couldn’t translate that. Translating needs the internet.');
    }
  }, [speakLine]);

  const releaseWake = () => { void wakeRef.current?.release().catch(() => undefined); wakeRef.current = null; };

  const stopAll = useCallback(() => {
    runRef.current++;
    activeRef.current = null;
    setSide(null);
    setOn(false);
    setWorkStart(null);
    setStatus('idle');
    setInterim('');
    try { recRef.current?.abort(); } catch { /* already stopped */ }
    recRef.current = null;
    listenerRef.current?.stop();
    listenerRef.current = null;
    stopSaying();
    releaseWake();
  }, []);

  useEffect(() => () => { runRef.current++; try { recRef.current?.abort(); } catch { /* fine */ } listenerRef.current?.stop(); stopSaying(); releaseWake(); }, []);

  // ---------- Conversation: listen to anyone, work out the language ----------
  const startConversation = useCallback(async () => {
    stopAll();
    const run = runRef.current;
    setError('');
    setOn(true);
    setStatus('loading');
    let listener: Listener;
    let busy = Promise.resolve();
    try {
      listener = await startListening(
        (audio) => {
          // One sentence at a time: stop listening while it's worked out and said, then carry on.
          listener.pause(true);
          setStatus('working');
          busy = busy.then(async () => {
            if (run !== runRef.current) return;
            setStatus('working');
            const p = prefsRef.current;
            setWorkStart(Date.now());
            try {
              const { text, lang } = await hear(audio, [p.mine, p.theirs]);
              setWorkStart(null);
              if (run !== runRef.current) return;
              const code = [p.mine, p.theirs].find((c) => c.split('-')[0] === lang) ?? p.mine;
              if (text && !isJunk(text)) await handle(code, text, run);
            } catch (e) {
              setWorkStart(null);
              const why = e instanceof Error ? e.message : '';
              if (run === runRef.current) {
                setError(why === 'Took too long.'
                  ? 'That took too long for this phone, so Ovie skipped it. Try shorter sentences, or use Tap to talk.'
                  : why === 'The listening model stopped.'
                    ? 'The listening model stopped (the phone may be low on memory). Ovie will start it again for the next sentence.'
                    : 'Ovie couldn’t make that out. Try again a little closer to the microphone.');
              }
            }
            if (run !== runRef.current) return;
            await new Promise((r) => setTimeout(r, 250)); // don't catch the end of our own voice
            setStatus('waiting');
            listener.pause(false);
          });
        },
        (talking) => { if (run === runRef.current) setStatus(talking ? 'hearing' : 'waiting'); },
      );
    } catch (e) {
      if (run !== runRef.current) return;
      const name = (e as { name?: string })?.name;
      setMic(name === 'NotFoundError' ? 'none' : 'denied');
      setOn(false);
      setStatus('idle');
      return;
    }
    if (run !== runRef.current) { listener.stop(); return; }
    setMic('granted');
    listenerRef.current = listener;
    listener.pause(true);
    try { wakeRef.current = await (navigator as unknown as { wakeLock?: { request(t: string): Promise<{ release(): Promise<void> }> } }).wakeLock?.request('screen') ?? null; } catch { /* fine */ }
    try {
      await loadModel((n) => { if (run === runRef.current) setPct(n); });
    } catch {
      if (run !== runRef.current) return;
      setError('Couldn’t download the listening model. It needs the internet the first time.');
      stopAll();
      return;
    } finally {
      setPct(null);
    }
    if (run !== runRef.current) return;
    setStatus('waiting');
    listener.pause(false);
  }, [handle, stopAll]);

  // ---------- Tap to talk: the browser's own listening, one language at a time ----------
  const listen = useCallback((s: Side) => {
    const Ctor = recCtor();
    if (!Ctor) return;
    try { recRef.current?.abort(); } catch { /* fine */ }
    stopSaying();
    const run = runRef.current;
    activeRef.current = s;
    setSide(s);
    setError('');
    setInterim('');
    setStatus('listening');
    const p = prefsRef.current;
    const from = s === 'mine' ? p.mine : p.theirs;

    const rec = new Ctor();
    recRef.current = rec;
    rec.lang = langOf(from).speech;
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
      if (e.error === 'no-speech' || e.error === 'aborted') return;
      fatal = true;
      if (e.error === 'not-allowed') setMic('denied');
      setError(ERRORS[e.error] ?? `The microphone stopped (${e.error}).`);
    };
    rec.onend = async () => {
      if (recRef.current !== rec) return;
      recRef.current = null;
      setInterim('');
      const text = final.trim();
      if (text) await handle(from, text, run);
      if (run !== runRef.current || activeRef.current !== s) return;
      if (fatal) { stopAll(); return; }
      if (prefsRef.current.keep || !text) listen(s);
      else { activeRef.current = null; setSide(null); setStatus('idle'); }
    };
    try { rec.start(); } catch { setError('The microphone is busy. Try again.'); stopAll(); }
  }, [handle, stopAll]);

  const tap = (s: Side) => (side === s ? stopAll() : (stopAll(), listen(s)));
  const swap = () => { stopAll(); setPrefs((p) => ({ ...p, mine: p.theirs, theirs: p.mine })); };
  const setMode = (mode: Mode) => { stopAll(); setPrefs((p) => ({ ...p, mode })); };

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

  const sendTyped = async () => {
    const text = typed.trim();
    if (!text) return;
    setTyped('');
    const wasOn = on;
    if (!wasOn) stopAll();
    listenerRef.current?.pause(true);
    await handle(prefsRef.current.mine, text, runRef.current);
    if (listenerRef.current) { listenerRef.current.pause(false); setStatus('waiting'); } else setStatus('idle');
  };

  const mine = langOf(prefs.mine);
  const theirs = langOf(prefs.theirs);
  const auto = prefs.mode === 'auto' || !canTap;
  const statusText = status === 'loading' && pct != null
    ? `Downloading the listening model (first time only): ${pct}%`
    : status === 'working' && workStart != null ? `Working out what was said… ${Math.floor((Date.now() - workStart) / 1000)}s`
    : status === 'listening' ? `Listening for ${(side === 'theirs' ? theirs : mine).name}…`
    : STATUS[status] || (auto ? `Tap Start, then talk in ${mine.name} or ${theirs.name}.` : 'Tap a language, then talk.');

  const sideButton = (s: Side) => {
    const l = s === 'mine' ? mine : theirs;
    const active = side === s;
    return (
      <button type="button" className={`tr-talk${active ? ' on' : ''}${s === 'theirs' ? ' theirs' : ''}`} onClick={() => tap(s)} aria-pressed={active}>
        {active ? <Square size={34} strokeWidth={2.5} /> : <Mic size={34} strokeWidth={2.5} />}
        <span className="tr-talk-lang">{l.label}</span>
        <span className="tr-talk-sub">{active ? 'Tap to stop' : s === 'mine' ? 'I’m speaking' : 'They’re speaking'}</span>
      </button>
    );
  };

  return (
    <Screen title="Translate" sheep={status === 'working' || status === 'translating' ? 'thinking' : 'happy'}>
      <div className="tr">
        <div className="tr-langs">
          <select aria-label="My language" value={prefs.mine} onChange={(e) => { stopAll(); setPrefs((p) => ({ ...p, mine: e.target.value })); }}>
            {LANGS.map((l) => <option key={l.code} value={l.code}>{l.name}</option>)}
          </select>
          <button type="button" className="btn btn-ghost btn-icon" onClick={swap} aria-label="Swap languages"><ArrowLeftRight size={24} /></button>
          <select aria-label="Their language" value={prefs.theirs} onChange={(e) => { stopAll(); setPrefs((p) => ({ ...p, theirs: e.target.value })); }}>
            {LANGS.map((l) => <option key={l.code} value={l.code}>{l.name}</option>)}
          </select>
        </div>

        {canTap && (
          <div className="tr-modes" role="tablist" aria-label="How to listen">
            <button type="button" role="tab" aria-selected={auto} className={auto ? 'on' : ''} onClick={() => setMode('auto')}><MessagesSquare size={18} /> Conversation</button>
            <button type="button" role="tab" aria-selected={!auto} className={!auto ? 'on' : ''} onClick={() => setMode('tap')}><Hand size={18} /> Tap to talk</button>
          </div>
        )}

        {!canAuto && !canTap && <p className="tr-note">This browser can’t listen. You can still type below.</p>}
        {error && <p className="tr-note tr-error" role="alert">{error}</p>}
        {(canAuto || canTap) && mic !== 'granted' && <MicHelp state={mic} onAllow={allowMic} />}

        <div className="tr-lines" ref={listRef} aria-live="polite">
          {lines.length === 0 && !interim && (
            <p className="tr-empty">
              {auto
                ? <>Put the phone between you and tap <b>Start</b>. Talk one at a time: Ovie works out who’s speaking, then says it in the other language. Connect a Bluetooth headset first if you’re using one.</>
                : <>Connect your Bluetooth headset first if you’re using one: Ovie listens through it and speaks into it. Without one it uses the phone’s microphone and speaker.</>}
            </p>
          )}
          {lines.map((l) => (
            <div key={l.id} className={`tr-line ${l.side}`}>
              <div className="tr-heard">{l.heard}</div>
              <div className="tr-said">
                {l.failed ? <em>Couldn’t translate</em> : l.said || <em>…</em>}
                {l.said && (
                  <button type="button" className="btn btn-ghost btn-icon tr-again" aria-label="Say it again" onClick={() => void speakLine(l.said, l.toLang)}>
                    <Volume2 size={20} />
                  </button>
                )}
              </div>
            </div>
          ))}
          {interim && <div className={`tr-line ${side ?? 'mine'} live`}><div className="tr-heard">{interim}</div></div>}
        </div>

        <p className={`tr-status ${status}`}>{statusText}</p>
        {pct != null && <div className="tr-bar"><div style={{ width: `${pct}%` }} /></div>}

        {auto ? (
          <button type="button" className={`tr-talk tr-start${on ? ' on' : ''}`} onClick={() => (on ? stopAll() : void startConversation())} disabled={!canAuto} aria-pressed={on}>
            {on ? <Square size={34} strokeWidth={2.5} /> : <Mic size={34} strokeWidth={2.5} />}
            <span className="tr-talk-lang">{on ? 'Stop' : 'Start'}</span>
            <span className="tr-talk-sub">{mine.label} ⇄ {theirs.label}</span>
          </button>
        ) : (
          <div className="tr-talks">
            {sideButton('mine')}
            {sideButton('theirs')}
          </div>
        )}

        <div className="tr-opts">
          {!auto && <label><input type="checkbox" checked={prefs.keep} onChange={(e) => setPrefs((p) => ({ ...p, keep: e.target.checked }))} /> Keep listening</label>}
          <label><input type="checkbox" checked={prefs.slow} onChange={(e) => setPrefs((p) => ({ ...p, slow: e.target.checked }))} /> Speak slowly</label>
          <label><input type="checkbox" checked={prefs.natural} onChange={(e) => setPrefs((p) => ({ ...p, natural: e.target.checked }))} /> Natural voice</label>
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
