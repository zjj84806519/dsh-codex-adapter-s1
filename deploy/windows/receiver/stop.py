"""Cooperative stop for the exact currently recorded receiver instance."""
from pathlib import Path
import json,sys,os,time
state=Path(sys.argv[1]);p=json.loads((state/'receiver-process.json').read_text())
tmp=state/'receiver-stop.tmp';tmp.write_text(json.dumps({'pid':p['pid'],'runId':p['runId']}),encoding='utf-8');os.replace(tmp,state/'receiver-stop.json')
print('stop requested for recorded instance',p['pid'])
