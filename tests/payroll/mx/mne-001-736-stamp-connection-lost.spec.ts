import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { EventEmitter } from 'node:events';

// ============================================================
// A CONNECTION LOST AFTER THE PAC ANSWERED IS HEARD, AND THE ERROR NAMES THE
// ISSUED_UUID (MNE-001-736 · #601)
//
// develop's CI saw `Connection terminated unexpectedly` as an unhandled error
// of the integration spec: the PAC double terminated the stamp's session and
// returned, and `pg` learnt of it only after the PAC call, when the listener
// had already been taken off. With nobody listening, an `error` event of an
// EventEmitter throws; in `pg` it comes from a socket callback, so it ends the
// process and the folio the PAC issued is never said.
//
// The order is the one measured against Postgres 16 with pg 8.23.1, one
// session terminated by another (pg_terminate_backend):
//   - terminated while a statement runs, or while idle and then sent one: the
//     statement is rejected with the FATAL `terminating connection due to
//     administrator command`, and no `error` event has been emitted yet;
//   - the next statement (the ROLLBACK) triggers the `error` event
//     (`read ECONNRESET` or `Connection terminated unexpectedly`), and only
//     then is it rejected.
// The double plays those steps in that order, with no timers: `lose()` emits
// the event as the driver does and records it when nobody heard it.
//
// `withTransaction` is the double of src/database/connection.ts: the same
// BEGIN, COMMIT, ROLLBACK and release, on a client that is an EventEmitter.
// ============================================================

const conn = vi.hoisted(() => ({ client: undefined as unknown }));
vi.mock('../../../src/database/connection.js', () => ({
  query: vi.fn(),
  withTransaction: async (fn: (tx: unknown) => Promise<unknown>) => {
    const tx = conn.client as { query: (sql: string) => Promise<unknown>; release: () => void };
    try {
      await tx.query('BEGIN');
      const result = await fn(tx);
      await tx.query('COMMIT');
      return result;
    } catch (error) {
      await tx.query('ROLLBACK');
      throw error;
    } finally {
      tx.release();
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
const ISSUED_UUID = '6f1c2d3e-4b5a-4c6d-8e7f-0a1b2c3d4e5f';

const paycheckRow = {
  cfdi_uuid: null, cfdi_status: null, cfdi_stamped_at: null,
  paycheck_id: 'pc-1', tenant_id: 't-1', gross_earnings: '100.00', net_pay: '100.00',
  isr_withheld: '0', subsidio_empleo: '0', subsidio_entregado_efectivo: '0',
  imss_employee: '0', infonavit_withheld: '0',
  period_start: '2026-03-02', period_end: '2026-03-08', pay_date: '2026-03-08', tax_year: 2026,
  emp_first: 'Ana', emp_last: 'Prueba', emp_second_last: null, emp_rfc: 'XOJI740919U48', emp_curp: 'XOJI740919MQTDMN01',
  emp_nss: '12345678901', emp_sbc: '400.0000', emp_work_state: 'QUE', emp_number: 'E1', tipo_regimen_sat: '02', tipo_contrato_sat: '01',
  tipo_jornada_sat: '01', riesgo_puesto: '01', puesto: null, hire_date: '2026-01-05',
  entity_tax_id: 'AAA010101AAA', entity_name: 'Empresa',
  entity_tax_regime: '601', entity_postal_code: '06600', entity_imss_registration: 'A1234567895', emp_postal_code: '06600',
  run_id: 'run-1', run_status: 'approved', run_type: 'regular', pay_frequency: 'weekly',
};

type Step = 'BEGIN' | 'SELECT' | 'UPDATE' | 'COMMIT' | 'ROLLBACK' | 'OTHER';
const stepOf = (sql: string): Step =>
  /^BEGIN/.test(sql) ? 'BEGIN'
  : /^COMMIT/.test(sql) ? 'COMMIT'
  : /^ROLLBACK/.test(sql) ? 'ROLLBACK'
  : /FROM paychecks p/.test(sql) ? 'SELECT'
  : /^\s*UPDATE paychecks/.test(sql) ? 'UPDATE'
  : 'OTHER';

/** A pooled client: an EventEmitter whose statements the test answers. */
class FakeClient extends EventEmitter {
  /** `error` events the driver emitted with nobody listening. */
  readonly unheard: Error[] = [];
  released = 0;
  answers: Partial<Record<Step, () => Promise<unknown>>> = {};

  query = vi.fn(async (sql: string) => {
    const step = stepOf(sql);
    const answer = this.answers[step];
    if (answer) return answer();
    if (step === 'SELECT') return { rows: [paycheckRow], rowCount: 1 };
    if (step === 'UPDATE') return { rows: [], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  });

  release = (): void => {
    this.released += 1;
  };

  /** What `pg` does on a dead socket: `emit('error')`, which throws when nobody listens. */
  lose(message: string): void {
    const error = new Error(message);
    try {
      this.emit('error', error);
    } catch {
      this.unheard.push(error);
    }
  }
}

/** The FATAL a terminated session answers its statement with. */
const fatal = (): Error =>
  Object.assign(new Error('terminating connection due to administrator command'), { severity: 'FATAL', code: '57P01' });

let tx: FakeClient;
const stamp = () =>
  generateAndStampCfdiNomina('pc-1', { tenantId: 't-1', userId: 'u-1' }, { kind: 'entity', tenantId: 't-1', entityId: 'ent-1' });

const notRecorded = {
  statusCode: 500,
  code: 'PAYROLL_CFDI_NOT_RECORDED',
  messageKey: { key: 'payrun.cfdi.stamped_not_recorded', params: { id: 'pc-1', uuid: ISSUED_UUID, provider: 'test' } },
};

beforeEach(() => {
  tx = new FakeClient();
  conn.client = tx;
  mockStamp.mockReset();
  mockStamp.mockResolvedValue({
    uuid: ISSUED_UUID, provider_used: 'test', fecha_timbrado: '2026-03-08T10:00:00', no_certificado_sat: '0', simulado: false,
  });
});

describe('the stamp hears a connection lost after the PAC answered', () => {
  it('lost while idle between the PAC and the UPDATE: the event is heard and the error names the folio', async () => {
    tx.answers.UPDATE = async () => {
      tx.lose('Connection terminated unexpectedly');
      throw new Error('Client has encountered a connection error and is not queryable');
    };
    tx.answers.ROLLBACK = async () => {
      throw new Error('Client has encountered a connection error and is not queryable');
    };

    await expect(stamp()).rejects.toMatchObject(notRecorded);
    expect(tx.unheard).toEqual([]);
    expect(tx.released).toBe(1);
  });

  it('the UPDATE gets the FATAL first and the event comes on the ROLLBACK, as measured: still heard', async () => {
    tx.answers.UPDATE = async () => {
      throw fatal();
    };
    tx.answers.ROLLBACK = async () => {
      tx.lose('Connection terminated unexpectedly');
      throw new Error('Connection terminated unexpectedly');
    };

    await expect(stamp()).rejects.toMatchObject(notRecorded);
    expect(tx.unheard).toEqual([]);
  });

  it('the COMMIT gets the FATAL after the UPDATE wrote the folio: heard, and the error names the folio', async () => {
    tx.answers.COMMIT = async () => {
      throw fatal();
    };
    tx.answers.ROLLBACK = async () => {
      tx.lose('read ECONNRESET');
      tx.lose('Connection terminated unexpectedly');
      throw new Error('read ECONNRESET');
    };

    await expect(stamp()).rejects.toMatchObject(notRecorded);
    expect(tx.unheard).toEqual([]);
  });

  it('lost while the PAC works, reported twice by the driver: both heard, and the listener stays on the dead client', async () => {
    mockStamp.mockImplementation(async () => {
      tx.lose('terminating connection due to administrator command');
      tx.lose('Connection terminated unexpectedly');
      return { uuid: ISSUED_UUID, provider_used: 'test', fecha_timbrado: '2026-03-08T10:00:00', no_certificado_sat: '0', simulado: false };
    });
    tx.answers.UPDATE = async () => {
      throw new Error('Client has encountered a connection error and is not queryable');
    };
    tx.answers.ROLLBACK = tx.answers.UPDATE;

    await expect(stamp()).rejects.toMatchObject(notRecorded);
    expect(tx.unheard).toEqual([]);
    expect(tx.listenerCount('error')).toBe(1);
  });
});

describe('a healthy connection goes back to the pool with no listener of the stamp', () => {
  it('after a stamp that is written down', async () => {
    const result = await stamp();
    expect(result.cfdi_uuid).toBe(ISSUED_UUID);
    expect(tx.query.mock.calls.map(([sql]) => stepOf(sql)).filter((s) => s !== 'OTHER')).toEqual(['BEGIN', 'SELECT', 'UPDATE', 'COMMIT']);
    expect(tx.listenerCount('error')).toBe(0);
  });

  it('after an UPDATE that touched no row', async () => {
    tx.answers.UPDATE = async () => ({ rows: [], rowCount: 0 });
    await expect(stamp()).rejects.toMatchObject(notRecorded);
    expect(tx.listenerCount('error')).toBe(0);
  });

  it('after a refusal before the PAC', async () => {
    tx.answers.SELECT = async () => ({ rows: [{ ...paycheckRow, cfdi_uuid: 'old', cfdi_status: 'stamped', cfdi_stamped_at: new Date() }], rowCount: 1 });
    await expect(stamp()).rejects.toMatchObject({ statusCode: 409 });
    expect(mockStamp).not.toHaveBeenCalled();
    expect(tx.listenerCount('error')).toBe(0);
  });
});
