import type pg from 'pg';
import Decimal from 'decimal.js';
import { withTransaction } from '../../database/connection.js';
import { AccountingError, NotFoundError, ValidationError } from '../../utils/errors.js';
import { registrarAuditoria, tenantDe } from '../audit/audit-log.js';
import { CHECK_NUMBER_MAX, officialEnumeration, xsdLength } from '../sat/anexo24/official-enumerations.js';
import { moneyAccountsOf, moneyLegsOf, movementOf, takesOwnTrace, transferredLeg, type MoneyLeg, type MoneyLine } from '../sat/anexo24/traceable-entry.js';
import { assertBankCurrency, bankAccountOf } from '../accounting/ar-ap-posting.js';
import { bankAccountsOfRefunds } from '../accounting/refund-mirror.js';
import { rfcDeclarable } from '../sat/anexo24/polizas-service.js';
import { assertPayerTrace, assertRastroDePago } from './payment-service.js';

// ============================================================
// THE TRACE OF A TYPED BANK ENTRY (MNE-001-595, #612)
//
// An entry typed with `entry create` that moves the bank comes from no
// payment, so the journal file had nowhere to read its instrument from: under
// `warn` its voucher went out with no node, and the remedy it named (capture
// it as a payment) meant paying a second time. The owner chose the command over
// re-recording the purchase (route B, #612 comment 7118732138): the trace gets
// a row of its own (migration 370), written once from the evidence.
//
// WHAT IT IS NOT. It writes no figure: no entry is created, changed or
// reversed, which is why it runs in any period state, with no `--force`, as
// `payment trace record` does. The row is insert-only: a recorded trace is
// kept as recorded, and correcting it is out of scope.
//
// WHICH ENTRIES. One that is posted, is not a reversal's mirror, and moved the
// bank with no payment registered behind it (`takesOwnTrace`: typed, a charge
// or a credit found when reconciling, the refund of a credit note). It moves
// one money account, out or in, or two of ours, one out and one in: a transfer
// between own accounts (MNE-001-1285). Each bank account named must post to
// the ledger account the entry moved (`bankAccountOf`, as MNE-001-569 checks a
// payment's).
//
// WHAT THE PERSON SAYS AND WHAT THE LEDGER SAYS. The direction is the
// ledger's: flags that tell another one are refused, naming the ones that
// apply. The instrument, the other party and their RFC are the evidence's.
// PolizasPeriodo 1.3 makes Benef and RFC `required` on every payment node, and
// a typed entry has no counterparty to read them from (the owner's acceptance,
// 24 Nov). Between own accounts there is no third party, the schema still
// requires both and the SAT's texts do not say whose: they default to this
// entity's own, and a person may name others.
//
// ANOTHER CURRENCY. The node declares the amount in the currency that moved,
// with its rate. They are read from the money line
// when it keeps them; a line typed in MXN alone takes them from the person,
// and they must give the MXN of the line to the cent.
// ============================================================

export const ENTRY_TRACE_METHODS = ['transfer', 'check', 'other'] as const;
export type EntryTraceMethod = (typeof ENTRY_TRACE_METHODS)[number];

/** The c_MetPagos codes with a node of their own: a check (02) and a transfer (03) are not `other`. */
const METHODS_WITH_A_NODE = ['02', '03'];

/** The payer's account and bank, whose own capture rules are a receipt's. */
const PAYER_KEYS = ['payerAccount', 'payerBank', 'payerForeignBank'] as const;

/** What `entry trace record` takes, the bank account already resolved to its id. */
export interface EntryTraceInput {
  bankAccountId: string;
  method: EntryTraceMethod;
  checkNumber?: string | null;
  toAccount?: string | null;
  toBank?: string | null;
  toForeignBank?: string | null;
  /** The bank and account the money came from, when the entry brought money in. */
  payerAccount?: string | null;
  payerBank?: string | null;
  payerForeignBank?: string | null;
  /** Our other bank account, by id, when the entry moved money between two of ours. */
  toOwnAccountId?: string | null;
  /** The c_MetPagos code; only with `other`. */
  satMethod?: string | null;
  /** Only when the money line keeps no foreign amount: the three go together. */
  currency?: string | null;
  exchangeRate?: string | null;
  foreignAmount?: string | null;
  /** The other party. Optional between own accounts, where they default to this entity. */
  beneficiary?: string | null;
  beneficiaryRfc?: string | null;
}

/** The same, trimmed, with every absent field as null and the RFC compacted and upper-cased. */
export interface NormalizedEntryTrace {
  bankAccountId: string;
  method: EntryTraceMethod;
  checkNumber: string | null;
  toAccount: string | null;
  toBank: string | null;
  toForeignBank: string | null;
  payerAccount: string | null;
  payerBank: string | null;
  payerForeignBank: string | null;
  toOwnAccountId: string | null;
  satMethod: string | null;
  currency: string | null;
  exchangeRate: string | null;
  foreignAmount: string | null;
  beneficiary: string | null;
  beneficiaryRfc: string | null;
}

/** A field as shown and audited: an account by its last four digits, the bank account by its name. */
export interface EntryTraceField {
  column: string;
  flag: string;
  shown: string;
}

export interface EntryTraceResult {
  entryId: string;
  entryNumber: string;
  /** `unchanged`: the entry already had this very trace; nothing was written. */
  outcome: 'recorded' | 'unchanged';
  method: EntryTraceMethod;
  /** What the row holds (or, in a dry run, would hold), an account by its last four digits. */
  fields: EntryTraceField[];
  period: string;
  periodStatus: string | null;
  archivedVoucherFiles: number;
}

/** Each field, its column, its flag and the XSD's limit on it. */
const FIELDS = [
  { key: 'checkNumber', column: 'check_number', flag: '--check-number', max: CHECK_NUMBER_MAX },
  { key: 'toAccount', column: 'cuenta_destino', flag: '--to-account', max: 50 },
  { key: 'toBank', column: 'banco_destino_sat', flag: '--to-bank', max: 3 },
  { key: 'toForeignBank', column: 'banco_destino_extranjero', flag: '--to-foreign-bank', max: 150 },
  { key: 'payerAccount', column: 'payer_account', flag: '--payer-account', max: 50 },
  { key: 'payerBank', column: 'payer_bank_code', flag: '--payer-bank', max: 3 },
  { key: 'payerForeignBank', column: 'payer_foreign_bank', flag: '--payer-foreign-bank', max: 150 },
  { key: 'satMethod', column: 'sat_method_code', flag: '--sat-method', max: 2 },
  { key: 'currency', column: 'currency_code', flag: '--currency', max: 3 },
  { key: 'exchangeRate', column: 'exchange_rate', flag: '--exchange-rate', max: 20 },
  { key: 'foreignAmount', column: 'foreign_amount', flag: '--foreign-amount', max: 20 },
  { key: 'beneficiary', column: 'beneficiario', flag: '--beneficiary', max: 300 },
  { key: 'beneficiaryRfc', column: 'beneficiario_rfc', flag: '--beneficiary-rfc', max: 13 },
] as const;

/** The columns that hold a number, compared and shown without the zeros the column adds. */
const NUMBER_COLUMNS: readonly string[] = ['exchange_rate', 'foreign_amount'];
/** The columns that hold an account number: shown and audited by its last four digits. */
const ACCOUNT_COLUMNS: readonly string[] = ['cuenta_destino', 'payer_account'];

const given = (v: string | null | undefined): string | null => {
  const t = (v ?? '').trim();
  return t === '' ? null : t;
};

/** A positive decimal as typed, or a refusal that names its flag. */
function positive(value: string, flag: string, decimals: number): string {
  const ok = /^\d+(\.\d+)?$/.test(value) && new Decimal(value).isPositive() && !new Decimal(value).isZero()
    && new Decimal(value).decimalPlaces() <= decimals;
  if (!ok) throw new ValidationError({ key: 'entry.trace.not_a_number', params: { flag, value, decimals } });
  return new Decimal(value).toFixed();
}

/**
 * The checks that need no database: the method's fields, the XSD's lengths
 * and lists, the other party and their RFC, and the capture rules of a payment
 * and of a receipt (the payment service's asserts: the SAT bank list, never a
 * national and a foreign bank together, no check number on a transfer).
 */
export function normalizeEntryTrace(input: EntryTraceInput): NormalizedEntryTrace {
  if (!(ENTRY_TRACE_METHODS as readonly string[]).includes(input.method)) throw new ValidationError({ key: 'entry.trace.method' });
  const rfc = given(input.beneficiaryRfc);
  const v: NormalizedEntryTrace = {
    bankAccountId: input.bankAccountId,
    method: input.method,
    checkNumber: given(input.checkNumber),
    toAccount: given(input.toAccount),
    toBank: given(input.toBank),
    toForeignBank: given(input.toForeignBank),
    payerAccount: given(input.payerAccount),
    payerBank: given(input.payerBank),
    payerForeignBank: given(input.payerForeignBank),
    toOwnAccountId: given(input.toOwnAccountId),
    satMethod: given(input.satMethod),
    currency: given(input.currency)?.toUpperCase() ?? null,
    exchangeRate: given(input.exchangeRate),
    foreignAmount: given(input.foreignAmount),
    beneficiary: given(input.beneficiary),
    beneficiaryRfc: rfc === null ? null : rfc.toUpperCase().replace(/\s+/g, ''),
  };
  for (const f of FIELDS) {
    const length = xsdLength(v[f.key] ?? '');
    if (length > f.max) throw new ValidationError({ key: 'payment.trace.too_long', params: { flag: f.flag, max: f.max, length } });
  }
  assertMethodFields(v);
  if (v.toOwnAccountId === null && v.beneficiary === null) throw new ValidationError({ key: 'entry.trace.beneficiary_required' });
  if (v.beneficiaryRfc !== null || v.toOwnAccountId === null) {
    if (rfcDeclarable(v.beneficiaryRfc) === null) {
      throw new ValidationError({ key: 'entry.trace.rfc_invalid', params: { rfc: v.beneficiaryRfc ?? '' } });
    }
  }
  const paymentMethod = v.method === 'transfer' ? 'spei' : v.method;
  assertRastroDePago(
    { paymentMethod, checkNumber: v.checkNumber, cuentaDestino: v.toAccount, bancoDestinoSat: v.toBank, bancoDestinoExtranjero: v.toForeignBank },
    'proveedor'
  );
  assertPayerTrace(
    { paymentMethod, payerAccount: v.payerAccount, payerBankCode: v.payerBank, payerForeignBank: v.payerForeignBank }, 'cliente'
  );
  return { ...v, ...foreignFields(v) };
}

/** Each method's own fields: a transfer one side of it, a check its number, any other means its SAT code. */
function assertMethodFields(v: NormalizedEntryTrace): void {
  const destination = v.toAccount !== null || v.toBank !== null || v.toForeignBank !== null;
  const payer = PAYER_KEYS.some((k) => v[k] !== null);
  const own = v.toOwnAccountId !== null;
  if (v.satMethod !== null && v.method !== 'other') throw new ValidationError({ key: 'entry.trace.other_fields' });
  if (v.method === 'other') {
    if (v.satMethod === null || v.checkNumber !== null || destination || payer || own) throw new ValidationError({ key: 'entry.trace.other_fields' });
    if (!officialEnumeration('c_MetPagos').has(v.satMethod) || METHODS_WITH_A_NODE.includes(v.satMethod)) {
      throw new ValidationError({ key: 'entry.trace.sat_method', params: { code: v.satMethod } });
    }
    return;
  }
  if (v.method === 'check') {
    // A check of ours takes its bank and account from --bank; one received, from who drew it.
    const drawn = v.payerAccount !== null && (v.payerBank !== null || v.payerForeignBank !== null);
    if (v.checkNumber === null || destination || own || (payer && !drawn)) throw new ValidationError({ key: 'entry.trace.check_fields' });
    return;
  }
  // A transfer tells one side: where it went, who paid it, or our other account.
  const complete = own || (payer ? v.payerBank !== null || v.payerForeignBank !== null : v.toAccount !== null && (v.toBank !== null || v.toForeignBank !== null));
  if (v.checkNumber !== null || !complete || [destination, payer, own].filter(Boolean).length !== 1) {
    throw new ValidationError({ key: 'entry.trace.transfer_fields' });
  }
}

/** The currency, its rate and its amount: the three or none, off the SAT's list refused. */
function foreignFields(v: NormalizedEntryTrace): Pick<NormalizedEntryTrace, 'exchangeRate' | 'foreignAmount'> {
  const some = [v.currency, v.exchangeRate, v.foreignAmount].filter((x) => x !== null).length;
  if (some === 0) return { exchangeRate: null, foreignAmount: null };
  if (some !== 3 || v.currency === 'MXN') throw new ValidationError({ key: 'entry.trace.currency_fields' });
  if (!officialEnumeration('c_Moneda').has(v.currency ?? '')) {
    throw new ValidationError({ key: 'entry.trace.currency_off_list', params: { currency: v.currency ?? '' } });
  }
  return {
    exchangeRate: positive(v.exchangeRate ?? '', '--exchange-rate', 10),
    foreignAmount: positive(v.foreignAmount ?? '', '--foreign-amount', 2),
  };
}

/**
 * The money accounts the entry moved, by the generator's own rule
 * (`cuentasDeDinero`): the ledger accounts of the bank accounts and the one of
 * the bank role, or a refund's own money line (`moneyAccountsOf`).
 */
async function legsOf(client: pg.PoolClient, entityId: string, entryId: string, source: string | null): Promise<MoneyLeg[]> {
  const r = await client.query<MoneyLine & { today: boolean }>(
    `SELECT l.account_id::text AS account_id, a.code, l.debit_amount::text AS debit_amount, l.credit_amount::text AS credit_amount,
            l.currency_code, l.foreign_debit::text AS foreign_debit, l.foreign_credit::text AS foreign_credit,
            l.exchange_rate::text AS exchange_rate,
            l.account_id IN (SELECT gl_account_id FROM bank_accounts WHERE entity_id = $2
                             UNION SELECT account_id FROM account_roles
                                    WHERE entity_id = $2 AND role = 'banco' AND qualifier IS NULL) AS today
       FROM journal_entry_lines l
       JOIN accounts a ON a.id = l.account_id AND a.entity_id = $2
      WHERE l.journal_entry_id = $1
      ORDER BY l.line_number`,
    [entryId, entityId]
  );
  const today = new Set(r.rows.filter((l) => l.today).map((l) => l.account_id));
  return moneyLegsOf(r.rows, moneyAccountsOf({ source_type: source }, r.rows, today));
}

/** The currency, rate and amount the node declares for this leg; MXN carries none. */
function foreignOf(leg: MoneyLeg, v: NormalizedEntryTrace, number: string): { currency: string; rate: string | null; amount: string | null } {
  const national = leg.netOut.abs();
  if (leg.foreign !== null) {
    const { currency, amount, rate } = leg.foreign;
    if (v.currency !== null && (v.currency !== currency || !rate.equals(v.exchangeRate ?? 0) || !amount.equals(v.foreignAmount ?? 0))) {
      throw new ValidationError({
        key: 'entry.trace.currency_differs', params: { number, currency, amount: amount.toFixed(2), rate: rate.toFixed() },
      });
    }
    return { currency, rate: rate.toFixed(), amount: amount.toFixed() };
  }
  if (v.currency === null) return { currency: 'MXN', rate: null, amount: null };
  const stated = new Decimal(v.foreignAmount ?? 0).times(v.exchangeRate ?? 0);
  if (stated.minus(national).abs().greaterThan('0.01')) {
    throw new ValidationError({
      key: 'entry.trace.currency_not_the_entry',
      params: { number, currency: v.currency, amount: v.foreignAmount ?? '', rate: v.exchangeRate ?? '', stated: stated.toFixed(2), pesos: national.toFixed(2) },
    });
  }
  return { currency: v.currency, rate: v.exchangeRate, amount: v.foreignAmount };
}

/** The flags that tell another direction than the ledger's, or a payer's side missing. */
function assertDirection(direction: 'out' | 'in' | 'own', v: NormalizedEntryTrace, params: { number: string; moved: string }): void {
  const payer = PAYER_KEYS.some((k) => v[k] !== null);
  if (direction === 'own') {
    if (v.toOwnAccountId === null) throw new ValidationError({ key: 'entry.trace.between_own', params });
    return;
  }
  if (v.toOwnAccountId !== null) throw new ValidationError({ key: 'entry.trace.one_account', params });
  if (v.method === 'other') return;
  if (direction === 'in' && !payer) throw new ValidationError({ key: 'entry.trace.money_in', params });
  if (direction === 'out' && payer) throw new ValidationError({ key: 'entry.trace.money_out', params });
}

type Stored = Record<(typeof FIELDS)[number]['column'], string | null>
  & { method: string; direction: string; bank_account_id: string; to_bank_account_id: string | null };

/**
 * Records the trace of a posted entry that moved the bank with no payment
 * registered behind it, from the evidence. The same trace again is reported
 * unchanged; another one is refused. A dry run decides every refusal and
 * writes nothing.
 */
export async function recordEntryTrace(
  entityId: string,
  entryRef: string,
  input: EntryTraceInput,
  reason: string,
  userId: string,
  opts: { dryRun?: boolean; client?: pg.PoolClient } = {}
): Promise<EntryTraceResult> {
  const v = normalizeEntryTrace(input);
  if (reason.trim() === '' && opts.dryRun !== true) throw new ValidationError({ key: 'entry.trace.reason_required' });

  const run = async (client: pg.PoolClient): Promise<EntryTraceResult> => {
    // The lock serialises two records of one entry; the UNIQUE backs it.
    const entry = (await client.query<{
      id: string; entry_number: string; entry_date: string; status: string; source_type: string | null; mirror: boolean; period_status: string | null;
    }>(
      `SELECT je.id, je.entry_number, je.entry_date::text AS entry_date, je.status, je.source_type,
              (je.is_reversal OR je.reverses_entry_id IS NOT NULL) AS mirror, fp.status AS period_status
         FROM journal_entries je LEFT JOIN fiscal_periods fp ON fp.id = je.fiscal_period_id
        WHERE je.id = $1 AND je.entity_id = $2 FOR UPDATE OF je`,
      [entryRef, entityId]
    )).rows[0];
    if (entry === undefined) throw new NotFoundError('Journal Entry', entryRef);
    // PostgreSQL reads one UUID in several spellings, and what is looked up by it below holds the row's.
    const entryId = entry.id;
    const number = entry.entry_number;
    if (entry.status !== 'posted') throw new ValidationError({ key: 'entry.trace.not_posted', params: { number, status: entry.status } });
    if (entry.mirror) throw new ValidationError({ key: 'entry.trace.mirror', params: { number } });
    if (!takesOwnTrace(entry.source_type, entry.mirror) && entry.source_type !== null) {
      throw new ValidationError({ key: 'entry.trace.has_source', params: { number, source: entry.source_type } });
    }

    const legs = await legsOf(client, entityId, entryId, entry.source_type);
    const movement = movementOf(legs);
    if (movement.direction === null) {
      throw new ValidationError({
        key: `entry.trace.${movement.why}`, params: { number, accounts: legs.map((m) => m.code).join(', ') },
      });
    }
    const { direction } = movement;
    // The money account `--bank` names: the one the money left or, when it only came in, entered.
    const [near, far] = movement.direction === 'own' ? [movement.from, movement.to] : [movement.leg, null];
    assertDirection(direction, v, { number, moved: far === null ? near.code : `${near.code}, ${far.code}` });

    // CONTRACT (MNE-001-1251): another bank account can inherit the ledger account a refund moved, so the ledger alone does not tell which of them moved the money:
    // its audit row does, whatever each one is linked to now, so any other is refused naming that one before the ledger is looked at.
    const refunded = (await bankAccountsOfRefunds(client, entityId, [entryId])).get(entryId);
    /** One of our bank accounts, checked against the ledger account the entry moved on that side. */
    const ours = async (id: string, moved: MoneyLeg) => {
      const account = (await client.query<{ id: string; account_name: string }>(
        'SELECT id, account_name FROM bank_accounts WHERE id = $1 AND entity_id = $2', [id, entityId]
      )).rows[0];
      if (account === undefined) throw new NotFoundError('Bank Account', id);
      if (refunded !== undefined && refunded.id !== account.id) {
        throw new ValidationError({
          key: 'entry.trace.bank_not_of_refund', params: { number, said: refunded.name, id: refunded.id, account: account.account_name },
        });
      }
      const candidate = await bankAccountOf(client, entityId, account.id);
      if (candidate.glAccountId !== moved.accountId && refunded === undefined) {
        const code = (await client.query<{ code: string }>(
          'SELECT code FROM accounts WHERE id = $1 AND entity_id = $2', [candidate.glAccountId, entityId]
        )).rows[0]?.code ?? candidate.glAccountId;
        throw new ValidationError({
          key: 'entry.trace.bank_not_in_entry', params: { number, moved: moved.code, account: account.account_name, candidate: code },
        });
      }
      return { ...account, currency: candidate.currency };
    };
    const account = await ours(v.bankAccountId, near);
    const other = far !== null && v.toOwnAccountId !== null ? await ours(v.toOwnAccountId, far) : null;
    const foreign = foreignOf(
      far !== null && other !== null ? transferredLeg(near, far, account.currency === other.currency) : near, v, number
    );
    // The amount is told in the currency the account is kept in; between two of ours, the first one's.
    assertBankCurrency(account, foreign.currency, number);

    let party = { name: v.beneficiary, rfc: v.beneficiaryRfc };
    if (direction === 'own' && (party.name === null || party.rfc === null)) {
      const self = (await client.query<{ name: string; tax_id: string | null }>(
        'SELECT name, tax_id FROM legal_entities WHERE id = $1', [entityId]
      )).rows[0];
      party = { name: party.name ?? self.name.trim(), rfc: party.rfc ?? (self.tax_id ?? '').toUpperCase().replace(/\s+/g, '') };
      if (rfcDeclarable(party.rfc) === null) throw new ValidationError({ key: 'entry.trace.rfc_invalid', params: { rfc: party.rfc ?? '' } });
    }

    const wanted: Stored = {
      method: v.method, direction, bank_account_id: account.id, to_bank_account_id: other?.id ?? null,
      check_number: v.checkNumber, cuenta_destino: v.toAccount, banco_destino_sat: v.toBank, banco_destino_extranjero: v.toForeignBank,
      payer_account: v.payerAccount, payer_bank_code: v.payerBank, payer_foreign_bank: v.payerForeignBank, sat_method_code: v.satMethod,
      currency_code: foreign.currency, exchange_rate: foreign.rate, foreign_amount: foreign.amount,
      beneficiario: party.name, beneficiario_rfc: party.rfc,
    };
    const fields: EntryTraceField[] = [
      { column: 'bank_account_id', flag: '--bank', shown: account.account_name },
      ...(other !== null ? [{ column: 'to_bank_account_id', flag: '--to-own-account', shown: other.account_name }] : []),
      // MXN is what a voucher declares by default: only another currency is worth a word.
      ...FIELDS.filter((f) => wanted[f.column] !== null && !(f.column === 'currency_code' && foreign.currency === 'MXN')).map((f) => ({
        column: f.column, flag: f.flag,
        shown: ACCOUNT_COLUMNS.includes(f.column) ? `…${(wanted[f.column] as string).slice(-4)}` : (wanted[f.column] as string),
      })),
    ];

    const stored = (await client.query<Stored>(
      `SELECT method, direction, bank_account_id::text AS bank_account_id, to_bank_account_id::text AS to_bank_account_id, ${FIELDS.map((f) => f.column).join(', ')}
         FROM journal_entry_payment_traces WHERE journal_entry_id = $1 AND entity_id = $2`,
      [entryId, entityId]
    )).rows[0];
    const archived = (await client.query<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM sat_anexo24_artefactos
        WHERE entity_id = $1 AND tipo = 'poliza' AND anio = $2 AND mes = $3`,
      [entityId, Number(entry.entry_date.slice(0, 4)), Number(entry.entry_date.slice(5, 7))]
    )).rows[0]?.n ?? 0;
    const result = (outcome: EntryTraceResult['outcome']): EntryTraceResult => ({
      entryId, entryNumber: number, outcome, method: v.method, fields,
      period: entry.entry_date.slice(0, 7), periodStatus: entry.period_status, archivedVoucherFiles: archived,
    });
    if (stored !== undefined) {
      const plain = (k: string, x: string | null): string | null =>
        x !== null && NUMBER_COLUMNS.includes(k) ? new Decimal(x).toFixed() : x;
      const same = (Object.keys(wanted) as (keyof Stored)[]).every((k) => plain(k, stored[k]) === plain(k, wanted[k]));
      if (!same) throw new ValidationError({ key: 'entry.trace.already_recorded', params: { number } });
      return result('unchanged');
    }
    if (opts.dryRun === true) return result('recorded');

    try {
      const values = [await tenantDe(client, entityId), entityId, entryId, userId, account.id, other?.id ?? null, direction, v.method,
        ...FIELDS.map((f) => wanted[f.column])];
      await client.query(
        `INSERT INTO journal_entry_payment_traces (tenant_id, entity_id, journal_entry_id, created_by, bank_account_id,
           to_bank_account_id, direction, method, ${FIELDS.map((f) => f.column).join(', ')})
         VALUES (${values.map((_, i) => `$${i + 1}`).join(', ')})`,
        values
      );
    } catch (err) {
      if ((err as { code?: string }).code === '23505') {
        throw new AccountingError('TRACE_RACE', { key: 'entry.trace.race', params: { number } });
      }
      throw err;
    }

    await registrarAuditoria(client, {
      tenantId: await tenantDe(client, entityId),
      legalEntityId: entityId,
      userId,
      action: 'update',
      entityType: 'journal_entries',
      entityId: entryId,
      oldValues: { payment_trace: null },
      newValues: {
        evento: 'complete_trace',
        method: v.method,
        ...(direction !== 'out' ? { direction } : {}),
        bank_account_id: account.id,
        bank_account: account.account_name,
        ...Object.fromEntries(fields.filter((f) => f.column !== 'bank_account_id').map((f) => [f.column, f.shown])),
        period_status: entry.period_status,
        journal_entry: number,
        archived_voucher_files: archived,
      },
      reason,
    });
    return result('recorded');
  };

  return opts.client ? run(opts.client) : withTransaction(run);
}
