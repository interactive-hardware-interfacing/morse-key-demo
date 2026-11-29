#!/usr/bin/env python3
"""
firmware_test.py — runs the bridge and node firmware together against a fake
ESP-NOW radio (tests/airsim.py) and checks what the bridge prints.
CircuitPython modules are mocked; this checks logic, not the radio.
    python tests/firmware_test.py
"""
import os, re, sys, time
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import airsim
airsim.install()
from airsim import Air, wait_for, json_lines

FW = os.path.join(HERE, '..', 'firmware')
failures = []


def check(cond, msg):
    print(('  ok    ' if cond else '  FAIL  ') + msg)
    if not cond:
        failures.append(msg)


def of(board, t):
    return [o for o in json_lines(board) if o.get('t') == t]


def setline(name, value):
    """Rewrite a `NAME = ...` line the way the page's installer does."""
    return lambda s: re.sub(r'^%s\s*=\s*\S+' % name, '%s = %s' % (name, value), s, count=1, flags=re.M)


def chain(*fs):
    def f(s):
        for g in fs:
            s = g(s)
        return s
    return f

print('morse: key on a lossy link (30 %) -> bridge')
key = {'down': False}
air = Air(loss=0.3, seed=3)
br = air.board('bridge', FW + '/bridge/code.py')
k = air.board('key', FW + '/key/code.py', pins={'D1': lambda: not key['down']})
air.start()
time.sleep(0.3)
presses = [0.1, 0.1, 0.3, 0.1, 0.3, 0.3, 0.1, 0.1]
for d in presses:
    key['down'] = True; time.sleep(d); key['down'] = False; time.sleep(0.12)
check(wait_for(lambda: len(of(k, 'edge')) == 2 * len(presses)), 'wired key prints every edge')
time.sleep(1.5)   # let a heartbeat land
ed = of(br, 'edge')
check(len(ed) >= len(presses), 'bridge passes on most edges despite loss (%d of %d)' % (len(ed), 2 * len(presses)))
check(ed and ed[-1]['down'] is False, 'the key ends up released at the bridge (heartbeat repairs a lost release)')
check(len({o['seq'] for o in ed}) == len(ed), 'no duplicate edges (each is sent twice)')
dur = [ed[i + 1]['ms'] - ed[i]['ms'] for i in range(len(ed) - 1)
       if ed[i]['down'] and not ed[i + 1]['down'] and not ed[i + 1].get('late') and ed[i + 1]['seq'] == ed[i]['seq'] + 1]
check(dur and all(abs(d - 100) < 25 or abs(d - 300) < 25 for d in dur), 'press lengths come from the key clock: %s' % dur)
br.write('NODE 5\n')
check(wait_for(lambda: of(br, 'cfg') and of(br, 'cfg')[-1]['node'] == 5), 'NODE 5 answered')
check(wait_for(lambda: of(br, 'idle'), 5), 'with another key ID the bridge reports the key as gone (idle)')
check(wait_for(lambda: of(br, 'stats') and of(br, 'stats')[-1]['ignored'] > 0, 3), 'stats counts ignored frames')
errs = air.stop()
check(not errs, 'no board raised: %s' % errs)

print('\n%d failure(s)' % len(failures) if failures else '\nall firmware checks passed')
sys.exit(1 if failures else 0)
