import { useEffect, useState, type FormEvent } from 'react';
import { Check, KeyRound, Plus, X } from 'lucide-react';
import type { Overview } from '../lib/contracts';
import { Copy } from './Playground';

type Props = {
  data: Overview;
  busy: boolean;
  issue: (tenant: string, label: string) => Promise<string | null>;
  revoke: (id: string) => Promise<void>;
};

export function Keys({ data, busy, issue, revoke }: Props) {
  const [tenantId, setTenant] = useState(data.tenants[0]?.id ?? '');
  const [label, setLabel] = useState('');
  const [issued, setIssued] = useState('');
  const [pending, setPending] = useState('');
  useEffect(() => {
    if (!issued) return;
    const timer = setTimeout(() => setIssued(''), 60000);
    return () => clearTimeout(timer);
  }, [issued]);

  async function make(event: FormEvent) {
    event.preventDefault();
    setPending('');
    const key = await issue(tenantId, label.trim());
    if (key) { setLabel(''); setIssued(key); }
  }

  return <section className="card">
    <header><h2>Tenant credentials</h2><span className="tag">{data.keys.filter(k => !k.revokedAt).length} active</span></header>
    <form onSubmit={make} className="stack">
      <fieldset disabled={busy || Boolean(issued)} className="create">
        <label>Tenant
          <select required value={tenantId} onChange={e => setTenant(e.target.value)}>
            {data.tenants.map(t => <option value={t.id} key={t.id}>{t.name}</option>)}
          </select>
        </label>
        <label>Key label
          <input autoComplete="off" required maxLength={48} placeholder="e.g. Staging client"
            value={label} onChange={e => setLabel(e.target.value)}/>
        </label>
        <button type="submit" className="primary" disabled={!tenantId || !label.trim()}><Plus/>Create key</button>
      </fieldset>
      {issued && <div className="secret">
        <div className="row"><h3 role="status"><KeyRound/> Copy this key now</h3>
          <button type="button" className="link" onClick={() => setIssued('')}><X/> Dismiss</button>
        </div>
        <p>It disappears in one minute or when you leave this view.</p>
        <code>{issued}</code><Copy value={issued} label="Copy key"/>
      </div>}
    </form>
    {data.keys.length ? <div className="scroll">
      <table>
        <thead><tr><th>Label</th><th>Prefix</th><th>Tenant</th><th>Created</th><th>Status</th><th>Action</th></tr></thead>
        <tbody>{data.keys.map(k => <tr key={k.id}>
          <td><strong>{k.label}</strong></td><td><code>{k.prefix}…</code></td>
          <td>{data.tenants.find(t => t.id === k.tenantId)?.name ?? 'Unknown'}</td>
          <td>{new Date(k.createdAt).toLocaleDateString()}</td>
          <td>{k.revokedAt ? <span className="tag">Revoked</span> : <span className="tag good">Active</span>}</td>
          <td>{k.revokedAt ? '—' : pending === k.id ?
            <div className="flex gap-3">
              <button className="link danger" disabled={busy} onClick={async () => {
                setIssued(''); await revoke(k.id); setPending('');
              }}><Check/> Confirm revoke</button>
              <button className="link" disabled={busy} onClick={() => setPending('')}>Cancel</button>
            </div> :
            <button className="link danger" disabled={busy} aria-label={'Revoke ' + k.label} onClick={() => setPending(k.id)}>Revoke</button>}
          </td>
        </tr>)}</tbody>
      </table>
    </div> : <div className="empty"><p>Create the first key for a tenant to use the playground.</p></div>}
    <footer><small>Revoking a key blocks future requests. Existing streams may finish.</small></footer>
  </section>;
}
