import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { copyFileSync, mkdtempSync } from 'node:fs';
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
import { enMarcoDelMayor } from '../../src/services/banking/reconciliation-service.js';
import { leerExtracto } from '../../src/services/banking/parsers/index.js';
import { ValidationError } from '../../src/utils/errors.js';

// ============================================================
// MNE-001-1154 (#124, J1·13) · an OFX credit card statement (CCSTMTRS)
// enters a credit-card account with the sign of a liability.
//
// The reader is wired as the CLI wires it, and the format is sniffed. The
// statement is HAND-BUILT and ANONYMIZED: fake card number (…8842), fake
// FITIDs, fake merchants.
//
// Figures by hand. The file writes the holder's view: a purchase −100.00, a
// payment +250.00, a purchase −42.50, and the debt −492.50. Stored in the
// card's frame: +100.00, −250.00, +42.50 (−107.50), closing 492.50 owed, so
// the opening the file does not carry is 492.50 + 107.50 = 600.00. In the
// ledger's frame (`enMarcoDelMayor`) the closing is −492.50: a credit balance.
// ============================================================

const read: LeerExtracto = (input) => leerExtracto(input.contenido, { formato: input.formato, perfil: input.perfil });

const FIXTURES = path.resolve(__dirname, '../fixtures/bank');
const CARD = 'lakeside-card-2026-11.ofx';

let f: Fixture;
let card: string;
let checking: string;
let dir: string;

async function glAccount(code: string, type: 'asset' | 'liability'): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO accounts (id, code, name, account_type, normal_balance, entity_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [id, code, `GL ${code}`, type, type === 'asset' ? 'debit' : 'credit', f.entityId, f.userId]
  );
  return id;
}

async function bankAccount(name: string, type: string, gl: string): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code,
       account_type, account_number_last4, is_active)
     VALUES ($1, $2, $3, 'Lakeside Bank', $4, 'USD', $5, '8842', true)`,
    [id, f.entityId, name, gl, type]
  );
  return id;
}

function importFile(account: string): Promise<ResultadoImportacion> {
  const file = path.join(dir, `${account}-${CARD}`);
  copyFileSync(path.join(FIXTURES, CARD), file);
  return importarEstadoDeCuenta(
    { entityId: f.entityId, userId: f.userId, bankAccountId: account, ruta: file },
    { leer: read }
  );
}

async function counts(account: string): Promise<[number, number]> {
  const r = await query<{ s: number; t: number }>(
    `SELECT (SELECT COUNT(*) FROM bank_statements WHERE bank_account_id = $1)::int AS s,
            (SELECT COUNT(*) FROM bank_transactions WHERE bank_account_id = $1)::int AS t`,
    [account]
  );
  return [r.rows[0].s, r.rows[0].t];
}

beforeAll(async () => {
  olvidarAlcances();
  dir = mkdtempSync(path.join(tmpdir(), 'mne-1154-'));
  f = await crearInquilino('MNE-001-1154 OFX card', { pais: 'US' });
  card = await bankAccount('Lakeside Card', 'credit-card', await glAccount('2105-CARD', 'liability'));
  checking = await bankAccount('Lakeside Checking', 'checking', await glAccount('1103-CHK', 'asset'));
}, 120_000);

afterAll(async () => {
  await closeDatabase();
});

describe('MNE-001-1154 · an OFX credit card statement enters a credit-card account with the sign of a liability', () => {
  it('a charge of 100.00 and a payment of 250.00 enter with opposite signs, and the balance closes', async () => {
    const imported = await importFile(card);
    expect(imported).toMatchObject({
      formato: 'ofx',
      moneda: 'USD',
      periodoInicio: '2026-11-01',
      periodoFin: '2026-11-30',
      saldoInicial: '600.0000',
      saldoFinal: '492.5000',
      lineasLeidas: 3,
      importadas: 3,
      duplicadas: 0,
    });
    // The declared card (…8842) is the account's, and the chain closes.
    expect(imported.hallazgos.filter((h) => h.severity === 'blocking')).toEqual([]);

    const lines = await query<{ fitid: string; amount: string; type: string }>(
      `SELECT bank_transaction_id AS fitid, amount::text AS amount, transaction_type AS type
         FROM bank_transactions WHERE statement_id = $1
        ORDER BY transaction_date, bank_transaction_id COLLATE "C"`,
      [imported.statementId]
    );
    expect(lines.rows).toEqual([
      { fitid: '2026110488420001', amount: '100.0000', type: 'debit' },
      { fitid: '2026111588420002', amount: '-250.0000', type: 'credit' },
      { fitid: '2026112288420003', amount: '42.5000', type: 'debit' },
    ]);

    const stored = await query<{ opening: string; closing: string; sum: string }>(
      `SELECT s.opening_balance::text AS opening, s.closing_balance::text AS closing,
              (SELECT SUM(amount) FROM bank_transactions WHERE statement_id = s.id)::text AS sum
         FROM bank_statements s WHERE s.id = $1`,
      [imported.statementId]
    );
    expect(stored.rows).toEqual([{ opening: '600.0000', closing: '492.5000', sum: '-107.5000' }]);
    // What the reconciliation reads: a liability's credit balance.
    expect(enMarcoDelMayor('credit-card', stored.rows[0].closing)).toBe('-492.50');
  });

  it('the same card statement against a checking account is refused by key and stores nothing', async () => {
    const refused = await importFile(checking).then(
      () => null,
      (e: unknown) => e
    );
    expect(refused).toBeInstanceOf(ValidationError);
    expect((refused as ValidationError).messageKey).toEqual({
      key: 'error.VALIDATION_ERROR.bank_ofx.credit_card',
      params: { type: 'checking' },
    });
    expect(await counts(checking)).toEqual([0, 0]);
  });
});
