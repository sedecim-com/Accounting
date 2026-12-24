import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Command } from 'commander';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { seedBill, type SeededBill } from './helpers/seeded-bill.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { applyVendorPayment, recordVendorPayment, unapplyVendorPayment } from '../../src/services/payments/payment-service.js';
import { seedLegalParameters } from '../../src/services/jurisdiction/legal-parameters-seed.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { registerPaymentCommands } from '../../src/cli/payment-command.js';
import { exitCodeFor } from '../../src/cli/kernel/index.js';
import { resetDeclarations } from '../../src/cli/kernel/risk.js';

/**
 * MNE-001-744 (#1408) · `payment show`: a vendor payment with its applications
 * and the day of each, the withholdings of the bills it pays as the ledger
 * posted them, its bank reference and its entry. The leaf runs in-process
 * against Postgres. All data is synthetic; every figure is worked by hand.
 */

let mx: Fixture;
let other: Fixture;
let vendorId: string;
let bank: string;
const pass = (s: string) => s;
const plain = { dim: pass, bold: pass, cyan: pass, red: pass, green: pass, yellow: pass };

interface Shown {
  payment_number: string;
  journal_entry_number: string | null;
  reference_number: string | null;
  bank_account: string | null;
  applications: { bill_number: string; applied_on: string; amount_applied: string; vat_withheld_parked: string | null; live: boolean; unapplied_on: string | null; unapply_reason: string | null }[];
  withholdings: { bill_number: string; account_code: string; amount: string; currency_code: string }[];
  withholdings_not_located: string[];
}

/** Runs `payment show <ref>` as the binary would, scoped to `f`. */
async function run(ref: string, f: Fixture, flags: string[]): Promise<{ out: string; errors: unknown[] }> {
  const out: string[] = [];
  const errors: unknown[] = [];
  const stdout = process.stdout.write.bind(process.stdout);
  const stderr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((c: string | Uint8Array) => { out.push(String(c)); return true; }) as typeof process.stdout.write;
  process.stderr.write = (() => true) as typeof process.stderr.write;
  try {
    resetDeclarations();
    const program = new Command('mnemosine');
    registerPaymentCommands(program, { palette: plain, shutdown: () => undefined, reportError: (e: unknown) => { errors.push(e); } });
    await program.parseAsync(['node', 'mnemosine', 'payment', 'show', ref, '-e', f.entityId, '-t', f.tenantId, ...flags]);
  } finally {
    process.stdout.write = stdout;
    process.stderr.write = stderr;
  }
  return { out: out.join(''), errors };
}

async function show(ref: string): Promise<Shown> {
  const { out, errors } = await run(ref, mx, ['--json']);
  if (errors.length > 0) throw errors[0];
  return (JSON.parse(out) as { rows: Shown[] }).rows[0];
}

async function bill(date: string, extra: Partial<SeededBill> = {}): Promise<{ id: string; number: string }> {
  const { id } = await seedBill(mx, { vendorId, method: 'PPD', vatCode: '1135', date, ...extra });
  const r = await query<{ bill_number: string }>(`SELECT bill_number FROM bills WHERE id = $1 AND entity_id = $2`, [id, mx.entityId]);
  return { id, number: r.rows[0].bill_number };
}

const pay = (amount: string, date: string, billId?: string) =>
  recordVendorPayment({
    entityId: mx.entityId, counterpartyId: vendorId, paymentAmount: amount, paymentDate: date, paymentMethod: 'spei',
    bankAccountId: bank, referenceNumber: 'SPEI-744',
    ...(billId ? { applications: [{ documentId: billId, amountApplied: amount }] } : { applications: [], onAccount: true }),
  }, mx.userId);

const fees = (date: string) =>
  bill(date, { subtotal: '10000.00', vat: '1600.00', withheld: { isr: '1000.00', vat: '1066.67' } });

apartarCatalogos('legal_parameters');

beforeAll(async () => {
  await seedLegalParameters();
  mx = await crearInquilino('MNE-001-744 payment show MX');
  other = await crearInquilino('MNE-001-744 another firm MX');
  await seedPolicies({ tenantId: mx.tenantId, entityId: mx.entityId });
  [vendorId, bank] = [uuidv4(), uuidv4()];
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'V-744', 'Synthetic Shown Vendor SA', 'SIN060101AB1', 'rfc', 'MXN', $3)`,
    [vendorId, mx.entityId, mx.userId]
  );
  await query(
    `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code, account_type)
     VALUES ($1,$2,'Operativa','Banco',$3,'MXN','checking')`,
    [bank, mx.entityId, mx.roles.banco]
  );
}, 240_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('payment show (MNE-001-744)', () => {
  it('S1 · applied on two days: each application says its own, with the reference, the bank account and the entry', async () => {
    const [a, b] = [await bill('2026-03-10'), await bill('2026-03-11')];
    const vp = await pay('2320.00', '2026-03-20');
    await applyVendorPayment(mx.entityId, vp.paymentId, [{ documentId: a.id, amountApplied: '1160.00' }], mx.userId, { date: '2026-04-10' });
    await applyVendorPayment(mx.entityId, vp.paymentId, [{ documentId: b.id, amountApplied: '1160.00' }], mx.userId, { date: '2026-05-10' });

    const shown = await show(vp.paymentNumber);
    expect(shown.applications.map((x) => [x.bill_number, x.applied_on, x.amount_applied, x.live])).toEqual([
      [a.number, '2026-04-10', '1160.00', true],
      [b.number, '2026-05-10', '1160.00', true],
    ]);
    expect(shown).toMatchObject({
      reference_number: 'SPEI-744', bank_account: 'Operativa', journal_entry_number: vp.journalEntry?.entry_number,
      withholdings: [], withholdings_not_located: [],
    });
    // By id, the same payment; and the terminal prints both days.
    expect(await show(vp.paymentId)).toEqual(shown);
    const table = await run(vp.paymentNumber, mx, []);
    expect(table.errors).toEqual([]);
    for (const text of ['2026-04-10', '2026-05-10', 'SPEI-744', 'Operativa', String(vp.journalEntry?.entry_number)]) expect(table.out).toContain(text);
  });

  it('S2 · a row written before migration 344 stores no day: it shows the date of its payment', async () => {
    const b = await bill('2026-03-12');
    const vp = await pay('1160.00', '2026-03-25', b.id);
    await query(
      `UPDATE payment_applications SET applied_on = NULL
        WHERE payment_id = (SELECT id FROM vendor_payments WHERE id = $1 AND entity_id = $2)`,
      [vp.paymentId, mx.entityId]
    );
    expect((await show(vp.paymentNumber)).applications.map((x) => x.applied_on)).toEqual(['2026-03-25']);
  });

  it('S3 · an unapplied application stays, marked, with the day it was undone and why', async () => {
    const b = await bill('2026-03-13');
    const vp = await pay('1160.00', '2026-03-26', b.id);
    await unapplyVendorPayment(mx.entityId, vp.paymentId, { billId: b.id, reason: 'Synthetic: wrong bill', date: '2026-04-02' }, mx.userId);
    expect((await show(vp.paymentNumber)).applications).toMatchObject([
      { applied_on: '2026-03-26', live: false, unapplied_on: '2026-04-02', unapply_reason: 'Synthetic: wrong bill' },
    ]);
  });

  it('S4 · the withholdings are the credits the entry of the bill posted, and what the payment parked of the VAT', async () => {
    const b = await fees('2026-03-14');
    const vp = await pay('9533.33', '2026-03-27', b.id);
    const shown = await show(vp.paymentNumber);
    expect(shown.withholdings.map((w) => [w.bill_number, w.account_code, w.amount, w.currency_code])).toEqual([
      [b.number, '2141', '1000.00', 'MXN'],
      [b.number, '2142', '1066.67', 'MXN'],
    ]);
    expect(shown.applications.map((x) => x.vat_withheld_parked)).toEqual(['1066.67']);
    expect(shown.withholdings_not_located).toEqual([]);
  });

  it('S5 · a bill whose CFDI withheld and whose entry credits no withholding account of today is named, never shown as zero', async () => {
    const b = await fees('2026-03-15');
    const vp = await pay('9533.33', '2026-03-28', b.id);
    const moved = await query<{ id: string; account_id: string }>(
      `SELECT id, account_id FROM account_roles WHERE entity_id = $1 AND role IN ('isr_retenido_por_pagar', 'iva_retenido_por_pagar')`,
      [mx.entityId]
    );
    const point = (id: string, account: string) =>
      query(`UPDATE account_roles SET account_id = $1 WHERE id = $2 AND entity_id = $3`, [account, id, mx.entityId]);
    try {
      for (const r of moved.rows) await point(r.id, mx.cuentas['2120']);
      const shown = await show(vp.paymentNumber);
      expect(shown.withholdings).toEqual([]);
      expect(shown.withholdings_not_located).toEqual([b.number]);
    } finally {
      for (const r of moved.rows) await point(r.id, r.account_id);
    }
  });

  it('S6 · the payment of another entity is not found, by number or by id', async () => {
    const vp = await pay('100.00', '2026-03-29');
    for (const ref of [vp.paymentNumber, vp.paymentId]) {
      const { out, errors } = await run(ref, other, ['--json']);
      expect(out).toBe('');
      expect(errors.map((e) => [exitCodeFor(e), (e as { code?: string }).code])).toEqual([[3, 'RESOURCE_NOT_FOUND']]);
    }
  });
});
