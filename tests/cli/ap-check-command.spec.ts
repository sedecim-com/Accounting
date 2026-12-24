import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Command } from 'commander';
import { registerApCommand } from '../../src/cli/ap-command.js';
import { ExitCode } from '../../src/cli/kernel/index.js';
import { t } from '../../src/i18n/index.js';

// ============================================================
// MNE-001-432 (#643) · `ap check` at the terminal, with the battery mocked:
// the probe itself is tested against Postgres in
// tests/integration/mne-001-432-ap-check-cancelled-cfdi.int.spec.ts. What is
// watched here is the edge: bare --check lists without reading, a warning
// exits 0 and 4 under --strict, and every bill is printed with its number,
// vendor, UUID and balance. MNE-001-610: the paid probe's bill prints what was
// paid, not what is owed, and --json keeps each probe's own field. All data is
// synthetic.
// ============================================================

const world = vi.hoisted(() => ({ calls: 0, lastChecks: undefined as string[] | undefined }));

vi.mock('../../src/ai/context.js', () => ({ bootstrapTenant: () => undefined }));

vi.mock('../../src/cli/kernel/entity-context.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveActiveEntity: () => Promise.resolve({ ctx: { tenantId: 'T1', entityId: 'E1', entityName: 'Acme SA' } }),
}));

vi.mock('../../src/services/ap/ap-checks.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  runApChecks: (_entityId: string, opts: { checks?: string[] }) => {
    world.calls += 1;
    world.lastChecks = opts.checks;
    return Promise.resolve({
      results: [{
        name: 'cancelled-cfdi-open', level: 'warning', count: 1,
        detailKey: 'ap.check.cancelled_cfdi_open.found',
        bills: [{
          bill_number: 'P1-432', vendor: 'Proveedor Sintético Uno', cfdi_uuid: 'AAAAAAAA-4320-4000-8000-000000000001',
          amount_due: '1160.00', currency: 'MXN', noted_on: '2026-11-20',
        }],
      }, {
        name: 'cancelled-cfdi-paid', level: 'warning', count: 1,
        detailKey: 'ap.check.cancelled_cfdi_paid.found',
        bills: [{
          bill_number: 'P3-432', vendor: 'Proveedor Sintético Uno', cfdi_uuid: 'AAAAAAAA-4320-4000-8000-000000000003',
          amount_paid: '1160.00', currency: 'MXN', noted_on: '2026-11-21',
        }],
      }, {
        name: 'duplicate-bill', level: 'warning', count: 2,
        detailKey: 'ap.check.duplicate_bill.found',
        bills: [{
          bill_id: '00000000-0953-4000-8000-000000000001', bill_number: 'BILL-2026-00001', vendor: 'Papelera Sintética',
          match: 'vendor_invoice', key: 'F881', total: '11600.00', currency: 'MXN', others: 'BILL-2026-00002',
        }, {
          bill_id: '00000000-0953-4000-8000-000000000002', bill_number: 'BILL-2026-00002', vendor: 'Papelera Sintética',
          match: 'vendor_invoice', key: 'F881', total: '11600.00', currency: 'MXN', others: 'BILL-2026-00001',
        }],
      }, {
        name: 'rep-linked-in-doubt', level: 'warning', count: 1,
        detailKey: 'ap.check.rep_linked_in_doubt.found',
        bills: [{
          payment_number: 'PAY-2026-00007', vendor: 'Papelera Sintética', paid_on: '2026-08-03', amount: '1160.00', currency: 'MXN',
          rep_uuid: '00000000-1329-4000-8000-000000000001', why: 'account', what: '6677',
        }],
      }],
      blocking: 0,
      warnings: 4,
    });
  },
}));

const plain = {
  dim: (s: string) => s, bold: (s: string) => s, cyan: (s: string) => s,
  red: (s: string) => s, green: (s: string) => s, yellow: (s: string) => s,
};

async function run(...argv: string[]): Promise<{ out: string; code: number }> {
  let out = '';
  let code = -1;
  const program = new Command();
  program.exitOverride();
  registerApCommand(program, { palette: plain, shutdown: (c: number) => { code = c; }, reportError: () => undefined });
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((s) => { out += String(s); return true; });
  try {
    await program.parseAsync(['node', 'mnemosine', 'ap', 'check', ...argv]);
  } finally {
    spy.mockRestore();
  }
  return { out, code };
}

beforeEach(() => {
  world.calls = 0;
  world.lastChecks = undefined;
});

describe('ap check', () => {
  it('bare --check lists the battery without running it', async () => {
    const r = await run('--check', '--json');
    expect(world.calls).toBe(0);
    expect((JSON.parse(r.out) as { rows: unknown[] }).rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ check: 'cancelled-cfdi-open' }),
      expect.objectContaining({ check: 'cancelled-cfdi-paid' }),
      expect.objectContaining({ check: 'duplicate-bill' }),
      expect.objectContaining({ check: 'rep-linked-in-doubt' }),
    ]));
    expect(r.code).toBe(ExitCode.OK);
  });

  it('prints each bill with its number, vendor, UUID and balance, and a warning exits 0', async () => {
    const r = await run();
    expect(r.out).toContain('cancelled-cfdi-open');
    expect(r.out).toMatch(/P1-432 · Proveedor Sintético Uno · AAAAAAAA-4320-4000-8000-000000000001 · \S+ 1160\.00 MXN/);
    expect(r.code).toBe(ExitCode.OK);
  });

  it('exits 4 on the warning under --strict, and passes the selection through', async () => {
    const r = await run('--check', 'cancelled-cfdi-open', '--strict');
    expect(world.lastChecks).toEqual(['cancelled-cfdi-open']);
    expect(r.code).toBe(ExitCode.VALIDATION);
  });

  it('--json carries the bills nested in their probe', async () => {
    const r = await run('--json');
    const { rows } = JSON.parse(r.out) as { rows: Array<{ check: string; level: string; bills: Array<{ amount_due: string }> }> };
    expect(rows[0]).toMatchObject({ check: 'cancelled-cfdi-open', level: 'warning' });
    expect(rows[0].bills[0].amount_due).toBe('1160.00');
  });

  it('prints the paid bill with what was paid and the day of the mark, and the open one still with what it owes', async () => {
    const r = await run();
    expect(r.out).toContain('cancelled-cfdi-paid');
    const params = {
      bill: 'P3-432', vendor: 'Proveedor Sintético Uno', uuid: 'AAAAAAAA-4320-4000-8000-000000000003',
      amount: '1160.00', currency: 'MXN', noted: '2026-11-21',
    };
    // Its own key, in the terminal's language: the paid bill never reads as owed.
    expect(r.out).toContain(`· ${t('ap.check.paid_bill_line', params)}\n`);
    expect(r.out).not.toContain(t('ap.check.bill_line', params));
    expect(r.out).toContain(t('ap.check.bill_line', {
      ...params, bill: 'P1-432', uuid: 'AAAAAAAA-4320-4000-8000-000000000001', noted: '2026-11-20',
    }));
  });

  it('--json carries amount_paid on the paid probe and amount_due on the open one', async () => {
    const r = await run('--json');
    const { rows } = JSON.parse(r.out) as { rows: Array<{ check: string; bills: Array<Record<string, string>> }> };
    const paid = rows.find((x) => x.check === 'cancelled-cfdi-paid');
    expect(paid?.bills[0]).toMatchObject({ amount_paid: '1160.00', currency: 'MXN' });
    expect(paid?.bills[0]).not.toHaveProperty('amount_due');
    expect(rows.find((x) => x.check === 'cancelled-cfdi-open')?.bills[0]).toMatchObject({ amount_due: '1160.00' });
  });

  it('MNE-001-1329: prints the linked payment, its REP and why it would wait, with the last four digits of the account', async () => {
    const r = await run();
    expect(r.out).toContain(`· ${t('ap.check.rep_linked_line', {
      payment: 'PAY-2026-00007', vendor: 'Papelera Sintética', date: '2026-08-03', amount: '1160.00', currency: 'MXN',
      rep: '00000000-1329-4000-8000-000000000001', why: 'account', what: '6677',
    })}\n`);
    expect(r.out).toContain('••••6677');
  });

  it('MNE-001-953: prints each repeated bill with its id, what repeats and the bill it repeats, in the reader\'s language', async () => {
    const r = await run();
    expect(r.out).toContain('duplicate-bill');
    expect(r.out).toContain(`· ${t('ap.check.duplicate_bill_line', {
      bill: 'BILL-2026-00001', id: '00000000-0953-4000-8000-000000000001', vendor: 'Papelera Sintética',
      match: 'vendor_invoice', key: 'F881', total: '11600.00', currency: 'MXN', others: 'BILL-2026-00002',
    })}\n`);
    expect(t('ap.check.duplicate_bill_line', {
      bill: 'BILL-2026-00001', id: 'X', vendor: 'V', match: 'vendor_invoice', key: 'F881', total: '1.00', currency: 'MXN', others: 'BILL-2026-00002',
    }, 'en')).toBe('BILL-2026-00001 (X) · V · invoice F881 · 1.00 MXN · as BILL-2026-00002');
    expect(t('ap.check.duplicate_bill_line', {
      bill: 'B1', id: 'X', vendor: 'V', match: 'date_amount', key: '2026-09-01', total: '1.00', currency: 'MXN', others: 'B2',
    }, 'es')).toBe('B1 (X) · V · con fecha 2026-09-01 · 1.00 MXN · como B2');
    const json = JSON.parse((await run('--json')).out) as { rows: Array<{ check: string; bills: Array<Record<string, string>> }> };
    expect(json.rows.find((x) => x.check === 'duplicate-bill')?.bills[0]).toMatchObject({ bill_id: '00000000-0953-4000-8000-000000000001', match: 'vendor_invoice' });
  });
});
