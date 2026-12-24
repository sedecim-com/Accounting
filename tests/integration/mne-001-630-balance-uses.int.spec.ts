import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Command } from 'commander';
import { query, closeDatabase } from '../../src/database/connection.js';
import { entityScope, type EntityScope } from '../../src/database/scope.js';
import type { CliError } from '../../src/cli/kernel/cli-error.js';
import { registerFilingBalanceCommand } from '../../src/cli/filing-balance-command.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { createInvoice, issueInvoice } from '../../src/services/ar/invoice-service.js';
import {
  availableOf,
  balancesInFavorBefore,
  recordBalanceUse,
  recordFiledReturn,
  type BalanceUseInput,
  type FiledReturnFiling,
  type MonthlyReturnObligation,
} from '../../src/services/fiscal/filed-returns.js';
import { generateFilingWorkpaper } from '../../src/services/fiscal/filing-workpaper.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import type { AppError } from '../../src/utils/errors.js';
import { crearEntidadHermana, crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-630 (#1405) · A BALANCE IN FAVOUR WAS REFUNDED OR OFFSET
//
// The law, as read in its official text: an IVA balance is credited in later
// months or asked back whole, and one asked back is never credited (LIVA art.
// 6); offsetting it is not among its uses. A balance of the other taxes is
// offset against its own tax (CFF art. 23; for the IEPS, LIEPS art. 5).
//
// By hand, in 2026:
//   IVA   July leaves 500.00 in favour; September sells 10,000.00 at 16 %
//         → the paper credits 500.00 and leaves 1,100
//         the refund of July's 500.00 is requested
//         → the paper credits 0.00 and leaves 1,600
//   IEPS  May leaves 900.00; 350.00 is offset in the return of June
//         → 550.00 left; 550.01 more is refused, 550.00 is not
//
// Every acknowledgement and folio is synthetic.
// ============================================================

let f: Fixture;
let other: Fixture;
let foreign: Fixture;
let scope: EntityScope;
let email: string;
const same = (x: string): string => x;
const plain = { dim: same, bold: same, cyan: same, red: same, green: same, yellow: same };

const file = (filing: Partial<FiledReturnFiling> & { acknowledgementNumber: string; period: string; filedOn: string }, at = scope) =>
  recordFiledReturn(at, { obligation: 'iva_monthly', ...filing });

/** Every refusal, in both languages, from the service. */
const refusalOf = async (p: Promise<unknown>) => {
  const err = (await p.then(() => null, (e: unknown) => e)) as AppError | null;
  expect(err, 'expected a refusal').not.toBeNull();
  expect(err!.localized('es')).not.toBe(err!.localized('en'));
  return { status: err!.statusCode, key: err!.messageKey?.key, params: err!.messageKey?.params };
};

const uses = async (entityId: string): Promise<number> =>
  Number((await query<{ n: string }>('SELECT count(*) AS n FROM tax_balance_uses WHERE entity_id = $1', [entityId])).rows[0].n);

const left = async (obligation: MonthlyReturnObligation, period: string, at = scope): Promise<string | undefined> => {
  const source = (await balancesInFavorBefore(at, obligation, '2027-06')).find((x) => x.period === period);
  return source && availableOf(source).toFixed(2);
};

/** September's IVA paper: the earlier balance it credits, and what is left to pay in whole pesos. */
async function september(): Promise<{ credited: string; result: string }> {
  const wp = await generateFilingWorkpaper({ tenantId: f.tenantId, entityId: f.entityId, year: 2026, month: 9, forms: ['iva'] });
  const section = wp.sections[0];
  return { credited: section.lines.find((l) => l.key === 'prior_balance_in_favor')!.cents, result: String(section.resultWhole) };
}

interface CliResult { exitCode?: number; out: string; err: string; error?: CliError & AppError }
async function cli(flags: Record<string, string>, extra: string[] = [], fx: Fixture = f): Promise<CliResult> {
  const r: CliResult = { out: '', err: '' };
  const write = process.stdout.write.bind(process.stdout);
  const writeErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((c: string | Uint8Array) => { r.out += String(c); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => { r.err += String(c); return true; }) as typeof process.stderr.write;
  try {
    const p = new Command('mnemosine');
    registerFilingBalanceCommand(p, {
      palette: plain,
      shutdown: (c: number) => { r.exitCode = c; },
      reportError: (e: unknown) => { r.error = e as CliResult['error']; r.err += `${(e as Error).message}\n`; },
    });
    await p.parseAsync([
      'node', 'mnemosine', 'filing', 'balance', 'record', ...Object.entries(flags).map(([k, v]) => `--${k}=${v}`), ...extra,
      '-e', fx.entityId, '-t', fx.tenantId, '-u', email,
    ]);
  } finally {
    process.stdout.write = write;
    process.stderr.write = writeErr;
  }
  return r;
}
const rowOf = (r: CliResult): Record<string, unknown> => {
  expect(r.exitCode, r.err).toBe(0);
  return (JSON.parse(r.out) as { rows: Array<Record<string, unknown>> }).rows[0];
};

const REFUND = { form: 'iva', kind: 'refund', acuse: 'OP-SYN-0701', 'used-on': '2026-09-20', reference: 'DEV-SYN-01' };
const OFFSET = {
  form: 'ieps', kind: 'compensation', acuse: 'OP-SYN-E05', 'used-on': '2026-07-17', reference: 'OP-SYN-E06',
  amount: '350.00', 'offset-period': '2026-06',
};
const refund = (more: Partial<BalanceUseInput> = {}): BalanceUseInput =>
  ({ obligation: 'iva_monthly', kind: 'refund_request', sourceAcknowledgement: 'OP-SYN-0701', usedOn: '2026-09-20', reference: 'DEV-SYN-01', ...more }) as BalanceUseInput;
const offset = (more: Partial<BalanceUseInput> = {}): BalanceUseInput =>
  ({
    obligation: 'ieps_monthly', kind: 'compensation', sourceAcknowledgement: 'OP-SYN-E05', usedOn: '2026-08-17',
    reference: 'OP-SYN-E07', amount: '100.00', offsetPeriod: '2026-07', ...more,
  }) as BalanceUseInput;

beforeAll(async () => {
  f = await crearInquilino('MNE-001-630');
  other = await crearEntidadHermana(f, 'MNE-001-630 sibling');
  foreign = await crearInquilino('MNE-001-630 foreign');
  scope = entityScope(f.tenantId, f.entityId);
  await seedPolicies({ tenantId: f.tenantId });
  email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;

  const customerId = randomUUID();
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, currency_code, created_by)
     VALUES ($1, $2, 'C-630', 'Cliente Sintético SA', 'MXN', $3)`,
    [customerId, f.entityId, f.userId]
  );
  const draft = await createInvoice({
    entity_id: f.entityId, customer_id: customerId, invoice_date: '2026-09-05', due_date: '2026-09-05',
    currency_code: 'MXN', cfdi_metodo_pago: 'PUE', created_by: f.userId,
    lines: [{ revenue_account_id: f.cuentas['4100'], description: 'Servicio', quantity: '1', unit_price: '10000', tax_rate: '16' }],
  });
  await issueInvoice(draft.id, f.userId, { entityId: f.entityId });

  await file({ acknowledgementNumber: 'OP-SYN-0701', period: '2026-07', filedOn: '2026-08-14', balanceInFavor: '500.00' });
  await file({ acknowledgementNumber: 'OP-SYN-E05', obligation: 'ieps_monthly', period: '2026-05', filedOn: '2026-06-17', balanceInFavor: '900.00' });
}, 240_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('the refund of an IVA balance (LIVA art. 6)', () => {
  it('a rehearsal prints the whole balance and writes nothing', async () => {
    const r = await cli(REFUND, ['--dry-run', '--json']);
    expect(rowOf(r)).toMatchObject({ id: '', amount: '500.00', dry_run: true });
    expect(await uses(f.entityId)).toBe(0);
    expect(await september()).toEqual({ credited: '500.00', result: '1100' });
  });

  it('takes the whole balance, with its day and the acuse of its return, and the paper stops proposing it', async () => {
    const r = await cli(REFUND, ['--json']);
    expect(rowOf(r)).toMatchObject({
      form: 'iva', kind: 'refund', acuse: 'OP-SYN-0701', period: '2026-07', used_on: '2026-09-20', amount: '500.00',
      reference: 'DEV-SYN-01', offset_period: null, left: '0.00', recorded_by: email, dry_run: false,
    });
    expect(await uses(f.entityId)).toBe(1);
    expect(await september()).toEqual({ credited: '0.00', result: '1600' });
  });

  it('is not asked twice, and a later return cannot credit it', async () => {
    const again = await cli(REFUND);
    expect(again.exitCode).toBe(4);
    expect(again.error?.messageKey?.key).toBe('filed_return.use_already_refunded');
    const credit = file({
      acknowledgementNumber: 'OP-SYN-0901', period: '2026-09', filedOn: '2026-10-16', amountPayable: '1590.00',
      credits: [{ sourceAcknowledgement: 'OP-SYN-0701', amount: '10.00' }],
    });
    expect(await refusalOf(credit)).toMatchObject({ status: 422, key: 'filed_return.credit_above_available' });
    expect(await uses(f.entityId)).toBe(1);
  });

  it('is refused once a later return credited part of the balance: it would not be the whole', async () => {
    await file({ acknowledgementNumber: 'OP-SYN-1001', period: '2026-10', filedOn: '2026-11-13', balanceInFavor: '300.00' });
    await file({
      acknowledgementNumber: 'OP-SYN-1101', period: '2026-11', filedOn: '2026-12-15', amountPayable: '1.00',
      credits: [{ sourceAcknowledgement: 'OP-SYN-1001', amount: '100.00' }],
    });
    expect(await refusalOf(recordBalanceUse(scope, refund({ sourceAcknowledgement: 'OP-SYN-1001', usedOn: '2026-12-20' })))).toEqual({
      status: 422, key: 'filed_return.use_refund_not_whole',
      params: { acknowledgement: 'OP-SYN-1001', balance: '300.00', used: '100.00' },
    });
    expect(await left('iva_monthly', '2026-10')).toBe('200.00');
  });

  it('the service refuses to offset an IVA balance, and not only the leaf', async () => {
    const before = await uses(f.entityId);
    expect(await refusalOf(recordBalanceUse(scope, offset({ obligation: 'iva_monthly', sourceAcknowledgement: 'OP-SYN-1001' })))).toMatchObject({
      status: 422, key: 'filed_return.use_iva_not_offset',
    });
    const r = await cli({ ...OFFSET, form: 'iva', acuse: 'OP-SYN-1001' });
    expect([r.exitCode, r.error?.messageKey?.key]).toEqual([4, 'filed_return.use_iva_not_offset']);
    expect(await uses(f.entityId)).toBe(before);
  });
});

describe('the offset of a balance (CFF art. 23)', () => {
  it('takes its amount and leaves the rest', async () => {
    const r = await cli(OFFSET, ['--json']);
    expect(rowOf(r)).toMatchObject({
      form: 'ieps', kind: 'compensation', acuse: 'OP-SYN-E05', period: '2026-05', amount: '350.00', offset_period: '2026-06', left: '550.00',
    });
    expect(await left('ieps_monthly', '2026-05')).toBe('550.00');
  });

  it('the same offset typed again is a conflict, and one cent above what is left is refused', async () => {
    const again = await cli(OFFSET);
    expect([again.exitCode, again.error?.messageKey?.key]).toEqual([6, 'filed_return.use_already_recorded']);
    expect(await refusalOf(recordBalanceUse(scope, offset({ amount: '550.01' })))).toEqual({
      status: 422, key: 'filed_return.use_above_available',
      params: { acknowledgement: 'OP-SYN-E05', period: '2026-05', requested: '550.01', available: '550.00' },
    });
    expect(await left('ieps_monthly', '2026-05')).toBe('550.00');
  });

  it('two offsets at once cannot take more than is left: one is written and the other refused', async () => {
    const both = await Promise.allSettled([
      recordBalanceUse(scope, offset({ amount: '300.00', reference: 'OP-SYN-E07' })),
      recordBalanceUse(scope, offset({ amount: '300.00', reference: 'OP-SYN-E08', offsetPeriod: '2026-06' })),
    ]);
    expect(both.map((x) => x.status).sort()).toEqual(['fulfilled', 'rejected']);
    const refused = both.find((x): x is PromiseRejectedResult => x.status === 'rejected')!.reason as AppError;
    expect(refused.messageKey).toMatchObject({ key: 'filed_return.use_above_available', params: { requested: '300.00', available: '250.00' } });
    expect(await left('ieps_monthly', '2026-05')).toBe('250.00');
  });

  it('a refund of an IVA balance and a return that credits it, at once: only one of them takes it', async () => {
    await file({ acknowledgementNumber: 'OP-SYN-1201', period: '2026-12', filedOn: '2027-01-15', balanceInFavor: '80.00' });
    const both = await Promise.allSettled([
      recordBalanceUse(scope, refund({ sourceAcknowledgement: 'OP-SYN-1201', usedOn: '2027-02-20', reference: 'DEV-SYN-12' })),
      file({
        acknowledgementNumber: 'OP-SYN-2701', period: '2027-01', filedOn: '2027-02-16', amountPayable: '1.00',
        credits: [{ sourceAcknowledgement: 'OP-SYN-1201', amount: '80.00' }],
      }),
    ]);
    expect(both.map((x) => x.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await left('iva_monthly', '2026-12')).toBe('0.00');
  });

  it('the refund of an IEPS balance takes what is left, and says who may ask for it', async () => {
    const r = await cli({ form: 'ieps', kind: 'refund', acuse: 'OP-SYN-E05', 'used-on': '2026-09-20', reference: 'DEV-SYN-05' }, ['--json']);
    expect(rowOf(r)).toMatchObject({ amount: '250.00', left: '0.00' });
    expect(r.err).toMatch(/90 %/);
  });

  it('the refund of a provisional ISR payment is refused: it is asked after the annual return (CFF art. 22)', async () => {
    expect(await refusalOf(recordBalanceUse(scope, refund({ obligation: 'isr_provisional' })))).toMatchObject({
      status: 422, key: 'filed_return.use_provisional_not_refunded',
    });
  });
});

describe('the return the balance comes from', () => {
  it('is refused when an amended return replaced it, and the refusal names the one in force', async () => {
    await file({ acknowledgementNumber: 'OP-SYN-E08', obligation: 'ieps_monthly', period: '2026-08', filedOn: '2026-09-17', balanceInFavor: '70.00' });
    await file({
      acknowledgementNumber: 'OP-SYN-E08B', obligation: 'ieps_monthly', period: '2026-08', filedOn: '2026-10-01', balanceInFavor: '60.00',
      replacesAcknowledgement: 'OP-SYN-E08',
    });
    const use = { sourceAcknowledgement: 'OP-SYN-E08', amount: '10.00', offsetPeriod: '2026-09', usedOn: '2026-10-16', reference: 'OP-SYN-E09' };
    expect(await refusalOf(recordBalanceUse(scope, offset(use)))).toEqual({
      status: 422, key: 'filed_return.use_source_replaced',
      params: { acknowledgement: 'OP-SYN-E08', inForce: 'OP-SYN-E08B', period: '2026-08' },
    });
    const saved = await recordBalanceUse(scope, offset({ ...use, sourceAcknowledgement: 'OP-SYN-E08B' }));
    expect(saved).toMatchObject({ sourceAcknowledgement: 'OP-SYN-E08B', left: '50.00' });
  });

  it('is looked for in this entity only: another client, and another firm, answer as if it did not exist', async () => {
    const before = await uses(f.entityId);
    expect(await refusalOf(recordBalanceUse(entityScope(f.tenantId, other.entityId), offset()))).toMatchObject({
      status: 422, key: 'filed_return.use_source_unknown',
    });
    const crossed = recordBalanceUse(entityScope(foreign.tenantId, f.entityId), offset({ amount: '1.00' }));
    await expect(crossed).rejects.toMatchObject({ statusCode: 404 });
    const stranger = recordBalanceUse(scope, offset({ amount: '1.00', recordedBy: foreign.userId }));
    await expect(stranger).rejects.toMatchObject({ statusCode: 404 });
    expect([await uses(f.entityId), await uses(other.entityId)]).toEqual([before, 0]);
  });

  it.each([
    ['a return with no balance', { sourceAcknowledgement: 'OP-SYN-E03' }, 'filed_return.use_no_balance'],
    ['a day before the balance was filed', { usedOn: '2026-06-16', offsetPeriod: '2026-04' }, 'filed_return.use_before_filed'],
    ['the month the balance is of', { offsetPeriod: '2026-05' }, 'filed_return.use_offset_not_later'],
    ['a month that has not ended by the day of the offset', { offsetPeriod: '2026-08' }, 'filed_return.use_before_offset_month_ends'],
    ['an amount of nothing', { amount: '0.00' }, 'filed_return.use_amount_not_positive'],
    ['a blank reference', { reference: '  ' }, 'filed_return.use_reference_blank'],
    ['a tax that leaves no balance', { obligation: 'diot' }, 'filed_return.use_obligation_without_balance'],
  ])('refuses %s', async (_name, more, key) => {
    if (key === 'filed_return.use_no_balance') {
      await file({ acknowledgementNumber: 'OP-SYN-E03', obligation: 'ieps_monthly', period: '2026-03', filedOn: '2026-04-17', amountPayable: '5.00' });
    }
    const before = await uses(f.entityId);
    expect(await refusalOf(recordBalanceUse(scope, offset(more as Partial<BalanceUseInput>)))).toMatchObject({ status: 422, key });
    expect(await uses(f.entityId)).toBe(before);
  });
});

describe('the leaf refuses in words before any query', () => {
  it.each([
    ['an unknown form', { ...REFUND, form: 'diot' }, 'filing.balance.form_invalid'],
    ['an unknown kind', { ...REFUND, kind: 'credit' }, 'filing.balance.kind_invalid'],
    ['a refund with an amount', { ...REFUND, amount: '10.00' }, 'filing.balance.refund_takes_all'],
    ['an offset with no amount', { ...OFFSET, amount: '' }, 'filing.record.amount_invalid'],
    ['an offset with no month', { ...OFFSET, 'offset-period': '' }, 'filing.balance.offset_period_invalid'],
    ['no acuse', { ...REFUND, acuse: ' ' }, 'filing.record.acuse_required'],
  ])('%s', async (_name, flags, key) => {
    const r = await cli(flags);
    expect([r.exitCode, r.error?.key]).toEqual([2, key]);
  });

  it('a use dated after today is not one yet', async () => {
    const r = await cli({ ...REFUND, 'used-on': '2999-01-01' });
    expect([r.exitCode, r.error?.key]).toEqual([4, 'filing.balance.used_on_in_future']);
  });
});
