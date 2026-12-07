import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { query, closeDatabase } from '../../src/database/connection.js';
import { olvidarAlcances } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import {
  StatementHoldsNothingNewError,
  importarEstadoDeCuenta,
  type LeerExtracto,
  type ResultadoImportacion,
} from '../../src/services/banking/bank-statement-service.js';
import { leerExtracto } from '../../src/services/banking/parsers/index.js';
import { ConflictError } from '../../src/utils/errors.js';

// ============================================================
// MNE-001-340 (#124, J1·13) · `bank statement import --format ofx|qfx`
// against Postgres, idempotent by FITID.
//
// The reader is wired exactly as the CLI wires it (`leerConParsers` in
// src/cli/bank-command.ts is this one line), and `formato` is what `--format`
// passes. The two statements are HAND-BUILT and ANONYMIZED, in the structure a
// US retail bank exports: tests/fixtures/bank/. Fake names, the public test
// routing number 123456780, a fake account (…9173) and fake FITIDs.
//
// Figures by hand. October: lines +4,187.97, ledger balance 7,806.22, so the
// opening the file does not carry is 7,806.22 − 4,187.97 = 3,618.25. November
// starts on 31 October, as a date-range download does, repeating October's
// last two FITIDs (−12.00 and +0.87); its eight new lines add +4,981.20 and
// its ledger balance is 12,787.42.
// ============================================================

const read: LeerExtracto = (input) => leerExtracto(input.contenido, { formato: input.formato, perfil: input.perfil });

const FIXTURES = path.resolve(__dirname, '../fixtures/bank');
const OCTOBER = 'lakeside-checking-2026-10.qfx';
const NOVEMBER = 'lakeside-checking-2026-11.ofx';

let f: Fixture;
let checking: string;
let other: string;
let dir: string;

async function glAccount(code: string): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO accounts (id, code, name, account_type, normal_balance, entity_id, created_by)
     VALUES ($1, $2, $3, 'asset', 'debit', $4, $5)`,
    [id, code, `Bank ${code}`, f.entityId, f.userId]
  );
  return id;
}

async function bankAccount(name: string, last4: string, gl: string): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code,
       account_type, account_number_last4, is_active)
     VALUES ($1, $2, $3, 'Lakeside Bank', $4, 'USD', 'checking', $5, true)`,
    [id, f.entityId, name, gl, last4]
  );
  return id;
}

function fixture(name: string): string {
  const target = path.join(dir, name);
  copyFileSync(path.join(FIXTURES, name), target);
  return target;
}

function importFile(account: string, file: string, format: string): Promise<ResultadoImportacion> {
  return importarEstadoDeCuenta(
    { entityId: f.entityId, userId: f.userId, bankAccountId: account, ruta: file },
    { leer: read, formato: format }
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
  dir = mkdtempSync(path.join(tmpdir(), 'mne-340-'));
  f = await crearInquilino('MNE-001-340 OFX', { pais: 'US' });
  checking = await bankAccount('Lakeside Checking', '9173', f.roles.banco ?? Object.values(f.cuentas)[0]);
  other = await bankAccount('Lakeside Savings', '5521', await glAccount('1102-OFX'));
}, 120_000);

afterAll(async () => {
  await closeDatabase();
});

describe('MNE-001-340 · an OFX/QFX statement of a US bank enters bank staging, idempotent by FITID', () => {
  let october: ResultadoImportacion;

  it('the QFX (OFX 1.02 SGML) enters whole: eleven lines, each with its FITID as the native id', async () => {
    october = await importFile(checking, fixture(OCTOBER), 'qfx');
    expect(october).toMatchObject({
      formato: 'qfx',
      moneda: 'USD',
      periodoInicio: '2026-10-01',
      periodoFin: '2026-10-31',
      saldoInicial: '3618.2500',
      saldoFinal: '7806.2200',
      lineasLeidas: 11,
      importadas: 11,
      duplicadas: 0,
    });
    // The account is the one the file declares (…9173): nothing blocks.
    expect(october.hallazgos.filter((h) => h.severity === 'blocking')).toEqual([]);

    const stored = await query<{ source_format: string; opening: string; closing: string }>(
      `SELECT source_format, opening_balance::text AS opening, closing_balance::text AS closing
         FROM bank_statements WHERE id = $1`,
      [october.statementId]
    );
    expect(stored.rows).toEqual([{ source_format: 'qfx', opening: '3618.2500', closing: '7806.2200' }]);

    const lines = await query<{ fitid: string; amount: string; type: string; date: string }>(
      `SELECT bank_transaction_id AS fitid, amount::text AS amount, transaction_type AS type,
              transaction_date::text AS date
         FROM bank_transactions WHERE statement_id = $1
        ORDER BY bank_transaction_id COLLATE "C"`,
      [october.statementId]
    );
    expect(lines.rows).toHaveLength(11);
    expect(lines.rows[0]).toEqual({ fitid: '202610010461829304411', amount: '4250.0000', type: 'credit', date: '2026-10-01' });
    // The service charge and the interest reach `bank fee post` and `bank interest post`.
    expect(lines.rows.slice(-2)).toEqual([
      { fitid: '202610310461829304420', amount: '-12.0000', type: 'fee', date: '2026-10-31' },
      { fitid: '202610310461829304421', amount: '0.8700', type: 'interest', date: '2026-10-31' },
    ]);
    const total = await query<{ sum: string }>(
      'SELECT SUM(amount)::text AS sum FROM bank_transactions WHERE statement_id = $1',
      [october.statementId]
    );
    expect(total.rows[0].sum).toBe('4187.9700');
  });

  it('the same file again creates nothing: refused before it is read', async () => {
    await expect(importFile(checking, fixture(OCTOBER), 'qfx')).rejects.toBeInstanceOf(ConflictError);
    expect(await counts(checking)).toEqual([1, 11]);
  });

  it('a new download of October (other DTSERVER, other bytes, same FITIDs) stores nothing, and names why', async () => {
    const text = readFileSync(path.join(FIXTURES, OCTOBER), 'latin1');
    const again = text.replace('<DTSERVER>20261101083015.000[-5:EST]', '<DTSERVER>20261102071122.000[-5:EST]');
    expect(again).not.toBe(text);
    const file = path.join(dir, 'lakeside-checking-2026-10-again.qfx');
    writeFileSync(file, again, 'latin1');

    const refused = await importFile(checking, file, 'qfx').then(
      () => null,
      (e: unknown) => e
    );
    expect(refused).toBeInstanceOf(StatementHoldsNothingNewError);
    const verdict = (refused as StatementHoldsNothingNewError).verdict;
    expect([verdict.linesRead, verdict.duplicates]).toEqual([11, 11]);
    expect(verdict.existingStatements.map((s) => s.id)).toEqual([october.statementId]);
    expect(await counts(checking)).toEqual([1, 11]);
  });

  it('the November OFX 2.x (XML) adds only its eight new lines; the two October FITIDs are skipped by name', async () => {
    const november = await importFile(checking, fixture(NOVEMBER), 'ofx');
    expect(november).toMatchObject({
      formato: 'ofx',
      periodoInicio: '2026-10-31',
      periodoFin: '2026-11-30',
      saldoFinal: '12787.4200',
      lineasLeidas: 10,
      importadas: 8,
      duplicadas: 2,
    });
    expect(november.skipped.map((s) => [s.line, s.reference, s.existingStatementId])).toEqual([
      [1, '202610310461829304420', october.statementId],
      [2, '202610310461829304421', october.statementId],
    ]);
    expect(await counts(checking)).toEqual([2, 19]);
    const added = await query<{ sum: string }>(
      'SELECT SUM(amount)::text AS sum FROM bank_transactions WHERE statement_id = $1',
      [november.statementId]
    );
    expect(added.rows[0].sum).toBe('4981.2000');

    // Read again, sniffed this time: still nothing new.
    const file = path.join(dir, 'lakeside-checking-2026-11-again.ofx');
    writeFileSync(file, readFileSync(path.join(FIXTURES, NOVEMBER), 'utf8').replace('20261201091244', '20261202101500'));
    await expect(
      importarEstadoDeCuenta(
        { entityId: f.entityId, userId: f.userId, bankAccountId: checking, ruta: file },
        { leer: read }
      )
    ).rejects.toBeInstanceOf(StatementHoldsNothingNewError);
    expect(await counts(checking)).toEqual([2, 19]);
  });

  it('the statement of account …9173 does not enter account …5521', async () => {
    await expect(importFile(other, fixture(OCTOBER), 'qfx')).rejects.toThrow(/identidad/);
    expect(await counts(other)).toEqual([0, 0]);
  });
});
