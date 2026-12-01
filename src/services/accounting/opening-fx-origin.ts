import Decimal from 'decimal.js';
import { withTransaction } from '../../database/connection.js';
import type { MessageParams, TranslationKey } from '../../i18n/index.js';
import { convertirImporte, minorUnitDecimals } from '../fx/conversion.js';
import { closingRate } from './fx-revaluation.js';
import type { OpeningFinding, OpeningLine, OpeningPlan } from './opening-balance.js';

// ============================================================
// MNE-001-865 · #1078 · THE OPENING KEEPS THE ORIGIN OF A FOREIGN BALANCE
//
// NIF B-15 (the corpus of the agent, section B-15): a monetary item in another
// currency is revalued at each close, so it keeps its origin. The trial
// balance of the Anexo 24 holds the functional currency only;
// `opening-balance import --foreign-balances` says, per account, how many
// units of which currency that balance is. The
// origin goes on the account's own line of the opening entry, and the closing
// revaluation, which sums only lines that carry a currency
// (`queryForeignBalancesByAccount`), then sees the whole balance instead of
// what was booked after the cut.
//
// THE RATE follows the panel key `opening_fx_rate` (ADR-0006):
//   · `implied_by_book_value` (default): the book value ÷ the foreign amount,
//     half-up at the column's ten decimals, and checked so that the engine's
//     own conversion gives the book value back to the cent. The opening stays
//     the trial balance the client presented, to the cent.
//   · `closing_rate_at_cutoff`: the rate `closing_exchange_rate_source` reads
//     for the cut day. A book value that is not foreign × that rate means the
//     source did not revalue at its close: the load stops and names the gap,
//     because the opening posts no plug (see opening-balance.ts, rule 3).
//
// The origin of a receivable or a payable goes on each of its documents, not
// on the control account (part 2 of MNE-001-865).
// ============================================================

/** One account's balance in another currency, as `--foreign-balances` states it. */
export interface OpeningAccountOrigin {
  /** The NumCta, as the trial balance declares it. */
  account: string;
  /** ISO 4217, not the functional currency. */
  currency: string;
  /** The foreign balance, positive: it takes the side of the account's line. */
  foreignAmount: string;
}

/** The origin a line of the opening carries into the ledger's FX columns. */
export interface LineOrigin {
  currency: string;
  /** Positive, at the ledger's four decimals. */
  foreignAmount: string;
  exchangeRate: string;
}

export type OpeningFxRatePolicy = 'implied_by_book_value' | 'closing_rate_at_cutoff';

/** `closing_rate_at_cutoff` only when the key says exactly that: anything else is the default. */
export function openingFxRatePolicy(value: unknown): OpeningFxRatePolicy {
  return value === 'closing_rate_at_cutoff' ? 'closing_rate_at_cutoff' : 'implied_by_book_value';
}

/** A closing rate already read, with where it came from. */
export interface CutoffRate {
  rate: string;
  source: string;
  date: string;
}

export interface OriginContext {
  functionalCurrency: string;
  policy: OpeningFxRatePolicy;
  /** By currency; read only under `closing_rate_at_cutoff`. */
  cutoffRates: ReadonlyMap<string, CutoffRate>;
}

/** The column is DECIMAL(19,10): nine integer digits and ten decimals. */
const RATE_DECIMALS = 10;
const RATE_CEILING = new Decimal(10).pow(9);

const keyed = (rule: string, account: string, key: TranslationKey, params: MessageParams): OpeningFinding => ({
  regla: rule,
  severidad: 'bloquea',
  numCta: account,
  mensaje: `${key} ${JSON.stringify(params)}`,
  messageKey: { key, params },
});

/** The ISO code as stated, upper-cased, or null when it is not three letters. */
function isoCode(value: unknown): string | null {
  const code = typeof value === 'string' ? value.trim().toUpperCase() : '';
  return /^[A-Z]{3}$/.test(code) ? code : null;
}

/** The currencies whose closing rate the plan will need. */
export function originCurrencies(origins: readonly OpeningAccountOrigin[], functional: string): string[] {
  const codes = origins.map((o) => isoCode(o.currency)).filter((c): c is string => c !== null && c !== functional);
  return [...new Set(codes)];
}

/** The last day of the month the trial balance declares (month 13 closes December), YYYY-MM-DD. */
export function cutoffDay(year: string, month: string): string {
  const m = month === '13' ? 12 : Number(month);
  return new Date(Date.UTC(Number(year), m, 0)).toISOString().slice(0, 10);
}

/**
 * Under `closing_rate_at_cutoff`, the cut day's rate of each currency, read
 * through the revaluation's own `closingRate`, in one transaction. A missing
 * rate throws FX_RATE_MISSING, as the revaluation does: it names the rate to load.
 */
export async function readCutoffRates(
  ctx: { tenantId: string; entityId: string },
  currencies: readonly string[],
  functional: string,
  date: string
): Promise<Map<string, CutoffRate>> {
  const rates = new Map<string, CutoffRate>();
  if (currencies.length === 0) return rates;
  await withTransaction(async (client) => {
    for (const currency of currencies) {
      const r = await closingRate(client, ctx, currency, functional, date);
      rates.set(currency, { rate: r.tasa, source: r.fuente, date: r.fecha });
    }
  });
  return rates;
}

/**
 * Pure: puts each stated origin on the account's own line of the opening, and
 * names what stops it. The lines come back new; the ones without an origin
 * are the same objects.
 */
export function applyAccountOrigins(
  plan: Pick<OpeningPlan, 'lines' | 'control'>,
  origins: readonly OpeningAccountOrigin[],
  ctx: OriginContext
): { lines: OpeningLine[]; findings: OpeningFinding[] } {
  const findings: OpeningFinding[] = [];
  if (origins.length === 0) return { lines: [...plan.lines], findings };

  const controlCodes = new Set([
    ...plan.control.map((c) => c.code),
    ...plan.lines.filter((l) => l.documento !== undefined).map((l) => l.code),
  ]);
  const ownLine = new Map(plan.lines.filter((l) => l.documento === undefined).map((l) => [l.code, l]));
  const originOf = new Map<string, LineOrigin>();
  const seen = new Set<string>();
  const functionalDecimals = minorUnitDecimals(ctx.functionalCurrency);

  for (const o of origins) {
    const account = String(o.account ?? '');
    if (seen.has(account)) {
      findings.push(keyed('APE-FX-TWICE', account, 'migration.opening.fx_twice', { account }));
      continue;
    }
    seen.add(account);
    if (controlCodes.has(account)) {
      findings.push(keyed('APE-FX-CONTROL-ACCOUNT', account, 'migration.opening.fx_control_account', { account }));
      continue;
    }
    const line = ownLine.get(account);
    if (line === undefined) {
      findings.push(keyed('APE-FX-NO-BALANCE', account, 'migration.opening.fx_no_balance', { account }));
      continue;
    }
    const currency = isoCode(o.currency);
    if (currency === null || currency === ctx.functionalCurrency) {
      findings.push(
        keyed('APE-FX-CURRENCY', account, 'migration.opening.fx_currency', {
          account,
          currency: String(o.currency ?? ''),
          functional: ctx.functionalCurrency,
        })
      );
      continue;
    }
    const decimals = minorUnitDecimals(currency);
    const foreign = parsePositive(o.foreignAmount);
    if (foreign === null || foreign.decimalPlaces() > decimals) {
      findings.push(
        keyed('APE-FX-AMOUNT', account, 'migration.opening.fx_amount', {
          account,
          amount: String(o.foreignAmount ?? ''),
          currency,
          decimals,
        })
      );
      continue;
    }
    const book = new Decimal(line.debit ?? line.credit ?? '0');
    if (ctx.policy === 'closing_rate_at_cutoff') {
      const rate = ctx.cutoffRates.get(currency);
      // `readCutoffRates` reads every currency of `originCurrencies`, or throws.
      if (rate === undefined) throw new Error(`No cutoff rate was read for ${currency}.`);
      const expected = new Decimal(convertirImporte(foreign.toString(), rate.rate, ctx.functionalCurrency));
      if (!expected.equals(book)) {
        findings.push(
          keyed('APE-FX-NOT-AT-CLOSING-RATE', account, 'migration.opening.fx_not_at_closing_rate', {
            account,
            foreign: foreign.toFixed(decimals),
            currency,
            rate: rate.rate,
            source: rate.source,
            date: rate.date,
            expected: expected.toFixed(functionalDecimals),
            book: book.toFixed(functionalDecimals),
            gap: book.minus(expected).abs().toFixed(functionalDecimals),
          })
        );
        continue;
      }
      originOf.set(account, { currency, foreignAmount: foreign.toFixed(4), exchangeRate: rate.rate });
      continue;
    }
    const implied = book.dividedBy(foreign).toDecimalPlaces(RATE_DECIMALS, Decimal.ROUND_HALF_UP);
    if (
      implied.isZero() ||
      implied.gte(RATE_CEILING) ||
      !new Decimal(convertirImporte(foreign.toString(), implied.toString(), ctx.functionalCurrency)).equals(book)
    ) {
      findings.push(
        keyed('APE-FX-RATE', account, 'migration.opening.fx_rate', {
          account,
          book: book.toFixed(functionalDecimals),
          foreign: foreign.toFixed(decimals),
          currency,
        })
      );
      continue;
    }
    originOf.set(account, { currency, foreignAmount: foreign.toFixed(4), exchangeRate: implied.toString() });
  }

  const lines = plan.lines.map((l) => {
    const origin = l.documento === undefined ? originOf.get(l.code) : undefined;
    return origin === undefined ? l : { ...l, origin };
  });
  return { lines, findings };
}

function parsePositive(value: unknown): Decimal | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  try {
    const d = new Decimal(String(value).trim());
    return d.isFinite() && d.isPositive() && !d.isZero() ? d : null;
  } catch {
    return null;
  }
}
