import {fork,execFileSync} from 'node:child_process';
import {readJSON} from '../engine/json.mjs';
import path from 'node:path';
export const stoppedError=()=>Object.assign(Error('Migration stopped. Saved checkpoints are retained.'),{code:'USER_STOPPED'});
const children=new Set(),stopping=new Set();
let shuttingDown=false;

function signalWorker(child,signal){
 if(!child.pid)return;
 try{
  if(process.platform==='win32')execFileSync('taskkill',['/pid',String(child.pid),'/T','/F'],{stdio:'ignore'});
  else process.kill(-child.pid,signal);
 }catch(error){if(error.code!=='ESRCH')child.kill(signal);}
}

function stopWorker(child){
 if(!child.pid||stopping.has(child))return;
 stopping.add(child);
 let force;
 const retry=setTimeout(()=>{
  signalWorker(child,'SIGINT');
  force=setTimeout(()=>signalWorker(child,'SIGKILL'),500);
 },3500);
 child.once('close',()=>{stopping.delete(child);clearTimeout(retry);clearTimeout(force);});
 // Playwright launches Chromium in its own process group. SIGINT gives its
 // worker-side cleanup handler a chance to close that browser and its profile.
 signalWorker(child,'SIGINT');
}

process.once('exit',()=>{for(const child of children)signalWorker(child,'SIGKILL');});
for(const signal of ['SIGTERM','SIGINT'])process.once(signal,()=>{
 if(shuttingDown)return;
 shuttingDown=true;
 const closed=[...children].map(child=>new Promise(resolve=>child.once('close',resolve)));
 for(const child of children)stopWorker(child);
 void Promise.all(closed).then(()=>process.exit(0));
});

export async function runMigration(url,dir,options,{signal,event=()=>{},onControl=()=>{},worker=new URL('./migration-worker.mjs',import.meta.url)}={}){
 if(shuttingDown)throw stoppedError();
 signal?.throwIfAborted();
 await new Promise((resolve,reject)=>{
  const child=fork(worker,[],{detached:process.platform!=='win32',stdio:['ignore','inherit','inherit','ipc'],serialization:'advanced'});children.add(child);
  let error,done=false;
  const stop=()=>{error=stoppedError();stopWorker(child);};signal?.addEventListener('abort',stop,{once:true});
  child.on('message',message=>{
   if(signal?.aborted||error)return;
   try {
    if(message.event)event(message.event.stage,message.event.counts);
    if(message.error)error=Object.assign(Error(message.error.message),{code:message.error.code,retryAfterMs:message.error.retryAfterMs,requiredFreeBytes:message.error.requiredFreeBytes});
    if(message.done)done=true;
   } catch(e) {error=e;stopWorker(child);}
  });
  child.once('error',e=>{error=e;});
  child.once('close',()=>{children.delete(child);signal?.removeEventListener('abort',stop);if(signal?.aborted)reject(stoppedError());else if(error||!done)reject(error||Error('Migration worker exited before completion'));else resolve();});
  try{
   onControl({continueBrowser:()=>child.connected&&child.send({browserContinue:true})});
   if(signal?.aborted)stop();else child.send({url,dir,options});
  }catch(e){error=e;stopWorker(child);}
 });
 return {report:await readJSON(path.join(dir,'report.json'))};
}
