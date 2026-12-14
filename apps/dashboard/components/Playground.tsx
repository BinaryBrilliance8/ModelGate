'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowUpRight, Check, Clipboard, LoaderCircle, Play, Square, Terminal, Trash2 } from 'lucide-react';
import { cacheMode, type Info } from '../lib/contracts';
import { complete, describe } from '../lib/client';

type Stage = 'Ready' | 'Waiting' | 'Streaming' | 'Completed' | 'Stopped' | 'Failed';
const display = (ms: number | null) => ms === null ? '—' : ms.toFixed(1) + ' ms';

export function Copy({ value, label }: { value: string; label: string }) {
  const [status, set] = useState('');
  useEffect(() => {
    if (!status) return;
    const timer = setTimeout(() => set(''), 1800);
    return () => clearTimeout(timer);
  }, [status]);
  return <button type="button" className="secondary" onClick={async () => {
    try { await navigator.clipboard.writeText(value); set('Copied'); }
    catch { set('Select text to copy'); }
  }}>{status === 'Copied' ? <Check/> : <Clipboard/>}{status || label}</button>;
}

export function Playground({ openKeys }: { openKeys: () => void }) {
  const [apiKey, setApiKey] = useState('');
  const [prompt, setPrompt] = useState('');
  const [cache, setCache] = useState<'exact'|'semantic'|'off'>('exact');
  const [collection, setCollection] = useState('');
  const [answer, setAnswer] = useState('');
  const [info, setInfo] = useState<Info | null>(null);
  const [stage, setStage] = useState<Stage>('Ready');
  const [ttft, setTTFT] = useState<number | null>(null);
  const [elapsed, setElapsed] = useState<number | null>(null);
  const [error, setError] = useState('');
  const flight = useRef<AbortController | null>(null);
  const running = stage === 'Waiting' || stage === 'Streaming';
  useEffect(() => () => flight.current?.abort(), []);

  function clear() {
    setAnswer(''); setInfo(null); setStage('Ready');
    setElapsed(null); setTTFT(null); setError('');
  }

  async function run(event: FormEvent) {
    event.preventDefault();
    if (flight.current) return;
    const controller = new AbortController();
    flight.current = controller;
    clear();
    setStage('Waiting');
    const start = performance.now();
    let first = true;
    try {
      await complete({ apiKey, prompt, cache, collection: collection.trim() },
        AbortSignal.any([controller.signal, AbortSignal.timeout(90000)]), setInfo,
        part => {
          if (first) { setTTFT(performance.now() - start); setStage('Streaming'); first = false; }
          setAnswer(value => value + part);
        });
      setStage('Completed');
    } catch (err) {
      setStage(controller.signal.aborted ? 'Stopped' : 'Failed');
      setError(describe(err));
    } finally {
      setElapsed(performance.now() - start);
      flight.current = null;
    }
  }

  return <>
    <div className="heading">
      <div><h1>Playground</h1><p>Send a chat request and inspect the route as tokens arrive.</p></div>
      <span className="route"><b>POST</b> /v1/chat/completions</span>
    </div>
    <div className="split">
      <form className="card" onSubmit={run} autoComplete="off">
        <header><h2>Request</h2><span className="tag">Auto routing</span></header>
        <fieldset disabled={running} className="stack">
          <div>
            <div className="row"><label htmlFor="apiKey">Tenant API key</label>
              <button type="button" className="link" onClick={openKeys}>Manage keys <ArrowUpRight/></button>
            </div>
            <input id="apiKey" type="password" autoComplete="off" required value={apiKey}
              placeholder="Paste a tenant key" onChange={e => setApiKey(e.target.value)} />
          </div>
          <div className="twocol">
            <label>Cache mode
              <select value={cache} onChange={e => setCache(cacheMode.parse(e.target.value))}>
                <option value="exact">Exact match</option><option value="semantic">Semantic</option>
                <option value="off">Off</option>
              </select>
            </label>
            <label>RAG collection
              <input value={collection} onChange={e => setCollection(e.target.value)}
                maxLength={80} placeholder="Optional ID" spellCheck={false}/>
            </label>
          </div>
          <label>Prompt
            <textarea rows={7} maxLength={8000} required value={prompt} placeholder="What does a circuit breaker protect?"
              onChange={e => setPrompt(e.target.value)}/>
          </label>
        </fieldset>
        <footer>
          <small>{prompt.length.toLocaleString('en-US')} / 8,000 characters</small>
          {running ? <button type="button" className="secondary" onClick={() => flight.current?.abort()}><Square/> Stop stream</button>
          : <button type="submit" className="primary" disabled={!apiKey.trim() || !prompt.trim()}><Play/> Run request</button>}
        </footer>
      </form>
      <section className="card">
        <header><h2>Response</h2><span className={'tag ' + (stage === 'Failed' ? 'bad' : stage === 'Completed' ? 'good' : '')} role="status">{running && <LoaderCircle className="animate-spin"/>}{stage}</span></header>
        <div className="metrics">
          <div><small>Provider</small><strong>{info?.provider || '—'}</strong></div>
          <div><small>Cache</small><strong>{info?.cache || '—'}</strong></div>
          <div><small>First text</small><strong>{display(ttft)}</strong></div>
          <div><small>Total</small><strong>{display(elapsed)}</strong></div>
        </div>
        {error && <p className="alert" role="alert">{error}{answer && ' Partial response.'}</p>}
        {answer ? <pre className="result" tabIndex={0}>{answer}</pre>
        : <div className="empty">
            {running ? <LoaderCircle className="animate-spin"/> : <Terminal/>}
            <h3>{running ? 'Waiting for first text' : stage === 'Ready' ? 'Ready for a request' : 'No output'}</h3>
            <p>Timings include the browser round trip.</p>
          </div>}
        <footer>
          <button className="link" disabled={running || stage === 'Ready'} onClick={clear}><Trash2/> Clear</button>
          {answer && <Copy value={answer} label="Copy output"/>}
        </footer>
      </section>
    </div>
    <p className="footnote">Keys stay in this tab’s memory. Switching views clears the tenant key and the response.</p>
  </>;
}
