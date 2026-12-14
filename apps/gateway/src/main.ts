import {log,parseConfig} from './config.js';
import {makeServer} from './server.js';

try {
  const cfg=parseConfig(process.env);
  const runtime=await makeServer(cfg);
  const server=runtime.app.listen(cfg.PORT,'0.0.0.0',()=>log.info({port:cfg.PORT,mock:cfg.MOCK_LLM},'listening'));
  server.headersTimeout=8000;
  server.requestTimeout=12000;
  server.keepAliveTimeout=5000;
  server.setTimeout(50000);
  let draining=false;
  function drain(){
    if(draining)return;
    draining=true;
    setTimeout(()=>process.exit(1),50000).unref();
    server.close(()=>{void runtime.close().then(()=>process.exit(0))});
  }
  process.once('SIGTERM',drain);
  process.once('SIGINT',drain);
} catch(e){
  log.fatal({type:e instanceof Error?e.name:'unknown'},'startup_failed');
  process.exit(1);
}
