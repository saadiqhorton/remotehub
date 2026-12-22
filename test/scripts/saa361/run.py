#!/usr/bin/env python3
"""SAA-361: repeatable guacd CPU / memory / latency measurement.

    python3 test/scripts/saa361/run.py up            build and start the private stack
    python3 test/scripts/saa361/run.py run [opts]    measure; appends to <out>/results.jsonl
    python3 test/scripts/saa361/run.py report        markdown tables from results.jsonl
    python3 test/scripts/saa361/run.py down          remove this stack, its volume and images

Needs Docker, Python 3 and the guacd image built by compose.yaml. Linux with cgroup v2.
Everything it starts is pinned to one CPU core, and it stops the stack if the host load passes 4.
"""
import argparse, json, math, os, random, subprocess, sys, threading, time

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '../../..'))
WORK = os.environ.get('SAA361_WORK', '/tmp/rh-saa361/work')
ENV = dict(os.environ, SAA361_WORK=WORK)
COMPOSE = ['docker', 'compose', '--project-directory', ROOT, '-f', os.path.join(ROOT, 'compose.yaml'),
           '-f', os.path.join(HERE, 'compose.measure.yaml')]
SERVICES = ['guacd', 'remotehub', 'target-vnc', 'target-rdp', 'browser']
CORE = int(os.environ.get('SAA361_CORE', '1'))  # compose.measure.yaml reads the same variable
VIDEO_KEYS = 0  # set from --video-keys: short bursts keep video runs under the load limit
MAX_LOAD = 4.0  # stop the stack when the 1-minute load average passes this
START_LOAD = 1.5  # wait for the load to fall below this before each case
# name: (sessions, keypresses per typing session, all sessions type, video on)
CASES = {
    'idle1': (1, 0, False, False), 'typing1': (1, 150, False, False), 'video1': (1, 150, False, True),
    'idle4': (4, 0, False, False), 'typing4': (4, 150, True, False),
    'video3': (3, 150, False, True), 'video4': (4, 150, False, True),
}


def sh(args, **kw):
    return subprocess.run(args, check=True, text=True, env=ENV, **kw)


def out(args):
    return sh(args, stdout=subprocess.PIPE).stdout.strip()


def prepare():
    os.makedirs(os.path.join(WORK, 'tune'), exist_ok=True)
    src = open(os.path.join(ROOT, 'server/desktop-bridge.js')).read()
    needle = 'const params = { ...connectionParameters(host, settings, credentials), ...extraParams };'
    assert needle in src, 'desktop-bridge.js changed; update run.py'
    src = src.replace(needle, needle + '\n    try { Object.assign(params, JSON.parse(readFileSync(\'/tune/params.json\', \'utf8\'))[settings.protocol] ?? {}); } catch { /* defaults */ }')
    src = src.replace("import net from 'node:net';", "import net from 'node:net';\nimport { readFileSync } from 'node:fs';")
    open(os.path.join(WORK, 'desktop-bridge.js'), 'w').write(src)


def tune(params):
    json.dump(params, open(os.path.join(WORK, 'tune/params.json'), 'w'))


def cid(service):
    return out(COMPOSE + ['ps', '-q', '--no-trunc', service])


def read_cgroup(container):
    base = f'/sys/fs/cgroup/system.slice/docker-{container}.scope'
    kv = lambda f: dict(line.split() for line in open(f'{base}/{f}'))
    cpu, mem = kv('cpu.stat'), kv('memory.stat')
    return int(cpu['usage_usec']), int(cpu.get('throttled_usec', 0)), int(mem['anon']), int(open(f'{base}/memory.current').read())


def host_cpu(name='cpu'):
    for line in open('/proc/stat'):
        if line.split()[0] == name:
            f = [int(x) for x in line.split()[1:9]]
            return sum(f) - f[3] - f[4], sum(f)


def wait_for_quiet():
    while os.getloadavg()[0] > START_LOAD:
        time.sleep(5)


class Watchdog(threading.Thread):
    """Stops the stack if the 1-minute load passes MAX_LOAD."""
    def __init__(self):
        super().__init__(daemon=True)
        self.stop_flag, self.tripped, self.peak = threading.Event(), False, 0

    def run(self):
        while not self.stop_flag.wait(2):
            load = os.getloadavg()[0]
            self.peak = max(self.peak, load)
            if load > MAX_LOAD:
                self.tripped = True
                print(f'LOAD {load:.2f} passed {MAX_LOAD}; stopping the stack', flush=True)
                subprocess.run(COMPOSE + ['stop', '-t', '2'], env=ENV)
                return


def mem_available_mib():
    for line in open('/proc/meminfo'):
        if line.startswith('MemAvailable'):
            return int(line.split()[1]) // 1024


class Sampler(threading.Thread):
    def __init__(self, ids):
        super().__init__(daemon=True)
        self.ids, self.stop_flag, self.peak = ids, threading.Event(), {}

    def sample(self):
        now = {s: read_cgroup(c) for s, c in self.ids.items()}
        for s, v in now.items():
            peak = self.peak.setdefault(s, [0, 0])
            peak[0], peak[1] = max(peak[0], v[2]), max(peak[1], v[3])
        self.last, self.t1, self.h1, self.c1 = now, time.time(), host_cpu(), host_cpu(f'cpu{CORE}')
        self.load = max(self.load, os.getloadavg()[0])

    def run(self):
        self.t0 = time.time(); self.h0 = host_cpu(); self.c0 = host_cpu(f'cpu{CORE}'); self.load = 0
        self.first = {s: read_cgroup(c) for s, c in self.ids.items()}
        try:
            self.sample()
            while not self.stop_flag.wait(1):
                self.sample()
            self.sample()
        except (FileNotFoundError, ProcessLookupError, OSError):
            pass  # the load watchdog stopped the stack; keep the last complete sample

    def result(self):
        self.stop_flag.set(); self.join()
        wall = self.t1 - self.t0
        r = {s: {'cpu': (self.last[s][0] - self.first[s][0]) / wall / 1e4,
                 'throttled': (self.last[s][1] - self.first[s][1]) / wall / 1e4,
                 'anon_mib': self.peak[s][0] / 2**20, 'current_mib': self.peak[s][1] / 2**20} for s in self.ids}
        busy = self.h1[0] - self.h0[0]
        r['host'] = {'busy_pct_of_all_cores': 100 * busy / (self.h1[1] - self.h0[1]), 'load1': self.load,
                     'core_busy_pct': 100 * (self.c1[0] - self.c0[0]) / (self.c1[1] - self.c0[1]),
                     'mem_available_mib': mem_available_mib(), 'seconds': wall}
        return r


def video(protocol, sessions, on):
    sig = '-USR1' if on else '-USR2'
    # Each workload app renders its frames at start, so signal by process, per session.
    if protocol == 'vnc':
        script = f'for p in $(pgrep -x latapp); do d=$(tr "\\0" "\\n" </proc/$p/environ | sed -n "s/^DISPLAY=://p"); [ "$d" -le {sessions} ] && kill {sig} $p; done; true'
    else:
        users = ' '.join(f'u{n}' for n in range(1, sessions + 1))
        script = f'for u in {users}; do pkill {sig} -x -u $u latapp; done; true'
    sh(COMPOSE + ['exec', '-T', '-u', 'root', f'target-{protocol}', 'sh', '-c', script])


def setup_code():
    r = subprocess.run(COMPOSE + ['exec', '-T', 'remotehub', 'cat', '/app/data/SETUP-CODE.txt'], env=ENV, capture_output=True, text=True)
    return r.stdout.strip()


def one_case(protocol, name, run, ids, keys_override, label, outdir):
    sessions, keys, all_type, vid = CASES[name]
    if keys and keys_override:
        keys = keys_override
    if vid and VIDEO_KEYS:
        keys = VIDEO_KEYS
    wait_for_quiet()
    if mem_available_mib() < 700:
        sys.exit(f'aborting: host too loaded (load {os.getloadavg()[0]}, {mem_available_mib()} MiB available)')
    cfg = dict(protocol=protocol, sessions=sessions, keys=keys, allType=all_type, video=vid, idleSeconds=60,
               setupCode=setup_code(), shot=f'/tmp/{protocol}-{name}.png')
    p = subprocess.Popen(COMPOSE + ['exec', '-T', 'browser', 'node', '/saa361/probe.mjs', json.dumps(cfg)], env=ENV,
                         stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    sampler = None
    usage = None
    result = None
    partial = {'latency': [], 'lost': 0}
    dog = Watchdog(); dog.start()
    try:
        for line in p.stdout:
            if line.startswith('READY'):
                if vid:
                    video(protocol, sessions, True)
                time.sleep(4 if vid else 10)  # settle
                sampler = Sampler(ids); sampler.start()
                p.stdin.write('go\n'); p.stdin.flush()
            elif line.startswith('KEY '):
                ms = json.loads(line[4:])
                if ms is None:
                    partial['lost'] += 1
                else:
                    partial['latency'].append(ms)
            elif line.startswith('RESULT '):
                result = json.loads(line[7:])
                usage = sampler.result(); sampler = None
        p.wait(timeout=60)
    finally:
        if p.poll() is None:
            p.kill()
        if sampler:
            usage = sampler.result()
        dog.stop_flag.set(); dog.join()
        if not dog.tripped:
            video(protocol, 4, False)
    if dog.tripped:
        with open(os.path.join(outdir, 'results.jsonl'), 'a') as f:
            f.write(json.dumps(dict(label=label, protocol=protocol, case=name, run=run, failed=True, loadStop=dog.peak, partial=partial, sessions=sessions, usage=usage)) + '\n')
        with_usage = f"guacd {usage['guacd']['cpu']:.0f}% core {usage['host']['core_busy_pct']:.0f}% " if usage else ''
        print(f'{label} {protocol} {name} run {run}: stopped on load {dog.peak:.2f} after {len(partial["latency"])} keys, {with_usage}'
              f'p50 {pct(partial["latency"], 50)} p95 {pct(partial["latency"], 95)}', flush=True)
        wait_for_quiet()
        return sh(COMPOSE + ['up', '-d', '--wait', '--no-build'])
    if result is None:
        print(f'FAILED {protocol} {name} run {run}', flush=True)
        record = dict(label=label, protocol=protocol, case=name, run=run, failed=True)
    else:
        record = dict(label=label, protocol=protocol, case=name, run=run, sessions=sessions, usage=usage, **result)
    with open(os.path.join(outdir, 'results.jsonl'), 'a') as f:
        f.write(json.dumps(record) + '\n')
    if result:
        print(f"{label} {protocol} {name} run {run}: p50 {pct(result['latency'], 50)} p95 {pct(result['latency'], 95)} lost {result['lost']} "
              f"guacd {usage['guacd']['cpu']:.0f}% {usage['guacd']['anon_mib']:.0f}MiB host {usage['host']['busy_pct_of_all_cores']:.0f}% "
              f"fps {[round(x, 1) for x in result['fps']]} size {result['size']}", flush=True)
    # Let the sessions and their desktops wind down.
    time.sleep(8)


def empty_baseline(ids, label, outdir, seconds=60):
    wait_for_quiet()
    s = Sampler(ids); s.start(); time.sleep(seconds)
    with open(os.path.join(outdir, 'results.jsonl'), 'a') as f:
        f.write(json.dumps(dict(label=label, protocol='-', case='nosession', run=0, sessions=0, usage=s.result(), latency=[], server=[], lost=0, fps=[])) + '\n')


def pct(values, p):
    if not values:
        return None
    v = sorted(values)
    return v[max(0, math.ceil(p / 100 * len(v)) - 1)]


def report(outdir):
    rows = [json.loads(l) for l in open(os.path.join(outdir, 'results.jsonl'))]
    groups = {}
    for r in rows:
        groups.setdefault((r['label'], r['protocol'], r['case']), []).append(r)
    rng = lambda xs, d=0: '-' if not xs else (f'{xs[0]:.{d}f}' if len(xs) == 1 else f'{sum(xs)/len(xs):.{d}f} ({min(xs):.{d}f}-{max(xs):.{d}f})')
    print('### Latency (ms) and video frame rate\n\nPooled over runs; "p95 by run" shows the spread between runs.\n')
    print('| set | protocol | case | runs | keys | p50 | p95 | p95 by run | max | lost | key-to-first-image p50 | fps per session, mean (min-max) |\n|---|---|---|---|---|---|---|---|---|---|---|---|')
    for (label, proto, case), rs in groups.items():
        good = [r for r in rs if not r.get('failed')]
        lat = [x for r in good for x in r['latency']]
        if case == 'nosession':
            continue
        srv = [x for r in good for x in r['server']] if not CASES[case][3] else []
        fps = [x for r in good for x in r['fps']]
        failed = len(rs) - len(good)
        print(f"| {label} | {proto} | {case} | {len(good)}{f' (+{failed} failed)' if failed else ''} | {len(lat)} | {pct(lat,50) or '-'} | {pct(lat,95) or '-'} | "
              f"{', '.join(str(pct(r['latency'],95)) for r in good if r['latency']) or '-'} | {max(lat) if lat else '-'} | {sum(r['lost'] for r in good)} | {pct(srv,50) or '-'} | {rng(fps,1)} |")
    print('\n### CPU (% of one core) and memory (MiB anonymous, peak)\n\nMean over runs (min-max). "host" is % of both cores together; "thr" is the time a CPU cap held the container back.\n')
    print('| set | protocol | case | guacd CPU | guacd MiB | server CPU | server MiB | target CPU | target thr | target MiB | browser CPU | browser thr | host busy % | core busy % | peak load1 |\n|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|')
    for (label, proto, case), rs in groups.items():
        good = [r for r in rs if not r.get('failed')]
        if not good:
            continue
        col = lambda s, k: rng([r['usage'][s][k] for r in good])
        t = f'target-{proto}' if proto != '-' else 'target-vnc'
        print(f"| {label} | {proto} | {case} | {col('guacd','cpu')} | {col('guacd','anon_mib')} | {col('remotehub','cpu')} | {col('remotehub','anon_mib')} | {col(t,'cpu')} | {col(t,'throttled')} | {col(t,'anon_mib')} | {col('browser','cpu')} | {col('browser','throttled')} | {col('host','busy_pct_of_all_cores')} | {col('host','core_busy_pct')} | {col('host','load1')} |")


def load_stops(rows):
    stops = [r for r in rows if r.get('loadStop')]
    if not stops:
        return
    print('\n### Runs stopped by the load limit\n\n| set | protocol | case | run | peak load1 | keys before stop | p50 | p95 | lost | guacd CPU | core busy % |\n|---|---|---|---|---|---|---|---|---|---|---|')
    for r in stops:
        p = r['partial']
        print(f"| {r['label']} | {r['protocol']} | {r['case']} | {r['run']} | {r['loadStop']:.2f} | {len(p['latency'])} | {pct(p['latency'],50) or '-'} | {pct(p['latency'],95) or '-'} | {p['lost']} | {format(u['guacd']['cpu'],'.0f') if (u:=r.get('usage')) else '-'} | {format(u['host']['core_busy_pct'],'.0f') if u else '-'} |")


def main():
    os.sched_setaffinity(0, {CORE})
    ap = argparse.ArgumentParser()
    ap.add_argument('command', choices=['up', 'run', 'report', 'down'])
    ap.add_argument('--out', default=os.path.join(WORK, 'out'))
    ap.add_argument('--runs', type=int, default=3)
    ap.add_argument('--keys', type=int, default=0, help='override keypresses per typing session')
    ap.add_argument('--video-keys', type=int, default=0, help='override keypresses per video session')
    ap.add_argument('--protocols', default='vnc,rdp')
    ap.add_argument('--cases', default=','.join(CASES))
    ap.add_argument('--label', default='default')
    ap.add_argument('--params', default='{}', help='guacd parameters under test, e.g. {"vnc":{"color-depth":"8"}}')
    ap.add_argument('--no-baseline', action='store_true')
    a = ap.parse_args()
    os.makedirs(a.out, exist_ok=True)
    global VIDEO_KEYS
    VIDEO_KEYS = a.video_keys
    if a.command == 'report':
        report(a.out)
        return load_stops([json.loads(l) for l in open(os.path.join(a.out, 'results.jsonl'))])
    prepare()
    if a.command == 'up':
        tune({})
        image = ENV.get('SAA361_GUACD_IMAGE', 'remotehub/guacd:1.6.1-ecca029b')
        out(['docker', 'image', 'inspect', '-f', '{{.Id}}', image])
        classic = dict(ENV, DOCKER_BUILDKIT='0')
        for tag, context, dockerfile in [('server', ROOT, 'Dockerfile'), ('target', HERE, 'target.Dockerfile'), ('browser', HERE, 'browser.Dockerfile')]:
            wait_for_quiet()
            subprocess.run(['docker', 'build', f'--cpuset-cpus={CORE}', '--label', 'saa361=1', '-t', f'rh-saa361/{tag}:run',
                            '-f', os.path.join(context, dockerfile), context], check=True, env=classic)
        return sh(COMPOSE + ['up', '-d', '--wait', '--no-build'])
    if a.command == 'down':
        return sh(COMPOSE + ['down', '-v', '--remove-orphans'] ) and subprocess.run(['docker', 'image', 'rm', 'rh-saa361/server:run', 'rh-saa361/target:run', 'rh-saa361/browser:run'])
    ids = {s: cid(s) for s in SERVICES}
    tune(json.loads(a.params))
    try:
        path = os.path.join(a.out, 'results.jsonl')
        rows = [json.loads(l) for l in open(path)] if os.path.exists(path) else []
        done = {(r['label'], r['protocol'], r['case'], r['run']) for r in rows}
        if not a.no_baseline and (a.label, '-', 'nosession', 0) not in done:
            empty_baseline(ids, a.label, a.out)
        for run in range(1, a.runs + 1):
            for protocol in a.protocols.split(','):
                for case in a.cases.split(','):
                    if (a.label, protocol, case, run) not in done:
                        one_case(protocol, case, run, ids, a.keys, a.label, a.out)
    finally:
        tune({})


if __name__ == '__main__':
    main()
