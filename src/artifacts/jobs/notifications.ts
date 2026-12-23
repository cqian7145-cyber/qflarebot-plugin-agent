import type { ArtifactJobRecord } from './state.js'
export interface ArtifactJobNotifier { queued(jobId:string):Promise<void>; completed(job:ArtifactJobRecord):Promise<void>; failed(job:ArtifactJobRecord):Promise<void>; progress?(jobId:string,stage:string,percent:number):Promise<void> }
/** Notifications are injected by the host adapter; job processing never depends on QQ being available. */
export async function notifyArtifactJobSafely(notify:(()=>Promise<void>)|undefined,logger:{warn(message:string,meta?:unknown):void},jobId:string):Promise<void>{
 if(!notify)return
 try{await notify()}catch(error){logger.warn('Artifact job notification failed',{jobId,error:error instanceof Error?error.message:String(error)})}
}
