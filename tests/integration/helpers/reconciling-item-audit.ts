import { v4 as uuidv4 } from 'uuid';
import { Command } from 'commander';
import { query } from '../../../src/database/connection.js';
import { registerBankCommand } from '../../../src/cli/bank-command.js';
import { registerAuditCommand } from '../../../src/cli/audit-command.js';
import { resetDeclarations } from '../../../src/cli/kernel/risk.js';
import type { Fixture } from './tenant-fixture.js';

// ============================================================
// MNE-001-958 (#97) · shared by the two specs of `bank reconciling-item
// correct` and `assign`: the binary's `bank` and `audit` families run in
// process, and a March 2026 session with one item the run raised itself.
//
// Figures: opening 0.00; one bank charge of −50.00 on 20 Mar the books do
// not hold; closing −50.00. `bank reconciliation run` raises it as a
// `cargo-del-banco` of −50.00 on the books side.
// ============================================================

export interface CliResult { code: number; out: string; err: string }

/** Runs `mnemosine <argv>` with the bank and audit families, as the binary would. */
export async function cli(f: Fixture, argv: string[]): Promise<CliResult> {
  const plain = Object.fromEntries(['dim', 'bold', 'cyan', 'red', 'green', 'yellow'].map((c) => [c, (x: string) => x]));
  const out: string[] = [];
  const err: string[] = [];
  let code = 0;
  const stdout = process.stdout.write.bind(process.stdout);
  const stderr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((c: string | Uint8Array) => { out.push(String(c)); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => { err.push(String(c)); return true; }) as typeof process.stderr.write;
  try {
    resetDeclarations();
    const program = new Command('mnemosine').exitOverride();
    const deps = {
      palette: plain as never,
      shutdown: (c?: number) => { code = c ?? 0; },
      reportError: (e: unknown) => { err.push(`${(e as Error).message}\n`); },
    };
    registerBankCommand(program, deps);
    registerAuditCommand(program, deps);
    await program.parseAsync(['node', 'mnemosine', ...argv, '-e', f.entityId, '-t', f.tenantId]);
  } catch (e) {
    err.push(`${(e as Error).message}\n`);
    code = code || 1;
  } finally {
    process.stdout.write = stdout;
    process.stderr.write = stderr;
  }
  return { code, out: out.join(''), err: err.join('') };
}

/** The rows of a `--json` leaf. */
export function rowsOf<T>(out: string): T[] {
  return (JSON.parse(out) as { rows: T[] }).rows;
}

export async function emailOf(f: Fixture): Promise<string> {
  return (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
}

/** A March 2026 session in progress with its one item, raised by `bank reconciliation run`. */
export async function sessionWithOneItem(f: Fixture, tag: string): Promise<{ sessionId: string; itemId: string }> {
  const gl = uuidv4();
  await query(
    `INSERT INTO accounts (id, code, name, account_type, fs_category, entity_id, normal_balance, created_by)
     VALUES ($1, $2, $3, 'asset', 'current_assets', $4, 'debit', $5)`,
    [gl, `1119-${tag}`, `Bank ${tag}`, f.entityId, f.userId]
  );
  const account = uuidv4();
  await query(
    `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code, account_type)
     VALUES ($1, $2, $3, 'Bank', $4, 'MXN', 'checking')`,
    [account, f.entityId, `Operating ${tag}`, gl]
  );
  const statement = uuidv4();
  await query(
    `INSERT INTO bank_statements (id, entity_id, bank_account_id, period_start, period_end,
       opening_balance, closing_balance, currency_code, source_format, file_sha256, imported_by)
     VALUES ($1, $2, $3, '2026-03-01', '2026-03-31', 0, -50, 'MXN', 'csv', $4, $5)`,
    [statement, f.entityId, account, uuidv4().replace(/-/g, '') + 'd'.repeat(32), f.userId]
  );
  await query(
    `INSERT INTO bank_transactions (id, bank_account_id, transaction_date, amount, transaction_type,
       description, is_matched, statement_id)
     VALUES ($1, $2, '2026-03-20', -50, 'debit', 'bank charge', false, $3)`,
    [uuidv4(), account, statement]
  );
  const run = await cli(f, ['bank', 'reconciliation', 'run', account, '--period', '2026-03', '--json']);
  if (run.code !== 0) throw new Error(`reconciliation run failed: ${run.err}`);
  const doc = rowsOf<{ session_id: string; status: { items: Array<{ id: string; type: string; amount: string }> } }>(
    run.out
  )[0];
  if (doc.status.items.length !== 1) throw new Error(`expected one item, got ${JSON.stringify(doc.status.items)}`);
  return { sessionId: doc.session_id, itemId: doc.status.items[0].id };
}

export interface AuditListRow {
  id: string; actor: string; action: string; object: string; object_id: string; fields: string; reason: string;
}

export interface StoredAuditRow {
  user_id: string; legal_entity_id: string; action: string;
  old_values: Record<string, unknown>; new_values: Record<string, unknown>; reason: string | null;
}

/** The audit rows written for one reconciling item, oldest first. */
export async function auditRowsOf(f: Fixture, itemId: string): Promise<StoredAuditRow[]> {
  return (
    await query<StoredAuditRow>(
      `SELECT user_id, legal_entity_id, action, old_values, new_values, reason
         FROM audit_log
        WHERE tenant_id = $1 AND entity_type = 'reconciling_items' AND entity_id = $2
        ORDER BY timestamp, id`,
      [f.tenantId, itemId]
    )
  ).rows;
}
