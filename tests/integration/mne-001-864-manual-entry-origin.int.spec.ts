import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { levantar, pedir, sesionDe } from './helpers/servidor.js';
import { drainAttestations, postJournalEntry, reverseJournalEntry } from '../../src/services/accounting/posting.js';
import { createDraftEntry, updateDraftEntry } from '../../src/services/accounting/journal-entry-service.js';
import { parseImportFile, stageEntryImport } from '../../src/services/accounting/entry-import-service.js';
import { checkBatch, postBatch } from '../../src/services/accounting/batch-service.js';
import { revalueForeignBalances } from '../../src/services/accounting/fx-revaluation.js';
import { exigirPar, fijarTipo } from '../../src/services/fx/rate-service.js';
import journalEntriesRouter from '../../src/api/rest/routes/journal-entries.js';

/**
 * MNE-001-864 (#1066) · a hand entry keeps its foreign origin (NIF B-15).
 *
 * By hand: a USD 10,000.00 loan received in the bank at 18.50 is
 * 10,000.00 × 18.50 = 185,000.00 pesos. August closes at 19.20, so the bank's
 * dollars are worth 10,000.00 × 19.20 = 192,000.00 and the revaluation is
 * 192,000.00 − 185,000.00 = +7,000.00. Without the origin the bank line is
 * pesos only and the revaluation, which reads lines with a currency, sees 0.
 * The loan account is not revalued here: which accounts are is MNE-001-866.
 */

let f: Fixture;
let bank: string;
const LOAN = '2510';
const DAY = '2026-08-10';

interface Origin { code: string; debit: string | null; credit: string | null; currency: string | null; fd: string | null; fc: string | null; rate: string | null }
const originOf = async (entryId: string): Promise<Origin[]> =>
  (
    await query<Origin>(
      `SELECT a.code, l.debit_amount::text AS debit, l.credit_amount::text AS credit, l.currency_code AS currency,
              l.foreign_debit::text AS fd, l.foreign_credit::text AS fc, l.exchange_rate::text AS rate
         FROM journal_entry_lines l JOIN accounts a ON a.id = l.account_id
        WHERE l.journal_entry_id = $1 ORDER BY l.line_number`,
      [entryId]
    )
  ).rows;
const entries = async (): Promise<number> =>
  Number((await query<{ n: string }>('SELECT count(*) AS n FROM journal_entries WHERE entity_id = $1', [f.entityId])).rows[0].n);
const ctx = () => ({ tenantId: f.tenantId, entityId: f.entityId });
const usd = (amount: string, rate: string) => ({ currency: 'USD', foreign_amount: amount, exchange_rate: rate });
const loan = (functional: string, amount = '10000.00', rate = '18.50') => [
  { account: bank, debit: functional, description: 'USD loan received', ...usd(amount, rate) },
  { account: LOAN, credit: functional, description: 'USD loan', ...usd(amount, rate) },
];
const BANK_LINE = { debit: '185000.0000', credit: null, currency: 'USD', fd: '10000.0000', fc: null, rate: '18.5000000000' };
const LOAN_LINE = { debit: null, credit: '185000.0000', currency: 'USD', fd: null, fc: '10000.0000', rate: '18.5000000000' };

apartarCatalogos('exchange_rates');

beforeAll(async () => {
  f = await crearInquilino('MNE-001-864 hand entry origin');
  await fijarTipo({ par: exigirPar('USD/MXN'), fecha: '2026-08-31', tasa: '19.2000', fuente: 'dof', creadoPor: f.userId });
  bank = (await query<{ code: string }>('SELECT code FROM accounts WHERE id = $1', [f.roles.banco])).rows[0].code;
  f.cuentas[LOAN] = uuidv4();
  await query(
    `INSERT INTO accounts (id, code, name, account_type, fs_category, entity_id, normal_balance, created_by)
     VALUES ($1, $2, 'Bank loan in USD', 'liability', 'long_term_liabilities', $3, 'credit', $4)`,
    [f.cuentas[LOAN], LOAN, f.entityId, f.userId]
  );
}, 120_000);

afterAll(async () => {
  await drainAttestations();
  await closeDatabase();
});

describe('MNE-001-864 · entry create keeps the origin, and the closing revaluation sees it', () => {
  let posted: string;

  it('the loan typed by hand is stored with its currency, its dollars on the line\'s side and its rate', async () => {
    const draft = await createDraftEntry({ entityId: f.entityId, createdBy: f.userId, date: DAY, description: 'USD loan', lines: loan('185000.00') });
    expect(draft.status).toBe('draft');
    posted = draft.id;
    expect(await originOf(posted)).toEqual([{ code: bank, ...BANK_LINE }, { code: LOAN, ...LOAN_LINE }]);
    await postJournalEntry(posted, f.userId);
  });

  it('August at 19.20 revalues the bank by +7,000.00: 192,000.00 against 185,000.00', async () => {
    const run = await revalueForeignBalances(ctx(), f.periodos[8], f.userId, { dryRun: true });
    expect(run.lines.map((l) => [l.accountId, l.difference])).toEqual([[f.roles.banco, '7000.0000']]);
    expect([run.gain, run.loss]).toEqual(['7000.0000', '0.0000']);
  });

  it('the reversal mirrors the origin, each side crossed', async () => {
    const mirror = await reverseJournalEntry(posted, f.userId, { reason: 'typed twice', reversalDate: DAY });
    expect(await originOf(mirror.id)).toEqual([
      { code: bank, ...BANK_LINE, debit: null, credit: '185000.0000', fd: null, fc: '10000.0000' },
      { code: LOAN, ...LOAN_LINE, debit: '185000.0000', credit: null, fd: '10000.0000', fc: null },
    ]);
    const run = await revalueForeignBalances(ctx(), f.periodos[8], f.userId, { dryRun: true });
    expect(run.lines).toEqual([]);
  });

  it('refuses 185,000.01 for 10,000.00 at 18.50, naming the line and the figure, and writes nothing', async () => {
    const before = await entries();
    await expect(
      createDraftEntry({ entityId: f.entityId, createdBy: f.userId, date: DAY, lines: loan('185000.01') })
    ).rejects.toThrow(/^Line 1: 10000\.00 USD at 18\.50 is 185000\.00 MXN, rounded half-up to the minor unit, but the line states 185000\.01\./);
    expect(await entries()).toBe(before);
  });

  it('half a cent goes up: USD 2.50 at 4.25 is 10.625, booked 10.63 and refused at 10.62', async () => {
    const lines = (functional: string) => [
      { account: bank, debit: functional, ...usd('2.50', '4.25') },
      { account: '4100', credit: functional },
    ];
    await expect(
      createDraftEntry({ entityId: f.entityId, createdBy: f.userId, date: DAY, lines: lines('10.62') })
    ).rejects.toThrow(/is 10\.63 MXN/);
    const draft = await createDraftEntry({ entityId: f.entityId, createdBy: f.userId, date: DAY, lines: lines('10.63') });
    expect((await originOf(draft.id))[0]).toMatchObject({ debit: '10.6300', fd: '2.5000', rate: '4.2500000000' });
  });
});

describe('MNE-001-864 · entry edit replaces the lines with their origin', () => {
  it('a draft edited to 18.60 holds 186,000.00 with its dollars, and a wrong product is refused', async () => {
    const draft = await createDraftEntry({ entityId: f.entityId, createdBy: f.userId, date: DAY, lines: loan('185000.00') });
    await updateDraftEntry(f.entityId, draft.id, { lines: loan('186000.00', '10000.00', '18.60') }, f.userId);
    expect(await originOf(draft.id)).toEqual([
      { code: bank, ...BANK_LINE, debit: '186000.0000', rate: '18.6000000000' },
      { code: LOAN, ...LOAN_LINE, credit: '186000.0000', rate: '18.6000000000' },
    ]);
    await expect(
      updateDraftEntry(f.entityId, draft.id, { lines: loan('185000.00', '10000.00', '18.60') }, f.userId)
    ).rejects.toThrow(/^Line 1: 10000\.00 USD at 18\.60 is 186000\.00 MXN/);
    expect((await originOf(draft.id))[0].debit).toBe('186000.0000');
  });
});

describe('MNE-001-864 · entry import carries the origin in both layouts', () => {
  const stage = async (layout: 'ndjson' | 'csv', content: string) =>
    (await stageEntryImport(ctx(), { layout, fileName: `loan.${layout}`, fileHash: uuidv4(), lote: parseImportFile(layout, content) }, 'importer@example.test')).batchId;
  const postedLines = async (batchId: string): Promise<Origin[]> => {
    expect((await checkBatch(ctx(), batchId, f.userId)).status).toBe('checked');
    const applied = await postBatch(ctx(), batchId, f.userId);
    return originOf(applied.posteadas[0].entry_id);
  };

  it('ndjson: the keys of entry create --file', async () => {
    const batch = await stage('ndjson', JSON.stringify({ date: DAY, description: 'USD loan', lines: loan('185000.00') }) + '\n');
    expect(await postedLines(batch)).toEqual([{ code: bank, ...BANK_LINE }, { code: LOAN, ...LOAN_LINE }]);
  });

  it('csv: three more columns after the line description', async () => {
    const batch = await stage('csv', [
      'entry_key,entry_date,description,account_code,debit,credit,line_description,currency,foreign_amount,exchange_rate',
      `L1,${DAY},USD loan,${bank},185000.00,,received,USD,10000.00,18.50`,
      `L1,${DAY},USD loan,${LOAN},,185000.00,loan,USD,10000.00,18.50`,
    ].join('\n'));
    expect(await postedLines(batch)).toEqual([{ code: bank, ...BANK_LINE }, { code: LOAN, ...LOAN_LINE }]);
  });

  it('a row whose pesos are not dollars × rate is found invalid, with the line and the figure', async () => {
    const batch = await stage('ndjson', JSON.stringify({ date: DAY, lines: loan('185000.01') }) + '\n');
    const check = await checkBatch(ctx(), batch, f.userId);
    expect(check.invalidas).toBe(1);
    expect(check.filas[0].errores[0]).toMatch(/^Line 1: 10000\.00 USD at 18\.50 is 185000\.00 MXN/);
  });
});

describe('MNE-001-864 · POST /v1/journal-entries takes the origin per line', () => {
  const body = (functional: string) => ({
    entity_id: f.entityId, entry_date: DAY, description: 'USD loan by REST',
    lines: [
      { account_id: f.roles.banco, debit_amount: functional, currency_code: 'USD', foreign_amount: '10000.00', exchange_rate: '18.50' },
      { account_id: f.cuentas[LOAN], credit_amount: functional, currency_code: 'USD', foreign_amount: '10000.00', exchange_rate: '18.50' },
    ],
  });

  it('201 with the origin stored; 422 by key when the product is wrong, and nothing written', async () => {
    const s = await levantar([['/v1/journal-entries', journalEntriesRouter]], sesionDe(f));
    try {
      const ok = await pedir(s, 'POST', '/v1/journal-entries', body('185000.00'));
      expect(ok.status).toBe(201);
      expect(await originOf((ok.body.data as { id: string }).id)).toEqual([{ code: bank, ...BANK_LINE }, { code: LOAN, ...LOAN_LINE }]);

      const before = await entries();
      const bad = await pedir(s, 'POST', '/v1/journal-entries', body('185000.01'));
      expect(bad.status).toBe(422);
      // The route answers in the reader's language, Spanish when no header asks for another: the refusal is a key.
      expect((bad.body.errors as Array<{ message: string }>)[0].message).toMatch(/^Renglón 1: 10000\.00 USD a 18\.50 son 185000\.00 MXN/);
      expect(await entries()).toBe(before);
    } finally {
      await s.cerrar();
    }
  });
});
