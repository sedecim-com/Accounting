import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Command } from 'commander';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { registerFilingListCommand } from '../../src/cli/filing-list-command.js';
import { registerFilingRecordCommand } from '../../src/cli/filing-record-command.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { createInvoice, issueInvoice } from '../../src/services/ar/invoice-service.js';
import { censusNonDeductibleVat } from '../../src/services/accounting/non-deductible-vat-correction.js';
import {
  availableOf, balancesInFavorBefore, filedChainOf, filedReturnInForce, provisionalPaymentsBefore, recordBalanceUse, recordFiledReturn,
  withholdingsRemittedIn, type FiledReturnFiling,
} from '../../src/services/fiscal/filed-returns.js';
import { generateFilingWorkpaper } from '../../src/services/fiscal/filing-workpaper.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import type { AppError } from '../../src/utils/errors.js';
import { crearEntidadHermana, crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-748 (#1405) · AN OBLIGATION LEFT WITHOUT EFFECT, FROM THE TERMINAL
//
// Rule 2.8.3.3 of the RMF 2026, fr. II: a complementary return leaves without
// effect an obligation filed with the wrong period or tax. `filing correct
// --without-effect` keeps it as a row that names the one it replaces and
// declares nothing, and from then on no reader takes anything from either.
// The returns are invented and every figure is worked by hand.
//
// The entity sells 50,000.00 at 16 % (PUE) in September: 8,000.00 of IVA.
//   July  OP-SYN-0701  5,000.00 in favour → September credits 5,000.00, pays 3,000.00
//   July  OP-SYN-0702  leaves it without effect → September credits nothing, pays 8,000.00
//   July  OP-SYN-0703  files it again with 1,200.00 in favour → September pays 6,800.00
// ============================================================

let f: Fixture;
let email: string;

const same = (x: string): string => x;
const plain = { dim: same, bold: same, cyan: same, red: same, green: same, yellow: same };

interface CliResult { exitCode?: number; out: string; err: string }

/** Runs a leaf of the family as `fx`'s entity; stdout, stderr and the reported error are kept. */
async function cli(argv: string[], fx: Fixture): Promise<CliResult> {
  const r: CliResult = { out: '', err: '' };
  const write = process.stdout.write.bind(process.stdout);
  const writeErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((c: string | Uint8Array) => { r.out += String(c); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => { r.err += String(c); return true; }) as typeof process.stderr.write;
  try {
    const p = new Command('mnemosine');
    const deps = {
      palette: plain,
      shutdown: (c: number) => { r.exitCode = c; },
      reportError: (e: unknown) => { r.err += `${(e as Error).message}\n`; },
    };
    registerFilingRecordCommand(p, deps);
    registerFilingListCommand(p, deps);
    await p.parseAsync(['node', 'mnemosine', ...argv, '-e', fx.entityId, '-t', fx.tenantId, '-u', email]);
  } finally {
    process.stdout.write = write;
    process.stderr.write = writeErr;
  }
  return r;
}

type Flags = Record<string, string | undefined>;
const leaf = (name: 'record' | 'correct') => (flags: Flags, extra: string[] = []): string[] => [
  'filing', name,
  ...Object.entries(flags).flatMap(([k, v]) => (v === undefined ? [] : [`--${k}=${v}`])),
  ...extra,
];
const record = leaf('record');
const correct = leaf('correct');

/** July 2026: filed 2026-08-14, it left 5,000.00 in favour. */
const JULY = { form: 'iva', period: '2026-07', 'filed-on': '2026-08-14', acuse: 'OP-SYN-0701', 'in-favor': '5000.00' };
/** What leaves it without effect: it was August's IVA, filed for the wrong month. */
const JULY_NONE = { form: 'iva', period: '2026-07', replaces: 'OP-SYN-0701', 'filed-on': '2026-09-10', acuse: 'OP-SYN-0702' };
const NONE = ['--without-effect'];

const count = async (entityId: string): Promise<{ returns: number; credits: number }> => {
  const r = await query<{ returns: string; credits: string }>(
    `SELECT (SELECT count(*) FROM filed_tax_returns WHERE entity_id = $1) AS returns,
            (SELECT count(*) FROM filed_tax_return_credits WHERE entity_id = $1) AS credits`,
    [entityId]
  );
  return { returns: Number(r.rows[0].returns), credits: Number(r.rows[0].credits) };
};
const rowOf = (r: CliResult): Record<string, unknown> =>
  (JSON.parse(r.out) as { rows: Array<Record<string, unknown>> }).rows[0];
const inForce = (fx: Fixture, period: string) =>
  filedReturnInForce(entityScope(fx.tenantId, fx.entityId), 'iva_monthly', period);

/** September's IVA paper: the prior balance it credits, the returns it traces it to, and what is left to pay. */
async function september(fx: Fixture) {
  const wp = await generateFilingWorkpaper({ tenantId: fx.tenantId, entityId: fx.entityId, year: 2026, month: 9, forms: ['iva'] });
  const section = wp.sections[0];
  const line = section.lines.find((l) => l.key === 'prior_balance_in_favor')!;
  const source = line.source as { kind: string; returns?: Array<{ acknowledgementNumber: string; amount: string }> };
  return { credited: line.cents, returns: source.returns, result: section.resultWhole };
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-748 · without effect');
  await seedPolicies({ tenantId: f.tenantId });
  email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;

  const customerId = uuidv4();
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, currency_code, created_by)
     VALUES ($1, $2, 'C-748', 'Cliente Sintético SA', 'MXN', $3)`,
    [customerId, f.entityId, f.userId]
  );
  const draft = await createInvoice({
    entity_id: f.entityId, customer_id: customerId, invoice_date: '2026-09-05', due_date: '2026-09-05',
    currency_code: 'MXN', cfdi_metodo_pago: 'PUE', created_by: f.userId,
    lines: [{ revenue_account_id: f.cuentas['4100'], description: 'Servicio', quantity: '1', unit_price: '50000', tax_rate: '16' }],
  });
  await issueInvoice(draft.id, f.userId, { entityId: f.entityId });
}, 240_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

/** The returns recorded for the year, as the list shows them. */
const listed = async (fx: Fixture, extra: string[] = []) => {
  const r = await cli(['filing', 'list', '--year', '2026', '--json', ...extra], fx);
  expect(r.exitCode, r.err).toBe(0);
  return (JSON.parse(r.out) as { rows: Array<Record<string, string | null>> }).rows;
};
const save = (fx: Fixture, filing: Partial<FiledReturnFiling> & Pick<FiledReturnFiling, 'period' | 'filedOn' | 'acknowledgementNumber'>) =>
  recordFiledReturn(entityScope(fx.tenantId, fx.entityId), { obligation: 'iva_monthly', ...filing });
const refusal = async (p: Promise<unknown>): Promise<string | undefined> => {
  const e = (await p.then(() => null, (x: unknown) => x)) as AppError | null;
  expect(e, 'expected a refusal').not.toBeNull();
  expect(e!.localized('es')).not.toBe(e!.localized('en'));
  return e!.messageKey?.key;
};

describe('filing correct --without-effect', () => {
  it('September\'s paper stops taking its prior balance from the return left without effect', async () => {
    expect((await cli(record(JULY), f)).exitCode).toBe(0);
    // 8,000.00 − 5,000.00 = 3,000.00
    expect(await september(f)).toEqual({
      credited: '5000.00', returns: [{ acknowledgementNumber: 'OP-SYN-0701', period: '2026-07', amount: '5000.00' }], result: '3000',
    });

    const dry = await cli(correct(JULY_NONE, [...NONE, '--dry-run', '--json']), f);
    expect(dry.exitCode, dry.err).toBe(0);
    expect(rowOf(dry)).toMatchObject({ id: '', return_type: 'no_effect', replaces: 'OP-SYN-0701', dry_run: true });
    expect((await inForce(f, '2026-07'))?.acknowledgementNumber).toBe('OP-SYN-0701');

    const r = await cli(correct(JULY_NONE, NONE), f);
    expect(r.exitCode, r.err).toBe(0);
    expect(r.err).toContain('OP-SYN-0702 leaves OP-SYN-0701 without effect, so 2026-07 has no return in force');
    expect(await inForce(f, '2026-07')).toBeNull();
    expect(await september(f)).toMatchObject({ credited: '0.00', result: '8000' });

    // Both rows are kept, and the list says which one ended the chain.
    expect((await listed(f)).map((x) => [x.acuse, x.return_type, x.status, x.payable, x.in_favor, x.replaced_by])).toEqual([
      ['OP-SYN-0701', 'original', 'amended', '0.00', '5000.00', 'OP-SYN-0702'],
      ['OP-SYN-0702', 'no_effect', 'no_effect', '0.00', '0.00', null],
    ]);
    expect(await listed(f, ['--status', 'filed'])).toEqual([]);
    expect(await listed(f, ['--status', 'no_effect'])).toHaveLength(1);
  }, 240_000);

  it('the obligation is filed again naming that return, and the paper reads the new one', async () => {
    const second = { ...JULY, 'filed-on': '2026-09-12', acuse: 'OP-SYN-0703', 'in-favor': '1200.00' };
    const lone = await cli(record(second), f);
    expect(lone.exitCode).toBe(6);
    expect(lone.err).toContain('filing correct --replaces OP-SYN-0702');
    const again = await cli(correct({ ...second, replaces: 'OP-SYN-0702' }), f);
    expect(again.exitCode, again.err).toBe(0);
    // 8,000.00 − 1,200.00 = 6,800.00
    expect(await september(f)).toEqual({
      credited: '1200.00', returns: [{ acknowledgementNumber: 'OP-SYN-0703', period: '2026-07', amount: '1200.00' }], result: '6800',
    });
    expect((await listed(f)).map((x) => [x.acuse, x.status])).toEqual([
      ['OP-SYN-0701', 'amended'], ['OP-SYN-0702', 'amended'], ['OP-SYN-0703', 'filed'],
    ]);
    // July counts from the day it was filed again.
    expect(await filedChainOf(entityScope(f.tenantId, f.entityId), 'iva_monthly', '2026-07')).toMatchObject({
      firstFiledOn: '2026-09-12', firstAcknowledgement: 'OP-SYN-0703',
    });
    // The first July return left nothing to credit, even now that the month has a balance again.
    expect(await refusal(save(f, {
      period: '2026-08', filedOn: '2026-09-15', acknowledgementNumber: 'OP-SYN-0801',
      credits: [{ sourceAcknowledgement: 'OP-SYN-0701', amount: '1.00' }],
    }))).toBe('filed_return.credit_source_without_effect');
  }, 240_000);

  it('is refused while a later month credited its balance, and says which return to amend first', async () => {
    const b = await crearEntidadHermana(f, 'MNE-001-748 · credited');
    const scope = entityScope(b.tenantId, b.entityId);
    await save(b, { period: '2026-07', filedOn: '2026-08-14', acknowledgementNumber: 'OP-SYN-0701', balanceInFavor: '5000.00' });
    const credits = [{ sourceAcknowledgement: 'OP-SYN-0701', amount: '3000.00' }];
    await save(b, { period: '2026-08', filedOn: '2026-09-15', acknowledgementNumber: 'OP-SYN-0801', amountPayable: '5000.00', credits });
    for (const extra of [NONE, [...NONE, '--dry-run']]) {
      const r = await cli(correct({ ...JULY_NONE, 'filed-on': '2026-09-20' }, extra), b);
      expect(r.exitCode, r.err).toBe(4);
      expect(r.err).toMatch(/3000\.00 of that balance is already used/);
      expect(r.err).toContain('OP-SYN-0801');
    }
    expect(await count(b.entityId)).toEqual({ returns: 2, credits: 1 });

    // August is left without effect too: what it credited of July is free again, and then July can lose its own.
    await save(b, { period: '2026-08', filedOn: '2026-09-20', acknowledgementNumber: 'OP-SYN-0802', replacesAcknowledgement: 'OP-SYN-0801', withoutEffect: true });
    expect((await balancesInFavorBefore(scope, 'iva_monthly', '2026-09')).map((x) => [x.period, x.credited, availableOf(x).toFixed(2)]))
      .toEqual([['2026-07', '0.00', '5000.00']]);
    const july = await cli(correct({ ...JULY_NONE, 'filed-on': '2026-09-20' }, NONE), b);
    expect(july.exitCode, july.err).toBe(0);
    expect(await balancesInFavorBefore(scope, 'iva_monthly', '2026-09')).toEqual([]);
    // A month whose return has no effect is not a filed month for the corrections of the books either.
    expect((await censusNonDeductibleVat({ tenantId: b.tenantId, entityId: b.entityId })).filedMonths).toEqual([]);
  }, 240_000);

  it('what was paid with it is not a payment of the month, and the person is told', async () => {
    const d = await crearEntidadHermana(f, 'MNE-001-748 · paid');
    const scope = entityScope(d.tenantId, d.entityId);
    const january = { form: 'isr', period: '2026-01', 'filed-on': '2026-02-17', acuse: 'OP-ISR-1', payable: '12000.00', paid: '12000.00', 'paid-on': '2026-02-17' };
    const remittance = { ...january, form: 'withholdings', acuse: 'OP-RET-1', payable: '2067.00', 'withheld-vat': '1067.00', paid: '2067.00' };
    for (const x of [january, remittance]) expect((await cli(record(x), d)).exitCode).toBe(0);
    expect(await provisionalPaymentsBefore(scope, '2026-02')).toHaveLength(1);

    const none = { period: '2026-01', 'filed-on': '2026-03-02' };
    const isr = await cli(correct({ ...none, form: 'isr', replaces: 'OP-ISR-1', acuse: 'OP-ISR-2' }, NONE), d);
    expect(isr.exitCode, isr.err).toBe(0);
    expect(isr.err).toContain('12000.00 was paid with OP-ISR-1');
    const ret = await cli(correct({ ...none, form: 'withholdings', replaces: 'OP-RET-1', acuse: 'OP-RET-2' }, [...NONE, '--json']), d);
    expect(ret.exitCode, ret.err).toBe(0);
    expect(rowOf(ret)).toMatchObject({ return_type: 'no_effect', payable: '0.00', withheld_vat: '0.00', paid: null });
    expect(await provisionalPaymentsBefore(scope, '2026-02')).toEqual([]);
    expect(await withholdingsRemittedIn(scope, '2026-01')).toBeNull();
    expect(await filedChainOf(scope, 'isr_provisional', '2026-01')).toBeNull();

    // Filed again: only what was paid with the new return counts.
    await save(d, { obligation: 'isr_provisional', period: '2026-01', filedOn: '2026-03-03', acknowledgementNumber: 'OP-ISR-3',
      amountPayable: '9000.00', amountPaid: '9000.00', paidOn: '2026-03-03', replacesAcknowledgement: 'OP-ISR-2' });
    await save(d, { obligation: 'withholdings', period: '2026-01', filedOn: '2026-03-03', acknowledgementNumber: 'OP-RET-3',
      amountPayable: '500.00', withheldVatPayable: '0', replacesAcknowledgement: 'OP-RET-2' });
    expect(await provisionalPaymentsBefore(scope, '2026-02')).toMatchObject([{ acknowledgementNumber: 'OP-ISR-3', amountPaid: '9000.00' }]);
    expect(await withholdingsRemittedIn(scope, '2026-01')).toMatchObject({ acknowledgementNumber: 'OP-RET-3', amountPaid: '0.00' });
  }, 240_000);

  it('a refund already asked is warned about, and does not take the balance of the return that files it again', async () => {
    const g = await crearEntidadHermana(f, 'MNE-001-748 · refund');
    const scope = entityScope(g.tenantId, g.entityId);
    const use = { obligation: 'iva_monthly', kind: 'refund_request', usedOn: '2026-09-11', reference: 'SYN-DEV' } as const;
    await save(g, { period: '2026-07', filedOn: '2026-08-14', acknowledgementNumber: 'OP-SYN-0701', balanceInFavor: '5000.00' });
    await recordBalanceUse(scope, { ...use, sourceAcknowledgement: 'OP-SYN-0701' });
    const r = await cli(correct({ ...JULY_NONE, 'filed-on': '2026-09-20' }, NONE), g);
    expect(r.exitCode, r.err).toBe(0);
    expect(r.err).toContain('the refund of the balance of OP-SYN-0701, 5000.00, was already asked');
    expect(await refusal(recordBalanceUse(scope, { ...use, sourceAcknowledgement: 'OP-SYN-0701' }))).toBe('filed_return.use_source_without_effect');

    await save(g, { period: '2026-07', filedOn: '2026-09-21', acknowledgementNumber: 'OP-SYN-0703', balanceInFavor: '800.00', replacesAcknowledgement: 'OP-SYN-0702' });
    const [july] = await balancesInFavorBefore(scope, 'iva_monthly', '2026-09');
    expect([july.acknowledgementNumber, july.refundRequested, availableOf(july).toFixed(2)]).toEqual(['OP-SYN-0703', '0.00', '800.00']);
  }, 240_000);

  it('refuses in words a figure, an obligation the rule does not cover, no return named and one already without effect', async () => {
    const h = await crearEntidadHermana(f, 'MNE-001-748 · refusals');
    await save(h, { period: '2026-07', filedOn: '2026-08-14', acknowledgementNumber: 'OP-SYN-0701', balanceInFavor: '5000.00' });
    await save(h, { obligation: 'diot', period: '2026-07', filedOn: '2026-08-14', acknowledgementNumber: 'OP-SYN-D1' });
    const figures = { payable: '0', 'in-favor': '0', 'withheld-vat': '0', 'capture-line': 'LC', paid: '1', 'paid-on': '2026-09-10', credit: 'OP:1' };
    for (const [flag, value] of Object.entries(figures)) {
      const r = await cli(correct({ ...JULY_NONE, [flag]: value }, NONE), h);
      expect(r.exitCode, flag).toBe(2);
      expect(r.err).toContain(`--${flag} does not go with --without-effect`);
    }
    expect((await cli(correct({ ...JULY_NONE, replaces: undefined }, NONE), h)).exitCode).toBe(2);
    const diot = await cli(correct({ ...JULY_NONE, form: 'diot', replaces: 'OP-SYN-D1' }, NONE), h);
    expect(diot.exitCode).toBe(4);
    expect(diot.err).toContain('RMF 2.8.3.3');

    const none = { period: '2026-07', filedOn: '2026-09-10', acknowledgementNumber: 'OP-SYN-0702', withoutEffect: true };
    expect(await refusal(save(h, none))).toBe('filed_return.without_effect_names_none');
    expect(await refusal(save(h, { ...none, replacesAcknowledgement: 'OP-SYN-0701', balanceInFavor: '1.00' })))
      .toBe('filed_return.without_effect_states_no_amount');
    await save(h, { ...none, replacesAcknowledgement: 'OP-SYN-0701' });
    expect(await refusal(save(h, { ...none, acknowledgementNumber: 'OP-SYN-0704', replacesAcknowledgement: 'OP-SYN-0702' })))
      .toBe('filed_return.already_without_effect');
    expect(await count(h.entityId)).toEqual({ returns: 3, credits: 0 });
  }, 240_000);
});
