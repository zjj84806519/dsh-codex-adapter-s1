"""Run on S1 via authenticated SSH. Private inputs arrive on stdin."""
import json, os, shutil, subprocess, sys, time, urllib.request
from pathlib import Path
os.umask(0o077)
home = Path.home()
cfg = home/'.config/dsh-adapter'
root = Path(__file__).resolve().parents[1]
unit = 'dsh-notify-receiver.service'
url = 'http://127.0.0.1:17446'
opts = json.load(sys.stdin)

def check(cond, msg):
    if not cond:
        raise SystemExit(msg)

def run(*args):
    subprocess.run(args, check=True, cwd=home if opts.get('check') else root)

def write(path, data):
    tmp = path.with_name(path.name+'.new-'+str(os.getpid()))
    with tmp.open('x', encoding='utf8') as f:
        f.write(data)
    os.replace(tmp, path)

def executable(name):
    choices = [shutil.which(name)] + sorted((home/'.nvm/versions/node').glob('*/bin/'+name), reverse=True)
    for path in choices:
        if path and os.access(path, os.X_OK):
            if name != 'node' or int(subprocess.check_output([path,'-p','process.versions.node.split(".")[0]'])) >= 22:
                return str(path)
    raise SystemExit('Missing '+name+' (Node >=22 required)')

node = executable('node')
os.environ['PATH'] = str(Path(node).parent)+':'+os.environ['PATH']
codex = executable('codex')
project = str(Path(opts['project']).resolve(strict=True))
check(Path(project).is_dir(), 'Missing remote project')
binding = cfg/'notify.json'
if binding.exists():
    v = json.loads(binding.read_bytes())
    check(opts['registered'],'S1 binding exists without corresponding Hub registration')
    check(v.get('receiver_id') == 's1' and v.get('receiver_token') and v.get('hub_url',url)==url, 'Existing S1 binding differs')
elif opts['registered']:
    raise SystemExit('Restore existing S1 binding first; refusing to rotate')
subprocess.run(['systemctl','--user','show-environment'],stdout=subprocess.DEVNULL,check=True)
if not opts.get('check'):
    run(node,'--check','lib/mapped-server.mjs')
run(codex,'--version')
maps = {}
for name, value in [('workspace-map.json',opts['mirror']),('workspace-profiles.json',opts['profile'])]:
    p = cfg/name
    rows = json.loads(p.read_bytes()) if p.exists() else {}
    check(rows.get(project,value)==value,'Existing project mapping differs')
    rows[project]=value
    maps[p]=rows
if opts.get('check'):
    print('S1 preflight OK')
    sys.exit()
token = opts['token']
request = urllib.request.Request(url+'/_dsh/dsh-adapter/ping',headers={'x-dsh-adapter-token':token})
with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(request,timeout=6) as response:
    check(json.load(response).get('notify_queue') is True,'Bridge lacks notify_queue')
cfg.mkdir(parents=True,exist_ok=True,mode=0o700)
cfg.chmod(0o700)
backup = root.parent.parent/'backups'/root.name
backup.mkdir(parents=True,exist_ok=False)
for p in [home/'.codex/config.toml',home/'.config/systemd/user'/unit,cfg/'hub-token',binding,*maps]:
    if p.exists():
        shutil.copy2(p,backup/p.name)
write(cfg/'hub-token',token)
for p,rows in maps.items():
    write(p,json.dumps(rows,indent=2))
if not binding.exists():
    run(node,'scripts/install-s1-notify.mjs','--register','--receiver','s1','--hub',url)
run(node,'scripts/configure-s1-mcp.mjs','--hub',url,'--mapped')
run(node,'scripts/install-s1-notify.mjs','--install','--codex',codex)
run('systemctl','--user','restart',unit)
time.sleep(3)
run('systemctl','--user','is-active',unit)
print('S1 backup:',backup)
