import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Command } from 'commander';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { levantar, pedir, sesionDe, type Servidor } from './helpers/servidor.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { createCustomer } from '../../src/services/ar/customer-service.js';
import { createCreditNote, issueCreditNote } from '../../src/services/ar/credit-note-service.js';
import { refundCreditNote } from '../../src/services/ar/credit-note-refund.js';
import { createInvoice, issueInvoice } from '../../src/services/ar/invoice-service.js';
import { createVendor } from '../../src/services/ap/vendor-service.js';
import { approveBill, createBill } from '../../src/services/ap/bill-service.js';
import { recordCustomerPayment, recordVendorPayment, type EntradaPago } from '../../src/services/payments/payment-service.js';
import { registerCreditNoteCommand } from '../../src/cli/credit-note-command.js';
import { registerPaymentCommands } from '../../src/cli/payment-command.js';
import { registerReceiptCommand } from '../../src/cli/receipt-command.js';
import { exitCodeFor } from '../../src/cli/kernel/index.js';
import { AppError } from '../../src/utils/errors.js';
import billsRouter from '../../src/api/rest/routes/bills.js';
import invoicesRouter from '../../src/api/rest/routes/invoices.js';

// ============================================================
// MNE-001-1332 (#1529) · A RECEIPT OR A PAYMENT SAYS WHICH ACCOUNT IT MOVED.
//
// Codigo de Comercio art. 33 A: the accounts must let one «identificar las
// operaciones individuales y sus caracteristicas». With no account named the
// entry went to the ledger account of the bank role, also with several banks
// or in cash, and nobody was told.
//
// By hand, every document 1,000.00 + 160.00 = 1,160.00. The bank role is 1111;
// «Operativa» posts to 1191, so the ledger shows which of the two was used.
// Synthetic data only.
// ============================================================

const DAY = '2026-07-20';
const UNSTATED = 'error.VALIDATION_ERROR.payment.own_account_unstated';

let f: Fixture;
let other: Fixture;
let server: Servidor;
let customerId: string;
let vendorId: string;
const banks: Record<string, string> = {};

async function bank(name: string, code: string, type = 'checking', currency = 'MXN'): Promise<void> {
  const [gl, id] = [uuidv4(), uuidv4()];
  await query(
    `INSERT INTO accounts (id, code, name, account_type, fs_category, entity_id, normal_balance, currency_code, created_by)
     VALUES ($1,$2,$3,'asset','current_assets',$4,'debit',$5,$6)`,
    [gl, code, `Ledger of ${name}`, f.entityId, currency, f.userId]);
  await query(
    `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code, account_type, is_active)
     VALUES ($1,$2,$3,'BBVA México',$4,$5,$6,false)`, [id, f.entityId, name, gl, currency, type]);
  banks[name] = id;
}

/** Only these accounts of the entity are active. */
const active = (...names: string[]) =>
  query('UPDATE bank_accounts SET is_active = (account_name = ANY($2::text[])) WHERE entity_id = $1', [f.entityId, names]);

async function invoice(): Promise<{ id: string; number: string }> {
  const draft = await createInvoice({
    entity_id: f.entityId, customer_id: customerId, created_by: f.userId, invoice_date: '2026-07-10', cfdi_metodo_pago: 'PPD', due_date: '2026-08-10', currency_code: 'MXN',
    lines: [{ description: 'Servicio', quantity: '1', unit_price: '1000.00', tax_rate: '16', revenue_account_id: f.cuentas['4100'] }],
  });
  const { invoice: issued } = await issueInvoice(draft.id, f.userId, { entityId: f.entityId });
  return { id: issued.id, number: issued.invoice_number };
}

async function bill(): Promise<{ id: string; number: string }> {
  const b = await createBill({
    entity_id: f.entityId, vendor_id: vendorId, created_by: f.userId, bill_date: '2026-07-10', due_date: '2026-08-10', currency_code: 'MXN',
    lines: [{ account_id: f.cuentas['6100'], description: 'Servicio', quantity: '1', unit_price: '1000.00', tax_amount: '160.00' }],
  });
  await approveBill(b.id, f.userId, { entityId: f.entityId });
  return { id: b.id, number: b.bill_number };
}

/** A note of the whole of a collected sale: the customer is owed 1,160.00. */
async function note(): Promise<{ id: string; number: string }> {
  await active('Operativa');
  const sale = await invoice();
  await collect(sale.id);
  const cn = await createCreditNote(
    { entity_id: f.entityId, invoice_id: sale.id, type: 'devolucion', credit_date: '2026-07-20', subtotal: '1000.00' }, f.userId);
  await issueCreditNote(f.entityId, cn.id, f.userId);
  return { id: cn.id, number: cn.credit_note_number };
}

const of = (documentId: string, more: Partial<EntradaPago>): EntradaPago => ({
  entityId: f.entityId, paymentAmount: '1160.00', paymentDate: DAY, paymentMethod: 'spei',
  applications: [{ documentId, amountApplied: '1160.00' }], ...more,
});
const collect = (id: string, more: Partial<EntradaPago> = {}) => recordCustomerPayment(of(id, more), f.userId);
const pay = (id: string, more: Partial<EntradaPago> = {}) => recordVendorPayment(of(id, more), f.userId);
const refund = (id: string, bankAccountId?: string) =>
  refundCreditNote(f.entityId, id, { date: '2026-07-21', bankAccountId }, f.userId);

/** What a refusal leaves untouched. */
const written = async () => (await query<Record<string, number>>(
  `SELECT (SELECT count(*)::int FROM customer_payments WHERE entity_id = $1) AS receipts,
          (SELECT count(*)::int FROM vendor_payments WHERE entity_id = $1) AS payments,
          (SELECT count(*)::int FROM journal_entries WHERE entity_id = $1) AS entries`, [f.entityId])).rows[0];

async function refused(attempt: () => Promise<unknown>): Promise<AppError> {
  const before = await written();
  const e = await attempt().then(() => 'it was recorded', (x: unknown) => x);
  expect(e, String(e)).toBeInstanceOf(AppError);
  expect(await written()).toEqual(before);
  return e as AppError;
}

/** The account the row keeps, and the cash line of its entry. */
async function moved(table: 'customer_payments' | 'vendor_payments', id: string): Promise<{ bank: string | null; line: string }> {
  const row = (await query<{ bank: string | null; entry: string }>(
    `SELECT bank_account_id AS bank, journal_entry_id AS entry FROM ${table} WHERE id = $1`, [id])).rows[0];
  return { bank: row.bank, line: await cashLine(row.entry) };
}
const cashLine = async (entryId: string): Promise<string> => (await query<{ line: string }>(
  `SELECT a.code || ' ' || COALESCE(NULLIF(l.debit_amount, 0), -l.credit_amount)::numeric(19,2)::text AS line
     FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id
    WHERE l.journal_entry_id = $1 AND (a.code LIKE '119_' OR a.code = '1111')`, [entryId])).rows.map((r) => r.line).join(', ');

async function cli(argv: string[]): Promise<{ exitCode?: number; out: string; err: string; asked: string[] }> {
  let exitCode: number | undefined;
  const [out, err, asked]: [string[], string[], string[]] = [[], [], []];
  const [stdout, stderr] = [process.stdout.write.bind(process.stdout), process.stderr.write.bind(process.stderr)];
  process.stdout.write = ((c: string | Uint8Array) => { out.push(String(c)); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => { err.push(String(c)); return true; }) as typeof process.stderr.write;
  try {
    const same = (s: string) => s;
    const p = new Command('mnemosine');
    const deps = {
      palette: { dim: same, bold: same, cyan: same, red: same, green: same, yellow: same },
      shutdown: (c: number) => { exitCode = c; },
      reportError: (e: unknown) => { err.push(`${(e as Error).message}\n`); },
      confirm: async (q: string) => { asked.push(q); return true; },
    };
    registerReceiptCommand(p, deps);
    registerPaymentCommands(p, deps);
    registerCreditNoteCommand(p, deps);
    try {
      await p.parseAsync(['node', 'mnemosine', ...argv, '-e', f.entityId, '-t', f.tenantId]);
    } catch (e) {
      err.push(`${(e as Error).message}\n`);
      exitCode = exitCodeFor(e);
    }
  } finally {
    process.stdout.write = stdout;
    process.stderr.write = stderr;
  }
  return { exitCode, out: out.join(''), err: err.join(''), asked };
}

const post = (path: string, body: Record<string, unknown>) =>
  pedir(server, 'POST', path, body, { 'Idempotency-Key': uuidv4() });
const restReceipt = (id: string, more: Record<string, unknown> = {}) =>
  post(`/v1/invoices/${id}/payments`, { payment_date: DAY, payment_method: 'spei', payment_amount: '1160.00', ...more });
const restPayment = (id: string, more: Record<string, unknown> = {}) => post('/v1/bills/payments', {
  entity_id: f.entityId, vendor_id: vendorId, payment_date: DAY, payment_method: 'spei', payment_amount: '1160.00',
  applications: [{ bill_id: id, amount_applied: '1160.00' }], ...more,
});

beforeAll(async () => {
  other = await crearInquilino('MNE-001-1332 another entity');
  f = await crearInquilino('MNE-001-1332 payment names its bank');
  await query(`UPDATE account_roles SET account_id = $2 WHERE entity_id = $1 AND role = 'banco' AND qualifier IS NULL`, [f.entityId, f.cuentas['1111']]);
  customerId = (await createCustomer({ entity_id: f.entityId, company_name: 'Cliente Puntual SA', currency_code: 'MXN', created_by: f.userId })).id as string;
  vendorId = (await createVendor({ entity_id: f.entityId, company_name: 'Proveedor Puntual SA', currency_code: 'MXN', created_by: f.userId })).id as string;
  await bank('Operativa', '1191');
  await bank('Inversión', '1192');
  await bank('Caja matriz', '1193', 'petty-cash');
  await bank('Caja sucursal', '1194', 'petty-cash');
  await bank('Tarjeta empresarial', '1195', 'credit-card');
  await bank('Dólares', '1196', 'checking', 'USD');
  server = await levantar([['/v1/bills', billsRouter], ['/v1/invoices', invoicesRouter]], sesionDe(f));
}, 180_000);

afterAll(async () => {
  await drainAttestations(2000);
  await server?.cerrar();
  await closeDatabase();
});

describe('two active banks and none named: refused by key, naming both, with nothing written', () => {
  it('a bank named in another spelling of its id is that bank, for a receipt, a payment and a refund; another firm\'s is still not found', async () => {
    const id = banks['Inversión'];
    for (const bankAccountId of [id.toUpperCase(), `{${id}}`, id.replaceAll('-', '')]) {
      const [inv, b, cn] = [await invoice(), await bill(), await note()];
      await active('Operativa', 'Inversión');
      expect(await moved('customer_payments', (await collect(inv.id, { bankAccountId })).paymentId)).toEqual({ bank: id, line: '1192 1160.00' });
      expect(await moved('vendor_payments', (await pay(b.id, { bankAccountId })).paymentId)).toEqual({ bank: id, line: '1192 -1160.00' });
      expect(await cashLine((await refund(cn.id, bankAccountId)).entryId)).toBe('1192 -1160.00');
    }
    const inv = await invoice();
    const theirs = uuidv4();
    await query(
      `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code) VALUES ($1,$2,'Ajena','BBVA México',$3,'MXN')`,
      [theirs, other.entityId, other.cuentas['1112']]);
    expect((await refused(() => collect(inv.id, { bankAccountId: theirs.toUpperCase() }))).statusCode).toBe(404);
  }, 120_000);

  it('over the API the id keeps its hyphens: in capitals it is that bank, in braces or without them a 422 naming the field, with nothing written', async () => {
    const id = banks['Inversión'];
    const [inv, b] = [await invoice(), await bill()];
    await active('Operativa', 'Inversión');
    const before = await written();
    for (const bank_account_id of [`{${id}}`, id.replaceAll('-', ''), `{${id.toUpperCase()}}`]) {
      for (const r of [await restReceipt(inv.id, { bank_account_id }), await restPayment(b.id, { bank_account_id })]) {
        expect(r.status, bank_account_id).toBe(422);
        expect(JSON.stringify(r.body)).toContain('VALIDATION_ERROR');
        expect(JSON.stringify(r.body)).toContain('bank_account_id');
      }
    }
    expect(await written()).toEqual(before);
    // The same documents, unpaid by the refusals, are paid through it in capitals.
    for (const [table, r, line] of [
      ['customer_payments', await restReceipt(inv.id, { bank_account_id: id.toUpperCase() }), '1192 1160.00'],
      ['vendor_payments', await restPayment(b.id, { bank_account_id: id.toUpperCase() }), '1192 -1160.00'],
    ] as const) {
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      const { journal_entry_id, bank_account_id } = (r.body as { data: { journal_entry_id: string; bank_account_id: string } }).data;
      expect(bank_account_id).toBe(id);
      const kept = await query<{ id: string }>(`SELECT id FROM ${table} WHERE journal_entry_id = $1`, [journal_entry_id]);
      expect(kept.rows).toHaveLength(1);
      expect(await moved(table, kept.rows[0].id)).toEqual({ bank: id, line });
    }
  }, 90_000);

  it('a receipt, a payment and a refund, at the service', async () => {
    const [inv, b, cn] = [await invoice(), await bill(), await note()];
    await active('Operativa', 'Inversión');
    for (const attempt of [() => collect(inv.id), () => pay(b.id), () => refund(cn.id)]) {
      const e = await refused(attempt);
      expect(e.statusCode).toBe(422);
      expect(e.messageKey).toMatchObject({ key: UNSTATED, params: { kind: 'bank', count: 2, accounts: 'Inversión, Operativa' } });
      expect(e.message).toContain('--bank');
      expect(e.message).toContain('bank_account_id');
      expect(e.localized('es')).toContain('Inversión, Operativa');
    }
    // Named, each of them goes through it.
    expect(await moved('customer_payments', (await collect(inv.id, { bankAccountId: banks['Inversión'] })).paymentId))
      .toEqual({ bank: banks['Inversión'], line: '1192 1160.00' });
  }, 90_000);

  it('at the terminal and over the API, which answers 422', async () => {
    const [inv, b, cn] = [await invoice(), await bill(), await note()];
    await active('Operativa', 'Inversión');
    const before = await written();
    for (const argv of [
      ['receipt', 'record', inv.number, '--amount', '1160.00', '--method', 'spei', '--date', DAY],
      ['payment', 'create', b.number, '--amount', '1160.00', '--method', 'spei', '--date', DAY],
      ['credit-note', 'refund', 'record', cn.number, '--date', '2026-07-21'],
    ]) {
      const r = await cli(argv);
      expect(r.exitCode, argv.join(' ')).not.toBe(0);
      expect(r.err).toContain('Inversión, Operativa');
      expect(r.asked).toEqual([]);
    }
    for (const r of [await restReceipt(inv.id), await restPayment(b.id)]) {
      expect(r.status).toBe(422);
      expect(JSON.stringify(r.body)).toContain('Inversión, Operativa');
    }
    expect(await written()).toEqual(before);
  }, 90_000);
});

describe('one active bank: it is used and kept on the payment', () => {
  it('a receipt, a payment and a refund move the ledger account of that bank, not the role', async () => {
    const cn = await note();
    await active('Operativa', 'Caja matriz', 'Tarjeta empresarial');
    expect(await moved('customer_payments', (await collect((await invoice()).id)).paymentId)).toEqual({ bank: banks['Operativa'], line: '1191 1160.00' });
    expect(await moved('vendor_payments', (await pay((await bill()).id)).paymentId)).toEqual({ bank: banks['Operativa'], line: '1191 -1160.00' });
    expect(await cashLine((await refund(cn.id)).entryId)).toBe('1191 -1160.00');
  }, 90_000);

  it('the terminal says which one before it asks, and the API answers it', async () => {
    await active('Operativa');
    const [inv, b] = [await invoice(), await bill()];
    for (const argv of [['receipt', 'record', inv.number], ['payment', 'create', b.number]]) {
      const r = await cli([...argv, '--amount', '1160.00', '--method', 'spei', '--date', DAY]);
      expect(r.exitCode, r.err).toBe(0);
      expect(r.err).toContain('Operativa');
      expect(r.asked.join()).toContain('Operativa');
    }
    const rest = await restReceipt((await invoice()).id);
    expect(rest.status).toBe(201);
    expect(rest.body).toMatchObject({ data: { bank_account_id: banks['Operativa'], warnings: [] } });
  }, 90_000);

  it('kept in another currency than the pesos collected, it is not taken for granted', async () => {
    await active('Dólares');
    const inv = await invoice();
    const e = await refused(() => collect(inv.id));
    expect(e.messageKey).toMatchObject({
      key: 'error.VALIDATION_ERROR.payment.only_account_other_currency', params: { account: 'Dólares', kept: 'USD', currency: 'MXN' },
    });
  }, 90_000);
});

describe('cash and the card', () => {
  it('cash moves the only cash box, also next to several banks', async () => {
    await active('Operativa', 'Inversión', 'Caja matriz');
    expect(await moved('customer_payments', (await collect((await invoice()).id, { paymentMethod: 'cash' })).paymentId))
      .toEqual({ bank: banks['Caja matriz'], line: '1193 1160.00' });
  }, 90_000);

  it('with several boxes, or with none, it asks which', async () => {
    const [inv, b] = [await invoice(), await bill()];
    await active('Operativa', 'Caja matriz', 'Caja sucursal');
    expect((await refused(() => pay(b.id, { paymentMethod: 'cash' }))).messageKey)
      .toMatchObject({ key: UNSTATED, params: { kind: 'cash', count: 2, accounts: 'Caja matriz, Caja sucursal' } });
    await active('Operativa');
    const none = await refused(() => collect(inv.id, { paymentMethod: 'cash' }));
    expect(none.messageKey).toMatchObject({ key: UNSTATED, params: { kind: 'cash', count: 0, accounts: 'Operativa' } });
    expect(none.message).toContain('bank account create --type petty-cash');
  }, 90_000);

  it('a payment with the card moves the only card; a customer\'s card reaches the bank', async () => {
    await active('Operativa', 'Tarjeta empresarial');
    expect(await moved('vendor_payments', (await pay((await bill()).id, { paymentMethod: 'credit_card' })).paymentId))
      .toEqual({ bank: banks['Tarjeta empresarial'], line: '1195 -1160.00' });
    expect(await moved('customer_payments', (await collect((await invoice()).id, { paymentMethod: 'credit_card' })).paymentId))
      .toEqual({ bank: banks['Operativa'], line: '1191 1160.00' });
  }, 90_000);
});

describe('an account with no ledger account of the entity', () => {
  it('is refused, named or alone, and the refusal names the command that links it', async () => {
    const id = uuidv4();
    await query(
      `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code, is_active)
       VALUES ($1,$2,'Sin ligar','BBVA México',$3,'MXN',false)`, [id, f.entityId, other.cuentas['1111']]);
    await active('Sin ligar');
    const inv = await invoice();
    for (const bankAccountId of [undefined, id]) {
      const e = await refused(() => collect(inv.id, { bankAccountId }));
      expect(e.messageKey).toMatchObject({ key: 'error.VALIDATION_ERROR.payment.own_account_without_ledger', params: { account: 'Sin ligar' } });
      expect(e.message).toContain('mnemosine bank account set "Sin ligar" --gl-account');
    }
  }, 90_000);
});

describe('an entity with no bank account registered', () => {
  it('keeps using the bank role, and says so at the service, the terminal and the API', async () => {
    await active();
    for (const paymentMethod of ['spei', 'cash']) {
      const r = await collect((await invoice()).id, { paymentMethod });
      expect(await moved('customer_payments', r.paymentId)).toEqual({ bank: null, line: '1111 1160.00' });
      expect(r.warnings).toEqual([{ key: 'payment.bank_role_used' }]);
    }
    const args = ['--amount', '1160.00', '--method', 'spei', '--date', DAY, '--yes'];
    const shown = await cli(['payment', 'create', (await bill()).number, ...args]);
    expect(shown.exitCode, shown.err).toBe(0);
    expect(shown.err).toContain('mnemosine bank account create');
    const json = await cli(['receipt', 'record', (await invoice()).number, ...args, '--json']);
    const [row] = (JSON.parse(json.out) as { rows: Array<{ bank_account: unknown; warnings: string[] }> }).rows;
    expect(row.bank_account).toBeNull();
    expect(row.warnings.join()).toContain('mnemosine bank account create');
    const rest = await restPayment((await bill()).id);
    expect(rest.status).toBe(201);
    expect(rest.body).toMatchObject({ data: { bank_account_id: null } });
    expect(JSON.stringify(rest.body)).toContain('mnemosine bank account create');
  }, 90_000);
});
