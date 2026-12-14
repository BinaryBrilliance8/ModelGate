import type { Overview, Scorecard } from '../lib/contracts';

const usd = (micro: number) => '$' + (micro / 1e6).toLocaleString('en-US',
  {minimumFractionDigits: 2, maximumFractionDigits: 6});
const duration = (n: number | null) => n == null ? '—' : n.toFixed(2) + ' ms';
const percentage = (n: number) => (100 * n).toFixed(1) + '%';

function Scores({ report }: { report: Scorecard }) {
  const rows = [
    ['Recall@5', 'recall_at_5'], ['MRR', 'mrr'],
    ['Groundedness', 'groundedness'], ['Citation accuracy', 'citation_accuracy']
  ] as const;
  return <>
    <header><h2>Retrieval quality</h2><span className={'tag ' + (report.status === 'passed' ? 'good' : 'bad')}>{report.status}</span></header>
    <div className="scroll">
      <table><thead><tr><th>Metric</th><th>Vector</th><th>Hybrid RRF</th></tr></thead>
        <tbody>{rows.map(([name,field]) => <tr key={field}>
          <td>{name}</td><td>{report.vector[field].toFixed(3)}</td><td>{report.hybrid[field].toFixed(3)}</td>
        </tr>)}</tbody>
      </table>
    </div>
    <footer><small>{report.questions} questions · {report.collection_id}</small><small>{new Date(report.generated_at).toLocaleString()}</small></footer>
  </>;
}

export function OverviewPanel({ data }: { data: Overview }) {
  const {stats, tenants} = data;
  const statsList = [
    ['Requests', stats.requests.toLocaleString('en-US')],
    ['Cache hits', stats.requests ? percentage(stats.cacheHits / stats.requests) : '—'],
    ['Fallbacks', stats.fallbacks.toLocaleString('en-US')],
    ['Latency p95', duration(stats.p95Ms)],
    ['First token', duration(stats.ttftMs)],
    ['Estimated cost', usd(stats.costMicros)],
    ['Estimated savings', usd(stats.savedMicros)]
  ];
  return <>
    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4 mb-5">
      {statsList.map(([name,value]) => <div className="card stat" key={name}>
        <small>{name}</small><strong>{value}</strong>
      </div>)}
    </div>
    <div className="split">
      <section className="card">
        <header><h2>Tenant budgets</h2><span className="tag">{tenants.length} tenants</span></header>
        <div className="stack">
          {tenants.map(tenant => <div key={tenant.id}>
            <div className="row">
              <h3>{tenant.name}</h3>
              <small>{usd(tenant.spentMicros)} of {usd(tenant.budgetMicros)}</small>
            </div>
            <progress aria-label={tenant.name + ' spend'} max={Math.max(tenant.budgetMicros,1)} value={tenant.spentMicros}/>
            <small>{tenant.rpm.toLocaleString('en-US')} requests/min · {tenant.tpm.toLocaleString('en-US')} tokens/min</small>
          </div>)}
          {!tenants.length && <p>No tenants have been configured.</p>}
        </div>
      </section>
      <section className="card">
        {data.eval && data.eval !== 'unsupported' ? <Scores report={data.eval}/> : <>
          <header><h2>Retrieval quality</h2></header>
          <div className="empty"><h3>{data.eval ? 'Unrecognized scorecard' : 'No evaluation available'}</h3>
          <p>{data.eval ? 'Check the evaluation format.' : 'Run the retrieval evaluation to compare vector and hybrid rankings.'}</p></div>
        </>}
      </section>
    </div>
    <p className="footnote">Usage is recorded asynchronously. Cost and savings use configured token rates.</p>
  </>;
}
