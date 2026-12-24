import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { entityScope, olvidarAlcances } from '../../src/database/scope.js';
import { createJournalEntry, drainAttestations } from '../../src/services/accounting/posting.js';
import { crearGrupoDeCotejo, desaplicarCotejo } from '../../src/services/banking/match-service.js';
import { crearAjuste } from '../../src/services/banking/reconciliation-adjustments.js';
import {
  abrirSesion, aprobarSesion, cerrarSesion, clasificarPartidasDeSesion, contabilizarSesion, reopenSession,
} from '../../src/services/banking/reconciliation-service.js';
import { obtenerMovimiento } from '../../src/services/banking/transactions.js';
import { AppError } from '../../src/utils/errors.js';
import { JournalEntryType } from '../../src/types/index.js';
import bankReconciliationRouter from '../../src/api/rest/routes/bank-reconciliation.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { levantar, pedir, sesionDe, type Respuesta } from './helpers/servidor.js';

// ============================================================
// MNE-001-1287 (#1518) · ONE WAY TO MATCH A BANK LINE.
//
// `match` and `auto-match` of the REST wrote rows of their own: no question
// about the period, no group, no seal on the book line, no audit row, and a
// remainder nobody declared. They now go through the service of `bank match
// create` and `bank match run`. And a match of a closed month is not undone:
// neither by `bank match unapply` nor by reopening a reconciliation.
// Hand figures; every party is synthetic.
// ============================================================

let f: Fixture;
let secondUser: string;
let customer: string;
let serial = 0;
const scope = () => entityScope(f.tenantId, f.entityId);
const by = () => ({ userId: f.userId });

/** A peso account with a GL account of its own. */
async function account(): Promise<{ id: string; gl: string }> {
  serial += 1;
  const gl = uuidv4();
  await query(
    `INSERT INTO accounts (id, code, name, account_type, fs_category, entity_id, normal_balance, created_by)
     VALUES ($1,$2,$3,'asset','current_assets',$4,'debit',$5)`,
    [gl, `1112-87${serial}`, `Banco 1287 ${serial}`, f.entityId, f.userId]
  );
  const id = uuidv4();
  await query(
    `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code, account_type)
     VALUES ($1,$2,$3,'Banco de prueba',$4,'MXN','checking')`,
    [id, f.entityId, `Operativa 1287 ${serial}`, gl]
  );
  return { id, gl };
}

async function bankLine(accountId: string, amount: string, day: string, statement: string | null = null): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO bank_transactions (id, bank_account_id, transaction_date, amount, transaction_type, description, is_matched, statement_id)
     VALUES ($1,$2,$3::date,$4::numeric,$5,'Movimiento',false,$6)`,
    [id, accountId, day, amount, amount.startsWith('-') ? 'debit' : 'credit', statement]
  );
  return id;
}

async function statement(accountId: string, from: string, to: string, opening: string, closing: string): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO bank_statements (id, entity_id, bank_account_id, period_start, period_end,
       opening_balance, closing_balance, currency_code, source_format, file_sha256, imported_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'MXN','csv',$8,$9)`,
    [id, f.entityId, accountId, from, to, opening, closing, (uuidv4() + uuidv4()).replace(/-/g, ''), f.userId]
  );
  return id;
}

async function invoice(total: string, day: string): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO invoices (id, entity_id, invoice_number, customer_id, invoice_date, due_date,
       subtotal, tax_amount, total_amount, amount_due, amount_paid, currency_code, status, created_by)
     VALUES ($1,$2,$3,$4,$5,$5,$6,0,$6,$6,0,'MXN','sent',$7)`,
    [id, f.entityId, `INV-${id.slice(0, 8)}`, customer, day, total, f.userId]
  );
  return id;
}

/** A posted deposit in books; returns its line on the bank's GL account. */
async function bookLine(gl: string, amount: string, day: string): Promise<string> {
  const entry = await createJournalEntry(
    f.entityId, day, JournalEntryType.STANDARD, 'Deposit',
    [
      { account_id: gl, debit_amount: amount, credit_amount: null, description: 'Deposit' },
      { account_id: f.cuentas['4100'], debit_amount: null, credit_amount: amount, description: 'Deposit' },
    ],
    f.userId, { autoPost: true }
  );
  const r = await query<{ id: string }>(
    'SELECT id FROM journal_entry_lines WHERE journal_entry_id = $1 AND account_id = $2', [entry.id, gl]
  );
  return r.rows[0].id;
}

/** Runs `act` with the month in `status`, and opens the month again whatever happens. */
async function withMonth<T>(month: number, status: string, act: () => Promise<T>): Promise<T> {
  const set = (s: string) => query('UPDATE fiscal_periods SET status = $1 WHERE id = $2', [s, f.periodos[month]]);
  await set(status);
  try {
    return await act();
  } finally {
    await set('open');
  }
}

async function post(path: string, body?: unknown): Promise<Respuesta> {
  const s = await levantar([['/v1/bank-accounts', bankReconciliationRouter]], sesionDe(f));
  try {
    return await pedir(s, 'POST', `/v1/bank-accounts${path}`, body);
  } finally {
    await s.cerrar();
  }
}
const match = (tx: string, body: Record<string, unknown>) => post(`/transactions/${tx}/match`, body);
const messageOf = (r: Respuesta) => (r.body.errors as Array<{ message: string }> | undefined)?.[0].message;

async function refusal(act: Promise<unknown>): Promise<AppError> {
  try {
    await act;
  } catch (e) {
    if (e instanceof AppError) return e;
    throw e;
  }
  throw new Error('it was not refused');
}

interface Written { matched: boolean; matches: number; groups: number }
/** What is stored about a line: its mark, its live matches and the groups they hang from. */
async function written(tx: string): Promise<Written> {
  const r = await query<{ matched: boolean; matches: string; groups: string }>(
    `SELECT bt.is_matched AS matched, COUNT(rm.id)::text AS matches, COUNT(DISTINCT rm.group_id)::text AS groups
       FROM bank_transactions bt
       LEFT JOIN reconciliation_matches rm ON rm.bank_transaction_id = bt.id AND rm.unapplied_at IS NULL
      WHERE bt.id = $1 GROUP BY bt.is_matched`,
    [tx]
  );
  return { matched: r.rows[0].matched, matches: Number(r.rows[0].matches), groups: Number(r.rows[0].groups) };
}
const NOTHING: Written = { matched: false, matches: 0, groups: 0 };
const ONE_IN_A_GROUP: Written = { matched: true, matches: 1, groups: 1 };

async function sealOf(line: string): Promise<string | null> {
  const r = await query<{ g: string | null }>('SELECT reconciliation_id AS g FROM journal_entry_lines WHERE id = $1', [line]);
  return r.rows[0].g;
}

async function auditEvents(entityId: string): Promise<string[]> {
  const r = await query<{ e: string }>(
    `SELECT new_values->>'evento' AS e FROM audit_log WHERE entity_id = $1 AND user_id = $2`, [entityId, f.userId]
  );
  return r.rows.map((x) => x.e);
}

beforeAll(async () => {
  olvidarAlcances();
  f = await crearInquilino('MNE-001-1287 one path');
  customer = uuidv4();
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, currency_code, created_by)
     VALUES ($1,$2,'C-1287','Cliente','MXN',$3)`,
    [customer, f.entityId, f.userId]
  );
  secondUser = uuidv4();
  await query(
    `INSERT INTO users (id, tenant_id, email, password_hash, first_name, last_name,
       roles, permissions, accessible_entities, is_active)
     VALUES ($1,$2,$3,'x','Second','Signer','["owner"]'::jsonb,'["*"]'::jsonb,$4::jsonb,true)`,
    [secondUser, f.tenantId, `it2-${secondUser.slice(0, 8)}@example.test`, JSON.stringify([f.entityId])]
  );
}, 240_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('POST /transactions/:id/match is `bank match create`', () => {
  it('1,000.00 of the bank against an invoice of 800.00, with nobody saying what the 200.00 are: the refusal of the terminal, and no row', async () => {
    const a = await account();
    const tx = await bankLine(a.id, '1000.00', '2026-07-15');
    const inv = await invoice('800.00', '2026-07-15');

    const terminal = await refusal(
      crearGrupoDeCotejo(scope(), { cuentaId: a.id, banco: [tx], libros: [{ tipo: 'invoice', id: inv }] }, by())
    );
    const r = await match(tx, { matched_entity_type: 'invoice', matched_entity_id: inv, matched_amount: '800.00' });

    expect(terminal.messageKey?.key).toBe('error.VALIDATION_ERROR.bank_match.residual_undeclared');
    expect(terminal.messageKey?.params).toEqual({ bank: '1000.0000', books: '800.0000', adjustments: '0.0000', difference: '200.0000' });
    expect([r.status, messageOf(r)]).toEqual([422, terminal.localized('es')]);
    expect(await written(tx)).toEqual(NOTHING);
  });

  it('with residual "keep" the 200.00 are declared: 800.00 matched in a group that keeps them, and the act is in the audit log', async () => {
    const a = await account();
    const tx = await bankLine(a.id, '1000.00', '2026-07-15');
    const inv = await invoice('800.00', '2026-07-15');

    const r = await match(tx, { matched_entity_type: 'invoice', matched_entity_id: inv, matched_amount: '800.00', residual: 'keep' });

    expect(r.status).toBe(200);
    const data = r.body.data as { matched: boolean; match_id: string; group_id: string; residual: string; residual_mode: string };
    expect(data).toMatchObject({ matched: true, residual: '200.0000', residual_mode: 'keep' });
    const g = await query(
      `SELECT total_banco::text, total_libros::text, residual::text, residual_mode FROM reconciliation_match_groups WHERE id = $1`,
      [data.group_id]
    );
    expect(g.rows).toEqual([{ total_banco: '1000.0000', total_libros: '800.0000', residual: '200.0000', residual_mode: 'keep' }]);
    const shown = await obtenerMovimiento(f.entityId, tx);
    expect(shown.cotejos).toMatchObject([{ matchId: data.match_id, importe: '800.0000', parcial: true, groupId: data.group_id }]);
    expect(await auditEvents(data.group_id)).toEqual(['match-create']);
  });

  it('an amount that is not the one the match covers is refused, above or below, and leaves no row', async () => {
    const a = await account();
    const tx = await bankLine(a.id, '1160.00', '2026-07-15');
    const inv = await invoice('1160.00', '2026-07-15');
    for (const amount of ['500.50', '1160.01']) {
      const r = await match(tx, { matched_entity_type: 'invoice', matched_entity_id: inv, matched_amount: amount });
      expect([amount, r.status]).toEqual([amount, 422]);
      expect(messageOf(r)).toContain('1160.0000');
    }
    expect(await written(tx)).toEqual(NOTHING);
  });

  it('a line of a closed month is refused with bank_match.period_closed, and leaves no row', async () => {
    const a = await account();
    const tx = await bankLine(a.id, '1160.00', '2026-06-15');
    const inv = await invoice('1160.00', '2026-06-15');
    await withMonth(6, 'hard_close', async () => {
      const terminal = await refusal(
        crearGrupoDeCotejo(scope(), { cuentaId: a.id, banco: [tx], libros: [{ tipo: 'invoice', id: inv }] }, by())
      );
      const r = await match(tx, { matched_entity_type: 'invoice', matched_entity_id: inv, matched_amount: '1160.00' });
      expect(terminal.messageKey?.key).toBe('error.RESOURCE_ALREADY_EXISTS.bank_match.period_closed');
      expect([r.status, messageOf(r)]).toEqual([409, terminal.localized('es')]);
    });
    expect(await written(tx)).toEqual(NOTHING);
  });

  it('`bank transaction show` reads a match of the API as it reads one of the terminal, with its book line sealed', async () => {
    const a = await account();
    const pairs = [];
    for (const amount of ['2100.00', '2200.00']) {
      pairs.push({ tx: await bankLine(a.id, amount, '2026-07-15'), line: await bookLine(a.gl, amount, '2026-07-15'), amount });
    }
    const [api, terminal] = pairs;
    const r = await match(api.tx, { matched_entity_type: 'journal_entry_line', matched_entity_id: api.line, matched_amount: api.amount });
    expect(r.status).toBe(200);
    await crearGrupoDeCotejo(scope(), { cuentaId: a.id, banco: [terminal.tx], libros: [{ id: terminal.line }] }, by());

    for (const p of pairs) {
      const shown = await obtenerMovimiento(f.entityId, p.tx);
      expect(shown).toMatchObject({ cotejada: true, cotejadoPor: f.userId });
      expect(shown.cotejos).toMatchObject([
        { tipo: 'journal_entry_line', entidadId: p.line, importe: `${p.amount}00`, parcial: false, origen: 'manual', confianza: null, sesionId: null },
      ]);
      expect(shown.cotejos[0].groupId).not.toBeNull();
      expect(await sealOf(p.line)).toBe(shown.cotejos[0].groupId);
    }
  });
});

describe('POST /:account_id/auto-match is `bank match run`', () => {
  interface Result { transaction_id: string; match: { match_id: string; auto_applicable: boolean } | null; group_id: string | null; reason: string | null }
  const results = (r: Respuesta) => (r.body.data as { results: Result[] }).results;

  it('matches the line of the open month in a group, seals its book line and says who; the closed months wait, each with its reason', async () => {
    const a = await account();
    const months = [['2026-04-15', '3100.00'], ['2026-05-15', '3200.00'], ['2026-07-15', '3300.00']] as const;
    const lines: Array<{ tx: string; line: string }> = [];
    for (const [day, amount] of months) {
      lines.push({ tx: await bankLine(a.id, amount, day), line: await bookLine(a.gl, amount, day) });
    }
    const [locked, soft, open] = lines;

    const r = await withMonth(4, 'hard_close', () => withMonth(5, 'soft_close', () => post(`/${a.id}/auto-match`)));

    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ matched: 1, unmatched: 2, truncated: false });
    expect(results(r).map((x) => [x.transaction_id, x.match?.match_id, x.reason])).toEqual([
      [locked.tx, locked.line, 'periodo-cerrado'],
      [soft.tx, soft.line, 'periodo-cerrado'],
      [open.tx, open.line, null],
    ]);
    expect(results(r)[2].match?.auto_applicable).toBe(true);
    for (const p of [locked, soft]) {
      expect(await written(p.tx)).toEqual(NOTHING);
      expect(await sealOf(p.line)).toBeNull();
    }
    expect(await written(open.tx)).toEqual(ONE_IN_A_GROUP);
    expect(await sealOf(open.line)).toBe(results(r)[2].group_id);
    expect((await obtenerMovimiento(f.entityId, open.tx)).cotejadoPor).toBe(f.userId);
    expect(await auditEvents(a.id)).toEqual(['match-run']);
  });

  it('start_date and end_date bound the run, as --since and --until do', async () => {
    const a = await account();
    const lines: string[] = [];
    for (const [day, amount] of [['2026-07-10', '4100.00'], ['2026-08-10', '4200.00'], ['2026-09-10', '4300.00']]) {
      lines.push(await bankLine(a.id, amount, day));
      await bookLine(a.gl, amount, day);
    }
    const r = await post(`/${a.id}/auto-match`, { start_date: '2026-08-01', end_date: '2026-08-31' });
    expect(results(r).map((x) => x.transaction_id)).toEqual([lines[1]]);
    expect(await Promise.all(lines.map(written))).toEqual([NOTHING, ONE_IN_A_GROUP, NOTHING]);
    for (const notADay of ['August', '2026-02-31']) {
      expect((await post(`/${a.id}/auto-match`, { start_date: notADay })).status).toBe(422);
    }
  });
});

describe('a match of a closed month is not undone', () => {
  const undo = (matchId: string) => desaplicarCotejo(scope(), matchId, { ...by(), motivo: 'cotejo-erroneo' });

  it('`bank match unapply` is refused with the month closed or locked, and the match and the seal stay', async () => {
    const a = await account();
    const tx = await bankLine(a.id, '5100.00', '2026-06-15');
    const line = await bookLine(a.gl, '5100.00', '2026-06-15');
    const g = await crearGrupoDeCotejo(scope(), { cuentaId: a.id, banco: [tx], libros: [{ id: line }] }, by());

    for (const status of ['hard_close', 'locked']) {
      const e = await withMonth(6, status, () => refusal(undo(g.cotejos[0].matchId)));
      expect(e.messageKey).toMatchObject({
        key: 'error.RESOURCE_ALREADY_EXISTS.bank_match.period_closed', params: { id: tx, status },
      });
      expect(await written(tx)).toEqual(ONE_IN_A_GROUP);
      expect(await sealOf(line)).toBe(g.groupId);
    }
    // In soft close a person may still correct it, as they may still match in it.
    await withMonth(6, 'soft_close', () => undo(g.cotejos[0].matchId));
    expect(await written(tx)).toEqual(NOTHING);
    expect(await sealOf(line)).toBeNull();
  });

  it('a group with a line in a closed month and another in an open one is undone whole or not at all', async () => {
    const a = await account();
    const june = await bankLine(a.id, '100.00', '2026-06-30');
    const july = await bankLine(a.id, '200.00', '2026-07-01');
    const line = await bookLine(a.gl, '300.00', '2026-07-01');
    const g = await crearGrupoDeCotejo(scope(), { cuentaId: a.id, banco: [june, july], libros: [{ id: line }] }, by());
    const ofJuly = g.cotejos.find((c) => c.txId === july)!.matchId;

    const e = await withMonth(6, 'hard_close', () => refusal(undo(ofJuly)));
    expect(e.messageKey).toMatchObject({ params: { id: june, status: 'hard_close' } });
    expect([await written(june), await written(july)]).toEqual([ONE_IN_A_GROUP, ONE_IN_A_GROUP]);
  });

  it('reopening the September reconciliation does not undo the match of an August fee once August is closed', async () => {
    // The fee of 20 August, -350.00, was not in the books: September booked it.
    const a = await account();
    const august = await statement(a.id, '2026-08-01', '2026-08-31', '0', '-350');
    const fee = await bankLine(a.id, '-350.00', '2026-08-20', august);
    await statement(a.id, '2026-09-01', '2026-09-30', '-350', '-350');
    const session = (await abrirSesion(scope(), { cuenta: a.id, periodo: '2026-09' }, by())).sesionId;
    await clasificarPartidasDeSesion(scope(), session, by());
    const item = await query<{ id: string }>(
      `UPDATE reconciling_items SET fecha_esperada = '2026-10-15', responsable = 'tesoreria'
        WHERE reconciliation_session_id = $1 RETURNING id`,
      [session]
    );
    expect(item.rows).toHaveLength(1);
    const expense = await query<{ code: string }>('SELECT code FROM accounts WHERE id = $1', [f.roles.comision_bancaria]);
    await crearAjuste(
      f.entityId, session, { tipo: 'comision', cuenta: expense.rows[0].code, importe: '-350.00' }, f.userId,
      { reconcilingItemId: item.rows[0].id }
    );
    expect((await cerrarSesion(scope(), session, {}, by())).estado).toBe('balanced');
    await aprobarSesion(scope(), session, { motivo: 'September statement' }, { userId: secondUser });
    await contabilizarSesion(scope(), session, {}, { userId: secondUser });
    expect(await written(fee)).toEqual(ONE_IN_A_GROUP);

    const e = await withMonth(8, 'hard_close', () => refusal(reopenSession(scope(), session, { reason: 'wrong fee' }, by())));
    expect(e.messageKey).toMatchObject({
      key: 'error.RESOURCE_ALREADY_EXISTS.bank_match.period_closed', params: { id: fee, status: 'hard_close' },
    });
    expect(await written(fee)).toEqual(ONE_IN_A_GROUP);

    // With August open the same reopening goes through.
    await reopenSession(scope(), session, { reason: 'wrong fee' }, by());
    expect(await written(fee)).toEqual(NOTHING);
  });
});
