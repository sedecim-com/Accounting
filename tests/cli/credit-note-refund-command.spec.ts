import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Command } from 'commander';
import type { conLlave } from '../../src/services/idempotency/idempotency-store.js';

type KeyedAct = Parameters<typeof conLlave>[1];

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
vi.mock('../../src/services/ar/credit-note-service.js', async (o) => ({
  ...(await o<Record<string, unknown>>()), resolveCreditNote: vi.fn(async () => ({ id: 'cn-1', currency_code: 'MXN' })),
}));
vi.mock('../../src/services/ar/credit-note-refund.js', () => ({ refundCreditNote: vi.fn() }));
// The store in memory: a second act under the same key and payload answers with the first one.
vi.mock('../../src/services/idempotency/idempotency-store.js', async (o) => ({
  ...(await o<Record<string, unknown>>()),
  mirarLlave: vi.fn(async (_: unknown, act: KeyedAct) => (act.clave ? store.get(act.clave) : undefined)),
  conLlave: vi.fn(async (_: unknown, act: KeyedAct, fn: () => Promise<unknown>) => {
    const result = await fn();
    if (act.clave) store.set(act.clave, result);
    return { repetido: false, resultado: result };
  }),
}));

import { refundCreditNote } from '../../src/services/ar/credit-note-refund.js';
import { registerCreditNoteCommand } from '../../src/cli/credit-note-command.js';
import { resetDeclarations } from '../../src/cli/kernel/risk.js';

// ============================================================
// MNE-001-1308 (#1782) · `credit-note refund record`, the leaf. The service is
// mocked: its figures are in the integration spec. This pins that a dry run
// never asks for the write, that a confirmed run asks for it once, and that a
// retry with the same key answers what the first one recorded.
// ============================================================

const plain = { dim: String, bold: String, cyan: String, red: String, green: String, yellow: String };
const service = vi.mocked(refundCreditNote);

async function refund(args: string[]): Promise<{ out: string; err: string; errors: unknown[] }> {
  const errors: unknown[] = [];
  let out = '';
  let err = '';
  resetDeclarations();
  const p = new Command('mnemosine').exitOverride();
  registerCreditNoteCommand(p, { palette: plain, shutdown: () => undefined, reportError: (e: unknown) => { errors.push(e); }, home: '/tmp/mnemosine-tests-no-home' } as never);
  const spies = [
    vi.spyOn(process.stdout, 'write').mockImplementation((c: unknown) => { out += String(c); return true; }),
    vi.spyOn(process.stderr, 'write').mockImplementation((c: unknown) => { err += String(c); return true; }),
  ];
  try {
    await p.parseAsync(['node', 'mnemosine', 'credit-note', 'refund', 'record', 'CN-2026-00007', '--entity', 'ent-1', ...args]);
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
  service.mockImplementation(async (_e, _n, a, _u, o) => ({
    creditNoteNumber: 'CN-2026-00007', amount: a.amount ?? '232.00', date: a.date ?? '2026-09-15', entryId: 'je-1', entryNumber: 'JE-2026-00009',
    availableBefore: '232.00', availableAfter: '0.00', bankAccount: { id: 'b1', name: 'Operativa' }, accounts: [{ id: 'a1', code: '1121' }, { id: 'a2', code: '1112' }], warnings: [], dryRun: o?.dryRun === true,
  }));
});

describe('credit-note refund record', () => {
  it('a dry run rehearses once and says it wrote nothing', async () => {
    const { out, err, errors } = await refund(['--dry-run']);
    expect(errors).toEqual([]);
    expect(service.mock.calls.map((c) => c[4])).toEqual([{ dryRun: true }]);
    expect(out).toContain('232.00 MXN on 2026-09-15');
    expect(err).toContain('Dry run: nothing was written.');
  });

  it('confirmed, it rehearses and writes once, on the day of the rehearsal', async () => {
    const { out, errors } = await refund(['--yes', '--json']);
    expect(errors).toEqual([]);
    // And through the account of the rehearsal (MNE-001-1332), which it takes with the accounts of its entry (MNE-001-1251).
    expect(service.mock.calls.map((c) => [c[2].date, c[2].bankAccountId, c[4]?.dryRun, c[4]?.confirmed?.accounts.map((a) => a.id), c[4]?.confirmed?.bankAccount?.id]))
      .toEqual([[undefined, null, true, undefined, undefined], ['2026-09-15', 'b1', false, ['a1', 'a2'], 'b1']]);
    expect((JSON.parse(out) as { rows: unknown[] }).rows[0]).toEqual({
      credit_note_number: 'CN-2026-00007', refunded: '232.00', date: '2026-09-15', journal_entry: 'JE-2026-00009',
      available_before: '232.00', available_after: '0.00', bank_account: 'Operativa', warnings: [], dry_run: false,
    });
  });

  it('a retry with the same key answers the recorded refund and does not reach the service', async () => {
    const args = ['--yes', '--idempotency-key', 'refund-7'];
    const first = await refund(args);
    service.mockReset();
    const again = await refund(args);
    expect([...first.errors, ...again.errors]).toEqual([]);
    expect(service).not.toHaveBeenCalled();
    expect(again.out).toBe(first.out);
    expect(again.err).toContain('JE-2026-00009');
  });
});
