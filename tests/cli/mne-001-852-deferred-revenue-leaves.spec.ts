import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Command } from 'commander';
import { setLanguage } from '../../src/i18n/index.js';
import { auditProgram } from '../../src/cli/kernel/audit.js';
import { riskOf } from '../../src/cli/kernel/risk.js';
import { registerDeferredRevenueCommand } from '../../src/cli/deferred-revenue-command.js';
import type { DeferredRevenueGap, DeferredRevenueSchedule } from '../../src/services/accruals/deferred-revenue-queries.js';

// ============================================================
// MNE-001-852 (#1320) · `deferred-revenue list`, `show` and `gap show`, the
// leaves without a database: they are reads the agent may run, the JSON keeps
// its codes in either language, and the sentence under the gap says which of
// the three cases it is. The figures are of the integration suite.
// ============================================================

vi.mock('../../src/database/connection.js', () => ({ query: vi.fn(), enterTenant: vi.fn(), withTransaction: vi.fn() }));
vi.mock('../../src/ai/context.js', () => ({
  bootstrapTenant: () => undefined,
  resolveEntity: () => Promise.resolve({ tenantId: 'T1', entityId: 'E1', entityName: 'Acme SA', currency: 'MXN' }),
  listEntities: () => Promise.resolve([{ id: 'E1', name: 'Acme SA' }]),
}));
vi.mock('../../src/services/policy/today.js', () => ({ todayFor: () => Promise.resolve('2026-06-30') }));
let schedules: DeferredRevenueSchedule[] = [];
let gap: DeferredRevenueGap;
vi.mock('../../src/services/accruals/deferred-revenue-queries.js', async (original) => ({
  ...(await original<typeof import('../../src/services/accruals/deferred-revenue-queries.js')>()),
  listDeferredRevenueSchedules: () => Promise.resolve(schedules),
  deferredRevenueGap: () => Promise.resolve(gap),
  readDeferredRevenue: () => Promise.resolve({ schedules, gap }),
}));

const id = (s: string) => s;
const NO_GAP: DeferredRevenueGap = { ledger: '0.0000', scheduled: '0.0000', gap: '0.0000', hasGap: false, listed: '0.0000', entries: [] };
const contract = (over: Partial<DeferredRevenueSchedule>): DeferredRevenueSchedule => ({
  id: '3f2504e0-4f89-11d3-9a0c-0305e82c3301', description: 'Support contract', reference: null, status: 'active',
  total_amount: '120000.0000', coverage_start_date: new Date(2026, 2, 20), coverage_end_date: new Date(2027, 2, 19),
  amortization_convention: 'proporcional_dias', origin: 'manual', source_journal_entry_id: null,
  recognized: '24000.0000', liability_left: '96000.0000', ...over,
} as DeferredRevenueSchedule);

function program(done: { code?: number; error?: unknown } = {}): Command {
  const p = new Command('mnemosine').exitOverride();
  registerDeferredRevenueCommand(p, {
    palette: { dim: id, bold: id, cyan: id, red: id, green: id, yellow: id } as never,
    shutdown: (c: number) => { done.code = c; },
    reportError: (e: unknown) => { done.error = e; },
  });
  return p;
}

async function cli(...argv: string[]): Promise<{ code?: number; error?: unknown; out: string; err: string }> {
  const done: { code?: number; error?: unknown } = {};
  const out: string[] = [];
  const err: string[] = [];
  const writeOut = process.stdout.write.bind(process.stdout);
  const writeErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((c: string | Uint8Array) => { out.push(String(c)); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => { err.push(String(c)); return true; }) as typeof process.stderr.write;
  try {
    await program(done).parseAsync(['deferred-revenue', ...argv, '-e', 'E1'], { from: 'user' });
  } finally {
    process.stdout.write = writeOut;
    process.stderr.write = writeErr;
  }
  return { ...done, out: out.join(''), err: err.join('') };
}

const find = (path: string): Command => {
  let node = program();
  for (const token of path.split(' ')) node = node.commands.find((c) => c.name() === token)!;
  return node;
};

beforeEach(() => {
  setLanguage('en');
  schedules = [contract({}), contract({ id: 'cancelled-1', status: 'cancelled', recognized: '33863.0100', liability_left: '0.0000' })];
  gap = NO_GAP;
});

describe('the leaves against the rulebook', () => {
  it.each([['deferred-revenue list', 'listar'], ['deferred-revenue show', 'ver'], ['deferred-revenue gap show', 'ver']])(
    '%s is a read the agent may run, with its Spanish alias',
    (path, alias) => {
      expect(find(path).aliases()).toEqual([alias]);
      expect(riskOf(find(path))).toMatchObject({ risk: 'lectura', agentAllowed: true });
    }
  );

  it('the audit finds nothing in the family', () => {
    expect(auditProgram(program())).toEqual([]);
  });
});

describe('deferred-revenue list', () => {
  it('prints every status, the cancelled one with no period left, under English columns in Spanish too', async () => {
    setLanguage('es');
    const r = await cli('list', '--json');
    expect(r.code).toBe(0);
    expect(r.out).toContain('"status": "cancelled"');
    expect(r.out).toContain('"currency": "MXN"');
    const table = await cli('list');
    expect(table.out).toContain('cancelado');
    expect(table.err).not.toContain('⚠');
  });

  it('warns of the gap on stderr, and points at the command that names it', async () => {
    gap = { ...NO_GAP, ledger: '30000.0000', gap: '30000.0000', hasGap: true };
    const r = await cli('list', '--json');
    expect(r.err).toContain('30000.00 MXN');
    expect(r.err).toContain('mnemosine deferred-revenue gap');
    expect(r.out).not.toContain('30000');
  });
});

describe('deferred-revenue show', () => {
  it('says the status of a cancelled contract, and that the run skips it', async () => {
    const r = await cli('show', 'cancelled-1');
    expect(r.err).toContain('· cancelled · 120000.00 MXN');
    expect(r.err).toContain('the run skips it');
  });

  it('a reference that matches none, or several, is refused in the words of this family', async () => {
    expect((await cli('show', 'nothing')).error).toMatchObject({ key: 'deferred_revenue.show.not_found' });
    expect((await cli('show', 'support')).error).toMatchObject({ key: 'deferred_revenue.show.ambiguous' });
  });
});

describe('deferred-revenue gap', () => {
  it('alone runs gap show', async () => {
    const r = await cli('gap');
    expect(r.code).toBe(0);
    expect(r.err).toContain('Nothing is without a schedule.');
    expect((await cli('gap', 'show')).err).toBe(r.err);
  });

  it('says so when the schedules ask for more than the account holds, and offers no remedy', async () => {
    gap = { ...NO_GAP, ledger: '100.0000', scheduled: '150.0000', gap: '-50.0000' };
    const r = await cli('gap');
    expect(r.err).toContain('ask for 50.00 MXN more than the account holds');
    expect(r.err).not.toContain('--source-entry');
  });
});
