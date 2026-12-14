'use client';

import { useRef, useState, type FormEvent } from 'react';
import { Activity, KeyRound, LockKeyhole, LogOut, RefreshCw, TerminalSquare } from 'lucide-react';
import { describe, issue, loadOverview, revoke } from '../lib/client';
import { secret, type Overview } from '../lib/contracts';
import { Keys } from '../components/Keys';
import { OverviewPanel } from '../components/Overview';
import { Playground } from '../components/Playground';

const views = [
  { name: 'Playground', icon: TerminalSquare },
  { name: 'Overview', icon: Activity },
  { name: 'API keys', icon: KeyRound }
] as const;
type View = typeof views[number]['name'];

export default function Page() {
  const [view, setView] = useState<View>('Playground');
  const [token, setToken] = useState('');
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const adminKey = useRef('');

  function forget() {
    setData(null); adminKey.current = ''; setToken(''); setError('');
  }

  async function operation<T,>(task: () => Promise<T>) {
    if (pending.current) return null;
    pending.current = true;
    setBusy(true); setError('');
    try { return await task(); }
    catch (err) { setError(describe(err)); return null; }
    finally { pending.current = false; setBusy(false); }
  }

  async function refresh(event?: FormEvent) {
    event?.preventDefault();
    const key = secret.safeParse(adminKey.current || token);
    if (!key.success) { setError('Enter an admin token without spaces.'); return; }
    await operation(async () => {
      const overview = await loadOverview(key.data, AbortSignal.timeout(12000));
      adminKey.current = key.data;
      setToken(''); setData(overview);
    });
  }

  // Once a secret is issued it cannot be fetched again. Preserve it on
  // refresh failure and warn that the overview must be read again.
  async function syncAfterMutation() {
    try { setData(await loadOverview(adminKey.current, AbortSignal.timeout(12000))); }
    catch { setError('Change committed. Refresh to update the list before continuing.'); }
  }

  return <>
    <div className="top"><div className="wrap bar">
      <div className="logo">
        <svg viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="9" fill="#08665a"/>
          <path d="M7 23V9l9 9 9-9v14M11 23v-5l5 5 5-5v5" stroke="#c5ffdf" strokeWidth="2.3" strokeLinejoin="round" fill="none"/>
        </svg>
        ModelGate
      </div>
      <nav aria-label="Gateway console">{views.map(({name, icon: Icon}) =>
        <button key={name} aria-current={view === name ? 'page' : undefined}
          disabled={busy} onClick={() => { setView(name); setToken(''); setError(''); }}><Icon/>{name}</button>)}
      </nav>
      <div className="identity">
        {data ? <button className="link" disabled={busy} onClick={forget}><LogOut/>Disconnect admin</button>
          : <span><LockKeyhole/> Admin locked</span>}
      </div>
    </div></div>
    <main className="wrap">
      {view === 'Playground' ? <Playground openKeys={() => setView('API keys')}/> :
      <>
        <div className="heading">
          <div><h1>{view}</h1><p>{view === 'Overview' ? 'Inspect traffic, budgets and retrieval quality.' :
            'Issue and revoke credentials for individual tenants.'}</p></div>
          {data && <button className="secondary" disabled={busy} onClick={() => refresh()}>
            <RefreshCw className={busy ? 'animate-spin' : ''}/> Refresh</button>}
        </div>
        {data && error && <p className="alert mb-4" role="alert">{error}</p>}
        {!data ? <form className="card connect" autoComplete="off" onSubmit={refresh}>
          <div className="stack">
            <h2><LockKeyhole/> Admin access</h2>
            <p>Use the admin token configured on your gateway. It stays in memory until you refresh this page or disconnect.</p>
            <label>Admin token<input type="password" autoComplete="off" required value={token}
              onChange={e => setToken(e.target.value)} placeholder="Paste admin token"/></label>
            {error && <p className="alert" role="alert">{error}</p>}
            <button type="submit" disabled={busy || !token.trim()} className="primary">{busy ? 'Connecting…' : 'Connect admin'}</button>
          </div>
        </form>
        : view === 'Overview' ? <OverviewPanel data={data}/> :
        <Keys data={data} busy={busy}
          issue={(tenant, label) => operation(async () => {
            const key = await issue(adminKey.current, tenant, label, AbortSignal.timeout(12000));
            await syncAfterMutation();
            return key;
          })}
          revoke={async id => {
            await operation(async () => {
              await revoke(adminKey.current, id, AbortSignal.timeout(12000));
              await syncAfterMutation();
            });
          }}/>}
      </>}
    </main>
  </>;
}
