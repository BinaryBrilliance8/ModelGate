import {z} from 'zod';
import {Problem,type Config} from './config.js';
const vector=z.object({embedding:z.array(z.number().finite()).length(768)});
const results=z.object({results:z.array(z.object({id:z.string().min(1),title:z.string(),text:z.string().max(16000),score:z.number()})).max(5)});
export class Retrieval {
  constructor(private c:Config) {}
  private async send(path:string, tenantId:string,body?:object){
    const r=await fetch(this.c.RAG_URL+path,{method:body?'POST':'GET',signal:AbortSignal.timeout(3500),
      headers:{Authorization:'Bearer '+this.c.INTERNAL_TOKEN,'X-Tenant-Id':tenantId,'Content-Type':'application/json'},
      body:body?JSON.stringify(body):undefined});
    if(!r.ok){await r.body?.cancel();throw new Problem(503,'retrieval_unavailable')}
    return (await r.json()) as unknown;
  }
  async retrieve(tenant:string,collection_id:string,query:string){
    const data=results.parse(await this.send('/retrieve',tenant,{collection_id,query,k:5,mode:'hybrid'}));
    if(!data.results.length) throw new Problem(404,'no_matching_documents');
    return data.results.map(({id,text})=>({id,text}));
  }
  async embed(tenant:string,text:string){
    return vector.parse(await this.send('/embed',tenant,{text})).embedding;
  }
  async scorecard(){
    return z.record(z.string(),z.unknown()).parse(await this.send('/eval/latest','eval-local'));
  }
}
