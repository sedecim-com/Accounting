import type pg from 'pg';
import { withTransaction } from '../../database/connection.js';
import { AccountingError, NotFoundError, ValidationError } from '../../utils/errors.js';
import { registrarAuditoria, tenantDe } from '../audit/audit-log.js';
import { CHECK_NUMBER_MAX } from '../sat/anexo24/official-enumerations.js';
import { assertBankCurrency, bankAccountOf } from '../accounting/ar-ap-posting.js';
import { rfcDeclarable } from '../sat/anexo24/polizas-service.js';
import { assertRastroDePago } from './payment-service.js';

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
// WHICH ENTRIES. One that is posted, is not a reversal's mirror, has no source
// (a payment's entry is completed on its payment; a bill's moves no money),
// moves exactly one bank account (a transfer between own accounts has two
// sides), and whose money went out (the flags name a destination). The bank
// account must post to the ledger account the entry moved (`bankAccountOf`,
// as MNE-001-569 checks a payment's) and be kept in MXN.
//
// THE BENEFICIARY AND THEIR RFC are required: PolizasPeriodo 1.3 makes Benef
// and RFC `required` on the check and transfer nodes, and a typed entry has no
// counterparty to read them from (the owner's acceptance, 24 Nov).
// ============================================================

export type EntryTraceMethod = 'transfer' | 'check';

/** What `entry trace record` takes, the bank account already resolved to its id. */
export interface EntryTraceInput {
  bankAccountId: string;
  method: EntryTraceMethod;
  checkNumber?: string | null;
  toAccount?: string | null;
  toBank?: string | null;
  toForeignBank?: string | null;
  beneficiary: string;
  beneficiaryRfc: string;
}

/** The same, trimmed, with every absent field as null and the RFC compacted and upper-cased. */
export interface NormalizedEntryTrace {
  bankAccountId: string;
  method: EntryTraceMethod;
  checkNumber: string | null;
  toAccount: string | null;
  toBank: string | null;
  toForeignBank: string | null;
  beneficiary: string;
  beneficiaryRfc: string;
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
  { key: 'beneficiary', column: 'beneficiario', flag: '--beneficiary', max: 300 },
  { key: 'beneficiaryRfc', column: 'beneficiario_rfc', flag: '--beneficiary-rfc', max: 13 },
] as const;

const given = (v: string | null | undefined): string | null => {
  const t = (v ?? '').trim();
  return t === '' ? null : t;
};

/**
 * The checks that need no database: the method's fields, the XSD's lengths,
 * the beneficiary and their RFC, and the capture rules of a payment
 * (the payment service's assert: the SAT bank list, never a national and a
 * foreign bank together, no check number on a transfer).
 */
export function normalizeEntryTrace(input: EntryTraceInput): NormalizedEntryTrace {
  if (input.method !== 'transfer' && input.method !== 'check') throw new ValidationError({ key: 'entry.trace.method' });
  const v: NormalizedEntryTrace = {
    bankAccountId: input.bankAccountId,
    method: input.method,
    checkNumber: given(input.checkNumber),
    toAccount: given(input.toAccount),
    toBank: given(input.toBank),
    toForeignBank: given(input.toForeignBank),
    beneficiary: given(input.beneficiary) ?? '',
    beneficiaryRfc: (given(input.beneficiaryRfc) ?? '').toUpperCase().replace(/\s+/g, ''),
  };
  for (const f of FIELDS) {
    const length = (v[f.key] ?? '').length;
    if (length > f.max) throw new ValidationError({ key: 'payment.trace.too_long', params: { flag: f.flag, max: f.max, length } });
  }
  const destination = v.toAccount !== null || v.toBank !== null || v.toForeignBank !== null;
  if (v.method === 'check' && (v.checkNumber === null || destination)) {
    throw new ValidationError({ key: 'entry.trace.check_fields' });
  }
  if (v.method === 'transfer' && (v.checkNumber !== null || v.toAccount === null || (v.toBank === null && v.toForeignBank === null))) {
    throw new ValidationError({ key: 'entry.trace.transfer_fields' });
  }
  if (v.beneficiary === '') throw new ValidationError({ key: 'entry.trace.beneficiary_required' });
  if (rfcDeclarable(v.beneficiaryRfc) === null) {
    throw new ValidationError({ key: 'entry.trace.rfc_invalid', params: { rfc: v.beneficiaryRfc } });
  }
  assertRastroDePago(
    {
      paymentMethod: v.method === 'check' ? 'check' : 'spei',
      checkNumber: v.checkNumber, cuentaDestino: v.toAccount, bancoDestinoSat: v.toBank, bancoDestinoExtranjero: v.toForeignBank,
    },
    'proveedor'
  );
  return v;
}

type Stored = Record<(typeof FIELDS)[number]['column'], string | null> & { method: string; bank_account_id: string };

/**
 * Records the trace of a posted, typed entry that moved one bank account,
 * from the evidence. The same trace again is reported unchanged; another one
 * is refused. A dry run decides every refusal and writes nothing.
 */
export async function recordEntryTrace(
  entityId: string,
  entryId: string,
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
      entry_number: string; entry_date: string; status: string; source_type: string | null; mirror: boolean; period_status: string | null;
    }>(
      `SELECT je.entry_number, je.entry_date::text AS entry_date, je.status, je.source_type,
              (je.is_reversal OR je.reverses_entry_id IS NOT NULL) AS mirror, fp.status AS period_status
         FROM journal_entries je LEFT JOIN fiscal_periods fp ON fp.id = je.fiscal_period_id
        WHERE je.id = $1 AND je.entity_id = $2 FOR UPDATE OF je`,
      [entryId, entityId]
    )).rows[0];
    if (entry === undefined) throw new NotFoundError('Journal Entry', entryId);
    const number = entry.entry_number;
    if (entry.status !== 'posted') throw new ValidationError({ key: 'entry.trace.not_posted', params: { number, status: entry.status } });
    if (entry.mirror) throw new ValidationError({ key: 'entry.trace.mirror', params: { number } });
    if (entry.source_type !== null) {
      throw new ValidationError({ key: 'entry.trace.has_source', params: { number, source: entry.source_type } });
    }

    // The money lines, by the generator's own rule (`cuentasDeDinero`).
    const money = (await client.query<{ account_id: string; code: string; net_out: string }>(
      `SELECT l.account_id::text AS account_id, a.code,
              SUM(COALESCE(l.credit_amount, 0) - COALESCE(l.debit_amount, 0))::text AS net_out
         FROM journal_entry_lines l
         JOIN accounts a ON a.id = l.account_id AND a.entity_id = $2
        WHERE l.journal_entry_id = $1
          AND l.account_id IN (SELECT gl_account_id FROM bank_accounts WHERE entity_id = $2
                               UNION SELECT account_id FROM account_roles
                                      WHERE entity_id = $2 AND role = 'banco' AND qualifier IS NULL)
        GROUP BY l.account_id, a.code ORDER BY a.code`,
      [entryId, entityId]
    )).rows;
    if (money.length === 0) throw new ValidationError({ key: 'entry.trace.no_bank', params: { number } });
    if (money.length > 1) {
      throw new ValidationError({ key: 'entry.trace.two_banks', params: { number, accounts: money.map((m) => m.code).join(', ') } });
    }
    const [moved] = money;

    const account = (await client.query<{ id: string; account_name: string }>(
      'SELECT id, account_name FROM bank_accounts WHERE id = $1 AND entity_id = $2', [v.bankAccountId, entityId]
    )).rows[0];
    if (account === undefined) throw new NotFoundError('Bank Account', v.bankAccountId);
    const candidate = await bankAccountOf(client, entityId, account.id);
    if (candidate.glAccountId !== moved.account_id) {
      const code = (await client.query<{ code: string }>(
        'SELECT code FROM accounts WHERE id = $1 AND entity_id = $2', [candidate.glAccountId, entityId]
      )).rows[0]?.code ?? candidate.glAccountId;
      throw new ValidationError({
        key: 'entry.trace.bank_not_in_entry', params: { number, moved: moved.code, account: account.account_name, candidate: code },
      });
    }
    // The voucher declares MXN: a bank account kept in another currency is not this entry's.
    assertBankCurrency(candidate, 'MXN', number);
    if (!(Number(moved.net_out) > 0)) throw new ValidationError({ key: 'entry.trace.money_in', params: { number, moved: moved.code } });

    const wanted: Stored = {
      method: v.method, bank_account_id: account.id, check_number: v.checkNumber, cuenta_destino: v.toAccount,
      banco_destino_sat: v.toBank, banco_destino_extranjero: v.toForeignBank,
      beneficiario: v.beneficiary, beneficiario_rfc: v.beneficiaryRfc,
    };
    const fields: EntryTraceField[] = [
      { column: 'bank_account_id', flag: '--bank', shown: account.account_name },
      ...FIELDS.filter((f) => wanted[f.column] !== null).map((f) => ({
        column: f.column, flag: f.flag,
        shown: f.column === 'cuenta_destino' ? `…${(wanted[f.column] as string).slice(-4)}` : (wanted[f.column] as string),
      })),
    ];

    const stored = (await client.query<Stored>(
      `SELECT method, bank_account_id::text AS bank_account_id, ${FIELDS.map((f) => f.column).join(', ')}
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
      const same = (Object.keys(wanted) as (keyof Stored)[]).every((k) => stored[k] === wanted[k]);
      if (!same) throw new ValidationError({ key: 'entry.trace.already_recorded', params: { number } });
      return result('unchanged');
    }
    if (opts.dryRun === true) return result('recorded');

    try {
      await client.query(
        `INSERT INTO journal_entry_payment_traces (tenant_id, entity_id, journal_entry_id, bank_account_id, method,
           ${FIELDS.map((f) => f.column).join(', ')}, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [await tenantDe(client, entityId), entityId, entryId, account.id, v.method,
          ...FIELDS.map((f) => wanted[f.column]), userId]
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
