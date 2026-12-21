import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { copyFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { query, closeDatabase } from '../../src/database/connection.js';
import { olvidarAlcances } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import {
  importarEstadoDeCuenta,
  type LeerExtracto,
  type ResultadoImportacion,
} from '../../src/services/banking/bank-statement-service.js';
import { leerExtracto } from '../../src/services/banking/parsers/index.js';
import { ValidationError } from '../../src/utils/errors.js';

// ============================================================
// MNE-001-1178 (#97) · a bank statement imported into a credit-card account is
// refused by key and writes nothing.
//
// On develop an OFX <STMTRS> or a CSV entered a credit-card account as it
// came, money held positive: the checking fixture's POS purchase of −64.15
// would lower the card's debt instead of raising it. Now both are refused,
// naming the account and the format, with or without --dry-run, and the card
// statement (<CCSTMTRS>) still enters the same account afterwards. The reader
// is wired as the CLI wires it, and the format is sniffed. Every file is
// synthetic: the fixtures under tests/fixtures/bank and a CSV written here.
// ============================================================

const read: LeerExtracto = (input) => leerExtracto(input.contenido, { formato: input.formato, perfil: input.perfil });
const KEY = 'error.VALIDATION_ERROR.bank_statement.not_card_statement';
const FIXTURES = path.resolve(__dirname, '../fixtures/bank');

const CSV = [
  'fecha,descripcion,importe,saldo',
  '2026-11-04,COMPRA PAPELERIA,-100.00,-100.00',
  '2026-11-15,PAGO A LA TARJETA,250.00,150.00',
  '',
].join('\n');

let f: Fixture;
let card: string;
let dir: string;

function fixture(name: string): string {
  const file = path.join(dir, `${uuidv4()}-${name}`);
  copyFileSync(path.join(FIXTURES, name), file);
  return file;
}

function written(name: string, text: string): string {
  const file = path.join(dir, `${uuidv4()}-${name}`);
  writeFileSync(file, text, 'utf8');
  return file;
}

function importFile(file: string, dryRun = false): Promise<ResultadoImportacion> {
  return importarEstadoDeCuenta(
    { entityId: f.entityId, userId: f.userId, bankAccountId: card, ruta: file },
    { leer: read, ...(dryRun ? { dryRun } : {}) }
  );
}

async function refusal(promise: Promise<unknown>): Promise<ValidationError> {
  const err = await promise.then(() => undefined, (e: unknown) => e);
  expect(err).toBeInstanceOf(ValidationError);
  return err as ValidationError;
}

async function counts(): Promise<[number, number]> {
  const r = await query<{ s: number; t: number }>(
    `SELECT (SELECT COUNT(*) FROM bank_statements WHERE bank_account_id = $1)::int AS s,
            (SELECT COUNT(*) FROM bank_transactions WHERE bank_account_id = $1)::int AS t`,
    [card]
  );
  return [r.rows[0].s, r.rows[0].t];
}

beforeAll(async () => {
  olvidarAlcances();
  dir = mkdtempSync(path.join(tmpdir(), 'mne-1178-'));
  f = await crearInquilino('MNE-001-1178 bank statement into a card', { pais: 'US' });
  const gl = uuidv4();
  await query(
    `INSERT INTO accounts (id, code, name, account_type, normal_balance, entity_id, created_by)
     VALUES ($1, '2105-CARD', 'GL 2105-CARD', 'liability', 'credit', $2, $3)`,
    [gl, f.entityId, f.userId]
  );
  // No card number is registered, so the identity check only warns: what
  // stops the checking statement is its kind, not the number it declares.
  card = uuidv4();
  await query(
    `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code,
       account_type, is_active)
     VALUES ($1, $2, 'Lakeside Card', 'Lakeside Bank', $3, 'USD', 'credit-card', true)`,
    [card, f.entityId, gl]
  );
}, 120_000);

afterAll(async () => {
  await closeDatabase();
});

describe('MNE-001-1178 · a bank statement imported into a credit-card account is refused by key', () => {
  it('an OFX <STMTRS> is refused naming the card and OFX, and stores nothing', async () => {
    const err = await refusal(importFile(fixture('lakeside-checking-2026-11.ofx')));
    expect(err.messageKey).toEqual({ key: KEY, params: { account: 'Lakeside Card', format: 'ofx' } });
    expect(await counts()).toEqual([0, 0]);
  });

  it('a CSV is refused naming the card and CSV, with or without --dry-run, and stores nothing', async () => {
    for (const dryRun of [false, true]) {
      const err = await refusal(importFile(written('noviembre.csv', CSV), dryRun));
      expect(err.messageKey).toEqual({ key: KEY, params: { account: 'Lakeside Card', format: 'csv' } });
    }
    expect(await counts()).toEqual([0, 0]);
  });

  it('the card statement (<CCSTMTRS>) still enters the same account, debt positive', async () => {
    const imported = await importFile(fixture('lakeside-card-2026-11.ofx'));
    expect(imported).toMatchObject({ formato: 'ofx', saldoInicial: '600.0000', saldoFinal: '492.5000', importadas: 3 });
    expect(await counts()).toEqual([1, 3]);
  });
});
