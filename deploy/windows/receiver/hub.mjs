// Hub client for the queue candidate, on the EXISTING adapter contract.
//
// Deliberately a re-implementation of the four calls this candidate uses, not a
// new protocol: claim / renew / unverified / ack are the ones the shipped
// adapter and hub already speak, so a production receiver keeps working
// unchanged. Two additions matter here:
//
//   1. The base URL is resolved from the local config ON EVERY CALL
//      (`readHubUrl`), because the desktop Hub picks a fresh port on every
//      launch. A cached base is a bug that only shows up after a restart.
//   2. Every call is bounded by a timeout, and every non-2xx answer is turned
//      into an Error carrying `.status` and `.code`, so a 409 (lease lost) is
//      never confused with an unreachable hub.
//
// The receiver token is read from the protected binding file, never from an
// argument or the environment.

import { readFileSync } from 'node:fs';

/** Loopback-only hub URL validation, shared with the receiver entry point. */
export function validateHubUrl(value) {
  const match = typeof value === 'string'
    ? /^(http:\/\/(?:127\.0\.0\.1|\[::1\]):)([0-9]{1,5})\/?$/.exec(value)
    : null;
  if (!match || match[0] !== value) {
    throw new Error('desktop hub_url must be an HTTP loopback address with an explicit port');
  }
  const port = Number(match[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('desktop hub_url has an invalid port');
  return `${match[1]}${port}`;
}

/** Read the CURRENT hub url from the desktop config (per call, never cached). */
export function readHubUrl(configFile) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(configFile, 'utf8'));
  } catch {
    throw new Error('desktop DSH configuration is unavailable');
  }
  return validateHubUrl(parsed?.hub_url);
}

/**
 * @param {object} options
 * @param {() => string} options.hubUrl        resolved per call
 * @param {string} options.hubToken
 * @param {string} options.receiverId
 * @param {string} options.receiverToken
 * @param {Function} [options.fetchImpl]
 * @param {number} [options.timeoutMs]
 */
export function createHubClient({
  hubUrl, hubToken, receiverId, receiverToken, fetchImpl = fetch, timeoutMs = 30_000,
}) {
  if (typeof hubUrl !== 'function') throw new Error('hubUrl must be a resolver, so a new port is picked up');
  if (typeof receiverId !== 'string' || receiverId === '') throw new Error('receiverId is required');
  if (typeof receiverToken !== 'string' || receiverToken === '') throw new Error('receiverToken is required');

  const call = async (path, body) => {
    const base = hubUrl();
    const res = await fetchImpl(`${base}/_dsh/dsh-adapter/notify${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(hubToken ? { 'x-dsh-adapter-token': hubToken } : {}),
        'x-dsh-notify-token': receiverToken,
      },
      body: JSON.stringify({ receiver_id: receiverId, ...body }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let parsed;
    try { parsed = text === '' ? {} : JSON.parse(text); }
    catch { throw new Error(`hub notify ${path} → ${res.status}: ${text.slice(0, 200)}`); }
    if (!res.ok || parsed.ok === false) {
      const error = new Error(parsed.error ?? `hub notify ${path} failed (${res.status})`);
      error.status = res.status;
      error.code = parsed.code;
      throw error;
    }
    return parsed;
  };

  return {
    get: async (path) => {
      const base = hubUrl();
      const res = await fetchImpl(`${base}/_dsh/dsh-adapter/notify${path}`, {
        method: 'GET',
        headers: {
          ...(hubToken ? { 'x-dsh-adapter-token': hubToken } : {}),
          'x-dsh-notify-token': receiverToken,
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      const parsed = text === '' ? {} : JSON.parse(text);
      if (!res.ok || parsed.ok === false) {
        const error = new Error(parsed.error ?? `hub notify ${path} failed (${res.status})`);
        error.status = res.status;
        throw error;
      }
      return parsed;
    },
    claim: ({ owner, limit = 1, leaseSeconds }) => call('/claim', { owner, limit, ...(leaseSeconds ? { lease_seconds: leaseSeconds } : {}) }),
    renew: ({ owner, jobIds, leaseSeconds }) => call('/renew', { owner, job_ids: jobIds, ...(leaseSeconds ? { lease_seconds: leaseSeconds } : {}) }),
    unverified: ({ owner, jobId, detail }) => call('/unverified', { owner, job_id: jobId, detail }),
    ack: ({ owner, jobId, receipt }) => call('/ack', { owner, job_id: jobId, receipt }),
    fail: ({ owner, jobId, error, retryAfterSeconds }) => call('/fail', {
      owner, job_id: jobId, error,
      ...(retryAfterSeconds === undefined ? {} : { retry_after_seconds: retryAfterSeconds }),
    }),
    record: async (jobId) => (await (async () => {
      const base = hubUrl();
      const res = await fetchImpl(`${base}/_dsh/dsh-adapter/notify/records/${encodeURIComponent(jobId)}`, {
        headers: { ...(hubToken ? { 'x-dsh-adapter-token': hubToken } : {}) },
        signal: AbortSignal.timeout(timeoutMs),
      });
      const parsed = await res.json();
      if (!res.ok || parsed.ok === false) {
        const error = new Error(parsed.error ?? `hub record failed (${res.status})`);
        error.status = res.status;
        throw error;
      }
      return parsed.record;
    })()),
  };
}
