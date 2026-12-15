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

// ============================================================
// Decision review #1501 · A FOREIGN-CURRENCY BANK ACCOUNT IS RECONCILED IN ITS
// OWN CURRENCY, NOT AGAINST ITS PESO BOOK BALANCE.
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
// closing of 1,000.00 USD. The session's book balance is 1,000.00 and its
// variance 0.00; the peso sum gave −19,000.00. A closing revaluation of 500.00
// MXN on the same GL account moves only the peso book value: it is no money the
// bank moved, and it changes neither figure. Every party is synthetic.
// ============================================================

let f: Fixture;
let account: string;
let gl: string;
const scope = (): ReturnType<typeof entityScope> => entityScope(f.tenantId, f.entityId);

beforeAll(async () => {
  f = await crearInquilino('Decision review 1501 · USD account');
  gl = uuidv4();
  await query(
    `INSERT INTO accounts (id, code, name, account_type, fs_category, entity_id, normal_balance, created_by)
     VALUES ($1, '1113-1501', 'Banco USD 1501', 'asset', 'current_assets', $2, 'debit', $3)`,
    [gl, f.entityId, f.userId]
  );
  account = uuidv4();
  await query(
    `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code, account_type)
     VALUES ($1, $2, 'Dólares 1501', 'Banco', $3, 'USD', 'checking')`,
    [account, f.entityId, gl]
  );

  // 1,000.00 USD at 20.00: 20,000.00 MXN in the functional columns.
  await createJournalEntry(
    f.entityId, '2026-07-10', JournalEntryType.STANDARD, 'USD deposit 1501',
    [
      { account_id: gl, debit_amount: '20000.0000', credit_amount: null, description: 'USD 1,000.00 at 20.00',
        currency_code: 'USD', foreign_debit: '1000.0000', exchange_rate: '20.0000000000' },
      { account_id: f.cuentas['4100'], debit_amount: null, credit_amount: '20000.0000', description: 'deposit' },
    ],
    f.userId, { autoPost: true }
  );

  const statement = uuidv4();
  await query(
    `INSERT INTO bank_statements (id, entity_id, bank_account_id, period_start, period_end,
       opening_balance, closing_balance, currency_code, source_format, file_sha256, imported_by)
     VALUES ($1, $2, $3, '2026-07-01', '2026-07-31', 0, 1000, 'USD', 'csv', $4, $5)`,
    [statement, f.entityId, account, statement.replace(/-/g, '').padEnd(64, '1'), f.userId]
  );
  await query(
    `INSERT INTO bank_transactions (id, bank_account_id, transaction_date, amount, transaction_type,
       description, is_matched, statement_id)
     VALUES ($1, $2, '2026-07-10', 1000, 'credit', 'DEPOSITO USD', false, $3)`,
    [uuidv4(), account, statement]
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

  it('bank book-item list reads the deposit at 1,000.00 USD and leaves the revaluation out', async () => {
    const items = await listarPartidasDeLibros(f.entityId, account);
    expect(items.map((i) => [i.fecha, i.importe])).toEqual([['2026-07-10', '1000.0000']]);
  });

  it('the reconciling items lift the books side at 1,000.00 USD, and the variance stays 0.00', async () => {
    const c = await clasificarPartidasDeSesion(scope(), session, { userId: f.userId });
    expect(c.levantadas.map((p) => [p.lado, p.importe]).sort()).toEqual([
      ['banco', '1000.00'],
      ['libros', '1000.00'],
    ]);
    const after = await estadoDeSesion(scope(), { sesionId: session });
    expect(after.aritmetica.variacion).toBe('0.00');
  });
});
