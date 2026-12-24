import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Command } from 'commander';
import fs from 'node:fs';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import billsRouter from '../../src/api/rest/routes/bills.js';
import { registerBillCommand } from '../../src/cli/bill-command.js';
import { query, closeDatabase } from '../../src/database/connection.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { exigirPar, fijarTipo } from '../../src/services/fx/rate-service.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { levantar, pedir, sesionDe, type Servidor } from './helpers/servidor.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-1323 (#1528) · A FOREIGN-CURRENCY BILL CAPTURED BY HAND TAKES ITS
// EXCHANGE RATE AND CAN BE APPROVED, FROM THE TERMINAL AND OVER THE API.
//
// Hand figures, the acceptance's case: 1,000.00 USD of 15 July 2026 with
// 18.5000 published that day (source `dof`, the default of
// `fuente_tipo_cambio`): the liability is 18,500.00. Written at 18.60 it is
// 18,600.00. 16 July has no rate published. Everything is synthetic.
// ============================================================

const PUBLISHED = '2026-07-15';
const UNPUBLISHED = '2026-07-16';
let f: Fixture;
let srv: Servidor;
let email: string;

type Row = Record<string, unknown>;
const rows = async <T extends Row = Row>(sql: string, params: unknown[]) => (await query<T>(sql, params)).rows;

/** The real `bill` command, answering yes to its question. */
async function cli(...argv: string[]): Promise<{ out: string; err: string; errors: string[] }> {
  const program = new Command('mnemosine').exitOverride();
  program.configureOutput({ writeErr: () => undefined });
  const seen = { out: '', err: '', errors: [] as string[] };
  const id = (text: string) => text;
  registerBillCommand(program, {
    palette: { dim: id, bold: id, cyan: id, red: id, green: id, yellow: id } as never,
    shutdown: () => undefined,
    reportError: (e: unknown) => { seen.errors.push(String((e as Error)?.message ?? e)); },
    confirm: () => Promise.resolve(true),
  });
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => { seen.out += String(chunk); return true; });
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => { seen.err += String(chunk); return true; });
  try {
    await program.parseAsync(['node', 'mnemosine', 'bill', ...argv, '--entity', f.entityId, '--tenant', f.tenantId, '--user', email]);
  } catch (e) {
    seen.errors.push(String((e as Error).message)); // commander's own refusal: an option or a command it does not know
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
  return seen;
}

const LINE = 'account=6100;price=1000.00;vat=no_objeto';
const create = (date: string, ...more: string[]) =>
  cli('create', 'V-1323', '--bill-date', date, '--due-date', date, '--line', LINE, ...more);
const billBody = (date: string, extra: Row = {}): Row => ({
  entity_id: f.entityId, vendor_id: vendorId, bill_date: date, due_date: date, currency_code: 'USD',
  lines: [{ account_id: f.cuentas['6100'], unit_price: '1000.00', vat_regime: 'no_objeto' }], ...extra,
});
const post = (body: Row) => pedir(srv, 'POST', '/v1/bills', body);
let vendorId: string;

/** The last bill captured, as the terminal would name it. */
const last = async () => (await rows<{ id: string; bill_number: string; rate: string; status: string }>(
  `SELECT id, bill_number, trim_scale(exchange_rate)::text AS rate, status FROM bills WHERE entity_id = $1 ORDER BY created_at DESC, bill_number DESC LIMIT 1`,
  [f.entityId]))[0];
const count = async () => Number((await rows<{ n: string }>(`SELECT count(*)::text AS n FROM bills WHERE entity_id = $1`, [f.entityId]))[0].n);
/** The credit to accounts payable of the bill's posted entry, with its origin. */
const liability = async (id: string) => (await rows<{ mxn: string; usd: string; rate: string }>(
  `SELECT l.credit_amount::numeric(19,2)::text AS mxn, l.foreign_credit::numeric(19,2)::text AS usd, trim_scale(l.exchange_rate)::text AS rate
     FROM bills b JOIN journal_entries je ON je.id = b.journal_entry_id AND je.status = 'posted'
     JOIN journal_entry_lines l ON l.journal_entry_id = je.id AND l.account_id = $3
    WHERE b.id = $1 AND b.entity_id = $2`, [id, f.entityId, f.roles.cxp]))[0];
/** The origin of the rate, as the audit trail keeps it, newest first. */
const origins = async (id: string) => (await rows<{ v: { exchange_rate?: string; exchange_rate_origin?: string } }>(
  `SELECT new_values AS v FROM audit_log WHERE entity_id = $1 AND legal_entity_id = $2 AND new_values ? 'exchange_rate_origin'
    ORDER BY "timestamp" DESC`, [id, f.entityId])).map((r) => `${r.v.exchange_rate} ${r.v.exchange_rate_origin}`);
/** A draft as they were captured before: in dollars, with the column's 1.0. */
async function legacyDraft(date: string, cfdiUuid: string | null = null): Promise<{ id: string; number: string }> {
  const [id, number] = [uuidv4(), `OLD-${uuidv4().slice(0, 8)}`];
  await query(
    `INSERT INTO bills (id, entity_id, bill_number, vendor_id, subtotal, tax_amount, total_amount, amount_due, currency_code,
       bill_date, due_date, status, created_by, cfdi_uuid)
     VALUES ($1, $2, $3, $4, 1000, 0, 1000, 1000, 'USD', $5, $5, 'draft', $6, $7)`,
    [id, f.entityId, number, vendorId, date, f.userId, cfdiUuid]
  );
  await query(
    `INSERT INTO bill_lines (id, bill_id, line_number, account_id, quantity, unit_price, line_amount, tax_amount, total_amount)
     VALUES ($1, $2, 1, $3, 1, 1000, 1000, 0, 1000)`, [uuidv4(), id, f.cuentas['6100']]
  );
  return { id, number };
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1323 bill exchange rate');
  email = (await rows<{ email: string }>(`SELECT email FROM users WHERE id = $1`, [f.userId]))[0].email;
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  vendorId = uuidv4();
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'V-1323', 'Synthetic Cloud Ltd', 'SIN060101AB1', 'rfc', 'USD', $3)`, [vendorId, f.entityId, f.userId]
  );
  await fijarTipo({ par: exigirPar('USD/MXN'), fecha: PUBLISHED, tasa: '18.5000', fuente: 'dof', creadoPor: f.userId });
  srv = await levantar([['/v1/bills', billsRouter]], sesionDe(f));
}, 180_000);

afterAll(async () => {
  await srv?.cerrar();
  await drainAttestations(3000);
  await closeDatabase();
});

describe('from the terminal', () => {
  it('with no rate written, the bill takes 18.5000 published that day, and approving it owes 18,500.00', async () => {
    const seen = await create(PUBLISHED);
    expect(seen.errors).toEqual([]);
    const bill = await last();
    expect(bill).toMatchObject({ rate: '18.5', status: 'draft' });
    expect(seen.err).toMatch(/USD.*18\.5.*dof.*2026-07-15/);
    expect(await origins(bill.id)).toEqual(['18.5 dof 2026-07-15']);

    expect((await cli('approve', bill.bill_number)).errors).toEqual([]);
    expect(await liability(bill.id)).toEqual({ mxn: '18500.00', usd: '1000.00', rate: '18.5' });
  }, 60_000);

  it('--exchange-rate 18.60 is the one stored, said to be written by hand, and approving it owes 18,600.00', async () => {
    const seen = await create(PUBLISHED, '--exchange-rate', '18.60');
    expect(seen.errors).toEqual([]);
    const bill = await last();
    expect(bill.rate).toBe('18.6');
    expect(seen.err).toMatch(/18\.6.*written/);
    expect(await origins(bill.id)).toEqual(['18.6 written']);
    expect((await cli('approve', bill.bill_number)).errors).toEqual([]);
    expect(await liability(bill.id)).toEqual({ mxn: '18600.00', usd: '1000.00', rate: '18.6' });
  }, 60_000);

  it('with no rate published nor written it is refused at capture, naming `fx rate download`, and nothing is stored', async () => {
    const before = await count();
    const seen = await create(UNPUBLISHED);
    expect(seen.errors).toHaveLength(1);
    expect(seen.errors[0]).toContain('mnemosine fx rate download');
    expect(await count()).toBe(before);
  });

  it("in the books' currency a rate is refused; so is one that is no rate, or 1", async () => {
    const before = await count();
    const ownCurrency = await create(PUBLISHED, '--currency', 'MXN', '--exchange-rate', '18.60');
    expect(ownCurrency.errors.join()).toMatch(/MXN.*takes no exchange rate/);
    for (const [bad, says] of [['abc', /not a number/], ['-3', /positive/], ['1', /\b1\b.*not a rate/]] as const) {
      expect((await create(PUBLISHED, `--exchange-rate=${bad}`)).errors.join()).toMatch(says);
    }
    expect(await count()).toBe(before);
  });

  it('bill edit changes the rate of a draft, back to the published one with no figure, and only of a draft', async () => {
    await create(PUBLISHED, '--exchange-rate', '18.60');
    const bill = await last();
    expect((await cli('edit', bill.bill_number, '--exchange-rate', '18.70')).errors).toEqual([]);
    expect((await last()).rate).toBe('18.7');
    const published = await cli('edit', bill.bill_number, '--exchange-rate');
    expect(published.errors).toEqual([]);
    expect(published.out + published.err).toMatch(/18\.5.*dof/);
    expect((await last()).rate).toBe('18.5');
    expect(await origins(bill.id)).toEqual(['18.5 dof 2026-07-15', '18.7 written', '18.6 written']);

    await cli('approve', bill.bill_number);
    const refused = await cli('edit', bill.bill_number, '--exchange-rate', '19');
    expect(refused.errors.join()).toMatch(/approved.*draft/);
    expect((await last()).rate).toBe('18.5');
  }, 60_000);

  it('a draft that kept the 1.0 of the column takes its rate when it is edited, or when it is approved', async () => {
    const edited = await legacyDraft(UNPUBLISHED);
    // No rate for that day: approving it says what to load, and the draft stays a draft.
    expect((await cli('approve', edited.number)).errors.join()).toContain('mnemosine fx rate download');
    expect((await cli('edit', edited.number, '--exchange-rate', '18.60')).errors).toEqual([]);
    expect((await cli('approve', edited.number)).errors).toEqual([]);
    expect(await liability(edited.id)).toEqual({ mxn: '18600.00', usd: '1000.00', rate: '18.6' });

    const approved = await legacyDraft(PUBLISHED);
    const seen = await cli('approve', approved.number);
    expect(seen.errors).toEqual([]);
    expect(seen.err).toMatch(/18\.5.*dof/);
    expect(await liability(approved.id)).toEqual({ mxn: '18500.00', usd: '1000.00', rate: '18.5' });
    expect(await origins(approved.id)).toEqual(['18.5 dof 2026-07-15']);
  }, 60_000);
});

describe('a draft bill that comes from a CFDI', () => {
  it('follows received_cfdi_exchange_rate: held while nobody answers it, and never by a rate written by hand', async () => {
    const uuid = uuidv4().toUpperCase();
    const xml = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'cfdi', 'factura-consultoria-2001.xml'), 'utf8')
      .replace('F7C0E1A3-6D41-4C8F-B05E-314C5D6E7F80', uuid).replace('Moneda="MXN"', 'Moneda="USD" TipoCambio="18.55"');
    expect(xml).toContain('TipoCambio="18.55"');
    await new PreRegistrationService().processXMLUpload(f.entityId, xml, 'manual_upload', f.userId);
    const draft = await legacyDraft(PUBLISHED, uuid);

    expect((await cli('approve', draft.number)).errors.join()).toContain('received_cfdi_exchange_rate');
    expect((await cli('edit', draft.number, '--exchange-rate', '18.60')).errors.join()).toContain('received_cfdi_exchange_rate');

    await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'received_cfdi_exchange_rate', 'document_rate', email);
    expect((await cli('approve', draft.number)).errors).toEqual([]);
    expect(await liability(draft.id)).toEqual({ mxn: '18550.00', usd: '1000.00', rate: '18.55' });
    expect(await origins(draft.id)).toEqual(['18.55 document_rate']);
  }, 60_000);
});

describe('over the API', () => {
  it('with no exchange_rate the bill takes the published one, says where it comes from, and approving it owes 18,500.00', async () => {
    const r = await post(billBody(PUBLISHED));
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const { data, meta } = r.body as { data: { id: string; exchange_rate: string }; meta: Row };
    expect(Number(data.exchange_rate)).toBe(18.5);
    expect(meta.exchange_rate).toEqual({ rate: '18.5', origin: 'dof', date: PUBLISHED });
    expect((await pedir(srv, 'POST', `/v1/bills/${data.id}/approve`)).status).toBe(200);
    expect(await liability(data.id)).toEqual({ mxn: '18500.00', usd: '1000.00', rate: '18.5' });
  });

  it('exchange_rate 18.60 is stored and approving it owes 18,600.00', async () => {
    const r = await post(billBody(PUBLISHED, { exchange_rate: '18.60' }));
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const { data, meta } = r.body as { data: { id: string }; meta: Row };
    expect(meta.exchange_rate).toEqual({ rate: '18.6', origin: 'written', date: null });
    expect((await pedir(srv, 'POST', `/v1/bills/${data.id}/approve`)).status).toBe(200);
    expect(await liability(data.id)).toEqual({ mxn: '18600.00', usd: '1000.00', rate: '18.6' });
  });

  it("with neither it is refused naming `fx rate download`, and a rate in the books' currency too; nothing is stored", async () => {
    const before = await count();
    const missing = await post(billBody(UNPUBLISHED));
    expect(missing.status).toBe(422);
    expect(JSON.stringify(missing.body)).toContain('mnemosine fx rate download');
    const ownCurrency = await post(billBody(PUBLISHED, { currency_code: 'MXN', exchange_rate: 18.6 }));
    expect(ownCurrency.status).toBe(422);
    expect(JSON.stringify(ownCurrency.body)).toMatch(/takes no exchange rate|no lleva tipo de cambio/);
    expect(await count()).toBe(before);
  });
});
