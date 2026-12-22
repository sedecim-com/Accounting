import { describe, it, expect, vi } from 'vitest';
import Decimal from 'decimal.js';

// MNE-001-621: the VAT a fee still has parked in 1135 is read through
// report-service. The real reader runs (its SQL reaches the fake client
// below), wrapped in a spy so a test can say which layer was asked, with what,
// and on which connection. The transaction, the release entry, the bank
// account lookup, the tenant and the cash-basis flag are faked: what is tested
// is what the release reads. The pure breakdowns below use none of them.
vi.mock('../../../src/database/connection.js', () => ({
  query: vi.fn(),
  withTransaction: vi.fn(),
  currentTenant: vi.fn(() => 'ten-1'),
}));
vi.mock('../../../src/services/reporting/report-service.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../src/services/reporting/report-service.js')>();
  return { ...real, queryFeeVatParked: vi.fn(real.queryFeeVatParked) };
});
vi.mock('../../../src/services/accounting/posting.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../src/services/accounting/posting.js')>();
  return { ...real, createJournalEntry: vi.fn(), attestEntryAsync: vi.fn() };
});
vi.mock('../../../src/services/accounting/iva-cash-basis.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../src/services/accounting/iva-cash-basis.js')>();
  return { ...real, entityUsesCashBasisIva: vi.fn(async () => true) };
});
vi.mock('../../../src/services/banking/bank-statement-service.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../src/services/banking/bank-statement-service.js')>();
  return { ...real, resolverCuentaBancaria: vi.fn(async () => ({ id: 'bank-1', account_name: 'Cuenta de cheques' })) };
});
vi.mock('../../../src/services/audit/audit-log.js', () => ({
  registrarAuditoria: vi.fn(async () => undefined),
  tenantDe: vi.fn(async () => 'ten-1'),
}));

import {
  contabilizarComisiones,
  desglosarComision,
  desglosarComisionConIvaDeclarado,
  desglosarInteres,
  desglosarInteresConRetencionDeclarada,
  ORIGEN_COMISION,
  ORIGEN_INTERES,
  ORIGEN_COBRO_DE_CHEQUE,
  FEE_VAT_RELEASE_SOURCE,
  ORIGENES_DE_TESORERIA,
  CUSTOMER_CHECK_CASHING_SOURCE,
} from '../../../src/services/banking/treasury-posting.js';
import { ValidationError } from '../../../src/utils/errors.js';
import { query, withTransaction } from '../../../src/database/connection.js';
import { createJournalEntry } from '../../../src/services/accounting/posting.js';
import { queryFeeVatParked } from '../../../src/services/reporting/report-service.js';
import type pg from 'pg';

/**
 * LA ARITMÉTICA DE LOS TRES ASIENTOS, SIN POSTGRES DETRÁS.
 *
 * Es la misma razón por la que `reconciliation-math.ts` no toca la base: cada
 * caso de aquí —el IVA calculado sobre una base que ya lo incluía, el residuo
 * de un diezmilésimo que descuadra el asiento, el interés reconocido por el
 * neto— habría necesitado sembrar una entidad, una cuenta, un extracto y un
 * periodo para preguntar algo que es una división.
 *
 * Y son los errores que CUADRAN. Un asiento con la base y el IVA cambiados de
 * sitio balancea igual de bien que el correcto, y `validateJournalEntry` no
 * tiene cómo notarlo: la única prueba que los caza es ésta.
 */

describe('desglosarComision · el IVA que el banco no desglosa', () => {
  it('despeja la base dividiendo, no multiplicando el total por la tasa', () => {
    const d = desglosarComision('116.00', '0.16');
    expect(d.base).toBe('100.0000');
    expect(d.iva).toBe('16.0000');
    expect(d.total).toBe('116.0000');
  });

  it('NO calcula el IVA como total × tasa, que es el error clásico de esta cuenta', () => {
    // 250 × 0.16 = 40.00 sería el IVA sobre una base que ya incluye IVA.
    const d = desglosarComision('250.00', '0.16');
    expect(d.iva).not.toBe('40.0000');
    // MNE-001-862: 250 / 1.16 = 215.5172… is 215.52 to the cent, and the IVA is the rest.
    expect(d.iva).toBe('34.4800');
    expect(d.base).toBe('215.5200');
  });

  it('MNE-001-862: the base is rounded half-up to the cent and the IVA is the rest, by hand', () => {
    // 100.00 / 1.16 = 86.2068… → 86.21 · 333.33 / 1.16 = 287.3534… → 287.35 · 1.00 / 1.16 = 0.8620… → 0.86
    expect(desglosarComision('100.00', '0.16')).toEqual({ base: '86.2100', iva: '13.7900', total: '100.0000' });
    expect(desglosarComision('333.33', '0.16')).toEqual({ base: '287.3500', iva: '45.9800', total: '333.3300' });
    expect(desglosarComision('1.00', '0.16')).toEqual({ base: '0.8600', iva: '0.1400', total: '1.0000' });
  });

  it('MNE-001-862: the minor unit is the currency\'s: a yen fee splits in whole yen', () => {
    // 1160 / 1.10 = 1054.54… → 1055, and 105 of tax
    expect(desglosarComision('1160', '0.10', 0)).toEqual({ base: '1055.0000', iva: '105.0000', total: '1160.0000' });
  });

  it('MNE-001-862: a charge or a declared tax finer than the minor unit is refused, never cut to fit', () => {
    expect(() => desglosarComision('19.7520', '0.16')).toThrow(/finer than the minor unit/);
    expect(() => desglosarComisionConIvaDeclarado('348.00', '48.0170')).toThrow(/48\.0170 is finer/);
    expect(() => desglosarInteres('0.1250', '0')).toThrow(/finer than the minor unit/);
    expect(() => desglosarInteresConRetencionDeclarada('850.00', '150.005')).toThrow(/finer than the minor unit/);
    // Three decimals are a dinar's own minor unit.
    expect(desglosarComisionConIvaDeclarado('19.752', '0', 3).base).toBe('19.7520');
  });

  it('base + IVA da el total EXACTO, sin el diezmilésimo que descuadraría el asiento', () => {
    // `validateJournalEntry` exige igualdad exacta contra el abono a banco: si
    // los dos cargos se redondearan por separado, este caso dejaría 0.0001 de
    // residuo y el asiento entero se caería en el INSERT.
    for (const cargo of ['250.00', '333.33', '19.75', '0.03', '1234.56', '87.65']) {
      const d = desglosarComision(cargo, '0.16');
      expect(new Decimal(d.base).plus(d.iva).toFixed(4)).toBe(new Decimal(cargo).toFixed(4));
      expect(new Decimal(d.base).decimalPlaces()).toBeLessThanOrEqual(2);
    }
  });

  it('con tasa cero el cargo entero es base y no hay línea de IVA que aparcar', () => {
    const d = desglosarComision('500.00', '0');
    expect(d.base).toBe('500.0000');
    expect(d.iva).toBe('0.0000');
  });

  it('rechaza una tasa de 1 o más: el despeje dividiría entre cero', () => {
    expect(() => desglosarComision('116.00', '1')).toThrow(ValidationError);
    expect(() => desglosarComision('116.00', '16')).toThrow(/between 0 and 1/);
  });

  it('rechaza una tasa negativa', () => {
    expect(() => desglosarComision('116.00', '-0.16')).toThrow(ValidationError);
  });

  it('rechaza un cargo no positivo: el signo del extracto se quita antes', () => {
    expect(() => desglosarComision('-116.00', '0.16')).toThrow(/has to be a positive amount/);
    expect(() => desglosarComision('0', '0.16')).toThrow(/has to be a positive amount/);
  });

  it('rechaza un importe ilegible en vez de tratarlo como cero', () => {
    expect(() => desglosarComision('', '0.16')).toThrow(ValidationError);
    expect(() => desglosarComision('116.00', 'dieciséis')).toThrow(ValidationError);
  });
});

describe('desglosarComisionConIvaDeclarado · cuando el impuesto lo dice el extracto', () => {
  it('resta el impuesto declarado del cargo y los dos vuelven a sumar el total', () => {
    const d = desglosarComisionConIvaDeclarado('348.00', '48.00');
    expect(d.base).toBe('300.0000');
    expect(d.iva).toBe('48.0000');
    expect(new Decimal(d.base).plus(d.iva).toFixed(4)).toBe(d.total);
  });

  it('un IVA mayor que el cargo entero se RECHAZA, no se ajusta en silencio', () => {
    // Casi siempre es la base capturada donde iba el impuesto; ajustarlo solo
    // postearía una base negativa que journal_entry_lines rechaza lejos de aquí.
    expect(() => desglosarComisionConIvaDeclarado('48.00', '348.00')).toThrow(/greater than the whole charge/);
  });

  it('rechaza un IVA negativo', () => {
    expect(() => desglosarComisionConIvaDeclarado('348.00', '-48.00')).toThrow(/cannot be negative/);
  });

  it('admite el IVA igual al cargo sin inventar una base negativa', () => {
    const d = desglosarComisionConIvaDeclarado('48.00', '48.00');
    expect(d.base).toBe('0.0000');
    expect(d.iva).toBe('48.0000');
  });
});

describe('desglosarInteres · el bruto que el catálogo promete', () => {
  it('despeja el BRUTO desde el neto depositado y la tasa de retención', () => {
    const d = desglosarInteres('850.00', '0.15');
    expect(d.bruto).toBe('1000.0000');
    expect(d.retencion).toBe('150.0000');
    expect(d.neto).toBe('850.0000');
  });

  it('reconoce el ingreso por el BRUTO y no por el neto: son distintos a propósito', () => {
    const d = desglosarInteres('850.00', '0.15');
    // La versión de dos líneas —DR banco / CR 4310 por el neto— cuadra igual y
    // subestima el ingreso justo por la retención.
    expect(new Decimal(d.bruto).greaterThan(d.neto)).toBe(true);
    expect(new Decimal(d.bruto).minus(d.neto).toFixed(4)).toBe(d.retencion);
  });

  it('neto + retención da el bruto EXACTO para importes que no dividen redondo', () => {
    for (const neto of ['850.00', '1234.56', '0.12', '99.99', '7777.77']) {
      const d = desglosarInteres(neto, '0.0125');
      expect(new Decimal(d.neto).plus(d.retencion).toFixed(4)).toBe(d.bruto);
      expect(d.neto).toBe(new Decimal(neto).toFixed(4));
    }
  });

  it('MNE-001-862: the gross is rounded half-up to the cent and the withholding is the rest, by hand', () => {
    // 100.00 / 0.995 = 100.5025… → 100.50 · 99.99 / 0.9875 = 101.2556… → 101.26
    expect(desglosarInteres('100.00', '0.005')).toEqual({ bruto: '100.5000', retencion: '0.5000', neto: '100.0000' });
    expect(desglosarInteres('99.99', '0.0125')).toEqual({ bruto: '101.2600', retencion: '1.2700', neto: '99.9900' });
  });

  it('rechaza una tasa de 1: el bruto dividiría entre cero y saldría Infinity', () => {
    expect(() => desglosarInteres('850.00', '1')).toThrow(ValidationError);
  });

  it('rechaza un abono no positivo: lo que no entra a la cuenta no es un interés', () => {
    expect(() => desglosarInteres('-850.00', '0.15')).toThrow(/has to be a positive amount/);
    expect(() => desglosarInteres('0', '0.15')).toThrow(/has to be a positive amount/);
  });
});

describe('desglosarInteresConRetencionDeclarada · cuando el extracto la publica en pesos', () => {
  it('suma la retención al neto para llegar al bruto', () => {
    const d = desglosarInteresConRetencionDeclarada('850.00', '150.00');
    expect(d.bruto).toBe('1000.0000');
    expect(d.retencion).toBe('150.0000');
    expect(d.neto).toBe('850.0000');
  });

  it('sin retención el bruto es el neto y el asiento sale sin línea de 1145', () => {
    const d = desglosarInteresConRetencionDeclarada('850.00', '0');
    expect(d.bruto).toBe('850.0000');
    expect(d.retencion).toBe('0.0000');
  });

  it('rechaza una retención negativa: el banco retiene, no devuelve', () => {
    expect(() => desglosarInteresConRetencionDeclarada('850.00', '-150.00')).toThrow(
      /cannot be negative/
    );
  });
});

describe('the treasury `source_type`s', () => {
  it('are five, all distinct, the fee VAT release (#95) and the customer cheque cashing (#700) included', () => {
    expect(new Set(ORIGENES_DE_TESORERIA).size).toBe(5);
    expect(ORIGENES_DE_TESORERIA).toEqual([
      ORIGEN_COMISION,
      ORIGEN_INTERES,
      ORIGEN_COBRO_DE_CHEQUE,
      FEE_VAT_RELEASE_SOURCE,
      CUSTOMER_CHECK_CASHING_SOURCE,
    ]);
  });

  it('ninguno colisiona con los orígenes del subdiario de CxP ni con los de CxC', () => {
    // `ap-controls.ts` y `ar-controls.ts` separan «lo que vino de un subdiario»
    // de «lo que alguien tecleó» por estos nombres, y `uq_je_document_source`
    // (025) indexa los cuatro primeros. Un choque volvería los tres asientos de
    // tesorería invisibles para un informe o los haría chocar contra un índice.
    const ajenos = [
      'invoice',
      'bill',
      'customer_payment',
      'vendor_payment',
      'vendor_application',
      'receipt_application',
      'receipt_unapplication',
      'credit_note',
      'iva_reclass',
    ];
    for (const origen of ORIGENES_DE_TESORERIA) {
      expect(ajenos).not.toContain(origen);
    }
  });
});

// ============================================================
// MNE-001-621 (#101) · THE FEE VAT RELEASE READS REPORT-SERVICE
//
// One fee of 116.00 posted earlier, its month open: at 16% it is 100.00 +
// 16.00, so its entry parked Dr 16.0000 in 1135. Running the month releases
// what is still parked, Dr 16.0000 − Cr 0.0000 = 16.0000, to 1130; running it
// again finds Dr 16.0000 − Cr 16.0000 = 0.0000 and releases nothing. The fake
// client answers what Postgres would; the figures are checked by hand.
// ============================================================

describe('the fee VAT release reads through report-service (MNE-001-621)', () => {
  const ENTITY = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const parkedRead = vi.mocked(queryFeeVatParked);
  const posted = vi.mocked(createJournalEntry);

  /** A transaction client for `bank fee post`: answers each statement by its text, and refuses any other. */
  function client(parked: string) {
    const q = vi.fn(async (text: string) => {
      const s = String(text);
      if (s.includes('JOIN legal_entities e')) {
        return { rows: [{ id: 'bank-1', account_name: 'Cuenta de cheques', account_type: 'checking', currency_code: 'MXN', gl_de_la_entidad: 'acc-1111', moneda_funcional: 'MXN' }] };
      }
      if (s.includes('FROM bank_transactions bt')) {
        return { rows: [{ id: 'mov-1', fecha: '2026-03-31', importe: '-116.0000', descripcion: 'Comision por manejo de cuenta', contraparte: null }] };
      }
      if (s.includes('SELECT id, entry_number')) return { rows: [{ id: 'je-fee', entry_number: 'P-0001' }] };
      if (s.includes('FROM fiscal_periods')) return { rows: [{ id: 'per-3', period_name: '2026-03', status: 'open' }] };
      if (s.includes('FROM account_roles')) {
        return { rows: [{ role: 'iva_acreditable', account_id: 'acc-1130' }, { role: 'iva_pendiente_acreditar', account_id: 'acc-1135' }] };
      }
      if (s.includes('AS parked')) return { rows: [{ parked }] };
      throw new Error(`unexpected statement: ${s.slice(0, 80)}`);
    });
    return { c: { query: q } as unknown as pg.PoolClient, q };
  }

  function run(parked: string) {
    parkedRead.mockClear();
    posted.mockReset();
    posted.mockResolvedValue({ id: 'je-release', entry_number: 'P-0002' } as never);
    vi.mocked(query).mockReset();
    const { c, q } = client(parked);
    vi.mocked(withTransaction).mockImplementation(async (fn) => fn(c) as never);
    return { c, q, done: contabilizarComisiones(ENTITY, 'bank-1', { periodo: '2026-03', iva: { modo: 'tasa', tasa: '0.16' }, userId: 'user-1' }) };
  }

  it('releases the 16.0000 still parked, read once through queryFeeVatParked on the transaction client', async () => {
    const { c, q, done } = run('16.0000');
    const r = await done;
    expect(parkedRead.mock.calls).toEqual([[[ENTITY, ['bank_fee', 'bank_fee_vat_release'], 'mov-1', 'acc-1135'], c]]);
    expect(q.mock.calls.filter(([s]) => String(s).includes('AS parked'))).toHaveLength(1);
    expect(vi.mocked(query)).not.toHaveBeenCalled();
    expect(r.omitidas.map((o) => o.motivo)).toEqual(['ya-contabilizada']);
    expect(r.releases.map((v) => [v.transactionId, v.iva, v.entryId])).toEqual([['mov-1', '16.0000', 'je-release']]);
    expect(r.totales.ivaReleased).toBe('16.0000');
    expect(posted).toHaveBeenCalledTimes(1);
    const lines = posted.mock.calls[0][4] as { account_id: string; debit_amount: string | null; credit_amount: string | null }[];
    expect(lines.map((l) => [l.account_id, l.debit_amount, l.credit_amount])).toEqual([
      ['acc-1130', '16.0000', null],
      ['acc-1135', null, '16.0000'],
    ]);
  });

  it('run again, 16.0000 − 16.0000 = 0.0000 is left: one read, no entry, no release', async () => {
    const { c, done } = run('0.0000');
    const r = await done;
    expect(parkedRead.mock.calls).toEqual([[[ENTITY, ['bank_fee', 'bank_fee_vat_release'], 'mov-1', 'acc-1135'], c]]);
    expect(posted).not.toHaveBeenCalled();
    expect(r.releases).toEqual([]);
    expect(r.totales.ivaReleased).toBe('0.0000');
  });
});
