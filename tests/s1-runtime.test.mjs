import '../test-isolation-preload.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkerRegistry } from '../src/hub/index.mjs';
import { readRecord, listRecords } from '../src/notify/queue.mjs';

const chat = '11111111-1111-4111-8111-111111111111';
const spec = { task: 'test', cwd: process.cwd(), provider: 'fake', model: 'fake' };
const target = id => ({ dispatch_id: id, receiver_id: 's1-test', codex_thread_id: chat });

for (const outcome of ['done', 'cancelled', 'timeout', 'preset']) {
  test('native registry publishes exactly one receipt on ' + outcome, async t => {
    const gate = Promise.withResolvers();
    const registry = new WorkerRegistry({
      get(name) {
        if (name === 'agentPresets' && outcome === 'preset') throw new Error('preset unavailable');
      },
      agents: { async create({ sessionId }) {
        return {
          agent: { session: { id: sessionId }, whenIdle: () => gate.promise,
            followup() { registry.sessionJobs.get(sessionId).stopReason = 'completed'; } },
          async dispose() { gate.resolve(); },
        };
      } },
      sessions: { async flush() {} },
    });
    t.after(async () => { gate.resolve(); await registry.dispose(); });
    const notify = target('d-' + outcome);
    const job = await registry.spawn({ ...spec, notify });
    if (outcome === 'cancelled') await registry.cancel(job.id);
    if (outcome === 'timeout') {
      job.deadlineAt = new Date(Date.now() - 10000).toISOString();
      job.startedAt = new Date(Date.now() - 3600000).toISOString();
      registry.sweepStalled();
    }
    gate.resolve();
    await job.promise;
    registry.publish();
    const record = readRecord(job.id);
    assert.equal(job.status, ['preset', 'timeout'].includes(outcome) ? 'failed' : outcome);
    assert.equal(record.status, job.status);
    assert.equal(record.codexThreadId, chat);
    assert.equal(record.dispatchId, notify.dispatch_id);
    assert.equal(listRecords().filter(r => r.jobId === job.id).length, 1);
    await assert.rejects(registry.spawn({ ...spec, notify }), { status: 409 });
    await assert.rejects(registry.spawn({ ...spec, notify: target('bad'), idempotency_key: 'x' }), /idempotency/);
    await assert.rejects(registry.spawn({ ...spec, notify: { ...notify, codex_thread_id: 'bad' } }), /UUID/);
    assert.equal(registry.jobs.size, 1);
  });
}
