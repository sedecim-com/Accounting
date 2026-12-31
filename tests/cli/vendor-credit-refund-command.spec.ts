import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Command } from 'commander';
import type { KeyOfTheAct } from '../../src/services/idempotency/idempotency-store.js';

const store = vi.hoisted(() => new Map<string, unknown>());

vi.mock('../../src/ai/context.js', () => ({
  bootstrapTenant: vi.fn(),
  resolveEntity: vi.fn(async () => ({
    entityId: 'ent-1', entityName: 'Entidad de Prueba SA', tenantId: 'ten-1',
    currency: 'MXN', country: 'MX', accountingStandard: 'NIF', taxId: 'EPR010101AB1',
  })),
  listEntities: vi.fn(async () => [{ id: 'ent-1' }]),
}));
vi.mock('../../src/ai/draft-service.js', () => ({ resolveReviewer: vi.fn(async () => ({ userId: 'usr-1' })) }));
vi.mock('../../src/services/ap/vendor-credit-refund.js', () => ({ refundVendorCredit: vi.fn() }));
// The store in memory: a second act under the same key and payload answers with the first one the service recorded.
vi.mock('../../src/services/idempotency/idempotency-store.js', async (o) => ({
  ...(await o<Record<string, unknown>>()),
  mirarLlave: vi.fn(async (_: unknown, act: KeyOfTheAct) => (act.clave ? store.get(act.clave) : undefined)),
}));

import { refundVendorCredit } from '../../src/services/ap/vendor-credit-refund.js';
import { registerVendorCreditCommand } from '../../src/cli/vendor-credit-command.js';
import { resetDeclarations } from '../../src/cli/kernel/risk.js';

// ============================================================
// MNE-001-1251 (#1529) · `vendor-credit refund record`, the leaf. The service is
// mocked: its figures are in the integration spec. This pins that a dry run
// never asks for the write, that a confirmed run asks for it once, and that a
// retry with the same key answers what the first one recorded.
// ============================================================

const plain = { dim: String, bold: String, cyan: String, red: String, green: String, yellow: String };
const service = vi.mocked(refundVendorCredit);

async function refund(args: string[]): Promise<{ out: string; err: string; errors: unknown[] }> {
  const errors: unknown[] = [];
  let out = '';
  let err = '';
  resetDeclarations();
  const p = new Command('mnemosine').exitOverride();
  registerVendorCreditCommand(p, { palette: plain, shutdown: () => undefined, reportError: (e: unknown) => { errors.push(e); }, home: '/tmp/mnemosine-tests-no-home' } as never);
  const spies = [
    vi.spyOn(process.stdout, 'write').mockImplementation((c: unknown) => { out += String(c); return true; }),
    vi.spyOn(process.stderr, 'write').mockImplementation((c: unknown) => { err += String(c); return true; }),
  ];
  try {
    await p.parseAsync(['node', 'mnemosine', 'vendor-credit', 'refund', 'record', 'VCR-2026-00001', '--entity', 'ent-1', ...args]);
  } catch (e) {
    errors.push(e);
  } finally {
    spies.forEach((s) => s.mockRestore());
  }
  return { out, err, errors };
}

beforeEach(() => {
  store.clear();
  service.mockReset();
  service.mockImplementation(async (_e, _n, a, _u, o) => {
    const done = {
    creditNumber: 'VCR-2026-00001', note: 'NOTE-UUID', currency: 'MXN', amount: a.amount ?? '116.00', date: a.date ?? '2026-10-05', entryId: 'je-1', entryNumber: 'JE-2026-00009',
    leftBefore: '116.00', leftAfter: '0.00', bankAccount: { id: 'b1', name: 'Operativa' }, accounts: [{ id: 'a1', code: '1112' }, { id: 'a2', code: '1150' }], warnings: [], dryRun: o?.dryRun === true, repeated: false,
    };
    if (o?.key?.clave && !o.dryRun) store.set(o.key.clave, done);
    return done;
  });
});

describe('vendor-credit refund record', () => {
  it('a dry run rehearses once and says it wrote nothing', async () => {
    const { out, err, errors } = await refund(['--dry-run']);
    expect(errors).toEqual([]);
    expect(service.mock.calls.map((c) => c[4])).toEqual([{ dryRun: true }]);
    expect(out).toContain('116.00 MXN on 2026-10-05');
    expect(err).toContain('Dry run: nothing was written.');
  });

  it('confirmed, it rehearses and writes once, on the day of the rehearsal', async () => {
    const { out, errors } = await refund(['--yes', '--json']);
    expect(errors).toEqual([]);
    // And the amount and the account of the rehearsal.
    expect(service.mock.calls.map((c) => [c[2].amount, c[2].date, c[2].bank, c[4]?.dryRun]))
      .toEqual([[undefined, undefined, undefined, true], ['116.00', '2026-10-05', 'b1', false]]);
    expect((JSON.parse(out) as { rows: unknown[] }).rows[0]).toEqual({
      credit_number: 'VCR-2026-00001', credit_note_uuid: 'NOTE-UUID', refunded: '116.00', currency: 'MXN', date: '2026-10-05', journal_entry: 'JE-2026-00009',
      left_before: '116.00', left_after: '0.00', bank_account: 'Operativa', warnings: [], dry_run: false,
    });
  });

  it('the write takes the accounts of the rehearsal; one that finds the key recorded asks nothing and writes nothing', async () => {
    await refund(['--yes', '--idempotency-key', 'refund-2']);
    expect(service.mock.calls.map((c) => [c[4]?.dryRun, c[4]?.key?.clave, c[4]?.confirmed?.accounts.map((a) => a.id), c[4]?.confirmed?.bankAccount?.id]))
      .toEqual([[true, 'refund-2', undefined, undefined], [false, 'refund-2', ['a1', 'a2'], 'b1']]);
    service.mockClear();
    const recorded = await service('ent-1', 'VCR-2026-00001', {}, 'usr-1');
    service.mockReset();
    service.mockResolvedValueOnce({ ...recorded, repeated: true });
    const late = await refund(['--idempotency-key', 'refund-3']);
    expect(late.errors).toEqual([]);
    expect(service).toHaveBeenCalledTimes(1);
    expect(late.err).toContain('refund-3');
    expect(late.out).toContain('JE-2026-00009');
  });

  it('the text of --bank goes to the service as typed: nothing is resolved between the look at the key and the act', async () => {
    const { errors } = await refund(['--yes', '--bank', 'rativa', '--idempotency-key', 'refund-4']);
    expect(errors).toEqual([]);
    expect(service.mock.calls.map((c) => c[2].bank)).toEqual(['rativa', 'b1']);
  });

  it('a retry with the same key answers the recorded refund and does not reach the service', async () => {
    const args = ['--yes', '--idempotency-key', 'refund-1'];
    const first = await refund(args);
    service.mockReset();
    const again = await refund(args);
    expect([...first.errors, ...again.errors]).toEqual([]);
    expect(service).not.toHaveBeenCalled();
    expect(again.out).toBe(first.out);
    expect(again.err).toContain('JE-2026-00009');
  });
});
