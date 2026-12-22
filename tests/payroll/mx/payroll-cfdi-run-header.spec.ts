import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import { types } from 'pg';

// MNE-001-277 · TipoNomina, PeriodicidadPago and Antigüedad come from the run,
// the pay schedule and the hire date, not from literals or the surname.

// The generator runs on one transaction since MNE-001-736: its client is this same double.
vi.mock('../../../src/database/connection.js', () => {
  const query = vi.fn();
  return { query, withTransaction: (fn: (tx: unknown) => unknown) => fn({ query, on: vi.fn(), off: vi.fn() }) };
});
vi.mock('../../../src/services/integrations/mexico/pac/pac-router.js', () => ({
  pacRouter: { stamp: vi.fn() },
}));

// The UMA the stamp reads to cap SalarioBaseCotApor at 25 UMA (MNE-001-1217): 117.31, in force from 1 February 2026.
vi.mock('../../../src/services/payroll/tax-engine/tax-tables.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/services/payroll/tax-engine/tax-tables.js')>()),
  getTaxParameters: vi.fn(async () => ({ uma_daily: 117.31 })),
}));
import {
  generateAndStampCfdiNomina,
  paycheckIsFreeToStamp,
  payrollTypeForRunType,
  paymentPeriodicityFor,
  seniorityWeeks,
} from '../../../src/services/payroll/mx/cfdi-nomina-generator.js';
import { query } from '../../../src/database/connection.js';
import { ValidationError } from '../../../src/utils/errors.js';
import { pacRouter } from '../../../src/services/integrations/mexico/pac/pac-router.js';

const mockQuery = query as unknown as Mock;
const mockStamp = pacRouter.stamp as unknown as Mock;

/** The rows the double says the paycheck's UPDATE wrote. */
let rowsWritten = 1;

async function xmlFor(over: Record<string, string | Date | null>): Promise<string> {
  mockQuery.mockImplementation(async (sql: string) => {
    if (/FROM paychecks p/.test(sql)) {
      return {
        rows: [{
          cfdi_uuid: null, cfdi_status: null, cfdi_stamped_at: null,
          paycheck_id: 'pc-1', tenant_id: 't-1', gross_earnings: '100.00', net_pay: '100.00',
          isr_withheld: '0', subsidio_empleo: '0', subsidio_entregado_efectivo: '0',
          imss_employee: '0', infonavit_withheld: '0',
          period_start: '2026-03-02', period_end: '2026-03-08', pay_date: '2026-03-08', tax_year: 2026,
          emp_first: 'Ana', emp_last: 'Prueba', emp_second_last: null, emp_rfc: 'XOJI740919U48', emp_curp: 'XOJI740919MQTDMN01',
          emp_nss: '12345678901', emp_sbc: '400.0000', emp_work_state: 'QUE', emp_number: 'E1', tipo_regimen_sat: '02', tipo_contrato_sat: '01',
          tipo_jornada_sat: '01', riesgo_puesto: '01', puesto: null, hire_date: '2026-01-05',
          entity_tax_id: 'AAA010101AAA', entity_name: 'Empresa',
          // The parties' own data (MNE-001-278): without them the stamp is refused.
          entity_tax_regime: '601', entity_postal_code: '06600', entity_imss_registration: 'A1234567895', emp_postal_code: '06600',
          run_id: 'run-1', run_status: 'approved', run_type: 'regular', pay_frequency: 'weekly', ...over,
        }],
      };
    }
    return { rows: [], rowCount: rowsWritten };
  });
  const r = await generateAndStampCfdiNomina(
    'pc-1', { tenantId: 't-1', userId: 'u-1' },
    { kind: 'entity', tenantId: 't-1', entityId: 'ent-1' }
  );
  return r.xml;
}

beforeEach(() => {
  rowsWritten = 1;
  mockQuery.mockReset();
  mockStamp.mockReset();
  mockStamp.mockResolvedValue({
    uuid: 'u', provider_used: 'p', fecha_timbrado: '2026-03-08T10:00:00', no_certificado_sat: '0', simulado: true,
  });
});

describe('payroll CFDI header attributes', () => {
  it('a regular weekly run is O / 02 with seniority in weeks to period end', async () => {
    const doc = await xmlFor({});
    expect(doc).toContain('TipoNomina="O"');
    expect(doc).toContain('PeriodicidadPago="02"');
    // 2026-01-05 .. 2026-03-08 inclusive = 63 days = 9 weeks
    expect(doc).toContain('Antigüedad="P9W"');
  });

  it('an off-cycle run is E / 99 whatever the employee surname says', async () => {
    const doc = await xmlFor({ run_type: 'off_cycle', emp_second_last: 'EXTRAORDINARIA' });
    expect(doc).toContain('TipoNomina="E"');
    expect(doc).toContain('PeriodicidadPago="99"');
  });

  it('a surname of EXTRAORDINARIA no longer makes a regular run extraordinary', async () => {
    const doc = await xmlFor({ emp_second_last: 'EXTRAORDINARIA' });
    expect(doc).toContain('TipoNomina="O"');
  });
});

describe('catalog helpers', () => {
  it('maps run types', () => {
    expect((['regular', 'bonus', 'final', 'off_cycle'] as const).map(payrollTypeForRunType))
      .toEqual(['O', 'E', 'E', 'E']);
  });
  it('refuses a correction run, whose type depends on the corrected run', () => {
    expect(() => payrollTypeForRunType('correction')).toThrow(ValidationError);
  });
  it('refuses an unknown run type with a project error', () => {
    expect(() => payrollTypeForRunType('x' as never)).toThrow(ValidationError);
  });
  it('maps schedule frequencies', () => {
    expect((['weekly', 'biweekly', 'semimonthly', 'quincenal', 'monthly'] as const).map((f) => paymentPeriodicityFor('O', f)))
      .toEqual(['02', '03', '04', '04', '05']);
    expect(() => paymentPeriodicityFor('O', 'x' as never)).toThrow(ValidationError);
  });
  it('seniority counts whole weeks, both days included', () => {
    expect(seniorityWeeks('2026-03-02', '2026-03-08')).toBe('P1W');
    expect(seniorityWeeks('2026-03-01', '2026-03-08')).toBe('P1W');
  });
  it('refuses a hire date after the period end and names both dates', () => {
    expect(() => seniorityWeeks('2026-03-09', '2026-03-08')).toThrow(/2026-03-09.*2026-03-08/);
  });
  it('writes under one week of seniority in days elapsed instead of declaring a full week (#1509)', () => {
    expect(seniorityWeeks('2026-03-06', '2026-03-08')).toBe('P2D');
  });
});

describe('the SELECT that feeds the header', () => {
  it('reads run_type from pay_runs and frequency from the schedule joined through the period', async () => {
    await xmlFor({});
    const sql = mockQuery.mock.calls.map((c) => String(c[0])).find((q) => /FROM paychecks p/.test(q)) ?? '';
    expect(sql).toMatch(/pr\.run_type/);
    expect(sql).toMatch(/ps\.frequency AS pay_frequency/);
    expect(sql).toMatch(/JOIN pay_schedules ps ON ps\.id = pp\.pay_schedule_id/);
  });
});

// MNE-001-720 (#601): the run's status rides in the statement that already
// reads the run, and the refusal costs that one statement.
describe('the run has to be approved before its paycheck is stamped', () => {
  it('a calculated run is refused by key after one statement, before the PAC', async () => {
    await expect(xmlFor({ run_status: 'calculated' })).rejects.toMatchObject({
      statusCode: 409,
      messageKey: {
        key: 'payrun.cfdi.run_not_approved',
        params: { id: 'pc-1', run: 'run-1', status: 'calculated' },
      },
    });
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(mockStamp).not.toHaveBeenCalled();
  });

  it('an approved run costs the four statements and the one stamp it cost before', async () => {
    await xmlFor({});
    expect(mockQuery).toHaveBeenCalledTimes(4);
    expect(mockStamp).toHaveBeenCalledTimes(1);
    const first = String(mockQuery.mock.calls[0][0]);
    expect(first).toMatch(/pr\.status AS run_status/);
  });
});

// MNE-001-736 (#601): the paycheck's own CFDI rides in that same statement,
// which now holds the row, and the write names the state it was read in.
describe('a paycheck that holds a payroll CFDI is not stamped again', () => {
  it('only a stamped CFDI, or a status nobody decided, holds the paycheck', () => {
    expect([null, 'pending', 'failed', 'cancelled'].map(paycheckIsFreeToStamp)).toEqual([true, true, true, true]);
    expect(['stamped', 'stamping', ''].map(paycheckIsFreeToStamp)).toEqual([false, false, false]);
  });

  it('a stamped paycheck is refused by key after one statement, before the PAC, and names its folio', async () => {
    const stampedAt = new Date('2026-03-09T16:00:00.000Z');
    await expect(
      xmlFor({ cfdi_status: 'stamped', cfdi_uuid: 'folio-1', cfdi_stamped_at: stampedAt })
    ).rejects.toMatchObject({
      statusCode: 409,
      messageKey: {
        key: 'payrun.cfdi.already_stamped',
        params: { id: 'pc-1', uuid: 'folio-1', status: 'stamped', stamped_at: '2026-03-09T16:00:00.000Z' },
      },
    });
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(mockStamp).not.toHaveBeenCalled();
  });

  it('the run is asked first: a stamped paycheck of an unapproved run answers for the run', async () => {
    await expect(xmlFor({ run_status: 'calculated', cfdi_status: 'stamped' })).rejects.toMatchObject({
      messageKey: { key: 'payrun.cfdi.run_not_approved' },
    });
  });

  it('the read holds the paycheck row, and the write carries the scope and the state it was read in', async () => {
    await xmlFor({});
    const [read, , , write] = mockQuery.mock.calls as Array<[string, unknown[]]>;
    expect(read[0]).toMatch(/FOR NO KEY UPDATE OF p/);
    expect(read[0]).toMatch(/p\.cfdi_uuid, p\.cfdi_status, p\.cfdi_stamped_at/);
    expect(write[0]).toMatch(/UPDATE paychecks SET cfdi_uuid = \$1/);
    expect(write[0]).toMatch(/WHERE id = \$4 AND tenant_id = \$5/);
    expect(write[0]).toMatch(/cfdi_status IS NULL OR cfdi_status = ANY\(\$6::text\[\]\)/);
    expect(write[0]).toMatch(/e\.entity_id = \$7::uuid/);
    expect(write[1]).toEqual(['u', 'failed', 'p', 'pc-1', 't-1', ['pending', 'cancelled', 'failed'], 'ent-1']);
  });

  it('a folio the write did not record is named by the error, with its PAC', async () => {
    rowsWritten = 0;
    await expect(xmlFor({})).rejects.toMatchObject({
      statusCode: 500,
      code: 'PAYROLL_CFDI_NOT_RECORDED',
      messageKey: { key: 'payrun.cfdi.stamped_not_recorded', params: { id: 'pc-1', uuid: 'u', provider: 'p' } },
    });
    expect(mockStamp).toHaveBeenCalledTimes(1);
  });
});

// MNE-001-735 (#601): the specs above hand the generator a row of strings. The
// driver does not: it parses a DATE column (oid 1082) into a `Date` at the
// process's local midnight. These rows are built by that same parser.
//
// By hand: 2026-08-01 to 2026-08-15 is 15 days with both counted. From
// 2025-03-09 to 2026-03-09 is 365 days and to 2026-08-15 is 159 more
// (22 + 30 + 31 + 30 + 31 + 15): 525 with both counted, 75 weeks exactly, so a
// day lost at either end would read P74W.
describe('the dates of a row as the driver reads it', () => {
  const zoneBefore = process.env.TZ;
  const asTheDriverReads = types.getTypeParser(types.builtins.DATE) as (day: string) => Date;
  const rowOfDates = () => ({
    period_start: asTheDriverReads('2026-08-01'),
    period_end: asTheDriverReads('2026-08-15'),
    pay_date: asTheDriverReads('2026-08-14'),
    hire_date: asTheDriverReads('2025-03-09'),
  });

  afterEach(() => {
    if (zoneBefore === undefined) delete process.env.TZ;
    else process.env.TZ = zoneBefore;
  });

  // The side of Greenwich: 0 on it, 1 west of it, -1 east of it.
  it.each([
    ['UTC', 0],
    ['America/Mexico_City', 1],
    ['Asia/Tokyo', -1],
  ])('in %s the XML carries the stored days in the formats of the two schemas', async (zone, side) => {
    process.env.TZ = zone;
    const row = rowOfDates();
    expect(row.pay_date).toBeInstanceOf(Date);
    expect(Math.sign(row.pay_date.getTimezoneOffset())).toBe(side);

    const doc = await xmlFor({ emp_number: 'N-735', pay_frequency: 'quincenal', ...row });
    expect(doc).toContain(' Folio="NOM-N-735-2026-08-14"');
    expect(doc).toMatch(/ Fecha="\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d"/);
    expect(doc).toContain(' FechaPago="2026-08-14" FechaInicialPago="2026-08-01" FechaFinalPago="2026-08-15"');
    expect(doc).toContain(' FechaInicioRelLaboral="2025-03-09"');
    expect(doc).toContain(' NumDiasPagados="15"');
    expect(doc).toContain(' Antigüedad="P75W"');
    expect(mockStamp.mock.calls[0][0]).toBe(doc);
  });

  it('a value that is not a calendar day is refused before the PAC is called', async () => {
    await expect(xmlFor({ pay_date: 'Fri Aug 14 2026' })).rejects.toThrow(ValidationError);
    expect(mockStamp).not.toHaveBeenCalled();
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });
});
