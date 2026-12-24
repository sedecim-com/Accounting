import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Command } from 'commander';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { createJournalEntry, drainAttestations } from '../../src/services/accounting/posting.js';
import { createInvoice, issueInvoice } from '../../src/services/ar/invoice-service.js';
import { approveBill } from '../../src/services/ap/bill-service.js';
import { recordVendorPayment } from '../../src/services/payments/payment-service.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { JournalEntryType } from '../../src/types/index.js';
import { generateFilingWorkpaper, type FilingWorkpaper, type FormSection } from '../../src/services/fiscal/filing-workpaper.js';
import { registerFilingWorkpaperCommand } from '../../src/cli/filing-workpaper-command.js';
import { ExitCode } from '../../src/cli/kernel/index.js';

// ============================================================
// MNE-001-631 · FROM JANUARY 2024 THE BASES ARE WHAT IS CAPTURED
// (#1405; #308, comment 6942738922, section 1)
//
// May 2026, by hand:
//   PUE sale 1 003.20 at 16 % → IVA 160.51; PUE sale 500 exempt
//   PUE bill 1 000 + 160 IVA, paid in the month
//   mixed activities: the month's proportion 1 003.20 / 1 503.20 credits the 160
// The check line of the 16 % charged: 1 003 whole × 16 % = 160.48 → 160, one
// peso below the ledger's 161: the tool would determine less tax, a warning
// that asks for review. The creditable 16 %: 1 000 × 16 % = 160, as the ledger.
// The settlement is the one the paper gave before this task, figure by figure.
// ============================================================

let f: Fixture;
let may: FilingWorkpaper;
let tmpRoot: string;

const iva = (wp: FilingWorkpaper): FormSection => wp.sections.find((s) => s.form === 'iva')!;
const line = (wp: FilingWorkpaper, key: string) => iva(wp).lines.find((l) => l.key === key);

/** What the paper settled before MNE-001-631, for this month: every settlement line, and the result. */
const BEFORE = {
  lines: [
    ['charged.tasa16.base', '1003.20', '1003'],
    ['charged.tasa16.iva', '160.51', '161'],
    ['charged.tasa8.base', '0.00', '0'],
    ['charged.tasa8.iva', '0.00', '0'],
    ['charged.tasa0.base', '0.00', '0'],
    ['charged.tasa0.iva', '0.00', '0'],
    ['charged.exento.base', '500.00', '500'],
    ['charged.exento.iva', '0.00', '0'],
    ['charged.no_objeto.base', '0.00', '0'],
    ['creditable.tasa16.base', '1000.00', '1000'],
    ['creditable.tasa16.iva', '160.00', '160'],
    ['creditable.tasa8.base', '0.00', '0'],
    ['creditable.tasa8.iva', '0.00', '0'],
    ['creditable.tasa0.base', '0.00', '0'],
    ['creditable.tasa0.iva', '0.00', '0'],
    ['creditable.exento.base', '0.00', '0'],
    ['creditable.exento.iva', '0.00', '0'],
    ['creditable.prorated', '106.78', '107'],
    ['withheld_by_customers', '0.00', '0'],
    ['prior_balance_in_favor', '0.00', '0'],
    ['withheld_paid_in_month', '0.00', '0'],
    ['withheld_to_remit', '0.00', '0'],
  ],
  resultCents: '53.73',
  resultWhole: '54',
};

async function partyIds(): Promise<{ customerId: string; vendorId: string }> {
  const customerId = uuidv4();
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, currency_code, created_by)
     VALUES ($1, $2, 'C-631', 'Cliente Sintético SA', 'MXN', $3)`,
    [customerId, f.entityId, f.userId]
  );
  const vendorId = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'V-631', 'Proveedor Sintético SA', 'PSI010101AA1', 'rfc', 'MXN', $3)`,
    [vendorId, f.entityId, f.userId]
  );
  return { customerId, vendorId };
}

async function sale(customerId: string, date: string, price: string, rate: string | null): Promise<void> {
  const draft = await createInvoice({
    entity_id: f.entityId, customer_id: customerId, invoice_date: date, due_date: date, currency_code: 'MXN', cfdi_metodo_pago: 'PUE',
    lines: [{
      revenue_account_id: f.cuentas['4100'], description: 'Servicio', quantity: '1', unit_price: price,
      tax_rate: rate, tax_code: rate === null ? 'exento' : null,
    }],
    created_by: f.userId,
  });
  await issueInvoice(draft.id, f.userId, { entityId: f.entityId });
}

async function paidPurchase(vendorId: string, date: string, amount: string, tax: string): Promise<void> {
  const id = uuidv4();
  const total = (Number(amount) + Number(tax)).toFixed(4);
  await query(
    `INSERT INTO bills (cfdi_uuid, id, entity_id, bill_number, vendor_id, vendor_invoice_number, subtotal, tax_amount,
       total_amount, amount_due, amount_paid, currency_code, bill_date, due_date, status, created_by, terms)
     VALUES (upper(gen_random_uuid()::text),$1,$2,$3,$4,$3,$5,$6,$7,$7,0,'MXN',$8,$8,'draft',$9,'PUE')`,
    [id, f.entityId, `BILL-${id.slice(0, 8)}`, vendorId, amount, tax, total, date, f.userId]
  );
  await query(
    `INSERT INTO bill_lines (id, bill_id, line_number, account_id, description, quantity, unit_price,
       line_amount, tax_amount, total_amount, tax_rate, tipo_factor)
     VALUES ($1,$2,1,$3,'Insumo',1,$4,$4,$5,$6,'16.00','tasa')`,
    [uuidv4(), id, f.cuentas['6100'], amount, tax, total]
  );
  await approveBill(id, f.userId, { entityId: f.entityId });
  await recordVendorPayment(
    {
      entityId: f.entityId, counterpartyId: vendorId, paymentAmount: total, paymentDate: date,
      paymentMethod: 'spei', applications: [{ documentId: id, amountApplied: total }],
    },
    f.userId
  );
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-631 herramienta del IVA');
  await seedPolicies({ tenantId: f.tenantId });
  const { customerId, vendorId } = await partyIds();
  await createJournalEntry(
    f.entityId, '2026-01-02', JournalEntryType.STANDARD, 'Aportación de capital',
    [
      { account_id: f.cuentas['1110'], debit_amount: '10000.0000', credit_amount: null, description: 'banco' },
      { account_id: f.cuentas['3100'], debit_amount: null, credit_amount: '10000.0000', description: 'capital' },
    ],
    f.userId, { autoPost: true }
  );
  await sale(customerId, '2026-05-05', '1003.20', '16');
  await sale(customerId, '2026-05-06', '500', null);
  await paidPurchase(vendorId, '2026-05-08', '1000.0000', '160.0000');
  may = await generateFilingWorkpaper({ tenantId: f.tenantId, entityId: f.entityId, year: 2026, month: 5, forms: ['iva'] });
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mne-001-631-'));
}, 240_000);

afterAll(async () => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  await drainAttestations(2000);
  await closeDatabase();
});

describe('no figure of the settlement changes', () => {
  it('every settlement line and the result are the ones the paper gave before', () => {
    const settled = iva(may).lines.filter((l) => !l.check).map((l) => [l.key, l.cents, l.whole]);
    expect(settled).toEqual(BEFORE.lines);
    expect(iva(may)).toMatchObject({ resultCents: BEFORE.resultCents, resultWhole: BEFORE.resultWhole, blockedBy: [] });
  });
});

describe('from 2024 the bases are what is captured', () => {
  it('the base lines, the withholding by customers and the prior balance carry a capture mark of their own', () => {
    const marked = iva(may).lines.filter((l) => l.capture === 'value').map((l) => l.key);
    expect(marked).toEqual(BEFORE.lines.map(([k]) => k).filter((k) => k.endsWith('.base') || k === 'withheld_by_customers' || k === 'prior_balance_in_favor'));
    // The mark is not the source: the base still points to its documents, the prior balance to the record.
    expect(line(may, 'charged.tasa16.base')?.source.kind).toBe('documents');
    expect(line(may, 'prior_balance_in_favor')?.source.kind).toBe('filed_returns');
  });

  it('the IVA lines by rate stay the ledger\'s figures, unmarked', () => {
    for (const key of ['charged.tasa16.iva', 'creditable.tasa16.iva', 'withheld_to_remit']) {
      expect(line(may, key)?.capture).toBeUndefined();
    }
    expect(line(may, 'charged.tasa16.iva')?.source.kind).toBe('documents');
  });

  it('prorated, the proportion is what is captured: the credited line says so and the input carries it', () => {
    expect(line(may, 'creditable.prorated')?.capture).toBe('proportion');
    expect(iva(may).inputs.proration).toMatchObject({ applied: true, capturedInTool: true });
    expect(iva(may).inputs.tool_form).toMatchObject({ capturesValues: true, firstPeriod: '2024-01' });
  });
});

describe('each taxed rate gains a check line', () => {
  it('right after its IVA line: the base in whole pesos times the rate, adjusted 1–50 / 51–99', () => {
    const keys = iva(may).lines.map((l) => l.key);
    for (const side of ['charged', 'creditable']) {
      for (const rate of ['tasa16', 'tasa8', 'tasa0']) {
        expect(keys.indexOf(`${side}.${rate}.check`)).toBe(keys.indexOf(`${side}.${rate}.iva`) + 1);
      }
    }
    expect(keys.some((k) => k.includes('exento.check'))).toBe(false);
    expect(line(may, 'charged.tasa16.check')).toEqual({
      key: 'charged.tasa16.check', cents: '160.48', whole: '160',
      source: { kind: 'derived', accounts: [], entries: [], ref: 'tool_form' },
      check: { against: 'charged.tasa16.iva', difference: '-1' },
    });
    expect(line(may, 'creditable.tasa16.check')).toMatchObject({ whole: '160', check: { difference: '0' } });
  });

  it('a difference in whole pesos is a warning with its direction, asking for review when the tool would determine less tax', () => {
    const checks = iva(may).findings.filter((h) => h.codigo.startsWith('IVA-WP-TOOL-'));
    expect(checks).toEqual([{
      codigo: 'IVA-WP-TOOL-CHECK-LESS-TAX',
      severidad: 'aviso',
      mensaje: {
        key: 'filing.workpaper.iva.finding_tool_check_less_tax',
        params: {
          line: 'charged.tasa16.check', against: 'charged.tasa16.iva', base: '1003', rate: '16.00',
          check: '160', ledger: '161', difference: '1', direction: 'below',
        },
      },
    }]);
  });
});

describe('a period before 2024', () => {
  it('says its form was not verified, and marks nothing and checks nothing', async () => {
    const dec = await generateFilingWorkpaper({ tenantId: f.tenantId, entityId: f.entityId, year: 2023, month: 12, forms: ['iva'] });
    const s = iva(dec);
    expect(s.blockedBy).toEqual([]);
    expect(s.findings.filter((h) => h.codigo.startsWith('IVA-WP-TOOL-')).map((h) => [h.codigo, h.severidad]))
      .toEqual([['IVA-WP-TOOL-FORM-UNVERIFIED', 'aviso']]);
    expect(s.lines.some((l) => l.capture || l.check)).toBe(false);
    expect(s.inputs.tool_form).toMatchObject({ capturesValues: false });
  });
});

// ------------------------------------------------------------
// THE TABLE, --json AND THE FILE CARRY THE NEW LINES
// ------------------------------------------------------------

const plain = {
  dim: (x: string) => x, bold: (x: string) => x, cyan: (x: string) => x,
  red: (x: string) => x, green: (x: string) => x, yellow: (x: string) => x,
};

async function run(argv: string[]) {
  let exitCode: number | undefined;
  const out: string[] = [];
  const err: string[] = [];
  const stdoutOriginal = process.stdout.write.bind(process.stdout);
  const stderrOriginal = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((c: string | Uint8Array) => { out.push(String(c)); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => { err.push(String(c)); return true; }) as typeof process.stderr.write;
  try {
    const program = new Command('mnemosine');
    registerFilingWorkpaperCommand(program, {
      palette: plain,
      shutdown: (c: number) => { exitCode = c; },
      reportError: (e: unknown) => { err.push(`${(e as Error).message}\n`); },
    });
    await program.parseAsync(['node', 'mnemosine', 'filing', 'workpaper', 'generate', ...argv, '-e', f.entityId, '-t', f.tenantId]);
  } finally {
    process.stdout.write = stdoutOriginal;
    process.stderr.write = stderrOriginal;
  }
  return { exitCode, out: out.join(''), err: err.join('') };
}

describe('the command', () => {
  it('the table lists the check lines and the capture column; the warning does not change the exit code', async () => {
    const r = await run(['--period', '2026-05', '--form', 'iva']);
    expect(r.exitCode).toBe(ExitCode.OK);
    expect(r.out).toMatch(/iva\.charged\.tasa16\.check/);
    expect(r.out).toMatch(/capture/);
    expect(r.out).toMatch(/proportion/);
    expect(r.err).toContain('IVA-WP-TOOL-CHECK-LESS-TAX');
  });

  it('--json carries the marks and the check lines', async () => {
    const r = await run(['--period', '2026-05', '--form', 'iva', '--json']);
    const paper = JSON.parse(r.out) as FilingWorkpaper;
    expect(line(paper, 'charged.tasa16.base')?.capture).toBe('value');
    expect(line(paper, 'charged.tasa16.check')?.check).toEqual({ against: 'charged.tasa16.iva', difference: '-1' });
    expect(iva(paper).findings.find((h) => h.codigo === 'IVA-WP-TOOL-CHECK-LESS-TAX')?.mensaje).toMatch(/1003/);
  });

  it('-o writes a file with the same rows, check lines and capture column included', async () => {
    const target = path.join(tmpRoot, 'papel.csv');
    const r = await run(['--period', '2026-05', '--form', 'iva', '--format', 'csv', '-o', target]);
    expect(r.exitCode).toBe(ExitCode.OK);
    const csv = fs.readFileSync(target, 'utf8');
    expect(csv.split('\n')[0]).toMatch(/capture/);
    expect(csv).toMatch(/iva\.charged\.tasa16\.check,160\.48,160,/);
    expect(csv).toMatch(/iva\.charged\.tasa16\.base,.*value/);
  });
});
