import {spawn} from 'node:child_process';
import {win32} from 'node:path';
export function requirePython(path){
 if(typeof path!=='string'||!win32.isAbsolute(path)||!/^\w:\\|^\w:\//.test(path)||!/^python(?:3)?\.exe$/i.test(win32.basename(path)))throw Error('absolute Python executable required');
 return path;
}
export function runBounded(exe,args,{signal,timeoutMs=60000}={}){
 return new Promise((resolve,reject)=>{
  if(signal?.aborted)return reject(Error('preflight stopped'));
  const child=spawn(exe,args,{windowsHide:true,stdio:['ignore','pipe','pipe']});
  let out='',size=0,failure=null;
  const kill=why=>{failure??=Error(why);child.kill();};
  const abort=()=>kill('preflight stopped');signal?.addEventListener('abort',abort,{once:true});
  const timer=setTimeout(()=>kill('preflight total deadline exceeded'),timeoutMs);
  child.stdout.on('data',b=>{size+=b.length;if(size>1024*1024)kill('preflight output too large');else out+=b.toString('utf8');});
  child.stderr.on('data',()=>{});
  child.on('error',err=>{failure??=err;});
  child.on('close',code=>{clearTimeout(timer);signal?.removeEventListener('abort',abort);if(failure||signal?.aborted||code!==0)return reject(failure??Error('preflight failed'));try{resolve(JSON.parse(out));}catch{reject(Error('invalid preflight proof'));}});
 });
}
