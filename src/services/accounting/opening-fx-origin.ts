import Decimal from 'decimal.js';
import { withTransaction } from '../../database/connection.js';
import type { MessageParams, TranslationKey } from '../../i18n/index.js';
import { convertirImporte, minorUnitDecimals } from '../fx/conversion.js';
import { closingRate } from './fx-revaluation.js';
import type { OpeningDocument, OpeningFinding, OpeningLine, OpeningPlan } from './opening-balance.js';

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
// on the control account (part 2): an open document of `--subledger` says
// `currency` and `foreignAmount` beside its book value, its line takes
// the origin at the same key's rate (`applyDocumentOrigins`), and the invoice
// or the bill is born in that currency at that rate (ar/opening-invoices.ts,
// ap/opening-bills.ts), so `ar reconcile` and `ap reconcile` weigh it at the
// book value of its line and the revaluation sees its foreign balance.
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

/** The currencies whose closing rate the plan will need: of the accounts' origins and of the documents. */
export function originCurrencies(origins: readonly { currency?: unknown }[], functional: string): string[] {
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
    const r = resolveOrigin(account, account, o.currency, o.foreignAmount, bookOf(line), ctx);
    if ('finding' in r) findings.push(r.finding);
    else originOf.set(account, r.origin);
  }

  const lines = plan.lines.map((l) => {
    const origin = l.documento === undefined ? originOf.get(l.code) : undefined;
    return origin === undefined ? l : { ...l, origin };
  });
  return { lines, findings };
}

/**
 * Pure: puts the origin a receivable or payable document states on its own
 * line of the opening, at the rate of the same key. A document in the
 * functional currency, or that states none, keeps its line as it is. A
 * document in another currency that does not say its amount in it stops the
 * load: its book value alone would be a foreign balance without an origin, the one
 * the closing revaluation cannot see.
 */
export function applyDocumentOrigins(
  lines: readonly OpeningLine[],
  ctx: OriginContext
): { lines: OpeningLine[]; findings: OpeningFinding[] } {
  const findings: OpeningFinding[] = [];
  const out = lines.map((l) => {
    const d = l.documento;
    if (d === undefined || !statesOrigin(d, ctx.functionalCurrency)) return l;
    const label = `${l.code} · ${d.documento}`;
    const currency = isoCode(d.currency);
    if (currency !== null && (d.foreignAmount === undefined || String(d.foreignAmount).trim() === '')) {
      findings.push(
        keyed('APE-FX-AMOUNT', l.code, 'migration.opening.fx_document_without_amount', {
          document: label,
          currency,
          book: bookOf(l).toFixed(minorUnitDecimals(ctx.functionalCurrency)),
        })
      );
      return l;
    }
    const r = resolveOrigin(l.code, label, d.currency, d.foreignAmount, bookOf(l), ctx);
    if ('finding' in r) {
      findings.push(r.finding);
      return l;
    }
    return { ...l, origin: r.origin };
  });
  return { lines: out, findings };
}

/** A document states an origin when it names a currency other than the functional one, or a foreign amount. */
export function statesOrigin(d: OpeningDocument, functional: string): boolean {
  const currency = typeof d.currency === 'string' ? d.currency.trim().toUpperCase() : '';
  return (currency !== '' && currency !== functional) || d.foreignAmount !== undefined;
}

/** The book value of a line, whatever its side. */
const bookOf = (l: OpeningLine): Decimal => new Decimal(l.debit ?? l.credit ?? '0');

/**
 * One stated origin, checked against the book value of its line at the rate the
 * key says: the origin the line carries, or the refusal that stops the load.
 * `label` names it: the account, or the account and its document.
 */
function resolveOrigin(
  account: string,
  label: string,
  currencyStated: string | undefined,
  amountStated: string | undefined,
  book: Decimal,
  ctx: OriginContext
): { origin: LineOrigin } | { finding: OpeningFinding } {
  const functionalDecimals = minorUnitDecimals(ctx.functionalCurrency);
  const currency = isoCode(currencyStated);
  if (currency === null || currency === ctx.functionalCurrency) {
    return {
      finding: keyed('APE-FX-CURRENCY', account, 'migration.opening.fx_currency', {
        account: label,
        currency: String(currencyStated ?? ''),
        functional: ctx.functionalCurrency,
      }),
    };
  }
  const decimals = minorUnitDecimals(currency);
  const foreign = parsePositive(amountStated);
  if (foreign === null || foreign.decimalPlaces() > decimals) {
    return {
      finding: keyed('APE-FX-AMOUNT', account, 'migration.opening.fx_amount', {
        account: label,
        amount: String(amountStated ?? ''),
        currency,
        decimals,
      }),
    };
  }
  if (ctx.policy === 'closing_rate_at_cutoff') {
    const rate = ctx.cutoffRates.get(currency);
    // `readCutoffRates` reads every currency of `originCurrencies`, or throws.
    if (rate === undefined) throw new Error(`No cutoff rate was read for ${currency}.`);
    const expected = new Decimal(convertirImporte(foreign.toString(), rate.rate, ctx.functionalCurrency));
    if (!expected.equals(book)) {
      return {
        finding: keyed('APE-FX-NOT-AT-CLOSING-RATE', account, 'migration.opening.fx_not_at_closing_rate', {
          account: label,
          foreign: foreign.toFixed(decimals),
          currency,
          rate: rate.rate,
          source: rate.source,
          date: rate.date,
          expected: expected.toFixed(functionalDecimals),
          book: book.toFixed(functionalDecimals),
          gap: book.minus(expected).abs().toFixed(functionalDecimals),
        }),
      };
    }
    return { origin: { currency, foreignAmount: foreign.toFixed(4), exchangeRate: rate.rate } };
  }
  const implied = book.dividedBy(foreign).toDecimalPlaces(RATE_DECIMALS, Decimal.ROUND_HALF_UP);
  if (
    implied.isZero() ||
    implied.gte(RATE_CEILING) ||
    !new Decimal(convertirImporte(foreign.toString(), implied.toString(), ctx.functionalCurrency)).equals(book)
  ) {
    return {
      finding: keyed('APE-FX-RATE', account, 'migration.opening.fx_rate', {
        account: label,
        book: book.toFixed(functionalDecimals),
        foreign: foreign.toFixed(decimals),
        currency,
      }),
    };
  }
  return { origin: { currency, foreignAmount: foreign.toFixed(4), exchangeRate: implied.toString() } };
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
