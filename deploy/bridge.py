"""Per-user loopback forwarding; reconnect when the Desktop Hub changes ports."""
import json, subprocess, sys, time
from pathlib import Path
from urllib.parse import urlsplit

def port():
    url = urlsplit(json.loads((Path.home()/'.config/dsh-adapter/config.json').read_bytes())['hub_url'])
    if url.scheme != 'http' or url.hostname != '127.0.0.1' or not url.port:
        raise ValueError('Unsupported local Hub URL')
    return url.port

def main():
    host, ssh = sys.argv[1:]
    while True:
        try:
            current = port()
            with subprocess.Popen([ssh,'-NT','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes',
                '-o','ExitOnForwardFailure=yes','-o','ServerAliveInterval=15','-o','ServerAliveCountMax=3',
                '-R',f'127.0.0.1:17446:127.0.0.1:{current}',host],creationflags=subprocess.CREATE_NO_WINDOW) as child:
                try:
                    while child.poll() is None and port()==current:
                        time.sleep(4)
                finally:
                    if child.poll() is None:
                        child.terminate()
        except (OSError,ValueError,KeyError):
            pass
        time.sleep(5)

if __name__=='__main__':
    main()
