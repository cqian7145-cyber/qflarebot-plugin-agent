import type { PluginDB } from '@qqbot/sdk'
import type { ArtifactJobPayload, ArtifactJobRecord, ArtifactJobStatus, ArtifactJobStage } from './state.js'

export async function ensureArtifactJobSchema(db: PluginDB): Promise<void> {
  await db.exec(`CREATE TABLE IF NOT EXISTS {artifact_async_jobs} (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, user_conversation TEXT NOT NULL, request_hash TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL, stage TEXT NOT NULL DEFAULT 'queued', payload_json TEXT NOT NULL,
    artifact_id TEXT, filename TEXT, error_message TEXT, delivery_status TEXT NOT NULL DEFAULT 'pending',
    delivery_error TEXT, delivery_attempt INTEGER NOT NULL DEFAULT 0, delivery_max_attempts INTEGER NOT NULL DEFAULT 5, delivery_lease_owner TEXT, delivery_lease_expires_at INTEGER, delivered_at INTEGER,
    attempt INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 3, lease_owner TEXT, lease_expires_at INTEGER,
    progress INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    next_run_at INTEGER NOT NULL, completed_at INTEGER
  ) WITHOUT ROWID`)
  // Additive upgrade for installations created before delivery attempt caps existed.
  // Ignore only SQLite's duplicate-column response; never hide D1 outages or malformed migrations.
  try {
    await db.exec('ALTER TABLE {artifact_async_jobs} ADD COLUMN delivery_max_attempts INTEGER NOT NULL DEFAULT 5')
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (!/duplicate column name:\s*delivery_max_attempts/i.test(message)) throw error
  }
  for (const [column, definition] of [
    ['delivery_lease_owner', 'TEXT'],
    ['delivery_lease_expires_at', 'INTEGER'],
  ] as const) {
    try {
      await db.exec(`ALTER TABLE {artifact_async_jobs} ADD COLUMN ${column} ${definition}`)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (!new RegExp(`duplicate column name:\\s*${column}`, 'i').test(message)) throw error
    }
  }
  try {
    await db.exec("ALTER TABLE {artifact_async_jobs} ADD COLUMN request_hash TEXT NOT NULL DEFAULT ''")
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (!/duplicate column name:\s*request_hash/i.test(message)) throw error
  }
  await db.exec('CREATE INDEX IF NOT EXISTS {artifact_async_jobs_due_idx} ON {artifact_async_jobs}(status, next_run_at, created_at)')
  await db.exec('CREATE INDEX IF NOT EXISTS {artifact_async_jobs_conversation_idx} ON {artifact_async_jobs}(user_conversation, created_at)')
}
export async function insertArtifactJob(db: PluginDB, input: { id:string; payload:ArtifactJobPayload; now:number; maxAttempts?:number; requestHash?:string }): Promise<number> {
  const result = await db.run(`INSERT INTO {artifact_async_jobs}
    (id,user_id,user_conversation,status,stage,payload_json,filename,attempt,max_attempts,progress,created_at,updated_at,next_run_at,request_hash)
    VALUES (?,?,?,'queued','queued',?,?,0,?,0,?,?,?,?) ON CONFLICT(id) DO NOTHING`,
    input.id,input.payload.actor.userId,input.payload.actor.conversationId,JSON.stringify(input.payload),input.payload.filename ?? null,input.maxAttempts ?? 3,input.now,input.now,input.now,input.requestHash ?? '')
  return result.changes
}
export async function getArtifactJob(db:PluginDB,id:string,userConversation:string):Promise<ArtifactJobRecord|null> {
  return await db.first<ArtifactJobRecord>('SELECT * FROM {artifact_async_jobs} WHERE id = ? AND user_conversation = ? LIMIT 1',id,userConversation) ?? null
}
export async function listArtifactJobs(db:PluginDB,userConversation:string,limit=10):Promise<ArtifactJobRecord[]> {
  return db.all<ArtifactJobRecord>('SELECT * FROM {artifact_async_jobs} WHERE user_conversation = ? ORDER BY created_at DESC LIMIT ?',userConversation,Math.max(1,Math.min(50,limit)))
}
export async function updateArtifactJob(db:PluginDB,id:string,patch:{status?:ArtifactJobStatus;stage?:ArtifactJobStage;progress?:number;artifactId?:string;filename?:string;errorMessage?:string|null;deliveryStatus?:'pending'|'sending'|'delivered'|'failed'|'not_requested';deliveryError?:string|null;deliveryAttempt?:number;deliveredAt?:number|null;leaseOwner?:string|null;leaseExpiresAt?:number|null;nextRunAt?:number;completedAt?:number|null},now=Date.now()):Promise<boolean> {
 const sets:string[]=[]; const values:Array<string|number|null>=[]
 const fields:[keyof typeof patch,string][]=[['status','status'],['stage','stage'],['progress','progress'],['artifactId','artifact_id'],['filename','filename'],['errorMessage','error_message'],['deliveryStatus','delivery_status'],['deliveryError','delivery_error'],['deliveryAttempt','delivery_attempt'],['deliveredAt','delivered_at'],['leaseOwner','lease_owner'],['leaseExpiresAt','lease_expires_at'],['nextRunAt','next_run_at'],['completedAt','completed_at']]
 for(const [key,column] of fields) if(patch[key]!==undefined){sets.push(column+' = ?');values.push(patch[key])}
 if(!sets.length)return false
 sets.push('updated_at = ?');values.push(now,id)
 const result=await db.run(`UPDATE {artifact_async_jobs} SET ${sets.join(', ')} WHERE id = ?`,...values)
 return result.changes>0
}
export async function listDueArtifactDeliveries(db:PluginDB,now=Date.now(),limit=10):Promise<ArtifactJobRecord[]>{
 return db.all<ArtifactJobRecord>(`SELECT * FROM {artifact_async_jobs}
  WHERE status='completed' AND delivery_status IN ('pending','failed')
  AND delivery_attempt<delivery_max_attempts AND next_run_at<=? ORDER BY updated_at LIMIT ?`,now,Math.max(1,Math.min(50,limit)))
}
/** Reclaim abandoned sending attempts. A prior send may have reached QQ; retry is at-least-once. */
/** Reclaim only delivery attempts whose explicit lease has expired. */
export async function recoverStaleArtifactDeliveries(db:PluginDB,now=Date.now(),staleMs=120_000,limit=25):Promise<number>{
 const result=await db.run(`UPDATE {artifact_async_jobs}
  SET delivery_status='failed',delivery_error='Delivery lease expired; previous send outcome may be unknown',
      delivery_lease_owner=NULL,delivery_lease_expires_at=NULL,updated_at=?,next_run_at=?
  WHERE id IN (SELECT id FROM {artifact_async_jobs}
    WHERE status='completed' AND delivery_status='sending'
      AND delivery_lease_expires_at IS NOT NULL AND delivery_lease_expires_at<=?
    ORDER BY delivery_lease_expires_at LIMIT ?)`,
  now,now,now,Math.max(1,Math.min(100,limit)))
 return result.changes
}
/** Atomically reserve a delivery attempt; only generated jobs with pending/failed delivery can be claimed. */
export async function claimArtifactDelivery(db:PluginDB,id:string,workerId:string,now=Date.now(),leaseMs=90_000):Promise<boolean>{
 const result=await db.run(`UPDATE {artifact_async_jobs}
   SET delivery_status='sending',delivery_attempt=delivery_attempt+1,delivery_error=NULL,delivery_lease_owner=?,delivery_lease_expires_at=?,updated_at=?
   WHERE id=? AND status='completed' AND delivery_status IN ('pending','failed') AND delivery_attempt<delivery_max_attempts`,workerId,now+leaseMs,now,id)
 return result.changes>0
}
/** Persist the outcome independently; never changes generation status or triggers Provider regeneration. */
export async function finishArtifactDelivery(db:PluginDB,id:string,outcome:{ok:boolean;error?:string},now=Date.now()):Promise<boolean>{
 const result=await db.run(`UPDATE {artifact_async_jobs}
   SET delivery_status=?,delivery_error=?,delivered_at=?,delivery_lease_owner=NULL,delivery_lease_expires_at=NULL,next_run_at=?,updated_at=?
   WHERE id=? AND status='completed' AND delivery_status='sending'`,
   outcome.ok?'delivered':'failed',outcome.ok?null:(outcome.error ?? 'QQ delivery failed'),outcome.ok?now:null,
   outcome.ok?now:now+60_000,now,id)
 return result.changes>0
}
export async function incrementArtifactJobAttempt(db:PluginDB,id:string):Promise<void>{await db.run('UPDATE {artifact_async_jobs} SET attempt = attempt + 1, updated_at = ? WHERE id = ?',Date.now(),id)}
