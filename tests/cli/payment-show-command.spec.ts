import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';

// ============================================================
// MNE-001-744 (#1408) · `payment show`: a read-only leaf over the vendor
// payment's detail. The service is mocked; its SQL runs in
// tests/integration/mne-001-744-payment-show.int.spec.ts.
// ============================================================

vi.mock('../../src/ai/context.js', () => ({ bootstrapTenant: vi.fn() }));
vi.mock('../../src/cli/kernel/entity-context.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  resolveActiveEntity: vi.fn(async () => ({ ctx: { tenantId: 't1', entityId: 'e1' } })),
}));
vi.mock('../../src/services/payments/vendor-payment-detail.js', () => ({ getVendorPayment: vi.fn() }));

import { registerPaymentCommands } from '../../src/cli/payment-command.js';
import { resetDeclarations, riskOf } from '../../src/cli/kernel/risk.js';
import { exitCodeFor } from '../../src/cli/kernel/index.js';
import { resetLanguage, setLanguage } from '../../src/i18n/index.js';
import { getVendorPayment } from '../../src/services/payments/vendor-payment-detail.js';
import { NotFoundError } from '../../src/utils/errors.js';

const pass = (s: string) => s;
const palette = { dim: pass, bold: pass, cyan: pass, red: pass, green: pass, yellow: pass };

const PAYMENT = {
  id: 'vp-1', payment_number: 'VPMT-2026-00019', vendor_name: 'Papeleria Sintetica', status: 'completed',
  payment_date: '2026-03-20', payment_amount: '2320.00', currency_code: 'MXN', payment_method: 'spei',
  reference_number: 'SPEI-744', check_number: null, bank_account: 'Operativa', check_cleared_date: null, check_cleared_tx_id: null,
  journal_entry_number: 'JE-2026-00042', reversed_on: null,
  applications: [
    { bill_number: 'BILL-2026-00007', applied_on: '2026-04-10', amount_applied: '1160.00', discount_amount: '0.00', vat_withheld_parked: '0.00', live: true, unapplied_on: null, unapply_reason: null },
    { bill_number: 'BILL-2026-00011', applied_on: '2026-05-10', amount_applied: '1160.00', discount_amount: '0.00', vat_withheld_parked: null, live: false, unapplied_on: '2026-06-02', unapply_reason: 'wrong bill' },
  ],
  withholdings: [{ bill_number: 'BILL-2026-00007', account_code: '2141', account_name: 'ISR Retenido', amount: '100.00', currency_code: 'MXN' }],
  withholdings_not_located: [] as string[],
  refunds: [] as { entry_number: string; date: string; amount: string; reversed_on: string | null }[],
};

let out = '';
let err = '';
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getVendorPayment).mockResolvedValue(PAYMENT);
  out = '';
  err = '';
  vi.spyOn(process.stdout, 'write').mockImplementation((c: unknown) => { out += String(c); return true; });
  vi.spyOn(process.stderr, 'write').mockImplementation((c: unknown) => { err += String(c); return true; });
});
afterEach(() => {
  vi.restoreAllMocks();
  resetLanguage();
});

async function run(argv: string[]) {
  resetDeclarations();
  const state: { code?: number; error?: unknown; cli: Command } = { cli: new Command('mnemosine').exitOverride() };
  registerPaymentCommands(state.cli, {
    palette, home: '/tmp/mnemosine-tests-no-home',
    shutdown: (c: number) => { state.code = c; }, reportError: (e: unknown) => { state.error = e; },
  });
  await state.cli.parseAsync(['node', 'mnemosine', ...argv, '-e', 'e1']);
  return state;
}
const leaf = (cli: Command) =>
  cli.commands.find((c) => c.name() === 'payment')?.commands.find((c) => c.name() === 'show') as Command;

describe('payment show (MNE-001-744)', () => {
  it('declares a read, which an agent may run, and says where it runs', async () => {
    const { cli } = await run(['payment', 'show', 'VPMT-2026-00019', '--json']);
    expect(riskOf(leaf(cli))).toMatchObject({ risk: 'lectura', agent: true, remote: 'server' });
    expect(leaf(cli).aliases()).toEqual(['ver']);
  });

  it('--json gives one object, read within the entity, with the day of each application', async () => {
    const s = await run(['payment', 'show', 'VPMT-2026-00019', '--json']);
    expect([s.code, s.error]).toEqual([0, undefined]);
    expect(vi.mocked(getVendorPayment).mock.calls).toEqual([['e1', 'VPMT-2026-00019']]);
    expect((JSON.parse(out) as { rows: unknown[] }).rows).toEqual([PAYMENT]);
  });

  it('-q prints the number alone', async () => {
    await run(['pago', 'ver', 'VPMT-2026-00019', '-q']);
    expect(out).toBe('VPMT-2026-00019\n');
  });

  it('the terminal prints the reference, the entry, both applications and the withholdings of the bills', async () => {
    await run(['payment', 'show', 'VPMT-2026-00019']);
    expect(out).toMatch(/Reference\s+SPEI-744\n/);
    expect(out).toMatch(/Bank account\s+Operativa\n/);
    expect(out).toMatch(/Ledger entry\s+JE-2026-00042\n/);
    expect(out).not.toMatch(/cheque/i);
    expect(out).toContain('Applications (2)');
    expect(out).toMatch(/BILL-2026-00007.*2026-04-10.*1160\.00.*yes/);
    expect(out).toMatch(/BILL-2026-00011.*2026-05-10.*1160\.00.*no.*2026-06-02.*wrong bill/);
    expect(out).toContain('Withheld on the bills it pays (1)');
    expect(out).toMatch(/BILL-2026-00007.*2141.*100\.00.*MXN/);
    expect(err).toContain('The entry of each bill credits its withholdings whole');
  });

  it('a balance of a credit note lists the money given back, and the day a refund was undone', async () => {
    vi.mocked(getVendorPayment).mockResolvedValue({
      ...PAYMENT, payment_number: 'VCR-2026-00001', applications: [], withholdings: [],
      refunds: [
        { entry_number: 'JE-2026-00050', date: '2026-10-05', amount: '116.00', reversed_on: '2026-10-15' },
        { entry_number: 'JE-2026-00052', date: '2026-10-15', amount: '50.00', reversed_on: null },
      ],
    });
    await run(['payment', 'show', 'VCR-2026-00001']);
    expect(out).toContain('Given back 116.00 on 2026-10-05 (JE-2026-00050), undone on 2026-10-15\n');
    expect(out).toContain('Given back 50.00 on 2026-10-15 (JE-2026-00052)\n');
  });

  it('a cheque says its number and its cashing, and a reversed payment its day', async () => {
    vi.mocked(getVendorPayment).mockResolvedValue({
      ...PAYMENT, payment_method: 'check', check_number: '000123', check_cleared_date: '2026-03-24', check_cleared_tx_id: 'tx-9',
      status: 'reversed', reversed_on: '2026-04-01', applications: [], withholdings: [],
    });
    await run(['payment', 'show', 'VPMT-2026-00019']);
    expect(out).toMatch(/Number of the cheque\s+000123\n/);
    expect(out).toMatch(/Cheque cashed\s+2026-03-24 · bank transaction tx-9\n/);
    expect(out).toMatch(/Reversed\s+2026-04-01\n/);
    expect(out).toContain('Applications (0)');
    expect(out).not.toContain('Withheld on the bills');
  });

  it('a bill whose withholding is not on today’s accounts is named, in both languages', async () => {
    vi.mocked(getVendorPayment).mockResolvedValue({ ...PAYMENT, withholdings: [], withholdings_not_located: ['BILL-2026-00011'] });
    await run(['payment', 'show', 'VPMT-2026-00019']);
    expect(err).toContain('The CFDI of BILL-2026-00011 withheld tax');
    setLanguage('es');
    out = '';
    err = '';
    await run(['payment', 'show', 'VPMT-2026-00019']);
    expect(err).toContain('El CFDI de BILL-2026-00011 trae retención');
    expect(out).toMatch(/Referencia\s+SPEI-744\n/);
    expect(out).toContain('Aplicaciones (2)');
  });

  it('a payment that is not of the entity exits 3', async () => {
    const missing = new NotFoundError('Vendor payment', 'VPMT-2026-99999');
    vi.mocked(getVendorPayment).mockRejectedValue(missing);
    const s = await run(['payment', 'show', 'VPMT-2026-99999']);
    expect([s.code, s.error, out]).toEqual([exitCodeFor(missing), missing, '']);
    expect(s.code).toBe(3);
  });
});
