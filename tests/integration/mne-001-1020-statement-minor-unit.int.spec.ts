import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import express from 'express';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { query, closeDatabase } from '../../src/database/connection.js';
import { olvidarAlcances } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { levantar, pedir, sesionDe, type Servidor } from './helpers/servidor.js';
import { negotiateLocale } from '../../src/api/rest/middleware/locale.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { importarEstadoDeCuenta, type LeerExtracto, type OpcionesImportacion } from '../../src/services/banking/bank-statement-service.js';
import { leerExtracto } from '../../src/services/banking/parsers/index.js';
import { contabilizarComisiones } from '../../src/services/banking/treasury-posting.js';
import { ValidationError, type AppError } from '../../src/utils/errors.js';
import bankReconciliationRouter from '../../src/api/rest/routes/bank-reconciliation.js';

// ============================================================
// MNE-001-1020 (#1066) · A STATEMENT MOVEMENT FINER THAN THE MINOR UNIT OF ITS
// ACCOUNT'S CURRENCY IS REFUSED AT IMPORT, NOT SKIPPED AT POSTING.
//
// The reproduction, with figures: a peso account, a February CSV with a fee of
// -348.1234 and a deposit of 1,000.00. On develop the statement entered whole
// (amount -348.1234) and `bank fee post` skipped the fee as
// `finer-than-minor-unit`: the bank charged it and the books never saw it.
// Now the import is refused by key, naming the movement, its line, the amount
// and the currency, and writes nothing. January, imported before, and a legacy
// four-decimal movement stay as they were. The reader is wired as the CLI
// wires it (`leerConParsers`). Every party is synthetic.
// ============================================================

const read: LeerExtracto = (input) => leerExtracto(input.contenido, { formato: input.formato, perfil: input.perfil });
const KEY = 'error.VALIDATION_ERROR.bank_movement_minor_unit';

let f: Fixture;
let mxnAccount: string;
let dollars: string;
let dir: string;
let server: Servidor;
let legacyId: string;

const JANUARY = [
  'fecha,descripcion,importe,saldo',
  '2026-01-05,DEPOSITO INICIAL,5000.00,5000.00',
  '',
].join('\n');

const FEBRUARY = [
  'fecha,descripcion,importe,saldo',
  '2026-02-03,DEPOSITO CLIENTE,1000.00,6000.00',
  '2026-02-18,COMISION MANEJO DE CUENTA,-348.1234,5651.8766',
  '',
].join('\n');

async function bankAccount(name: string, currency: string, code: string): Promise<string> {
  const gl = uuidv4();
  await query(
    `INSERT INTO accounts (id, code, name, account_type, fs_category, entity_id, currency_code, normal_balance, created_by)
     VALUES ($1,$2,$3,'asset','current_assets',$4,$5,'debit',$6)`,
    [gl, code, `Banco ${name}`, f.entityId, currency, f.userId]
  );
  const id = uuidv4();
  await query(
    `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code, account_type, is_active)
     VALUES ($1,$2,$3,'Banco de prueba',$4,$5,'checking',true)`,
    [id, f.entityId, name, gl, currency]
  );
  return id;
}

function file(name: string, text: string): string {
  const p = path.join(dir, name);
  writeFileSync(p, text, 'utf8');
  return p;
}

const importFile = (account: string, filePath: string, extra: Partial<Pick<OpcionesImportacion, 'formato' | 'dryRun'>> = {}) =>
  importarEstadoDeCuenta(
    { entityId: f.entityId, userId: f.userId, bankAccountId: account, ruta: filePath },
    { leer: read, ...extra }
  );

/** Every statement and movement of the account, whole: a refused import changes none. */
async function staging(account: string): Promise<string> {
  const r = await query<{ row: unknown }>(
    `SELECT jsonb_build_object(
       'statements', (SELECT jsonb_agg(to_jsonb(s) ORDER BY s.id) FROM bank_statements s WHERE s.bank_account_id = $1),
       'movements', (SELECT jsonb_agg(to_jsonb(t) ORDER BY t.id) FROM bank_transactions t WHERE t.bank_account_id = $1)) AS row`,
    [account]
  );
  return JSON.stringify(r.rows[0].row);
}

async function refused(promise: Promise<unknown>): Promise<AppError> {
  const err = await promise.then(() => undefined, (e: unknown) => e);
  expect(err).toBeInstanceOf(ValidationError);
  return err as AppError;
}

beforeAll(async () => {
  olvidarAlcances();
  dir = mkdtempSync(path.join(tmpdir(), 'mne-1020-'));
  f = await crearInquilino('MNE-001-1020 Extracto al centavo');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  mxnAccount = await bankAccount('Operativa MXN', 'MXN', '1110-1020');
  dollars = await bankAccount('Checking USD', 'USD', '1112-1020');

  // January entered clean, before; and a fee stored at four decimals as an
  // import before this task could leave it.
  await importFile(mxnAccount, file('enero.csv', JANUARY));
  legacyId = uuidv4();
  await query(
    `INSERT INTO bank_transactions (id, bank_account_id, transaction_date, amount, transaction_type, description, is_matched)
     VALUES ($1,$2,'2026-01-20',-100.0050,'fee','COMISION ANTERIOR',false)`,
    [legacyId, mxnAccount]
  );
  // The language is negotiated app-wide (src/index.ts), ahead of the router.
  server = await levantar([['/v1/bank-accounts', express.Router().use(negotiateLocale, bankReconciliationRouter)]], sesionDe(f));
}, 240_000);

afterAll(async () => {
  await server?.cerrar();
  await closeDatabase();
});

describe('MNE-001-1020 · bank statement import refuses a movement finer than the minor unit', () => {
  it('the February CSV with a fee of -348.1234 is refused by key, naming movement 2, line 3, the amount and MXN, and writes nothing', async () => {
    const before = await staging(mxnAccount);
    const err = await refused(importFile(mxnAccount, file('febrero.csv', FEBRUARY)));
    expect(err.messageKey).toEqual({
      key: KEY,
      params: {
        file: 'febrero.csv', row: 2, line: 3, date: '2026-02-18', amount: '-348.1234',
        currency: 'MXN', decimals: 2, account: 'Operativa MXN',
      },
    });
    expect(err.message).toMatch(/^febrero\.csv: movement 2 \(line 3\), dated 2026-02-18, states -348\.1234, finer than the minor unit of MXN/);
    // January and the legacy movement are what they were, byte for byte.
    expect(await staging(mxnAccount)).toBe(before);
  });

  it('a dry run is refused the same way', async () => {
    const before = await staging(mxnAccount);
    const err = await refused(importFile(mxnAccount, file('febrero-ensayo.csv', FEBRUARY), { dryRun: true }));
    expect(err.messageKey?.key).toBe(KEY);
    expect(await staging(mxnAccount)).toBe(before);
  });

  it('the same month at the cent enters, and its fee posts 300.10 + 48.02', async () => {
    const r = await importFile(mxnAccount, file('febrero-corregido.csv', FEBRUARY.replace('-348.1234,5651.8766', '-348.12,5651.88')));
    expect(r.importadas).toBe(2);
    const posted = await contabilizarComisiones(f.entityId, mxnAccount, {
      periodo: '2026-02', iva: { modo: 'tasa', tasa: '0.16' }, userId: f.userId,
    });
    // 348.12 / 1.16 = 300.1034… → 300.10; the VAT is the rest, 48.02.
    expect(posted.contabilizadas.map((c) => [c.total, c.base, c.iva])).toEqual([['348.1200', '300.1000', '48.0200']]);
  });

  it('a movement imported before stays and is still skipped by the posting, for the census', async () => {
    const amount = await query<{ amount: string }>('SELECT amount::text AS amount FROM bank_transactions WHERE id = $1', [legacyId]);
    expect(amount.rows[0].amount).toBe('-100.0050');
    const r = await contabilizarComisiones(f.entityId, mxnAccount, {
      periodo: '2026-01', iva: { modo: 'tasa', tasa: '0.16' }, userId: f.userId,
    });
    expect(r.omitidas.map((o) => [o.transactionId, o.motivo])).toEqual([[legacyId, 'finer-than-minor-unit']]);
  });

  it('an OFX in a dollar account with -12.345 is refused naming USD and its line; at the cent it enters', async () => {
    const source = readFileSync(path.resolve(__dirname, '../fixtures/bank/lakeside-checking-2026-10.qfx'), 'utf8');
    expect(source).toContain('<TRNAMT>-86.42');
    const before = await staging(dollars);
    const err = await refused(importFile(dollars, file('octubre.qfx', source.replace('<TRNAMT>-86.42', '<TRNAMT>-86.425')), { formato: 'qfx' }));
    expect(err.messageKey?.params).toMatchObject({ row: 2, amount: '-86.425', currency: 'USD', decimals: 2 });
    expect(typeof err.messageKey?.params?.line).toBe('number');
    expect(await staging(dollars)).toBe(before);
  });
});

describe('MNE-001-1020 · POST /v1/bank-accounts/:account_id/import refuses it too', () => {
  const body = (amount: string | number) => ({
    transactions: [
      { bank_transaction_id: `ok-${uuidv4()}`, transaction_date: '2026-03-02', amount: '250.00', description: 'DEPOSITO' },
      { bank_transaction_id: 'fee-0318', transaction_date: '2026-03-18', amount, transaction_type: 'debit', description: 'COMISION' },
    ],
  });

  it('a body with -348.1234 answers 422 by key in English and Spanish, naming transactions[1], its id, the amount and MXN, and writes nothing', async () => {
    const before = await staging(mxnAccount);
    const en = await pedir(server, 'POST', `/v1/bank-accounts/${mxnAccount}/import`, body('-348.1234'), { 'Accept-Language': 'en' });
    expect(en.status, JSON.stringify(en.body).slice(0, 400)).toBe(422);
    const [e] = (en.body as { errors: Array<{ code: string; message: string }> }).errors;
    expect(e.code).toBe('VALIDATION_ERROR');
    expect(e.message).toBe(
      'transactions[1] (fee-0318) states -348.1234, finer than the minor unit of MXN (2 decimals), the currency of ' +
        'the account "Operativa MXN". Nothing was imported: the books post MXN at its minor unit, so this movement ' +
        'would never reach them. Send the amount at the minor unit.'
    );
    const es = await pedir(server, 'POST', `/v1/bank-accounts/${mxnAccount}/import`, body(-348.1234), { 'Accept-Language': 'es' });
    expect(es.status).toBe(422);
    expect((es.body as { errors: Array<{ message: string }> }).errors[0].message).toBe(
      'transactions[1] (fee-0318) trae -348.1234, más fino que la unidad mínima de MXN (2 decimales), la moneda de ' +
        'la cuenta «Operativa MXN». No se importó nada: los libros registran MXN a su unidad mínima, así que ese ' +
        'movimiento nunca llegaría a ellos. Envía el importe a la unidad mínima.'
    );
    expect(await staging(mxnAccount)).toBe(before);
  });

  it('the same body at the cent enters both movements', async () => {
    const r = await pedir(server, 'POST', `/v1/bank-accounts/${mxnAccount}/import`, body('-348.12'));
    expect(r.status, JSON.stringify(r.body).slice(0, 400)).toBe(200);
    expect((r.body as { data: { imported: number; errors: string[] } }).data).toMatchObject({ imported: 2, errors: [] });
  });
});
