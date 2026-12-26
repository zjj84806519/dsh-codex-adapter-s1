"""Offline smoke tests. No calls to a live Hub, scheduler, or Codex."""
import json, os, shutil, subprocess, sys, tempfile, unittest, uuid, tarfile, tomllib
from pathlib import Path
from install import configure, stage, package, root

class Deployment(unittest.TestCase):
    def test_windows(self):
        with tempfile.TemporaryDirectory() as tmp:
            folder=Path(tmp)/'with spaces'
            thread=str(uuid.uuid4())
            node=shutil.which('node')
            stage(folder,thread,node)
            self.assertIn(thread,(folder/'mcp/gate.py').read_text())
            self.assertIn(thread,(folder/'receiver/service.mjs').read_text())
            for file in folder.rglob('*.py'):
                compile(file.read_bytes(),str(file),'exec')
            for file in folder.rglob('*.mjs'):
                subprocess.run([node,'--check',file],check=True)
            initial=b'[mcp_servers.other]\ncommand="other"\n[mcp_servers.dsh-adapter]\ncommand="old"\n[mcp_servers.dsh-adapter.env]\nOLD="1"\n[tools]\nx=true\n'
            new=configure(initial,sys.executable,folder,folder)
            self.assertEqual(new,configure(new,sys.executable,folder,folder))
            cfg=tomllib.loads(new.decode())
            self.assertTrue(cfg['tools']['x'])
            self.assertEqual(cfg['mcp_servers']['other']['command'],'other')
            self.assertNotIn('OLD',cfg['mcp_servers']['dsh-adapter']['env'])
            tgz=Path(tmp)/'plugin.tgz'
            package(tgz)
            with tarfile.open(tgz) as t:
                for filename in ['lib/server.mjs','lib/mapped-server.mjs','src/hub/index.mjs','deploy/linux.py','cordis.patch.yml']:
                    self.assertEqual(t.extractfile('package/'+filename).read(),(root/filename).read_bytes())
                self.assertFalse(any(x.endswith(('binding.json','config.toml','hub-token','.pyc')) for x in t.getnames()))

if __name__=='__main__':
    unittest.main()
