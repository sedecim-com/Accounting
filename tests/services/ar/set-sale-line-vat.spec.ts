import { describe, it, expect, vi, beforeEach } from 'vitest';
import { setSaleLineVat } from '../../../src/services/ar/sale-line-vat.js';

// ============================================================
// MNE-001-1306 (#1534) · WHAT AN ISSUED LINE CANNOT BE STATED ON
//
// The refusals that need a CFDI, a foreign entity or a race. The rest run
// against Postgres in tests/integration/mne-001-1306-unstated-sale-regime.int.spec.ts.
// ============================================================

const h = vi.hoisted(() => ({ client: { query: vi.fn() }, sources: vi.fn(), treatment: vi.fn(), audit: vi.fn() }));
vi.mock('../../../src/database/connection.js', () => ({ withTransaction: (fn: (c: unknown) => unknown) => fn(h.client) }));
vi.mock('../../../src/services/fiscal/sale-sources.js', () => ({ saleSources: h.sources, treatmentOfSales: h.treatment }));
vi.mock('../../../src/services/audit/audit-log.js', () => ({ registrarAuditoria: h.audit, tenantDe: async () => 'tenant' }));

let country = 'MX';
let updated = 1;
let receipts: Array<{ id: string; factor: string; rate: string | null }> = [];
let receiptsUpdated = 1;
const LINE = { id: 'line', invoice_number: 'INV-1', status: 'sent', stamped: null, tipo_factor: null, tax_code: null, tax_rate: null, tax_amount: '0.0000' };
let line: Record<string, unknown> = LINE;

beforeEach(() => {
  country = 'MX';
  updated = 1;
  line = LINE;
  receipts = [];
  receiptsUpdated = 1;
  h.treatment.mockReset().mockResolvedValue({ treatment: 'exempt', unstated: [] });
  h.audit.mockReset();
  h.sources.mockReset().mockResolvedValue(new Map([['invoice', { fromCfdi: false }]]));
  h.client.query.mockReset().mockImplementation(async (sql: string) => {
    if (/incorporation_country/.test(sql)) return { rows: [{ incorporation_country: country, accounting_standard: country === 'MX' ? 'mx_nif' : 'us_gaap' }] };
    if (/FOR UPDATE OF il/.test(sql)) return { rows: [line] };
    if (/^\s*UPDATE invoice_lines/.test(sql)) return { rows: [], rowCount: updated };
    if (/FROM customer_payments/.test(sql)) return { rows: receipts };
    if (/^\s*UPDATE customer_payments/.test(sql)) return { rows: [], rowCount: receiptsUpdated };
    throw new Error(`unexpected statement: ${sql}`);
  });
});

const set = (regime = 'exento') => setSaleLineVat({ entityId: 'entity', userId: 'user' }, 'invoice', 1, regime, 'why');
const refusal = async (p: Promise<unknown>): Promise<string> => {
  const e = await p.then(() => null, (x: unknown) => x as { messageKey?: { key: string }; message: string });
  expect(h.audit).not.toHaveBeenCalled();
  return e?.messageKey?.key ?? e?.message ?? 'no refusal';
};

describe('setSaleLineVat', () => {
  it('states it and audits old and new', async () => {
    await expect(set()).resolves.toEqual({ invoiceNumber: 'INV-1', line: 1, before: null, after: 'exento' });
    expect(h.audit.mock.calls[0][1]).toMatchObject({ reason: 'why', newValues: { tipo_factor: 'exento', tax_rate: null } });
  });

  it('a line marked exempt before the column says so as what it was', async () => {
    line = { ...LINE, tax_code: 'exento' };
    await expect(set('0')).resolves.toMatchObject({ before: 'exento', after: '0' });
  });

  it('refuses a sale whose CFDI the books hold', async () => {
    h.sources.mockResolvedValue(new Map([['invoice', { fromCfdi: true }]]));
    expect(await refusal(set())).toBe('error.VALIDATION_ERROR.invoice.line_vat_from_cfdi');
  });

  it('refuses an entity without Mexican books', async () => {
    country = 'US';
    expect(await refusal(set())).toBe('error.VALIDATION_ERROR.invoice.vat_regime_not_mexican');
  });

  it('under a stamped CFDI, states a line that never said it, and changes none that did', async () => {
    line = { ...LINE, stamped: true };
    await expect(set()).resolves.toMatchObject({ after: 'exento' });
    h.audit.mockReset();
    line = { ...LINE, stamped: true, tipo_factor: 'no_objeto' };
    expect(await refusal(set())).toBe('error.VALIDATION_ERROR.invoice.line_vat_stamped');
  });

  it('writes no audit row when the line changed under it', async () => {
    updated = 0;
    expect(await refusal(set())).toContain('changed while it was being set');
  });

  describe('the excess a receipt took from the sale (MNE-001-1380)', () => {
    const touched = () => h.client.query.mock.calls.some((c) => /customer_payments/.test(String(c[0])));

    it('follows it, with its own audit row', async () => {
      receipts = [{ id: 'receipt', factor: 'tasa', rate: '0.0000' }];
      await set();
      expect(h.audit.mock.calls[1][1]).toMatchObject({
        entityType: 'customer_payments', entityId: 'receipt', reason: 'why',
        oldValues: { advance_factor_type: 'tasa' }, newValues: { advance_factor_type: 'exento', advance_tax_rate: null },
      });
    });

    it('is left alone while another line has not said its regime, or one carries VAT', async () => {
      h.treatment.mockResolvedValueOnce({ treatment: '0', unstated: [{ invoiceId: 'invoice', lines: [2] }] });
      await set();
      h.treatment.mockResolvedValueOnce({ treatment: '16', unstated: [] });
      await set();
      expect(touched()).toBe(false);
    });

    it('stops everything when the receipt changed under it', async () => {
      receipts = [{ id: 'receipt', factor: 'tasa', rate: '0.0000' }];
      receiptsUpdated = 0;
      await expect(set()).rejects.toThrow(/Receipt receipt changed/);
    });
  });
});
