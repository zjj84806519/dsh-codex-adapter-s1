// Reused verbatim from the accepted S1 receiver baseline.
const LEASE_SECONDS = 180;
export function verifyMarkerWrite(reply, { jobId, receiverId, owner }) {
  // The ENVELOPE must prove a successful write before the record is even
  // examined. Previously a body with no `ok` at all, or `ok: "false"` (a string),
  // was accepted, so an error-shaped reply still authorised a turn.
  if (reply === null || typeof reply !== 'object' || Array.isArray(reply)) {
    return 'the hub did not return a JSON object';
  }
  if (reply.ok !== true) {
    // Strict identity: only the boolean true proves success. `"true"`, `1` and a
    // missing field are all refusals.
    return `the hub response did not report ok:true (got ${JSON.stringify(reply.ok)})`;
  }
  const record = reply.record;
  if (record === undefined || record === null || typeof record !== 'object' || Array.isArray(record)) {
    return 'the response carried no record';
  }
  // A write that has already settled is not a pending marker: this attempt must
  // not start a turn against a record somebody else finished.
  if (record.state !== 'pending') {
    return `the record is ${String(record.state ?? '(no state)')}, not pending`;
  }
  if (record.jobId !== jobId) return `the response was for job ${String(record.jobId)}`;
  if (record.receiverId !== receiverId) return `the response was for receiver ${String(record.receiverId)}`;
  const marked = record.submittedUnverified;
  if (marked === undefined || marked === null) return 'the record does not carry the pending-submit marker';
  const markedOwner = typeof marked === 'object' ? marked.owner : undefined;
  if (markedOwner !== owner) return 'the marker was written by a different delivery attempt';
  // The lease that comes back with the record must still be OURS. If another
  // attempt holds it, this one has been superseded and must not submit — even
  // though the marker names us (both facts have to agree).
  const leaseOwner = record.lease?.owner;
  if (leaseOwner !== owner) {
    return `the record is leased to ${String(leaseOwner ?? '(nobody)')}, not to this attempt`;
  }
  return undefined;
}

/**
 * Turn the hub's lease answer into a CONSERVATIVE local deadline.
 *
 * Why this exists: the hub reports `lease.until` on ITS clock and `server_now_ms`
 * on the same clock. The receiver must not compare those with its own
 * `Date.now()` — a Windows desktop and S1 routinely disagree by seconds, and a
 * skewed local clock would either block healthy deliveries or allow a turn on an
 * expired lease.
 *
 * Instead:
 *   remaining = (leaseUntil - serverNow) - rtt
 * where `rtt` is measured with the LOCAL MONOTONIC clock (immune to wall-clock
 * jumps), and the result is converted into a monotonic local deadline. Every
 * later check is `monotonicNow() < deadlineMono`.
 *
 * Returns {ok:true, remainingMs, deadlineMono} or {ok:false, reason}.
 *
 * @param {{leaseUntilMs:number, serverNowMs:number, rttMs:number, monotonicNow:number}} a
 */
export function leaseDeadlineFrom({
  leaseUntilMs, serverNowMs, rttMs, monotonicNow,
  // The window this attempt asked the hub for. The hub must not report more
  // lease remaining than that; doing so means the reply is not about our claim.
  leaseWindowMs = LEASE_SECONDS * 1000,
}) {
  // Every input is validated as a number BEFORE any arithmetic. `undefined`,
  // `null`, `''`, booleans and numeric strings are all rejected: a value that
  // had to be coerced is not evidence of anything.
  for (const [name, value] of [['leaseUntilMs', leaseUntilMs], ['serverNowMs', serverNowMs]]) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return { ok: false, reason: `${name} was not a finite number` };
    }
  }
  if (!Number.isSafeInteger(serverNowMs)) {
    return { ok: false, reason: 'serverNowMs was not a safe integer' };
  }
  // The hub stamps `server_now_ms` with Date.now(), so it must be a valid Date.
  if (serverNowMs <= 0 || !Number.isFinite(new Date(serverNowMs).getTime())) {
    return { ok: false, reason: 'serverNowMs was outside the valid Date range' };
  }
  // A negative or non-finite round trip is an impossible clock reading, not
  // "zero elapsed". Clamping it would hide a broken monotonic source.
  if (typeof rttMs !== 'number' || !Number.isFinite(rttMs) || rttMs < 0) {
    return { ok: false, reason: 'the round-trip measurement was negative or not a finite number' };
  }
  if (typeof monotonicNow !== 'number' || !Number.isFinite(monotonicNow)) {
    return { ok: false, reason: 'no monotonic clock' };
  }
  const untilIsValid = Number.isFinite(leaseUntilMs) && Number.isFinite(new Date(leaseUntilMs).getTime());
  if (!untilIsValid) return { ok: false, reason: 'lease.until was not a valid timestamp' };
  // Remaining lease AT THE HUB'S SAMPLE must be positive and no longer than the
  // window we requested. Both bounds are checked before the round trip is
  // subtracted, so an implausible reply is rejected on its own terms.
  const remainingAtSample = leaseUntilMs - serverNowMs;
  if (remainingAtSample <= 0) {
    return { ok: false, reason: 'the lease had already expired when the hub sampled its clock' };
  }
  if (remainingAtSample > leaseWindowMs) {
    return {
      ok: false,
      reason: `the hub reported ${remainingAtSample} ms of lease, more than the ${leaseWindowMs} ms requested`,
    };
  }
  // The whole round trip is subtracted, not half: the request may have spent
  // all of it before the hub sampled its clock, and guessing optimistically
  // here is what lets a turn start on an expiring lease.
  const remainingMs = remainingAtSample - rttMs;
  if (remainingMs <= 0) {
    return { ok: false, reason: `the lease had ${Math.round(remainingMs)} ms left after the round trip` };
  }
  return { ok: true, remainingMs, deadlineMono: monotonicNow + remainingMs };
}

/**
 * Whether `value` is EXACTLY what `Date#toISOString()` produces.
 *
 * The hub always stamps `lease.until` that way, so a value that does not
 * round-trip character-for-character is either not from this hub or has been
 * mangled in transit. Accepting a looser date would let an offset form or a
 * date-only string pass as if it were a UTC instant.
 */
export function isCanonicalIsoUtc(value) {
  if (typeof value !== 'string') return false;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return false;
  return new Date(ms).toISOString() === value;
}
