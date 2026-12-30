import type { RequestHandler } from 'express';
import type { ErrorMessageKey } from '../../utils/errors.js';

// ============================================================
// AN OPERATION THAT IS MOUNTED AND DOES NOTHING SAYS SO IN THE CONTRACT.
//
// Some routes name an act mnemosyne does not perform (cancelling a CFDI at
// the SAT, transmitting to the IMSS) and end in an unconditional 501. The
// handler said it to whoever called; the published contract did not, so a
// client generated from it offered the act as if it worked.
//
// The refusal hangs from the route's own chain, as the risk class does
// (risk.ts), and the handler throws `NotImplementedError` with that same
// constant: what the contract publishes is what the caller reads.
// tests/api/routes/not-available.spec.ts holds the two together.
// ============================================================

const MARK = Symbol('not-available');

/** What the caller is told: that nothing happens, and where the act is really done. */
export type Refusal = string | ErrorMessageKey;

type MarkedHandler = RequestHandler & { [MARK]?: Refusal };

/**
 * CONTRACT: publishes the operation as not available, with its 501 and this
 * refusal in its description. It answers nothing by itself: the handler does,
 * after whatever checks the route keeps.
 */
export function declareNotAvailable(refusal: Refusal): RequestHandler {
  const marker: MarkedHandler = (_req, _res, next) => next();
  marker[MARK] = refusal;
  return marker;
}

/** The refusal a handler carries, if it carries one. */
export function refusalOf(h: unknown): Refusal | undefined {
  return typeof h === 'function' ? (h as MarkedHandler)[MARK] : undefined;
}
