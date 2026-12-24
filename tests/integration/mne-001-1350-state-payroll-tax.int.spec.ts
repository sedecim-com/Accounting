import { describe, it, expect, beforeAll, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { Command } from 'commander';
import { query } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import {
  acumularPasivoPatronal,
  resplitStraddlingLiabilities,
} from '../../src/services/payroll/common/employer-liability-service.js';
import { registerPayrollIsnCommands } from '../../src/cli/payroll-isn-command.js';
import { findingText } from '../../src/i18n/payroll-finding-text.js';

// ============================================================
// MNE-001-1350, MNE-001-1351 and MNE-001-1240 (#1778), against Postgres: when
// the state payroll tax is due, whose month it is and what it is charged on.
//
// By hand, from the texts loaded in legal_parameters. Paid in June 2026:
//   Jalisco, art. 43        the 12th    12 July
//   Querétaro, art. 73 IV   the 22nd    22 July
//   Mexico City, art. 159   the 17th    17 July
//   Nuevo León, art. 158    the 17th    17 July
//   Baja California 151-19  the 25th    25 July
// The rate is synthetic, 3 % in every state, and 4 % in Jalisco from 2027.
// Paychecks are written by hand: what is under test is the accrual.
// ============================================================

apartarCatalogos('mx_isn_tasas_estatales');

interface Line {
  type?: string;
  amount: number;
  sat?: string;
  leaveType?: string;
  dueBy?: string;
}
interface TaxRow {
  jurisdiction: string;
  amount: string;
  period_start: string;
  period_end: string;
  due_date: string | null;
  deposit_frequency: string | null;
}

const PTU: Line = { type: 'ptu', amount: 100000 };
const indemnity = (dueBy?: string, leaveType = '01'): Line =>
  ({ type: 'social_welfare', amount: 5000, sat: '014', leaveType, dueBy });

describe('the state payroll tax by the text of each state', () => {
  let f: Fixture;
  let count = 0;

  async function run(
    paychecks: Array<{ state: string; lines: Line[] }>,
    dates: [string, string, string] = ['2026-06-16', '2026-06-30', '2026-06-30']
  ): Promise<string> {
    const [scheduleId, periodId, runId] = [uuidv4(), uuidv4(), uuidv4()];
    await query(
      `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start)
       VALUES ($1, $2, $3, $4, 'quincenal', 'MX', '2026-01-01')`,
      [scheduleId, f.tenantId, f.entityId, `fortnight ${scheduleId}`]
    );
    await query(
      `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year, status)
       VALUES ($1, $2, $3, $4::date, $5::date, $6::date, 2026, 'calculated')`,
      [periodId, f.tenantId, scheduleId, ...dates]
    );
    await query(
      `INSERT INTO pay_runs (id, tenant_id, pay_period_id, run_type, status, tax_year_used)
       VALUES ($1, $2, $3, 'regular', 'approved', 2026)`,
      [runId, f.tenantId, periodId]
    );
    for (const p of paychecks) {
      const [employeeId, paycheckId] = [uuidv4(), uuidv4()];
      count += 1;
      await query(
        `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
           hire_date, country_code, rfc, work_state, sbc, pay_schedule_id, salary_type, currency_code)
         VALUES ($1, $2, $3, $4, 'Synthetic', 'Worker', '2024-01-01', 'MX', 'XAXX010101000',
                 $5, 500.0000, $6, 'salary', 'MXN')`,
        [employeeId, f.tenantId, f.entityId, `T-${count}`, p.state, scheduleId]
      );
      const gross = p.lines.reduce((sum, l) => sum + l.amount, 0);
      await query(
        `INSERT INTO paychecks (id, tenant_id, pay_run_id, employee_id, gross_earnings, imss_employer, infonavit_employer, net_pay)
         VALUES ($1, $2, $3, $4, $5, 1000, 500, $5)`,
        [paycheckId, f.tenantId, runId, employeeId, gross]
      );
      for (const l of p.lines) {
        await query(
          `INSERT INTO paycheck_earnings (paycheck_id, earning_type, amount, cfdi_clave_sat, days,
             disability_type, disability_from, disability_imss_certified, disability_indemnity_due_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [paycheckId, l.type ?? 'salary', l.amount, l.sat ?? null, l.leaveType ? 5 : null,
            l.leaveType ?? null, l.leaveType ? '2026-06-20' : null, l.leaveType ? true : null, l.dueBy ?? null]
        );
      }
    }
    return runId;
  }

  const salary = (state: string, amount = 10000) => ({ state, lines: [{ amount }] });
  const accrue = (payRunId: string) => acumularPasivoPatronal({ tenantId: f.tenantId, payRunId });

  async function taxRows(runId: string): Promise<TaxRow[]> {
    return (await query<TaxRow>(
      `SELECT jurisdiction, amount::text, period_start::text, period_end::text, due_date::text, deposit_frequency
         FROM employer_tax_liabilities
        WHERE tenant_id = $1 AND pay_run_id = $2 AND tax_type = 'isn' ORDER BY jurisdiction`,
      [f.tenantId, runId]
    )).rows;
  }

  async function storedRow(runId: string, jurisdiction: string, month: [string, string], due: string, amount: string, status = 'pending') {
    await query(
      `INSERT INTO employer_tax_liabilities (tenant_id, entity_id, pay_run_id, tax_type, jurisdiction,
         period_start, period_end, amount, due_date, deposit_frequency, status)
       VALUES ($1, $2, $3, 'isn', $4, $5::date, $6::date, $7, $8::date, 'monthly', $9)`,
      [f.tenantId, f.entityId, runId, jurisdiction, ...month, amount, due, status]
    );
  }

  const spoken = (r: Awaited<ReturnType<typeof accrue>>, code: string): string[] =>
    r.hallazgos.filter((h) => h.codigo === code).map((h) => findingText(h, 'en'));

  /** One leaf of `isn` or `tax-deposit`, with what a person reads on stderr. */
  async function cli(argv: string[]): Promise<{ exit: number; said: string }> {
    let exit = -1;
    const said: string[] = [];
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const err = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      said.push(String(chunk));
      return true;
    });
    const plain = (s: string) => s;
    const program = new Command('mnemosine');
    registerPayrollIsnCommands(program, {
      palette: { dim: plain, bold: plain, cyan: plain, red: plain, green: plain, yellow: plain },
      shutdown: (code: number) => { exit = code; },
      reportError: (e: unknown) => { said.push(e instanceof Error ? e.message : String(e)); },
    });
    try {
      await program.parseAsync(['node', 'mnemosine', ...argv, '--tenant', f.tenantId, '--entity', f.entityId]);
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
    return { exit, said: said.join('') };
  }

  beforeAll(async () => {
    f = await crearInquilino('MNE-001-1350 · state payroll tax');
    await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
    await query(
      `INSERT INTO mx_isn_tasas_estatales (estado, vigencia_desde, vigencia_hasta, tasa, regimen, fundamento)
       SELECT s, '2020-01-01'::date, CASE WHEN s = 'JAL' THEN '2027-01-01'::date END, 0.03, 'tasa_plana', 'synthetic rate of this spec'
         FROM unnest(ARRAY['CMX', 'NLE', 'JAL', 'QUE', 'BCN', 'AGU']) AS s
       UNION ALL SELECT 'JAL', '2027-01-01'::date, NULL, 0.04, 'tasa_plana', 'synthetic rate of this spec'`
    );
  });

  describe('MNE-001-1350 · each state has its own day', () => {
    it('a June payroll is due on 12 July in Jalisco and on 22 July in Querétaro; the IMSS stays on the 17th', async () => {
      const runId = await run(['JAL', 'QUE', 'CMX', 'NLE', 'BCN'].map((s) => salary(s)));
      const r = await accrue(runId);
      expect((await taxRows(runId)).map((x) => [x.jurisdiction, x.amount, x.due_date, x.deposit_frequency])).toEqual([
        ['MX-BCN', '300.00', '2026-07-25', 'monthly'],
        ['MX-CMX', '300.00', '2026-07-17', 'monthly'],
        ['MX-JAL', '300.00', '2026-07-12', 'monthly'],
        ['MX-NLE', '300.00', '2026-07-17', 'monthly'],
        ['MX-QUE', '300.00', '2026-07-22', 'monthly'],
      ]);
      expect(r.renglones.find((x) => x.taxType === 'imss_employer')?.fechaLimite).toBe('2026-07-17');
      // Up to 25 workers Baja California takes it by the quarter: said, not decided.
      const quarterly = spoken(r, 'isn_quarterly_by_headcount');
      expect(quarterly).toHaveLength(1);
      expect(quarterly[0]).toMatch(/^BCN\b.*\b25 workers/);
      expect(spoken(r, 'isn_state_text_not_read')).toEqual([]);
    });

    it('a state whose text was not read gets no date, and the notice names it', async () => {
      const runId = await run([salary('AGU'), salary('JAL')]);
      const r = await accrue(runId);
      expect((await taxRows(runId)).map((x) => [x.jurisdiction, x.amount, x.due_date, x.deposit_frequency])).toEqual([
        ['MX-AGU', '300.00', null, null],
        ['MX-JAL', '300.00', '2026-07-12', 'monthly'],
      ]);
      const notices = spoken(r, 'isn_state_text_not_read');
      expect(notices).toHaveLength(1);
      expect(notices[0]).toContain('AGU');
      expect(notices[0]).toContain('BCN, CMX, JAL, NLE, QUE');
      expect(r.hallazgos.find((h) => h.codigo === 'isn_state_text_not_read')).toMatchObject({ severidad: 'aviso', estado: 'AGU' });
    });

    it('the day is a dated fact: a payment before the text that was read has none', async () => {
      const runId = await run([salary('JAL')], ['2023-06-16', '2023-06-30', '2023-06-30']);
      await accrue(runId);
      expect((await taxRows(runId)).map((x) => x.due_date)).toEqual([null]);
      const { rows } = await query<{ key: string; source: string }>(
        `SELECT key, source_url AS source FROM legal_parameters WHERE jurisdiction = 'MX' AND key LIKE 'isn.due_day.%' ORDER BY key`
      );
      expect(rows.map((x) => x.key)).toEqual(['bcn', 'cmx', 'jal', 'nle', 'que'].map((s) => `isn.due_day.${s}`));
      expect(rows.every((x) => x.source.startsWith('https://'))).toBe(true);
    });

    it('a stored liability not yet paid is named and not moved, by the accrual, by the re-split and by the list', async () => {
      const runId = await run([salary('JAL'), salary('QUE')], ['2026-04-26', '2026-05-02', '2026-05-04']);
      // As the version before wrote it: the month the period closes in and the 17th; Querétaro as it is now.
      await storedRow(runId, 'MX-JAL', ['2026-05-01', '2026-05-31'], '2026-06-17', '300.00');
      await storedRow(runId, 'MX-QUE', ['2026-05-01', '2026-05-31'], '2026-06-22', '300.00');
      const before = await taxRows(runId);

      const r = await accrue(runId);
      expect(await taxRows(runId)).toEqual(before);
      const kept = spoken(r, 'isn_stored_liability_kept');
      expect(kept).toHaveLength(1);
      expect(kept[0]).toContain('MX-JAL 2026-05 300.00, due 2026-06-17');
      expect(kept[0]).toContain('2026-06-12');
      expect(kept[0]).not.toContain('MX-QUE');

      await resplitStraddlingLiabilities(f.tenantId, { apply: true });
      expect(await taxRows(runId)).toEqual(before);

      const list = await cli(['tax-deposit', 'list', '--period', '2026-05']);
      expect(list.exit).toBe(0);
      expect(list.said).toContain('MX-JAL 2026-05 300.00, due 2026-06-17');
      expect(list.said).not.toContain('MX-QUE 2026-05');
    });
  });

  describe('MNE-001-1351 · the tax belongs to the month of the payment', () => {
    it('the second fortnight of December paid on 5 January is January\'s, with January\'s rate', async () => {
      const runId = await run([salary('JAL')], ['2026-12-16', '2026-12-31', '2027-01-05']);
      const r = await accrue(runId);
      expect(await taxRows(runId)).toEqual([{
        jurisdiction: 'MX-JAL', amount: '400.00', period_start: '2027-01-01', period_end: '2027-01-31',
        due_date: '2027-02-12', deposit_frequency: 'monthly',
      }]);
      // The contributions are owed for the days of the period: they stay in December.
      expect(r.renglones.find((x) => x.taxType === 'imss_employer')?.periodStart).toBe('2026-12-16');
      const shown = await cli(['isn', 'calculate', '--run', runId]);
      expect(shown.said).toContain('2027-01-05');
    });

    it('a row an earlier version stored in December stays there, and only one is owed', async () => {
      const runId = await run([salary('JAL')], ['2026-12-16', '2026-12-31', '2027-01-05']);
      await storedRow(runId, 'MX-JAL', ['2026-12-01', '2026-12-31'], '2027-01-17', '300.00');
      const kept = spoken(await accrue(runId), 'isn_stored_liability_kept');
      expect((await taxRows(runId)).map((x) => [x.period_start, x.amount])).toEqual([['2026-12-01', '300.00']]);
      expect(kept[0]).toContain('2027-01');
    });

    it('a December row already deposited does not get a second one in January', async () => {
      const runId = await run([salary('JAL')], ['2026-12-16', '2026-12-31', '2027-01-05']);
      await storedRow(runId, 'MX-JAL', ['2026-12-01', '2026-12-31'], '2027-01-17', '300.00', 'deposited');
      const r = await accrue(runId);
      expect(await taxRows(runId)).toHaveLength(1);
      expect(r.hallazgos.map((h) => h.codigo)).toContain('pasivo_ya_depositado_no_se_toca');
    });
  });

  describe('MNE-001-1240 · profit sharing and work-risk indemnities', () => {
    it('100,000.00 of PTU is out of the base in the five states read, and whole in one not read', async () => {
      const states = ['CMX', 'NLE', 'JAL', 'QUE', 'BCN', 'AGU'];
      const runId = await run(states.map((state) => ({ state, lines: [PTU] })));
      const r = await accrue(runId);
      expect((await taxRows(runId)).map((x) => [x.jurisdiction, x.amount])).toEqual([['MX-AGU', '3000.00']]);
      const kept = spoken(r, 'isn_paid_items_left_in_base');
      expect(kept).toHaveLength(1);
      expect(kept[0]).toMatch(/^AGU\b.*100,?000\.00/);
    });

    it('beside wages, only the PTU leaves the base', async () => {
      const runId = await run([{ state: 'JAL', lines: [{ amount: 10000 }, PTU] }]);
      await accrue(runId);
      expect((await taxRows(runId)).map((x) => x.amount)).toEqual(['300.00']);
    });

    it('the exclusion is a dated fact: a PTU paid before the text read is still taxed', async () => {
      const runId = await run([{ state: 'JAL', lines: [PTU] }], ['2023-05-16', '2023-05-31', '2023-05-31']);
      await accrue(runId);
      expect((await taxRows(runId)).map((x) => x.amount)).toEqual(['3000.00']);
    });

    it.each([
      // Due by law: the four states whose article names it.
      ['law', { CMX: '300.00', NLE: '300.00', JAL: '300.00', QUE: '300.00', BCN: '450.00', AGU: '450.00' }],
      // Due by contract: Mexico City's 157 fr. IV speaks only of the law.
      ['collective_contract', { CMX: '450.00', NLE: '300.00', JAL: '300.00', QUE: '300.00', BCN: '450.00', AGU: '450.00' }],
    ] as const)('a work-risk indemnity due by %s', async (dueBy, expected) => {
      const states = Object.keys(expected);
      const runId = await run(states.map((state) => ({ state, lines: [{ amount: 10000 }, indemnity(dueBy)] })));
      const r = await accrue(runId);
      expect(Object.fromEntries((await taxRows(runId)).map((x) => [x.jurisdiction.slice(3), x.amount]))).toEqual(expected);
      const kept = r.hallazgos.filter((h) => h.codigo === 'isn_paid_items_left_in_base').map((h) => h.estado).sort();
      expect(kept).toEqual(states.filter((s) => expected[s as keyof typeof expected] === '450.00').sort());
    });

    it('a subsidy that is no indemnity, or an indemnity of an illness, stays in the base without a notice', async () => {
      const runId = await run([{ state: 'JAL', lines: [{ amount: 10000 }, indemnity(undefined), indemnity('law', '02')] }]);
      const r = await accrue(runId);
      expect((await taxRows(runId)).map((x) => x.amount)).toEqual(['600.00']);
      expect(r.hallazgos.map((h) => h.codigo)).not.toContain('isn_paid_items_left_in_base');
    });

    // Last: it answers the panel of this tenant.
    it('a firm taxed where its entity is reads the law of that state, not of the worker\'s', async () => {
      await resolvePolicy({ tenantId: f.tenantId, entityId: f.entityId }, 'isn_estado_que_causa', 'domicilio_fiscal', f.userId);
      await query(`UPDATE legal_entities SET state_province = 'JAL' WHERE id = $1 AND tenant_id = $2`, [f.entityId, f.tenantId]);
      const runId = await run([{ state: 'AGU', lines: [{ amount: 10000 }, PTU] }]);
      await accrue(runId);
      expect((await taxRows(runId)).map((x) => [x.jurisdiction, x.amount, x.due_date])).toEqual([['MX-JAL', '300.00', '2026-07-12']]);
    });
  });
});
