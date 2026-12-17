import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { Command } from 'commander';
import { query, closeDatabase } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { registerBankCommand } from '../../src/cli/bank-command.js';
import { resetDeclarations } from '../../src/cli/kernel/risk.js';
import { t } from '../../src/i18n/index.js';
import { asignarPartida } from '../../src/services/banking/reconciling-items.js';
import {
  aprobarSesion,
  cerrarSesion,
  hashDeInstantanea,
  serializacionCanonica,
  type InstantaneaDeAprobacion,
} from '../../src/services/banking/reconciliation-service.js';

// ============================================================
// MNE-001-672 (#771) · A RECONCILIATION'S ITEMS COME IN A STABLE ORDER, AND
// EACH CARRIES ITS AGE AT THE SESSION'S STATEMENT END DATE.
//
// A December 2025 session, read today. Six bank charges the books do not
// hold, five of them on the 31st: one pass raises the six in one
// transaction, so they share `created_at`, and only the item's id can break
// the tie. Figures by hand: opening 0.00; charges −10.00 (15 Dec) and −20.00,
// −30.00, −40.00, −50.00, −60.00 (31 Dec); closing −210.00. Books 0.00, so
// the six items on the books side tie: 0 − 210 = −210, variance 0.00.
// Age at the end date: 31 − 15 = 16 days, and 0 for the five of the 31st.
// The live age is what Postgres's CURRENT_DATE says, three hundred and some.
// ============================================================

const END = '2025-12-31';
const CHARGES: ReadonlyArray<[string, string]> = [
  ['2025-12-31', '-20.00'],
  ['2025-12-15', '-10.00'],
  ['2025-12-31', '-30.00'],
  ['2025-12-31', '-40.00'],
  ['2025-12-31', '-50.00'],
  ['2025-12-31', '-60.00'],
];

type Item = {
  id: string; date: string; type: string; amount: string;
  age_days: number; age_days_at_statement_end: number; escalation: string;
};
type Status = { id: string; period: string; items: Item[] };

let f: Fixture;
let account: string;
let sessionId: string;
let today: string;

/** Runs one `bank` leaf in process, as the binary would; returns what it printed and its exit code. */
async function bank(argv: string[]): Promise<{ out: string; code: number }> {
  const plain = Object.fromEntries(['dim', 'bold', 'cyan', 'red', 'green', 'yellow'].map((c) => [c, (x: string) => x]));
  const out: string[] = [];
  let code = 0;
  const stdout = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((c: string | Uint8Array) => { out.push(String(c)); return true; }) as typeof process.stdout.write;
  try {
    resetDeclarations();
    const program = new Command('mnemosine');
    registerBankCommand(program, {
      palette: plain as never,
      shutdown: (c?: number) => { code = c ?? 0; },
      reportError: (e: unknown) => { throw e; },
    });
    await program.parseAsync(['node', 'mnemosine', 'bank', ...argv, '-e', f.entityId, '-t', f.tenantId]);
  } finally {
    process.stdout.write = stdout;
  }
  return { out: out.join(''), code };
}

/** The document of a `--json` leaf: the envelope's one row. */
function documentOf<T>(out: string): T {
  return (JSON.parse(out) as { rows: T[] }).rows[0];
}

/** Days from `date` to Postgres's today, the clock the live age is measured with. */
async function liveAge(date: string): Promise<number> {
  const r = await query<{ d: number }>(`SELECT (CURRENT_DATE - $1::date)::int AS d`, [date]);
  return r.rows[0].d;
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-672 item order and age');
  today = (await query<{ d: string }>(`SELECT to_char(CURRENT_DATE, 'YYYY-MM-DD') AS d`)).rows[0].d;

  const gl = uuidv4();
  await query(
    `INSERT INTO accounts (id, code, name, account_type, fs_category, entity_id, normal_balance, created_by)
     VALUES ($1, '1119-672', 'Bank 672', 'asset', 'current_assets', $2, 'debit', $3)`,
    [gl, f.entityId, f.userId]
  );
  account = uuidv4();
  await query(
    `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code, account_type)
     VALUES ($1, $2, 'Operating 672', 'Bank', $3, 'MXN', 'checking')`,
    [account, f.entityId, gl]
  );
  const statement = uuidv4();
  await query(
    `INSERT INTO bank_statements (id, entity_id, bank_account_id, period_start, period_end,
       opening_balance, closing_balance, currency_code, source_format, file_sha256, imported_by)
     VALUES ($1, $2, $3, '2025-12-01', $4::date, 0, -210, 'MXN', 'csv', $5, $6)`,
    [statement, f.entityId, account, END, uuidv4().replace(/-/g, '') + 'c'.repeat(32), f.userId]
  );
  for (const [date, amount] of CHARGES) {
    await query(
      `INSERT INTO bank_transactions (id, bank_account_id, transaction_date, amount, transaction_type,
         description, is_matched, statement_id)
       VALUES ($1, $2, $3::date, $4, 'debit', 'bank charge', false, $5)`,
      [uuidv4(), account, date, amount, statement]
    );
  }
}, 120_000);

afterAll(async () => {
  await closeDatabase();
});

describe('MNE-001-672 · bank reconciliation items: a stable order and the age at the statement end date', () => {
  let first: Item[];

  it('run and status give the items by date, then by id, the same on every call', async () => {
    const pass = await bank(['reconciliation', 'run', account, '--period', '2025-12', '--json']);
    const ran = documentOf<{ session_id: string; classification: { raised: number }; status: Status }>(pass.out);
    expect(ran.classification.raised).toBe(6);
    sessionId = ran.session_id;
    first = ran.status.items;

    // Date first: the 15th, then the five of the 31st, those by their id.
    expect(first.map((i) => i.date)).toEqual(['2025-12-15', ...Array<string>(5).fill(END)]);
    const tied = first.slice(1).map((i) => i.id);
    for (let k = 1; k < tied.length; k++) expect(tied[k - 1] < tied[k], `${tied[k - 1]} before ${tied[k]}`).toBe(true);

    // One after another: each call swaps stdout to capture it.
    const again: string[] = [];
    for (const argv of [
      ['reconciliation', 'status', sessionId, '--json'],
      ['reconciliation', 'status', sessionId, '--json'],
      ['reconciliation', 'run', account, '--period', '2025-12', '--resume', '--json'],
    ]) {
      again.push((await bank(argv)).out);
    }
    expect(documentOf<Status>(again[0]).items).toEqual(first);
    expect(documentOf<Status>(again[1]).items).toEqual(first);
    expect(documentOf<{ status: Status }>(again[2]).status.items).toEqual(first);
  });

  it('each item carries its age at the session end date beside the live one', async () => {
    for (const item of first) {
      expect(item.age_days_at_statement_end).toBe(item.date === END ? 0 : 16);
      expect(item.age_days).toBe(await liveAge(item.date));
    }
    expect(first.map((i) => Number(i.amount)).sort((a, b) => a - b)).toEqual([-60, -50, -40, -30, -20, -10]);
  });

  it("the text of a past month's session shows the age at its end date, and says from which date", async () => {
    expect(today > END, 'the session is of a past month').toBe(true);
    const { out } = await bank(['reconciliation', 'status', sessionId]);
    expect(out).toContain(t('bank.reconciliation.items.age_at_statement_end', { date: END }));

    const rows = out.split('\n').filter((l) => /^\s*2025-12-\d\d\s.*cargo-del-banco/.test(l));
    expect(rows).toHaveLength(6);
    const live = [await liveAge('2025-12-15'), await liveAge(END)];
    for (const row of rows) {
      expect(row).toMatch(row.includes('2025-12-15') ? /\s16(\s|$)/ : /\s0(\s|$)/);
      for (const days of live) expect(row).not.toMatch(new RegExp(`\\s${days}(\\s|$)`));
    }
    // Rows in the same order as --json.
    expect(rows.map((r) => r.trim().slice(0, 10))).toEqual(first.map((i) => i.date));
  });

  it('the signed snapshot carries no age: its items hold the nine signed fields, and the hash verifies', async () => {
    const scope = entityScope(f.tenantId, f.entityId);
    for (const item of first) {
      await asignarPartida(f.entityId, sessionId, item.id, { responsable: 'Tesoreria', fechaEsperada: '2026-01-15' }, { userId: f.userId });
    }
    expect((await cerrarSesion(scope, sessionId, {}, { userId: f.userId })).estado).toBe('balanced');
    const signed = await aprobarSesion(scope, sessionId, { motivo: 'December 2025' }, { userId: f.userId });

    const stored = await query<{ snap: InstantaneaDeAprobacion; hash: string }>(
      `SELECT approval_snapshot AS snap, approval_hash AS hash FROM reconciliation_sessions WHERE id = $1 AND entity_id = $2`,
      [sessionId, f.entityId]
    );
    const { snap, hash } = stored.rows[0];
    expect(hash).toBe(signed.hash);
    expect(hashDeInstantanea(snap)).toBe(hash);
    expect(snap.miembros.partidas).toHaveLength(6);
    for (const member of snap.miembros.partidas) {
      expect(Object.keys(member).sort()).toEqual([
        'bankTransactionId', 'fecha', 'fechaEsperada', 'id', 'importe', 'journalEntryLineId', 'lado', 'resuelta', 'tipo',
      ]);
    }
    expect(serializacionCanonica(snap)).not.toMatch(/antiguedad|age_days/i);
  });
});
