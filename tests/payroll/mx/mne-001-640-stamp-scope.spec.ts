import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

// ============================================================
// THE PAYROLL STAMP: SCOPE IN EVERY STATEMENT, AND A GUARDED WRITE
// (MNE-001-640 · #590)
//
// Invariants 3 and 4 of AGENTS.md on the stamp of a paycheck. Every statement
// the stamp sends on the paycheck's rows carries the tenant and the entity
// inside its SQL; a paycheck already stamped, or one of a run nobody approved,
// is refused before the PAC and nothing is written; and the one UPDATE names
// the state it was read in and checks its count.
//
// The transaction is a double that records every statement with its
// parameters. The PAC is a double too: nothing leaves the process.
// ============================================================

const conn = vi.hoisted(() => ({ client: undefined as unknown }));
vi.mock('../../../src/database/connection.js', () => ({
  query: vi.fn(),
  withTransaction: async (fn: (tx: unknown) => Promise<unknown>) => {
    const tx = conn.client as { query: (sql: string) => Promise<unknown> } & { on: () => void; off: () => void };
    try {
      await tx.query('BEGIN');
      const result = await fn(tx);
      await tx.query('COMMIT');
      return result;
    } catch (error) {
      await tx.query('ROLLBACK');
      throw error;
    }
  },
}));
vi.mock('../../../src/services/integrations/mexico/pac/pac-router.js', () => ({
  pacRouter: { stamp: vi.fn() },
}));
// The UMA the stamp reads to cap SalarioBaseCotApor at 25 UMA (MNE-001-1217): 117.31, in force from 1 February 2026.
vi.mock('../../../src/services/payroll/tax-engine/tax-tables.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/services/payroll/tax-engine/tax-tables.js')>()),
  getTaxParameters: vi.fn(async () => ({ uma_daily: 117.31 })),
}));

import { generateAndStampCfdiNomina } from '../../../src/services/payroll/mx/cfdi-nomina-generator.js';
import { pacRouter } from '../../../src/services/integrations/mexico/pac/pac-router.js';

const mockStamp = pacRouter.stamp as unknown as Mock;
const TENANT = 't-640';
const ENTITY = 'ent-640';

const paycheckRow = {
  cfdi_uuid: null as string | null, cfdi_status: null as string | null, cfdi_stamped_at: null as Date | null,
  paycheck_id: 'pc-1', tenant_id: TENANT, gross_earnings: '100.00', net_pay: '100.00',
  isr_withheld: '0', subsidio_empleo: '0', subsidio_entregado_efectivo: '0',
  imss_employee: '0', infonavit_withheld: '0',
  period_start: '2026-03-02', period_end: '2026-03-08', pay_date: '2026-03-08', tax_year: 2026,
  emp_first: 'Ana', emp_last: 'Prueba', emp_second_last: null, emp_rfc: 'XOJI740919U48', emp_curp: 'XOJI740919MQTDMN01',
  emp_nss: '12345678901', emp_sbc: '400.0000', emp_work_state: 'QUE', emp_number: 'E1', tipo_regimen_sat: '02', tipo_contrato_sat: '01',
  tipo_jornada_sat: '01', riesgo_puesto: '01', puesto: null, hire_date: '2026-01-05',
  entity_tax_id: 'AAA010101AAA', entity_name: 'Empresa',
  entity_tax_regime: '601', entity_postal_code: '06600', entity_imss_registration: 'A1234567890', emp_postal_code: '06600',
  run_id: 'run-1', run_status: 'approved', run_type: 'regular', pay_frequency: 'weekly',
};

interface Sent {
  sql: string;
  params: unknown[];
}

let sent: Sent[];
let row: typeof paycheckRow;
let updateCount: number;

const isControl = (sql: string): boolean => /^(BEGIN|COMMIT|ROLLBACK)/.test(sql);
const updates = (): Sent[] => sent.filter((s) => /^\s*UPDATE\s/i.test(s.sql));

beforeEach(() => {
  sent = [];
  row = { ...paycheckRow };
  updateCount = 1;
  conn.client = {
    on: () => undefined,
    off: () => undefined,
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      sent.push({ sql, params });
      if (/FROM paychecks p/.test(sql)) return { rows: [row], rowCount: 1 };
      if (/^\s*UPDATE paychecks/.test(sql)) return { rows: [], rowCount: updateCount };
      return { rows: [], rowCount: 0 };
    }),
  };
  mockStamp.mockReset();
  mockStamp.mockResolvedValue({
    uuid: '6f1c2d3e-4b5a-4c6d-8e7f-0a1b2c3d4e5f', provider_used: 'test',
    fecha_timbrado: '2026-03-08T10:00:00', no_certificado_sat: '0', simulado: false,
  });
});

const stamp = () =>
  generateAndStampCfdiNomina('pc-1', { tenantId: TENANT, userId: 'u-1' }, { kind: 'entity', tenantId: TENANT, entityId: ENTITY });

describe('the payroll stamp follows invariants 3 and 4', () => {
  it('every statement on the paycheck\'s rows carries the tenant and the entity inside its SQL', async () => {
    await stamp();
    const statements = sent.filter((s) => !isControl(s.sql));
    // The paycheck, its earnings, its deductions and the write of the UUID.
    expect(statements.length).toBeGreaterThanOrEqual(4);
    for (const s of statements) {
      const where = s.sql.replace(/\s+/g, ' ');
      expect(where, where).toMatch(/tenant_id = \$\d/);
      expect(where, where).toMatch(/entity_id = \$\d/);
      expect(s.params, where).toContain(TENANT);
      expect(s.params, where).toContain(ENTITY);
    }
  });

  it('a paycheck already stamped is refused before the PAC, and nothing is written', async () => {
    row.cfdi_status = 'stamped';
    row.cfdi_uuid = '11111111-2222-4333-8444-555555555555';
    row.cfdi_stamped_at = new Date('2026-03-08T10:00:00Z');
    await expect(stamp()).rejects.toMatchObject({ statusCode: 409, messageKey: { key: 'payrun.cfdi.already_stamped' } });
    expect(mockStamp).not.toHaveBeenCalled();
    expect(updates()).toEqual([]);
    expect(sent.at(-1)?.sql).toBe('ROLLBACK');
  });

  it.each(['draft', 'calculating', 'calculated', 'voided'])(
    'a paycheck of a run left %s is refused before the PAC, and nothing is written',
    async (status) => {
      row.run_status = status;
      await expect(stamp()).rejects.toMatchObject({ statusCode: 409, messageKey: { key: 'payrun.cfdi.run_not_approved' } });
      expect(mockStamp).not.toHaveBeenCalled();
      expect(updates()).toEqual([]);
      expect(sent.at(-1)?.sql).toBe('ROLLBACK');
    }
  );

  it('the write names the state it was read in, and a count other than one is refused', async () => {
    updateCount = 0;
    await expect(stamp()).rejects.toMatchObject({ code: 'PAYROLL_CFDI_NOT_RECORDED' });
    const [write] = updates();
    expect(write.sql.replace(/\s+/g, ' ')).toMatch(/cfdi_status IS NULL OR cfdi_status = ANY\(\$\d+::text\[\]\)/);
    expect(sent.at(-1)?.sql).toBe('ROLLBACK');
  });
});
