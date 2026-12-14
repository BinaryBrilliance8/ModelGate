import {randomBytes} from 'node:crypto';
import {PrismaClient,type RequestLog} from '@prisma/client';
import {PrismaPg} from '@prisma/adapter-pg';
import {hash,log,Problem,type Config} from './config.js';

export class Repository {
  readonly db: PrismaClient;
  private pending = new Set<Promise<void>>();
  dropped=0;
  constructor(private cfg:Config) {
    this.db=new PrismaClient({adapter:new PrismaPg({connectionString:cfg.DATABASE_URL,
        max:cfg.PG_POOL,connectionTimeoutMillis:3000,statement_timeout:5000})});
  }
  async bootstrap(){
    const c=this.cfg;
    await this.db.$connect();
    const rows:[string,string|undefined,number,number,number][]=[
      ['demo',c.DEMO_API_KEY,100000,100000000,1000000000],
      ['eval-local',c.EVAL_API_KEY,1000,10000000,100000000],
      ['burst',c.BURST_API_KEY,3,100000,1000000],
      ['tpm',c.TPM_API_KEY,1000,160,1000000],
      ['budget',c.BUDGET_API_KEY,1000,1000000,600]
    ];
    if (!c.ENABLE_FIXTURES){
      await this.db.tenant.upsert({where:{id:'default'},create:{id:'default',name:'Default',rpm:60,tpm:60000,budgetMicros:10000000},update:{}});
      return;
    }
    for(const [id,key,rpm,tpm,budgetMicros] of rows){
      if(!key)throw new Error('missing fixture key');
      await this.db.tenant.upsert({where:{id},create:{id,name:id,rpm,tpm,budgetMicros},update:{}});
      await this.db.apiKey.upsert({where:{hash:hash(key)},create:{hash:hash(key),tenantId:id,prefix:key.slice(0,12),label:'Local fixture'},update:{}});
    }
  }
  async auth(key:string){
    const row=await this.db.apiKey.findUnique({where:{hash:hash(key)},select:{tenant:true,revokedAt:true}});
    if(!row||row.revokedAt||(!this.cfg.ENABLE_FIXTURES&&row.tenant.id!=='default'&&
      ['demo','eval-local','tpm','burst','budget'].includes(row.tenant.id))) throw new Problem(401,'invalid_key');
    return row.tenant;
  }
  async issue(tenantId:string,label:string){
    if(!await this.db.tenant.findUnique({where:{id:tenantId}}))throw new Problem(404,'tenant_not_found');
    const key='mg_'+randomBytes(32).toString('base64url');
    await this.db.apiKey.create({data:{tenantId,label,hash:hash(key),prefix:key.slice(0,12)}});
    return {key};
  }
  async revoke(id:string){
    const r=await this.db.apiKey.updateMany({where:{id,revokedAt:null},data:{revokedAt:new Date()}});
    if(!r.count) throw new Problem(404,'key_not_found');
  }
  // One conditional UPDATE admits the entire hold or none. No read-then-debit race.
  async reserve(id:string,tenantId:string,micros:number){
    if(!Number.isSafeInteger(micros)||micros<=0||micros>2_000_000_000)throw new Problem(402,'budget_exhausted');
    const rows=await this.db.$executeRaw`WITH debit AS (
      UPDATE "Tenant" SET "spentMicros"="spentMicros"+${micros}
      WHERE id=${tenantId} AND "budgetMicros"-"spentMicros">=${micros}
      RETURNING id
    ) INSERT INTO "Reservation"(id,"tenantId",micros) SELECT ${id},id,${micros} FROM debit`;
    if(rows!==1)throw new Problem(402,'budget_exhausted');
  }
  // The unique hold makes repeated settlement harmless after a lost response.
  async settle(id:string,actual:number){
    await this.db.$executeRaw`WITH released AS (
      DELETE FROM "Reservation" WHERE id=${id} RETURNING "tenantId",micros
    ) UPDATE "Tenant" t SET "spentMicros"=t."spentMicros"-r.micros+least(${actual},r.micros)
        FROM released r WHERE t.id=r."tenantId"`;
  }
  // Analytics can be shed. Quota and budget writes are never delegated here.
  record(row:Omit<RequestLog,'createdAt'>){
    if(this.pending.size>=512){this.dropped++;return;}
    const task=this.db.requestLog.create({data:row}).then(()=>{}).catch(()=>{
      this.dropped++;log.warn({id:row.id},'analytics_write_failed');
    }).finally(()=>this.pending.delete(task));
    this.pending.add(task);
  }
  async summary(){
    const [tenants,keys,rows]=await Promise.all([
      this.db.tenant.findMany({orderBy:{id:'asc'}}),
      this.db.apiKey.findMany({select:{id:true,label:true,prefix:true,tenantId:true,createdAt:true,revokedAt:true},orderBy:{createdAt:'desc'},take:500}),
      this.db.requestLog.findMany({orderBy:{createdAt:'desc'},take:1000})
    ]);
    const byLatency=rows.map(r=>r.latencyMs).sort((a,b)=>a-b);
    return {tenants,keys,stats:{requests:rows.length,cacheHits:rows.filter(r=>r.cacheHit).length,
        fallbacks:rows.filter(r=>r.fallback).length,p95Ms:byLatency[Math.ceil(rows.length*.95)-1]??0,
        ttftMs:rows.reduce((n,r)=>n+r.ttftMs,0)/Math.max(1,rows.length),
        costMicros:rows.reduce((n,r)=>n+r.costMicros,0),savedMicros:rows.reduce((n,r)=>n+r.savedMicros,0)}};
  }
  async close(){await Promise.allSettled(this.pending);await this.db.$disconnect()}
}
