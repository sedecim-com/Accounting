import Decimal from 'decimal.js';
import { query } from '../../database/connection.js';
import { toCalendarDate } from '../../utils/calendar-date.js';
import { AccountType, FiscalPeriodStatus, NormalBalance } from '../../types/index.js';
import type { Language } from '../../i18n/index.js';
import { AccountingError, textIn, type KeyedText } from '../../utils/errors.js';
import { judgeSoftClosedPosting } from './soft-close-posting.js';
import type {
  JournalEntry,
  JournalEntryLine,
  ValidationResult,
  Account,
  FiscalPeriod,
} from '../../types/index.js';
import { isEngineEntry } from './engine-origin.js';
import { convertirImporte, isConversionOf } from '../fx/conversion.js';

/** Why a rule refuses: a key, or the prose of a refusal that has none. */
type Reason = string | KeyedText;

/** What one rule says of the entry. A warning refuses nothing: it is prose, in the language of `ValidateOptions`. */
interface RuleOutcome {
  isValid: boolean;
  errors: Reason[];
  warnings: string[];
}

interface ValidationRule {
  name: string;
  validate(entry: JournalEntry, lines: JournalEntryLine[]): Promise<RuleOutcome>;
}

/** The standard behind a rule, as its sentence cites it between brackets (MNE-001-1226). */
type Basis =
  | 'double_entry' | 'natural_side' | 'accrual' | 'historical_rate' | 'customer_advance' | 'equity_act';
const basis = (of: Basis): KeyedText => ({ key: `accounting.entry.basis.${of}` });
const citing = (of: Basis): KeyedText['lists'] => ({ basis: { join: '', items: [basis(of)] } });

/**
 * MNE-001-796 · The result, and beside its `errors` the same reasons by key,
 * one for one, for the refusal of `posting.ts` to render in its reader's
 * language. `errors` keeps their English, which is what `entry check` and the
 * API publish: whoever publishes the result leaves `reasons` out. The standard
 * that a sentence cites is in the language of `ValidateOptions`, Spanish unless
 * the surface names its reader's (MNE-001-1226).
 */
export interface JudgedEntry extends ValidationResult {
  reasons: ReadonlyArray<string | KeyedText>;
}

// ============================================================
// LAS CUENTAS DE LAS LÍNEAS SE RESOLVÍAN GLOBALMENTE.
//
// Tres de las siete reglas leen las cuentas de las líneas, y las tres lo
// hacían con `WHERE id IN (...)` sin más. El account_id llega crudo del cuerpo
// de la petición (`POST /v1/journal-entries`, y también de GraphQL y de la
// terminal), y nadie comprobaba jamás que la cuenta perteneciera a la entidad
// del asiento.
//
// Lo que eso permitía: un asiento de MI entidad con una línea contra una
// cuenta de la TUYA. Las tres reglas encontraban la cuenta ajena y la
// validaban contra SUS banderas —is_active, is_header, allow_manual_entries—,
// así que el asiento pasaba la validación y posteaba. A partir de ahí el
// disparador de saldos mueve account_balances de una cuenta que no es de la
// entidad del asiento: la balanza de comprobación de la víctima se desplaza
// por un asiento que no aparece en su mayor. Es la clase de descuadre que un
// contador tarda semanas en explicar, porque el asiento que lo causa no está
// en sus libros.
//
// No es un `WHERE id = $1` sino un `WHERE id IN (...)`, que es justo por lo
// que no lo alcanza `findByIdInScope`: la frontera aquí es un filtro de
// conjunto, y va en el mismo SQL que ya se hacía —ni una consulta más—.
//
// El alcance sale de `entry.entity_id`, que las cuatro llamadas a
// validateJournalEntry ya traen puesto (posting.ts:176 y :274,
// journal-entry-service.ts:385 y :449). Por eso la firma pública no cambia y
// no hay llamador que actualizar.
// ============================================================

/** Las cuentas de las líneas, ACOTADAS a la entidad del asiento. */
async function cuentasDeLaEntidad<T extends { id: string }>(
  columnas: string,
  accountIds: string[],
  entityId: string
): Promise<Map<string, T>> {
  const placeholders = accountIds.map((_, i) => `$${i + 2}`).join(',');
  const result = await query<T>(
    `SELECT ${columnas} FROM accounts WHERE entity_id = $1 AND id IN (${placeholders})`,
    [entityId, ...accountIds]
  );
  return new Map(result.rows.map((a) => [a.id, a]));
}

// Rule 1: Debits must equal credits — EXACTLY.
// NIF A-1, cap. 20 (postulado de dualidad económica): every transaction affects at
// least two elements and the equation must hold. The DB CHECK on posting
// requires exact equality of the trigger-maintained totals, so a tolerance
// here would accept entries that can never post (they would die with a raw
// constraint error instead of this friendly message).
const balanceRule: ValidationRule = {
  name: 'balance',
  async validate(entry, lines): Promise<RuleOutcome> {
    const totalDebits = lines.reduce(
      (sum, line) => sum.plus(new Decimal(line.debit_amount || '0')),
      new Decimal(0)
    );
    const totalCredits = lines.reduce(
      (sum, line) => sum.plus(new Decimal(line.credit_amount || '0')),
      new Decimal(0)
    );

    if (!totalDebits.equals(totalCredits)) {
      return {
        isValid: false,
        errors: [{
          key: 'accounting.entry.invalid.unbalanced',
          params: {
            debits: totalDebits.toFixed(4),
            credits: totalCredits.toFixed(4),
            difference: totalDebits.minus(totalCredits).abs().toFixed(4),
          },
          lists: citing('double_entry'),
        }],
        warnings: [],
      };
    }

    return { isValid: true, errors: [], warnings: [] };
  },
};

// Rule 2: Each line must have exactly one of debit or credit
const lineAmountRule: ValidationRule = {
  name: 'lineAmount',
  async validate(_entry, lines): Promise<RuleOutcome> {
    const errors: Reason[] = [];

    for (const line of lines) {
      const hasDebit = line.debit_amount !== null && line.debit_amount !== undefined;
      const hasCredit = line.credit_amount !== null && line.credit_amount !== undefined;

      if (hasDebit === hasCredit) {
        errors.push({ key: 'accounting.entry.invalid.line_one_side', params: { line: line.line_number } });
      }

      if (hasDebit && new Decimal(line.debit_amount!).lessThanOrEqualTo(0)) {
        errors.push({ key: 'accounting.entry.invalid.line_debit_not_positive', params: { line: line.line_number } });
      }

      if (hasCredit && new Decimal(line.credit_amount!).lessThanOrEqualTo(0)) {
        errors.push({ key: 'accounting.entry.invalid.line_credit_not_positive', params: { line: line.line_number } });
      }
    }

    return { isValid: errors.length === 0, errors, warnings: [] };
  },
};

// Rule 3: Normal balance validation
const accountTypeRule: RuleWithOptions = {
  name: 'accountType',
  async validate(entry, lines, opts): Promise<RuleOutcome> {
    const warnings: string[] = [];

    const accountIds = lines.map((l) => l.account_id);
    if (accountIds.length === 0) return { isValid: true, errors: [], warnings: [] };

    const accountMap = await cuentasDeLaEntidad<Account>(
      'id, account_type, normal_balance',
      accountIds,
      entry.entity_id
    );

    for (const line of lines) {
      const account = accountMap.get(line.account_id);
      // Una cuenta ajena no está en el mapa. Aquí no se dice nada: esta regla
      // sólo emite advertencias, y quien RECHAZA la línea es accountPermission.
      if (!account) continue;

      const isDebit = line.debit_amount !== null;
      const normalIsDebit = account.normal_balance === NormalBalance.DEBIT;

      if (isDebit !== normalIsDebit) {
        warnings.push(
          `Line ${line.line_number}: Posting ${isDebit ? 'debit' : 'credit'} to ` +
          `account "${account.account_type}" which normally has ${account.normal_balance} balance ` +
          `[${textIn(basis('natural_side'), opts.language ?? 'es')}]`
        );
      }
    }

    return { isValid: true, errors: [], warnings };
  },
};

/** How the caller wants the rules run. */
export interface ValidateOptions {
  /**
   * MNE-001-868 · The posting engine judges a soft-closed period itself, under
   * the FOR SHARE of `bloquearPeriodoParaPostear`, and throws the refusal by
   * key (error.PERIOD_CLOSED.soft_close). Folded in here it would reach the
   * user as one more string of VALIDATION_FAILED, without its key. `entry
   * check` and the batch check leave it unset and get the refusal as an error.
   */
  softCloseJudgedUnderLock?: boolean;
  /** The reader's language, for the standard each sentence cites. Spanish when nobody says (MNE-001-1226). */
  language?: Language;
}

// Rule 4: Period status validation
async function periodStatus(entry: JournalEntry, opts: ValidateOptions): Promise<RuleOutcome> {
  const errors: Reason[] = [];
  const warnings: string[] = [];

  // #1503 · The same read says whether the entry's date lies inside its
  // period. Posting locks and accumulates by `fiscal_period_id`, so a date
  // outside it books the movement into another month than the operation's
  // (RCFF art. 33 apartado B fr. I) and judges the status of the wrong
  // period: any door that moves one without the other is refused here.
  const entryDay = entry.entry_date ? toCalendarDate(entry.entry_date) : null;
  // The tenant rides the same read: a soft-closed period asks the panel
  // (MNE-001-868), and the panel is read per tenant and entity.
  const result = await query<Pick<FiscalPeriod, 'status' | 'period_name'> & { covers_date: boolean | null; tenant_id: string }>(
    `SELECT fp.status, fp.period_name, $2::date BETWEEN fp.start_date AND fp.end_date AS covers_date, le.tenant_id
       FROM fiscal_periods fp JOIN legal_entities le ON le.id = fp.entity_id
      WHERE fp.id = $1`,
    [entry.fiscal_period_id, entryDay]
  );

  if (result.rows.length === 0) {
    errors.push({ key: 'accounting.entry.invalid.period_not_found' });
    return { isValid: false, errors, warnings };
  }

  const period = result.rows[0];

  if (period.covers_date === false) {
    errors.push({
      key: 'accounting.entry.invalid.date_outside_period',
      params: { date: String(entryDay), period: period.period_name },
    });
  }

  if (period.status === FiscalPeriodStatus.HARD_CLOSE || period.status === FiscalPeriodStatus.LOCKED) {
    errors.push({ key: 'accounting.entry.invalid.period_closed', params: { status: period.status } });
  } else if (period.status === FiscalPeriodStatus.SOFT_CLOSE && !opts.softCloseJudgedUnderLock) {
    // MNE-001-868 · What a soft-closed period takes is the panel's
    // (`soft_close_posting`). The same judge as the posting engine, so
    // `entry check` says what `entry post` will do.
    try {
      const verdict = await judgeSoftClosedPosting(
        { tenantId: period.tenant_id, entityId: entry.entity_id }, period, entry
      );
      if (verdict === 'admit_with_warning') {
        warnings.push('Period is in soft_close status. Only adjusting entries recommended.');
      }
    } catch (e) {
      if (!(e instanceof AccountingError)) throw e;
      errors.push(e.messageKey ?? e.message);
    }
  } else if (period.status === FiscalPeriodStatus.FUTURE) {
    warnings.push(`Posting to a future period [${textIn(basis('accrual'), opts.language ?? 'es')}]`);
  }

  return { isValid: errors.length === 0, errors, warnings };
}

/** A rule that may also read how the caller runs the rules (MNE-001-868). */
type RuleWithOptions = {
  name: string;
  validate(entry: JournalEntry, lines: JournalEntryLine[], opts: ValidateOptions): Promise<RuleOutcome>;
};

const periodStatusRule: RuleWithOptions = {
  name: 'periodStatus',
  validate: (entry, _lines, opts) => periodStatus(entry, opts),
};

// Entry types produced by automated flows (document posting, payroll,
// closing, depreciation, reversals) no longer exempt anything: the type
// travels in the body of a request. allow_manual_entries protects control
// accounts (AR/AP, IVA) from MANUAL postings, and an engine's entry is told
// apart by the origin only the engine sets (MNE-001-643, engine-origin.ts).

// Rule 5: Account permission validation
const accountPermissionRule: ValidationRule = {
  name: 'accountPermission',
  async validate(entry, lines): Promise<RuleOutcome> {
    const errors: Reason[] = [];
    const fromEngine = isEngineEntry(entry);

    const accountIds = lines.map((l) => l.account_id);
    if (accountIds.length === 0) return { isValid: true, errors: [], warnings: [] };

    const accountMap = await cuentasDeLaEntidad<Account>(
      'id, code, name, allow_manual_entries, is_header, is_active',
      accountIds,
      entry.entity_id
    );

    for (const line of lines) {
      const account = accountMap.get(line.account_id);
      if (!account) {
        // NOTE(#395): this is where the entity boundary bites. An account of
        // another entity leaves the map exactly like one that exists nowhere,
        // so the two share this one text and nothing tells them apart
        // (invariant 4, the 404 of scope.ts). The text says WHERE the account
        // is missing because its reader is usually the accountant of a group
        // who pasted the UUID of a sister entity's account.
        errors.push({ key: 'accounting.entry.invalid.account_not_found', params: { line: line.line_number, account: line.account_id } });
        continue;
      }

      if (!account.is_active) {
        errors.push({ key: 'accounting.entry.invalid.account_inactive', params: { line: line.line_number, account: account.code } });
      }

      if (account.is_header) {
        errors.push({ key: 'accounting.entry.invalid.account_is_header', params: { line: line.line_number, account: account.code } });
      }

      if (!account.allow_manual_entries && !fromEngine) {
        errors.push({ key: 'accounting.entry.invalid.account_not_manual', params: { line: line.line_number, account: account.code } });
      }
    }

    return { isValid: errors.length === 0, errors, warnings: [] };
  },
};

// Rule 6: Currency validation. CONTRACT: the booked amount IS the product at the
// functional currency's minor unit, or at the four decimals a line had before
// MNE-001-862; no cent is forgiven (MNE-001-1299). The second figure is always taken
// here because what arrives is stored already or has passed `verificarOrigenFx`;
// a draft with a fraction of a cent has its own refusal in `postJournalEntry`.
const currencyRule: ValidationRule = {
  name: 'currency',
  async validate(entry, lines): Promise<RuleOutcome> {
    const errors: Reason[] = [];
    // Asked only when a line carries a currency: most entries have none.
    const functional = lines.some((l) => l.currency_code)
      ? (await query<{ functional_currency: string }>(
          'SELECT functional_currency FROM legal_entities WHERE id = $1', [entry.entity_id]
        )).rows[0]?.functional_currency
      : undefined;

    for (const line of lines) {
      if (line.currency_code) {
        if (!line.exchange_rate) {
          errors.push({
            key: 'accounting.entry.invalid.currency_without_rate',
            params: { line: line.line_number },
            lists: citing('historical_rate'),
          });
        }

        const hasForeignAmount = line.foreign_debit !== null || line.foreign_credit !== null;
        if (!hasForeignAmount) {
          errors.push({ key: 'accounting.entry.invalid.currency_without_amount', params: { line: line.line_number } });
        }

        // Validate conversion accuracy
        if (line.exchange_rate && hasForeignAmount) {
          const foreign = line.foreign_debit || line.foreign_credit || '0';
          const actual = line.debit_amount || line.credit_amount || '0';

          if (!isConversionOf(actual, foreign, line.exchange_rate, functional)) {
            errors.push({
              key: 'accounting.entry.invalid.conversion_mismatch',
              params: {
                line: line.line_number,
                expected: convertirImporte(foreign, line.exchange_rate, functional),
                actual: new Decimal(actual).toFixed(4),
              },
            });
          }
        }
      }
    }

    return { isValid: errors.length === 0, errors, warnings: [] };
  },
};

// Rule 7: NIF substance checks — patterns that are almost always a
// misclassification, flagged as warnings with the standard that explains why.
const nifSubstanceRule: RuleWithOptions = {
  name: 'nifSubstance',
  async validate(entry, lines, opts): Promise<RuleOutcome> {
    const warnings: string[] = [];
    const accountIds = lines.map((l) => l.account_id);
    if (accountIds.length === 0) return { isValid: true, errors: [], warnings: [] };

    const byId = await cuentasDeLaEntidad<Account>(
      'id, code, account_type',
      accountIds,
      entry.entity_id
    );
    const description = `${entry.description ?? ''}`.toLowerCase();

    for (const line of lines) {
      const account = byId.get(line.account_id);
      if (!account) continue;

      // NIF D-1: an advance from a customer is a LIABILITY until control of
      // the good/service transfers. Crediting revenue on an "anticipo" is
      // the most common revenue-recognition error in small firms.
      if (
        account.account_type === AccountType.REVENUE &&
        line.credit_amount !== null &&
        /\banticipo\b/.test(description)
      ) {
        warnings.push(
          `Line ${line.line_number}: crediting revenue "${account.code}" on an entry that ` +
          `mentions "anticipo" [${textIn(basis('customer_advance'), opts.language ?? 'es')}]`
        );
      }

      // NIF C-11: equity moves through formal acts (aportaciones, dividendos,
      // asambleas), not routine bookkeeping. A manual equity line deserves
      // a second look.
      if (account.account_type === AccountType.EQUITY || account.account_type === AccountType.CONTRA_EQUITY) {
        warnings.push(
          `Line ${line.line_number}: manual posting to equity account "${account.code}" ` +
          `[${textIn(basis('equity_act'), opts.language ?? 'es')}]`
        );
      }
    }

    return { isValid: true, errors: [], warnings };
  },
};

const ALL_RULES: RuleWithOptions[] = [
  balanceRule,
  lineAmountRule,
  accountTypeRule,
  periodStatusRule,
  accountPermissionRule,
  currencyRule,
  nifSubstanceRule,
];

export async function validateJournalEntry(
  entry: JournalEntry,
  lines: JournalEntryLine[],
  opts: ValidateOptions = {}
): Promise<JudgedEntry> {
  if (lines.length < 2) return judged([{ key: 'accounting.entry.invalid.too_few_lines' }], [], opts);

  const results = await Promise.all(
    ALL_RULES.map((rule) => rule.validate(entry, lines, opts))
  );

  const allErrors: Reason[] = [];
  const allWarnings: string[] = [];

  for (const result of results) {
    allErrors.push(...result.errors);
    allWarnings.push(...result.warnings);
  }

  return judged(allErrors, allWarnings, opts);
}

function judged(reasons: Reason[], warnings: string[], { language = 'es' }: ValidateOptions): JudgedEntry {
  return { isValid: reasons.length === 0, errors: reasons.map((reason) => published(reason, language)), warnings, reasons };
}

/** The English sentence of a refusal, with the standard it cites in `language`. */
function published(reason: Reason, language: Language): string {
  const cited = typeof reason === 'string' ? undefined : reason.lists?.basis;
  if (typeof reason === 'string' || !cited) return textIn(reason, 'en');
  const items = cited.items.map((item) => textIn(item, language));
  return textIn({ ...reason, lists: { basis: { ...cited, items } } }, 'en');
}
