/**
 * Speech recognition in the browser (Chrome, Edge, Safari): Arabic (ar-EG, ar-SA) and English. Used by perio
 * voice entry (FR-PER-02) and the scribe (FR-SCR-01). Recognition restarts itself after pauses while `on`.
 */
import { useEffect, useRef, useState } from 'react';

interface Rec {
  lang: string; continuous: boolean; interimResults: boolean;
  start(): void; stop(): void; abort(): void;
  onresult: ((e: { resultIndex: number; results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null;
  onend: (() => void) | null; onerror: ((e: { error: string }) => void) | null;
}
type RecCtor = new () => Rec;
const Ctor = (globalThis as unknown as { SpeechRecognition?: RecCtor; webkitSpeechRecognition?: RecCtor }).SpeechRecognition
  ?? (globalThis as unknown as { webkitSpeechRecognition?: RecCtor }).webkitSpeechRecognition;

export const speechSupported = !!Ctor;

export function useSpeech(lang: string, onFinal: (text: string) => void) {
  const [on, setOn] = useState(false);
  const [interim, setInterim] = useState('');
  const [error, setError] = useState<string | null>(null);
  const rec = useRef<Rec | null>(null);
  const want = useRef(false);
  const cb = useRef(onFinal);
  cb.current = onFinal;

  function start() {
    if (!Ctor) return;
    setError(null);
    const r = new Ctor();
    r.lang = lang; r.continuous = true; r.interimResults = true;
    r.onresult = (e) => {
      let tmp = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const res = e.results[i];
        if (res.isFinal) { const text = res[0].transcript.trim(); if (text) cb.current(text); } else tmp += res[0].transcript;
      }
      setInterim(tmp);
    };
    r.onerror = (e) => { if (e.error !== 'no-speech' && e.error !== 'aborted') { setError(e.error); want.current = false; } };
    r.onend = () => { setInterim(''); if (want.current) { try { r.start(); } catch { /* already started */ } } else setOn(false); };
    rec.current = r; want.current = true;
    r.start(); setOn(true);
  }
  function stop() { want.current = false; rec.current?.stop(); setOn(false); }
  useEffect(() => () => { want.current = false; rec.current?.abort(); }, []);
  useEffect(() => { if (on) { stop(); } }, [lang]);
  return { supported: speechSupported, on, interim, error, start, stop };
}
