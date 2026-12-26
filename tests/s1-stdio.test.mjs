import '../test-isolation-preload.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { writeNotifyBinding, readLocalRoute } from '../src/notify/receiver-binding.mjs';

test('stdio dispatch preserves wake policies, native options and the host root chat', { timeout: 15000 }, async t => {
  const jobs = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const data of req) body += data;
    const path = req.url.split('?')[0].split('/').at(-1);
    if (path === 'jobs' && body) jobs.push(JSON.parse(body));
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ok: true, service: 'dsh-adapter-hub', notify_queue: true,
      config: { codex_wake_strategy: 'quiet' }, jobs: [],
      job: { id: 'hub-' + jobs.length, status: 'done', result: 'fixture' } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + server.address().port;
  writeNotifyBinding({ receiverId: 'fixture', hubUrl: url });
  const child = spawn(process.execPath, ['src/server.mjs'], {
    env: { ...process.env, DSHPLUGIN_ADAPTER_HUB: url }, stdio: ['pipe','pipe','inherit'],
  });
  t.after(() => { child.kill(); server.closeAllConnections(); server.close(); });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  async function rpc(method, params) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
    const msg = JSON.parse((await lines.next()).value);
    assert.equal(msg.error, undefined);
    return msg.result;
  }
  await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const chat = '11111111-1111-4111-8111-111111111111';
  async function call(args, meta = {}, name = 'dsh_spawn_worker') {
    const result = await rpc('tools/call', { name, arguments: args, _meta: meta });
    const raw = result.content[0].text;
    assert.ok(!result.isError, raw);
    return JSON.parse(raw);
  }
  const task = { task: 'read fixture', cwd: process.cwd() };
  const denied = await call({ ...task, wake_strategy: 'notify' });
  assert.match(denied.error, /metadata/);
  assert.equal(jobs.length, 0);
  const quiet = await call(task);
  assert.equal(quiet.wake.strategy, 'quiet');
  assert.equal(jobs[0].notify, undefined);
  const auto = await call({ ...task, wake_strategy: 'auto_finish', wake_interval_seconds: 45 });
  assert.equal(auto.wake.interval_seconds, 45);
  const result = await call({ job_id: auto.id, wait_seconds: 45, wake_deadline_ms: auto.wake.deadline_ms }, {}, 'dsh_worker_result');
  assert.equal(result.wake_wait.action, 'finished');
  const receipt = await call({ ...task, wake_strategy: 'notify', lease_seconds: 120 },
    { 'x-codex-turn-metadata': JSON.stringify({ session_id: chat }) });
  assert.equal(receipt.wake.strategy, 'notify');
  assert.equal(jobs.length, 3);
  assert.equal(jobs[2].lease_seconds, 120);
  assert.equal(jobs[2].notify.codex_thread_id, chat);
  assert.equal(readLocalRoute(receipt.notify.dispatch_id).codexThreadId, chat);
});
