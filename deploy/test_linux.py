"""Linux-only isolated install/upgrade rehearsal with fake systemctl, Codex and Hub."""
import json, os, tempfile, subprocess, threading, shutil
from http.server import HTTPServer, BaseHTTPRequestHandler
from pathlib import Path

class Hub(BaseHTTPRequestHandler):
    count=0
    def respond(self, data):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(json.dumps(data).encode())
    def do_GET(self):
        assert self.headers['x-dsh-adapter-token']=='fixture'
        self.respond(dict(notify_queue=True))
    def do_POST(self):
        assert self.path.endswith('/notify/receivers')
        Hub.count+=1
        self.respond(dict(receiver={'id':'s1'}, token='fixture-receiver'))

with tempfile.TemporaryDirectory() as tmp, HTTPServer(('127.0.0.1',0),Hub) as hub:
    home=Path(tmp)
    root=Path(__file__).resolve().parents[1]
    threading.Thread(target=hub.serve_forever,daemon=True).start()
    for name in ['systemctl','codex']:
        f=home/name
        f.write_text('#!/bin/sh\nexit 0\n')
        f.chmod(0o700)
    node=shutil.which('node')
    env=dict(HOME=tmp,PATH=f'{tmp}:{Path(node).parent}:/usr/bin:/bin')
    for i in range(2):
        release=home/'releases'/str(i)
        for directory in ['src','lib','scripts']:
            shutil.copytree(root/directory,release/directory)
        (release/'deploy').mkdir()
        script=release/'deploy/linux.py'
        script.write_text((root/'deploy/linux.py').read_text().replace('127.0.0.1:17446','127.0.0.1:'+str(hub.server_port)))
        args=dict(project=tmp,mirror='C:/example',profile='test-profile',registered=bool(i),token='fixture')
        subprocess.run(['/usr/bin/python3',script],env=env,input=json.dumps(args).encode(),check=True)
        assert 'mapped-server.mjs' in (home/'.codex/config.toml').read_text()
        assert str(release) in (home/'.config/systemd/user/dsh-notify-receiver.service').read_text()
        assert (home/'.config/dsh-adapter/notify.json').stat().st_mode & 0o077 == 0
    assert Hub.count==1
    hub.shutdown()
    print('PASS: fresh install and upgrade, single registration')
