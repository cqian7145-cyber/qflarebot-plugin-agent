import type { PluginDB } from '@qqbot/sdk'
import { ensureArtifactJobSchema } from './store.js'
/** Requeue expired leases; idempotent and safe to call from the minute cron. */
export async function recoverExpiredArtifactJobs(db:PluginDB,now=Date.now(),maxRows=25):Promise<number>{
 await ensureArtifactJobSchema(db)
 const result=await db.run(`UPDATE {artifact_async_jobs}
 SET status=CASE WHEN attempt>=max_attempts THEN 'failed' ELSE 'queued' END,
 stage=CASE WHEN attempt>=max_attempts THEN 'failed' ELSE 'queued' END,
 error_message=CASE WHEN attempt>=max_attempts THEN 'Worker lease expired; retry budget exhausted' ELSE 'Worker lease expired; recovered' END,
 lease_owner=NULL,lease_expires_at=NULL,
 next_run_at=?,completed_at=CASE WHEN attempt>=max_attempts THEN ? ELSE NULL END,updated_at=?
 WHERE id IN (SELECT id FROM {artifact_async_jobs} WHERE status='running' AND lease_expires_at IS NOT NULL AND lease_expires_at<=? ORDER BY lease_expires_at LIMIT ?)`,now,now,now,now,Math.max(1,Math.min(100,maxRows)))
 return result.changes
}
