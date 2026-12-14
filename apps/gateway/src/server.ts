import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import express, {type Request,type Response,type NextFunction} from 'express';
import {z} from 'zod';
import {chatSchema,log,Problem,matches,type Config} from './config.js';
import {Inference,type Result} from './inference.js';
import {Repository} from './repository.js';
import {Policy} from './policy.js';
import {Retrieval} from './rag.js';
import {telemetry} from './metrics.js';
import {ProviderError} from './providers/index.js';

function key(req:Request) {
  const token=/^Bearer ([!-~]{20,256})$/.exec(req.get('authorization')??'')?.[1];
  if(!token || req.rawHeaders.filter((v,i)=>i%2===0&&v.toLowerCase()==='authorization').length!==1)
    throw new Problem(401,'invalid_key');
  return token;
}
function validated<T>(schema:z.ZodType<T>,value:unknown):T {
  const check=schema.safeParse(value);
  if(!check.success)throw new Problem(400,'invalid_input');
  return check.data;
}
function headers(res:Response,r:Pick<Result,'ttft'|'decision'|'kind'>,provider:string) {
  res.set('X-Provider',provider).set('X-Cache',r.decision.toUpperCase()).set('X-TTFT-Ms',r.ttft.toFixed(3));
  if(r.kind)res.set('X-Cache-Type',r.kind);
}
async function frame(res:Response,signal:AbortSignal,data:object|'[DONE]'){
  signal.throwIfAborted();
  const value=typeof data==='string'?data:JSON.stringify(data);
  if(!res.write('data: '+value+'\n\n'))await once(res,'drain',{signal});
}
const faultSchema=z.enum(['primary','timeout','all','cut']);
const modeSchema=z.enum(['exact','semantic','off']);
const labelText=(max:number)=>z.string().trim().min(1).max(max).refine(v=>v.isWellFormed()&&!/[\x00-\x1f]/u.test(v));
const tenantSchema=z.object({id:z.string().regex(/^[a-z][a-z0-9_-]{1,47}$/),name:labelText(64),
  rpm:z.number().int().min(1).max(100000),tpm:z.number().int().min(1).max(100000000),
  budgetMicros:z.number().int().positive().max(2000000000)}).strict();

export async function makeServer(c:Config){
  const db=new Repository(c),rag=new Retrieval(c),policy=new Policy(c,rag);
  const metrics=telemetry(()=>db.dropped);
  const engine=new Inference(c,db,policy,rag,metrics);
  await db.bootstrap();
  await policy.redis.connect();
  const app=express();
  app.disable('x-powered-by');
  app.use((_req,res,next)=>{res.set('Cache-Control','no-store');next()});
  app.get('/healthz',async(_req,res)=>{
    await Promise.all([db.db.$queryRaw`SELECT 1`,policy.redis.ping()]);
    res.json({ok:true,mock:c.MOCK_LLM});
  });
  app.get('/metrics',async(_req,res)=>{res.type(metrics.registry.contentType).end(await metrics.registry.metrics())});
  app.use('/admin',(req,_res,next)=>{
    if(!matches(key(req),c.ADMIN_TOKEN))throw new Problem(403,'forbidden');
    next();
  });
  let active=0;
  app.use('/v1',(req,res,next)=>{
    res.once('finish',()=>metrics.requests.inc({status:String(res.statusCode)}));
    if(active>=c.MAX_INFLIGHT)throw new Problem(503,'overloaded',1);
    active++;
    res.once('close',()=>{active--});
    next();
  });
  app.use(express.json({limit:'64kb',inflate:false,strict:true}));
  app.get('/admin/overview',async(_req,res)=>{
    const [summary,scorecard]=await Promise.all([db.summary(),rag.scorecard().catch(()=>null)]);
    res.json({...summary,eval:scorecard,circuits:engine.router.states()});
  });
  app.post('/admin/tenants',async(req,res)=>{
    const data=validated(tenantSchema,req.body);
    if(['demo','eval-local','burst','tpm','budget','default'].includes(data.id))throw new Problem(409,'reserved_tenant');
    res.status(201).json(await db.db.tenant.create({data}));
  });
  app.post('/admin/keys',async(req,res)=>{
    const {tenantId,label}=validated(z.object({tenantId:z.string().regex(/^[a-z][a-z0-9_-]{1,47}$/),
      label:labelText(48)}).strict(),req.body);
    res.status(201).json(await db.issue(tenantId,label));
  });
  app.delete('/admin/keys/:id',async(req,res)=>{
    await db.revoke(validated(z.uuid(),req.params.id));
    res.json({revoked:true});
  });
  app.post('/v1/chat/completions',async(req,res)=>{
    const chat=validated(chatSchema,req.body),token=key(req);
    const mode=validated(modeSchema,req.get('X-Cache-Mode')??'exact');
    const injection=req.get('X-Mock-Fault');
    if(injection!==undefined&&(!c.MOCK_LLM||!c.ENABLE_FIXTURES||!matches(req.get('X-Test-Token')??'',c.ADMIN_TOKEN)))
      throw new Problem(403,'faults_disabled');
    const fault=injection===undefined?undefined:validated(faultSchema,injection);
    const controller=new AbortController();
    const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(45000)]);
    res.once('close',()=>{if(!res.writableEnded)controller.abort()});
    const created=Math.floor(Date.now()/1000);
    let initial=true;
    const result=await engine.complete({key:token,mode,chat,signal,fault},chat.stream?
      async(meta,provider,model,text)=>{
        const delta=initial?{role:'assistant',content:text}:{content:text};
        if(initial){
          headers(res,meta,provider);
          res.set('Content-Type','text/event-stream; charset=utf-8').set('X-Accel-Buffering','no');
          initial=false;
        }
        await frame(res,signal,{id:meta.id,object:'chat.completion.chunk',created,model,
          choices:[{index:0,delta,finish_reason:null}]});
      }:undefined);
    const {answer:a,id}=result;
    const usage={prompt_tokens:a.promptTokens,completion_tokens:a.completionTokens,total_tokens:a.promptTokens+a.completionTokens};
    if(chat.stream){
      const envelope={id,model:a.model,object:'chat.completion.chunk',created};
      await frame(res,signal,{...envelope,choices:[{index:0,delta:{},finish_reason:a.finish}]});
      if(chat.stream_options?.include_usage)await frame(res,signal,{...envelope,choices:[],usage});
      await frame(res,signal,'[DONE]');
      res.end();
    }else{
      headers(res,result,a.provider);
      res.set('X-Proxy-Overhead-Ms',result.overhead.toFixed(4));
      res.json({id,model:a.model,object:'chat.completion',created,
        choices:[{index:0,message:{role:'assistant',content:a.content},finish_reason:a.finish}],usage});
    }
  });
  app.get('/admin/requests/:id',async(req,res)=>{
    const id=validated(z.string().regex(/^chatcmpl-[a-f0-9-]{36}$/),req.params.id);
    const row=await db.db.requestLog.findUnique({where:{id}});
    if(!row)throw new Problem(404,'not_found');
    res.json(row);
  });
  app.use((_req,_res,next)=>next(new Problem(404,'not_found')));
  app.use((e:unknown,_req:Request,res:Response,_next:NextFunction)=>{
    if(res.destroyed||res.writableEnded)return;
    if(res.headersSent){
      res.end('data: '+JSON.stringify({error:{code:'stream_interrupted'}})+'\n\n');
      return;
    }
    const status=z.object({status:z.number()}).safeParse(e);
    const code=z.object({code:z.string()}).safeParse(e);
    let error:Problem;
    if(e instanceof Problem)error=e;
    else if(e instanceof ProviderError)error=new Problem(e.code==='timeout'?504:e.code==='rejected'?400:502,'provider_'+e.code);
    else if(status.success&&[400,413,415].includes(status.data.status))error=new Problem(status.data.status,'invalid_body');
    else if(code.success&&code.data.code==='P2002')error=new Problem(409,'already_exists');
    else {
      const trace=randomUUID();
      log.error({trace,type:e instanceof Error?e.name:'unknown',dbCode:code.success&&/^P[0-9]{4}$/.test(code.data.code)?code.data.code:undefined},'dependency_failure');
      error=new Problem(503,'dependency_unavailable',1);
    }
    if(error.retry)res.set('Retry-After',String(error.retry));
    res.status(error.status).json({error:{code:error.code,message:error.code.replaceAll('_',' ')}});
  });
  return {app,close:async()=>{await db.close();if(policy.redis.isOpen)policy.redis.destroy()}};
}
