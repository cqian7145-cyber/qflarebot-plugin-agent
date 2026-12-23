import type { PluginDB } from '@qqbot/sdk'
import type { ArtifactJobPayload, ArtifactJobRecord } from './state.js'
import { ensureArtifactJobSchema, updateArtifactJob } from './store.js'

export interface ArtifactJobProcessor { process(job:ArtifactJobRecord,payload:ArtifactJobPayload):Promise<{artifactId:string;filename:string;deliveryStatus?:'pending'|'delivered'|'failed'|'not_requested';deliveryError?:string}> }
export interface ArtifactJobWorkerOptions { db:PluginDB; processor:ArtifactJobProcessor; workerId:string; leaseMs?:number; now?:()=>number }
/** Claim one due job using a single conditional UPDATE, safe across concurrent cron invocations. */
export async function claimArtifactJob(db:PluginDB,workerId:string,leaseMs=90_000,now=Date.now()):Promise<ArtifactJobRecord|null>{
 await ensureArtifactJobSchema(db)
 const row=await db.first<ArtifactJobRecord>(`UPDATE {artifact_async_jobs}
 SET status='running',stage='generating',lease_owner=?,lease_expires_at=?,attempt=attempt+1,updated_at=?
 WHERE id=(SELECT id FROM {artifact_async_jobs} WHERE status IN ('queued','retry_wait') AND next_run_at<=? AND (lease_expires_at IS NULL OR lease_expires_at<=?) ORDER BY created_at LIMIT 1)
 AND status IN ('queued','retry_wait') RETURNING *`,workerId,now+leaseMs,now,now,now)
 return row ?? null
}
export async function runOneArtifactJob(options:ArtifactJobWorkerOptions):Promise<boolean>{
 const now=options.now?.() ?? Date.now(); const leaseMs=options.leaseMs ?? 90_000
 const job=await claimArtifactJob(options.db,options.workerId,leaseMs,now); if(!job)return false
 let payload:ArtifactJobPayload
 try{payload=JSON.parse(job.payload_json) as ArtifactJobPayload}catch(error){await updateArtifactJob(options.db,job.id,{status:'failed',stage:'failed',errorMessage:'任务载荷损坏',leaseOwner:null,leaseExpiresAt:null,completedAt:now},now);return true}
 try{
  const result=await options.processor.process(job,payload)
  await updateArtifactJob(options.db,job.id,{status:'completed',stage:'completed',progress:100,artifactId:result.artifactId,filename:result.filename,deliveryStatus:result.deliveryStatus ?? 'pending',deliveryError:result.deliveryError ?? null,deliveredAt:result.deliveryStatus === 'delivered' ? Date.now() : null,leaseOwner:null,leaseExpiresAt:null,completedAt:Date.now()},Date.now())
 }catch(error){
  const message=error instanceof Error?error.message:String(error); const retry=job.attempt<job.max_attempts
  const backoff=Math.min(15*60_000,30_000*Math.pow(2,Math.max(0,job.attempt-1)))
  await updateArtifactJob(options.db,job.id,{status:retry?'retry_wait':'failed',stage:'failed',errorMessage:message,leaseOwner:null,leaseExpiresAt:null,nextRunAt:Date.now()+(retry?backoff:0),completedAt:retry?null:Date.now()},Date.now())
 }
 return true
}
