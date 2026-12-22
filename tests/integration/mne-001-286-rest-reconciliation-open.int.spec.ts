import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Router } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { levantar, pedir, sesionDe } from './helpers/servidor.js';
import { olvidarAlcances } from '../../src/database/scope.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { negotiateLocale } from '../../src/api/rest/middleware/locale.js';
import bankReconciliationRouter from '../../src/api/rest/routes/bank-reconciliation.js';

/**
 * MNE-001-286 (#97) · POST /reconciliations OPENS THE SESSION WITH THE CLI'S SERVICE.
 *
 * The route used to insert its own row: `beginning_balance` 0, no
 * `statement_id`, no overlap guard. That session could not close
 * ('saldo-no-observado'), could not be deleted and held the range, so
 * `bank reconciliation open` then refused the month. Now the route calls
 * `abrirSesion`, the service behind `bank reconciliation open`.
 *
 * The world: one checking account with an August statement that opens at
 * 10,000.00 and closes at 12,500.00, and no statement for September.
 */

let f: Fixture;
let account: string;
let august: string;

async function sessions(): Promise<Array<Record<string, unknown>>> {
  const r = await query(
    `SELECT id, statement_id, beginning_balance::text AS beginning_balance,
            ending_balance_per_bank::text AS ending_balance_per_bank, status, arithmetic_computed_at
       FROM reconciliation_sessions WHERE bank_account_id = $1 ORDER BY start_date`,
    [account]
  );
  return r.rows;
}

async function open(
  body: Record<string, unknown>,
  headers?: Record<string, string>
): Promise<{ status: number; body: Record<string, unknown> }> {
  const negotiated = Router().use(negotiateLocale);
  const s = await levantar([['/v1', negotiated], ['/v1/bank-accounts', bankReconciliationRouter]], sesionDe(f));
  try {
    return await pedir(s, 'POST', `/v1/bank-accounts/${account}/reconciliations`, body, headers);
  } finally {
    await s.cerrar();
  }
}

beforeAll(async () => {
  olvidarAlcances();
  f = await crearInquilino('REST reconciliation 286');
  account = uuidv4();
  await query(
    `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code, account_type)
     VALUES ($1,$2,'Operativa 286','Banco',$3,'MXN','checking')`,
    [account, f.entityId, f.roles.banco]
  );
  august = uuidv4();
  await query(
    `INSERT INTO bank_statements (id, entity_id, bank_account_id, period_start, period_end,
       opening_balance, closing_balance, currency_code, source_format, file_sha256, imported_by)
     VALUES ($1,$2,$3,'2026-08-01','2026-08-31','10000.00','12500.00','MXN','csv',$4,$5)`,
    [august, f.entityId, account, august.replace(/-/g, '').padEnd(64, '0'), f.userId]
  );
}, 120_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('POST /v1/bank-accounts/:account_id/reconciliations', () => {
  it('refuses a range with no imported statement, and leaves no session', async () => {
    const r = await open({ start_date: '2026-09-01', end_date: '2026-09-30', ending_balance_per_bank: '12500.00' });
    expect(r.status).toBe(422);
    const errors = r.body.errors as Array<{ message: string }>;
    expect(errors[0].message).toMatch(/bank statement import/);
    expect(await sessions()).toHaveLength(0);
  });

  it('refuses a closing balance that is not the statement’s, and leaves no session', async () => {
    const r = await open({ start_date: '2026-08-01', end_date: '2026-08-31', ending_balance_per_bank: '12400.00' });
    expect(r.status).toBe(422);
    expect(await sessions()).toHaveLength(0);
  });

  it('refuses an amount that is not a decimal before reaching the database', async () => {
    const r = await open({ start_date: '2026-08-01', end_date: '2026-08-31', ending_balance_per_bank: 'abc' });
    expect(r.status).toBe(422);
    expect((r.body.errors as Array<{ field?: string; message: string }>)[0].message).toMatch(/ending_balance_per_bank/);
    expect(await sessions()).toHaveLength(0);
  });

  it('opens the session from the statement: its id, its opening and closing balances, in progress', async () => {
    const r = await open({
      start_date: '2026-08-01',
      end_date: '2026-08-31',
      ending_balance_per_bank: '12500.00',
      statement_id: august,
    });
    expect(r.status).toBe(201);
    const data = r.body.data as Record<string, unknown>;
    expect(data.statement_id).toBe(august);
    expect(data.status).toBe('in_progress');
    expect(data.warnings).toEqual([expect.stringMatching(/primera sesión/)]);

    const rows = await sessions();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: data.id,
      statement_id: august,
      beginning_balance: '10000.0000',
      ending_balance_per_bank: '12500.0000',
      status: 'in_progress',
      arithmetic_computed_at: null,
    });

    const audit = await query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM audit_log
        WHERE entity_type = 'reconciliation_sessions' AND entity_id = $1 AND action = 'create'
          AND legal_entity_id = $2 AND user_id = $3`,
      [data.id, f.entityId, f.userId]
    );
    expect(audit.rows[0].n).toBe('1');
  });

  it('refuses a second session over the same range (409), and the account keeps one', async () => {
    const r = await open({ start_date: '2026-08-15', end_date: '2026-08-31', ending_balance_per_bank: '12500.00' });
    expect(r.status).toBe(409);
    expect(await sessions()).toHaveLength(1);
  });

  it('MNE-001-826: the refusal and the warning follow Accept-Language, and Spanish stays the default', async () => {
    const empty = { start_date: '2026-09-01', end_date: '2026-09-30', ending_balance_per_bank: '12500.00' };
    const message = async (headers?: Record<string, string>) =>
      ((await open(empty, headers)).body.errors as Array<{ message: string }>)[0].message;
    expect(await message()).toMatch(/^No hay ningún estado de cuenta importado para Operativa 286 entre 2026-09-01 y/);
    expect(await message({ 'accept-language': 'en-US' })).toMatch(
      /^There is no imported statement for Operativa 286 between 2026-09-01 and/
    );

    await query('DELETE FROM reconciliation_sessions WHERE bank_account_id = $1', [account]);
    const r = await open(
      { start_date: '2026-08-01', end_date: '2026-08-31', ending_balance_per_bank: '12500.00' },
      { 'accept-language': 'en-US' }
    );
    expect(r.status).toBe(201);
    expect((r.body.data as { warnings: string[] }).warnings).toEqual([
      expect.stringMatching(/^It is the first session of this account/),
    ]);
  });
});
