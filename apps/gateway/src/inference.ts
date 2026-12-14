import {randomUUID} from 'node:crypto';
import {log,Problem,type Chat,type Config} from './config.js';
import {createRouter,estimatePromptTokens,type ProviderInput,type ProviderEvent} from './providers/index.js';
import type {Policy,Completion,Lookup} from './policy.js';
import type {Retrieval} from './rag.js';
import type {Repository} from './repository.js';
import type {telemetry} from './metrics.js';

export type Result={id:string;answer:Completion;ttft:number;overhead:number;decision:'hit'|'miss'|'bypass';kind?:string};
type Params={key:string;chat:Chat;signal:AbortSignal;mode:'off'|'exact'|'semantic';fault?:ProviderInput['fault']};
type Token=(meta:Pick<Result,'id'|'ttft'|'kind'|'decision'>,provider:string,model:string,text:string)=>Promise<void>;

export class Inference {
  readonly router;
  constructor(private c:Config,private db:Repository,private policy:Policy,private rag:Retrieval,
              private metrics:ReturnType<typeof telemetry>){
    this.router=createRouter({mock:c.MOCK_LLM,primary:c.PRIMARY_PROVIDER,openaiKey:c.OPENAI_API_KEY||undefined,
      groqKey:c.GROQ_API_KEY||undefined,openaiModel:c.OPENAI_MODEL,groqModel:c.GROQ_MODEL,mockLatencyMs:c.MOCK_LATENCY_MS,
      mockTokenDelayMs:c.MOCK_TOKEN_DELAY_MS,cooldownMs:c.BREAKER_COOLDOWN_MS,firstTimeoutMs:c.FIRST_TIMEOUT_MS});
  }
  async complete(p:Params,onToken?:Token):Promise<Result>{
    const start=performance.now(),id='chatcmpl-'+randomUUID();
    const {chat,signal,mode,fault}=p;
    const tenant=await this.db.auth(p.key);
    // Protect retrieval even on empty collections. The generation bucket below
    // additionally accounts for the exact retrieved context.
    if(chat.rag_collection_id)await this.policy.admit({...tenant,id:'retrieval:'+tenant.id},0);
    const evidence=chat.rag_collection_id?await this.rag.retrieve(tenant.id,chat.rag_collection_id,chat.messages.at(-1)!.content):undefined;
    const input:ProviderInput={messages:chat.messages,evidence,maxTokens:chat.max_tokens,temperature:chat.temperature,
      primary:chat.model==='auto'?this.c.PRIMARY_PROVIDER:chat.model,signal,fault};
    const prompt=estimatePromptTokens(input);
    await this.policy.admit(tenant,prompt+input.maxTokens);
    const eligible=mode!=='off'&&!fault&&chat.temperature===0;
    let lookup:Lookup|undefined;
    if(eligible) {
      try {lookup=await this.policy.lookup(tenant.id,chat,input,mode==='semantic')}
      catch {log.warn({id},'cache_read_unavailable')}
    }
    const hit=lookup?.match,decision=hit?'hit':lookup?'miss':'bypass';
    let answer:Completion,ttft=0,upstream=0;
    if(hit){
      answer=hit;
      ttft=performance.now()-start;
      await onToken?.({id,ttft,kind:lookup?.kind,decision},hit.provider,hit.model,hit.content);
    }else{
      const c=this.c;
      const hold=Math.ceil(prompt*Math.max(c.OPENAI_INPUT_USD_M,c.GROQ_INPUT_USD_M)+chat.max_tokens*Math.max(c.OPENAI_OUTPUT_USD_M,c.GROQ_OUTPUT_USD_M));
      signal.throwIfAborted();
      await this.db.reserve(id,tenant.id,hold);
      let debit=0;
      try {
        const iterator=this.router.run(input);
        let content='',end:Extract<ProviderEvent,{type:'done'}>|undefined;
        try {
          while(true){
            const before=performance.now();
            const event=await iterator.next();
            upstream+=performance.now()-before;
            if(event.done)break;
            const chunk=event.value;
            if(chunk.type==='done'){end=chunk;continue}
            if(!ttft)ttft=performance.now()-start;
            // On a paid stream a client can disappear before final usage.
            // Keep the conservative reservation once any paid text arrives.
            if(!c.MOCK_LLM)debit=hold;
            content+=chunk.text;
            await onToken?.({id,ttft,decision},chunk.provider,chunk.model,chunk.text);
          }
        } finally {await iterator.return(undefined)}
        if(!end)throw new Problem(502,'missing_terminator');
        const promptTokens=end.usage?.promptTokens??prompt;
        const completionTokens=end.usage?.completionTokens??Math.min(input.maxTokens,Buffer.byteLength(content));
        const groq=end.provider.endsWith('groq');
        const price=promptTokens*(groq?c.GROQ_INPUT_USD_M:c.OPENAI_INPUT_USD_M)
          +completionTokens*(groq?c.GROQ_OUTPUT_USD_M:c.OPENAI_OUTPUT_USD_M);
        if(price>hold)log.warn({id},'usage_exceeds_reservation');
        debit=Math.min(Math.ceil(price),hold);
        answer={provider:end.provider,model:end.model,finish:end.finishReason,fallback:end.fallback,
          content,promptTokens,completionTokens,costMicros:debit};
      } finally {
        try {await this.db.settle(id,debit)}
        catch {log.error({id},'reservation_unsettled');throw new Problem(503,'settlement_failed')}
      }
      if(lookup)await this.policy.save(lookup,answer).catch(()=>log.warn({id},'cache_write_unavailable'));
    }
    const latency=performance.now()-start,overhead=Math.max(0,latency-upstream);
    const costMicros=hit?0:answer.costMicros,savedMicros=hit?answer.costMicros:0;
    this.db.record({id,tenantId:tenant.id,provider:answer.provider,promptTokens:answer.promptTokens,
      completionTokens:answer.completionTokens,costMicros,savedMicros,ttftMs:ttft,latencyMs:latency,
      overheadMs:overhead,cacheHit:!!hit,fallback:answer.fallback});
    const m=this.metrics;
    m.cache.inc({decision});
    if(answer.fallback)m.fallback.inc();
    m.ttft.observe(ttft/1000);m.latency.observe(latency/1000);
    if(!hit)m.overhead.observe(overhead/1000);
    m.spent.inc(costMicros/1e6);m.saved.inc(savedMicros/1e6);
    return {id,answer,ttft,overhead,decision,kind:lookup?.kind};
  }
}
