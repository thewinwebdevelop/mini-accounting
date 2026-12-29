"""Refresh a local reference snapshot using the accounting agent's read-only CLI."""
import datetime
import json
import os
from pathlib import Path
import subprocess
import sys

agent, directory = map(Path, sys.argv[1:])
os.umask(0o077)
items = []
for topic in ['costs', 'stock-skus']:
    offset = 0
    while True:
        data = json.loads(subprocess.check_output([
            agent / 'scripts/mini-accounting', topic, '--offset', str(offset)
        ], timeout=60))
        for r in data['rows']:
            if not r['sku']:
                continue
            if topic == 'costs':
                items.append(dict(sku=r['sku'], source='ฝากขาย', cost=float(r['unit_cost_baht'])))
            elif r['status'] == 'active':
                items.append(dict(sku=r['sku'], source='หจก.', cost=r['default_unit_cost']))
        offset += len(data['rows'])
        if offset == data['total']:
            break
        if not data['rows'] or offset > data['total']:
            raise RuntimeError('Incomplete snapshot')
for color in ('ขาว', 'ดำ'):
    code = 'SH-577-' + color
    if not any(r['sku'] == code for r in items):
        items.append(dict(sku=code, source='เจ้าของแจ้ง · รอตรวจทะเบียน', cost=75))
directory.mkdir(exist_ok=True, parents=True)
out = directory / 'catalog.tmp'
out.write_text(json.dumps(dict(items=items, asOf=datetime.datetime.now(datetime.timezone.utc).isoformat()),ensure_ascii=False))
out.replace(directory / 'catalog.json')
print('Reference rows:',len(items))
