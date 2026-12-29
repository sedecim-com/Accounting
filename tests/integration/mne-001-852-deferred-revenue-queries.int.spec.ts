import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Command } from 'commander';
import { closeDatabase, enterTenant, query } from '../../src/database/connection.js';
import { crearInquilino, crearEntidadHermana, type Fixture } from './helpers/tenant-fixture.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { createJournalEntry, reverseJournalEntry } from '../../src/services/accounting/posting.js';
import { JournalEntryType } from '../../src/types/index.js';
import { registrarPagoAnticipado } from '../../src/services/accruals/prepaid-service.js';
import { runMonthlyDeferredRevenue } from '../../src/services/accruals/amortization-run.js';
import { cancelSchedule } from '../../src/services/accruals/schedule-cancellation.js';
import { deferredRevenueGap, listDeferredRevenueSchedules, type DeferredRevenueGap } from '../../src/services/accruals/deferred-revenue-queries.js';
import { approveDraft } from '../../src/ai/draft-service.js';
import { buildTools } from '../../src/ai/tools/index.js';
import { UNTRUSTED_OPEN } from '../../src/ai/untrusted.js';
import type { AgentContext } from '../../src/ai/context.js';
import { registerDeferredRevenueCommand } from '../../src/cli/deferred-revenue-command.js';

// ============================================================
// MNE-001-852 (#1320) · THE SCHEDULES AND THE GAP OF THE CONTRACT LIABILITY
//
// THE FIGURES, BY HAND. Annual support contract, base 120,000.00, rendered
// 20 March 2026 to 19 March 2027 (365 days), by days and to the cent:
//   March 12 days    120,000 × 12 / 365 =  3,945.21
//   April 30 days    120,000 × 30 / 365 =  9,863.01
//   May 31 days      120,000 × 31 / 365 = 10,191.78
//   three months run                    = 24,000.00
//   left on the liability               = 96,000.00
//   through December                    = 94,356.15, 25,643.85 left
// The invoice of 20 March credits 2158 by 120,000.00 with no schedule: the gap
// is that entry with 120,000.00; with its schedule it is 0.00, and it stays
// 0.00 as months run and when the contract is cancelled in June. Reversing
// the cancellation puts its 86,136.99 back with no schedule to take it:
//   120,000 − 24,000.00 − June 9,863.01 = 86,136.99
//
// In a sister company an entry credits 150,000.00 and its schedule takes
// 120,000.00: 30,000.00 without one.
// ============================================================

let f: Fixture;
let sister: Fixture;
let ctx: AgentContext;
let invoiceEntry = '';
let contract = '';

const at = (date: string): Date => new Date(`${date}T00:00:00`);
const DEFERRED = (fx: Fixture) => fx.roles.ingreso_cobrado_por_anticipado;

async function post(fx: Fixture, date: string, lines: Array<[string, string | null, string | null]>): Promise<string> {
  enterTenant(fx.tenantId);
  const je = await createJournalEntry(
    fx.entityId, at(date), JournalEntryType.STANDARD, 'MNE-001-852',
    lines.map(([account_id, debit_amount, credit_amount]) => ({ account_id, debit_amount, credit_amount, description: 'x' })),
    fx.userId,
    { autoPost: true }
  );
  return je.id;
}
const credit = (fx: Fixture, date: string, amount: string) =>
  post(fx, date, [[fx.roles.banco, amount, null], [DEFERRED(fx), null, amount]]);

/** The gap of an entity whose contract liability is mapped. */
const gapOf = async (fx: Fixture): Promise<DeferredRevenueGap> => {
  const gap = await deferredRevenueGap(fx.entityId);
  if (gap === null) throw new Error('the fixture maps the contract liability');
  return gap;
};

const register = async (fx: Fixture, description: string, amount: string, sourceEntry?: string) =>
  (await registrarPagoAnticipado({
    entityId: fx.entityId, kind: 'deferred_revenue', descripcion: description, importe: amount,
    inicio: '2026-03-20', fin: '2027-03-19', origen: 'saldo_preexistente', sourceJournalEntryId: sourceEntry, createdBy: fx.userId,
  })).anticipo.id;

const plain = {
  dim: (s: string) => s, bold: (s: string) => s, cyan: (s: string) => s,
  red: (s: string) => s, green: (s: string) => s, yellow: (s: string) => s,
};

/** Runs the real leaf and returns its exit code and what it printed on each stream. */
async function cli(fx: Fixture, ...argv: string[]): Promise<{ code: number | undefined; out: string; err: string }> {
  let code: number | undefined;
  const out: string[] = [];
  const err: string[] = [];
  const stdoutWrite = process.stdout.write.bind(process.stdout);
  const stderrWrite = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((c: string | Uint8Array) => { out.push(String(c)); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => { err.push(String(c)); return true; }) as typeof process.stderr.write;
  try {
    const p = new Command('mnemosine').exitOverride();
    registerDeferredRevenueCommand(p, {
      palette: plain,
      shutdown: (c: number) => { code = c; },
      reportError: (e: unknown) => { err.push(`${(e as Error).message}\n`); },
    });
    await p.parseAsync(['deferred-revenue', ...argv, '-e', fx.entityId, '-t', fx.tenantId], { from: 'user' });
  } finally {
    process.stdout.write = stdoutWrite;
    process.stderr.write = stderrWrite;
  }
  return { code, out: out.join(''), err: err.join('') };
}
type Printed = { rows: Array<Record<string, unknown>> };
const rowsOf = (out: string): Array<Record<string, unknown>> => {
  const parsed = JSON.parse(out) as Printed | Array<Record<string, unknown>>;
  return Array.isArray(parsed) ? parsed : parsed.rows;
};

beforeAll(async () => {
  f = await crearInquilino('MNE-001-852 deferred revenue');
  sister = await crearEntidadHermana(f, 'MNE-001-852 sister');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  await seedPolicies({ tenantId: f.tenantId, entityId: sister.entityId });
  ctx = {
    tenantId: f.tenantId, entityId: f.entityId, entityName: 'MNE-001-852', currency: 'MXN', country: 'MX',
    accountingStandard: 'mx_nif', taxId: 'XAXX010101000',
  };
  invoiceEntry = await post(f, '2026-03-20', [
    [f.roles.banco, '139200.00', null],
    [DEFERRED(f), null, '120000.00'],
    [f.roles.iva_trasladado, null, '19200.00'],
  ]);
}, 240_000);

afterAll(async () => {
  await closeDatabase();
});

describe('an annual contract billed to the liability', () => {
  it('with no schedule, the gap names the entry with 120,000.00', async () => {
    const gap = await gapOf(f);
    expect(gap).toMatchObject({ gap: '120000.0000', hasGap: true, listed: '120000.0000' });
    expect(gap.entries).toEqual([
      expect.objectContaining({ journal_entry_id: invoiceEntry, credited: '120000.0000', scheduled: '0.0000', unscheduled: '120000.0000' }),
    ]);
    const printed = await cli(f, 'gap', '--json');
    expect(printed.code).toBe(0);
    expect(rowsOf(printed.out)).toEqual([expect.objectContaining({ id: invoiceEntry, without_schedule: '120000.0000', currency: 'MXN' })]);
    expect(printed.err).toContain('120000.00 MXN');
    const listed = await cli(f, 'list', '--json');
    expect(rowsOf(listed.out)).toEqual([]);
    expect(listed.err).toContain('mnemosine deferred-revenue gap');
  });

  it("the agent's tool gives the entry and the command a person runs, and the text of the entry fenced", async () => {
    const tool = buildTools(ctx, { model: 'test' }).find((t) => t.name === 'get_deferred_revenue')!;
    const out = (await (tool as { run: (i: unknown) => Promise<unknown> }).run({})) as string;
    expect(out).toContain(`--amount 120000.00 --start <YYYY-MM-DD> --end <YYYY-MM-DD> --origin saldo_preexistente --source-entry ${invoiceEntry}`);
    expect(out.indexOf(UNTRUSTED_OPEN)).toBeGreaterThan(-1);
    expect(out.indexOf(UNTRUSTED_OPEN)).toBeLessThan(out.indexOf('without_schedule'));
  });

  it('with its schedule, the gap is 0.00 and lists nothing', async () => {
    contract = await register(f, 'Synthetic support contract', '120000', invoiceEntry);
    expect(await gapOf(f)).toMatchObject({ gap: '0.0000', hasGap: false, entries: [] });
    const printed = await cli(f, 'gap', '--json');
    expect(rowsOf(printed.out)).toEqual([]);
    expect((await cli(f, 'list', '--json')).err).not.toContain('deferred-revenue gap');
  });

  it('show prints the thirteen months: 3,945.21 in March, 9,863.01 in April, 10,191.78 in May, 25,643.85 left in December', async () => {
    const shown = await cli(f, 'show', 'support contract', '--json');
    const rows = rowsOf(shown.out);
    expect(rows).toHaveLength(13);
    expect(rows.slice(0, 3).map((r) => [r.month, r.days, r.revenue])).toEqual([
      ['2026-03', 12, '3945.2100'], ['2026-04', 30, '9863.0100'], ['2026-05', 31, '10191.7800'],
    ]);
    expect(rows[9]).toMatchObject({ month: '2026-12', liability_left: '25643.8500' });
  });

  it('three months run: 24,000.00 recognized, 96,000.00 left, and the recognition is no gap', async () => {
    enterTenant(f.tenantId);
    for (const m of [3, 4, 5]) await runMonthlyDeferredRevenue(f.entityId, f.periodos[m], f.userId);
    expect(await listDeferredRevenueSchedules(f.entityId)).toEqual([
      expect.objectContaining({ id: contract, status: 'active', recognized: '24000.0000', liability_left: '96000.0000' }),
    ]);
    expect(await gapOf(f)).toMatchObject({ ledger: '96000.0000', scheduled: '96000.0000', gap: '0.0000', entries: [] });
  });

  it('--as-of keeps the schedules whose window covers the day', async () => {
    expect(rowsOf((await cli(f, 'list', '--as-of', '2026-03-19', '--json')).out)).toEqual([]);
    expect(rowsOf((await cli(f, 'list', '--as-of', '2026-06-30', '--json')).out)).toEqual([
      expect.objectContaining({ id: contract, periods: 13, periods_left: 10 }),
    ]);
  });
});

describe('the contract cancelled in June', () => {
  let cancellation = '';

  it('approved, the list prints it as cancelled with nothing left, and there is no gap', async () => {
    enterTenant(f.tenantId);
    await runMonthlyDeferredRevenue(f.entityId, f.periodos[6], f.userId);
    const draft = await cancelSchedule(f.entityId, 'deferred_revenue', contract, '2026-06-30', 'Customer ended the contract', f.userId, {
      disposition: 'recognize',
    });
    expect(draft.remainder).toBe('86136.99');
    const email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
    await approveDraft(ctx, draft.draft_id, { userId: f.userId, email });
    cancellation = (await query<{ id: string }>(
      `SELECT je.id FROM journal_entries je JOIN journal_entry_lines l ON l.journal_entry_id = je.id
        WHERE je.entity_id = $1 AND l.account_id = $2 AND l.debit_amount = 86136.99`,
      [f.entityId, DEFERRED(f)]
    )).rows[0].id;

    const listed = rowsOf((await cli(f, 'list', '--json')).out);
    expect(listed).toEqual([
      expect.objectContaining({ id: contract, status: 'cancelled', recognized: '33863.0100', liability_left: '0.0000', periods_left: 0 }),
    ]);
    expect((await cli(f, 'show', contract)).err).toContain('cancelled');
    expect(await gapOf(f)).toMatchObject({ gap: '0.0000', hasGap: false, entries: [] });
  });

  it('its cancellation reversed, the 86,136.99 is back on the liability with no schedule: the gap names the mirror', async () => {
    enterTenant(f.tenantId);
    const mirror = await reverseJournalEntry(cancellation, f.userId, { reason: 'Cancelled by mistake', reversalDate: at('2026-06-30') });
    const gap = await gapOf(f);
    expect(gap).toMatchObject({ gap: '86136.9900', listed: '86136.9900' });
    expect(gap.entries.map((e) => [e.journal_entry_id, e.unscheduled])).toEqual([[mirror.id, '86136.9900']]);
  });
});

describe('a sister company of the same tenant', () => {
  let partly = '';

  it('sees none of the other company, and with nothing on the account has no gap', async () => {
    enterTenant(sister.tenantId);
    expect(await listDeferredRevenueSchedules(sister.entityId)).toEqual([]);
    expect(await gapOf(sister)).toMatchObject({ ledger: '0.0000', gap: '0.0000', hasGap: false, entries: [] });
  });

  it('150,000.00 credited and 120,000.00 scheduled: the entry shows 30,000.00', async () => {
    partly = await credit(sister, '2026-03-20', '150000.00');
    await register(sister, 'Synthetic contract', '120000', partly);
    const gap = await gapOf(sister);
    expect(gap).toMatchObject({ gap: '30000.0000', listed: '30000.0000' });
    expect(gap.entries).toEqual([
      expect.objectContaining({ journal_entry_id: partly, credited: '150000.0000', scheduled: '120000.0000', unscheduled: '30000.0000' }),
    ]);
  });

  it('an entry reversed in full is not listed, and its mirror is a debit', async () => {
    enterTenant(sister.tenantId);
    const wrong = await credit(sister, '2026-04-10', '7000.00');
    expect((await gapOf(sister)).entries).toHaveLength(2);
    await reverseJournalEntry(wrong, sister.userId, { reason: 'Wrong account', reversalDate: at('2026-04-10') });
    const gap = await gapOf(sister);
    expect(gap.gap).toBe('30000.0000');
    expect(gap.entries.map((e) => e.journal_entry_id)).toEqual([partly]);
  });

  it('a debit posted by mistake and reversed leaves its mirror out of the list, and so does a month taken back', async () => {
    const wrong = await post(sister, '2026-04-12', [[DEFERRED(sister), '500.00', null], [sister.roles.banco, null, '500.00']]);
    await reverseJournalEntry(wrong, sister.userId, { reason: 'Wrong account', reversalDate: at('2026-04-12') });
    await runMonthlyDeferredRevenue(sister.entityId, sister.periodos[3], sister.userId);
    const month = (await query<{ id: string }>(
      `SELECT journal_entry_id AS id FROM prepaid_amortization_schedules WHERE entity_id = $1 AND is_posted`,
      [sister.entityId]
    )).rows;
    expect(month).toHaveLength(1);
    await reverseJournalEntry(month[0].id, sister.userId, { reason: 'Ran too early', reversalDate: at('2026-03-31') });
    const gap = await gapOf(sister);
    expect(gap).toMatchObject({ gap: '30000.0000', listed: '30000.0000' });
    expect(gap.entries.map((e) => e.journal_entry_id)).toEqual([partly]);
  });

  it('a schedule that names no entry takes 10,000.00 off the total and off no entry, and the command says so', async () => {
    await register(sister, 'Manual contract', '10000');
    const gap = await gapOf(sister);
    expect(gap).toMatchObject({ gap: '20000.0000', listed: '30000.0000' });
    const printed = await cli(sister, 'gap', '--json');
    expect(printed.err).toContain('30000.00');
    expect(printed.err).toContain('20000.00');
  });

  it('once the total is covered the list is empty, whatever the entries say', async () => {
    await register(sister, 'Second manual contract', '20000');
    expect(await gapOf(sister)).toMatchObject({ gap: '0.0000', hasGap: false, entries: [] });
    expect(rowsOf((await cli(sister, 'gap', '--json')).out)).toEqual([]);
  });
});

describe('an entity with no account mapped to the contract liability', () => {
  it('list and the tool still answer, and gap says what is missing', async () => {
    enterTenant(sister.tenantId);
    await query(
      `DELETE FROM account_roles WHERE entity_id = $1 AND role = 'ingreso_cobrado_por_anticipado'`,
      [sister.entityId]
    );
    expect(await deferredRevenueGap(sister.entityId)).toBeNull();
    const listed = await cli(sister, 'list', '--json');
    expect(listed.code).toBe(0);
    expect(rowsOf(listed.out)).toHaveLength(3);
    expect(listed.err).toContain('was not measured');
    const refused = await cli(sister, 'gap', '--json');
    expect(refused.err).toContain('mnemosine init --section identity');
    const tool = buildTools({ ...ctx, entityId: sister.entityId }, { model: 'test' }).find((x) => x.name === 'get_deferred_revenue')!;
    const out = (await (tool as { run: (i: unknown) => Promise<unknown> }).run({})) as string;
    expect(out).toContain('"gap":null');
    expect(out).toContain('Synthetic contract');
  });
});
