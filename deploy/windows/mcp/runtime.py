"""Fail-closed discovery. No PATH lookup, directory guessing or persisted selection."""
import ctypes,hashlib,json,pathlib,re,subprocess
class VerificationError(OSError): pass
def system_dir():
 b=ctypes.create_unicode_buffer(32768)
 if not ctypes.windll.kernel32.GetSystemDirectoryW(b,len(b)):raise VerificationError('system-directory-unavailable')
 return pathlib.Path(b.value)
def regular_protected_path(path):
 p=pathlib.Path(path)
 for x in [p,*p.parents]:
  if x.stat().st_file_attributes & 0x400:raise VerificationError('reparse-path-rejected')
 if not p.is_file():raise VerificationError('executable-missing')
 return p
def run_ps(exe,script,timeout=40):
 r=subprocess.run([str(exe),'-NoLogo','-NoProfile','-NonInteractive','-Command',"$ErrorActionPreference='Stop'; $env:PSModulePath=(Join-Path $PSHOME 'Modules'); Import-Module (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Security/Microsoft.PowerShell.Security.psd1'); [Console]::OutputEncoding=[Text.UTF8Encoding]::new(); "+script],capture_output=True,timeout=timeout,creationflags=0x08000000)
 if r.returncode:raise VerificationError('powershell-command-failed')
 return r.stdout.decode('utf-8-sig').strip()
def quote(s):return "'"+str(s).replace("'","''")+"'"
def bootstrap():
 # Windows-owned System32 path, not a package version or caller environment.
 return regular_protected_path(system_dir()/'WindowsPowerShell/v1.0/powershell.exe')
def inventory():
 return json.loads(run_ps(bootstrap(),"@(Get-AppxPackage -Name 'OpenAI.Codex*' | Select-Object Name,PackageFullName,PublisherId,Architecture,InstallLocation,Status,SignatureKind,IsDevelopmentMode) | ConvertTo-Json -Compress"))
def select(rows,kind):
 if isinstance(rows,dict):rows=[rows]
 if not isinstance(rows,list):raise VerificationError('invalid-package-inventory')
 matches=[]
 for r in rows:
  name=r.get('Name','')
  match=(re.fullmatch(r'OpenAI\.CodexPrimaryRuntime\.v[0-9-]+',name) if kind=='runtime' else name=='OpenAI.Codex')
  if not match:continue
  pub='3k8sg7r9htsxt' if kind=='runtime' else '2p2nqsd0c76g0'
  if r.get('PublisherId')!=pub or r.get('Architecture')!=9 or r.get('Status')!=0 or r.get('IsDevelopmentMode') is not False or r.get('SignatureKind') not in (1,3):raise VerificationError('invalid-package-identity')
  full=r.get('PackageFullName','')
  if not re.fullmatch(re.escape(name)+r'_[0-9.]+_x64__'+pub,full):raise VerificationError('invalid-full-package-name')
  expected=system_dir().parent.parent/'Program Files/WindowsApps'/full
  # System drive comes from GetSystemDirectoryW; do not accept inventory redirects.
  if str(pathlib.Path(r.get('InstallLocation',''))).lower()!=str(expected).lower():raise VerificationError('package-location-mismatch')
  matches.append(r)
 if len(matches)!=1:raise VerificationError('package-missing-or-ambiguous')
 return matches[0]
def fingerprint(path):
 p=regular_protected_path(path);s=p.stat()
 return {'path':str(p),'size':s.st_size,'mtime_ns':s.st_mtime_ns,'sha256':hashlib.sha256(p.read_bytes()).hexdigest()}
def discover():
 r=select(inventory(),'desktop')
 p=bootstrap()
 before=fingerprint(p)
 s=json.loads(run_ps(p,"$s=Get-AuthenticodeSignature -LiteralPath "+quote(p)+"; @{status=[string]$s.Status;subject=[string]$s.SignerCertificate.Subject} | ConvertTo-Json -Compress"))
 if s.get('status')!='Valid' or 'Microsoft Corporation' not in s.get('subject',''):raise VerificationError('invalid-verifier-signature')
 if before!=fingerprint(p):raise VerificationError('verifier-changed')
 return {'package':r['PackageFullName'],'file':before,'host':str(pathlib.Path(r['InstallLocation'])/'app/resources/codex.exe')}
def current(proof):
 r=select(inventory(),'desktop')
 return r['PackageFullName']==proof['package'] and fingerprint(bootstrap())==proof['file']
def verify_host(path):
 proof=discover()
 if str(pathlib.Path(path)).lower()!=proof["host"].lower():raise VerificationError("host-mismatch")
 s="$s=Get-AuthenticodeSignature -LiteralPath "+quote(path)+"; if($s.Status -eq 'Valid' -and $s.SignerCertificate.Subject -like '*OpenAI OpCo*'){ 'VALID' }else{ 'INVALID' }"
 if run_ps(proof['file']['path'],s)!='VALID':raise VerificationError('invalid-host-signature')
 if not current(proof):raise VerificationError('verifier-changed')
 return proof
def cli_preflight(path):
 r=select(inventory(),'desktop');expected=pathlib.Path(r['InstallLocation'])/'app/resources/codex.exe'
 if str(pathlib.Path(path)).lower()!=str(expected).lower():raise VerificationError('cli-package-path-mismatch')
 before=fingerprint(path);proof=verify_host(path)
 results={}
 for args in (['--version'],['queue','--help']):
  out=subprocess.run([str(path),*args],capture_output=True,timeout=20,creationflags=0x08000000)
  if out.returncode:raise VerificationError('cli-preflight-command-failed')
  text=out.stdout.decode('utf-8',errors='replace')
  if args[0]=='queue' and ('--thread' not in text or '--message' not in text):raise VerificationError('cli-queue-incompatible')
  results['version' if args[0]=='--version' else 'queue_help']=text.strip()
 if before!=fingerprint(path) or not current(proof):raise VerificationError('cli-changed')
 return {'ok':True,'cli':before,'verifier':proof,**results}
if __name__=='__main__':
 import sys
 from process_guard import contain_self
 contain_self()
 try:print(json.dumps(cli_preflight(sys.argv[1]) if len(sys.argv)>1 else discover(),indent=2))
 except (OSError,ValueError,subprocess.SubprocessError) as e:
  print(json.dumps({'ok':False,'reason':str(e) if isinstance(e,VerificationError) else type(e).__name__}));sys.exit(1)
