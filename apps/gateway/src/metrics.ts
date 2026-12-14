import {Registry,Counter,Gauge,Histogram} from 'prom-client';
export function telemetry(drops:()=>number){
  const registry=new Registry();
  const registers=[registry];
  function duration(name:string,help:string){
    return new Histogram({name,help,registers,buckets:[.0005,.001,.002,.003,.005,.01,.02,.05,.1,.25,.5,1,2,5,15,30]});
  }
  function count(name:string,help:string){return new Counter({name,help,registers})}
  new Gauge({name:'mg_logs_dropped_total',help:'Dropped analytics rows since startup',registers,collect(){this.set(drops())}});
  return {registry,
    requests:new Counter({name:'mg_requests_total',help:'HTTP status at completion',labelNames:['status'],registers}),
    cache:new Counter({name:'mg_cache_total',help:'Completed cache decisions',labelNames:['decision'],registers}),
    fallback:count('mg_fallback_total','Successful secondary responses'),
    spent:count('mg_cost_usd_total','Estimated uncached cost USD'),
    saved:count('mg_saved_usd_total','Estimated value of cached responses USD'),
    overhead:duration('mg_proxy_overhead_seconds','Miss wall time excluding execution of provider iterator'),
    ttft:duration('mg_ttft_seconds','Time until first usable text'),
    latency:duration('mg_latency_seconds','Wall time until completion')
  };
}
