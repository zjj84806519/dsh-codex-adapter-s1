// One delivery attempt, from claim to ACK. The state machine lives here.
//
// THE ORDER IS THE CONTRACT. Every step is deliberately placed so that a crash
// at that instant leaves the system in the safe state:
//
//   1. claim with a fresh owner token                     (lease fence)
//   2. re-read the hub record and confirm receiver + chat  (never trust claim)
//   3. resolve the existing attempt journal:
//        - CONFIRMED            -> complete the ACK only, never queue again
//        - unresolved/absent    -> continue below
//   4. short preflight: the journal must be writable     (do not half-start)
//   5. create the attempt journal with an EXCLUSIVE create (one attempt forever)
//   6. record the read-back baseline offset               (before the submit)
//   7. mark the hub record unverified                     (durable doubt)
//   8. submit the EXACT template text through the CLI
//   9. read the ORIGINAL chat back and match the text byte for byte
//  10. only then ACK, and only while the lease is still held
//
// Step 7 before step 8 is what makes step 9 mandatory: after a crash between
// them, the hub knows a submit may be in flight and the receiver must verify
// instead of resend.
//
// `runQueue` (below) is the ONLY port in this file that performs an
// irreversible write, and it is invoked from exactly one branch: the one that
// has already proven there is no earlier outcome to honour.

import { verifyMarkerWrite, leaseDeadlineFrom, isCanonicalIsoUtc } from './lease-proof.mjs';
import { randomUUID } from 'node:crypto';
import { accessSync, constants, statSync } from 'node:fs';
import { join } from 'node:path';
import { PHASES, createJournal, isUnresolved, readJournal, updateJournal } from './journal.mjs';
import { renderReceipt, validateReceipt } from './contract.mjs';
import { currentOffset, findRollout, verifyReadback } from './readback.mjs';

/** Outcomes an attempt can report. */
export const ATTEMPT = Object.freeze({
  DELIVERED: 'delivered',
  ALREADY_DELIVERED: 'already-delivered',
  NOT_SUBMITTED: 'not-submitted',
  PENDING_VERIFICATION: 'pending-verification',
  LEASE_LOST: 'lease-lost',
  NO_TARGET: 'no-target',
  BUSY: 'busy',
});

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * Decide whether an existing attempt may be continued, and how.
 *
 * Pure, so the crash paths can be exhaustively tested without a hub.
 *
 * @param {{state: 'absent'|'valid'|'corrupt', entry?: object}} journal
 * @param {{hubState?: string}} hub  the hub's record state (delivered/pending)
 * @returns {{action: 'fresh'|'ack-only'|'verify'|'blocked', reason: string}}
 */
export function decide(journal, hub) {
  if (journal.state === 'corrupt') {
    // An unreadable entry is never "no attempt": we cannot know whether text is
    // already in the chat, so nothing is written and nothing is ACKed.
    return { action: 'blocked', reason: 'the attempt journal is unreadable' };
  }
  if (journal.state === 'absent') {
    return { action: 'fresh', reason: 'no attempt has been journalled for this dispatch' };
  }
  const entry = journal.entry;
  if (entry.phase === PHASES.CONFIRMED || hub.hubState === 'delivered') {
    // The hub is authoritative for delivery. If it says delivered, the only
    // remaining work is to make our own record agree (a lost ACK response).
    return { action: 'ack-only', reason: 'the receipt is already confirmed' };
  }
  if (entry.phase === PHASES.NOT_SUBMITTED) {
    return { action: 'verify', reason: 'a previous attempt provably wrote nothing; verify, then one write is allowed' };
  }
  if (isUnresolved(entry)) {
    return { action: 'verify', reason: `a previous attempt is unresolved (${entry.phase}) and must never be resent blindly` };
  }
  return { action: 'blocked', reason: `unexpected journal phase ${entry.phase}` };
}

/**
 * Resolve an unresolved attempt by READ-BACK ONLY.
 *
 * This never writes to the chat. Two answers are possible and both are final
 * for this call: the exact text is present (then ACK it), or it is absent (then
 * the record stays pending and in doubt).
 *
 * @returns {{resolved: true, proof: object} | {resolved: false, detail: string}}
 */
export function resolveByReadback({ rollout, chatId, text, after }) {
  if (typeof rollout !== 'string') return { resolved: false, detail: 'the target chat rollout was not found' };
  const verdict = verifyReadback({ file: rollout, chatId, text, after });
  if (verdict.ok) return { resolved: true, proof: verdict.proof };
  return { resolved: false, detail: `${verdict.outcome}${verdict.detail ? `: ${verdict.detail}` : ''}` };
}

/**
 * Run one claimed notification to a decision.
 *
 * All side effects go through the injected ports so the whole machine can be
 * exercised offline:
 *
 * @param {object} input
 * @param {object} input.claimed     claim payload: {record, text, unverified}
 * @param {string} input.owner
 * @param {object} input.config      receiver configuration (validated)
 * @param {object} input.hub         hub client
 * @param {(args: string[]) => Promise<{code:number, signal?:string, stdout?:string, stderr?:string}>} input.runQueue
 * @param {() => Promise<{ok:boolean, hostname?:string, detail?:string}>} input.verifyHostname
 * @param {(ms: number) => Promise<void>} [input.wait]
 * @param {(line: string) => void} [input.log]
 */
async function deliverCore({
  claimed, owner, config, hub, runQueue, verifyHostname, wait = sleep, log = () => {}, signal, monotonicNow = () => performance.now(),
}) {
  const record = claimed?.record ?? {};
  const jobId = record.jobId;
  if (typeof jobId !== 'string' || jobId === '') throw new Error('claim carries no job id');

  // (2) The claim response is a HINT. Re-read the record so a stale or hostile
  // claim cannot redirect a receipt to another receiver or another chat.
  const fresh = await hub.record(jobId);
  if (fresh?.receiverId !== config.receiverId) {
    return { outcome: ATTEMPT.NO_TARGET, detail: 'the hub record does not belong to this receiver' };
  }
  const chatId = fresh.codexThreadId;
  if (typeof chatId !== 'string' || !config.whitelist.includes(chatId.toLowerCase())) {
    // The destination is decided at dispatch time and re-checked here: the
    // receiver must never write into a chat outside the explicit whitelist,
    // even if a route file says so.
    return { outcome: ATTEMPT.NO_TARGET, detail: 'the record names no whitelisted target chat' };
  }
  if (fresh.state === 'delivered') {
    // Nothing to send. Make our journal agree so a later restart does not
    // reopen the question.
    const existing = readJournal(config.journalDir, fresh.dispatchId);
    if (existing.state === 'valid' && existing.entry.phase !== PHASES.CONFIRMED) {
      updateJournal(config.journalDir, fresh.dispatchId, { phase: PHASES.CONFIRMED, hubState: 'delivered' });
    }
    return { outcome: ATTEMPT.ALREADY_DELIVERED, detail: 'the hub already holds a delivered record' };
  }

  const dispatchId = fresh.dispatchId;
  if (typeof dispatchId !== 'string' || dispatchId === '') {
    return { outcome: ATTEMPT.NO_TARGET, detail: 'the hub record carries no dispatch id' };
  }

  // The status the CONTRACT allows; anything else is refused rather than
  // coerced into a template the user did not expect.
  const status = fresh.status === 'done'
    ? 'done'
    : fresh.status === 'cancelled'
      ? 'cancelled'
      : fresh.status === 'timeout' || /timed out|timeout/i.test(String(fresh.error ?? fresh.stopReason ?? ''))
        ? 'timeout'
        : fresh.status === 'failed' ? 'failed' : undefined;
  if (status === undefined) {
    return { outcome: ATTEMPT.NO_TARGET, detail: `hub status ${String(fresh.status)} is not one of done/cancelled/timeout/failed` };
  }

  // (2b) Independent verification of the ONLY extra field a successful receipt
  // may carry. A failure here does not block the receipt: the hostname is
  // simply omitted, because forwarding an unverified value would be worse than
  // omitting a helpful one.
  let hostname;
  if (status === 'done') {
    const verified = await verifyHostname();
    if (verified?.ok === true) hostname = verified.hostname;
    else log(`hostname omitted: ${verified?.detail ?? 'independent verification failed'}`);
  }

  const text = renderReceipt({ status, jobId, dispatchId, hostname });
  const invalid = validateReceipt({ status, jobId, dispatchId, hostname });
  if (invalid !== undefined) return { outcome: ATTEMPT.NOT_SUBMITTED, detail: invalid };

  const rollout = findRollout(join(config.codexHome, 'sessions'), chatId)[0];

  // (3) Honour an existing attempt before doing anything new.
  const existing = readJournal(config.journalDir, dispatchId);
  const decision = decide(existing, { hubState: fresh.state });
  if (decision.action === 'ack-only') {
    const read = resolveByReadback({rollout,chatId,text:existing.entry.text,after:Number(existing.entry.readbackOffsetBefore ?? 0)});
    if (!read.resolved) return {outcome:ATTEMPT.PENDING_VERIFICATION,detail:'confirmation must be re-read before ACK'};
    const ack = await ackUnderLease({ hub, owner, jobId, chatId, proof: read.proof });
    return ack.ok
      ? { outcome: ATTEMPT.ALREADY_DELIVERED, detail: 'ACK completed from the existing confirmation' }
      : { outcome: ATTEMPT.PENDING_VERIFICATION, detail: ack.detail };
  }
  if (decision.action === 'blocked') {
    return { outcome: ATTEMPT.PENDING_VERIFICATION, detail: decision.reason };
  }
  if (decision.action === 'verify') {
    const resolved = resolveByReadback({
      rollout,
      chatId,
      text: existing.entry.text,
      after: Number(existing.entry.readbackOffsetBefore ?? 0),
    });
    if (resolved.resolved) {
      updateJournal(config.journalDir, dispatchId, { phase: PHASES.CONFIRMED, proof: resolved.proof, hubState: 'delivered' });
      const ack = await ackUnderLease({ hub, owner, jobId, chatId, proof: resolved.proof });
      return ack.ok
        ? { outcome: ATTEMPT.DELIVERED, detail: 'resolved by read-back; no second write' }
        : { outcome: ATTEMPT.PENDING_VERIFICATION, detail: ack.detail };
    }
    // The text is provably absent. For a previous attempt that was NOT_SUBMITTED
    // (nothing was ever written) a single write is safe. For an unresolved
    // attempt the doubt stays: an in-flight submit may still land.
    if (existing.entry.phase !== PHASES.NOT_SUBMITTED) {
      return {
        outcome: ATTEMPT.PENDING_VERIFICATION,
        detail: `the previous attempt stays in doubt (${resolved.detail}); not resent`,
      };
    }
    log(`previous attempt provably wrote nothing (${resolved.detail}); allowing one write`);
  }

  // (4) Do not start an attempt we cannot journal: an unrecorded write is
  // exactly what makes a restart resubmit.
  try {
    accessSync(config.journalDir, constants.W_OK);
  } catch {
    return { outcome: ATTEMPT.NOT_SUBMITTED, detail: 'the attempt journal directory is not writable; nothing was sent' };
  }

  // (5) Journal this attempt. Normally that is an EXCLUSIVE create, so a racing
  // second attempt loses by construction. The ONE exception is a previous entry
  // that provably wrote nothing (`not_submitted`): it is rewritten as a new
  // attempt, which is safe precisely because nothing was ever sent for it.
  let before;
  const reusable = existing.state === 'valid' && existing.entry.phase === PHASES.NOT_SUBMITTED;
  if (reusable) {
    updateJournal(config.journalDir, dispatchId, {
      phase: PHASES.ATTEMPTING,
      owner,
      retriedFrom: PHASES.NOT_SUBMITTED,
      cliCalls: Number(existing.entry.cliCalls) || 0,
      readbackOffsetBefore: 0,
      rollout: null,
    });
  } else {
    const created = createJournal(config.journalDir, {
      dispatchId,
      jobId,
      receiverId: config.receiverId,
      chatId,
      status,
      text,
      owner,
    });
    if (!created.created) {
      return {
        outcome: ATTEMPT.PENDING_VERIFICATION,
        detail: 'another attempt owns this dispatch journal; not resent',
      };
    }
  }

  // (6) Baseline BEFORE the submit: only text appended after this offset counts.
  const beforeOffset = typeof rollout === 'string' && safeSize(rollout) > 0 ? currentOffset(rollout) : 0;
  updateJournal(config.journalDir, dispatchId, {
    readbackOffsetBefore: beforeOffset,
    rollout,
    baselineAt: new Date().toISOString(),
  });
  before = beforeOffset;

  // (7) Durable doubt at the hub, under the lease. If this cannot be recorded,
  // NOTHING is submitted — an unrecorded submit is the one state that must not
  // exist.
  let marker;
  const sentMono = monotonicNow();
  try {
    marker = await hub.unverified({ owner, jobId, detail: 'the queue candidate is about to submit one fixed receipt' });
  } catch (err) {
    updateJournal(config.journalDir, dispatchId, { phase: PHASES.NOT_SUBMITTED, detail: `unverified rejected: ${err?.message ?? err}` });
    return {
      outcome: err?.status === 409 ? ATTEMPT.LEASE_LOST : ATTEMPT.NOT_SUBMITTED,
      detail: `the pending-submit marker was not recorded: ${err?.message ?? err}`,
    };
  }
  const arrival = monotonicNow();
  const badMarker = verifyMarkerWrite(marker, {jobId, receiverId: config.receiverId, owner});
  const lease = !badMarker && isCanonicalIsoUtc(marker.record.lease?.until)
    ? leaseDeadlineFrom({leaseUntilMs: Date.parse(marker.record.lease.until), serverNowMs: marker.server_now_ms,
        rttMs: arrival - sentMono, monotonicNow: arrival, leaseWindowMs: (config.leaseSeconds ?? 180)*1000})
    : {ok:false, reason: badMarker ?? 'noncanonical lease.until'};
  if (!lease.ok || marker.record.codexThreadId !== chatId || signal?.aborted) {
    updateJournal(config.journalDir, dispatchId, {phase: PHASES.NOT_SUBMITTED, detail: lease.reason ?? 'target changed or stopped'});
    return {outcome: ATTEMPT.NOT_SUBMITTED, detail: lease.reason ?? 'target changed or stopped'};
  }

  // (8) The single irreversible write.
  let result;
  try {
    if (signal?.aborted || !(monotonicNow() < lease.deadlineMono)) return {outcome: ATTEMPT.LEASE_LOST, detail:'stopped or lease expired before queue'};
    result = await runQueue(['queue', '--thread', chatId, '--message', text]);
  } catch (err) {
    updateJournal(config.journalDir, dispatchId, { phase: PHASES.UNKNOWN, detail: `the CLI could not be run: ${err?.message ?? err}`, cliCalls: 1 });
    return { outcome: ATTEMPT.PENDING_VERIFICATION, detail: 'the CLI could not be run; the outcome is unknown' };
  }
  const accepted = result?.code === 0;
  updateJournal(config.journalDir, dispatchId, {
    phase: accepted ? PHASES.ACCEPTED : PHASES.UNKNOWN,
    cliCalls: 1,
    cli: { code: result?.code ?? null, signal: result?.signal ?? null },
    ...(accepted ? { acceptedAt: new Date().toISOString() } : { detail: 'the CLI did not report success' }),
  });

  // (9) Read the ORIGINAL chat back. Exit 0 is NOT evidence.
  const deadline = Date.now() + config.readbackTimeoutMs;
  for (;;) {
    if (signal?.aborted) return {outcome: ATTEMPT.PENDING_VERIFICATION, detail:'stopped or lease lost after submit; do not resend'};
    const verdict = verifyReadback({ file: rollout ?? '', chatId, text, after: before });
    if (verdict.ok) {
      updateJournal(config.journalDir, dispatchId, { phase: PHASES.CONFIRMED, proof: verdict.proof });
      // (10) ACK only now, and only with the lease still held.
      const ack = await ackUnderLease({ hub, owner, jobId, chatId, proof: verdict.proof });
      if (ack.ok) return { outcome: ATTEMPT.DELIVERED, detail: verdict.outcome, proof: verdict.proof };
      return { outcome: ATTEMPT.PENDING_VERIFICATION, detail: ack.detail, proof: verdict.proof };
    }
    if (verdict.outcome === 'duplicate' || verdict.outcome === 'wrong-session') {
      // Neither can be resolved by waiting.
      return { outcome: ATTEMPT.PENDING_VERIFICATION, detail: `read-back refused: ${verdict.outcome}` };
    }
    if (Date.now() >= deadline) {
      return { outcome: ATTEMPT.PENDING_VERIFICATION, detail: `read-back still ${verdict.outcome} at the deadline` };
    }
    await wait(config.readbackPollMs);
  }
}

/**
 * ACK with a fresh lease renewal immediately before it.
 *
 * The renewal both proves the lease is still ours and gives the ACK a fresh
 * window; a 409 here means the record moved on, and the ACK must not be sent
 * because another attempt is now responsible for it.
 */
async function ackUnderLease({ hub, owner, jobId, chatId, proof }) {
  try {
    const renewed = await hub.renew({ owner, jobIds: [jobId] });
    if (!Array.isArray(renewed?.renewed) || !renewed.renewed.includes(jobId)) {
      return { ok: false, detail: 'the lease was not renewed before the ACK' };
    }
  } catch (err) {
    return { ok: false, detail: `the lease could not be renewed before the ACK: ${err?.message ?? err}` };
  }
  try {
    const ack = await hub.ack({
      owner,
      jobId,
      receipt: {
        marker_found: true,
        thread_id: chatId,
        ...(proof?.item_id ? { item_id: proof.item_id } : {}),
        ...(proof?.turn_id ? { turn_id: proof.turn_id } : {}),
        ...(proof?.offset !== undefined ? { offset: proof.offset } : {}),
        ...(proof?.sha256 ? { line_sha256: proof.sha256 } : {}),
        via: 'windows queue candidate: exact local rollout read-back',
      },
    });
    return ack?.record?.state === 'delivered'
      ? { ok: true }
      : { ok: false, detail: 'the hub did not report the record as delivered' };
  } catch (err) {
    return { ok: false, detail: `the ACK failed: ${err?.message ?? err}` };
  }
}

function safeSize(file) {
  try { return statSync(file).size; } catch { return 0; }
}

/** Fresh owner token for one attempt (the lease fence). */
export function newOwner() {
  return `attempt-${randomUUID()}`;
}

// One serialized renewal channel, also used by the final ACK fence. A failed
// heartbeat closes submission; UNKNOWN/ACCEPTED journals are never retried.
export async function deliverOnce(input) {
  const ctl = new AbortController();
  const stop = () => ctl.abort();
  input.signal?.addEventListener('abort', stop, {once:true});
  if (input.signal?.aborted) stop();
  let flight;
  const renew = args => {
    if (!flight) flight = Promise.resolve().then(()=>input.hub.renew(args)).then(r=>{
      if (r?.ok !== true || !r.renewed?.includes(input.claimed.record.jobId) || r.lost?.includes(input.claimed.record.jobId)) ctl.abort();
      return r;
    }).catch(e=>{ctl.abort();throw e;}).finally(()=>{flight=undefined;});
    return flight;
  };
  const timer=setInterval(()=>{if(!ctl.signal.aborted) renew({owner:input.owner,jobIds:[input.claimed.record.jobId]}).catch(()=>{});}, input.config.renewEveryMs ?? 30000);
  try {return await deliverCore({...input, hub:{...input.hub,renew},signal:ctl.signal});}
  finally {clearInterval(timer);input.signal?.removeEventListener('abort',stop);if(flight)await flight.catch(()=>{});}
}
