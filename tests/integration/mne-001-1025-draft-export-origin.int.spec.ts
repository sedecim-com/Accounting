import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { createDraft, approveDraft, DraftValidationError, type DraftPayload } from '../../src/ai/draft-service.js';
import { listEntriesWithLines } from '../../src/services/accounting/journal-entry-service.js';
import { parseImportFile, stageEntryImport } from '../../src/services/accounting/entry-import-service.js';
import { checkBatch, postBatch } from '../../src/services/accounting/batch-service.js';
import { queryLedgerRows } from '../../src/services/reporting/report-service.js';
import { revalueForeignBalances } from '../../src/services/accounting/fx-revaluation.js';
import { exigirPar, fijarTipo } from '../../src/services/fx/rate-service.js';
import { render } from '../../src/cli/kernel/output.js';

/**
 * MNE-001-1025 (#1066) · MNE-001-864's loan through the three doors that lost
 * its origin: the agent's draft, `entry export` and `entry line list`.
 *
 * By hand: USD 10,000.00 at 18.50 is 10,000.00 × 18.50 = 185,000.00 MXN on the
 * bank and on the loan; 185,000.01 is refused. August closes at 19.20, so the
 * bank's dollars are worth 192,000.00 and the revaluation reads +7,000.00, which
 * it can only do when the bank line kept its currency.
 */

let f: Fixture;
let bank: string;
const LOAN = '2510';
const DAY = '2026-08-10';
const ctx = () => ({ tenantId: f.tenantId, entityId: f.entityId });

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
const BANK_LINE = { debit: '185000.0000', credit: null, currency: 'USD', fd: '10000.0000', fc: null, rate: '18.5000000000' };
const LOAN_LINE = { debit: null, credit: '185000.0000', currency: 'USD', fd: null, fc: '10000.0000', rate: '18.5000000000' };

const USD = { currency: 'USD', foreign_amount: 10000, exchange_rate: 18.5 };
const loan = (functional: number): DraftPayload => ({
  entry_date: DAY,
  description: 'USD loan, proposed by the agent',
  lines: [
    { account_code: bank, debit: functional, description: 'USD loan received', ...USD },
    { account_code: LOAN, credit: functional, description: 'USD loan', ...USD },
  ],
});

apartarCatalogos('exchange_rates');

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1025 draft and export origin');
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

let posted: string;

describe('MNE-001-1025 · the agent proposes the loan with its origin, and approving posts it', () => {
  it('refuses 185,000.01 for 10,000.00 at 18.50, naming line 1', async () => {
    await expect(
      createDraft(ctx(), { payload: loan(185000.01), confidence: 0.9, reasoning: 'loan contract', model: 'test' })
    ).rejects.toThrow(DraftValidationError);
    await expect(
      createDraft(ctx(), { payload: loan(185000.01), confidence: 0.9, reasoning: 'loan contract', model: 'test' })
    ).rejects.toThrow(/Line 1: 10000 USD at 18\.5 is 185000\.00 MXN/);
  });

  it('the approved draft posts each line with its dollars and its rate', async () => {
    const draft = await createDraft(ctx(), { payload: loan(185000), confidence: 0.9, reasoning: 'loan contract', model: 'test' });
    const email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
    const approved = await approveDraft({ ...ctx(), entityName: 'x', currency: 'MXN', country: 'MX' } as never, draft.id, { userId: f.userId, email });
    posted = approved.entryId;
    expect(await originOf(posted)).toEqual([{ code: bank, ...BANK_LINE }, { code: LOAN, ...LOAN_LINE }]);
  });

  it('August at 19.20 revalues the bank by +7,000.00', async () => {
    const run = await revalueForeignBalances(ctx(), f.periodos[8], f.userId, { dryRun: true });
    expect(run.lines.map((l) => [l.accountId, l.difference])).toEqual([[f.roles.banco, '7000.0000']]);
  });
});

describe('MNE-001-1025 · entry export writes the origin, and entry import reads it back', () => {
  it('each exported line carries currency, foreign_amount and exchange_rate as its last three columns', async () => {
    const rows = (await listEntriesWithLines(f.entityId, {})).filter((r) => r.description === 'USD loan, proposed by the agent');
    expect(Object.keys(rows[0]).slice(-4)).toEqual(['line_description', 'currency', 'foreign_amount', 'exchange_rate']);
    expect(rows.map((r) => [r.account_code, r.currency, r.foreign_amount, r.exchange_rate])).toEqual([
      [bank, 'USD', '10000.0000', '18.5000000000'],
      [LOAN, 'USD', '10000.0000', '18.5000000000'],
    ]);
  });

  it('the export as CSV, re-imported and posted, is the loan with its origin', async () => {
    const rows = (await listEntriesWithLines(f.entityId, {})).filter((r) => r.description === 'USD loan, proposed by the agent');
    let csv = '';
    render(rows as unknown as Record<string, unknown>[], {
      format: 'csv',
      stdout: { write: (s: string) => { csv += s; return true; }, isTTY: false } as unknown as NodeJS.WriteStream,
      stderr: { write: () => true, isTTY: false } as unknown as NodeJS.WriteStream,
    });
    expect(csv).toContain('"USD loan, proposed by the agent"');
    const batch = parseImportFile('csv', csv);
    expect(batch.invalidas).toBe(0);
    const { batchId } = await stageEntryImport(ctx(), { layout: 'csv', fileName: 'export.csv', fileHash: uuidv4(), lote: batch }, 'importer@example.test');
    expect((await checkBatch(ctx(), batchId, f.userId)).status).toBe('checked');
    const applied = await postBatch(ctx(), batchId, f.userId);
    expect(await originOf(applied.posteadas[0].entry_id)).toEqual([{ code: bank, ...BANK_LINE }, { code: LOAN, ...LOAN_LINE }]);
  });
});

describe('MNE-001-1025 · entry line list reads the origin of each posted line', () => {
  it('the bank\'s posted lines carry their currency, dollars and rate', async () => {
    const rows = await queryLedgerRows(f.entityId, { accountCode: bank, startDate: DAY, endDate: DAY, limit: 10, withOrigin: true });
    const loanRows = rows.filter((r) => r.journal_entry_id === posted);
    expect(loanRows.map((r) => [r.currency_code, r.foreign_debit, r.foreign_credit, r.exchange_rate])).toEqual([
      ['USD', '10000.0000', null, '18.5000000000'],
    ]);
  });
});
