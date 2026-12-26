import pathlib,hashlib,subprocess,uuid
from native_pipe import sample,identity
import runtime
T='__WINDOWS_THREAD__'
class Gate:
 def __init__(self):self.host=None;self.digest=None;self.signature=False;self.verifier=None;self.seen=set()
 def clear(self):self.host=None;self.digest=None;self.signature=False;self.verifier=None
 def observe(self):
  a,b=sample(),sample()
  if a!=b:return None,a
  x=a.get('stdin',{});y=a.get('stdout',{});peer=x.get('peer')
  if not x.get('pipe_info_ok') or not y.get('pipe_info_ok') or not peer or peer!=y.get('peer'):return None,a
  if peer!=identity(peer['pid']):return None,a
  pkg=peer.get('package_full_name') or '';image=peer.get('image') or ''
  expected='C:\\Program Files\\WindowsApps\\'+pkg+'\\app\\resources\\codex.exe'
  if not pkg.startswith('OpenAI.Codex_') or image.lower()!=expected.lower():return None,a
  return peer,a
 def verify_signature(self,path):
  self.verifier=runtime.verify_host(path)
  return True
 def diagnostic(self):
  self.clear()
  try:
   peer,pipes=self.observe()
   if not peer:return {'host_verified':False,'reason':'untrusted-pipe-host','pipe':pipes}
   path=pathlib.Path(peer['image']);digest=hashlib.sha256(path.read_bytes()).hexdigest()
   if not self.verify_signature(path):return {'host_verified':False,'reason':'invalid-host-signature','pipe':pipes}
   peer2,_=self.observe()
   if peer2!=peer or hashlib.sha256(path.read_bytes()).hexdigest()!=digest:return {'host_verified':False,'reason':'host-changed-during-check','pipe':pipes}
   self.host=peer;self.digest=digest;self.signature=True
   return {'host_verified':True,'signature_valid':True,'host':peer,'image_sha256':digest,'verifier':self.verifier,'pipe':pipes}
  except (OSError,ValueError,subprocess.SubprocessError) as e:
   self.clear();return {'host_verified':False,'reason':'host-verification-unavailable','detail':str(e) if isinstance(e,runtime.VerificationError) else type(e).__name__}
 def authorize(self,args,meta):
  if not isinstance(args,dict) or not isinstance(meta,dict):return 'invalid-call-shape',{}
  if not self.signature:
   self.diagnostic()
  try:
   if self.signature and (not self.verifier or not runtime.current(self.verifier)):self.clear()
   peer,_=self.observe()
   if not self.signature or not self.host or peer!=self.host or hashlib.sha256(pathlib.Path(peer['image']).read_bytes()).hexdigest()!=self.digest:
    self.clear();return 'untrusted-pipe-host',{}
  except (OSError,ValueError,KeyError,subprocess.SubprocessError):
   self.clear();return 'untrusted-pipe-host',{}
  source=meta.get('x-codex-turn-metadata')
  if isinstance(source,str):
   import json
   try:source=json.loads(source)
   except ValueError:source=None
  if not isinstance(source,dict):return 'source-not-whitelisted',{}
  source={k:source[k] for k in ['session_id','thread_id','turn_id','parent_thread_id'] if k in source}
  if source.get('session_id')!=T or source.get('thread_id')!=T:return 'source-not-whitelisted',source
  if args.get('codex_thread_id',T)!=T:return 'target-conflict',source
  if not isinstance(source.get('turn_id'),str) or not isinstance(meta.get('callId'),str) or not 1<=len(meta['callId'])<=256:return 'missing-host-call-identity',source
  try:uuid.UUID(source['turn_id'])
  except ValueError:return 'invalid-host-turn-id',source
  if (source['turn_id'],meta['callId']) in self.seen:return 'replayed-host-call',source
  return None,source
