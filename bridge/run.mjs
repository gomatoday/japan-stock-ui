// Runs the private repository's operation on a public-repository runner.
// Public logs must stay free of private data: every child process is captured and
// only fixed status words are printed. Operation inputs are read from the event
// file so that they never appear in the step's environment listing.
import {spawnSync} from 'node:child_process';
import {existsSync,readFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const operations=['daily','daily_rs','daily_minervini','daily_comparison','daily_supply','daily_earnings','daily_positions','sbi_holdings_only','tax_update'];
let step='INPUT';
const say=text=>console.log(text);
export function readInputs(eventName,event){
 const i=eventName==='schedule'?{operation:'daily',automatic_daily:true}:eventName==='workflow_dispatch'?event?.inputs??{}:null;
 if(!i)throw Error('EVENT_NOT_ALLOWED');
 const operation=i.operation||'daily',yes=v=>v===true||v==='true';
 if(!operations.includes(operation))throw Error('OPERATION_NOT_ALLOWED');
 const requestId=String(i.request_id??''),revision=String(i.expected_revision??''),payload=String(i.sbi_payload??'');
 if(requestId&&!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(requestId))throw Error('REQUEST_ID_INVALID');
 if(revision&&!/^\d{1,15}$/.test(revision))throw Error('REVISION_INVALID');
 if(payload.length>60000)throw Error('PAYLOAD_TOO_LARGE');
 return {OPERATION:operation,AUTOMATIC_DAILY:eventName==='schedule'||yes(i.automatic_daily)?'1':'0',OWNER_FORM:yes(i.use_owner_form)?'1':'0',REQUEST_ID:requestId,EXPECTED_REVISION:revision,SBI_PAYLOAD:payload};
}
// IRBANK fallback for daily runs goes through the isolated relay: the key never reaches
// this job, only a single-run ticket. Without a ticket the run continues without the fallback.
export async function scopedTicket(env,fetchImpl=fetch){
 const origin=env.STOCK_SCOPED_ORIGIN,url=env.ACTIONS_ID_TOKEN_REQUEST_URL,token=env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
 if(!origin||!url||!token)return null;
 try{
  const call=(target,options)=>fetchImpl(target,{...options,redirect:'error',signal:AbortSignal.timeout(20000)});
  const request=new URL(url);request.searchParams.set('audience',origin+'/production');
  const id=await call(request,{headers:{Authorization:'Bearer '+token}});
  const grant=await call(origin+'/production',{method:'POST',headers:{Authorization:'Bearer '+(await id.json()).value}});
  if(grant.status!==200)return null;
  const ticket=(await grant.json()).ticket;
  return /^[a-f0-9]{64}$/.test(ticket)?ticket:null;
 }catch{return null;}
}
// One fixed word for the owner's scheduled check: whether a price evaluation is still
// waiting. Reading it never changes the outcome of the operation.
export async function evaluationState(source,state,keyText){
 try{
  const {decryptSnapshot}=await import(pathToFileURL(join(source,'src/snapshot-crypto.mjs')).href);
  const snapshot=decryptSnapshot(JSON.parse(readFileSync(join(state,'state.json'),'utf8')),Buffer.from(keyText,'base64'));
  return snapshot.state.pendingPositionEvaluation?'PENDING':'CLEAR';
 }catch{return 'UNKNOWN';}
}
async function main(){
 const source=resolve('private'),temp=resolve(process.env.RUNNER_TEMP);
 const inputs=readInputs(process.env.GITHUB_EVENT_NAME,JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH,'utf8')));
 const env={...process.env,...inputs,REPOSITORY_PUBLIC:'0',TZ:'Asia/Tokyo'};
 delete env.ACTIONS_ID_TOKEN_REQUEST_URL;delete env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;delete env.STOCK_SCOPED_TICKET;
 const run=(command,args,cwd=source,childEnv=env)=>spawnSync(command,args,{cwd,env:childEnv,encoding:'utf8',maxBuffer:64*1024*1024});
 const git=(...args)=>{const r=run('git',args);if(r.status!==0)throw Error('GIT_FAILED');return r.stdout;};
 const worktree=(name,branch)=>{const dir=join(temp,name);git('fetch','-q','origin','refs/heads/'+branch);git('worktree','add','-q','--detach',dir,'FETCH_HEAD');return dir;};
 const operation=inputs.OPERATION;
 say('OPERATION '+operation);
 step='STATE';
 git('config','user.name','stock-system');git('config','user.email','stock-system@users.noreply.github.com');
 const state=worktree('stock-private-state','stock-private-state');
 // A rehearsal computes everything but saves and publishes nothing.
 const dryRun=env.STOCK_DRY_RUN==='1';
 // Progress is encrypted by the private code; losing it never fails the operation.
 if(!dryRun)try{const dir=worktree('stock-run-progress','stock-run-progress');if(git('-C',dir,'ls-files').trim()==='progress.json')env.STOCK_PROGRESS_DIR=dir;}catch{say('PROGRESS_UNAVAILABLE');}
 step='EXECUTE';
 if(operation.startsWith('daily')){
  const ticket=await scopedTicket(process.env);
  if(ticket)env.STOCK_SCOPED_TICKET=ticket;
  say(ticket?'FALLBACK_READY':'FALLBACK_UNAVAILABLE');
 }
 const result=run(process.execPath,['scripts/cloud-production.mjs',operation,state,join(temp,'inbox.json')]);
 const output=(result.stdout??'')+'\n'+(result.stderr??'');
 if(result.status!==0)throw Error(output.match(/^CLOUD_OPERATION_FAILED ([A-Z_]+)$/m)?.[1]??'OPERATION_FAILED');
 say('EXECUTED');
 if(dryRun){say('DRY_RUN_NOT_SAVED');return;}
 step='PUBLISH';
 if(env.STOCK_VIEW_ENABLED==='1'){
  const r=run('bash',['scripts/publish-position-view.sh',state,join(temp,'position-view-worktree')]);
  if(r.status!==0)throw Error('PUBLISH_FAILED');
 }else{
  git('-C',state,'add','--','state.json');
  if(existsSync(join(state,'public-portfolio.json')))git('-C',state,'add','--','public-portfolio.json');
  if(git('-C',state,'diff','--cached','--name-only').trim()){
   git('-C',state,'commit','-q','-m','Private state update '+env.GITHUB_RUN_ID);
   git('-C',state,'push','-q','origin','HEAD:refs/heads/stock-private-state');
  }
 }
 say('EVALUATION_STATE '+await evaluationState(source,state,env.STOCK_STATE_KEY));
 say('COMPLETED');
}
if(process.argv[1]&&resolve(process.argv[1])===resolve(new URL(import.meta.url).pathname)){
 // Only fixed upper-case codes reach the public log; messages can carry data.
 try{await main();}catch(e){say('BRIDGE_FAILED '+step+' '+(/^[A-Z][A-Z0-9_]{2,60}$/.test(e?.message??'')?e.message:'UNEXPECTED'));process.exitCode=1;}
}
