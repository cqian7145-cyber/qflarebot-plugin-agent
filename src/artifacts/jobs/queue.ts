import type { PluginDB } from '@qqbot/sdk'
import type { ArtifactJobPayload } from './state.js'
import { ensureArtifactJobSchema, insertArtifactJob } from './store.js'
export async function enqueueArtifactJob(db:PluginDB,payload:ArtifactJobPayload,options:{id?:string;maxAttempts?:number}={}):Promise<{jobId:string;status:'queued'}>{
 await ensureArtifactJobSchema(db)
 const jobId=options.id ?? `art_${crypto.randomUUID().replace(/-/g,'')}`
 await insertArtifactJob(db,{id:jobId,payload,now:Date.now(),maxAttempts:options.maxAttempts})
 return {jobId,status:'queued'}
}
