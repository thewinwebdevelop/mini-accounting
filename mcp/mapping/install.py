"""Install only into the specified accounting agent and current macOS user."""
from pathlib import Path
import os
import plistlib
import shlex
import shutil
import subprocess
import sys
import time

os.umask(0o077)
src = Path(__file__).resolve().parent
agent, node = [Path(x).resolve() for x in sys.argv[1:]]
if 'บัญชี sweethouse.cute' not in (agent / 'AGENTS.md').read_text():
    raise SystemExit('Expected the accounting agent')
if int(subprocess.check_output([node,'-p','process.versions.node.split(".")[0]'])) < 24:
    raise SystemExit('Requires Node 24 or later')
home = Path.home()
root = home / 'Library/Application Support/SweetHouseAccounting'
runtime = root / 'mapping-runtime'
data = agent / '.mini-accounting'
for folder in (runtime, data, agent/'scripts'):
    folder.mkdir(exist_ok=True, parents=True)
if not (data/'catalog.json').exists():
    subprocess.run([sys.executable,src/'catalog.py',agent,data],check=True)
for f in ['audit.html','aliases.mjs','aliases.html','index.html','store.mjs','web.mjs','client.mjs','mcp.mjs']:
    shutil.copyfile(src/f,runtime/f)
for f in ['package.json','package-lock.json']:
    shutil.copyfile(src.parent/f,runtime/f)
subprocess.run(['npm','ci','--ignore-scripts','--no-audit','--no-fund','--prefer-offline'],cwd=runtime,check=True)
label = 'local.sweethouse.sku-mapping'
domain = 'gui/'+str(os.getuid())
plist = home / ('Library/LaunchAgents/'+label+'.plist')
if plist.exists():
    subprocess.run(['launchctl','bootout',domain+'/'+label],check=False)
plist.write_bytes(plistlib.dumps(dict(Label=label,ProgramArguments=[str(node),str(runtime/'web.mjs'),str(data)],RunAtLoad=True,KeepAlive=True)))
# bootout can return before launchd finishes releasing the old label.
for attempt in range(8):
    result = subprocess.run(['launchctl','bootstrap',domain,plist], capture_output=True)
    if result.returncode == 0:
        break
    if result.returncode != 5 or attempt == 7:
        raise SystemExit(result.stderr.decode())
    time.sleep(0.5)
cmd=agent/'scripts/sku-mapping'
cmd.write_text('#!/bin/sh\nexec '+shlex.join([str(node),str(runtime/'client.mjs'),str(data)])+' "$@"\n')
cmd.chmod(0o700)
guide=agent/'AGENTS.md'
body=guide.read_text().split('<!-- mini-accounting-mapping -->')[0]
if '<!-- /mini-accounting-mapping -->' in guide.read_text():
    body+=guide.read_text().split('<!-- /mini-accounting-mapping -->',1)[1]
guide.write_text(body.rstrip()+'\n\n<!-- mini-accounting-mapping -->\n'+(src/'agent-guide.md').read_text()+'\n<!-- /mini-accounting-mapping -->\n')
