import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { crearInquilino, saldoDe, type Fixture } from './helpers/tenant-fixture.js';
import {
  ORIGEN_LOTE_IMPORTADO,
  checkBatch,
  postBatch,
  reverseBatch,
} from '../../src/services/accounting/batch-service.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';

/**
 * Decision review #1503 · `batch reverse` DATES ITS MIRRORS BY THE ENTITY'S DAY.
 *
 * RCFF art. 33 apartado B fr. I: an entry belongs to the month the operation
 * occurs, and the entity's day is set by its time zone (`zona_horaria`, Ley
 * de los Husos Horarios art. 3). `entry reverse` and `entry void` take that
 * day when no date is given (MNE-001-876, #1326); `batch reverse` still
 * fell back to `new Date()`, the process clock. On a server in UTC a batch
 * reversed at 18:30 on January 31st in Mexico City (00:30 on February 1st
 * UTC) mirrored every entry on February 1st: January kept the batch and
 * February opened with its negative.
 *
 * The process runs in UTC, as the server does. Only `Date` is faked: pg's
 * timers keep running.
 */

const EVENING_IN_MEXICO_CITY = new Date('2026-02-01T00:30:00Z'); // Jan 31, 18:30 CDMX

let f: Fixture;
const originalTz = process.env.TZ;

beforeAll(async () => {
  f = await crearInquilino('Issue 1503 batch reverse day');
}, 120_000);

afterEach(() => {
  vi.useRealTimers();
  process.env.TZ = originalTz;
});

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

function atEveningInMexicoCity(): void {
  process.env.TZ = 'UTC';
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(EVENING_IN_MEXICO_CITY);
}

/** A posted batch of January entries: expense 6100 against bank 1110. */
async function postedJanuaryBatch(amounts: string[]): Promise<string> {
  enterTenant(f.tenantId);
  const batchId = uuidv4();
  await query(
    `INSERT INTO journal_entry_import_batches
       (id, tenant_id, entity_id, layout, file_name, file_hash, rows_total, rows_invalid, status, created_by)
     VALUES ($1, $2, $3, 'ndjson', 'enero.ndjson', $4, $5, 0, 'staged', $6)`,
    [batchId, f.tenantId, f.entityId, 'e'.repeat(64), amounts.length, f.userId]
  );
  for (let i = 0; i < amounts.length; i++) {
    const payload = {
      date: '2026-01-20',
      description: 'January import',
      lines: [
        { account: '6100', debit: amounts[i] },
        { account: '1110', credit: amounts[i] },
      ],
    };
    await query(
      `INSERT INTO journal_entry_import_rows (id, tenant_id, batch_id, row_number, payload, parse_error)
       VALUES ($1, $2, $3, $4, $5, NULL)`,
      [uuidv4(), f.tenantId, batchId, i + 1, JSON.stringify(payload)]
    );
  }
  const ctx = { tenantId: f.tenantId, entityId: f.entityId };
  expect((await checkBatch(ctx, batchId, f.userId)).status).toBe('checked');
  await postBatch(ctx, batchId, f.userId);
  return batchId;
}

/** Each mirror of the batch: its day and its period. */
async function mirrorsOf(batchId: string): Promise<Array<{ day: string; period: string }>> {
  const r = await query<{ day: string; period: string }>(
    `SELECT to_char(m.entry_date, 'YYYY-MM-DD') AS day, m.fiscal_period_id AS period
       FROM journal_entries m
       JOIN journal_entries je ON je.id = m.reverses_entry_id
       JOIN journal_entry_import_rows r ON r.id = je.source_id AND r.tenant_id = $1 AND r.batch_id = $2
      WHERE je.entity_id = $3 AND je.source_type = $4
      ORDER BY m.entry_number`,
    [f.tenantId, batchId, f.entityId, ORIGEN_LOTE_IMPORTADO]
  );
  return r.rows;
}

/** 6100 and 1110 in January and February, debit minus credit. */
async function balances(): Promise<Record<string, number>> {
  const [expense, bank] = [f.cuentas['6100'], f.cuentas['1110']];
  return {
    expenseJanuary: await saldoDe(expense, f.periodos[1]),
    bankJanuary: await saldoDe(bank, f.periodos[1]),
    expenseFebruary: await saldoDe(expense, f.periodos[2]),
    bankFebruary: await saldoDe(bank, f.periodos[2]),
  };
}

describe('Decision review #1503 · batch reverse at 18:30 on January 31st in Mexico City', () => {
  it('without --as-of dates every mirror 2026-01-31, and January nets to zero for the batch', async () => {
    const batchId = await postedJanuaryBatch(['5000.00', '1250.00']);
    expect(await balances()).toEqual({ expenseJanuary: 6250, bankJanuary: -6250, expenseFebruary: 0, bankFebruary: 0 });

    atEveningInMexicoCity();
    const r = await reverseBatch({ tenantId: f.tenantId, entityId: f.entityId }, batchId, f.userId, {
      reason: 'Imported twice',
    });
    vi.useRealTimers();

    expect(r.espejos).toHaveLength(2);
    expect(await mirrorsOf(batchId)).toEqual([
      { day: '2026-01-31', period: f.periodos[1] },
      { day: '2026-01-31', period: f.periodos[1] },
    ]);
    expect(await balances()).toEqual({ expenseJanuary: 0, bankJanuary: 0, expenseFebruary: 0, bankFebruary: 0 });
  });

  it('with --as-of 2026-01-15 dates every mirror that calendar day, whatever the process zone', async () => {
    const before = await balances();
    const batchId = await postedJanuaryBatch(['300.00']);

    atEveningInMexicoCity();
    process.env.TZ = 'Pacific/Kiritimati'; // UTC+14: the process day is already February 1st
    await reverseBatch({ tenantId: f.tenantId, entityId: f.entityId }, batchId, f.userId, {
      reason: 'Imported twice',
      asOf: '2026-01-15',
    });
    vi.useRealTimers();

    expect(await mirrorsOf(batchId)).toEqual([{ day: '2026-01-15', period: f.periodos[1] }]);
    expect(await balances()).toEqual(before);
  });
});
