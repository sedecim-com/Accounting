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
import { ConflictError, textIn } from '../../src/utils/errors.js';

// ============================================================
// MNE-001-1155 (#124, J1·13) · a bank's correction in OFX (CORRECTACTION
// REPLACE or DELETE, naming with CORRECTFITID the FITID it corrects) replaces
// or deletes that movement instead of entering as one more line.
//
// The first statement is a HAND-BUILT, ANONYMIZED fixture in the structure a
// US retail bank exports (fake account …7731, fake FITIDs); the downloads after
// it are written here from the same template.
//
// Figures by hand. 1-15 December: +1,000.00, −45.00 replaced by −54.00,
// −200.00, −30.00. Stored: +1,000.00 −54.00 −200.00 −30.00 = +716.00; the
// ledger balance is 2,716.00, so the opening the file does not carry is
// 2,000.00. Before the change the five lines entered (+671.00, opening 2,045.00).
// ============================================================

const read: LeerExtracto = (input) => leerExtracto(input.contenido, { formato: input.formato, perfil: input.perfil });

const FIXTURES = path.resolve(__dirname, '../fixtures/bank');
const FIRST = 'lakeside-checking-2026-12a.ofx';
/** A FITID of the downloads written here, numbered like the fixture's. */
const ID = (n: string): string => `20261220055773100${n}`;
const DEPOSIT = '202612010557731000101';
const ORIGINAL = '202612030557731000102';
const REPLACEMENT = '202612050557731000103';
const CHECK = '202612080557731000104';
const PARKING = '202612100557731000105';

let f: Fixture;
let account: string;
let dir: string;
let first: ResultadoImportacion;

interface Trn {
  fitid: string;
  date: string;
  amount: string;
  name: string;
  corrects?: string;
  action?: 'REPLACE' | 'DELETE';
}

/** An OFX 2.2 statement of account …7731 with the given transactions. */
function statement(server: string, start: string, end: string, ledger: string, trns: Trn[]): string {
  const body = trns
    .map(
      (t) =>
        `<STMTTRN><TRNTYPE>${t.amount.startsWith('-') ? 'DEBIT' : 'CREDIT'}</TRNTYPE>` +
        `<DTPOSTED>${t.date}000000.000[-5:EST]</DTPOSTED><TRNAMT>${t.amount}</TRNAMT><FITID>${t.fitid}</FITID>` +
        (t.corrects ? `<CORRECTFITID>${t.corrects}</CORRECTFITID><CORRECTACTION>${t.action}</CORRECTACTION>` : '') +
        `<NAME>${t.name}</NAME></STMTTRN>`
    )
    .join('\n');
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n<?OFX OFXHEADER="200" VERSION="220"?>\n<OFX>' +
    `<SIGNONMSGSRSV1><SONRS><STATUS><CODE>0</CODE><SEVERITY>INFO</SEVERITY></STATUS><DTSERVER>${server}</DTSERVER>` +
    '<LANGUAGE>ENG</LANGUAGE></SONRS></SIGNONMSGSRSV1><BANKMSGSRSV1><STMTTRNRS><TRNUID>0</TRNUID>' +
    '<STATUS><CODE>0</CODE><SEVERITY>INFO</SEVERITY></STATUS><STMTRS><CURDEF>USD</CURDEF>' +
    '<BANKACCTFROM><BANKID>123456780</BANKID><ACCTID>000005557731</ACCTID><ACCTTYPE>CHECKING</ACCTTYPE></BANKACCTFROM>' +
    `<BANKTRANLIST><DTSTART>${start}</DTSTART><DTEND>${end}</DTEND>\n${body}\n</BANKTRANLIST>` +
    `<LEDGERBAL><BALAMT>${ledger}</BALAMT><DTASOF>${end}</DTASOF></LEDGERBAL>` +
    '</STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>\n'
  );
}

function write(name: string, text: string): string {
  const file = path.join(dir, name);
  writeFileSync(file, text, 'utf8');
  return file;
}

function importFile(file: string): Promise<ResultadoImportacion> {
  return importarEstadoDeCuenta(
    { entityId: f.entityId, userId: f.userId, bankAccountId: account, ruta: file },
    { leer: read, formato: 'ofx' }
  );
}

async function rows(): Promise<Array<{ fitid: string; amount: string; statement: string }>> {
  const r = await query<{ fitid: string; amount: string; statement: string }>(
    `SELECT bank_transaction_id AS fitid, amount::text AS amount, statement_id::text AS statement
       FROM bank_transactions WHERE bank_account_id = $1
      ORDER BY bank_transaction_id COLLATE "C"`,
    [account]
  );
  return r.rows;
}

async function statements(): Promise<number> {
  const r = await query<{ n: number }>('SELECT COUNT(*)::int AS n FROM bank_statements WHERE bank_account_id = $1', [
    account,
  ]);
  return r.rows[0].n;
}

beforeAll(async () => {
  olvidarAlcances();
  dir = mkdtempSync(path.join(tmpdir(), 'mne-1155-'));
  f = await crearInquilino('MNE-001-1155 OFX correction', { pais: 'US' });
  account = uuidv4();
  await query(
    `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code,
       account_type, account_number_last4, is_active)
     VALUES ($1, $2, 'Lakeside Operating', 'Lakeside Bank', $3, 'USD', 'checking', '7731', true)`,
    [account, f.entityId, f.roles.banco ?? Object.values(f.cuentas)[0]]
  );
}, 120_000);

afterAll(async () => {
  await closeDatabase();
});

describe('MNE-001-1155 · an OFX bank correction replaces or deletes the movement it corrects', () => {
  it('a file with a movement and its REPLACE leaves ONE movement, with the corrected amount', async () => {
    const file = path.join(dir, FIRST);
    copyFileSync(path.join(FIXTURES, FIRST), file);
    first = await importFile(file);
    expect(first).toMatchObject({
      lineasLeidas: 4,
      importadas: 4,
      duplicadas: 0,
      saldoInicial: '2000.0000',
      saldoFinal: '2716.0000',
    });
    expect(await rows()).toEqual([
      { fitid: DEPOSIT, amount: '1000.0000', statement: first.statementId },
      { fitid: REPLACEMENT, amount: '-54.0000', statement: first.statementId },
      { fitid: CHECK, amount: '-200.0000', statement: first.statementId },
      { fitid: PARKING, amount: '-30.0000', statement: first.statementId },
    ].sort((a, b) => (a.fitid < b.fitid ? -1 : 1)));
    expect(first.avisos.map((w) => textIn(w, 'en')).join('\n')).toMatch(new RegExp(`replaced FITID ${ORIGINAL}`));
  });

  it('a later download applies a REPLACE and a DELETE to movements of the first statement, with an audit row each', async () => {
    const before = await query<{ id: string; fitid: string }>(
      `SELECT id, bank_transaction_id AS fitid FROM bank_transactions
        WHERE bank_account_id = $1 AND bank_transaction_id = ANY($2::text[])`,
      [account, [DEPOSIT, PARKING]]
    );
    const idOf = new Map(before.rows.map((r) => [r.fitid, r.id]));

    const second = await importFile(
      write(
        'second.ofx',
        statement('20261231090000', '20261216', '20261231', '2836.00', [
          { fitid: ID('201'), date: '20261210', amount: '-30.00', name: 'CITY PARKING 22', corrects: PARKING, action: 'DELETE' },
          { fitid: ID('202'), date: '20261201', amount: '1100.00', name: 'NORTHWIND CLIENT PMT', corrects: DEPOSIT, action: 'REPLACE' },
          { fitid: ID('203'), date: '20261220', amount: '-10.00', name: 'TOLL ROAD 9' },
        ])
      )
    );
    expect(second).toMatchObject({ lineasLeidas: 1, importadas: 1, duplicadas: 0 });

    const now = await rows();
    expect(now.map((r) => r.fitid)).not.toContain(PARKING);
    expect(now.map((r) => r.fitid)).not.toContain(DEPOSIT);
    // Replaced IN PLACE: the same row, still in the first statement, now under the correction's FITID.
    const replaced = await query<{ fitid: string; amount: string; statement: string; corrects: string }>(
      `SELECT bank_transaction_id AS fitid, amount::text AS amount, statement_id::text AS statement,
              raw_data->'correction'->>'corrects' AS corrects
         FROM bank_transactions WHERE id = $1`,
      [idOf.get(DEPOSIT)]
    );
    expect(replaced.rows).toEqual([
      { fitid: ID('202'), amount: '1100.0000', statement: first.statementId, corrects: DEPOSIT },
    ]);
    expect(second.avisos.map((w) => textIn(w, 'en')).join('\n')).toMatch(new RegExp(first.statementId));

    const audit = await query<{ action: string; entity: string; old_amount: string }>(
      `SELECT action, entity_id::text AS entity, old_values->>'amount' AS old_amount FROM audit_log
        WHERE entity_type = 'bank_transactions' AND entity_id = ANY($1::uuid[])
        ORDER BY action`,
      [[idOf.get(DEPOSIT), idOf.get(PARKING)]]
    );
    expect(audit.rows).toEqual([
      { action: 'delete', entity: idOf.get(PARKING), old_amount: '-30.0000' },
      { action: 'update', entity: idOf.get(DEPOSIT), old_amount: '1000.0000' },
    ]);
  });

  it('refuses by key, naming the FITID, a correction of a reconciled movement, and stores nothing of the file', async () => {
    const check = await query<{ id: string }>(
      'SELECT id FROM bank_transactions WHERE bank_account_id = $1 AND bank_transaction_id = $2',
      [account, CHECK]
    );
    await query(
      `INSERT INTO reconciliation_matches
         (bank_transaction_id, match_type, matched_entity_type, matched_entity_id, matched_amount)
       VALUES ($1, 'manual', 'vendor_payment', gen_random_uuid(), 200.00)`,
      [check.rows[0].id]
    );
    const [rowsBefore, statementsBefore] = [await rows(), await statements()];

    const refused = await importFile(
      write(
        'third.ofx',
        statement('20260102090000', '20261216', '20261231', '2826.00', [
          { fitid: ID('301'), date: '20261208', amount: '-210.00', name: 'CHECK 1041', corrects: CHECK, action: 'REPLACE' },
          { fitid: ID('302'), date: '20261228', amount: '-5.00', name: 'WIRE FEE' },
        ])
      )
    ).then(
      () => null,
      (e: unknown) => e
    );
    expect(refused).toBeInstanceOf(ConflictError);
    expect((refused as ConflictError).messageKey).toMatchObject({
      key: 'error.RESOURCE_ALREADY_EXISTS.bank_ofx.correction_reconciled',
      params: { fitid: CHECK, action: 'REPLACE', statement: first.statementId, reason: 'reconciled' },
    });
    expect((refused as ConflictError).message).toMatch(CHECK);
    expect(await rows()).toEqual(rowsBefore);
    expect(await statements()).toBe(statementsBefore);
  });

  it('a re-download repeating the original and its REPLACE brings neither back; a FITID that is nowhere is warned', async () => {
    const before = await rows();
    const fourth = await importFile(
      write(
        'fourth.ofx',
        statement('20260103090000', '20261201', '20261231', '2824.00', [
          { fitid: ORIGINAL, date: '20261203', amount: '-45.00', name: 'HARBOR OFFICE SUPPLY' },
          { fitid: REPLACEMENT, date: '20261203', amount: '-54.00', name: 'HARBOR OFFICE SUPPLY', corrects: ORIGINAL, action: 'REPLACE' },
          { fitid: ID('401'), date: '20261229', amount: '-12.00', name: 'LATE FEE ADJ', corrects: ID('999'), action: 'REPLACE' },
          { fitid: ID('402'), date: '20261229', amount: '-3.00', name: 'ATM FEE', corrects: ID('998'), action: 'DELETE' },
        ])
      )
    );
    expect(fourth).toMatchObject({ lineasLeidas: 2, importadas: 1, duplicadas: 1 });
    expect(fourth.skipped.map((s) => s.reference)).toEqual([REPLACEMENT]);
    const after = await rows();
    expect(after.map((r) => r.fitid).sort()).toEqual([...before.map((r) => r.fitid), ID('401')].sort());
    expect(after.map((r) => r.fitid)).not.toContain(ORIGINAL);
    const warned = fourth.avisos.map((w) => textIn(w, 'en')).join('\n');
    expect(warned).toMatch(new RegExp(`${ID('999')}.*not in this file nor in the account`));
    expect(warned).toMatch(new RegExp(`${ID('998')}.*not in this file nor in the account`));
  });
});
