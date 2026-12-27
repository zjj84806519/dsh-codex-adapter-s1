"""Deploy the checked-out dual-host release. Requires Python 3.11+ on Windows."""
import io, argparse, hashlib, json, os, re, shutil, subprocess, sys, tarfile, time, tomllib
import urllib.request, uuid
from pathlib import Path
from bridge import port

root = Path(__file__).resolve().parents[1]
home = Path.home()
cfg = home/'.config/dsh-adapter'
state = cfg/'windows-queue'
base = home/'.dsh/windows-queue'
desktop = home/'.dsh/profiles/desktop'
mcp = home/'.codex/config.toml'
stamp = time.strftime('dual-%Y%m%d-%H%M%S')
release = base/'releases'/stamp
backup = base/'backups'/stamp

def check(ok, why):
    if not ok:
        raise SystemExit(why)

def call(*cmd, data=None):
    return subprocess.check_output(cmd,input=data).decode('utf8',errors='replace').strip()

def ps(code):
    return call('powershell.exe','-NoProfile','-NonInteractive','-Command',"$ErrorActionPreference='Stop';[Console]::OutputEncoding=[Text.UTF8Encoding]::new();"+code)

def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()

def private(path):
    path.mkdir(parents=True,exist_ok=True)
    sid = ps('[Security.Principal.WindowsIdentity]::GetCurrent().User.Value')
    call('icacls.exe',str(path),'/inheritance:r','/grant:r','*'+sid+':(OI)(CI)F')

def write(path, value):
    temp = path.with_name(path.name+'.new-'+uuid.uuid4().hex)
    temp.write_bytes(value if isinstance(value,bytes) else json.dumps(value,indent=2).encode())
    os.replace(temp,path)

def configure(prior, python, path, directory):
    parsed=tomllib.loads(prior.decode('utf8'))
    env=dict(DSH_WIN_QUEUE_STATE=str(directory),DSH_ADAPTER_NOTIFY_BINDING_FILE=str(directory/'binding.json'),
             DSH_ADAPTER_NOTIFY_ROUTE_DIR=str(directory/'routes'))
    section=dict(command=str(python),args=[str(path/'mcp/server.py')],cwd=str(path/'mcp'),
                 startup_timeout_sec=60,tool_timeout_sec=3600)
    def table(name, values):
        return '[mcp_servers.dsh-adapter'+name+']\n'+''.join(k+' = '+json.dumps(v,ensure_ascii=False)+'\n' for k,v in values.items())
    keep=[];skip=False
    for line in prior.decode().splitlines(True):
        if line.lstrip().startswith('['):
            skip=bool(re.match(r'^\s*\[mcp_servers\.(?:dsh-adapter|"dsh-adapter")(?:\.env)?\]\s*(?:#.*)?$',line))
        if not skip:
            keep.append(line)
    text=''.join(keep).rstrip()+'\n\n'+table('',section)+'\n'+table('.env',env)
    parsed.setdefault('mcp_servers',{})['dsh-adapter']={**section,'env':env}
    check(tomllib.loads(text)==parsed,'Unexpected TOML layout; refusing to change unrelated settings')
    return text.encode()

def package(path):
    # Build from tracked release files only. No npm lifecycle, credentials or user state.
    files=call('git','-C',str(root),'ls-files','-z').split('\0')
    allow={'src','lib','scripts','agents','commands','codex','agy','grok','statusline','locale',
           'cordis.patch.yml','worker.cordis.yml','.claude-plugin','.mcp.json','LICENSE','NOTICE',
           'package.json','README.md','deploy','docs'}
    with tarfile.open(path,'w:gz') as t:
        for name in files:
            if name.split('/')[0] in allow:
                p=root/name
                check(p.is_file() and not p.is_symlink(),'Missing or unsafe release file: '+name)
                data=p.read_bytes()
                info=tarfile.TarInfo('package/'+name)
                info.size=len(data)
                info.mode=0o755 if name.endswith('.sh') else 0o644
                t.addfile(info,io.BytesIO(data))
    with tarfile.open(path,'r:gz') as t:
        for item in t:
            check(t.extractfile(item).read()==(root/item.name[8:]).read_bytes(),'Package integrity check failed')

def stage(dest, thread, node):
    shutil.copytree(root/'deploy/windows',dest,ignore=shutil.ignore_patterns('__pycache__','*.pyc'))
    for p in [dest/'mcp/gate.py',dest/'receiver/service.mjs']:
        raw=p.read_bytes()
        check(raw.count(b'__WINDOWS_THREAD__')==1,'Missing allowlist template')
        p.write_bytes(raw.replace(b'__WINDOWS_THREAD__',thread.encode()))
    shutil.copy2(root/'lib/server.mjs',dest/'mcp/upstream.mjs')
    (dest/'node.path').write_bytes(str(node).encode())

def task(name, exe, args):
    env=dict(os.environ,QUEUE_ACTION=subprocess.list2cmdline(list(map(str,args))))
    subprocess.run(['powershell.exe','-NoProfile','-NonInteractive','-ExecutionPolicy','RemoteSigned',
                    '-File',root/'deploy/task.ps1','-Name',name,'-Exe',exe,
                    '-Backup',backup,'-StateDir',state],env=env,check=True)

def hub(path,body=None):
    token=(cfg/'hub-token').read_text().strip()
    req=urllib.request.Request(f'http://127.0.0.1:{port()}/_dsh/dsh-adapter/'+path,
        data=json.dumps(body).encode() if body else None,
        headers={'x-dsh-adapter-token':token,'Content-Type':'application/json'})
    with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(req,timeout=5) as response:
        return json.load(response)

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    for key in ['ssh','thread','project']:
        parser.add_argument('--'+key,required=True)
    parser.add_argument('--mirror',type=Path,help='Disambiguate Remote SSH workspaces')
    parser.add_argument('--dsh',type=Path,help='Directory containing DeepSeek Harness.exe')
    parser.add_argument('--existing-bridge',action='store_true',help='Use your trusted reverse tunnel at S1 127.0.0.1:17446')
    parser.add_argument('--check',action='store_true',help='Preflight without changing installed components')
    o=parser.parse_args()
    check(sys.platform=='win32','Launch from Windows')
    check(re.fullmatch(r'[a-zA-Z0-9_][a-zA-Z0-9_.@-]*',o.ssh),'Use a trusted SSH alias or user@host')
    check(str(uuid.UUID(o.thread))==o.thread,'Use a canonical Windows thread UUID')
    check(o.project.startswith('/'),'An absolute S1 project path is required')
    ssh=shutil.which('ssh.exe')
    check(ssh,'OpenSSH client required')
    settings=dict(line.split(' ',1) for line in call(ssh,'-G',o.ssh).splitlines() if ' ' in line)
    choices=[]
    for file in (home/'.dsh/remote-workspaces').glob('*/.remote-ssh.json'):
        if o.mirror and file.parent.resolve()!=o.mirror.resolve():continue
        row=json.loads(file.read_bytes())
        remote_path=row['remotePath'].replace('~/', '/home/'+row['user']+'/',1)
        if (remote_path.rstrip('/')==o.project.rstrip('/') and row['user']==settings['user']
                and row['host']==settings['hostname'] and str(row['port'])==settings['port']):
            choices.append((file.parent.resolve(),row['profileId']))
    check(len(choices)==1,'Need one DSH mirror matching the SSH host, user, port and project; check --mirror')
    mirror,o.profile=choices[0]
    check(re.fullmatch(r'[\w-]+',o.profile,re.ASCII),'Invalid SSH profile id')
    files=list((home/'.codex/sessions').rglob('*'+o.thread+'.jsonl'))
    check(len(files)==1,'Open one dedicated Windows chat first')
    with files[0].open(encoding='utf8') as f:
        check(json.loads(f.readline())['payload']['id']==o.thread,'Unexpected rollout identity')
    check(not call('git','-C',str(root),'status','--porcelain','--untracked-files=no'),'Use a clean checkout')
    check((desktop/'package.json').exists(),'Initialize DSH desktop profile first')
    app=o.dsh or next((p for p in [Path(os.environ['LOCALAPPDATA'])/'Programs/DeepSeek Harness',
        Path(os.environ['ProgramFiles'])/'DeepSeek Harness',Path('D:/DeepSeek Harness')] if (p/'DeepSeek Harness.exe').is_file()),None)
    check(app and app.is_absolute(),'Specify --dsh with the application directory')
    node=app/'resources/runtime/primary-runtime/dependencies/node/bin/node.exe'
    cli=app/'resources/runtime/cli/bin/dsh.cmd'
    check(cli.is_file() and node.is_file() and (app/'DeepSeek Harness.exe').is_file(),'Incomplete DSH installation')
    check(int(call(node,'-p','process.versions.node.split(".")[0]'))>=22,'Node 22+ required')
    codex=Path(ps('(Get-AppxPackage OpenAI.Codex).InstallLocation'))/'app/resources/codex.exe'
    proof=json.loads(call(sys.executable,root/'deploy/windows/mcp/runtime.py',codex))
    check(proof.get('ok') is True,'Desktop CLI verification failed')
    prior=mcp.read_bytes() if mcp.exists() else b''
    new=configure(prior,sys.executable,release,state)
    if (state/'config.json').exists():
        check(json.loads((state/'config.json').read_bytes())['whitelist']==[o.thread],'Refusing to replace existing allowlist')
    binding=state/'binding.json'
    def registered(name):
        return (cfg/'notify/receivers'/(name+'.json')).exists()
    if binding.exists():
        b=json.loads(binding.read_bytes())
        check(b.get('receiver_id')=='win-queue' and b.get('receiver_token') and registered('win-queue'),'Windows binding mismatch')
    else:
        check(not registered('win-queue'),'Restore Windows binding before upgrading')
    def remote(command,data=None):
        return call(ssh,'-o','BatchMode=yes','-o','StrictHostKeyChecking=yes',o.ssh,command,data=data)
    options=dict(project=o.project,profile=o.profile,mirror=mirror.as_posix(),registered=registered('s1'))
    remote("python3 -c 'import sys;assert sys.version_info>=(3,9)' && systemctl --user show-environment >/dev/null && command -v tar")
    def listeners():
        return remote("ss -H -lnt 'sport = :17446' | awk '{print $4}'")
    check(listeners()==('127.0.0.1:17446' if o.existing_bridge else ''),'Check port 17446. Use --existing-bridge only for a trusted loopback tunnel')
    installed=desktop/'node_modules/@zoraxylia/dsh-codex-adapter'
    other=desktop/'node_modules/@zhangfengshun/dsh-remote-ssh/package.json'
    upgrade=not (other.exists() and json.loads(other.read_bytes())['version']=='2.4.60' and all(
        (installed/x).exists() and digest(installed/x)==digest(root/x) for x in ['lib/server.mjs','src/hub/index.mjs','src/notify/queue.mjs','lib/client.js']))
    running=bool(ps("Get-Process 'DeepSeek Harness' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id"))
    print('Plugin installation required:',upgrade,'Desktop running:',running)
    preflight="import json,sys;sys.stdin=__import__('io').StringIO("+repr(json.dumps(dict(options,check=True)))+");__file__='deploy/linux.py'\n"
    code=(root/'deploy/linux.py').read_text('utf8')
    print(remote('python3 -',(preflight+code).encode()))
    if o.check:
        print('Local preflight passed. No deployment or receipt test performed.')
        return
    check(not upgrade or not running,'Finish active tasks and exit DSH normally before installing')
    if (cfg/'config.json').exists():
        check(json.loads((cfg/'config.json').read_bytes()).get('codex_wake_strategy','quiet')=='quiet','Set default quiet first')
    private(backup)
    if mcp.exists():
        call('icacls.exe',str(mcp),'/save',str(backup/'config.acl'))
    private(state)
    print('Backup:',backup,flush=True)
    for f in [mcp,desktop/'package.json',desktop/'pnpm-lock.yaml',desktop/'cordis.patch.yml',desktop/'cordis.yml']:
        if f.exists():shutil.copy2(f,backup/f.name)
    if state.exists():shutil.copytree(state,backup/'windows-queue')
    if (cfg/'config.json').exists():shutil.copy2(cfg/'config.json',backup/'adapter-config.json')
    release.parent.mkdir(parents=True,exist_ok=True)
    stage(release,o.thread,node)
    archive=release/'plugin.tgz'
    package(archive)
    target='.local/share/dsh-codex-adapter/releases/'+stamp
    remote(f'umask 077; mkdir -p .local/share/dsh-codex-adapter/releases && mkdir {target} && tar -xzf - --strip-components=1 -C {target}',archive.read_bytes())
    linux='python3 '+target+'/deploy/linux.py'
    print(remote(linux,json.dumps(dict(options,check=True)).encode()))
    if upgrade:
        for folder in [installed,other.parent]:
            if folder.exists():shutil.copytree(folder,backup/folder.name,ignore=shutil.ignore_patterns('node_modules'))
        subprocess.run([cli,'plugin','--profile','desktop','add',archive,'@zhangfengshun/dsh-remote-ssh@2.4.60'],check=True)
        check(digest(installed/'src/hub/index.mjs')==digest(root/'src/hub/index.mjs') and json.loads(other.read_bytes())['version']=='2.4.60','Plugin verification failed')
    if not running and not ps("Get-Process 'DeepSeek Harness' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id"):
        subprocess.Popen([app/'DeepSeek Harness.exe'],cwd=app)
    for _ in range(90):
        try:
            if hub('ping').get('notify_queue') is True:break
        except (ValueError,OSError,KeyError):pass
        time.sleep(2)
    else:raise SystemExit('Hub did not become ready')
    check(not any(j['status'] in ('running','queued','starting') or j.get('disposing') for j in hub('jobs')['jobs']),'Wait for active jobs to finish')
    if not o.existing_bridge:
        shutil.copy2(root/'deploy/bridge.py',release/'bridge.py')
        task('DSH Queue SSH Bridge',sys.executable,[release/'bridge.py',o.ssh,ssh])
        for _ in range(15):
            if listeners()=='127.0.0.1:17446':break
            time.sleep(2)
        else:raise SystemExit('Loopback SSH bridge failed')
    print(remote(linux,json.dumps(dict(options,token=(cfg/'hub-token').read_text().strip())).encode()))
    if not binding.exists():
        check(not registered('win-queue'),'Receiver already registered')
        v=hub('notify/receivers',{'id':'win-queue','label':'Windows Queue'})
        check(v.get('token'),'Receiver registration failed')
        write(binding,dict(receiver_id='win-queue',receiver_token=v['token']))
    (state/'routes').mkdir(exist_ok=True)
    (state/'journal').mkdir(exist_ok=True)
    config=dict(receiverId='win-queue',whitelist=[o.thread],codexHome=str(home/'.codex'),codexCli=str(codex),
        bindingFile=str(binding),hubConfigFile=str(cfg/'config.json'),hubTokenFile=str(cfg/'hub-token'),
        stateDir=str(state),journalDir=str(state/'journal'),leaseSeconds=180,renewEveryMs=30000,pollMs=3000,
        readbackTimeoutMs=90000,readbackPollMs=1500,preflightPython=sys.executable,preflightPythonSha256=digest(Path(sys.executable)))
    current=mcp.read_bytes() if mcp.exists() else b''
    if current!=prior:
        check(configure(current,sys.executable,release,state)==new,'Unrelated Codex settings changed')
        prior=current
    write(state/'notify-enabled.json',{'enabled':False})
    write(state/'config.json',config)
    task('DSH Windows Queue Receiver',node,[release/'receiver/service.mjs',state/'config.json'])
    check((mcp.read_bytes() if mcp.exists() else b'')==prior,'Concurrent MCP edit')
    write(mcp,new)
    if (backup/'config.acl').exists():
        call('icacls.exe',str(mcp.parent),'/restore',str(backup/'config.acl'))
    write(state/'notify-enabled.json',{'enabled':True})
    print('Installed. Refresh Codex MCP connections. Verify both chats as described in docs/dual-deploy.md.')

if __name__=='__main__':
    main()
