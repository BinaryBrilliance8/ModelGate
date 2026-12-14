import {createClient} from 'redis';
import {z} from 'zod';
import {hash,log,Problem,type Config,type Chat} from './config.js';
import type {Retrieval} from './rag.js';
import type {ProviderInput} from './providers/index.js';

// One Redis clock, one re-fill, all-or-nothing debit. Rejected requests do not
// consume the other balance or race with an outstanding HTTP request.
const bucket=`
local t=redis.call('TIME')
local now=tonumber(t[1])+tonumber(t[2])/1000000
local rcap,tcap,charge=tonumber(ARGV[1]),tonumber(ARGV[2]),tonumber(ARGV[3])
local prior=redis.call('HMGET',KEYS[1],'r','t','clock')
local last=tonumber(prior[3]) or now
local elapsed=math.max(0,now-last)/60
local r=math.min(rcap,(tonumber(prior[1]) or rcap)+elapsed*rcap)
local v=math.min(tcap,(tonumber(prior[2]) or tcap)+elapsed*tcap)
if charge>tcap then return -1 end
if r<1 or v<charge then
 return math.max(1,math.ceil(60*math.max((1-r)/rcap,(charge-v)/tcap)))
end
redis.call('HSET',KEYS[1],'r',r-1,'t',v-charge,'clock',math.max(last,now))
redis.call('EXPIRE',KEYS[1],121)
return 0`;
export const completion=z.object({
  content:z.string().max(262144),provider:z.enum(['mock-openai','mock-groq','openai','groq']),
  model:z.string(),finish:z.enum(['stop','length','content_filter']),fallback:z.boolean(),
  promptTokens:z.number().int().nonnegative(),completionTokens:z.number().int().nonnegative(),
  costMicros:z.number().int().nonnegative()
});
export type Completion=z.infer<typeof completion>;
export type Lookup={key:string;group:string;vector?:number[];match?:Completion;kind?:'exact'|'semantic'};
const entry=z.object({expires:z.number(),embedding:z.array(z.number()).length(768),result:completion});
export function cosine(x:number[],y:number[]){
  if(!x.length||x.length!==y.length)return -1;
  let n=0,a=0,b=0;
  for(let i=0;i<x.length;i++){n+=x[i]*y[i];a+=x[i]*x[i];b+=y[i]*y[i]}
  return a&&b?n/Math.sqrt(a*b):-1;
}
export function identity(c:Config,tenant:string,chat:Chat,input:ProviderInput){
  const scope=hash(JSON.stringify(['v1',tenant,c.MOCK_LLM,c.OPENAI_MODEL,c.GROQ_MODEL,input.primary,
    chat.model,chat.messages.slice(0,-1),chat.max_tokens,chat.temperature,chat.rag_collection_id,input.evidence]));
  const group='mg:cache:{'+scope+'}';
  return {group,key:group+':'+hash(chat.messages.at(-1)!.content)};
}
export class Policy {
  readonly redis;
  constructor(private cfg:Config,private rag:Retrieval){
    this.redis=createClient({url:cfg.REDIS_URL,disableOfflineQueue:true,commandsQueueMaxLength:1024,
      socket:{connectTimeout:1500,reconnectStrategy:retries=>Math.min(3000,100*(1+retries))}});
    this.redis.on('error',()=>log.warn('redis_connection_error'));
  }
  async admit(tenant:{id:string;rpm:number;tpm:number},charge:number){
    const reply=await this.redis.eval(bucket,{keys:['mg:quota:'+tenant.id],arguments:[tenant.rpm,tenant.tpm,charge].map(String)});
    const wait=z.number().int().parse(reply);
    if(wait<0)throw new Problem(429,'request_exceeds_token_capacity',60);
    if(wait>0)throw new Problem(429,'quota_exceeded',wait);
  }
  async lookup(tenant:string,chat:Chat,input:ProviderInput,semantic:boolean):Promise<Lookup>{
    const id=identity(this.cfg,tenant,chat,input);
    const exact=await this.redis.get(id.key);
    if(exact)return {...id,match:completion.parse(JSON.parse(exact)),kind:'exact'};
    if(!semantic||chat.messages.length!==1||input.evidence)return id;
    const vector=await this.rag.embed(tenant,chat.messages[0].content);
    const candidates=await this.redis.lRange(id.group,0,31);
    let best=this.cfg.SEMANTIC_THRESHOLD,match:Completion|undefined;
    for(const raw of candidates){
      const row=entry.parse(JSON.parse(raw));
      if(row.expires<=Date.now())continue;
      const score=cosine(vector,row.embedding);
      if(score>=best){match=row.result;best=score}
    }
    return {...id,vector,match,kind:match?'semantic':undefined};
  }
  async save(key:Lookup,result:Completion){
    const raw=JSON.stringify(result);
    if(result.fallback||result.finish!=='stop'||Buffer.byteLength(raw)>65536)return;
    const batch=this.redis.multi().set(key.key,raw,{EX:300});
    if(key.vector){
      const entry=JSON.stringify({expires:Date.now()+300000,embedding:key.vector,result});
      batch.lPush(key.group,entry).lTrim(key.group,0,31).expire(key.group,300);
    }
    await batch.exec();
  }
}
