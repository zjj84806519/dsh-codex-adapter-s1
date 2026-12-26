import {readFileSync,appendFileSync,existsSync,mkdirSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {hostname} from 'node:os';
import {dirname,join} from 'node:path';
import {spawn} from 'node:child_process';
import {createHubClient,readHubUrl} from './hub.mjs';
import {randomUUID} from 'node:crypto';
import {requirePython,runBounded} from './preflight.mjs';
import {runLoop} from './loop.mjs';
const configFile=process.argv[2];if(!configFile)throw Error('service config required');const c=JSON.parse(readFileSync(configFile,'utf8'));
if(c.receiverId!=='win-queue'||c.whitelist.length!==1||c.whitelist[0]!=='__WINDOWS_THREAD__')throw Error('production allowlist mismatch');
mkdirSync(c.journalDir,{recursive:true});const log=s=>appendFileSync(join(c.stateDir,'receiver.log'),JSON.stringify({at:new Date().toISOString(),pid:process.pid,message:s})+'\n');
const binding=JSON.parse(readFileSync(c.bindingFile,'utf8'));if(binding.receiver_id!==c.receiverId)throw Error('binding mismatch');
const hub=createHubClient({hubUrl:()=>readHubUrl(c.hubConfigFile),hubToken:readFileSync(c.hubTokenFile,'utf8').trim(),receiverId:c.receiverId,receiverToken:binding.receiver_token});
// Preflight runs before claiming, so failure never consumes a receipt.
let cliProof=null;
const python=requirePython(c.preflightPython);
const pythonHash=()=>createHash('sha256').update(readFileSync(python)).digest('hex');
if(!/^[a-f0-9]{64}$/.test(c.preflightPythonSha256??'')||pythonHash()!==c.preflightPythonSha256)throw Error('Python identity proof missing or changed');
const ctl=new AbortController();for(const sig of ['SIGINT','SIGTERM'])process.on(sig,()=>ctl.abort());
const runId=randomUUID();
const stopFile=join(c.stateDir,'receiver-stop.json');
const stopWatch=setInterval(()=>{try{const s=JSON.parse(readFileSync(stopFile,'utf8'));if(s.runId===runId&&s.pid===process.pid)ctl.abort();}catch{}},100);
const cliHash=()=>createHash('sha256').update(readFileSync(c.codexCli)).digest('hex');
const preflight=async()=>{
 if(pythonHash()!==c.preflightPythonSha256)throw Error('Python identity changed');
 const v=await runBounded(python,[fileURLToPath(new URL('../mcp/runtime.py',import.meta.url)),c.codexCli],{signal:ctl.signal});
 if(ctl.signal.aborted)throw Error('receiver stopped');
 if(v.ok!==true)throw Error('CLI preflight rejected: '+String(v.reason||'invalid-proof'));
 if(v.cli?.sha256!==cliHash())throw Error('CLI changed during preflight');
 cliProof=v;
};
const claim=hub.claim;hub.claim=async args=>{await preflight();if(ctl.signal.aborted)throw Error('receiver stopped');return claim(args);};
const runQueue=args=>new Promise(resolve=>{
 if(args[0]!=='queue'||args[1]!=='--thread'||args[2]!==c.whitelist[0]||args.includes('--resume'))throw Error('queue target mismatch');
 if(ctl.signal.aborted||!cliProof||cliProof.cli.sha256!==cliHash())return resolve({code:-1,stderr:'CLI identity changed; no submit'});
 const child=spawn(c.codexCli,args,{windowsHide:true,stdio:['ignore','pipe','pipe']});let stdout='',stderr='',settled=false;
 const finish=v=>{if(settled)return;settled=true;clearTimeout(timer);resolve(v);};
 const timer=setTimeout(()=>{child.kill();finish({code:-1,signal:'TIMEOUT',stdout,stderr:'unknown queue outcome; never resend'});},30000);
 child.stdout.on('data',b=>stdout+=b);child.stderr.on('data',b=>stderr+=b);child.on('error',()=>finish({code:-1,stdout,stderr:'queue launch outcome unknown'}));child.on('close',(code,signal)=>finish({code:code??-1,signal,stdout,stderr}));
});
writeFileSync(join(c.stateDir,'receiver-process.json'),JSON.stringify({pid:process.pid,startedAt:new Date().toISOString(),runId}));
try{await runLoop({config:c,hub,runQueue,verifyHostname:async()=>({ok:true,hostname:hostname()}),signal:ctl.signal,log,onResult:r=>appendFileSync(join(c.stateDir,'delivery-events.jsonl'),JSON.stringify({at:new Date().toISOString(),owner:r.owner,jobId:r.claimed.record.jobId,dispatchId:r.claimed.record.dispatchId,result:r.result})+'\n')});}finally{clearInterval(stopWatch);}
