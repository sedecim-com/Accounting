import Decimal from 'decimal.js';
import { AccountingError, ValidationError, reasonOf } from '../../utils/errors.js';
import { assertTimeZone } from '../../utils/calendar-date.js';
import { parseVacationDaysSchedule } from '../payroll/mx/finiquito-math.js';
import { getPolicySpec, specIn, type PolicySpec } from './pending-catalog.js';
import { UNKNOWN_POLICY_VALUE, changePolicyHint } from './policy-hint.js';

// ============================================================
// WHAT IS AN ANSWER OF A KEY (MNE-001-1276, #1520)
//
// One check, for the write (`resolvePolicy`), the read (`getPolicy`) and the
// listings that name what neither takes (`doctor`, `pending`, the agent's
// panel). It reads no database: the caller brings the value and the
// jurisdiction it was read for.
// ============================================================

/**
 * The option an answer stands for today: a retired option is read as the one
 * that replaced it (`PolicySpec.retiredOptions`, decision review #1514), any
 * other value as it is.
 */
export function currentOption(spec: PolicySpec | undefined, value: string): string {
  return spec?.retiredOptions?.find((r) => r.retired === value)?.readAs ?? value;
}

/**
 * The value a new answer is filed as: the current option of a retired one, or
 * the refusal that option carries, which cites the norm that took it away.
 */
export function filedOption(spec: PolicySpec | undefined, value: string): string {
  const refusal = spec?.retiredOptions?.find((r) => r.retired === value)?.refusal;
  if (refusal) throw new ValidationError({ key: refusal, params: { policy: spec.key, value } }, 'value');
  return currentOption(spec, value);
}

/**
 * THE BOUNDS OF A NUMBER, ON THE WRITE AND ON THE READ (T6 · #93).
 *
 * Both, for three measured reasons: the write sees only new answers, and a row
 * already resolved with an impossible value is still there; some values never
 * cross the write, like the seeded default of an older catalogue, which
 * `seedPolicies` does not revisit; and only the write stops the slip at the
 * keyboard, before it is filed as the firm's decision.
 *
 * It does not blind the panel: the listings read the row, so a value outside
 * its bounds is still seen. What it cannot do is become an amount.
 *
 * Numbers only. `assertAnswer`, below, calls it for the keys that are one, and
 * checks the closed lists itself (MNE-001-1276).
 */
export function assertInDomain(spec: PolicySpec, value: string): void {
  const d = spec.dominio;
  if (!d) return;
  const k = spec.key;
  const notANumber = (): ValidationError =>
    new ValidationError(
      { key: 'error.VALIDATION_ERROR.policy.not_a_number', params: { policy: k, unit: d.unidad, value } },
      'value'
    );
  let n: Decimal;
  try {
    n = new Decimal(value.trim());
  } catch {
    throw notANumber();
  }
  if (!n.isFinite()) {
    throw notANumber();
  }
  if (d.decimales !== undefined && n.decimalPlaces() > d.decimales) {
    throw new ValidationError(
      {
        key: 'error.VALIDATION_ERROR.policy.too_many_decimals',
        params: { policy: k, allowed: String(d.decimales), value, given: String(n.decimalPlaces()) },
      },
      'value'
    );
  }
  if (d.min !== undefined && n.lessThan(d.min)) {
    throw new ValidationError(
      { key: 'error.VALIDATION_ERROR.policy.below_min', params: { policy: k, min: d.min, value } },
      'value'
    );
  }
  if (d.max !== undefined && n.greaterThan(d.max)) {
    throw new ValidationError(
      {
        key: 'error.VALIDATION_ERROR.policy.above_max',
        params: { policy: k, max: d.max, value, explained: d.porQueElTope ? 'yes' : 'no' },
        lists: { why: { join: '', items: d.porQueElTope ? [d.porQueElTope] : [] } },
      },
      'value'
    );
  }
}

/** Whether some jurisdiction offers other options for the key, so that whose they are matters (MNE-001-1083). */
export function optionsVary(spec: PolicySpec): boolean {
  return Object.values(spec.jurisdictions ?? {}).some((o) => o?.options !== undefined);
}

/**
 * WHAT AN ANSWER OF A KEY IS, IN ONE PLACE (MNE-001-1276, #1520).
 *
 * The write and the read ask here, so a value the panel would refuse today is
 * a value no engine reads. The three classes are the catalogue's
 * (`PolicySpec.options`): a value with a parser of its own, a number, or a
 * closed list, compared with the options of the jurisdiction that decides
 * (MNE-001-1083). A listed option is an answer of a number key too: in the
 * United States the ceiling of an automatic match has one that asks first. A
 * key the catalogue no longer has is not judged: nobody can say what its answers
 * were. ADR-0006 makes every fork an option of a key, and this is its guard.
 */
export function assertAnswer(spec: PolicySpec | undefined, value: string, jurisdiction: string | null): void {
  if (!spec) return;
  if (spec.typedAs === 'time_zone') return assertTimeZone(value);
  if (spec.typedAs === 'vacation_schedule') return void parseVacationDaysSchedule(value);
  const { options } = specIn(spec, jurisdiction);
  if (options.some((o) => o.value === value)) return;
  if (spec.dominio) return assertInDomain(spec, value);
  throw new ValidationError(
    {
      key: 'error.VALIDATION_ERROR.policy.not_an_option',
      params: {
        policy: spec.key, value, options: options.map((o) => o.value).join(' | '),
        code: (optionsVary(spec) ? jurisdiction : null) ?? 'none',
      },
    },
    'value'
  );
}

/** Why `value` is not an answer of the key, as `assertAnswer` says it; NULL when it is one. */
export function whyNotAnAnswer(key: string, value: string, jurisdiction: string | null): ValidationError | null {
  try {
    assertAnswer(getPolicySpec(key), value, jurisdiction);
    return null;
  } catch (err) {
    if (err instanceof ValidationError) return err;
    throw err;
  }
}

/**
 * The refusal of a value in force that is not an answer of its key: it names
 * the key, the value as stored, what it takes and the commands that answer it
 * again. NULL when the value reads. Nothing stored is touched.
 */
export function unreadableValue(
  key: string,
  held: { value: string; defined: boolean },
  jurisdiction: string | null
): AccountingError | null {
  const why = whyNotAnAnswer(key, held.value, jurisdiction);
  return why && new AccountingError(UNKNOWN_POLICY_VALUE, {
    key: 'error.POLICY_VALUE_UNKNOWN.stored',
    params: { policy: key, value: held.value, held: held.defined ? 'answer' : 'default' },
    lists: {
      why: { join: '', items: [reasonOf(why)] },
      fix: { join: '', items: [changePolicyHint(key)] },
    },
  });
}

/** A panel row, as the queries that list the panel select it. */
export interface HeldRow {
  key: string;
  status: string;
  resolved_value: string | null;
  /** The default the row's scope runs on (`defaultIn`), not the seeded copy. */
  default_value: string | null;
  asked_jurisdiction?: string | null;
}

/**
 * Why `getPolicy` would stop at a listed row; NULL when it reads. The value is
 * chosen as `getPolicy` chooses it: the answer of a resolved row, read as the
 * option it stands for today, and the default on any other.
 */
export function whyUnreadable(row: HeldRow): ValidationError | null {
  const value = row.status === 'resolved' && row.resolved_value !== null
    ? currentOption(getPolicySpec(row.key), row.resolved_value)
    : row.default_value;
  return value === null ? null : whyNotAnAnswer(row.key, value, row.asked_jurisdiction ?? null);
}
