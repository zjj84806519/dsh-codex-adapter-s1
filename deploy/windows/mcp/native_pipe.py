"""Temporary read-only MCP diagnostic. OS pipe identity is NOT chat authority."""
import ctypes as c,ctypes.wintypes as w,json,sys,os
k=c.WinDLL('kernel32',use_last_error=True)
k.GetStdHandle.argtypes=[w.DWORD];k.GetStdHandle.restype=w.HANDLE
k.GetFileType.argtypes=[w.HANDLE];k.GetFileType.restype=w.DWORD
k.GetNamedPipeInfo.argtypes=[w.HANDLE,c.POINTER(w.DWORD),c.POINTER(w.DWORD),c.POINTER(w.DWORD),c.POINTER(w.DWORD)];k.GetNamedPipeInfo.restype=w.BOOL
for n in ['GetNamedPipeClientProcessId','GetNamedPipeServerProcessId']:
 f=getattr(k,n);f.argtypes=[w.HANDLE,c.POINTER(w.ULONG)];f.restype=w.BOOL
k.OpenProcess.argtypes=[w.DWORD,w.BOOL,w.DWORD];k.OpenProcess.restype=w.HANDLE
k.CloseHandle.argtypes=[w.HANDLE];k.CloseHandle.restype=w.BOOL
k.QueryFullProcessImageNameW.argtypes=[w.HANDLE,w.DWORD,w.LPWSTR,c.POINTER(w.DWORD)];k.QueryFullProcessImageNameW.restype=w.BOOL
k.GetProcessTimes.argtypes=[w.HANDLE,c.POINTER(w.FILETIME),c.POINTER(w.FILETIME),c.POINTER(w.FILETIME),c.POINTER(w.FILETIME)];k.GetProcessTimes.restype=w.BOOL
k.GetPackageFullName.argtypes=[w.HANDLE,c.POINTER(w.UINT),w.LPWSTR];k.GetPackageFullName.restype=w.LONG
def identity(pid):
 h=k.OpenProcess(0x1000,False,pid)
 if not h:return {'pid':pid,'error':c.get_last_error()}
 try:
  size=w.DWORD(32768);buf=c.create_unicode_buffer(size.value);ok=k.QueryFullProcessImageNameW(h,0,buf,c.byref(size));a,b,d,e=[w.FILETIME() for _ in range(4)];times=k.GetProcessTimes(h,c.byref(a),c.byref(b),c.byref(d),c.byref(e))
  n=w.UINT(0);rc=k.GetPackageFullName(h,c.byref(n),None);package=None
  if rc==122:
   pkg=c.create_unicode_buffer(n.value);rc=k.GetPackageFullName(h,c.byref(n),pkg);package=pkg.value if rc==0 else None
  return {'pid':pid,'image':buf.value if ok else None,'creation_filetime':((a.dwHighDateTime<<32)|a.dwLowDateTime) if times else None,'package_full_name':package,'package_api_result':rc}
 finally:k.CloseHandle(h)
def sample():
 out={}
 for name,val in [('stdin',-10),('stdout',-11)]:
  h=k.GetStdHandle(w.DWORD(val & 0xffffffff));row={'file_type':k.GetFileType(h)};flag=w.DWORD();ok=k.GetNamedPipeInfo(h,c.byref(flag),None,None,None);row.update(pipe_info_ok=bool(ok),flags=flag.value if ok else None,pipe_info_error=None if ok else c.get_last_error())
  for label,api in [('client','GetNamedPipeClientProcessId'),('server','GetNamedPipeServerProcessId')]:
   pid=w.ULONG();good=getattr(k,api)(h,c.byref(pid));row[label]={'ok':bool(good),'pid':pid.value if good else None,'error':None if good else c.get_last_error()}
  if ok:
   peer=row['client' if flag.value&1 else 'server'];row['peer']=identity(peer['pid']) if peer['ok'] else None
  out[name]=row
 return out
