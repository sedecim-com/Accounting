import type pg from 'pg';
import Decimal from 'decimal.js';
import { withTransaction } from '../../../database/connection.js';
import { attestEntryAsync, createJournalEntry } from '../../accounting/posting.js';
import { registrarAuditoria } from '../../audit/audit-log.js';
import { JournalEntryType } from '../../../types/index.js';
import { AppError, ConflictError, NotFoundError, ValidationError } from '../../../utils/errors.js';

// ============================================================
// MNE-001-979 (#1084), part 2 · A US TAX DEPOSIT IS RECORDED AND POSTED
//
// Part 1 books one pending row of `employer_tax_liabilities` per tax of an
// approved US run. Recording its deposit marks the row deposited (the trace
// and the day) and posts the payment: Dr the payroll payable the run's own
// entry credited, Cr the payroll bank. Lines 13 of Form 941 and Form 940 read
// the deposited rows (`deposited_at IS NOT NULL`).
//
// WHICH PAYABLE. `gl-posting-service.ts` credits the 941 tax of a run to two
// buckets of `payroll_account_mapping` —FIT to `fit_payable`, Social Security,
// Medicare and Additional Medicare to `fica_payable`—, FUTA to `futa_payable`,
// SUTA to `suta_payable`, and SIT, SDI and local tax to `state_tax_payable`.
// The deposit debits those same buckets, so each payable goes back to zero.
// The 2131/2132 of the US chart (MNE-001-329) are the entity's own income tax,
// credited by the close; a payroll deposit is not theirs.
//
// One transaction: the row is read FOR UPDATE by id, tenant and entity, the
// entry goes through the posting engine (balanced, open period, minor unit,
// its audit), and the row is updated only while it is still undeposited.
// ============================================================

/** The source of the deposit entry; its `source_id` is the liability row. */
export const TAX_DEPOSIT_SOURCE = 'tax_deposit';

/** Where each row's tax was credited by the run (`gl-posting-service.ts`). */
const PAYABLE_OF: Readonly<Record<string, string>> = {
  futa: 'futa_payable',
  suta: 'suta_payable',
  sit: 'state_tax_payable',
  sdi: 'state_tax_payable',
  local: 'state_tax_payable',
};
const BANK_BUCKET = 'cash_payroll';

export interface TaxDepositRequest {
  tenantId: string;
  entityId: string;
  liabilityId: string;
  /** The EFT trace or the state's confirmation number. */
  reference: string;
  /** The day the money left, YYYY-MM-DD. */
  date: string;
  userId: string;
  /** The firm's today, YYYY-MM-DD: a deposit is not recorded ahead of it. */
  today: string;
}

export interface TaxDepositLine {
  accountCode: string;
  debit: string | null;
  credit: string | null;
  description: string;
}

export interface TaxDepositPlan {
  liabilityId: string;
  taxType: string;
  jurisdiction: string;
  payDate: string;
  amount: string;
  lines: TaxDepositLine[];
}

export interface TaxDepositResult extends TaxDepositPlan {
  entry: { id: string; number: string };
}

interface LiabilityRow {
  id: string;
  pay_run_id: string | null;
  tax_type: string;
  jurisdiction: string;
  pay_date: string;
  amount: string;
  status: string;
  deposited_on: string | null;
  deposit_reference: string | null;
}

interface PlannedLine extends TaxDepositLine {
  accountId: string;
}

async function plan(
  client: pg.PoolClient,
  req: TaxDepositRequest
): Promise<{ plan: TaxDepositPlan; lines: PlannedLine[]; status: string }> {
  const found = await client.query<LiabilityRow>(
    `SELECT id, pay_run_id, tax_type, jurisdiction, period_start::text AS pay_date, amount::text AS amount,
            status, (deposited_at AT TIME ZONE 'UTC')::date::text AS deposited_on, deposit_reference
       FROM employer_tax_liabilities
      WHERE id = $1 AND tenant_id = $2 AND entity_id = $3
      FOR UPDATE`,
    [req.liabilityId, req.tenantId, req.entityId]
  );
  const row = found.rows[0];
  if (!row) {
    throw new NotFoundError({ key: 'error.RESOURCE_NOT_FOUND.tax_deposit.liability', params: { id: req.liabilityId } });
  }
  if (row.deposited_on !== null || row.status === 'deposited') {
    throw new ConflictError({
      key: 'error.RESOURCE_ALREADY_EXISTS.tax_deposit.already_deposited',
      params: { date: row.deposited_on ?? '', reference: row.deposit_reference ?? '' },
    });
  }
  if (row.status === 'waived') {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.tax_deposit.waived', params: { taxType: row.tax_type, jurisdiction: row.jurisdiction } });
  }
  if (!row.jurisdiction.startsWith('US-')) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.tax_deposit.not_us', params: { taxType: row.tax_type, jurisdiction: row.jurisdiction } });
  }
  if (req.date < row.pay_date) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.tax_deposit.before_pay_date', params: { date: req.date, payDate: row.pay_date } });
  }
  if (req.date > req.today) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.tax_deposit.in_future', params: { date: req.date, today: req.today } });
  }

  // The debits: one payable, or for the 941 row FIT and FICA apart, as the run credited them.
  const amount = new Decimal(row.amount);
  const debits: Array<{ bucket: string; amount: Decimal; description: string }> = [];
  if (row.tax_type === '941_federal') {
    const fit = await client.query<{ fit: string }>(
      `SELECT COALESCE(SUM(CASE WHEN pt.is_credit THEN -pt.tax_amount ELSE pt.tax_amount END), 0)::text AS fit
         FROM paycheck_taxes pt
         JOIN paychecks p ON p.id = pt.paycheck_id
         JOIN employees e ON e.id = p.employee_id AND e.tenant_id = p.tenant_id
        WHERE p.tenant_id = $1 AND p.pay_run_id = $2 AND e.entity_id = $3 AND e.country_code = 'US'
          AND pt.jurisdiction = 'US-FEDERAL' AND pt.tax_type = 'fit'`,
      [req.tenantId, row.pay_run_id, req.entityId]
    );
    const fitShare = Decimal.min(Decimal.max(new Decimal(fit.rows[0].fit).toDecimalPlaces(2), 0), amount);
    debits.push({ bucket: 'fit_payable', amount: fitShare, description: 'FIT withheld deposited' });
    debits.push({ bucket: 'fica_payable', amount: amount.minus(fitShare), description: 'FICA EE+ER deposited' });
  } else {
    const bucket = PAYABLE_OF[row.tax_type];
    if (bucket === undefined) {
      throw new ValidationError({ key: 'error.VALIDATION_ERROR.tax_deposit.not_us', params: { taxType: row.tax_type, jurisdiction: row.jurisdiction } });
    }
    debits.push({ bucket, amount, description: `${row.tax_type.toUpperCase()} ${row.jurisdiction} deposited` });
  }
  const owed = debits.filter((d) => !d.amount.isZero());

  const buckets = [...new Set([...owed.map((d) => d.bucket), BANK_BUCKET])];
  const mapped = await client.query<{ bucket: string; account_id: string; code: string }>(
    `SELECT m.bucket, m.account_id, a.code
       FROM payroll_account_mapping m
       JOIN accounts a ON a.id = m.account_id AND a.entity_id = m.entity_id
      WHERE m.tenant_id = $1 AND m.entity_id = $2 AND m.bucket = ANY($3::text[])`,
    [req.tenantId, req.entityId, buckets]
  );
  const account = new Map(mapped.rows.map((r) => [r.bucket, { id: r.account_id, code: r.code }]));
  for (const bucket of buckets) {
    if (!account.has(bucket)) {
      throw new AppError(422, 'PAYROLL_ACCOUNT_MAPPING_MISSING', {
        key: 'error.PAYROLL_ACCOUNT_MAPPING_MISSING.tax_deposit',
        params: { bucket, taxType: row.tax_type },
      });
    }
  }

  const bank = account.get(BANK_BUCKET) as { id: string; code: string };
  const lines: PlannedLine[] = [
    ...owed.map((d) => {
      const a = account.get(d.bucket) as { id: string; code: string };
      return { accountId: a.id, accountCode: a.code, debit: d.amount.toFixed(2), credit: null, description: d.description };
    }),
    { accountId: bank.id, accountCode: bank.code, debit: null, credit: amount.toFixed(2), description: `Tax deposit ${req.reference}` },
  ];
  return {
    plan: {
      liabilityId: row.id,
      taxType: row.tax_type,
      jurisdiction: row.jurisdiction,
      payDate: row.pay_date,
      amount: amount.toFixed(2),
      lines: lines.map(({ accountCode, debit, credit, description }) => ({ accountCode, debit, credit, description })),
    },
    lines,
    status: row.status,
  };
}

/** What recording the deposit would post, with every refusal, writing nothing. */
export async function previewUsTaxDeposit(req: TaxDepositRequest): Promise<TaxDepositPlan> {
  return withTransaction(async (client) => (await plan(client, req)).plan);
}

/** Marks the row deposited and posts its payment, in one transaction. */
export async function recordUsTaxDeposit(req: TaxDepositRequest): Promise<TaxDepositResult> {
  const result = await withTransaction(async (client) => {
    const { plan: p, lines, status } = await plan(client, req);
    const je = await createJournalEntry(
      req.entityId,
      req.date,
      JournalEntryType.AUTO_PAYMENT,
      `Deposit of ${p.taxType} ${p.jurisdiction} paid ${p.payDate}`,
      lines.map((l) => ({ account_id: l.accountId, debit_amount: l.debit, credit_amount: l.credit, description: l.description })),
      req.userId,
      { sourceType: TAX_DEPOSIT_SOURCE, sourceId: p.liabilityId, reference: req.reference, autoPost: true, client }
    );
    const updated = await client.query(
      `UPDATE employer_tax_liabilities
          SET status = 'deposited', deposited_at = ($4::date)::timestamp AT TIME ZONE 'UTC', deposit_reference = $5
        WHERE id = $1 AND tenant_id = $2 AND entity_id = $3
          AND deposited_at IS NULL AND status IN ('pending', 'late')`,
      [p.liabilityId, req.tenantId, req.entityId, req.date, req.reference]
    );
    if (updated.rowCount !== 1) {
      throw new ConflictError({ key: 'error.RESOURCE_ALREADY_EXISTS.tax_deposit.already_deposited', params: { date: '', reference: '' } });
    }
    await registrarAuditoria(client, {
      tenantId: req.tenantId,
      legalEntityId: req.entityId,
      userId: req.userId,
      action: 'update',
      entityType: 'employer_tax_liabilities',
      entityId: p.liabilityId,
      oldValues: { status, deposited_at: null, deposit_reference: null },
      newValues: {
        status: 'deposited',
        deposited_at: req.date,
        deposit_reference: req.reference,
        amount: p.amount,
        journal_entry_id: je.id,
        entry_number: je.entry_number,
      },
      reason: null,
    });
    return { ...p, entry: { id: je.id, number: je.entry_number } };
  });
  // The attestation reads the entry back, so it runs after the commit.
  attestEntryAsync(req.tenantId, req.entityId, result.entry.id);
  return result;
}
