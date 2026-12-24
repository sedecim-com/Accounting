import { Decimal } from 'decimal.js';
import { deriveDraftAmount, type DraftRow } from '../ai/draft-service.js';
import { printable } from '../utils/printable-text.js';
import { usageError } from './kernel/index.js';

// ============================================================
// The expression of `draft approve --query` (#1456): conditions that all have
// to hold, `vendor=RENTAS SA confidence>=0.9 amount<=20000`. A value runs to
// the next condition, so a name needs no quotes inside the expression. A
// field or a value it does not know is refused: a condition dropped in
// silence would list more than was asked for.
// ============================================================

const CONDITION = /(?:^|\s)([\p{L}_]+)\s*(>=|<=|=)/gu;
const FIELDS = ['vendor', 'confidence', 'amount'];
const NUMBER = /^\d+(\.\d+)?$/;

type Matches = (draft: DraftRow) => boolean;

/** A name as it is compared: no accents, no case. */
const plain = (text: string): string => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim();

function condition(field: string, operator: string, value: string): Matches | null {
  if (field === 'vendor') {
    if (operator !== '=' || value === '') return null;
    return ({ origin }) => origin?.document_type !== 'invoice' &&
      (plain(origin?.issuer_name ?? '').includes(plain(value)) || plain(origin?.issuer_rfc ?? '') === plain(value));
  }
  if (!FIELDS.includes(field) || !NUMBER.test(value)) return null;
  const wanted = new Decimal(value);
  return (draft) => {
    const has = field === 'confidence' ? String(draft.ai_confidence) : deriveDraftAmount(draft.payload);
    if (has === null) return false;
    const order = new Decimal(has).comparedTo(wanted);
    return order === 0 || (operator === '>=' && order > 0) || (operator === '<=' && order < 0);
  };
}

/** What `--query` asks of a draft, or a usage error when it cannot be read whole. */
export function parseDraftQuery(expression: string): Matches {
  const found = [...expression.matchAll(CONDITION)];
  const conditions = found.map((match, i) =>
    condition(match[1].toLowerCase(), match[2], expression.slice(match.index + match[0].length, found[i + 1]?.index).trim()));
  const readable = conditions.filter((c): c is Matches => c !== null);
  if (found.length === 0 || expression.slice(0, found[0].index).trim() !== '' || readable.length !== found.length) {
    throw usageError({ key: 'draft.approve.query_unreadable', params: { query: printable(expression) } });
  }
  return (draft) => readable.every((matches) => matches(draft));
}
