import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeDatabase, enterTenant, query } from '../../src/database/connection.js';
import { createJournalEntry, drainAttestations } from '../../src/services/accounting/posting.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { JournalEntryType } from '../../src/types/index.js';
import { withStrayDebit } from './helpers/stray-debit.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-1303 (#1521) · `report trial-balance show` prints its rows and then
// exits 4 when the balance does not foot. A script that reads the rows and the
// code needs both: with a reader slower than the command, the end of the
// process dropped what the pipe had not taken, and the JSON came cut. It did so
// with 0 too. Here the real binary, its stdout a pipe of the shell, and a
// reader that takes 4 KiB and pauses for longer than the command takes to end.
// ============================================================

const ROOT = path.resolve(__dirname, '..', '..');
const TSX = path.join(ROOT, 'node_modules', '.bin', 'tsx');
const CLI = path.join(ROOT, 'src', 'cli', 'mnemosine.ts');
const ACCOUNTS = 5_000;

let f: Fixture;
let entryId: string;
let home: string;

/** `mnemosine report trial-balance show --all --json | <a slow reader>`. */
function trialBalance(): Promise<{ out: string; err: string; code: number }> {
  const env: NodeJS.ProcessEnv = {
    ...process.env, HOME: home, NO_COLOR: '1', MNEMOSINE_LOCALE: 'en-US', MNEMOSINE_TENANT: f.tenantId, MNEMOSINE_ENTITY: f.entityId,
  };
  const script = '{ "$0" "$@"; echo "exit $?" >&2; } | (head -c 4096; sleep 5; cat)';
  const child = spawn('bash', ['-c', script, TSX, CLI, 'report', 'trial-balance', 'show', '--all', '--json'], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], timeout: 170_000, env,
  });
  let out = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (c: string) => { out += c; });
  child.stderr.setEncoding('utf8').on('data', (c: string) => { stderr += c; });
  return new Promise((resolve) => {
    child.on('close', () => {
      const [, err, code] = /^([\s\S]*)exit (\d+)\n$/.exec(stderr) ?? [undefined, stderr, '-1'];
      resolve({ out, err, code: Number(code) });
    });
  });
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1303 slow reader');
  enterTenant(f.tenantId);
  await seedPolicies({ tenantId: f.tenantId });
  await query(
    `INSERT INTO accounts (id, code, name, account_type, fs_category, entity_id, normal_balance, created_by)
     SELECT gen_random_uuid(), 'T' || lpad(n::text, 5, '0'), 'Account of the slow reader ' || n, 'asset', 'current_assets', $1, 'debit', $2
       FROM generate_series(1, $3::int) n`,
    [f.entityId, f.userId, ACCOUNTS]
  );
  const description = 'MNE-001-1303 sale';
  const entry = await createJournalEntry(
    f.entityId, '2026-07-10', JournalEntryType.STANDARD, description,
    [
      { account_id: f.cuentas['1111'], debit_amount: '100.0000', credit_amount: null, description },
      { account_id: f.cuentas['4100'], debit_amount: null, credit_amount: '100.0000', description },
    ],
    f.userId, { autoPost: true }
  );
  entryId = entry.id;
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'mne-1303-home-'));
}, 180_000);

afterAll(async () => {
  fs.rmSync(home, { recursive: true, force: true });
  await drainAttestations(2000);
  await closeDatabase();
});

describe('a trial balance longer than the pipe, to a reader that takes 4 KiB and pauses', () => {
  const EVERY = Array.from({ length: ACCOUNTS }, (_, i) => `T${String(i + 1).padStart(5, '0')}`);
  const read = (out: string) => {
    expect(out.length).toBeGreaterThan(500_000);
    const said = JSON.parse(out) as { count: number; total: number; totals: Record<string, unknown>; rows: Array<{ account_code: string }> };
    expect(said.rows).toHaveLength(said.total);
    expect(said.rows.map((r) => r.account_code).filter((c) => c.startsWith('T'))).toEqual(EVERY);
    return said.totals;
  };

  it('that foots: every row, and exit 0', async () => {
    const { out, err, code } = await trialBalance();
    expect(code, err).toBe(0);
    expect(read(out)).toEqual({ total_debits: '100.0000', total_credits: '100.0000', is_balanced: true });
  }, 180_000);

  it('one cent off: every row, the difference said, and exit 4', async () => {
    const { out, err, code } = await withStrayDebit(f, entryId, f.cuentas['1111'], '0.0100', trialBalance);
    expect(code, err).toBe(4);
    expect(read(out)).toEqual({ total_debits: '100.0100', total_credits: '100.0000', is_balanced: false });
    expect(err).toContain('0.0100');
  }, 180_000);
});
