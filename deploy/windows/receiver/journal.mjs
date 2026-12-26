// Attempt journal: the "did I already write?" record that must survive a crash.
//
// The sealed rule for this queue is: BEFORE any user message is queued, a
// journal entry for that attempt exists on disk, and it is created with an
// exclusive create (`wx`) so a second attempt cannot overwrite the first one's
// doubt. The phases are:
//
//   attempting  -> written before the CLI call; no user text is known to exist
//   accepted    -> the CLI reported success; the text MAY be in the chat
//   confirmed   -> the exact text was read back from the chat and the hub ACKed
//   unknown     -> the CLI outcome could not be determined (crash/timeout)
//
// Anything in `attempting`/`accepted`/`unknown` is UNRESOLVED. An unresolved
// entry is NEVER retried automatically: the next process must resolve it by
// reading the chat (or the hub record) and may only complete the ACK. Re-sending
// on an unresolved entry is the exact bug this file exists to prevent.
//
// Files are written atomically (temp + rename) after creation, and one entry is
// one attempt: the filename is derived from the dispatch id, which is unique per
// dispatch, so two dispatches can never share an entry.

import { createHash, randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from 'node:fs';
import { join } from 'node:path';

export const PHASES = Object.freeze({
  ATTEMPTING: 'attempting',
  ACCEPTED: 'accepted',
  CONFIRMED: 'confirmed',
  UNKNOWN: 'unknown',
  // Provably nothing was written: the run refused BEFORE the CLI was invoked
  // (no lease, no unverified marker, a rejected template). Unlike `unknown`,
  // this state is RESOLVED and the record may be retried by a later attempt.
  NOT_SUBMITTED: 'not_submitted',
});

const UNSAFE = /[^A-Za-z0-9._:-]/g;

function entryName(dispatchId) {
  if (typeof dispatchId !== 'string' || dispatchId === '') throw new Error('a journal entry needs a dispatch id');
  return `${dispatchId.replace(UNSAFE, '_')}.attempt.json`;
}

/** Absolute path of one attempt entry. */
export function journalPath(dir, dispatchId) {
  return join(dir, entryName(dispatchId));
}

/**
 * Validate the shape of an entry read from disk.
 *
 * A corrupt entry must not be treated as absent: "unreadable" and "never
 * attempted" have opposite correct actions, so this returns a verdict instead
 * of throwing or returning undefined.
 *
 * @returns {{state: 'absent'|'valid'|'corrupt', entry?: object, detail?: string}}
 */
export function readJournal(dir, dispatchId) {
  let raw;
  try { raw = readFileSync(journalPath(dir, dispatchId), 'utf8'); }
  catch (err) {
    if (err?.code === 'ENOENT') return { state: 'absent' };
    return { state: 'corrupt', detail: `unreadable: ${err?.code ?? err?.message ?? 'error'}` };
  }
  let entry;
  try { entry = JSON.parse(raw); }
  catch { return { state: 'corrupt', detail: 'not valid JSON' }; }
  if (entry === null || typeof entry !== 'object') return { state: 'corrupt', detail: 'not an object' };
  if (typeof entry.dispatchId !== 'string' || entry.dispatchId !== dispatchId) {
    return { state: 'corrupt', detail: 'dispatch id does not match the file name' };
  }
  if (!Object.values(PHASES).includes(entry.phase)) return { state: 'corrupt', detail: 'unknown phase' };
  if (typeof entry.textHash !== 'string' || entry.textHash.length !== 64) {
    return { state: 'corrupt', detail: 'text hash is missing or malformed' };
  }
  if (entry.textHash !== sha256(entry.text ?? '')) return { state: 'corrupt', detail: 'text does not match its stored hash' };
  return { state: 'valid', entry };
}

/** Stable hash of the exact message text. */
export function sha256(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex');
}

/**
 * Create the entry for one attempt, exclusively.
 *
 * @returns {{created: true, entry: object} | {created: false, existing: object}}
 */
export function createJournal(dir, entry) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const record = {
    version: 1,
    createdAt: new Date().toISOString(),
    ...entry,
    phase: PHASES.ATTEMPTING,
    textHash: sha256(entry.text ?? ''),
    cliCalls: 0,
  };
  const file = journalPath(dir, record.dispatchId);
  let fd;
  try {
    fd = openSync(file, 'wx');
  } catch (err) {
    if (err?.code !== 'EEXIST') throw err;
    const existing = readJournal(dir, record.dispatchId);
    return { created: false, existing: existing.entry ?? null };
  }
  try {
    const body = Buffer.from(`${JSON.stringify(record, null, 2)}\n`, 'utf8');
    writeSync(fd, body);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return { created: true, entry: record };
}

/**
 * Atomically replace one attempt entry (temp + rename + fsync).
 *
 * Only ever called with the SAME dispatchId as the existing entry, so the
 * exclusive-create invariant (one attempt per dispatch) is preserved.
 */
export function updateJournal(dir, dispatchId, patch) {
  const current = readJournal(dir, dispatchId);
  if (current.state !== 'valid') throw new Error(`cannot update a ${current.state} journal entry`);
  const next = { ...current.entry, ...patch, updatedAt: new Date().toISOString() };
  next.textHash = sha256(next.text ?? '');
  const file = journalPath(dir, dispatchId);
  const temp = `${file}.tmp-${randomBytes(6).toString('hex')}`;
  const fd = openSync(temp, 'wx');
  try {
    writeSync(fd, Buffer.from(`${JSON.stringify(next, null, 2)}\n`, 'utf8'));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, file);
  return next;
}

/** True when an entry still leaves the outcome in doubt. */
export function isUnresolved(entry) {
  return entry?.phase === PHASES.ATTEMPTING
    || entry?.phase === PHASES.ACCEPTED
    || entry?.phase === PHASES.UNKNOWN;
}
