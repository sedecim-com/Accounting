import { withTransaction } from '../../database/connection.js';
import { AccountingError, NotFoundError, type ErrorMessageKey } from '../../utils/errors.js';
import { getDecision, RESTAURANT_SPLIT, type DecisionPoint } from './cfdi-decisions.js';
import { CODABLE_STATUSES } from './pre-registration-coding.js';

// ============================================================
// MNE-001-906 (#1075), part 1 · A PERSON ANSWERS A HELD CFDI, PER DOCUMENT.
//
// `bill inbox run` holds a received CFDI on a blocking decision of
// cfdi-decisions.ts, and until now nothing could hand the classifier the
// answer: the door passed it the firm's panel keys and nothing else, so a CFDI
// held on a fact of that one document (its payment form is wrong; this
// purchase is an asset) could not enter by the inbox at all.
//
// The answer lives where migration 015 reserved its place, in the trail:
// `cfdi_classifications.decisions`, on the element of the decision, with who
// gave it and when. The next run reads it in the statement that already reads
// the XML (pre-registration-service.ts, `planDeAsiento`).
//
// ONE RULE SAYS WHICH DECISIONS, read from the decision's own options: a
// blocking decision is answered per document when EVERY option names the role
// it posts to, because that is the only kind of answer the classifier turns
// into an entry (`answeredRole`). The decisions whose options carry no
// role (a new vendor, a closed period, a cancelled CFDI) are refused: the
// classifier only asks whether an answer exists, so «do not record» would
// release the CFDI and post it.
// ============================================================

/** A decision as the trail keeps it: what the classifier asked, and the person's answer once given. */
export interface TrailDecision {
  id: string;
  severity?: string;
  options?: Array<{ value: string; label?: string }>;
  answer?: string;
  /** The user id of the person who answered. */
  answered_by?: string;
  /** ISO timestamp. */
  answered_at?: string;
}

/** True for a decision a person answers for one CFDI: blocking, and every option says where it posts. */
export function answeredPerDocument(d: DecisionPoint | undefined): d is DecisionPoint {
  return d !== undefined && d.severity === 'blocking' && d.options.length > 0 && d.options.every((o) => o.role);
}

const asTrail = (decisions: unknown): TrailDecision[] => (Array.isArray(decisions) ? (decisions as TrailDecision[]) : []);

/** The answers a trail holds, as the classifier takes them: `{ decisionId: value }`. */
export function documentAnswers(decisions: unknown): Record<string, string> {
  const answers: Record<string, string> = {};
  for (const d of asTrail(decisions)) {
    if (typeof d.answer === 'string' && answeredPerDocument(getDecision(d.id))) answers[d.id] = d.answer;
  }
  return answers;
}

/** The pending decisions of a classification that this verb answers, with the options each one offered. */
export function answerablePending(decisions: unknown): TrailDecision[] {
  return asTrail(decisions).filter((d) => d.answer === undefined && answeredPerDocument(getDecision(d.id)));
}

/** Each decision with the values it offers, as `id = a | b; …`, for the refusal that says how to answer. */
export const optionsText = (pending: TrailDecision[]): string =>
  pending.map((d) => `${d.id} = ${(d.options ?? []).map((o) => o.value).join(' | ')}`).join('; ');

/** An answer that is kept while the CFDI stays held, and why its entry cannot be posted yet. */
export type AnswerWithoutEntry =
  | {
      decision: string;
      answer: string;
      role: string;
      why: 'not_followed' | 'off_role_account';
      /** `off_role_account`: the code of the account of the role, where the amount should land. */
      account?: string;
    }
  | {
      why: 'combination';
      /** Every answer, as `decision = value, …`. */
      answers: string;
      /** The panel key that decides this combination, when one does. */
      panelKey?: string;
    };

/** What the door would post, as far as an answer is judged against it. */
export interface EntryToJudge {
  /** The roles of the classifier's lines. */
  lineRoles: ReadonlySet<string>;
  /** `PlanDeAsiento.openedOffRoleAccount`: roles whose amount the plan put on other accounts. */
  openedOffRoleAccount: Readonly<Record<string, string | undefined>>;
  /** MNE-001-1004: the firm's answer to `capitalized_purchase_not_deductible`, when it was read. */
  capitalizedNotDeductible?: string;
  /** `Classification.answeredOnNothing`: the decisions answered about concepts that come to 0.00. */
  answeredOnNothing?: readonly string[];
}

/** MNE-001-1004: the panel key for a purchase answered both capitalized and non-deductible. */
export const CAPITALIZED_NOT_DEDUCTIBLE_KEY = 'capitalized_purchase_not_deductible';

/** The roles that put a purchase on the balance sheet, whose IVA the key decides when it is not creditable. */
const CAPITALIZED = new Set(['activo_fijo', 'inventario']);

/** What the answers of one CFDI ask of its expense line, together, or the combination no entry follows. */
export type AnsweredRole = { role: string | null; vatToNonDeductible?: true } | { combination: string; panelKey?: string };

/**
 * MNE-001-1004 · Every answer per document counts, whatever the order of the
 * questions. The answers that move the expense agree on one role, or they do
 * not:
 *
 * - one role, or none: that role; answers that keep the plain expense: that one; no answer: null.
 * - the plain expense, answered to a decision that offered the role another answer chose
 *   (deductible, «the payment form is wrong», against non-deductible): the
 *   answers contradict each other, and the CFDI waits naming them. An answer
 *   that defers (decision review #1511: «not fuel for vehicles», which sends
 *   the cash payment to the general limit) contradicts nothing: it yields.
 *   One that says the question does not apply (MNE-001-1435, `keepsRoute`) names
 *   no role on its own: the expense keeps the one it had without the question.
 * - an asset or an inventory answered non-deductible: its IVA is not creditable
 *   (LIVA art. 5o. fr. I), and where it goes is the firm's answer to
 *   `capitalized_purchase_not_deductible`. Any value but
 *   `vat_to_non_deductible_expense` holds, as its default `hold` does.
 * - any other two roles (an advance and an asset): no entry follows both.
 *
 * Only the decisions answered per document count: a panel answer the
 * classifier also takes (the firm's policy on restaurant meals) is not a
 * person's answer for this CFDI.
 */
export function answeredRole(answers: Record<string, string>, capitalizedNotDeductible?: string): AnsweredRole {
  const asked = Object.entries(answers).flatMap(([decision, answer]) => {
    const d = getDecision(decision);
    const option = answeredPerDocument(d) ? d.options.find((o) => o.value === answer) : undefined;
    const role = option?.role;
    return d && role ? [{ decision, answer, role, defers: option?.defers === true, keepsRoute: option?.keepsRoute === true, offered: d.options.map((o) => o.role) }] : [];
  });
  const moves = [...new Set(asked.map((a) => a.role).filter((r) => r !== 'gasto'))];
  const refused = asked.some(
    (a) => a.role === 'gasto' && !a.defers && a.offered.some((r) => r !== undefined && moves.includes(r))
  );
  if (!refused && moves.length <= 1) return { role: moves[0] ?? (asked.some((a) => !a.keepsRoute) ? 'gasto' : null) };
  const combination = asked.map((a) => `${a.decision} = ${a.answer}`).join(', ');
  const capitalized = moves.length === 2 && moves.includes('gasto_no_deducible') ? moves.find((r) => CAPITALIZED.has(r)) : undefined;
  if (refused || !capitalized) return { combination };
  return capitalizedNotDeductible === 'vat_to_non_deductible_expense'
    ? { role: capitalized, vatToNonDeductible: true }
    : { combination, panelKey: CAPITALIZED_NOT_DEDUCTIBLE_KEY };
}

/**
 * The first stored answer the entry cannot honour yet, or null. The door never
 * posts an entry that ignores what a person answered; holding is what it did
 * before the answer existed.
 *
 * `not_followed`: no line of the classifier sits on the role the answer names.
 * The classifier moves only the expense line, so a case with none follows no answer.
 * MNE-001-1435: an answer about concepts that come to 0.00 (`answeredOnNothing`, a meal
 * discounted whole) moves nothing and names no line: it is followed, and contradicts no other.
 *
 * `off_role_account`: the classifier follows the answer, but the posting plan
 * opens that role into the document's lines and at least one is coded to an
 * account that is not the role's, so the amount would not land where the answer
 * says. Coding the lines to that account releases it. MNE-001-1001: a line coded
 * to an expense account no longer counts, since the plan takes it to the role's.
 *
 * An answer that names the plain expense role asks for no change: it is judged
 * only when no other answer moves the expense, and never by the lines' accounts,
 * which are the person's own coding of an expense. MNE-001-1435: given to a question
 * that offers no «non-deductible» (an expense or an asset, an advance), it says what
 * the purchase is and not whether it is deducted, so the non-deductible expense that a
 * bar bill or the firm's policy on meals makes of it follows it too.
 *
 * MNE-001-906, part 2: «non-deductible» is judged like any other answer since
 * its entry exists (cfdi-classifier.ts takes the IVA with the expense, and the
 * plan posts that role to its own account).
 *
 * `combination` (MNE-001-1004): the answers together have no entry
 * (`answeredRole`), and the CFDI waits naming all of them.
 */
export function answerWithoutEntry(answers: Record<string, string>, entry: EntryToJudge): AnswerWithoutEntry | null {
  // Left out before the answers are judged together, as the classifier does: about nothing, one contradicts nothing.
  const standing = Object.fromEntries(Object.entries(answers).filter(([decision]) => !entry.answeredOnNothing?.includes(decision)));
  const together = answeredRole(standing, entry.capitalizedNotDeductible);
  if ('combination' in together) {
    return { why: 'combination', answers: together.combination, ...(together.panelKey ? { panelKey: together.panelKey } : {}) };
  }
  const asked = Object.entries(standing).flatMap(([decision, answer]) => {
    const options = getDecision(decision)?.options ?? [];
    const option = options.find((o) => o.value === answer);
    if (!option?.role || option.keepsRoute) return [];
    // A split of under half a cent leaves all of it on the non-deductible expense, which is the other part of that answer;
    // and an answer that defers says nothing of the deduction, so what the other questions leave of the expense follows it.
    const eitherPart = answer === RESTAURANT_SPLIT || option.defers === true || !options.some((o) => o.role === 'gasto_no_deducible');
    // Merchandise at cost of sales is an expense too (#1508), whose account no answer on its deduction names.
    const follows = option.role !== 'gasto' ? [option.role] : ['gasto', 'costo_ventas', ...(eitherPart ? ['gasto_no_deducible'] : [])];
    return [{ asked: { decision, answer, role: option.role }, follows }];
  });
  // Under `vat_to_non_deductible_expense` the non-deductible answer is the IVA's line, which a CFDI with no IVA has not.
  const vatOnly = 'vatToNonDeductible' in together ? 'gasto_no_deducible' : null;
  const moves = asked.filter(({ asked: a }) => a.role !== 'gasto' && a.role !== vatOnly);
  const unmet = (moves.length > 0 ? moves : asked).find(({ follows }) => !follows.some((r) => entry.lineRoles.has(r)));
  if (unmet) return { ...unmet.asked, why: 'not_followed' };
  const off = moves.map((m) => m.asked).find((a) => entry.openedOffRoleAccount[a.role] !== undefined);
  return off ? { ...off, why: 'off_role_account', account: entry.openedOffRoleAccount[off.role] } : null;
}

export interface HeldDecisionAnswer {
  preRegistrationId: string;
  cfdiUuid: string;
  decision: string;
  answer: string;
  answeredBy: string;
  answeredAt: string;
}

const invalid = (message: ErrorMessageKey) => new AccountingError('CFDI_ANSWER_INVALID', message);

/**
 * Keeps a person's answer to one decision a CFDI is held on. Two statements:
 * the pre-registration with its trail, locked, and the write. Nothing is
 * posted here: `bill inbox run` does that, with the answer.
 */
export async function answerHeldDecision(
  entityId: string,
  preRegistrationId: string,
  input: { decision: string; answer: string },
  userId: string
): Promise<HeldDecisionAnswer> {
  return withTransaction(async (client) => {
    // The lock on the pre-registration orders two answers to the same document.
    const found = await client.query<{
      status: string; bill_id: string | null; journal_entry_id: string | null;
      cfdi_uuid: string | null; trail_id: string | null; decisions: unknown;
    }>(
      `SELECT pr.status, pr.bill_id, pr.journal_entry_id, x.cfdi_uuid, cc.id AS trail_id, cc.decisions
         FROM pre_registrations pr
         LEFT JOIN xml_documents x ON x.id = pr.xml_document_id AND x.entity_id = pr.entity_id
         LEFT JOIN cfdi_classifications cc ON cc.entity_id = pr.entity_id AND lower(cc.cfdi_uuid) = lower(x.cfdi_uuid)
        WHERE pr.id = $1 AND pr.entity_id = $2
          FOR UPDATE OF pr`,
      [preRegistrationId, entityId]
    );
    const pre = found.rows[0];
    if (!pre) throw new NotFoundError('Pre-registration', preRegistrationId);
    if (pre.bill_id || pre.journal_entry_id || !(CODABLE_STATUSES as readonly string[]).includes(pre.status)) {
      throw new AccountingError('CFDI_ANSWER_NOT_OPEN', {
        key: 'error.CFDI_ANSWER_NOT_OPEN',
        params: { id: preRegistrationId, status: pre.status },
      });
    }

    const decisions = asTrail(pre.decisions);
    const asked = decisions.find((d) => d.id === input.decision);
    if (!asked) {
      const held = decisions.filter((d) => answeredPerDocument(getDecision(d.id))).map((d) => d.id);
      throw invalid({
        key: 'error.CFDI_ANSWER_INVALID.not_asked',
        params: { id: preRegistrationId, decision: input.decision, held: held.join(', ') || 'none' },
      });
    }
    if (!answeredPerDocument(getDecision(asked.id))) {
      throw invalid({ key: 'error.CFDI_ANSWER_INVALID.not_per_document', params: { decision: asked.id } });
    }
    const offered = (asked.options ?? []).map((o) => o.value);
    if (!offered.includes(input.answer)) {
      throw invalid({
        key: 'error.CFDI_ANSWER_INVALID.unknown_option',
        params: { decision: asked.id, value: input.answer, options: offered.join(', ') },
      });
    }

    const answeredAt = new Date().toISOString();
    asked.answer = input.answer;
    asked.answered_by = userId;
    asked.answered_at = answeredAt;
    await client.query(
      `UPDATE cfdi_classifications SET decisions = $3::jsonb, updated_at = NOW() WHERE id = $1 AND entity_id = $2`,
      [pre.trail_id, entityId, JSON.stringify(decisions)]
    );
    return {
      preRegistrationId,
      cfdiUuid: pre.cfdi_uuid as string,
      decision: asked.id,
      answer: input.answer,
      answeredBy: userId,
      answeredAt,
    };
  });
}
