// Receiver loop: claim one record, hand it to the delivery state machine, stop
// cleanly. Nothing here decides WHERE a message goes — that is the gate's job —
// and nothing here retries an unresolved attempt.
//
// The loop is deliberately single-flight: one record at a time, one owner token
// per claim. Concurrency is not a feature here; two attempts working the same
// chat is exactly the bug the journal and the lease exist to prevent.

import { randomUUID } from 'node:crypto';
import { ATTEMPT, deliverOnce } from './deliver.mjs';

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * @param {object} options
 * @param {object} options.config        validated receiver configuration
 * @param {object} options.hub           hub client
 * @param {Function} options.runQueue    CLI port
 * @param {Function} options.verifyHostname
 * @param {(line: string) => void} [options.log]
 * @param {AbortSignal} [options.signal]
 * @param {number} [options.maxAttempts] stop after N claims (tests / one-shot)
 * @param {Function} [options.wait]
 * @param {(result: object) => void} [options.onResult]
 */
export async function runLoop({
  config, hub, runQueue, verifyHostname, log = () => {}, signal, maxAttempts = Infinity, wait = sleep, onResult,
}) {
  let handled = 0;
  let stopping = signal?.aborted ?? false;
  const stop = () => { stopping = true; };
  signal?.addEventListener?.('abort', stop, { once: true });
  log(`queue receiver ${config.receiverId} starting (whitelist: ${config.whitelist.join(', ')})`);

  while (!stopping && handled < maxAttempts) {
    const owner = `attempt-${randomUUID()}`;
    let claim;
    try {
      claim = await hub.claim({ owner, limit: 1, leaseSeconds: config.leaseSeconds });
    } catch (err) {
      // An unreachable hub is normal (DSH not running). Back off and keep the
      // records queued there: nothing is lost by waiting.
      log(`claim failed: ${err?.message ?? err}`);
      await wait(config.pollMs);
      continue;
    }
    const items = Array.isArray(claim?.notifications) ? claim.notifications : [];
    if (items.length === 0) {
      await wait(config.pollMs);
      continue;
    }
    handled += 1;
    let result;
    try {
      result = await deliverOnce({
        claimed: items[0],
        signal,
        owner,
        config,
        hub,
        runQueue,
        verifyHostname,
        wait,
        log,
      });
    } catch (err) {
      // A thrown deliverOnce means a genuinely unexpected failure. The journal
      // (if created) keeps the doubt; the record stays pending by lease expiry.
      result = { outcome: ATTEMPT.PENDING_VERIFICATION, detail: `unexpected error: ${err?.message ?? err}` };
    }
    log(`${items[0]?.record?.jobId ?? '(no job)'} → ${result.outcome}${result.detail ? `: ${result.detail}` : ''}`);
    onResult?.({ owner, claimed: items[0], result });
    if (!stopping) await wait(config.pollMs);
  }

  log('queue receiver stopped');
  return { handled };
}
