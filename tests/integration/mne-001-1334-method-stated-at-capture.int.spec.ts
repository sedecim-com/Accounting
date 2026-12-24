import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { Command } from 'commander';
import { closeDatabase, query } from '../../src/database/connection.js';
import invoicesRouter from '../../src/api/rest/routes/invoices.js';
import { registerInvoiceCommand } from '../../src/cli/invoice-command.js';
import { resetDeclarations } from '../../src/cli/kernel/risk.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { recordCustomerPayment } from '../../src/services/payments/payment-service.js';
import { buildIvaWorkpaper } from '../../src/services/fiscal/iva-workpaper.js';
import { updateDraftInvoice } from '../../src/services/ar/invoice-service.js';
import { ValidationError } from '../../src/utils/errors.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { levantar, pedir, sesionDe, type Servidor } from './helpers/servidor.js';

// ============================================================
// MNE-001-1334 (#1531) · A MEXICAN SALE STATES ITS PAYMENT METHOD
//
// Measured on the parent: a sale of 1,160.00 of 20 July at 45 days, collected
// in September, had no place to say PPD, so its 160.00 of VAT went to 2120 and
// was owed in July.
//
// By hand: 1,000.00 at 16 % (LIVA art. 1o.) is 160.00. PPD: parked in 2125 and
// owed in September, when it is collected (LIVA art. 1o.-B; RMF 2026 rule
// 2.7.1.32). PUE: owed in July. Synthetic data only.
// ============================================================

const JULY = '2026-07-20';
const DUE = '2026-09-03';
const REQUIRED = 'error.VALIDATION_ERROR.invoice.payment_method_missing';

let mx: Fixture;
let us: Fixture;
let mxSrv: Servidor;
let usSrv: Servidor;
const customers = new Map<string, { id: string; number: string; email: string }>();

async function customerOf(f: Fixture, currency: string): Promise<void> {
  const id = uuidv4();
  const number = `C-1334-${id.slice(0, 8)}`;
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, payment_terms, currency_code, tax_id, tax_id_type, created_by)
     VALUES ($1, $2, $3, 'Cliente 1334', 'Net 45', $4, 'URE180429TM6', 'rfc', $5)`,
    [id, f.entityId, number, currency, f.userId]
  );
  const { rows } = await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId]);
  customers.set(f.entityId, { id, number, email: rows[0].email });
}

/** Runs `mnemosine invoice …` in-process, as the binary would. */
async function cli(f: Fixture, ...args: string[]): Promise<{ out: string; err: string; errors: unknown[] }> {
  const plain = Object.fromEntries(['dim', 'bold', 'cyan', 'red', 'green', 'yellow'].map((c) => [c, (x: string) => x]));
  const out: string[] = [];
  const err: string[] = [];
  const errors: unknown[] = [];
  const [stdout, stderr] = [process.stdout.write.bind(process.stdout), process.stderr.write.bind(process.stderr)];
  process.stdout.write = ((c: string | Uint8Array) => { out.push(String(c)); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => { err.push(String(c)); return true; }) as typeof process.stderr.write;
  const exitCode = process.exitCode;
  try {
    resetDeclarations();
    const program = new Command('mnemosine');
    program.exitOverride();
    registerInvoiceCommand(program, { palette: plain as never, shutdown: () => undefined, reportError: (e: unknown) => { errors.push(e); } });
    await program.parseAsync(['node', 'mnemosine', 'invoice', ...args,
      '--user', customers.get(f.entityId)!.email, '-e', f.entityId, '-t', f.tenantId])
      .catch((e: unknown) => { errors.push(e); });
  } finally {
    process.stdout.write = stdout;
    process.stderr.write = stderr;
    process.exitCode = exitCode;
  }
  return { out: out.join(''), err: err.join(''), errors };
}
const createBy = (f: Fixture, ...extra: string[]) => cli(f, 'create', '--customer', customers.get(f.entityId)!.number,
  '--date', JULY, '--due-date', DUE, '--line', 'account=4100;price=1000.00;tax-rate=16', '--json', ...extra);
const rowOf = (r: { out: string; errors: unknown[] }) => {
  expect(r.errors).toEqual([]);
  return (JSON.parse(r.out) as { rows: Array<{ id: string; invoice_number: string; cfdi_metodo_pago: string | null }> }).rows[0];
};
const keyOf = (e: unknown): string | undefined => (e as ValidationError).messageKey?.key;

/** Credit less debit of an entry on an account, by code. */
async function creditOn(invoiceId: string, code: string): Promise<string> {
  const { rows } = await query<{ v: string }>(
    `SELECT COALESCE(SUM(COALESCE(l.credit_amount, 0) - COALESCE(l.debit_amount, 0)), 0)::numeric(19,2)::text AS v
       FROM invoices i JOIN journal_entry_lines l ON l.journal_entry_id = i.journal_entry_id JOIN accounts a ON a.id = l.account_id
      WHERE i.id = $1 AND a.code = $2`,
    [invoiceId, code]
  );
  return rows[0].v;
}
const invoiceCount = async (f: Fixture) =>
  (await query<{ n: string }>('SELECT COUNT(*)::text AS n FROM invoices WHERE entity_id = $1', [f.entityId])).rows[0].n;
const issue = async (f: Fixture, number: string) => {
  const r = await cli(f, 'issue', number, '--yes');
  expect(r.errors).toEqual([]);
  return r;
};
/** The VAT charged at 16 % in a month of 2026, whose paper agrees with the ledger. */
const chargedIn = async (month: number): Promise<string> => {
  const wp = await buildIvaWorkpaper({ tenantId: mx.tenantId, entityId: mx.entityId, year: 2026, month });
  expect(wp.findings.map((h) => h.codigo)).not.toContain('IVA-WP-CHARGED-VS-LEDGER');
  return Number(wp.figures.charged.tasa16.iva).toFixed(2);
};

const body = (f: Fixture, extra: Record<string, unknown>) => ({
  entity_id: f.entityId, customer_id: customers.get(f.entityId)!.id, invoice_date: JULY, due_date: DUE,
  lines: [{ unit_price: '1000.00', tax_rate: '16', revenue_account_id: f.cuentas['4100'] }], ...extra,
});

beforeAll(async () => {
  mx = await crearInquilino('MNE-001-1334 books in pesos');
  await customerOf(mx, 'MXN');
  us = await crearInquilino('MNE-001-1334 books in dollars', { pais: 'US' });
  await customerOf(us, 'USD');
  mxSrv = await levantar([['/v1/invoices', invoicesRouter]], sesionDe(mx));
  usSrv = await levantar([['/v1/invoices', invoicesRouter]], sesionDe(us));
}, 180_000);

afterAll(async () => {
  await mxSrv?.cerrar();
  await usSrv?.cerrar();
  await drainAttestations(3000);
  await closeDatabase();
});

describe('a sale of 1,160.00 of 20 July, due on 3 September', () => {
  it('PPD: 160.00 waits in 2125 and is owed in September, when it is collected', async () => {
    const draft = rowOf(await createBy(mx, '--payment-method', 'ppd'));
    expect(draft.cfdi_metodo_pago).toBe('PPD');
    const issued = await issue(mx, draft.invoice_number);
    expect(issued.out).not.toContain('MetodoPago missing');
    expect([await creditOn(draft.id, '2125'), await creditOn(draft.id, '2120')]).toEqual(['160.00', '0.00']);
    expect(await chargedIn(7)).toBe('0.00');

    await recordCustomerPayment({
      entityId: mx.entityId, counterpartyId: customers.get(mx.entityId)!.id, paymentAmount: '1160.00',
      paymentDate: '2026-09-03', paymentMethod: 'spei', applications: [{ documentId: draft.id, amountApplied: '1160.00' }],
    }, mx.userId);
    expect([await chargedIn(7), await chargedIn(9)]).toEqual(['0.00', '160.00']);
  });

  it('PUE: 160.00 is owed in July, and the terminal says the rule that asks to collect it by the 31st', async () => {
    const created = await createBy(mx, '--payment-method', 'PUE');
    const draft = rowOf(created);
    expect(created.err).toContain('2026-07-31');
    expect(created.err).toContain('RMF 2026, 2.7.1.39');
    await issue(mx, draft.invoice_number);
    expect([await creditOn(draft.id, '2125'), await creditOn(draft.id, '2120')]).toEqual(['0.00', '160.00']);
    expect(await chargedIn(7)).toBe('160.00');
  });

  it('a PUE due by the last day of its month warns of nothing', async () => {
    const created = await createBy(mx, '--payment-method', 'PUE', '--due-date', '2026-07-31');
    expect(rowOf(created).cfdi_metodo_pago).toBe('PUE');
    expect(created.err).toBe('');
  });
});

describe('the method is stated, and never read from the credit days', () => {
  it('without it, or with another word, nothing is written: by the terminal and by the API', async () => {
    const before = await invoiceCount(mx);
    expect((await createBy(mx)).errors.map(keyOf)).toEqual([REQUIRED]);
    expect((await createBy(mx, '--payment-method', '99')).errors.map(keyOf)).toEqual(['error.VALIDATION_ERROR.invoice.payment_method_unknown']);
    // A word in the terms is no longer an answer for a new sale.
    expect((await createBy(mx, '--terms', 'PPD')).errors.map(keyOf)).toEqual([REQUIRED]);
    for (const extra of [{}, { cfdi_metodo_pago: null }, { cfdi_metodo_pago: 'pagos' }]) {
      const r = await pedir(mxSrv, 'POST', '/v1/invoices', body(mx, extra));
      expect(r.status, JSON.stringify([extra, r.body])).toBe(422);
    }
    expect(await invoiceCount(mx)).toBe(before);
  });

  it('POST /v1/invoices keeps it and, for a PUE due after its month, names the rule in meta', async () => {
    const ppd = await pedir(mxSrv, 'POST', '/v1/invoices', body(mx, { cfdi_metodo_pago: 'PPD' }));
    expect(ppd.status, JSON.stringify(ppd.body)).toBe(201);
    expect(ppd.body).toMatchObject({ data: { cfdi_metodo_pago: 'PPD' } });
    expect((ppd.body as { meta: object }).meta).not.toHaveProperty('pue_due_after_month');
    const pue = await pedir(mxSrv, 'POST', '/v1/invoices', body(mx, { cfdi_metodo_pago: 'PUE' }));
    expect(pue.body).toMatchObject({
      data: { cfdi_metodo_pago: 'PUE' },
      meta: { pue_due_after_month: { due_date: DUE, last_day: '2026-07-31', rule: 'RMF 2026, 2.7.1.39', message: expect.stringContaining('2026-07-31') } },
    });
  });

  it('an entity kept in dollars does not state it: absent as before, and refused if it does', async () => {
    const plain = await pedir(usSrv, 'POST', '/v1/invoices', body(us, {}));
    expect(plain.status, JSON.stringify(plain.body)).toBe(201);
    expect(plain.body).toMatchObject({ data: { cfdi_metodo_pago: null } });
    expect((await pedir(usSrv, 'POST', '/v1/invoices', body(us, { cfdi_metodo_pago: 'PUE' }))).status).toBe(422);
  });
});

describe('invoice edit', () => {
  it('changes it while the invoice is a draft, and the entry follows', async () => {
    const draft = rowOf(await createBy(mx, '--payment-method', 'PUE'));
    const edited = await cli(mx, 'edit', draft.invoice_number, '--payment-method', 'PPD', '--json');
    expect(rowOf(edited).cfdi_metodo_pago).toBe('PPD');
    expect(edited.err).toBe('');
    await issue(mx, draft.invoice_number);
    expect(await creditOn(draft.id, '2125')).toBe('160.00');
    const { rows } = await query<{ before: string; after: string }>(
      `SELECT old_values->>'cfdi_metodo_pago' AS before, new_values->>'cfdi_metodo_pago' AS after
         FROM audit_log WHERE entity_type = 'invoices' AND entity_id = $1 AND new_values ? 'cfdi_metodo_pago'`, [draft.id]
    );
    expect(rows).toEqual([{ before: 'PUE', after: 'PPD' }]);
    expect((await cli(mx, 'edit', draft.invoice_number, '--payment-method', 'PUE')).errors).toHaveLength(1);
  });

  it('warns again when a new due date takes a PUE past its month', async () => {
    const draft = rowOf(await createBy(mx, '--payment-method', 'PUE', '--due-date', '2026-07-31'));
    expect((await cli(mx, 'edit', draft.invoice_number, '--due-date', '2026-08-01')).err).toContain('2.7.1.39');
  });

  it('a draft from before the column keeps its date editable, and is issued as before: PUE, saying it was assumed', async () => {
    const draft = rowOf(await createBy(mx, '--payment-method', 'PPD'));
    await query('UPDATE invoices SET cfdi_metodo_pago = NULL WHERE id = $1', [draft.id]);
    await updateDraftInvoice(draft.id, { entityId: mx.entityId, due_date: '2026-09-04' }, mx.userId);
    await issue(mx, draft.invoice_number);
    expect(await creditOn(draft.id, '2120')).toBe('160.00');
    const { rows } = await query<{ description: string }>(
      `SELECT je.description FROM invoices i JOIN journal_entries je ON je.id = i.journal_entry_id WHERE i.id = $1`, [draft.id]
    );
    expect(rows[0].description).toContain('MetodoPago missing: PUE assumed');
  });
});
