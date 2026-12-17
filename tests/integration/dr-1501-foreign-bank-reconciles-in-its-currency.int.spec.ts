import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { createJournalEntry, drainAttestations } from '../../src/services/accounting/posting.js';
import { JournalEntryType } from '../../src/types/index.js';
import {
  abrirSesion,
  clasificarPartidasDeSesion,
  estadoDeSesion,
} from '../../src/services/banking/reconciliation-service.js';
import { listarPartidasDeLibros } from '../../src/services/banking/book-items.js';
import { crearGrupoDeCotejo, previsualizarCotejo } from '../../src/services/banking/match-service.js';
import { getBankAccount } from '../../src/services/banking/bank-account-service.js';
import { crearAjuste } from '../../src/services/banking/reconciliation-adjustments.js';
import { AppError } from '../../src/utils/errors.js';

// ============================================================
// Decision review #1501 · A FOREIGN-CURRENCY BANK ACCOUNT IS RECONCILED IN ITS
// OWN CURRENCY, END TO END, NOT AGAINST ITS PESO BOOK BALANCE.
//
// RCFF art. 33 apartado A fr. IV: the accounting includes «las conciliaciones
// de los depósitos y retiros respecto de los registros contables»; apartado B
// fr. XIV: the deposits and withdrawals are reconciled against «los estados de
// cuenta emitidos por las entidades financieras». A dollar account's statement
// is in dollars, so its books are read in dollars too.
//
// Hand figures (the issue's acceptance): a Mexican entity's USD account
// receives 1,000.00 USD posted at 20.00, so its GL line is 20,000.00 MXN with
// a foreign amount of 1,000.00 USD. The July statement runs from 0.00 to a
// closing of 1,000.00 USD with that one deposit. The session's book balance is
// 1,000.00 and its variance 0.00; the peso sum gave −19,000.00. A closing
// revaluation of 500.00 MXN on the same GL account moves only the peso book
// value: it is no money the bank moved, and it changes no figure here. Then
// the whole session runs in dollars: the engine proposes the deposit line at
// 1,000.00 against the 1,000.00 statement line, the pairing balances
// 1,000.00 = 1,000.00 and seals the line, nothing is left to classify, and the
// account's own book balance reads 1,000.00. Every party is synthetic.
// ============================================================

let f: Fixture;
let account: string;
let gl: string;
let deposit: string;
let bankLine: string;
const scope = (): ReturnType<typeof entityScope> => entityScope(f.tenantId, f.entityId);

beforeAll(async () => {
  f = await crearInquilino('Decision review 1501 · USD account');
  gl = uuidv4();
  // The GL account is in dollars, as `bank account create` requires of a USD account.
  await query(
    `INSERT INTO accounts (id, code, name, account_type, fs_category, entity_id, normal_balance, currency_code, created_by)
     VALUES ($1, '1113-1501', 'Banco USD 1501', 'asset', 'current_assets', $2, 'debit', 'USD', $3)`,
    [gl, f.entityId, f.userId]
  );
  account = uuidv4();
  await query(
    `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code, account_type)
     VALUES ($1, $2, 'Dólares 1501', 'Banco', $3, 'USD', 'checking')`,
    [account, f.entityId, gl]
  );

  // 1,000.00 USD at 20.00: 20,000.00 MXN in the functional columns.
  const entry = await createJournalEntry(
    f.entityId, '2026-07-10', JournalEntryType.STANDARD, 'USD deposit 1501',
    [
      { account_id: gl, debit_amount: '20000.0000', credit_amount: null, description: 'USD 1,000.00 at 20.00',
        currency_code: 'USD', foreign_debit: '1000.0000', exchange_rate: '20.0000000000' },
      { account_id: f.cuentas['4100'], debit_amount: null, credit_amount: '20000.0000', description: 'deposit' },
    ],
    f.userId, { autoPost: true }
  );
  bankLine = (await query<{ id: string }>(
    `SELECT id FROM journal_entry_lines WHERE journal_entry_id = $1 AND account_id = $2`, [entry.id, gl]
  )).rows[0].id;

  const statement = uuidv4();
  await query(
    `INSERT INTO bank_statements (id, entity_id, bank_account_id, period_start, period_end,
       opening_balance, closing_balance, currency_code, source_format, file_sha256, imported_by)
     VALUES ($1, $2, $3, '2026-07-01', '2026-07-31', 0, 1000, 'USD', 'csv', $4, $5)`,
    [statement, f.entityId, account, statement.replace(/-/g, '').padEnd(64, '1'), f.userId]
  );
  deposit = uuidv4();
  await query(
    `INSERT INTO bank_transactions (id, bank_account_id, transaction_date, amount, transaction_type,
       description, is_matched, statement_id)
     VALUES ($1, $2, '2026-07-10', 1000, 'credit', 'DEPOSITO USD', false, $3)`,
    [deposit, account, statement]
  );
}, 180_000);

afterAll(async () => {
  await drainAttestations();
  await closeDatabase();
});

describe('decision review #1501 · a USD bank account of a peso entity reconciles in dollars', () => {
  let session: string;

  it('the session reads a book balance of 1,000.00 USD and a variance of 0.00, not −19,000.00', async () => {
    const opened = await abrirSesion(scope(), { cuenta: account, periodo: '2026-07' }, { userId: f.userId });
    session = opened.sesionId;
    expect(opened.cuenta.moneda).toBe('USD');
    const status = await estadoDeSesion(scope(), { sesionId: session });
    expect(status.aritmetica.banco.saldo).toBe('1000.00');
    expect(status.aritmetica.libros.saldo).toBe('1000.00');
    expect(status.aritmetica.variacion).toBe('0.00');
  });

  it('a closing revaluation of 500.00 MXN, with no foreign amount, changes neither the book balance nor the variance', async () => {
    await createJournalEntry(
      f.entityId, '2026-07-31', JournalEntryType.ADJUSTING, 'FX revaluation 1501',
      [
        { account_id: gl, debit_amount: '500.0000', credit_amount: null, description: 'FX revaluation USD 1000.0000 @ 20.50' },
        { account_id: f.cuentas['4100'], debit_amount: null, credit_amount: '500.0000', description: 'unrealised gain' },
      ],
      f.userId, { autoPost: true }
    );
    const status = await estadoDeSesion(scope(), { sesionId: session });
    expect(status.aritmetica.libros.saldo).toBe('1000.00');
    expect(status.aritmetica.variacion).toBe('0.00');
  });

  it('bank account show reads a book balance of 1,000.00 USD against the account, revaluation left out', async () => {
    const shown = await getBankAccount(scope(), account);
    expect(shown.currencyCode).toBe('USD');
    expect(shown.saldoLibro).toBe('1000.00');
  });

  it('bank book-item list reads the deposit at 1,000.00 USD and leaves the revaluation out', async () => {
    const items = await listarPartidasDeLibros(f.entityId, account);
    expect(items.map((i) => [i.lineId, i.importe])).toEqual([[bankLine, '1000.0000']]);
  });

  it('match: the engine proposes the deposit line at 1,000.00 USD for the 1,000.00 statement line', async () => {
    const [proposed] = await previsualizarCotejo(scope(), { txId: deposit });
    expect(proposed.propuesta?.id).toBe(bankLine);
    expect(proposed.propuesta?.importe).toBe('1000.0000');
    expect(proposed.senales?.importeExacto).toBe(true);
  });

  it('an adjustment on the USD account is refused by name: its entry would book dollars as pesos', async () => {
    const e = await crearAjuste(f.entityId, session, { tipo: 'comision', importe: '-8' }, f.userId).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(AppError);
    expect((e as AppError).messageKey?.key).toBe('error.VALIDATION_ERROR.bank_adjustment.foreign_currency_account');
  });

  it('pair and seal: the group balances 1,000.00 = 1,000.00 and seals the deposit line', async () => {
    const group = await crearGrupoDeCotejo(
      scope(), { cuentaId: account, banco: [deposit], libros: [{ id: bankLine }] }, { userId: f.userId }
    );
    expect(group.cuadre.cuadra).toBe(true);
    expect(group.residual).toBe('0.0000');
    expect(group.cotejos.map((c) => [c.entidadId, c.importe, c.parcial])).toEqual([[bankLine, '1000.0000', false]]);
    expect(group.partidasSelladas).toEqual([bankLine]);
    const sealed = await query<{ is_reconciled: boolean }>(
      `SELECT is_reconciled FROM journal_entry_lines WHERE id = $1`, [bankLine]
    );
    expect(sealed.rows[0].is_reconciled).toBe(true);
    expect(await listarPartidasDeLibros(f.entityId, account)).toEqual([]);
  });

  it('nothing is left to classify, and the session still reads 1,000.00 = 1,000.00 with a variance of 0.00', async () => {
    const c = await clasificarPartidasDeSesion(scope(), session, { userId: f.userId });
    expect(c.levantadas).toEqual([]);
    const after = await estadoDeSesion(scope(), { sesionId: session });
    expect([after.aritmetica.banco.saldo, after.aritmetica.libros.saldo, after.aritmetica.variacion])
      .toEqual(['1000.00', '1000.00', '0.00']);
    expect(after.movimientosSinExplicar.cuantos).toBe(0);
  });
});
