import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Command } from 'commander';
import { declararPendientes } from '../../src/cli/kernel/riesgos-retrofit.js';
import { registerPendingCommands } from '../../src/cli/pending-command.js';
import { closeDatabase, query } from '../../src/database/connection.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { importAccountMappings, setAccountMapping } from '../../src/services/accounting/account-service.js';
import { getPolicySpec } from '../../src/services/policy/pending-catalog.js';
import { dismissPolicy, getPolicy, reopenPolicy, resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { crearEntidadHermana, crearInquilino, type Fixture } from './helpers/tenant-fixture.js';

/**
 * MNE-001-1342 (#1520) · THE PANEL KEEPS EACH ANSWER, AND A CHANGE OF A STATUTORY
 * CODE LEAVES ITS TRACE.
 *
 * The answer that decided an entry is part of what supports it (CFF art. 28
 * fr. I inciso A, fr. III), and `policy_decisions` keeps only the last one.
 * `pending show <key> --history` prints them all: who, when, why and since
 * when each governs, with the return to the default as one more row. The code
 * an account is grouped under leaves before, after and who in the audit log,
 * also from a CSV load, one row per account that changed. Synthetic data.
 */

const KEY = 'rep_faltante_recibido';
let f: Fixture;
let sister: Fixture;
let admin: string;
const plain = { dim: (s: string) => s, bold: (s: string) => s, cyan: (s: string) => s };

/** Runs `mnemosine pending …` and returns what it printed, its errors and its exit code. */
async function pending(...argv: string[]): Promise<{ out: string; err: string; exitCode?: number }> {
  let exitCode: number | undefined;
  const [out, errs]: [string[], unknown[]] = [[], []];
  const [log, write] = [console.log, process.stdout.write.bind(process.stdout)];
  console.log = (...a: unknown[]) => { out.push(a.map(String).join(' ')); };
  process.stdout.write = ((s: string | Uint8Array) => { out.push(String(s)); return true; }) as typeof process.stdout.write;
  try {
    const p = new Command('mnemosine');
    p.exitOverride();
    registerPendingCommands(p, {
      color: plain, colorErr: { dim: (s) => s, red: (s) => s },
      shutdown: (async (n: number) => { exitCode = n; }) as unknown as (code: number) => Promise<never>,
      reportError: (e: unknown) => { errs.push(e); },
      ask: async () => null,
    });
    declararPendientes(p); // as the whole program does: it gives `reopen` its --reason
    await p.parseAsync(['node', 'mnemosine', 'pending', ...argv]);
  } finally {
    console.log = log;
    process.stdout.write = write;
  }
  return { exitCode, out: out.join('\n'), err: errs.map(String).join('\n') };
}

const scope = () => ({ tenantId: f.tenantId, entityId: f.entityId });
const history = async (entityId: string, ...more: string[]) =>
  JSON.parse((await pending('show', KEY, '--history', '--json', '--entity', entityId, ...more)).out).rows as Array<Record<string, unknown>>;
const kept = async (): Promise<number> => (await query<{ n: number }>(
  'SELECT count(*)::int AS n FROM policy_decision_history WHERE tenant_id = $1', [f.tenantId]
)).rows[0].n;

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1342 history');
  sister = await crearEntidadHermana(f, 'MNE-001-1342 sister');
  await seedPolicies({ tenantId: f.tenantId });
  admin = (await query<{ email: string }>(
    `UPDATE users SET permissions = '["settings:manage"]'::jsonb WHERE id = $1 RETURNING email`, [f.userId]
  )).rows[0].email;
}, 240_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('the history of an answer', () => {
  it('H1 · bloquear, back to the default, avisar: the three come out, with who, why and since when', async () => {
    await pending('define', KEY, 'bloquear', '--note', 'The auditor asked for it', '--entity', f.entityId, '--user', admin);
    const back = await pending('reopen', KEY, '--reason', 'The suppliers are late', '--entity', f.entityId, '--user', admin);
    expect([back.err, back.exitCode]).toEqual(['', 0]);
    await pending('define', KEY, 'avisar', '--note', 'Agreed with the client', '--entity', f.entityId, '--user', admin);

    const rows = await history(f.entityId);
    expect(rows.map((r) => [r.event, r.value, r.decided_by, r.reason, r.scope, r.carried_over])).toEqual([
      ['answered', 'bloquear', admin, 'The auditor asked for it', 'entity', false],
      ['reopened', getPolicySpec(KEY)!.defaultValue, admin, 'The suppliers are late', 'entity', false],
      ['answered', 'avisar', admin, 'Agreed with the client', 'entity', false],
    ]);
    const days = rows.map((r) => Date.parse(String(r.effective_from)));
    expect(days).toEqual([...days].sort((a, b) => a - b));
    expect(Math.abs(Date.now() - days[2])).toBeLessThan(600_000);

    const screen = (await pending('show', KEY, '--history', '--entity', f.entityId)).out;
    expect(screen).toMatch(/Value in use: avisar\./);
    expect(screen).toMatch(/From \d{4}-\d{2}-\d{2}: bloquear · /);
    expect(screen).toMatch(/From \d{4}-\d{2}-\d{2}: back to the default \(avisar\) · /);
    const today = (await pending('show', KEY, '--entity', f.entityId)).out;
    expect(today).toContain('Agreed with the client');
    expect(today).not.toContain('bloquear');
  }, 240_000);

  it('H2 · an entity sees the tenant answers it inherits, never those of its sister; and a key nobody answered says so', async () => {
    await resolvePolicy({ tenantId: f.tenantId }, KEY, 'no_vigilar', 'tenant@example.test');
    await dismissPolicy({ tenantId: f.tenantId, entityId: sister.entityId }, 'rep_faltante_emitido', 'sister@example.test', 'It issues no PPD invoice');
    expect((await history(sister.entityId)).map((r) => [r.value, r.scope])).toEqual([['no_vigilar', 'tenant']]);
    expect((await history(f.entityId)).map((r) => r.scope)).toEqual(['entity', 'entity', 'entity', 'tenant']);
    // The entity's own answer still governs it, whatever the tenant said later.
    expect((await pending('show', KEY, '--entity', f.entityId)).out).toMatch(/Value in use: avisar\.[\s\S]*: avisar · /);
    expect((await pending('show', 'rep_faltante_emitido', '--history', '--entity', f.entityId)).out).toMatch(/Nobody has answered it/);
    expect((await pending('show', 'rep_faltante_emitido', '--entity', sister.entityId)).out).toMatch(/dismissed as not applicable/);
    expect((await pending('show', 'no_such_key', '--entity', f.entityId)).exitCode).toBe(3);
  }, 240_000);

  it('H3 · the answer and its row are written both or neither', async () => {
    const before = [await kept(), await getPolicy(scope(), KEY)];
    // The history refuses a row that does not say who.
    await expect(reopenPolicy(scope(), KEY, ' ')).rejects.toThrow(/ck_policy_history_new_rows_are_whole/);
    expect([await kept(), await getPolicy(scope(), KEY)]).toEqual(before);
    // A refused answer leaves none either.
    await expect(resolvePolicy(scope(), KEY, 'whatever', 'it@example.test')).rejects.toThrow();
    expect(await kept()).toBe(before[0]);
  }, 240_000);

  it('H4 · no row is changed or deleted, and the application role may only read and add', async () => {
    for (const sql of [
      `UPDATE policy_decision_history SET value = 'x' WHERE tenant_id = '${f.tenantId}'`,
      `DELETE FROM policy_decision_history WHERE tenant_id = '${f.tenantId}'`,
      'TRUNCATE policy_decision_history',
    ]) await expect(query(sql)).rejects.toThrow(/policy_decision_history is append-only/);
    const { rows } = await query<{ granted: string[] }>(
      `SELECT array_agg(privilege_type::text ORDER BY privilege_type::text) AS granted
         FROM information_schema.role_table_grants WHERE grantee = 'mnemosine_app' AND table_name = 'policy_decision_history'`
    );
    expect(rows[0].granted).toEqual(['INSERT', 'SELECT']);
    const rls = await query(
      `SELECT c.relforcerowsecurity AS forced, p.polname AS policy FROM pg_class c JOIN pg_policy p ON p.polrelid = c.oid
        WHERE c.relname = 'policy_decision_history'`
    );
    expect(rls.rows).toEqual([{ forced: true, policy: 'tenant_isolation' }]);
  }, 240_000);
});

describe('the statutory code of an account', () => {
  const trace = async (code: string) => (await query(
    `SELECT l.old_values, l.new_values, l.user_id, l.legal_entity_id FROM audit_log l
      WHERE l.tenant_id = $1 AND l.entity_type = 'account' AND l.entity_id = $2 AND l.action = 'update' ORDER BY l.timestamp, l.id`,
    [f.tenantId, f.cuentas[code]]
  )).rows;
  const mapped = (code: string, before: string | null, after: string | null, column = 'codigo_agrupador_sat') => ({
    old_values: { code, [column]: before }, new_values: { code, [column]: after }, user_id: f.userId, legal_entity_id: f.entityId,
  });

  it('M1 · from 102.01 to 101.01 the audit log keeps before, after and who; the same code again leaves no row', async () => {
    const id = f.cuentas['1110'];
    await query('UPDATE accounts SET codigo_agrupador_sat = NULL, us_gaap_code = NULL WHERE id = $1', [id]);
    await setAccountMapping(id, 'sat-agrupador', '102.01', f.userId);
    await setAccountMapping(id, 'sat-agrupador', '101.01', f.userId);
    await setAccountMapping(id, 'sat-agrupador', '101.01', f.userId);
    await setAccountMapping(id, 'us-tax-line', 'L-10', f.userId);
    await setAccountMapping(id, 'us-tax-line', null, f.userId);
    expect(await trace('1110')).toEqual([
      mapped('1110', null, '102.01'), mapped('1110', '102.01', '101.01'),
      mapped('1110', null, 'L-10', 'us_gaap_code'), mapped('1110', 'L-10', null, 'us_gaap_code'),
    ]);
  }, 240_000);

  it('M2 · a CSV load leaves one row per account it changed, and a dry run none', async () => {
    await query('UPDATE accounts SET codigo_agrupador_sat = NULL WHERE id = ANY($1::uuid[])', [[f.cuentas['1130'], f.cuentas['1135']]]);
    const pairs = [{ code: '1130', value: '118.01' }, { code: '1135', value: '119.01' }];
    await importAccountMappings(f.entityId, 'sat-agrupador', pairs, f.userId, { dryRun: true });
    expect([await trace('1130'), await trace('1135')]).toEqual([[], []]);
    await importAccountMappings(f.entityId, 'sat-agrupador', pairs, f.userId);
    await importAccountMappings(f.entityId, 'sat-agrupador', pairs, f.userId);
    expect([await trace('1130'), await trace('1135')]).toEqual([[mapped('1130', null, '118.01')], [mapped('1135', null, '119.01')]]);
  }, 240_000);
});
