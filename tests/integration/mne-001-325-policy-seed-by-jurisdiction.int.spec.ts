import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Command } from 'commander';
import { query, closeDatabase } from '../../src/database/connection.js';
import {
  getPolicy,
  resolvePolicy,
  seedPolicies,
  explainPolicy,
} from '../../src/services/policy/policy-service.js';
import { POLICY_CATALOG, policyAppliesIn } from '../../src/services/policy/pending-catalog.js';
import { registerPendingCommands } from '../../src/cli/pending-command.js';
import { crearInquilino, crearEntidadHermana, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-325 (J0.3 2/2, #123), against Postgres.
//
// A key that does not apply in a fiscal jurisdiction is not seeded, listed or
// asked there: a Delaware company is not asked about REP receipts, the DIOT or
// the IMSS. `pending --jurisdiction` lists one country's tenant answers, and
// `pending explain <key>` prints the five links of MNE-001-324 and which one
// answers. Nothing a reader gets changes: `getPolicy` ignores `applies`.
// ============================================================

const KEY = 'destino_del_resultado_del_ejercicio';
const US_KEYS = POLICY_CATALOG.filter((s) => policyAppliesIn(s, 'US')).map((s) => s.key).sort();
const MX_ONLY = POLICY_CATALOG.filter((s) => !policyAppliesIn(s, 'US')).map((s) => s.key);
const ALL_KEYS = POLICY_CATALOG.map((s) => s.key).sort();

let mx: Fixture; // a Mexican entity…
let us: Fixture; // …and its Delaware sister, in one tenant
let usOnly: Fixture; // a tenant whose only entity is of the United States
let usTwin: Fixture; // the same, seeded with the whole catalog as before this task
let reviewer: string;

const plain = { dim: (s: string) => s, bold: (s: string) => s, cyan: (s: string) => s };

/** Runs `mnemosine pending ...` for real and returns what it printed, its errors and its exit code. */
async function pending(argv: string[]) {
  let exitCode: number | undefined;
  const errs: unknown[] = [];
  const out: string[] = [];
  const logOriginal = console.log;
  console.log = (...a: unknown[]) => {
    out.push(a.map(String).join(' '));
  };
  try {
    const p = new Command('mnemosine');
    p.exitOverride();
    registerPendingCommands(p, {
      color: plain,
      colorErr: { dim: (s) => s, red: (s) => s },
      shutdown: (async (c: number) => {
        exitCode = c;
      }) as unknown as (code: number) => Promise<never>,
      reportError: (e: unknown) => {
        errs.push(e);
      },
      ask: async () => null,
    });
    const who = ['define', 'dismiss', 'reopen'].includes(argv[0]) ? ['--user', reviewer] : [];
    await p.parseAsync(['node', 'mnemosine', 'pending', ...argv, ...who]);
  } finally {
    console.log = logOriginal;
  }
  return { exitCode, out: out.join('\n'), err: errs.map(String).join('\n') };
}

/** The keys a `pending` listing printed, one per decision header line (the board's lines are not keys). */
const listed = (out: string): string[] =>
  [...out.matchAll(/^(?:📊|⚖|🔒|⚙|💼|·) ([a-z0-9_]+)/gmu)]
    .map((m) => m[1])
    .filter((k) => ALL_KEYS.includes(k))
    .sort();

const keysOf = async (tenantId: string, entityId: string | null): Promise<string[]> =>
  (
    await query<{ key: string }>(
      `SELECT key FROM policy_decisions WHERE tenant_id = $1 AND entity_id IS NOT DISTINCT FROM $2::uuid
        ORDER BY key COLLATE "C"`,
      [tenantId, entityId]
    )
  ).rows.map((r) => r.key);

beforeAll(async () => {
  mx = await crearInquilino('MNE-001-325 · a Mexican entity and its US sister');
  us = await crearEntidadHermana(mx, 'Delaware sister');
  await query(
    `UPDATE legal_entities
        SET incorporation_country = 'US', accounting_standard = 'us_gaap', functional_currency = 'USD'
      WHERE id = $1`,
    [us.entityId]
  );
  usOnly = await crearInquilino('MNE-001-325 · only Delaware', { pais: 'US' });
  usTwin = await crearInquilino('MNE-001-325 · only Delaware, whole catalog', { pais: 'US' });
  reviewer = `it-${mx.userId.slice(0, 8)}@example.test`;
});

afterAll(async () => {
  await closeDatabase();
});

describe('the seed takes only the keys that apply in the tenant’s jurisdictions', () => {
  it('a tenant whose only entity is of the United States gets the 63 universal keys and the three of the United States (MNE-001-979, MNE-001-977, MNE-001-981), and no rep_*', async () => {
    expect(US_KEYS).toHaveLength(66);
    const r = await seedPolicies({ tenantId: usOnly.tenantId });
    expect(r.inserted).toBe(66);
    const keys = await keysOf(usOnly.tenantId, null);
    expect([...keys].sort()).toEqual(US_KEYS);
    expect(keys.filter((k) => k.startsWith('rep_'))).toEqual([]);
    // Idempotent: a second seed inserts nothing.
    expect((await seedPolicies({ tenantId: usOnly.tenantId })).inserted).toBe(0);
  });

  it('a tenant with a Mexican entity gets the whole catalog, its US sister notwithstanding', async () => {
    const r = await seedPolicies({ tenantId: mx.tenantId });
    expect(r.inserted).toBe(154);
    expect([...(await keysOf(mx.tenantId, null))].sort()).toEqual(ALL_KEYS);
  });

  it('an entity seed takes that entity’s jurisdiction, and a given jurisdiction is believed', async () => {
    const t4 = await crearInquilino('MNE-001-325 · entity and jurisdiction seeds', { pais: 'US' });
    expect((await seedPolicies({ tenantId: t4.tenantId, entityId: t4.entityId })).inserted).toBe(66);
    expect([...(await keysOf(t4.tenantId, t4.entityId))].sort()).toEqual(US_KEYS);
    expect(await keysOf(t4.tenantId, null)).toEqual([]);
    expect((await seedPolicies({ tenantId: t4.tenantId, jurisdiction: 'MX' })).inserted).toBe(151);
  });

  it('a Mexican entity added later brings the Mexican keys on the next seed, and no answer moves', async () => {
    const t5 = await crearInquilino('MNE-001-325 · Delaware first, Mexico later', { pais: 'US' });
    await seedPolicies({ tenantId: t5.tenantId });
    await resolvePolicy({ tenantId: t5.tenantId }, 'zona_horaria', 'America/New_York', 'it');
    await crearEntidadHermana(t5, 'Mexican sister');
    expect((await seedPolicies({ tenantId: t5.tenantId })).inserted).toBe(88);
    const z = await query<{ status: string; resolved_value: string }>(
      `SELECT status, resolved_value FROM policy_decisions WHERE tenant_id = $1 AND key = 'zona_horaria'`,
      [t5.tenantId]
    );
    expect(z.rows).toEqual([{ status: 'resolved', resolved_value: 'America/New_York' }]);
  });

  it('every key reads what it read before for a US entity: the filter hides, it decides nothing', async () => {
    await seedPolicies({ tenantId: usTwin.tenantId, jurisdiction: 'MX' });
    expect(await keysOf(usTwin.tenantId, null)).toHaveLength(151);
    for (const spec of POLICY_CATALOG) {
      const filtered = await getPolicy({ tenantId: usOnly.tenantId, entityId: usOnly.entityId }, spec.key);
      const whole = await getPolicy({ tenantId: usTwin.tenantId, entityId: usTwin.entityId }, spec.key);
      const pick = (p: typeof whole) => ({ value: p.value, defined: p.defined, link: p.link, jurisdiction: p.jurisdiction });
      expect(pick(filtered), spec.key).toEqual(pick(whole));
    }
  });
});

describe('pending lists what applies, and --jurisdiction lists one country’s tenant answers', () => {
  it('the US entity is listed only the keys that apply in the United States; the Mexican one, all but the three of the United States', async () => {
    const u = await pending(['--entity', us.entityId]);
    expect(u.err).toBe('');
    expect(listed(u.out)).toEqual(US_KEYS);
    const m = await pending(['--entity', mx.entityId]);
    expect(listed(m.out)).toEqual(ALL_KEYS.filter((k) => k !== 'us_federal_deposit_schedule' && k !== 'us_supplemental_wage_method' && k !== 'us_futa_credit_reduction_accrual'));
  });

  it('--jurisdiction US lists the tenant answers for the United States, and a Mexican --entity is refused', async () => {
    const d = await pending(['define', KEY, 'dos_pasos_hasta_asamblea', '--jurisdiction', 'US', '--entity', us.entityId]);
    expect(d.exitCode).toBe(0);
    const u = await pending(['--jurisdiction', 'US', '--entity', us.entityId]);
    expect(u.err).toBe('');
    expect(listed(u.out)).toEqual(US_KEYS.filter((k) => k !== KEY));
    // The Mexican side of the tenant still has the key pending.
    expect(listed((await pending(['--jurisdiction', 'MX', '--entity', mx.entityId])).out)).toContain(KEY);
    const wrong = await pending(['--jurisdiction', 'US', '--entity', mx.entityId]);
    expect(wrong.exitCode).not.toBe(0);
    expect(wrong.err).toMatch(/--jurisdiction US/);
    expect(listed(wrong.out)).toEqual([]);
  });

  it('define, dismiss and reopen refuse a key that does not apply, and write nothing', async () => {
    const snapshot = async () =>
      (
        await query<{ h: string }>(
          `SELECT md5(string_agg(p::text, '|' ORDER BY p.id)) AS h FROM policy_decisions p WHERE tenant_id = $1`,
          [mx.tenantId]
        )
      ).rows[0].h;
    expect(MX_ONLY).toEqual(expect.arrayContaining(['rep_ventana_dias', 'diot_tercero_sin_rfc', 'tratamiento_ieps']));
    const before = await snapshot();
    for (const argv of [
      ['define', 'rep_ventana_dias', '5', '--entity', us.entityId],
      ['dismiss', 'diot_tercero_sin_rfc', '--jurisdiction', 'US', '--entity', us.entityId],
      ['reopen', 'tratamiento_ieps', '--entity', us.entityId],
    ]) {
      const r = await pending(argv);
      expect(r.exitCode, argv.join(' ')).not.toBe(0);
      expect(r.err).toContain(argv[1]);
      expect(r.err).toMatch(/\bUS\b/);
    }
    expect(await snapshot()).toBe(before);
  });
});

describe('pending explain names the link that answers, and why', () => {
  /** The marked line of an explanation: the link that answered. */
  const winner = (out: string): string => out.split('\n').find((l) => l.startsWith('→ ')) ?? '';

  it('walks the five links on the same key, one answer at a time', async () => {
    // So far the tenant answered for the United States only (previous describe).
    const m5 = await pending(['explain', KEY, '--entity', mx.entityId]);
    expect(m5.err).toBe('');
    expect(winner(m5.out)).toMatch(/^→ 5\. .*dos_pasos_hasta_asamblea/);

    const u2 = await pending(['explain', KEY, '--entity', us.entityId]);
    expect(winner(u2.out)).toMatch(/^→ 2\. .*dos_pasos_hasta_asamblea/);

    await pending(['reopen', KEY, '--jurisdiction', 'US', '--entity', us.entityId]);
    const u4 = await pending(['explain', KEY, '--entity', us.entityId]);
    expect(winner(u4.out)).toMatch(/^→ 4\. .*directo_a_acumulados/);

    await pending(['define', KEY, 'dos_pasos_hasta_asamblea', '--entity', us.entityId]);
    const u1 = await pending(['explain', KEY, '--entity', us.entityId]);
    expect(winner(u1.out)).toMatch(/^→ 1\. .*dos_pasos_hasta_asamblea/);

    await resolvePolicy({ tenantId: mx.tenantId }, KEY, 'directo_a_acumulados', 'it');
    const m3 = await pending(['explain', KEY, '--entity', mx.entityId]);
    expect(winner(m3.out)).toMatch(/^→ 3\. .*directo_a_acumulados/);

    // The tenant x jurisdiction scope has no entity link.
    const j = await pending(['explain', KEY, '--jurisdiction', 'MX', '--entity', mx.entityId]);
    expect(winner(j.out)).toMatch(/^→ 3\. /);
  });

  it('says when a row with no answer comes first and hides the answer below it', async () => {
    // Reopening at the entity copies the tenant answer and reopens the copy.
    await pending(['reopen', KEY, '--entity', mx.entityId]);
    const e = await explainPolicy({ tenantId: mx.tenantId, entityId: mx.entityId }, KEY);
    expect(e.effective.link).toBe('universal_default');
    expect(e.shadowed).toEqual({ by: 'entity', answer: 'tenant' });
    const r = await pending(['explain', KEY, '--entity', mx.entityId]);
    expect(winner(r.out)).toMatch(/^→ 5\. /);
    expect(r.out.split('\n').length).toBeGreaterThan(8);
  });

  it('says a key does not apply in the entity’s jurisdiction, and refuses a key that does not exist', async () => {
    const e = await explainPolicy({ tenantId: mx.tenantId, entityId: us.entityId }, 'rep_ventana_dias');
    expect(e.applies).toBe(false);
    expect(e.jurisdiction).toBe('US');
    const missing = await pending(['explain', 'no_such_key', '--entity', mx.entityId]);
    expect(missing.exitCode).toBe(3);
    expect(missing.err).toContain('no_such_key');
  });

  it('the link it marks holds the value getPolicy returns, for every key and both entities', async () => {
    for (const entityId of [mx.entityId, us.entityId]) {
      for (const spec of POLICY_CATALOG) {
        const e = await explainPolicy({ tenantId: mx.tenantId, entityId }, spec.key);
        const marked = e.links.find((l) => l.link === e.effective.link);
        expect(marked?.value, `${entityId}:${spec.key}`).toBe(e.effective.value);
      }
    }
  });
});
