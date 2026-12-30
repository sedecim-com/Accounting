import type pg from 'pg';
import type { BorderRegion } from '../jurisdiction/border-region.js';
import Decimal from 'decimal.js';
import { getClient } from '../../database/connection.js';
import { queryEntriesMovingAccounts, queryEntriesNetOnAccounts, type EntryNetRow } from '../reporting/report-service.js';
import { rangoDelMes, type Hallazgo } from '../sat/diot/index.js';
import {
  buildIvaWorkpaper,
  hasAmount,
  type DocumentContribution,
  type FilingRounding,
  type IvaWorkpaper,
} from './iva-workpaper.js';
import type { WithheldVatRemittance } from './withheld-vat-credit.js';
import { IVA_TOOL_BASIS, IVA_TOOL_FIRST_YEAR, toolCaptureOf, type ToolCapture } from './iva-tool-form.js';
import {
  buildProvisionalIncomeTaxWorkpaper,
  type ProvisionalIncomeTaxWorkpaper,
} from './provisional-income-tax.js';

// ============================================================
// THE FILING WORKPAPER, PART 3/3 (#308, MNE-001-060)
//
// One paper for the month that joins the two settlements already built, the
// definitive IVA (MNE-001-058) and the provisional ISR of a persona moral
// (MNE-001-059), and adds what neither carries: where each line comes from.
//
// EVERY LINE SHOWS TWO COLUMNS and where it comes from:
//   · `cents`  — the ledger's four decimals rounded to the cent: what the
//                mayor can be checked against;
//   · `whole`  — the pesos to capture, by the panel's rounding (CFF art. 20);
//   · `source` — the documents and journal entries behind it, by kind.
//
// THE FIGURES ARE NOT RECOMPUTED HERE. The two builders own the arithmetic, the
// selection of documents and the rounding; this module only reads their result
// and looks the entries up.
//
// THE TRACE OF A LINE IS ITS OWN, NOT ITS ROLE ACCOUNT'S. The ledger holds one
// IVA line per document, so the entries that move iva_trasladado are the
// entries of EVERY rate: listing them under the 16 % line would show the 8 %
// invoice there, and a 0 %, exempt or "no objeto" document (which posts no IVA
// line at all) would appear under none of its own lines. The IVA builder
// therefore hands over what each DOCUMENT contributed, with the entries of its
// cash event (the invoice's entry for a PUE, the payments' for a PPD), and a
// line `<side>.<rate>.<base|iva>` lists the documents whose box for that rate
// and field is not zero. The role-account movement stays, apart, as the
// section's `ledgerTieOut`: the month's entries the settlement is tied out
// against, not the trace of any one line.
//
// The ISR lines trace the entries the builder itself counted (the withheld ISR
// ignores the opening balance and the entries that apply a withholding), and
// the revenue accounts before the zero-net filter. A captured line says
// `captured`; a derived one says `derived` and points, by `ref`, to the
// section's `inputs` that explain it (coefficient, losses, rate, proration…).
// The prior balance in favour says `filed_returns` and lists, by acknowledgement,
// the earlier returns whose balances it credits (MNE-001-386); a person's
// override of it says `captured`, and its reason is in the input. The ISR's
// provisional payments already made do the same with the earlier provisional
// ISR returns of the year and the payment each determined (MNE-001-912).
//
// FROM 2024 THE IVA TOOL CAPTURES THE VALUE OF THE ACTS (MNE-001-631,
// `iva-tool-form.ts`): the lines a person types into it carry `capture`, apart
// from their source; the IVA lines by rate stay the ledger's, and each taxed
// rate gains a `<side>.<box>.check` line right after its IVA line, which never
// enters the result.
//
// Nothing is filed: a person reviews this paper and declares.
// ============================================================

export type FilingForm = 'iva' | 'isr';

export interface TraceEntry {
  entryId: string;
  entryNumber: string;
  entryDate: string;
  sourceType: string | null;
  description: string | null;
  /** What the entry nets to on the accounts listed beside it, debit positive, four decimals. */
  net: string;
}

/** One document's share of a line, with the entries of its cash event. */
export interface TraceDocument {
  documentId: string;
  documentNumber: string;
  documentKind: 'invoice' | 'bill' | 'receipt' | 'credit_note' | 'bank_fee' | 'asset_sale';
  /** The document's own amount in this line, four decimals. */
  amount: string;
  entries: TraceEntry[];
}

export interface LineSource {
  /**
   * documents: the documents (and their entries) that make the line up.
   * accounts: the entries that move the listed accounts.
   * captured: a person gave it. derived: arithmetic on other lines or inputs.
   * filed_returns: the earlier returns whose balances it credits (MNE-001-386), or
   * whose provisional payments it subtracts (MNE-001-912).
   */
  kind: 'documents' | 'accounts' | 'captured' | 'derived' | 'filed_returns';
  /** Role or account codes whose movement `net` is measured on. */
  accounts: string[];
  /** Every entry behind the line, each once. */
  entries: TraceEntry[];
  documents?: TraceDocument[];
  /** filed_returns: each earlier return credited or subtracted here, by its acknowledgement, and how much. */
  returns?: Array<{ acknowledgementNumber: string; period: string; amount: string }>;
  /** The key of the section `inputs` that explains a captured or derived line. */
  ref?: string;
}

export interface TracedLine {
  key: string;
  cents: string;
  whole: string;
  /** Lines at 8 % with an amount: the border region the entity declared, when it applies in the month (MNE-001-1201). */
  region?: BorderRegion;
  source: LineSource;
  /**
   * MNE-001-631 · From 2024, what a person captures in the SAT's IVA tool for this line: its own figure
   * (`value`), or the proportion that derives it (`proportion`, in `inputs.proration.factor`). Absent otherwise.
   */
  capture?: ToolCapture;
  /** MNE-001-631 · A check line: the ledger's line it is compared with, and the check minus that line, in whole MXN. */
  check?: { against: string; difference: string };
}

/** What a settlement rests on besides the ledger: a captured datum, a rate, a method. */
export type SectionInput = Record<string, string | number | boolean | null>;

export interface FormSection {
  form: FilingForm;
  rounding: { key: string; value: FilingRounding; defined: boolean };
  /** Null while a blocking finding stands: the paper then settles nothing. */
  resultCents: string | null;
  resultWhole: string | null;
  lines: TracedLine[];
  /** The data behind the captured and derived lines, each with its source document. */
  inputs: Record<string, SectionInput>;
  /** The month's entries on each IVA role account: the tie-out, not the trace of a line. */
  ledgerTieOut: Array<{ role: string; accounts: string[]; entries: TraceEntry[] }>;
  blockedBy: string[];
  findings: Hallazgo[];
}

export interface FilingWorkpaper {
  period: { year: number; month: number; from: string; through: string };
  /** Nothing here is filed: the paper says so itself, whatever reads it. */
  filed: false;
  sections: FormSection[];
}

export interface FilingWorkpaperOptions {
  tenantId: string;
  entityId: string;
  year: number;
  month: number;
  forms: readonly FilingForm[];
  /** Captured by a person: see the ISR workpaper. */
  ptuPaidInYear?: string;
  /** A person's provisional payments already made instead of the filed returns', with its reason: see the ISR workpaper. */
  priorProvisionalPayments?: string;
  priorProvisionalReason?: string;
  /** A person's prior balance in favour instead of the filed returns', with its reason: see the IVA workpaper. */
  priorBalanceInFavor?: string;
  priorBalanceReason?: string;
  /** The remittance of the IVA withheld in the month before, stated by a person: see the IVA workpaper (MNE-001-909). */
  withheldVatRemittances?: readonly WithheldVatRemittance[];
  client?: pg.PoolClient;
}

type DocumentField = 'base' | 'iva' | 'withheld';

/** Where a line's trace comes from, by its key. */
export type SourceRule =
  | { documents: { side: 'charged' | 'creditable'; box: string; field: DocumentField } }
  | { withheldOnPayment: 'paid' | 'toRemit' }
  | { revenue: true }
  | { filedReturns: true }
  | { withheldRemittance: true }
  | { withheldIsr: true }
  | { kind: 'captured' | 'derived'; ref?: string };

const BOX_KEY = /^(charged|creditable)\.(tasa16|tasa8|tasa0|exento|otras:.+)\.(base|iva)$/;

/** The rule of an IVA line. Total over the line keys: an unknown key is derived, never silent. */
export function ivaSourceRule(key: string): SourceRule {
  const box = BOX_KEY.exec(key);
  if (box) {
    return { documents: { side: box[1] as 'charged' | 'creditable', box: box[2], field: box[3] as DocumentField } };
  }
  switch (key) {
    case 'charged.no_objeto.base': return { documents: { side: 'charged', box: 'no_objeto', field: 'base' } };
    case 'withheld_by_customers': return { documents: { side: 'charged', box: 'withheld', field: 'withheld' } };
    case 'withheld_paid_in_month': return { withheldOnPayment: 'paid' };
    case 'withheld_to_remit': return { withheldOnPayment: 'toRemit' };
    case 'prior_balance_in_favor': return { filedReturns: true };
    case 'creditable.prorated': return { kind: 'derived', ref: 'proration' };
    case 'creditable.withheld_awaiting_remittance': return { kind: 'derived', ref: 'withheld_vat' };
    case 'creditable.withheld_remitted': return { withheldRemittance: true };
    default: return { kind: 'derived' };
  }
}

const ISR_RULES: Record<string, SourceRule> = {
  nominal_income: { revenue: true },
  estimated_profit: { kind: 'derived', ref: 'coefficient' },
  ptu_deducted: { kind: 'derived', ref: 'ptu_paid' },
  pending_losses_applied: { kind: 'derived', ref: 'losses' },
  tax_caused: { kind: 'derived', ref: 'rate' },
  prior_provisional_payments: { filedReturns: true },
  withheld_income_tax: { withheldIsr: true },
};

export function isrSourceRule(key: string): SourceRule {
  return ISR_RULES[key] ?? { kind: 'derived' };
}

async function accountIdsOf(client: pg.PoolClient, tenantId: string, entityId: string, roles: string[]): Promise<string[]> {
  const { rows } = await client.query<{ account_id: string }>(
    `SELECT DISTINCT account_id FROM account_roles WHERE tenant_id = $1 AND entity_id = $2 AND role = ANY($3::text[])`,
    [tenantId, entityId, roles]
  );
  return rows.map((r) => r.account_id);
}

const toTrace = (r: EntryNetRow): TraceEntry => ({
  entryId: r.id,
  entryNumber: r.entry_number,
  entryDate: r.entry_date,
  sourceType: r.source_type,
  description: r.description,
  net: new Decimal(r.net).toFixed(4),
});

/**
 * The posted entries that move the accounts between two dates, closing entries
 * aside. The ledger side of the paper: the tie-out and the revenue trace.
 * NOTE: journal_entries carries no tenant column; the entity is the boundary,
 * and every builder checks the entity belongs to the tenant before this runs.
 * The sum is the report layer's (MNE-001-622), read on the paper's client.
 */
export async function entriesMoving(
  client: pg.PoolClient,
  entityId: string,
  accountIds: readonly string[],
  from: string,
  through: string
): Promise<TraceEntry[]> {
  if (accountIds.length === 0) return [];
  return (await queryEntriesMovingAccounts(entityId, accountIds, from, through, client)).map(toTrace);
}

/**
 * Entries by id, each with what it nets to on `accountIds`. The ids come from a builder's own decision.
 * The sum is the report layer's (MNE-001-622), read on the paper's client.
 */
export async function entriesByIds(
  client: pg.PoolClient,
  entityId: string,
  entryIds: readonly string[],
  accountIds: readonly string[]
): Promise<TraceEntry[]> {
  if (entryIds.length === 0) return [];
  return (await queryEntriesNetOnAccounts(entityId, entryIds, accountIds, client)).map(toTrace);
}

const distinctEntries = (lists: TraceEntry[][]): TraceEntry[] => {
  const seen = new Map<string, TraceEntry>();
  for (const e of lists.flat()) if (!seen.has(e.entryId)) seen.set(e.entryId, e);
  return [...seen.values()].sort((a, b) => a.entryDate.localeCompare(b.entryDate) || a.entryNumber.localeCompare(b.entryNumber));
};

/** The amount one document put into a box of the paper, or zero. */
export function contributionAmount(c: DocumentContribution, box: string, field: DocumentField): string {
  if (field === 'withheld') return c.withheld.amount;
  if (box === 'no_objeto') return c.notSubject;
  if (box.startsWith('otras:')) {
    return c.breakdown.otras.find((o) => o.etiqueta === box.slice('otras:'.length))?.[field] ?? '0.0000';
  }
  return c.breakdown[box as 'tasa16' | 'tasa8' | 'tasa0' | 'exento'][field];
}

const ROLE_OF_SIDE = { charged: 'iva_trasladado', creditable: 'iva_acreditable' } as const;
const IVA_ROLES = ['iva_trasladado', 'iva_acreditable', 'iva_retenido_a_favor', 'iva_retenido_por_pagar'];

async function ivaSection(client: pg.PoolClient, o: FilingWorkpaperOptions, wp: IvaWorkpaper): Promise<FormSection> {
  const { period } = wp;
  const accountsOf = new Map<string, string[]>();
  const accountsFor = async (role: string): Promise<string[]> => {
    if (!accountsOf.has(role)) accountsOf.set(role, await accountIdsOf(client, o.tenantId, o.entityId, [role]));
    return accountsOf.get(role) as string[];
  };

  const lines: TracedLine[] = [];
  for (const l of wp.settlement?.lines ?? []) {
    const rule = ivaSourceRule(l.key);
    let source: LineSource;
    if ('documents' in rule) {
      const { side, box, field } = rule.documents;
      const role = field === 'withheld' ? 'iva_retenido_a_favor' : ROLE_OF_SIDE[side];
      const accountIds = await accountsFor(role);
      const documents: TraceDocument[] = [];
      for (const c of wp.contributions[side]) {
        const amount = contributionAmount(c, box, field);
        if (new Decimal(amount).isZero()) continue;
        const ids = field === 'withheld' ? (c.withheld.entryId ? [c.withheld.entryId] : []) : c.entryIds;
        documents.push({
          documentId: c.documentId, documentNumber: c.documentNumber, documentKind: c.documentKind, amount,
          entries: await entriesByIds(client, o.entityId, ids, accountIds),
        });
      }
      source = { kind: 'documents', accounts: [role], entries: distinctEntries(documents.map((d) => d.entries)), documents };
    } else if ('withheldOnPayment' in rule) {
      // MNE-001-910 · Each bill with the entries that paid it and its own, the one that credited the account.
      const role = 'iva_retenido_por_pagar';
      const accountIds = await accountsFor(role);
      const documents: TraceDocument[] = [];
      for (const d of wp.withheldOnPayment) {
        const amount = d[rule.withheldOnPayment];
        if (new Decimal(amount).isZero()) continue;
        documents.push({
          documentId: d.documentId, documentNumber: d.documentNumber, documentKind: 'bill', amount,
          entries: await entriesByIds(client, o.entityId, d.entryIds, accountIds),
        });
      }
      source = { kind: 'documents', accounts: [role], entries: distinctEntries(documents.map((d) => d.entries)), documents };
    } else if ('kind' in rule) {
      source = { kind: rule.kind, accounts: [], entries: [], ...(rule.ref ? { ref: rule.ref } : {}) };
    } else if ('withheldRemittance' in rule) {
      // MNE-001-909 · Traced to the return the record holds, or to what a person stated.
      const recorded = wp.withheldVat.credited.filter((c) => c.origin === 'filed_returns');
      source = recorded.length === 0
        ? { kind: 'captured', accounts: [], entries: [], ref: 'withheld_vat' }
        : {
            kind: 'filed_returns', accounts: [], entries: [], ref: 'withheld_vat',
            returns: recorded.map((c) => ({ acknowledgementNumber: c.acknowledgement, period: c.period, amount: c.amount })),
          };
    } else if ('filedReturns' in rule) {
      const pb = wp.priorBalance;
      source = pb.origin === 'override'
        ? { kind: 'captured', accounts: [], entries: [], ref: 'prior_balance_in_favor' }
        : {
            kind: 'filed_returns', accounts: [], entries: [], ref: 'prior_balance_in_favor',
            returns: pb.balances.filter((b) => new Decimal(b.creditedHere).greaterThan(0))
              .map((b) => ({ acknowledgementNumber: b.acknowledgementNumber, period: b.period, amount: b.creditedHere })),
          };
    } else {
      source = { kind: 'derived', accounts: [], entries: [] };
    }
    const at8 = /^(charged|creditable)\.tasa8\./.exec(l.key)?.[1] as 'charged' | 'creditable' | undefined;
    const region = at8 && hasAmount(wp.figures[at8].tasa8) ? wp.borderRegion.ofMonth : null;
    const underRegion = region ? { region } : {};
    const capture = wp.toolForm.capturesValues ? toolCaptureOf(l.key) : null;
    lines.push({ key: l.key, cents: l.cents, whole: l.whole, ...underRegion, source, ...(capture ? { capture } : {}) });
    for (const c of wp.toolForm.checks.filter((x) => x.against === l.key)) {
      lines.push({
        key: c.key, cents: c.cents, whole: c.whole, ...underRegion,
        source: { kind: 'derived', accounts: [], entries: [], ref: 'tool_form' },
        check: { against: c.against, difference: c.difference },
      });
    }
  }

  const ledgerTieOut: FormSection['ledgerTieOut'] = [];
  if (wp.settlement) {
    for (const role of IVA_ROLES) {
      const entries = await entriesMoving(client, o.entityId, await accountsFor(role), period.desde, period.hasta);
      ledgerTieOut.push({ role, accounts: [role], entries });
    }
  }

  const pr = wp.figures.proration;
  const inputs: Record<string, SectionInput> = {
    prior_balance_in_favor: {
      value: wp.figures.priorBalanceInFavor,
      origin: wp.priorBalance.origin,
      reason: wp.priorBalance.reason,
      proposed: wp.priorBalance.proposed,
      available: wp.priorBalance.available,
      cap: wp.priorBalance.cap,
      rule: 'LIVA art. 6: credited only against the tax payable, oldest balance first',
    },
    proration: {
      policy: wp.proration.key,
      method: wp.proration.value,
      policyDefined: wp.proration.defined,
      applied: pr !== null,
      referenceFrom: pr?.reference.desde ?? null,
      referenceThrough: pr?.reference.hasta ?? null,
      taxedActs: pr?.taxedActs ?? null,
      totalActs: pr?.totalActs ?? null,
      factor: pr?.factor ?? null,
      ivaPaid: pr?.paid ?? null,
      creditable: pr?.creditable ?? null,
      // MNE-001-631 · the factor overwrites the tool's suggested proportion (FAQ, Q12).
      capturedInTool: pr !== null && wp.toolForm.capturesValues,
    },
    tool_form: {
      capturesValues: wp.toolForm.capturesValues,
      firstPeriod: `${IVA_TOOL_FIRST_YEAR}-01`,
      basis: IVA_TOOL_BASIS,
      checkRule: 'the base in whole pesos times the rate, adjusted 1–50 cents down and 51–99 up: an assumption ' +
        'about the tool, which CFF art. 20 sets only for the amount paid; the settlement keeps the ledger\'s figures',
    },
    // MNE-001-1201 · Only with something at 8 %: the paper of an entity outside the border says nothing of it.
    ...(hasAmount(wp.figures.charged.tasa8) || hasAmount(wp.figures.creditable.tasa8) ? { border_region: {
      region: wp.borderRegion.ofMonth,
      declared: wp.borderRegion.declared?.region ?? null,
      declaredFrom: wp.borderRegion.declared?.from ?? null,
      rule: 'Border decrees, DOF 31-12-2018 and 30-12-2020: a credit of 50 % of the LIVA art. 1 rate',
    } } : {}),
    // MNE-001-909 · What the paper did with the IVA withheld to vendors.
    withheld_vat: {
      policy: wp.withheldVat.key,
      value: wp.withheldVat.value,
      policyDefined: wp.withheldVat.defined,
      awaitingRemittance: wp.withheldVat.awaitingRemittance,
      credited: wp.withheldVat.credited.map((c) => `${c.period}:${c.acknowledgement}=${c.amount}`).join(' ') || null,
      notCredited: wp.withheldVat.notCredited.map((n) => `${n.period}=${n.amount}`).join(' ') || null,
      // A recorded remittance is a person's too, but it was kept once, with its amounts, and caps the credit.
      ...(wp.withheldVat.credited.some((c) => c.origin === 'filed_returns')
        ? { capturedBy: 'the record of filed returns (filing record --form withholdings)', remitted: wp.withheldVat.credited[0].remitted, checkedBySystem: true }
        : { capturedBy: 'a person (--withheld-vat-remitted)', checkedBySystem: false }),
      rule: 'LIVA art. 5o. fr. IV: credited in the monthly return after the one that remitted it',
    },
  };
  return {
    form: 'iva',
    rounding: wp.rounding,
    resultCents: wp.settlement?.resultCents ?? null,
    resultWhole: wp.settlement?.resultWhole ?? null,
    lines,
    inputs,
    ledgerTieOut,
    blockedBy: wp.blockedBy,
    findings: wp.findings,
  };
}

async function isrSection(
  client: pg.PoolClient,
  o: FilingWorkpaperOptions,
  wp: ProvisionalIncomeTaxWorkpaper
): Promise<FormSection> {
  const { from, through } = wp.period;
  // MNE-001-914 · the advances the nominal income adds trace to their receipts' own entries, not to every 2150 line.
  const advances = wp.customerAdvances;
  const revenueEntries = await entriesMoving(client, o.entityId, wp.incomeTraceAccounts.map((a) => a.id), from, through);
  const revenue = {
    accounts: [...wp.incomeTraceAccounts.map((a) => a.code), ...advances.accounts.map((a) => a.code)],
    entries: advances.entryIds.length === 0
      ? revenueEntries
      : distinctEntries([revenueEntries, await entriesByIds(client, o.entityId, advances.entryIds, advances.accountIds)]),
  };
  const withheldIds = await accountIdsOf(client, o.tenantId, o.entityId, ['isr_retenido_a_favor']);
  const withheld = {
    accounts: ['isr_retenido_a_favor'],
    entries: await entriesByIds(client, o.entityId, wp.withholdingEntryIds, withheldIds),
  };
  const pp = wp.priorProvisional;
  const lines: TracedLine[] = (wp.settlement?.lines ?? []).map((l) => {
    const rule = isrSourceRule(l.key);
    const source: LineSource =
      'revenue' in rule ? { kind: 'accounts', ...revenue }
      : 'withheldIsr' in rule ? { kind: 'accounts', ...withheld }
      : 'filedReturns' in rule
        ? pp.origin === 'override'
          ? { kind: 'captured', accounts: [], entries: [], ref: 'prior_provisional' }
          : { kind: 'filed_returns', accounts: [], entries: [], ref: 'prior_provisional', returns: pp.returns }
      : 'kind' in rule ? { kind: rule.kind, accounts: [], entries: [], ...(rule.ref ? { ref: rule.ref } : {}) }
      : { kind: 'derived', accounts: [], entries: [] };
    return { key: l.key, cents: l.cents, whole: l.whole, source };
  });
  const c = wp.coefficient;
  const loss = wp.losses;
  const dc = wp.deductionControl;
  const inputs: Record<string, SectionInput> = {
    ptu_paid: {
      // #1507 · null when nobody captured it: never printed as a 0.0000 nobody said.
      value: o.ptuPaidInYear === undefined ? null : new Decimal(o.ptuPaidInYear).toFixed(4),
      capturedBy: 'a person (--ptu-paid)',
      eighthsElapsed: Math.max(wp.period.month - 4, 0),
      deductible: wp.figures.ptuDeductible,
      rule: 'LISR art. 14 fr. II: the PTU paid, in equal eighths from May',
    },
    prior_provisional: {
      value: wp.figures.priorProvisionalPayments,
      origin: pp.origin,
      reason: pp.reason,
      proposed: pp.proposed,
      rule: 'LISR art. 14 fr. III: the provisional payments of the same year made before, as each return determined them',
    },
    ...(c ? { coefficient: {
      value: c.value, sourceFiscalYear: c.sourceFiscalYear, sourceFiledOn: c.sourceFiledOn, sourceDocument: c.sourceDocument,
    } } : {}),
    ...(loss ? { losses: {
      value: loss.value, sourceFiscalYear: loss.sourceFiscalYear, sourceFiledOn: loss.sourceFiledOn,
      sourceDocument: loss.sourceDocument, updatedThrough: loss.updatedThrough, updatedTo: loss.updatedTo,
      factor: loss.factor, applied: wp.figures.pendingLosses,
      // CONTRACT: MNE-001-921 · only when captured by year of origin: each loss alive with its own factor, the oldest first.
      ...(loss.byOrigin ? { byOrigin: loss.byOrigin
        .map((l) => `${l.lossYear}:${l.value}x${l.factor}(${l.updatedThrough}..${l.updatedTo})=${new Decimal(l.updated).toFixed(4)}`)
        .join(' ') || null } : {}),
    } } : {}),
    ...(wp.rate ? { rate: { value: wp.rate.value, effectiveFrom: wp.rate.effectiveFrom, sourceUrl: wp.rate.sourceUrl } } : {}),
    customer_advances: {
      policy: advances.key,
      value: advances.value,
      policyDefined: advances.defined,
      added: advances.accounts.reduce((acc, a) => acc.plus(a.amount), new Decimal(0)).toFixed(4),
      accounts: advances.accounts.map((a) => `${a.code}=${a.amount}`).join(' ') || null,
      rule: 'LISR art. 17 fr. I c): an advance is income when collected; added at the base of the receipts recorded with their IVA treatment',
    },
    ...(dc ? { deduction_control: {
      exclusion: dc.exclusion,
      incomeThreshold: dc.incomeThreshold,
      decreeReturnYear: dc.decree2027?.returnYear ?? null,
      accumulableIncome: dc.decree2027?.accumulableIncome ?? null,
      authorizedDeductions: dc.decree2027?.authorizedDeductions ?? null,
      testShare: dc.decree2027?.testShare ?? null,
      coefficientFactor: dc.decree2027?.coefficientFactor ?? null,
      art78DReturnYear: dc.art78D?.returnYear ?? null,
      art78DAccumulableIncome: dc.art78D?.accumulableIncome ?? null,
      lossShare: dc.lossShare,
      rule: 'LISR art. 78-D; decree of DOF 13-11-2026, Artículo Segundo fr. I; art. 78-E by isr_deduction_control_exclusion',
    } } : {}),
    // MNE-001-1045 · the nominal income line carries this beside its accounts.
    ...(wp.assetSaleSchedules.length > 0 ? { asset_sale_fiscal_gain: {
      value: wp.assetSaleFiscalGain,
      schedules: wp.assetSaleSchedules
        .map((x) => `${x.assetNumber}:${x.originalInvestment}-${x.deducted}=${x.pending}` +
          `${x.factor === null && !x.blocked ? '' : `x${x.factor ?? '?'}=${x.updated ?? '?'}`};${x.proceeds}-${x.updated ?? '?'}=${x.result ?? x.blocked}`)
        .join(' '),
      rule: 'LISR arts. 18 fr. IV and 31: price less the pending deduction updated by INPC, not updated when the investment is partially deductible; gains only, a loss waits for the annual return',
    } } : {}),
  };
  return {
    form: 'isr',
    rounding: wp.rounding,
    resultCents: wp.settlement?.resultCents ?? null,
    resultWhole: wp.settlement?.resultWhole ?? null,
    lines,
    inputs,
    ledgerTieOut: [],
    blockedBy: wp.blockedBy,
    findings: wp.findings,
  };
}

export async function generateFilingWorkpaper(opts: FilingWorkpaperOptions): Promise<FilingWorkpaper> {
  const { tenantId, entityId, year, month } = opts;
  const run = async (client: pg.PoolClient): Promise<FilingWorkpaper> => {
    const range = rangoDelMes(year, month);
    const sections: FormSection[] = [];
    for (const form of opts.forms) {
      sections.push(
        form === 'iva'
          ? await ivaSection(client, opts, await buildIvaWorkpaper({
              tenantId, entityId, year, month, client,
              priorBalanceInFavor: opts.priorBalanceInFavor, priorBalanceReason: opts.priorBalanceReason,
              withheldVatRemittances: opts.withheldVatRemittances,
            }))
          : await isrSection(
              client,
              opts,
              await buildProvisionalIncomeTaxWorkpaper({
                tenantId, entityId, year, month, client,
                ptuPaidInYear: opts.ptuPaidInYear,
                priorProvisionalPayments: opts.priorProvisionalPayments, priorProvisionalReason: opts.priorProvisionalReason,
              })
            )
      );
    }
    return { period: { year, month, from: range.desde, through: range.hasta }, filed: false, sections };
  };
  return opts.client ? run(opts.client) : inReadOnlySnapshot(tenantId, run);
}

/**
 * One snapshot for the builders and the trace, and no write possible: the
 * level travels in the BEGIN, so this cannot go through `withTransaction`
 * (it opens with a bare BEGIN and sets the tenant first). The tenant is set
 * the same way connection.ts does: set_config, local to the transaction.
 */
export async function inReadOnlySnapshot<T>(tenantId: string, run: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await getClient();
  try {
    await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query('SELECT set_config($1, $2, true)', ['app.current_tenant', tenantId]);
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
