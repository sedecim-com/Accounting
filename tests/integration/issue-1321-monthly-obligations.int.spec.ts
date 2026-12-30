import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { Command } from 'commander';
import { query, closeDatabase } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { registerObligationCommand } from '../../src/cli/obligation-command.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { createInvoice, issueInvoice } from '../../src/services/ar/invoice-service.js';
import { recordVendorPayment } from '../../src/services/payments/payment-service.js';
import { recordFiledReturn, type FiledReturnFiling } from '../../src/services/fiscal/filed-returns.js';
import { monthlyObligations, type MonthlyObligation } from '../../src/services/fiscal/monthly-obligations.js';
import { recordIncomeTaxInput } from '../../src/services/fiscal/provisional-income-tax-inputs.js';
import { reopenPolicy, resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { archivarArtefacto } from '../../src/services/sat/anexo24/artefactos.js';
import { seedBill } from './helpers/seeded-bill.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// #1321 · THE MONTHLY RETURNS OF A MONTH, AND WHETHER EACH WAS FILED WELL
//
// A company of the general regime, March 2026, every figure by hand:
//   sale      10,000.00 + 1,600.00 of IVA, collected on issue (PUE)
//   fees       2,000.00 +   320.00 of IVA, with 200.00 of ISR and 213.33 of
//              IVA withheld, paid the 20th
//   IVA       1,600.00 − (320.00 − 213.33) = 1,493.33 → 1,493
//   ISR       10,000.00 × 0.0875 × 30 % = 262.50 → 262 (CFF art. 20)
//   withheld  200.00 + 213.33 = 413.33
// The RFC's sixth digit is 5: three working days after Friday 17 April, so
// the payments are due on Wednesday 22 April. The DIOT, on 30 April. The trial
// balance, the third working day of May: 4, 6 and 7 (the 1st and the 5th are
// not working days).
//
// What was filed: the IVA for 1,393 (100 less than the books), the ISR well,
// the DIOT on 4 May (late), the trial balance on 6 May with a different file
// generated after; the withholdings are missing.
// ============================================================

let f: Fixture;
let bank: string;
let customerId: string;
let vendorId: string;
const same = (x: string): string => x;
const plain = { dim: same, bold: same, cyan: same, red: same, green: same, yellow: same };

interface CliResult { exitCode?: number; out: string; err: string }

async function cli(argv: string[], fx: Fixture = f): Promise<CliResult> {
  const r: CliResult = { out: '', err: '' };
  const write = process.stdout.write.bind(process.stdout);
  const writeErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((c: string | Uint8Array) => { r.out += String(c); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => { r.err += String(c); return true; }) as typeof process.stderr.write;
  try {
    const p = new Command('mnemosyne');
    registerObligationCommand(p, {
      palette: plain,
      shutdown: (c: number) => { r.exitCode = c; },
      reportError: (e: unknown) => { r.err += `${(e as Error).message}\n`; },
    });
    await p.parseAsync(['node', 'mnemosyne', 'obligation', 'list', ...argv, '-e', fx.entityId, '-t', fx.tenantId]);
  } finally {
    process.stdout.write = write;
    process.stderr.write = writeErr;
  }
  return r;
}

const file = (filing: FiledReturnFiling, fx: Fixture = f) => recordFiledReturn(entityScope(fx.tenantId, fx.entityId), filing);

async function month(period: string, today = '2026-12-22', fx: Fixture = f): Promise<Record<string, MonthlyObligation>> {
  const { obligations } = await monthlyObligations({ tenantId: fx.tenantId, entityId: fx.entityId }, { period, today });
  return Object.fromEntries(obligations.map((o) => [o.obligation, o]));
}
const failing = (o: MonthlyObligation): string[] => o.findings.filter((x) => x.fails).map((x) => x.code);
const notes = (o: MonthlyObligation): string[] => o.findings.filter((x) => !x.fails).map((x) => x.code);

async function company(name: string, taxId: string, regime: string | null): Promise<Fixture> {
  const fx = await crearInquilino(name);
  await seedPolicies({ tenantId: fx.tenantId });
  await query('UPDATE legal_entities SET tax_id = $2, tax_regime = $3 WHERE id = $1', [fx.entityId, taxId, regime]);
  return fx;
}

async function bankAndVendor(fx: Fixture): Promise<{ bank: string; vendorId: string }> {
  const ids = { bank: uuidv4(), vendorId: uuidv4() };
  await query(
    `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code, account_type)
     VALUES ($1,$2,'Cheques','Banco',$3,'MXN','checking')`,
    [ids.bank, fx.entityId, fx.roles.banco]
  );
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'V-1321', 'Synthetic Fees Vendor', 'SIN060101AB1', 'rfc', 'MXN', $3)`,
    [ids.vendorId, fx.entityId, fx.userId]
  );
  return ids;
}

async function sale(date: string): Promise<void> {
  const draft = await createInvoice({
    entity_id: f.entityId, customer_id: customerId, invoice_date: date, due_date: date, currency_code: 'MXN', terms: 'PUE',
    lines: [{ revenue_account_id: f.cuentas['4100'], description: 'Servicio', quantity: '1', unit_price: '10000', tax_rate: '16' }],
    created_by: f.userId,
  });
  await issueInvoice(draft.id, f.userId, { entityId: f.entityId });
}

const trialBalanceFile = (month: number, body: string) => archivarArtefacto({
  tenantId: f.tenantId, entityId: f.entityId, tipo: 'balanza', version: '1.3', rfc: 'SYN200315AB2', anio: 2026, mes: month,
  tipoEnvio: 'N', xml: `<balanza>${body}</balanza>`, politicaSellado: 'no_sellar', hallazgos: [], generadoPor: f.userId,
} as unknown as Parameters<typeof archivarArtefacto>[0]);

beforeAll(async () => {
  f = await company('#1321 · obligations', 'SYN200315AB2', '601');
  ({ bank, vendorId } = await bankAndVendor(f));
  customerId = uuidv4();
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, currency_code, created_by)
     VALUES ($1, $2, 'C-1321', 'Cliente Sintético SA', 'MXN', $3)`,
    [customerId, f.entityId, f.userId]
  );
  await recordIncomeTaxInput(entityScope(f.tenantId, f.entityId), {
    kind: 'profit_coefficient', value: '0.0875', sourceFiscalYear: 2025, sourceFiledOn: '2026-01-20',
    sourceDocument: 'Declaración anual 2025, operación 001321',
  });
  await sale('2026-03-05');
  const fees = await seedBill(f, {
    vendorId, method: 'PPD', vatCode: '1135', date: '2026-03-08', subtotal: '2000.00', vat: '320.00',
    withheld: { isr: '200.00', vat: '213.33' },
  });
  await recordVendorPayment({
    entityId: f.entityId, counterpartyId: vendorId, paymentAmount: '1906.67', paymentDate: '2026-03-20', paymentMethod: 'spei',
    bankAccountId: bank, applications: [{ documentId: fees.id, amountApplied: '1906.67' }],
  }, f.userId);

  await file({ obligation: 'iva_monthly', period: '2026-03', filedOn: '2026-04-17', acknowledgementNumber: 'OP-SYN-IVA03',
    captureLine: 'LC-SYN-IVA03', amountPayable: '1393.00', amountPaid: '1393.00', paidOn: '2026-04-17' });
  await file({ obligation: 'isr_provisional', period: '2026-03', filedOn: '2026-04-17', acknowledgementNumber: 'OP-SYN-ISR03',
    captureLine: 'LC-SYN-ISR03', amountPayable: '262.00', amountPaid: '262.00', paidOn: '2026-04-17' });
  await file({ obligation: 'diot', period: '2026-03', filedOn: '2026-05-04', acknowledgementNumber: 'OP-SYN-DIOT03' });
  await file({ obligation: 'e_accounting', period: '2026-03', filedOn: '2026-05-06', acknowledgementNumber: 'OP-SYN-CE03' });
  await trialBalanceFile(3, 'as generated today, long after 6 May');
}, 240_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('one missing, one late, one that differs from the books, one well filed', () => {
  it('says so in one row each, with its due day and its acknowledgement', async () => {
    const m = await month('2026-03');
    expect(m.withholdings).toMatchObject({ applies: 'yes', status: 'due', filed: null, books: '413.00' });
    expect(m.withholdings.due).toMatchObject({ on: '2026-04-22', baseOn: '2026-04-20', extension: { digit: 5, days: 3 } });
    expect(failing(m.withholdings)).toEqual(['not_filed']);

    expect(m.diot).toMatchObject({ applies: 'yes', status: 'filed', due: { on: '2026-04-30', extension: null } });
    expect(failing(m.diot)).toEqual(['filed_late']);

    expect(m.iva_monthly).toMatchObject({ status: 'filed', declared: '1393.00', books: '1493.00', difference: '-100.00' });
    expect(failing(m.iva_monthly)).toEqual(['amount_differs']);

    expect(m.isr_provisional).toMatchObject({ applies: 'yes', status: 'filed', declared: '262.00', difference: '0.00', findings: [] });
    expect(m.isr_provisional.filed?.acknowledgementNumber).toBe('OP-SYN-ISR03');

    expect(m.ieps_monthly).toMatchObject({ applies: 'no', status: 'waived', findings: [], why: { key: 'obligation.why.ieps_not_answered' } });

    expect(m.e_accounting).toMatchObject({ applies: 'yes', status: 'filed', due: { on: '2026-05-07' } });
    expect(failing(m.e_accounting)).toEqual(['file_changed_after_filing']);
  });

  it('before the due day nothing is missing yet', async () => {
    expect(await month('2026-03', '2026-04-22')).toMatchObject({ withholdings: { status: 'pending', findings: [] } });
    expect(await month('2026-03', '2026-04-23')).toMatchObject({ withholdings: { status: 'due' } });
  });

  it('--check prints the list and exits 4; without it, 0; --status hides rows and excuses none', async () => {
    const listed = await cli(['--period', '2026-03', '--json']);
    expect(listed.exitCode, listed.err).toBe(0);
    const rows = (JSON.parse(listed.out) as { rows: Array<Record<string, string>> }).rows;
    expect(rows).toHaveLength(6);
    expect(rows[0]).toMatchObject({ obligation: 'iva_monthly', acknowledgement: 'OP-SYN-IVA03', filed_on: '2026-04-17',
      declared: '1393.00', books: '1493.00', difference: '-100.00', findings: 'amount_differs' });

    const checked = await cli(['--period', '2026-03', '--check', '--status', 'waived', '--json']);
    expect(checked.exitCode).toBe(4);
    expect((JSON.parse(checked.out) as { rows: unknown[] }).rows).toHaveLength(1);

    const cut = await cli(['--period', '2026-03', '--check', '--limit', '2', '--json']);
    expect(cut.exitCode).toBe(4);
    expect(JSON.parse(cut.out)).toMatchObject({ total: 6, truncated: true, rows: [{}, {}] });

    const table = await cli(['--period', '2026-03']);
    expect(table.err).toContain('INFONAVIT');
    expect(table.err).toContain('LIVA art. 5o.-D');
  });

  it('refuses a month and a state that are not one', async () => {
    expect((await cli(['--period', '2026-13'])).exitCode).toBe(2);
    expect((await cli(['--period', '2026-03', '--status', 'late'])).exitCode).toBe(2);
  });

  it('writes nothing', async () => {
    const count = async () => (await query<{ n: string }>(
      `SELECT (SELECT count(*) FROM filed_tax_returns WHERE entity_id = $1) + (SELECT count(*) FROM journal_entries WHERE entity_id = $1)
            + (SELECT count(*) FROM sat_anexo24_artefactos WHERE entity_id = $1) AS n`, [f.entityId])).rows[0].n;
    const before = await count();
    await cli(['--period', '2026-03', '--check']);
    expect(await count()).toBe(before);
  });
});

describe('payment and amendments', () => {
  it('names what is short, then takes the payments of the whole chain, and keeps the first filing day', async () => {
    await file({ obligation: 'withholdings', period: '2026-03', filedOn: '2026-04-30', acknowledgementNumber: 'OP-SYN-RET03',
      captureLine: 'LC-SYN-RET03', amountPayable: '413.00', withheldVatPayable: '13.00', amountPaid: '300.00', paidOn: '2026-04-30' });
    const short = (await month('2026-03')).withholdings;
    expect(failing(short)).toEqual(['filed_late', 'paid_short', 'paid_late', 'withheld_vat_differs']);

    await file({ obligation: 'withholdings', period: '2026-03', filedOn: '2026-05-10', acknowledgementNumber: 'OP-SYN-RET03B',
      replacesAcknowledgement: 'OP-SYN-RET03', captureLine: 'LC-SYN-RET03B', amountPayable: '413.00', withheldVatPayable: '213.00',
      amountPaid: '113.00', paidOn: '2026-05-10' });
    const whole = (await month('2026-03')).withholdings;
    expect(whole.chain).toMatchObject({ firstFiledOn: '2026-04-30', amountPaid: '413.00',
      payments: [{ on: '2026-04-30', amount: '300.00' }, { on: '2026-05-10', amount: '113.00' }] });
    expect(failing(whole)).toEqual(['filed_late', 'paid_late']);
  });

  it('an amendment after the due day does not make the month late', async () => {
    await file({ obligation: 'iva_monthly', period: '2026-03', filedOn: '2026-05-10', acknowledgementNumber: 'OP-SYN-IVA03B',
      replacesAcknowledgement: 'OP-SYN-IVA03', captureLine: 'LC-SYN-IVA03B', amountPayable: '1493.00', amountPaid: '100.00', paidOn: '2026-05-10' });
    expect((await month('2026-03')).iva_monthly.findings).toEqual([]);
  });

  it('a payable return with no payment recorded is named only after its due day', async () => {
    await file({ obligation: 'ieps_monthly', period: '2026-03', filedOn: '2026-04-10', acknowledgementNumber: 'OP-SYN-IEPS03',
      captureLine: 'LC-SYN-IEPS03', amountPayable: '50.00' });
    expect(failing((await month('2026-03', '2026-04-22')).ieps_monthly)).toEqual([]);
    const after = (await month('2026-03')).ieps_monthly;
    expect(failing(after)).toEqual(['not_paid']);
    expect(notes(after)).toEqual(['amount_not_compared']);
  });
});

describe('a month filed well', () => {
  // April: the same sale. IVA 1,600.00 − 213.33, withheld in March and remitted by OP-SYN-RET03B → 1,386.67 → 1,387.
  // ISR 20,000.00 × 0.0875 × 30 % = 525.00 − 262.00 paid for March = 263.00. No withholding and no payment to a vendor.
  it('credits the withheld IVA whose remittance the record holds, and --check exits 0', async () => {
    await sale('2026-04-06');
    await file({ obligation: 'iva_monthly', period: '2026-04', filedOn: '2026-05-18', acknowledgementNumber: 'OP-SYN-IVA04',
      captureLine: 'LC-SYN-IVA04', amountPayable: '1387.00', amountPaid: '1387.00', paidOn: '2026-05-18' });
    await file({ obligation: 'isr_provisional', period: '2026-04', filedOn: '2026-05-20', acknowledgementNumber: 'OP-SYN-ISR04',
      captureLine: 'LC-SYN-ISR04', amountPayable: '263.00', amountPaid: '263.00', paidOn: '2026-05-20' });
    await file({ obligation: 'e_accounting', period: '2026-04', filedOn: '2026-06-02', acknowledgementNumber: 'OP-SYN-CE04' });

    const m = await month('2026-04');
    expect(m.iva_monthly).toMatchObject({ declared: '1387.00', books: '1387.00', findings: [] });
    // Nothing withheld: the law asks for no return, the compliance opinion may. It is named, and it does not fail the check.
    expect(m.withholdings).toMatchObject({ applies: 'unknown', status: 'due', why: { key: 'obligation.why.withholdings_nothing' } });
    expect(notes(m.withholdings)).toEqual(['not_filed_applies_unknown']);
    // Filed on the 20th: in time by the sixth digit alone, and the list says so.
    expect(notes(m.isr_provisional)).toEqual(['extension_used']);
    expect(notes(m.e_accounting)).toEqual(['no_file_generated']);
    // No payment to a vendor: nobody guesses.
    expect(m.diot).toMatchObject({ applies: 'unknown', status: 'due' });
    const checked = await cli(['--period', '2026-04', '--check', '--json']);
    expect(checked.exitCode, checked.err).toBe(0);
  });
});

describe('what the system cannot know, and whose returns these are', () => {
  it('a withholding booked in one month and paid in another is not compared, and an unpaid one is not missing', async () => {
    const late = await seedBill(f, {
      vendorId, method: 'PPD', vatCode: '1135', date: '2026-07-08', subtotal: '1000.00', vat: '160.00', withheld: { isr: '100.00', vat: '106.67' },
    });
    await recordVendorPayment({
      entityId: f.entityId, counterpartyId: vendorId, paymentAmount: '953.33', paymentDate: '2026-08-14', paymentMethod: 'spei',
      bankAccountId: bank, applications: [{ documentId: late.id, amountApplied: '953.33' }],
    }, f.userId);
    const july = (await month('2026-07')).withholdings;
    expect(july).toMatchObject({ applies: 'unknown', status: 'due', why: { params: { unpaid: 1, earlier: 0 } } });
    expect(failing(july)).toEqual([]);
    const august = (await month('2026-08')).withholdings;
    expect(august).toMatchObject({ applies: 'yes', books: null });
    expect(failing(august)).toEqual(['not_filed']);
    expect(notes(august)).toEqual(['amount_not_known']);
  });

  it('a month with no posted entry is not known, never "does not apply"', async () => {
    const m = await month('2026-02');
    for (const o of [m.iva_monthly, m.withholdings, m.diot]) {
      expect(o).toMatchObject({ applies: 'unknown', why: { key: 'obligation.why.month_not_booked' } });
    }
    expect((await cli(['--period', '2026-02'])).exitCode).toBe(0);
  });

  it('RESICO is relieved of the DIOT and of the accounting; an entity with no regime is asked for it', async () => {
    const resico = await company('#1321 · RESICO', 'SYN200315AB2', '626');
    const m = await month('2026-03', '2026-12-22', resico);
    expect(m.diot).toMatchObject({ applies: 'no', status: 'waived', why: { key: 'obligation.why.relief_resico' } });
    expect(m.e_accounting).toMatchObject({ applies: 'no', status: 'waived' });
    expect(m.isr_provisional).toMatchObject({ applies: 'yes', why: { params: { article: 'LISR art. 211' } } });

    // Relieved of the DIOT, it files one of its own accord on 4 May: its day was 30 April.
    await file({ obligation: 'diot', period: '2026-03', filedOn: '2026-05-04', acknowledgementNumber: 'OP-SYN-DIOT626' }, resico);
    const { diot } = await month('2026-03', '2026-12-22', resico);
    expect(diot).toMatchObject({ applies: 'no', status: 'filed', findings: [{ code: 'filed_late', fails: false, message: {
      key: 'obligation.finding.filed_late_not_asked', params: { acknowledgement: 'OP-SYN-DIOT626', filed_on: '2026-05-04', due_on: '2026-04-30' },
    } }] });

    // The company of the books files the IEPS of February on 7 April and leaves 30.00 of 100.00 unpaid. It was due
    // on Monday 23 March: the third working day after the 17th is a Friday, and a payment moves on (CFF art. 12).
    // Nobody answered the panel, so "does not apply" is only its default and the late return fails.
    await file({ obligation: 'ieps_monthly', period: '2026-02', filedOn: '2026-04-07', acknowledgementNumber: 'OP-SYN-IEPS02',
      captureLine: 'LC-SYN-IEPS02', amountPayable: '100.00', amountPaid: '70.00', paidOn: '2026-04-07' });
    expect(failing((await month('2026-02')).ieps_monthly)).toEqual(['filed_late', 'paid_short', 'paid_late']);
    // Answered that it is no taxpayer of it, the date is told; what it left to pay still fails.
    await resolvePolicy(entityScope(f.tenantId, f.entityId), 'tratamiento_ieps', 'costo', f.userId, 'test');
    const { ieps_monthly: ieps } = await month('2026-02');
    expect(ieps).toMatchObject({ applies: 'no', status: 'filed', due: { on: '2026-03-23' } });
    expect(failing(ieps)).toEqual(['paid_short', 'paid_late']);
    expect(notes(ieps)).toContain('filed_late');

    const rif = await month('2026-03', '2026-12-22', await company('#1321 · RIF', 'SYNA200315AB2', '621'));
    for (const o of [rif.diot, rif.e_accounting, rif.isr_provisional]) expect(o.applies).toBe('unknown');

    const nobody = await company('#1321 · no regime', 'XAXX010101000', null);
    const n = await month('2026-03', '2026-12-22', nobody);
    expect(n.isr_provisional).toMatchObject({ applies: 'unknown', why: { key: 'obligation.why.regime_missing' } });
    expect(n.isr_provisional.due.extension, 'a generic RFC takes no extension').toBeNull();
  });

  // An individual with a bill of 1,000.00 + 160.00 of IVA paid in March 2026, read under one regime or another.
  async function individualWithAPaidBill(name: string) {
    const person = await company(name, 'SYNA200315AB2', '612');
    const theirs = await bankAndVendor(person);
    const bill = await seedBill(person, {
      vendorId: theirs.vendorId, method: 'PPD', vatCode: '1135', date: '2026-03-08', subtotal: '1000.00', vat: '160.00',
    });
    await recordVendorPayment({
      entityId: person.entityId, counterpartyId: theirs.vendorId, paymentAmount: '1160.00', paymentDate: '2026-03-20',
      paymentMethod: 'spei', bankAccountId: theirs.bank, applications: [{ documentId: bill.id, amountApplied: '1160.00' }],
    }, person.userId);
    return { person, as: async (regime: string, period = '2026-03', today = '2026-12-22') => {
      await query('UPDATE legal_entities SET tax_regime = $2 WHERE id = $1', [person.entityId, regime]);
      return month(period, today, person);
    } };
  }

  // RMF 2026, rule 2.8.1.17: individuals of the LISR's Title IV, Chapter II, Sections I (612) and III (625, the
  // platforms), and Chapter III (606), are relieved of both while last year's income was up to 4,000,000.00.
  // Regime 625 has two facts more that the system does not hold (LIVA art. 18-M): while its option of taking the
  // platform's withholding as final is in force, it owes no DIOT (fr. VI), and a monthly IVA return only for what it
  // collected directly (second paragraph).
  it('an individual whose relief hangs on what the system does not hold is not known in a month with payments, never missing', async () => {
    const { as } = await individualWithAPaidBill('#1820 · individual');
    const answers: Array<[regime: string, iva: [applies: string, why: string], diot: string]> = [
      ['612', ['yes', 'iva'], 'relief_by_income'],
      ['606', ['unknown', 'iva_quarterly_option'], 'relief_by_income'],
      ['625', ['unknown', 'iva_platforms_option'], 'diot_platforms'],
    ];
    for (const [regime, [ivaApplies, iva], diot] of answers) {
      const m = await as(regime);
      expect(m.diot, regime).toMatchObject({ applies: 'unknown', why: { key: `obligation.why.${diot}`, params: { rmf: 'RMF 2026' } } });
      expect(m.e_accounting, regime).toMatchObject({ applies: 'unknown', why: { key: 'obligation.why.relief_by_income', params: { regime } } });
      expect(m.iva_monthly, regime).toMatchObject({ applies: ivaApplies, why: { key: `obligation.why.${iva}` } });
      expect([m.diot, m.e_accounting, m.iva_monthly].flatMap(failing), regime).toEqual(ivaApplies === 'yes' ? ['not_filed'] : []);
    }
    // Both fall due in 2027, whose RMF nobody read; the option of regime 625 comes from the LIVA and is still named.
    const december = await as('625', '2026-12', '2027-02-02');
    expect(december.diot.why).toEqual({ key: 'obligation.why.diot_platforms_rmf_not_read', params: { year: 2027 } });
    expect(december.e_accounting.why).toEqual({ key: 'obligation.why.relief_rmf_not_read', params: { regime: '625', year: 2027 } });
  });

  // With the option in force the return is 8 % of what was collected directly, nothing credited: 1,000.00 give 80.00,
  // and the books, the general method, give -160.00.
  it('of regime 625, a return that is not the whole IVA of the books, or a blocked paper, is told and never fails', async () => {
    const { person, as } = await individualWithAPaidBill('#1820 · option in force');
    const tenant = { tenantId: person.tenantId };
    await resolvePolicy(tenant, 'iva_creditable_proration', 'annual', person.userId, 'synthetic: 2025 collected nothing, so the paper is blocked');
    const blocked = (await as('625')).iva_monthly;
    expect(blocked).toMatchObject({ applies: 'unknown', books: null, why: { key: 'obligation.why.iva_platforms_option' } });
    expect(failing(blocked)).toEqual([]);
    expect(blocked.findings.map((x) => x.message.key)).toEqual(['obligation.finding.not_filed_applies_unknown', 'obligation.books.paper_blocked']);
    await reopenPolicy(tenant, 'iva_creditable_proration');

    await file({ obligation: 'iva_monthly', period: '2026-03', filedOn: '2026-04-17', acknowledgementNumber: 'OP-SYN-PLT03',
      captureLine: 'LC-SYN-PLT03', amountPayable: '80.00', amountPaid: '80.00', paidOn: '2026-04-17' }, person);
    const withOption = (await as('625')).iva_monthly;
    expect(withOption).toMatchObject({ status: 'filed', declared: '80.00', books: '-160.00', difference: '240.00' });
    expect(withOption.findings).toMatchObject([
      { code: 'amount_differs', fails: false, message: { key: 'obligation.finding.amount_differs_platforms_option' } },
    ]);
    expect(failing((await as('612')).iva_monthly)).toEqual(['amount_differs']);
  });

  it('refuses a foreign entity and one of another tenant', async () => {
    const us = await crearInquilino('#1321 · US', { pais: 'US' });
    await expect(month('2026-03', '2026-12-22', us)).rejects.toMatchObject({ messageKey: { key: 'obligation.list.entity_not_mexican' } });
    await expect(monthlyObligations({ tenantId: us.tenantId, entityId: f.entityId }, { period: '2026-03', today: '2026-12-22' }))
      .rejects.toMatchObject({ statusCode: 404 });
  });
});
