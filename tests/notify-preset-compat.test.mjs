import test from 'node:test';
import assert from 'node:assert/strict';

const CHAT = '11111111-1111-4111-8111-111111111111';
const RECV = 'recv-preset';
const HUB_TOKEN = 'a'.repeat(64);

// ---- isolation guard ------------------------------------------------------
{
  const isolatedRoot = process.env.DSH_TEST_ISOLATION_ROOT;
  if (!isolatedRoot) {
    throw new Error('run with the isolation preload (npm test, or --import ./test-isolation-preload.mjs)');
  }
  const osMod = await import('node:os');
  if (!osMod.homedir().startsWith(isolatedRoot)) {
    throw new Error(`refusing to run: os.homedir() is not isolated (${osMod.homedir()})`);
  }
}

/**
 * `presetMode`:
 *   'ok'          -> resolve returns a preset
 *   'sync-throw'  -> ctx.get('agentPresets') ITSELF throws (the uncovered case)
 *   'async-throw' -> presets.resolve rejects
 *   'slow-ok'     -> resolve resolves after a delay
 *   'slow-throw'  -> resolve rejects after a delay
 */
async function mountHub({ presetMode = 'ok' } = {}) {
  const queue = await import('../src/notify/queue.mjs');
  const hubMod = await import('../src/hub/index.mjs');
  queue.registerReceiver({ id: RECV, label: 'preset harness' });
  const routes = [];
  const ctx = makeCtx({ routes, presetMode });
  const unmount = await hubMod.apply(ctx);
  return { queue, hubMod, routes, unmount };
}

function makeCtx({ routes, presetMode }) {
  return {
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    settings: { get: () => undefined },
    get(name) {
      if (name === 'loader') return { await: async () => {} };
      if (name === 'agentPresets') {
        // A SYNCHRONOUS throw from the service lookup: the previous build let
        // this escape outside any preset error handling.
        if (presetMode === 'sync-throw') throw new Error('preset service unavailable');
        return {
          defaultId: 'minimal',
          async resolve() {
            if (presetMode === 'async-throw') throw new Error('preset store unavailable');
            if (presetMode === 'slow-throw') {
              await new Promise((r) => setTimeout(r, 120));
              throw new Error('preset store timed out');
            }
            if (presetMode === 'slow-ok') await new Promise((r) => setTimeout(r, 120));
            return { id: 'minimal' };
          },
          async mount() {},
        };
      }
      return undefined;
    },
    effect(fn) { return fn?.() ?? (() => {}); },
    inject(deps, fn) {
      if (Array.isArray(deps) && deps.includes('webServer')) return fn({ webServer: makeWebServer(routes) });
      return () => {};
    },
    tools: { register() { return () => {}; } },
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    sessions: { flush: async () => true },
    agents: {
      get: () => undefined,
      create: async ({ setup }) => ({ agent: makeAgent(setup), dispose: async () => {} }),
      resume: async ({ setup }) => ({ agent: makeAgent(setup), dispose: async () => {} }),
    },
  };
}

function makeWebServer(routes) {
  return {
    register(route) {
      routes.push(route);
      return () => { const i = routes.indexOf(route); if (i !== -1) routes.splice(i, 1); };
    },
    getOrigin: () => undefined,
    port: 0,
  };
}

function makeAgent(setup) {
  const agent = {
    disposed: false,
    session: { id: 'session-preset' },
    model: { select() {} },
    async whenIdle() {},
    followup() {},
    on() {},
  };
  queueMicrotask(() => { try { setup?.(agent); } catch { /* fixture */ } });
  return agent;
}

async function serve(routes) {
  const { createServer } = await import('node:http');
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    for (const route of routes) {
      const hit = route.kind === 'exact'
        ? url.pathname === route.path
        : url.pathname === route.path || url.pathname.startsWith(route.path + '/');
      if (hit) return route.handler(req, res);
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'no route' }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }),
  };
}

async function withHub(fn, opts = {}) {
  // Each case gets its OWN notify queue directory. Several cases reuse the same
  // dispatch ids, and a shared queue would make a later case collide (409) with
  // an earlier case's reservation — a test artefact, not a product behaviour.
  // `notifyRoot()` is read per call, so switching the env var per case is enough.
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const previous = process.env.DSH_ADAPTER_NOTIFY_DIR;
  const dir = mkdtempSync(join(tmpdir(), 'dsh-preset-queue-'));
  process.env.DSH_ADAPTER_NOTIFY_DIR = dir;
  let mounted;
  try {
    mounted = await mountHub(opts);
    const srv = await serve(mounted.routes);
    try {
      return await fn({ ...mounted, ...srv });
    } finally {
      await srv.close();
      try { await mounted.unmount?.(); } catch { /* best effort */ }
    }
  } finally {
    if (previous === undefined) delete process.env.DSH_ADAPTER_NOTIFY_DIR;
    else process.env.DSH_ADAPTER_NOTIFY_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
}

const post = (base, body) => fetch(`${base}/_dsh/dsh-adapter/jobs`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-dsh-adapter-token': HUB_TOKEN },
  body: JSON.stringify(body),
});

const getJob = async (base, id) => {
  const r = await fetch(`${base}/_dsh/dsh-adapter/jobs/${encodeURIComponent(id)}`, {
    headers: { 'x-dsh-adapter-token': HUB_TOKEN },
  });
  return { status: r.status, body: await r.json() };
};

const listJobs = async (base) => {
  const r = await fetch(`${base}/_dsh/dsh-adapter/jobs`, { headers: { 'x-dsh-adapter-token': HUB_TOKEN } });
  return (await r.json()).jobs ?? [];
};

const spec = (over = {}) => ({
  task: 'preset compat fixture',
  tier: 'flash',
  effort: 'max',
  cwd: '/tmp',
  source: 'codex',
  timeout_seconds: 20,
  ...over,
});

const notify = (over = {}) => ({ dispatch_id: 'p-notify-1', receiver_id: RECV, ...over });

const receiptsFor = (queue, { dispatchId, jobId }) => queue.listRecords()
  .filter((r) => r.dispatchId === dispatchId || (jobId !== undefined && r.jobId === jobId));

// ===========================================================================
// NOTIFY: both failure shapes must settle the bound task with ONE receipt
// ===========================================================================

for (const mode of ['sync-throw', 'async-throw']) {
  test(`notify + ${mode}: 200 with the failed task, same id queryable, exactly one receipt`, async () => {
    await withHub(async ({ base, queue }) => {
      const res = await post(base, spec({ codex_thread_id: CHAT, notify: notify() }));
      const body = await res.json();
      assert.equal(res.status, 200, `expected 200, got ${res.status}: ${JSON.stringify(body).slice(0, 200)}`);
      assert.ok(body.job?.id, 'the failed task must be returned with its id');
      assert.equal(body.job.status, 'failed', 'the task must be settled failed');
      assert.match(String(body.job.error ?? ''), /preset/i, 'the real error must be recorded');

      const again = await getJob(base, body.job.id);
      assert.equal(again.status, 200, 'the SAME id must be queryable');
      assert.equal(again.body.job.id, body.job.id);
      assert.equal(again.body.job.status, 'failed');
      assert.ok(again.body.job.endedAt, 'an end time must be recorded');

      const records = receiptsFor(queue, { dispatchId: 'p-notify-1', jobId: body.job.id });
      assert.equal(records.length, 1, 'exactly one receipt');
      assert.equal(records[0].codexThreadId, CHAT, 'carrying the original chat id');
      assert.equal(String(records[0].jobId).startsWith('dispatch-'), false, 'no synthetic dispatch-* record');
      assert.equal(queue.readRoute('p-notify-1').settled, true);
    }, { presetMode: mode });
  });
}

// ===========================================================================
// QUIET: the historical 400 contract is restored
// ===========================================================================

for (const mode of ['sync-throw', 'async-throw']) {
  test(`quiet + ${mode}: HTTP 400 with the original error, no task, no receipt`, async () => {
    await withHub(async ({ base, queue }) => {
      const before = queue.listRecords().length;
      const res = await post(base, spec({ codex_thread_id: CHAT }));
      assert.equal(res.status, 400, `a quiet preset failure must stay a 400 (got ${res.status})`);
      const body = await res.json();
      assert.match(String(body.error ?? ''), /preset/i, 'the ORIGINAL error text must be preserved');
      assert.equal((await listJobs(base)).length, 0, 'no task may be left behind');
      assert.equal(queue.listRecords().length, before, 'no receipt may be produced');
    }, { presetMode: mode });
  });
}

test('quiet success still works and creates no notify record', async () => {
  await withHub(async ({ base, queue }) => {
    const before = queue.listRecords().length;
    const res = await post(base, spec({ codex_thread_id: CHAT }));
    assert.equal(res.status, 200);
    assert.equal(queue.listRecords().length, before);
  }, { presetMode: 'ok' });
});

test('an invalid notify target is still 400 with no side effects', async () => {
  await withHub(async ({ base, queue }) => {
    const before = queue.listRecords().length;
    const res = await post(base, spec({ notify: notify({ dispatch_id: 'p-bad' }) }));
    assert.equal(res.status, 400);
    assert.equal(queue.readRoute('p-bad'), undefined);
    assert.equal(queue.listRecords().length, before);
  }, { presetMode: 'ok' });
});

test('a duplicate dispatch id is still 409', async () => {
  await withHub(async ({ base, queue }) => {
    const first = await post(base, spec({ codex_thread_id: CHAT, notify: notify({ dispatch_id: 'p-dup' }) }));
    assert.equal(first.status, 200);
    const dup = await post(base, spec({ codex_thread_id: CHAT, notify: notify({ dispatch_id: 'p-dup' }) }));
    assert.equal(dup.status, 409);
    void queue;
  }, { presetMode: 'ok' });
});

test('native notification route authenticates and acknowledges a terminal job once', async () => {
  await withHub(async ({base, routes, hubMod}) => {
    assert.equal(routes.find(r => r.path.endsWith('/notify')).auth, hubMod.routeAuth);
    const endpoint = base + '/_dsh/dsh-adapter/';
    const headers = { 'content-type': 'application/json', 'x-dsh-adapter-token': HUB_TOKEN };
    const ping = await (await fetch(endpoint + 'ping', { headers })).json();
    assert.equal(ping.notify_queue, true);
    const invoke = (path, body, token = '') => fetch(endpoint + 'notify/' + path, {
      method: 'POST', headers: { ...headers, 'x-dsh-notify-token': token }, body: JSON.stringify(body),
    });
    const { token } = await (await invoke('receivers', {id: RECV})).json();
    const { job } = await (await post(base, spec({notify: notify({codex_thread_id: CHAT})}))).json();
    const req = {receiver_id: RECV, owner: 'fixture', job_id: job.id};
    assert.equal((await invoke('claim', req)).status, 403);
    const claim = await (await invoke('claim', req, token)).json();
    assert.equal(claim.notifications[0].record.jobId, job.id);
    const renewal = await (await invoke('renew', {...req, job_ids:[job.id]}, token)).json();
    assert.deepEqual(renewal.renewed, [job.id]);
    const marker = await (await invoke('unverified', req, token)).json();
    assert.equal(marker.ok, true);
    assert.equal(marker.record.lease.owner, req.owner);
    assert.ok(Number.isFinite(marker.server_now_ms));
    const ack = await invoke('ack', {...req, receipt: {marker_found:true}}, token);
    assert.equal(ack.status, 200);
    assert.deepEqual((await (await invoke('claim', req, token)).json()).notifications, []);
  }, {presetMode:'async-throw'});
});
