// The delivery contract: ONE fixed message template, and the only things that
// may ever travel into a user's chat.
//
// A queue receipt must be boring and reviewable. It carries exactly three
// facts — terminal status, job id, dispatch id — plus, for a successful run
// only, a hostname that was verified independently of the worker. Worker自由
// text (its "result", its prose, anything the model produced) is NEVER
// forwarded: a receipt that quotes model output is an injection channel into a
// real chat, and the user cannot tell the quote from an instruction.
//
// The renderer is pure so both the sender (tests, journal) and any verifier can
// reproduce the exact bytes. `exactText` is what gets compared during read-back,
// so a drift here is a hard failure, not a formatting nit.

export const TEMPLATE_VERSION = 1;

/** Statuses a receipt may carry. Anything else is a contract violation. */
export const RECEIPT_STATUSES = Object.freeze(['done', 'cancelled', 'timeout', 'failed']);

const STATUS_LABEL = {
  done: 'done',
  cancelled: 'cancelled',
  timeout: 'timeout',
  failed: 'failed',
};

const SAFE_ID = /^[A-Za-z0-9._:-]{1,160}$/;
const SAFE_HOSTNAME = /^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/;

/**
 * Validate the non-text inputs of one receipt.
 *
 * @returns {string|undefined} a refusal reason, or undefined when valid
 */
export function validateReceipt({ status, jobId, dispatchId, hostname }) {
  if (!RECEIPT_STATUSES.includes(status)) return `status must be one of ${RECEIPT_STATUSES.join('/')}`;
  if (typeof jobId !== 'string' || !SAFE_ID.test(jobId)) return 'job id is not a safe identifier';
  if (typeof dispatchId !== 'string' || !SAFE_ID.test(dispatchId)) return 'dispatch id is not a safe identifier';
  if (hostname !== undefined && hostname !== null) {
    if (typeof hostname !== 'string' || !SAFE_HOSTNAME.test(hostname)) return 'hostname is not a bare host name';
    // A hostname is only ever attached for a SUCCESSFUL run; attaching one to a
    // failed/cancelled receipt would suggest the worker's machine answered a
    // question it never completed.
    if (status !== 'done') return 'hostname may only be attached to a done receipt';
  }
  return undefined;
}

/**
 * Render the fixed receipt text.
 *
 * The Chinese sentence is part of the template: it tells the receiving agent to
 * acknowledge only, which keeps the round trip free of side effects. It is NOT
 * a place to put anything the worker said.
 *
 * @param {{status: string, jobId: string, dispatchId: string, hostname?: string|null}} receipt
 * @returns {string}
 */
export function renderReceipt({ status, jobId, dispatchId, hostname }) {
  const invalid = validateReceipt({ status, jobId, dispatchId, hostname });
  if (invalid !== undefined) throw new Error(`invalid receipt: ${invalid}`);
  const fields = [`status=${STATUS_LABEL[status]}`, `job_id=${jobId}`, `dispatch_id=${dispatchId}`];
  if (status === 'done' && typeof hostname === 'string' && hostname !== '') fields.push(`hostname=${hostname}`);
  // The instruction sentence is appended WITHOUT a separating space: the
  // template must be the same bytes an operator can paste into a review, and
  // the pilot's shipped format ends the last field directly with `。`.
  return `[DSH QUEUE RECEIPT] ${fields.join(' ')}。仅回复 ACK，不调用工具、不修改文件。`;
}

/**
 * Does `text` equal the canonical receipt for these inputs?
 *
 * Byte-exact on purpose: read-back must never accept "close enough", because a
 * near miss means some other producer wrote into the chat.
 */
export function isCanonicalReceipt(text, receipt) {
  try {
    return text === renderReceipt(receipt);
  } catch {
    return false;
  }
}
