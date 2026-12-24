import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Command } from 'commander';
import { v4 as uuidv4 } from 'uuid';
import { closeDatabase, query, withTransaction } from '../../src/database/connection.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { hardClosePeriod } from '../../src/services/accounting/period-close.js';
import { coherenceCriterion } from '../../src/services/accounting/parent-child-coherence.js';
import { followWithholdingPolicy } from '../../src/services/accounting/withholding-accounts.js';
import { readWithheldVatCreditMonth } from '../../src/services/accounting/withheld-vat-parking.js';
import { OPENING_FX_RATE_POLICY_KEY } from '../../src/services/accounting/opening-balance.js';
import { readVendorUndoIvaMonth } from '../../src/services/sat/diot/hechos.js';
import { politicasDeFlujo } from '../../src/services/reporting/cash-flow-service.js';
import { basesIsnDeCorrida } from '../../src/services/payroll/mx/isn-calculator.js';
import { getPolicy, resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { censusUnreadableAnswers } from '../../src/services/policy/unreadable-answers.js';
import { checkPolicyAnswers, runDoctor } from '../../src/ai/doctor-service.js';
import { registerFxCommand } from '../../src/cli/fx-command.js';
import { registerPendingCommands } from '../../src/cli/pending-command.js';
import { crearInquilino, crearEntidadHermana, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-1276 (#1520), against Postgres. The panel keeps only answers of the
// key; a row stored before that, with a value nobody knows, stops the engine
// that reads it and is named, whole, by `doctor` and by `pending`. Nothing
// stored is rewritten until a person answers again.
// ============================================================

let mx: Fixture; // a Mexican company…
let us: Fixture; // …and its Delaware sister, in one tenant
let boss: string;
let clerk: string;

const ctxOf = (f: Fixture) => ({ tenantId: f.tenantId, entityId: f.entityId });
const mine = () => ({ tenantId: mx.tenantId });

/** An answer as an earlier version stored it: any text, on the tenant's row. */
const storeOldAnswer = (key: string, value: string) =>
  query(
    `UPDATE policy_decisions SET status = 'resolved', resolved_value = $3, resolved_by = 'old@example.test',
            resolved_at = '2026-01-05T00:00:00Z', resolution_notes = '[value outside the catalog]'
      WHERE tenant_id = $1 AND key = $2 AND entity_id IS NULL AND jurisdiction IS NULL`,
    [mx.tenantId, key, value]
  );
const tenantRow = async (key: string) =>
  (await query(
    `SELECT status, resolved_value, resolved_by, resolution_notes FROM policy_decisions
      WHERE tenant_id = $1 AND key = $2 AND entity_id IS NULL AND jurisdiction IS NULL`,
    [mx.tenantId, key]
  )).rows[0] as Record<string, unknown>;

const plain = { dim: (s: string) => s, bold: (s: string) => s, cyan: (s: string) => s };

/** `mnemosine pending ...`, for real: what it printed, its errors and its exit code. */
async function pending(argv: string[]) {
  let exitCode: number | undefined;
  const errs: unknown[] = [];
  const out: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => { out.push(a.map(String).join(' ')); };
  try {
    const p = new Command('mnemosine');
    p.exitOverride();
    registerPendingCommands(p, {
      color: plain,
      colorErr: { dim: (s) => s, red: (s) => s },
      shutdown: (async (c: number) => { exitCode = c; }) as unknown as (code: number) => Promise<never>,
      reportError: (e: unknown) => { errs.push(e); },
      ask: async () => null,
    });
    await p.parseAsync(['node', 'mnemosine', 'pending', ...argv]);
  } finally {
    console.log = log;
  }
  return { exitCode, out: out.join('\n').replace(/\s+/g, ' '), err: errs.map(String).join('\n') };
}

/** The keys of the readers the review named, each with a value one letter away from an option. */
const OLD: Record<string, string> = {
  apertura_modo_de_carga: 'borradores',
  cierre_recierre_de_periodo_reabierto: 'incrementales',
  severidad_resultado_sin_barrer: 'bloquear',
  vendor_undo_iva_month: 'next_month',
  withheld_vat_credit_month: 'same',
  [OPENING_FX_RATE_POLICY_KEY]: 'closing',
  isn_estado_que_causa: 'domicilio',
  catalogo_coherencia_padre_hijo: 'advertir',
  flujo_efectivo_metodo: 'indirect',
};

beforeAll(async () => {
  mx = await crearInquilino('MNE-001-1276 a Mexican company');
  us = await crearEntidadHermana(mx, 'MNE-001-1276 Delaware sister');
  await query(
    `UPDATE legal_entities SET incorporation_country = 'US', accounting_standard = 'us_gaap', functional_currency = 'USD'
      WHERE id = $1 AND tenant_id = $2`,
    [us.entityId, us.tenantId]
  );
  await seedPolicies(mine());
  boss = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [mx.userId])).rows[0].email;
  clerk = `clerk-${uuidv4().slice(0, 8)}@example.test`;
  await query(
    `INSERT INTO users (id, tenant_id, email, password_hash, first_name, last_name, roles, permissions, accessible_entities, is_active)
     VALUES ($1, $2, $3, 'x', 'A', 'Clerk', '["contador"]'::jsonb, '["journal_entries:post","settings:read"]'::jsonb, $4::jsonb, true)`,
    [uuidv4(), mx.tenantId, clerk, JSON.stringify([mx.entityId])]
  );
}, 240_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('answering', () => {
  it('a value that is not an option is refused with the options, and the row stays pending', async () => {
    const before = await tenantRow('apertura_modo_de_carga');
    await expect(resolvePolicy(ctxOf(mx), 'apertura_modo_de_carga', 'borradores', boss)).rejects.toThrow(
      /"borradores" is not one of the options of "apertura_modo_de_carga": contabilizar \| borrador\./
    );
    expect(before.status).toBe('pending');
    expect(await tenantRow('apertura_modo_de_carga')).toEqual(before);
    expect((await query('SELECT 1 FROM policy_decisions WHERE tenant_id = $1 AND entity_id IS NOT NULL', [mx.tenantId])).rows).toEqual([]);
  });

  it('it takes settings:manage: another user is refused, and nothing is written', async () => {
    for (const verb of [['define', 'zona_horaria', 'America/Tijuana'], ['dismiss', 'zona_horaria'], ['reopen', 'zona_horaria']]) {
      const r = await pending([...verb, '--entity', mx.entityId, '--user', clerk]);
      expect(r.err, verb[0]).toMatch(/settings:manage/);
      expect(r.exitCode, verb[0]).not.toBe(0);
    }
    expect((await tenantRow('zona_horaria')).status).toBe('pending');
  });
});

describe('answers stored before the check', () => {
  beforeAll(async () => {
    for (const [key, value] of Object.entries(OLD)) await storeOldAnswer(key, value);
    await storeOldAnswer('fuente_tipo_cambio', 'dof');
  });

  it('every reader the review named stops, naming its key, and none reads an option in its place', async () => {
    const ctx = ctxOf(mx);
    const inTransaction = <T>(run: (c: Parameters<Parameters<typeof withTransaction>[0]>[0]) => Promise<T>) => withTransaction(run);
    const engines: Array<[string, () => Promise<unknown>]> = [
      ['vendor_undo_iva_month', () => inTransaction((c) => readVendorUndoIvaMonth(ctx, c))],
      ['withheld_vat_credit_month', () => inTransaction((c) => readWithheldVatCreditMonth(ctx, c))],
      ['isn_estado_que_causa', () => inTransaction((c) => basesIsnDeCorrida({ ...ctx, client: c, payRunId: uuidv4(), payDate: '2026-03-31' } as never))],
      ['catalogo_coherencia_padre_hijo', () => coherenceCriterion(ctx.tenantId, ctx.entityId)],
      ['flujo_efectivo_metodo', () => politicasDeFlujo(ctx.entityId)],
      ['cierre_recierre_de_periodo_reabierto', async () => {
        await resolvePolicy(ctx, 'year_seal_with_unsealed_months', 'accept_unsealed', boss);
        await resolvePolicy(ctx, 'year_seal_attestations', 'warn', boss);
        await query(`UPDATE fiscal_periods SET status = 'soft_close' WHERE fiscal_year_id = $1`, [mx.fiscalYearId]);
        return hardClosePeriod(mx.periodos[12], mx.entityId, mx.userId);
      }],
      ['apertura_modo_de_carga', () => getPolicy(ctx, 'apertura_modo_de_carga')],
      ['severidad_resultado_sin_barrer', () => getPolicy(ctx, 'severidad_resultado_sin_barrer')],
      [OPENING_FX_RATE_POLICY_KEY, () => getPolicy(ctx, OPENING_FX_RATE_POLICY_KEY)],
    ];
    expect(engines.map(([key]) => key).sort()).toEqual(Object.keys(OLD).sort());
    for (const [key, run] of engines) {
      const refusal = await run().then(() => null, (e: unknown) => e as Error & { code?: string });
      expect(refusal?.code, `${key}: ${refusal?.message}`).toBe('POLICY_VALUE_UNKNOWN');
      expect(refusal?.message, key).toContain(`mnemosine pending reopen ${key}`);
      expect(refusal?.message, key).toContain(`"${OLD[key]}"`);
    }
    const period = await query<{ status: string }>('SELECT status FROM fiscal_periods WHERE id = $1', [mx.periodos[12]]);
    expect(period.rows[0].status, 'the close that stopped closed nothing').toBe('soft_close');
  });

  it('the census names every one of them, with the entities that run on each, and writes nothing', async () => {
    const before = await query('SELECT * FROM policy_decisions WHERE tenant_id = $1 ORDER BY id', [mx.tenantId]);
    const found = await censusUnreadableAnswers(mine());
    expect([...new Set(found.map((a) => a.key))].sort()).toEqual([...Object.keys(OLD), 'fuente_tipo_cambio'].sort());
    // `dof` is an answer in Mexico: only the sister, which offers manual and fed, stops.
    expect(found.find((a) => a.key === 'fuente_tipo_cambio')?.entities).toEqual(['MNE-001-1276 Delaware sister']);
    expect((await getPolicy(ctxOf(mx), 'fuente_tipo_cambio')).value).toBe('dof');

    const doctor = await checkPolicyAnswers(mine());
    expect(doctor.level).toBe('warn');
    for (const [key, value] of Object.entries(OLD)) expect(doctor.detail).toContain(`"${value}" is not one of the options of "${key}"`);
    expect(doctor.fix).toContain('mnemosine pending reopen');
    expect((await query('SELECT * FROM policy_decisions WHERE tenant_id = $1 ORDER BY id', [mx.tenantId])).rows).toEqual(before.rows);
  });

  it('`pending` lists them too, and `pending explain` shows the value and why', async () => {
    const list = await pending(['--all', '--entity', mx.entityId]);
    expect(list.err).toBe('');
    expect(list.out).toContain('Answers the system cannot read (9)');
    for (const key of Object.keys(OLD)) expect(list.out).toContain(`⚠ ${key} "${OLD[key]}" is not one of the options`);
    const why = await pending(['explain', 'apertura_modo_de_carga', '--entity', mx.entityId]);
    expect(why.err).toBe('');
    expect(why.out).toContain('No operation reads this value: it stops.');
  });

  it('`fx rate list` still lists, and says apart that the source of the company cannot be read', async () => {
    const errs: unknown[] = [];
    const said: string[] = [];
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((t) => { said.push(String(t)); return true; });
    try {
      const p = new Command('mnemosine');
      registerFxCommand(p, {
        palette: { ...plain, red: plain.dim, green: plain.dim, yellow: plain.dim },
        shutdown: () => undefined,
        reportError: (e: unknown) => { errs.push(e); },
      });
      await p.parseAsync(['node', 'mnemosine', 'fx', 'rate', 'list', '--entity', us.entityId]);
    } finally {
      stderr.mockRestore();
    }
    expect(errs).toEqual([]);
    expect(said.join('')).toContain('"dof" is not one of the options of "fuente_tipo_cambio" for a United States entity');
  });

  it('a time zone nobody can read does not hide the listing that names it', async () => {
    await storeOldAnswer('zona_horaria', 'Mexico City');
    const list = await pending(['--all', '--entity', mx.entityId]);
    expect(list.err).toBe('');
    expect(list.out).toContain('⚠ zona_horaria');
    await query(`UPDATE policy_decisions SET status = 'pending', resolved_value = NULL WHERE tenant_id = $1 AND key = 'zona_horaria'`, [mx.tenantId]);
  });

  it('reopen and define, the commands the message gives, answer it again for one company and leave the firm’s row as it was', async () => {
    const before = await tenantRow('fuente_tipo_cambio');
    expect((await pending(['reopen', 'fuente_tipo_cambio', '--entity', us.entityId, '--user', boss])).err).toBe('');
    expect((await getPolicy(ctxOf(us), 'fuente_tipo_cambio')).value).toBe('manual');
    expect((await pending(['define', 'fuente_tipo_cambio', 'fed', '--entity', us.entityId, '--user', boss])).err).toBe('');
    expect(await getPolicy(ctxOf(us), 'fuente_tipo_cambio')).toMatchObject({ value: 'fed', defined: true });
    expect(await tenantRow('fuente_tipo_cambio')).toEqual(before);
    expect((await censusUnreadableAnswers(mine())).map((a) => a.key)).not.toContain('fuente_tipo_cambio');
  });

  it('a key that is not asked in the company’s country can still be reopened when what it inherits cannot be read', async () => {
    const key = 'vendor_undo_iva_month';
    expect((await pending(['define', key, 'x', '--entity', us.entityId, '--user', boss])).err).toMatch(/does not apply/);
    expect((await pending(['reopen', key, '--entity', us.entityId, '--user', boss])).err).toBe('');
    expect((await getPolicy(ctxOf(us), key)).defined).toBe(false);
    expect((await pending(['reopen', key, '--entity', us.entityId, '--user', boss])).err).toMatch(/does not apply/);
  });

  it('answering one withholding key over the other, stored and unreadable, files the answer and says why no role moved', async () => {
    await storeOldAnswer('withholding_accounts_existing', 'mover');
    expect((await followWithholdingPolicy(ctxOf(mx), boss)).join(' ')).toContain('"mover"');
  });

  it('doctor goes on over an answer one of its own checks needs, and names it twice: in the list and in that check', async () => {
    const { checks } = await runDoctor({ cliConsistency: { id: 'cli-surface-baseline', name: 'x', level: 'ok', detail: '' } });
    const check = (id: string) => checks.find((c) => c.id === id);
    expect(check('policy-answers-readable')?.detail).toContain('"mover"');
    expect(check('withholding-roles-follow-layout')).toMatchObject({ level: 'warn', detail: expect.stringContaining('"mover"') as string });
    expect(check('periods-left-open')).toBeDefined();
  });
});
