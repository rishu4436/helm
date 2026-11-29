#!/usr/bin/env python3
"""UX 2.0 simulator driver (official Even Hub simulator, automation port). Automated — no human participants.
Steps (JSON list):
  {"pick": "<regex>"}            swipe the firmware list selection to the first row matching regex, then tap it
  {"do": "click|up|down|double_click"}   raw gesture
  {"expect": "<screen-key prefix>"}       wait for that screen (combined with pick/do: waits after the gesture)
  {"shot": "name"}               screenshot after the step   {"settle": s} {"timeout": s} {"note": "..."}
  {"select": "<regex>"}          move the list highlight onto a row without tapping (e.g. to show Cancel/Confirm)
Usage: sim-ux2.py flow.json outdir"""
import json, sys, time, urllib.request, io, os, re
from PIL import Image
B = f"http://localhost:{os.environ.get('SIM_PORT', '9898')}"
def console(): return json.load(urllib.request.urlopen(f'{B}/api/console'))['entries']
def inp(a):
    urllib.request.urlopen(urllib.request.Request(f'{B}/api/input', data=json.dumps({'action': a}).encode(), headers={'Content-Type': 'application/json'}, method='POST')); time.sleep(0.35)
def shot(path):
    raw = Image.open(io.BytesIO(urllib.request.urlopen(f'{B}/api/screenshot/glasses').read())).convert('RGBA')
    bg = Image.new('RGBA', raw.size, (0, 0, 0, 255)); bg.alpha_composite(raw)
    bg.convert('RGB').resize((raw.size[0] * 2, raw.size[1] * 2), Image.NEAREST).save(path)
def entries(): return console()
def msgs(): return [e['message'] for e in entries()]
def last_id():
    e = entries(); return e[-1]['id'] if e else -1
def current():
    scr, rows = None, []
    for m in msgs():
        if m.startswith('[HELM] screen '): scr = m.split()[2]; rows = []
        elif m.startswith('[HELM] list '): rows = m.split(': ', 1)[1].split(' ¦ ')
    return scr, rows
def wait_screen(prefix, seen, timeout):
    # the simulator console is a 150-entry ring buffer: track entry ids, not positions
    t0 = time.time()
    while time.time() - t0 < timeout:
        for m in [e['message'] for e in entries() if e['id'] > seen]:
            if m.startswith('[HELM] screen ') and (m.split()[2].startswith(prefix) if prefix else m.split()[2] not in ('loading', 'splash')): return m.split()[2]
        time.sleep(0.25)
    return None
flow = json.load(open(sys.argv[1])); out = sys.argv[2]; os.makedirs(out, exist_ok=True)
log, failed = [], False
for st in flow:
    seen = last_id(); scr, rows = current(); rec = {k: st[k] for k in ('pick', 'select', 'do', 'expect', 'shot', 'note') if k in st}; rec['from'] = scr
    target = st.get('pick') or st.get('select')
    if target:
        idx = next((i for i, r in enumerate(rows) if re.search(target, r)), None)
        if idx is None and st.get('optional'): rec['skipped'] = 'optional row not present'; log.append(rec); print('SKIP', json.dumps(rec, ensure_ascii=False)); continue
        if idx is None: rec['error'] = f'no row matches {target!r}; rows={rows}'; log.append(rec); failed = True; print('FAIL', json.dumps(rec, ensure_ascii=False)); break
        rec['row'] = rows[idx]; rec['index'] = idx
        for _ in range(idx): inp('down')
        if st.get('pick'): inp('click')
    if st.get('play'):
        import subprocess; time.sleep(st.get('lead', 1.0)); subprocess.run(['paplay', '-d', 'speakers', st['play']], check=True); rec['played'] = os.path.basename(st['play'])
    if st.get('do'): inp(st['do'])
    if st.get('pick') or st.get('do') or st.get('expect'):
        waits = st.get('expect') or st.get('pick') or st.get('do') in ('click', 'double_click')
        got = wait_screen(st.get('expect'), seen, st.get('timeout', 40 if st.get('play') else 25)) if waits else scr
        rec['reached'] = got
        if st.get('expect') and not got: rec['error'] = f"screen {st['expect']} not reached"; failed = True
    time.sleep(st.get('settle', 0.9))
    if st.get('shot'): shot(f"{out}/{st['shot']}.png")
    log.append(rec); print('FAIL' if 'error' in rec else 'OK  ', json.dumps(rec, ensure_ascii=False), flush=True)
    if failed: break
json.dump({'kind': 'automated simulator run (no human participants)', 'simulator': 'evenhub-simulator 0.9.5', 'flow': os.path.basename(sys.argv[1]), 'steps': log, 'passed': not failed,
           'helmConsole': [m for m in msgs() if m.startswith('[HELM]') and not m.startswith('[HELM] list ')][-80:]}, open(f"{out}/run-log-{os.path.basename(sys.argv[1]).replace('.json', '')}.json", 'w'), indent=1, ensure_ascii=False)
sys.exit(1 if failed else 0)
