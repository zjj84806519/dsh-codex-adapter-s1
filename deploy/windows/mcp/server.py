import sys,os,json,time,pathlib,threading,subprocess,uuid
sys.stdin.reconfigure(encoding='utf-8');sys.stdout.reconfigure(encoding='utf-8');sys.stderr.reconfigure(encoding='utf-8')
from gate import Gate,T
from native_pipe import sample
D=pathlib.Path(__file__).resolve().parent;LOG=pathlib.Path(os.environ['DSH_WIN_QUEUE_STATE'])/'mcp-logs';LOG.mkdir(parents=True,exist_ok=True);start=time.monotonic();runid=uuid.uuid4().hex[:10];logpath=LOG/('protocol-'+str(os.getpid())+'-'+runid+'.jsonl');lock=threading.Lock();outlock=threading.Lock();pending={}
def log(event,**fields):
 with lock:
  with logpath.open('a',encoding='utf-8') as f:f.write(json.dumps({'pid':os.getpid(),'run':runid,'elapsed_ms':round((time.monotonic()-start)*1000),'event':event,**fields})+'\n')
def emit(r):
 with outlock:print(json.dumps(r),flush=True)
def result(r,v):
 log('response',request_id=r['id'],method=r.get('method'),tool=r.get('params',{}).get('name'),result=v)
 emit({'jsonrpc':'2.0','id':r['id'],'result':{'content':[{'type':'text','text':json.dumps(v)}],**({'isError':True} if 'rejected_by'in v else {})}})
probe_schema={'type':'object','properties':{'codex_thread_id':{'type':'string'}}}
extras=[{'name':'source_diagnostic','description':'Read actual OS pipe peer and verify host identity in this MCP connection; no dispatch','annotations':{'readOnlyHint':True},'inputSchema':{'type':'object','properties':{}}},{'name':'source_gate_probe','description':'Read-only check using the actual spawn source gate; never dispatches','annotations':{'readOnlyHint':True},'inputSchema':probe_schema}]
g=Gate();log('start')
node=str(D.parent.joinpath('node.path').read_text(encoding='utf8').strip())
p=subprocess.Popen([node,str(D/'upstream.mjs')],stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=sys.stderr,text=True,encoding='utf-8')
log('upstream',pid=p.pid)
def output():
 for line in p.stdout:
  r=json.loads(line);v=r.get('result')
  if isinstance(v,dict) and isinstance(v.get('tools'),list):v['tools'].extend(extras)
  log('upstream-response',request_id=r.get('id'),method=pending.get(r.get('id')),error='error'in r,tools=[t['name'] for t in v.get('tools',[])] if isinstance(v,dict) else [])
  emit(r)
reader=threading.Thread(target=output);reader.start()
try:
 for line in sys.stdin:
  r=json.loads(line);params=r.get('params',{});name=params.get('name');args=params.get('arguments',{});meta=params.get('_meta',{});pending[r.get('id')]=r.get('method')
  log('request',method=r.get('method'),tool=name,request_id=r.get('id'))
  if r.get('method')=='tools/call' and name=='source_diagnostic':
   v=g.diagnostic();v.update(process=os.getpid(),no_job_or_route=True);result(r,v);continue
  if r.get('method')=='tools/call' and name=='source_gate_probe':
   reason,source=g.authorize(args,meta);result(r,{'authorized':reason is None,'reason':reason,'signature_valid':g.signature,'host':g.host,'source':source,'host_call_id':meta.get('callId') if isinstance(meta,dict) else None,'no_job_or_route':True});continue
  if r.get('method')=='tools/call' and name=='dsh_spawn_worker' and args.get('wake_strategy')=='notify':
   reason,source=g.authorize(args,meta)
   if reason:result(r,{'rejected_by':reason,'source':source,'no_job_or_route':True});continue
   try:enabled=json.loads((pathlib.Path(os.environ['DSH_WIN_QUEUE_STATE'])/'notify-enabled.json').read_text()).get('enabled') is True
   except (OSError,ValueError):enabled=False
   if not enabled:result(r,{'rejected_by':'notify-maintenance-disabled','no_job_or_route':True});continue
   g.seen.add((source['turn_id'],meta['callId']));args.pop('codex_thread_id',None);params['arguments']=args;r['params']=params
  if name=='dsh_spawn_worker' and 'wake_strategy' not in args:
   args['wake_strategy']='quiet';params['arguments']=args
  p.stdin.write(json.dumps(r)+'\n');p.stdin.flush()
finally:
 p.stdin.close();p.wait(timeout=15);reader.join(timeout=5);log('exit',upstream_code=p.returncode,code=0)
