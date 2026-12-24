// ============================================================
// HOW A MESSAGE TELLS THE ACCOUNTANT TO CHANGE A PANEL DECISION (#300)
//
// Fourteen messages used to send the accountant to `mnemosine pending
// resolve <key>`, a verb the binary never had. The real path depends on the
// state of the row, which the message cannot see: `pending define` only
// accepts a key that is still PENDING (it answers NOT_FOUND otherwise), and
// `pending reopen` refuses one that already is. So the hint names both, in
// the order they run. One function, so the fourteen sites cannot drift apart
// again; the `messages-cite-live-commands` criterion checks the verbs.
// By key (MNE-001-733): nested in `lists`, it reads in its frame's language.
// ============================================================
import type { KeyedText } from '../../utils/errors.js';

/** The two commands that change the decision `key`, whatever its state. */
export function changePolicyHint(key: string): KeyedText {
  return { key: 'pending.change_hint', params: { policy: key } };
}

/** The code of the refusal `getPolicy` gives a stored value that is not an answer of its key (MNE-001-1276). */
export const UNKNOWN_POLICY_VALUE = 'POLICY_VALUE_UNKNOWN';

/**
 * Whether `err` is that refusal. For the readers that fall back to their
 * default when the panel cannot be read: an answer the firm gave is not a
 * panel that cannot be read, and it goes through.
 */
export function isUnknownPolicyValue(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === UNKNOWN_POLICY_VALUE;
}
