import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Command } from 'commander';
import { registerCreditNoteCommand } from '../../src/cli/credit-note-command.js';
import { registerCustomerCommand } from '../../src/cli/customer-command.js';
import { registerInvoiceCommand } from '../../src/cli/invoice-command.js';
import { registerArCommand } from '../../src/cli/ar-command.js';
import { ExitCode } from '../../src/cli/kernel/index.js';
import { t } from '../../src/i18n/index.js';

// ============================================================
// MNE-001-676 (#780) · five leaves print their text for a person when no
// output flag is given.
//
// `--format` defaults to 'table', so testing it for truth sent every
// invocation to the machine branch and the card, profile, verdict or check
// lines below it never printed. The services are mocked: what is watched is
// the branch at the edge. With no flag, or `--format table` typed, the text;
// with --json, --format json|csv, --fields, --quiet or -o, the record, as
// before; and the exit codes as before. All data is synthetic.
// ============================================================

const world = vi.hoisted(() => ({ applications: true }));

vi.mock('../../src/ai/context.js', () => ({ bootstrapTenant: () => undefined }));

vi.mock('../../src/cli/kernel/entity-context.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveActiveEntity: () => Promise.resolve({ ctx: { tenantId: 'T1', entityId: 'E1', entityName: 'Comercializadora Sintética SA' } }),
}));

vi.mock('../../src/services/policy/today.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  zoneFor: () => Promise.resolve('America/Mexico_City'),
}));

vi.mock('../../src/services/ar/credit-note-service.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getCreditNote: () => Promise.resolve({
    credit_note_number: 'NC-2026-00676', status: 'issued', customer_name: 'Cliente Sintético Uno',
    type: 'discount', credit_date: new Date(2026, 10, 15), invoice_number: 'INV-2026-00676', relates_to_uuid: null,
    subtotal: '1000.00', tax_amount: '160.00', total_amount: '1160.00', currency_code: 'MXN',
    amount_applied: world.applications ? '580.00' : '0.00', amount_available: world.applications ? '580.00' : '1160.00',
    reason: 'Descuento por volumen', journal_entry_number: 'JE-2026-00676',
    aplicaciones: world.applications
      ? [{ invoice_number: 'INV-2026-00676', amount_applied: '580.00', created_at: new Date(2026, 10, 16), applied_on: '2026-11-16', unapplied_on: null }]
      : [],
  }),
}));

vi.mock('../../src/services/ar/customer-service.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveCustomer: () => Promise.resolve({ id: 'C1', customer_number: 'CUST-0676' }),
  getCustomerTaxProfile: () => Promise.resolve({
    id: 'C1', customer_number: 'CUST-0676', name: 'Cliente Sintético Uno', tax_id: 'XAXX010101000', tax_id_type: 'rfc',
    tax_regime: '601', tax_regime_name: 'General de Ley Personas Morales', tax_postal_code: null,
    uso_cfdi: 'G03', uso_cfdi_name: 'Gastos en general', complete: false, missing: ['tax_postal_code'],
  }),
}));

vi.mock('../../src/services/ar/invoice-service.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  checkInvoiceSeries: () => Promise.resolve([{
    year: 2026, prefix: 'INV', used: 5, counterAt: 5,
    missing: ['INV-2026-00003', 'INV-2026-00005'],
    explained: [{ folio: 'INV-2026-00003', reason: 'Borrador duplicado', deleted_at: new Date('2026-11-02T18:00:00Z') }],
  }]),
}));

vi.mock('../../src/services/ar/ar-controls.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  arReconcile: () => Promise.resolve({
    control_account: { code: '105.01', name: 'Clientes nacionales' },
    control_balance: '1160.00', open_invoices: '1160.00', unapplied_credit_notes: '0.00', fx_revaluation: '0.00',
    foreign_open: [], foreign_unapplied: [], subledger_net: '1160.00', delta: '0.00', balanced: true,
    manual_entries: [{ entry_number: 'JE-2026-00099', entry_date: new Date(2026, 10, 30), description: 'Ajuste manual', amount: '100.00' }],
  }),
  runArChecks: () => Promise.resolve({
    results: [
      { name: 'duplicate-invoice', level: 'blocking', count: 1, detail: '', detailKey: 'ar.check.duplicate_invoice.found', sample: ['INV-2026-00001 · INV-2026-00002'] },
      { name: 'stale-unapplied-cash', level: 'clean', count: 0, detail: '', detailKey: 'ar.check.stale_unapplied_cash.none', sample: [] },
    ],
    blocking: 1,
    warnings: 0,
  }),
}));

const plain = {
  dim: (s: string) => s, bold: (s: string) => s, cyan: (s: string) => s,
  red: (s: string) => s, green: (s: string) => s, yellow: (s: string) => s,
};

type Register = (program: Command, deps: { palette: typeof plain; shutdown: (c: number) => void; reportError: (e: unknown) => void }) => void;

async function run(register: Register, argv: string[]): Promise<{ out: string; code: number; error?: unknown }> {
  let out = '';
  // The first shutdown is the process's exit: run()'s own shutdown(0) after a leaf's 4 never happens for real.
  let code = -1;
  let error: unknown;
  const program = new Command();
  program.exitOverride();
  register(program, {
    palette: plain,
    shutdown: (c: number) => { if (code === -1) code = c; },
    reportError: (e: unknown) => { error = e; },
  });
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((s) => { out += String(s); return true; });
  const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    await program.parseAsync(['node', 'mnemosine', ...argv]);
  } finally {
    spy.mockRestore();
    err.mockRestore();
  }
  return { out, code, error };
}

interface Leaf {
  name: string;
  register: Register;
  argv: string[];
  /** A line only the text for a person carries. */
  human: () => string;
  /** The record's identifier, which every machine format prints. */
  id: string;
  fields: string;
  code: number;
}

const LEAVES: Leaf[] = [
  {
    name: 'credit-note show', register: registerCreditNoteCommand as Register, argv: ['credit-note', 'show', 'NC-2026-00676'],
    human: () => `${t('ar.receipt.show.applications')} (1)`, id: 'NC-2026-00676', fields: 'credit_note_number,total_amount', code: ExitCode.OK,
  },
  {
    name: 'customer tax show', register: registerCustomerCommand as Register, argv: ['customer', 'tax', 'show', 'CUST-0676'],
    human: () => t('ar.customer.tax.missing', { missing: 'tax_postal_code' }), id: 'CUST-0676', fields: 'customer_number,tax_id', code: ExitCode.OK,
  },
  {
    name: 'invoice series check', register: registerInvoiceCommand as Register, argv: ['invoice', 'series', 'check'],
    human: () => t('ar.invoice.series.check.unexplained', { count: 1 }), id: 'INV-2026-00005', fields: 'folio,explained', code: ExitCode.VALIDATION,
  },
  {
    name: 'ar reconcile', register: registerArCommand as Register, argv: ['ar', 'reconcile'],
    human: () => t('ar.reconcile.title'), id: '0.00', fields: 'delta,balanced', code: ExitCode.OK,
  },
  {
    name: 'ar check', register: registerArCommand as Register, argv: ['ar', 'check'],
    human: () => t('ar.check.title'), id: 'duplicate-invoice', fields: 'check,level', code: ExitCode.VALIDATION,
  },
];

beforeEach(() => {
  world.applications = true;
});

describe('with no output flag, the text for a person', () => {
  it('credit-note show prints its card and the applications table', async () => {
    const r = await run(registerCreditNoteCommand as Register, ['credit-note', 'show', 'NC-2026-00676']);
    expect(r.error).toBeUndefined();
    expect(r.out).toContain('NC-2026-00676 issued  Cliente Sintético Uno');
    for (const [label, value] of [
      [t('ar.credit_note.show.type'), 'discount'], [t('ar.receipt.show.date'), '2026-11-15'],
      ['Total', '1160.00 MXN'], [t('ar.credit_note.show.available'), '580.00'],
    ]) expect(r.out).toMatch(new RegExp(`^  ${label}\\s+${value}$`, 'm'));
    expect(r.out).toContain(`${t('ar.receipt.show.applications')} (1)`);
    expect(r.out).toMatch(/INV-2026-00676\s+580\.00\s+2026-11-16/);
    expect(r.code).toBe(ExitCode.OK);
  });

  it('credit-note show with no applications prints the card and no table', async () => {
    world.applications = false;
    const r = await run(registerCreditNoteCommand as Register, ['credit-note', 'show', 'NC-2026-00676']);
    expect(r.out).toMatch(new RegExp(`^  ${t('ar.credit_note.show.available')}\\s+1160\\.00$`, 'm'));
    expect(r.out).toContain(`${t('ar.receipt.show.applications')} (0)`);
    expect(r.out).not.toContain('2026-11-16');
  });

  it('customer tax show prints the profile, a «—» for the missing postal code and the Missing line', async () => {
    const r = await run(registerCustomerCommand as Register, ['customer', 'tax', 'show', 'CUST-0676']);
    expect(r.error).toBeUndefined();
    expect(r.out).toContain('CUST-0676  Cliente Sintético Uno');
    expect(r.out).toMatch(/^  RFC\s+XAXX010101000$/m);
    expect(r.out).toMatch(new RegExp(`^  ${t('ar.customer.tax.postal_code')}\\s+—$`, 'm'));
    expect(r.out).toContain(`▲ ${t('ar.customer.tax.missing', { missing: 'tax_postal_code' })}`);
    expect(r.code).toBe(ExitCode.OK);
  });

  it('invoice series check prints the counter and the «WITHOUT a trail» warning, and still exits 4', async () => {
    const r = await run(registerInvoiceCommand as Register, ['invoice', 'series', 'check']);
    expect(r.error).toBeUndefined();
    expect(r.out).toContain(`INV 2026 · ${t('ar.invoice.series.check.usage', { used: 5, counter: 5 })}`);
    expect(r.out).toContain(t('ar.invoice.series.check.unexplained', { count: 1 }));
    expect(r.code).toBe(ExitCode.VALIDATION);
  });

  it('ar reconcile prints its lines, «Balanced.» and the manual entries', async () => {
    const r = await run(registerArCommand as Register, ['ar', 'reconcile']);
    expect(r.error).toBeUndefined();
    expect(r.out).toContain(t('ar.reconcile.title'));
    expect(r.out).toMatch(new RegExp(`^  ${t('ar.reconcile.row.control_balance')}\\s+1160\\.00$`, 'm'));
    expect(r.out).toMatch(new RegExp(`^  ${t('ar.reconcile.row.subledger_net')}\\s+1160\\.00$`, 'm'));
    expect(r.out).toContain(`✔ ${t('ap.reconcile.balanced')}`);
    expect(r.out).toContain('JE-2026-00099');
    expect(r.code).toBe(ExitCode.OK);
  });

  it('ar check prints one line per check with its sample, and the blocking and warning count; a blocking one exits 4', async () => {
    const r = await run(registerArCommand as Register, ['ar', 'check']);
    expect(r.error).toBeUndefined();
    expect(r.out).toMatch(/^ {2}✘ duplicate-invoice\s+candidates for a double capture — review them, do not delete them$/m);
    expect(r.out).toContain('· INV-2026-00001 · INV-2026-00002');
    expect(r.out).toMatch(/^ {2}✔ stale-unapplied-cash\s+none$/m);
    expect(r.out).toContain(`${t('ar.check.blocking', { count: 1 })} · ${t('ar.check.no_warnings')}`);
    expect(r.code).toBe(ExitCode.VALIDATION);
  });

  it('ar check --check with no value still lists the catalog', async () => {
    const r = await run(registerArCommand as Register, ['ar', 'check', '--check', '--json']);
    expect((JSON.parse(r.out) as { rows: Array<{ check: string }> }).rows.length).toBeGreaterThan(0);
    expect(r.out).not.toContain(t('ar.check.title'));
    expect(r.code).toBe(ExitCode.OK);
  });
});

describe.each(LEAVES)('$name', (leaf) => {
  it('prints the text with no flag and with --format table typed', async () => {
    for (const extra of [[], ['--format', 'table']]) {
      const r = await run(leaf.register, [...leaf.argv, ...extra]);
      expect(r.out, extra.join(' ')).toContain(leaf.human());
      expect(r.code).toBe(leaf.code);
    }
  });

  it('--json gives the record', async () => {
    const r = await run(leaf.register, [...leaf.argv, '--json']);
    expect(r.out).not.toContain(leaf.human());
    const parsed = JSON.parse(r.out) as { rows: Array<Record<string, unknown>> };
    expect(JSON.stringify(parsed.rows)).toContain(leaf.id);
    expect(r.code).toBe(leaf.code);
  });

  it.each([
    ['--format json', ['--format', 'json']],
    ['--format csv', ['--format', 'csv']],
    ['--fields', ['--fields', leaf.fields]],
    ['--quiet', ['--quiet']],
  ])('%s gives the record', async (_label, extra) => {
    const r = await run(leaf.register, [...leaf.argv, ...extra]);
    expect(r.error).toBeUndefined();
    expect(r.out).not.toContain(leaf.human());
    expect(r.out).toContain(leaf.id);
    expect(r.code).toBe(leaf.code);
  });

  it('-o writes the record to the file and nothing for a person to the terminal', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mne-676-'));
    try {
      const file = path.join(dir, 'out.txt');
      const r = await run(leaf.register, [...leaf.argv, '-o', file]);
      expect(r.out).not.toContain(leaf.human());
      expect(fs.readFileSync(file, 'utf-8')).toContain(leaf.id);
      expect(r.code).toBe(leaf.code);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
