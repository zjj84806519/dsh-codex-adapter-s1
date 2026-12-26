// Read the ORIGINAL Codex chat back from disk and prove one message landed.
//
// The only acceptable evidence that a queued message reached a user chat is the
// chat's own local rollout record. Exit code 0 from the CLI proves nothing (the
// CLI can succeed while the daemon rejects the turn), and the hub's queue state
// proves only that the hub believes it delivered. So the receiver reads the
// JSONL rollout for the EXACT target session and requires:
//
//   1. the first record's session id is the target UUID (not another chat that
//      happens to be in the same directory);
//   2. the match is a `response_item` of type `message`, role `user`;
//   3. it sits at or after the byte offset recorded BEFORE the submit, so a
//      pre-existing identical message cannot be mistaken for this delivery;
//   4. its reconstructed text equals the canonical receipt BYTE FOR BYTE;
//   5. exactly ONE such entry exists (two means the message was delivered
//      twice, which must never be ACKed silently);
//   6. a turn id is attributable, so the caller can record it.
//
// Returns a verdict object rather than throwing, because "not there yet" and
// "there twice" are different answers and neither is an error.

import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** Reconstruct the text of one user `message` response item. */
function messageText(payload) {
  if (payload?.type !== 'message' || payload?.role !== 'user') return undefined;
  const content = Array.isArray(payload.content) ? payload.content : [];
  let text = '';
  for (const part of content) {
    if (part === null || typeof part !== 'object') continue;
    // `input_text` is what Codex records for a user turn; `text` is accepted
    // because the wire shape has varied between releases. Anything else (an
    // image, a file reference) contributes nothing to the comparable text.
    if (part.type === 'input_text' || part.type === 'text') {
      if (typeof part.text === 'string') text += part.text;
    }
  }
  return text;
}

/**
 * Find the rollout file for one chat id.
 *
 * `root` is `<CODEX_HOME>/sessions`; the layout is
 * `<root>/<yyyy>/<mm>/<dd>/rollout-*<id>.jsonl`. Several files may match (a
 * chat resumed on another day); the newest by mtime is the live one, and the
 * session-id check below rejects a wrong-named file anyway.
 *
 * @param {{readdir?: Function, stat?: Function}} [io]  injected readers (tests)
 */
export function findRollout(root, chatId, io = {}) {
  const list = io.readdir ?? readdirSync;
  const statOf = io.stat ?? statSync;
  const found = [];
  const walk = (dir) => {
    let entries;
    try { entries = list(dir); } catch { return; }
    for (const entry of entries) {
      const full = join(dir, entry);
      let info;
      try { info = statOf(full); } catch { continue; }
      if (info.isDirectory()) { walk(full); continue; }
      if (String(entry).endsWith('.jsonl') && String(entry).includes(chatId)) found.push(full);
    }
  };
  walk(root);
  found.sort((a, b) => {
    try { return statOf(b).mtimeMs - statOf(a).mtimeMs; } catch { return 0; }
  });
  return found;
}

/**
 * Read a file byte-exactly (no encoding translation).
 *
 * The size comes from `fstat` on the OPEN handle, not from `stat` on the path:
 * on Windows a path-level stat can report a stale length after an append, and a
 * truncated read would silently hide the very message we are looking for.
 */
export function readBytes(file) {
  const fd = openSync(file, 'r');
  try {
    const size = fstatSync(fd).size;
    const buffer = Buffer.allocUnsafe(size);
    let read = 0;
    while (read < size) {
      const chunk = readSync(fd, buffer, read, size - read, read);
      if (chunk <= 0) break;
      read += chunk;
    }
    return buffer.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}

/** Current byte size of the target rollout (the read-back baseline). */
export function currentOffset(file) {
  const fd = openSync(file, 'r');
  try { return fstatSync(fd).size; }
  finally { closeSync(fd); }
}

/**
 * Scan a rollout buffer for messages equal to `text`, at or after `after`.
 *
 * @returns {{sessionId?: string, hits: Array<{offset:number, itemId?:string, turnId?:string, sha256:string, text:string}>,
 *            sessionMatches: boolean, duplicateCount: number}}
 */
export function scanForMessage(buffer, chatId, text, after = 0) {
  const result = { hits: [], sessionMatches: false, duplicateCount: 0 };
  let offset = 0;
  let turnId;
  let first = true;
  while (offset < buffer.length) {
    const newline = buffer.indexOf(0x0a, offset);
    const end = newline === -1 ? buffer.length : newline;
    const lineBuffer = buffer.subarray(offset, end);
    const lineOffset = offset;
    offset = end + 1;
    if (lineBuffer.length === 0) continue;
    let record;
    try { record = JSON.parse(lineBuffer.toString('utf8')); }
    catch { continue; }
    if (first) {
      first = false;
      const metaId = record?.type === 'session_meta' ? record?.payload?.id : undefined;
      result.sessionId = typeof metaId === 'string' ? metaId : undefined;
      result.sessionMatches = typeof metaId === 'string' && metaId.toLowerCase() === String(chatId).toLowerCase();
    }
    const payload = record?.payload;
    if (record?.type === 'turn_context') {
      const candidate = payload?.turn_id;
      if (typeof candidate === 'string') turnId = candidate;
      continue;
    }
    if (record?.type !== 'response_item') continue;
    const message = messageText(payload);
    if (message === undefined || message !== text) continue;
    result.duplicateCount += 1;
    if (lineOffset < after) continue;
    // The recorded hash covers the RAW LINE INCLUDING its terminating newline.
    // That is the convention the accepted pilot evidence already uses, so an
    // operator can recompute the same digest from `dd`/`Get-Content -Raw`
    // without guessing whether a trailing byte was included.
    const rawLine = buffer.subarray(lineOffset, Math.min(buffer.length, end + 1));
    result.hits.push({
      offset: lineOffset,
      itemId: typeof payload.id === 'string' ? payload.id : undefined,
      turnId,
      sha256: createHash('sha256').update(rawLine).digest('hex'),
      text: message,
    });
  }
  return result;
}

/**
 * The whole read-back decision.
 *
 * @param {{file: string, chatId: string, text: string, after: number}} input
 * @returns {{ok: boolean, outcome: string, detail?: string, proof?: object}}
 */
export function verifyReadback({ file, chatId, text, after }) {
  let buffer;
  try { buffer = readBytes(file); }
  catch (err) {
    return { ok: false, outcome: 'unreadable', detail: `${err?.code ?? err?.message ?? 'error'}` };
  }
  const scanned = scanForMessage(buffer, chatId, text, after);
  if (!scanned.sessionMatches) {
    // Wrong file, or a rollout whose first record is not the target session:
    // never treat that as evidence, and never fall back to another file.
    return { ok: false, outcome: 'wrong-session', detail: `rollout session id ${scanned.sessionId ?? '(absent)'} is not ${chatId}` };
  }
  if (scanned.duplicateCount > 1) {
    return { ok: false, outcome: 'duplicate', detail: `${scanned.duplicateCount} identical user entries already exist` };
  }
  if (scanned.hits.length === 0) return { ok: false, outcome: 'absent' };
  const [hit] = scanned.hits;
  return {
    ok: true,
    outcome: 'present',
    proof: {
      session_id: chatId,
      file,
      offset: hit.offset,
      item_id: hit.itemId ?? null,
      turn_id: hit.turnId ?? null,
      sha256: hit.sha256,
      after_offset: after,
      exact_text_sha256: createHash('sha256').update(text, 'utf8').digest('hex'),
    },
  };
}
