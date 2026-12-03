'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { PCNetwork, parsePing, parseGateway, parseCounters, delta, exposure } = require('../lib/pc-network');

async function tempDir(t) {
  const base = path.join(__dirname, '..', '.test-tmp');
  await fs.mkdir(base, { recursive: true });
  const dir = await fs.mkdtemp(path.join(base, 'pc-network-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}
const PING_OK = `
Pinging 192.168.1.1 with 32 bytes of data:
Reply from 192.168.1.1: bytes=32 time=1ms TTL=64
Reply from 192.168.1.1: bytes=32 time<1ms TTL=64
Reply from 192.168.1.1: bytes=32 time=2ms TTL=64
Reply from 192.168.1.1: bytes=32 time=3ms TTL=64

Ping statistics for 192.168.1.1:
    Packets: Sent = 4, Received = 4, Lost = 0 (0% loss),
Approximate round trip times in milli-seconds:
    Minimum = 0ms, Maximum = 3ms, Average = 1ms`;
const PING_LOST = `
Pinging 1.1.1.1 with 32 bytes of data:
Request timed out.
Reply from 192.168.1.50: Destination host unreachable.
Request timed out.
Request timed out.

Ping statistics for 1.1.1.1:
    Packets: Sent = 4, Received = 1, Lost = 3 (75% loss),`;
const ROUTE = `===========================================================================
IPv4 Route Table
===========================================================================
Active Routes:
Network Destination        Netmask          Gateway       Interface  Metric
          0.0.0.0          0.0.0.0     192.168.56.1   192.168.56.10    281
          0.0.0.0          0.0.0.0         192.168.1.1       192.168.1.50     25
===========================================================================
Persistent Routes:
  Network Address          Netmask  Gateway Address  Metric
          0.0.0.0          0.0.0.0         192.168.1.1  Default
===========================================================================`;
const NETSTAT = (rx, tx) => `Interface Statistics

                           Received            Sent

Bytes                    ${rx}      ${tx}
Unicast packets             9466398        11048071
`;

test('ping, route and counter output parse, including lost replies, <1 ms and 32-bit wraps', () => {
  assert.deepEqual(parsePing(PING_OK), { ms: 1.6, lost: 0, max: 3 });
  // "Destination host unreachable" is a reply line without a time: it counts as lost.
  assert.deepEqual(parsePing(PING_LOST), { ms: null, lost: 4, max: null });
  assert.deepEqual(parsePing(''), { ms: null, lost: 4, max: null });
  assert.equal(parseGateway(ROUTE).gateway, '192.168.1.1');
  assert.equal(parseGateway('no routes'), null);
  assert.deepEqual(parseCounters(NETSTAT(1203868728, 3154961984)), { rx: 1203868728, tx: 3154961984 });
  assert.equal(parseCounters('nothing'), null);
  assert.equal(delta(150, 100), 50);
  assert.equal(delta(10, 2 ** 32 - 10), 20);   // wrapped once
  assert.equal(exposure('127.0.0.1').kind, 'local');
  assert.equal(exposure('::').kind, 'open');
  assert.equal(exposure('192.168.1.50').kind, 'card');
});

// A pretend PC: the router always answers; the internet answers unless `down`.
function fakeRun(state) {
  return async (file, args) => {
    if (file === 'route.exe') return { code: 0, stdout: ROUTE };
    if (file === 'netstat.exe') { state.rx += state.step; state.tx += state.step / 2; return { code: 0, stdout: NETSTAT(state.rx, state.tx) }; }
    if (file === 'ping.exe') {
      const host = args.at(-1);
      state.pinged.push(host);
      if (host === '192.168.1.1') return { code: state.routerDown ? 1 : 0, stdout: state.routerDown ? PING_LOST : PING_OK };
      return { code: state.down ? 1 : 0, stdout: state.down ? PING_LOST : PING_OK.replaceAll('192.168.1.1', '1.1.1.1').replace('time=1ms', 'time=12ms') };
    }
    return { code: 1, stdout: '' };
  };
}

test('samples record pings and data, track outages with their cause, and alert while the internet is down', async t => {
  const dir = await tempDir(t), events = [];
  let now = Date.parse('2026-11-04T10:00:00');
  const state = { rx: 1000, tx: 1000, step: 6000, pinged: [], down: false, routerDown: false };
  const net = new PCNetwork({ dataDir: dir, now: () => now, run: fakeRun(state), activity: { record: e => events.push(e) } });
  await net.ready;
  await net.readCounters(); now += 15000; await net.readCounters();
  now += 45000; await net.sample();
  assert.deepEqual(state.pinged.slice(0, 2).sort(), ['1.1.1.1', '192.168.1.1']);
  const first = net.data.samples[0];
  assert.equal(first[1], 1.6);           // router ms
  assert.equal(first[4], 0);             // internet lost
  assert.ok(first[5] > 0 && first[6] > 0);
  state.down = true;
  for (let i = 0; i < 3; i++) { now += 60000; await net.sample(); }
  assert.equal(net.alerts().length, 1);
  assert.match(net.alerts()[0].title, /internet is not answering/);
  state.routerDown = true; now += 60000; await net.sample();
  assert.match(net.alerts()[0].title, /router is not answering/);
  state.down = false; state.routerDown = false; now += 60000; await net.sample();
  assert.equal(net.alerts().length, 0);
  assert.equal(events.length, 1);
  assert.match(events[0].text, /down for 4 min.*router did not answer/);
  const view = await net.view({ range: '24h' });
  assert.equal(view.outages.length, 1);
  assert.equal(view.outages[0].cause, 'router');
  assert.equal(view.summary.outages, 1);
  assert.ok(view.points.length >= 1 && view.points.length <= 3);   // 5-minute buckets
  assert.ok(view.summary.internetLoss > 0);
  await assert.rejects(net.view({ range: '1y' }), /24h or 7d/);
  // Saved and read back; samples older than 7 days are dropped on the next sample.
  await net.save();
  const again = new PCNetwork({ dataDir: dir, now: () => now + 8 * 86400000, run: fakeRun(state) });
  await again.ready;
  assert.equal(again.data.samples.length, 6);
  await again.sample();
  assert.equal(again.data.samples.length, 1);
});

test('live speed comes from two counter readings; ports are grouped by program with Windows services marked', async t => {
  const dir = await tempDir(t);
  let now = 1_000_000;
  const state = { rx: 0, tx: 0, step: 3_000_000, pinged: [], down: false };
  const raw = {
    ports: [
      { proto: 'TCP', address: '0.0.0.0', port: 80, pid: 10 }, { proto: 'TCP', address: '::', port: 80, pid: 10 }, { proto: 'TCP', address: '0.0.0.0', port: 443, pid: 10 },
      { proto: 'TCP', address: '127.0.0.1', port: 3306, pid: 20 }, { proto: 'UDP', address: '0.0.0.0', port: 28015, pid: 30 },
      { proto: 'TCP', address: '0.0.0.0', port: 135, pid: 900 }, { proto: 'TCP', address: '0.0.0.0', port: 445, pid: 4 }
    ],
    processes: [{ pid: 10, name: 'httpd', path: 'C:\\xampp\\apache\\bin\\httpd.exe', connections: 2 }, { pid: 20, name: 'mysqld', path: '', connections: 0 }, { pid: 30, name: 'RustDedicated', path: '', connections: 5 }, { pid: 900, name: 'svchost', path: '', connections: 0 }]
  };
  const net = new PCNetwork({ dataDir: dir, now: () => now, run: fakeRun(state), powershell: async () => ({ code: 0, stdout: '\uFEFF' + JSON.stringify(raw) }) });
  let live = await net.live();
  assert.equal(live.download, null);   // one reading is not a speed yet
  now += 2000; live = await net.live();
  assert.equal(live.download, 1_500_000);
  assert.equal(live.upload, 750_000);
  const ports = await net.ports();
  assert.equal(ports.count, 6);         // TCP 80 on 0.0.0.0 and :: is one "open" port
  assert.deepEqual(ports.programs.map(p => p.label || p.name), ['Apache', 'MySQL', 'Rust server', 'svchost', 'System']);
  assert.deepEqual(ports.programs.filter(p => p.windows).map(p => p.name), ['svchost', 'System']);
  assert.equal(ports.programs[1].ports[0].exposure, 'local');
  const broken = new PCNetwork({ dataDir: dir, run: fakeRun(state), powershell: async () => ({ code: 1, stdout: '' }) });
  await assert.rejects(broken.ports(), /did not return the list of ports/);
});
