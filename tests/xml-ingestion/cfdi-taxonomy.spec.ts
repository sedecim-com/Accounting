import { describe, it, expect, vi } from 'vitest';

vi.mock('../../src/database/connection.js', () => ({ query: vi.fn() }));

import { classifyXml } from '../../src/services/xml-ingestion/cfdi-classifier.js';
import type { AccountRole } from '../../src/services/xml-ingestion/cfdi-taxonomy.js';
import { seedLawReader } from '../helpers/seed-law-reader.js';
import { DEFAULT_THRESHOLDS } from '../../src/services/xml-ingestion/cfdi-decisions.js';

const ENTITY = { entityId: 'e1', entityRfc: 'XAXX010101000' };
const PROVEEDOR = 'SIN060101AB1';

/** Complete role → account map, to test the resulting entry. */
const ROLE_MAP = new Map<string, { code: string; name: string }>(
  ([
    ['ingreso', '4100'], ['devolucion_ventas', '4200'], ['anticipo_clientes', '2130'],
    ['cxc', '1120'], ['banco', '1110'],
    ['iva_trasladado', '2140'], ['iva_trasladado_no_cobrado', '2145'],
    ['gasto', '6100'], ['gasto_no_deducible', '6900'], ['gasto_anticipado', '1180'],
    ['inventario', '1150'], ['activo_fijo', '1210'],
    ['devolucion_compras', '5200'], ['anticipo_proveedores', '1190'], ['cxp', '2110'],
    ['iva_acreditable', '1130'], ['iva_pendiente_acreditar', '1135'],
    ['isr_retenido_por_pagar', '2150'], ['iva_retenido_por_pagar', '2155'],
    ['isr_retenido_a_favor', '1140'], ['iva_retenido_a_favor', '1145'],
    ['ieps_acreditable', '1160'], ['ieps_pendiente_acreditar', '1161'], ['ieps_por_pagar', '2160'], ['ieps_trasladado_no_cobrado', '2161'],
    ['impuestos_locales_gasto', '6200'], ['impuestos_locales_por_pagar', '2170'],
    ['sueldos_gasto', '6110'], ['sueldos_por_pagar', '2120'],
    ['isr_nomina_por_pagar', '2125'], ['imss_por_pagar', '2127'],
  ] as Array<[AccountRole, string]>).map(([r, code]) => [r, { code, name: `Cuenta ${code}` }])
);

interface CfdiOpts {
  tipo?: string;
  emisor?: string;
  receptor?: string;
  metodoPago?: string;
  formaPago?: string;
  subtotal?: number;
  iva?: number;
  total?: number;
  moneda?: string;
  isrRet?: number;
  ivaRet?: number;
  ieps?: number;
  claveProdServ?: string;
  descripcion?: string;
  objetoImp?: string;
  relacion?: { tipo: string; uuid: string };
  /** Further CfdiRelacionados nodes after `relacion`: CFDI 4.0 admits several (cfdv40.xsd:39). */
  moreRelations?: Array<NonNullable<CfdiOpts['relacion']>>;
  pagos?: Array<{ uuid: string; pagado: number; saldoAnt: number; saldoInsoluto: number }>;
  uuid?: string;
  sinTimbre?: boolean;
}

function cfdi(o: CfdiOpts = {}): string {
  const tipo = o.tipo ?? 'I';
  const subtotal = o.subtotal ?? 1000;
  const iva = o.iva ?? 160;
  const ieps = o.ieps ?? 0;
  const isrRet = o.isrRet ?? 0;
  const ivaRet = o.ivaRet ?? 0;
  const total = o.total ?? subtotal + iva + ieps - isrRet - ivaRet;
  const uuid = o.uuid ?? 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE';

  const traslados = [
    iva > 0 ? `<cfdi:Traslado Base="${subtotal}" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.160000" Importe="${iva}"/>` : '',
    ieps > 0 ? `<cfdi:Traslado Base="${subtotal}" Impuesto="003" TipoFactor="Tasa" TasaOCuota="0.080000" Importe="${ieps}"/>` : '',
  ].join('');
  const retenciones = [
    isrRet > 0 ? `<cfdi:Retencion Base="${subtotal}" Impuesto="001" TipoFactor="Tasa" TasaOCuota="0.100000" Importe="${isrRet}"/>` : '',
    ivaRet > 0 ? `<cfdi:Retencion Base="${subtotal}" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.106667" Importe="${ivaRet}"/>` : '',
  ].join('');

  const impuestosConcepto = (traslados || retenciones)
    ? `<cfdi:Impuestos>${traslados ? `<cfdi:Traslados>${traslados}</cfdi:Traslados>` : ''}${retenciones ? `<cfdi:Retenciones>${retenciones}</cfdi:Retenciones>` : ''}</cfdi:Impuestos>`
    : '';

  const pagosComplemento = o.pagos
    ? `<pago20:Pagos Version="2.0"><pago20:Pago FechaPago="2026-08-20T12:00:00" FormaDePagoP="03" MonedaP="MXN" Monto="${o.pagos.reduce((s, p) => s + p.pagado, 0)}">` +
      o.pagos.map((p) => `<pago20:DoctoRelacionado IdDocumento="${p.uuid}" MonedaDR="MXN" NumParcialidad="1" ImpSaldoAnt="${p.saldoAnt}" ImpPagado="${p.pagado}" ImpSaldoInsoluto="${p.saldoInsoluto}"/>`).join('') +
      `</pago20:Pago></pago20:Pagos>`
    : '';

  const timbre = o.sinTimbre ? '' :
    `<tfd:TimbreFiscalDigital Version="1.1" UUID="${uuid}" FechaTimbrado="2026-08-20T12:05:00" RfcProvCertif="SAT970701NN3" SelloCFD="s" NoCertificadoSAT="30001" SelloSAT="s"/>`;

  const relacionados = [...(o.relacion ? [o.relacion] : []), ...(o.moreRelations ?? [])]
    .map((r) => `<cfdi:CfdiRelacionados TipoRelacion="${r.tipo}"><cfdi:CfdiRelacionado UUID="${r.uuid}"/></cfdi:CfdiRelacionados>`)
    .join('');

  return `<?xml version="1.0" encoding="UTF-8"?>
<cfdi:Comprobante xmlns:cfdi="http://www.sat.gob.mx/cfd/4" xmlns:tfd="http://www.sat.gob.mx/TimbreFiscalDigital" xmlns:pago20="http://www.sat.gob.mx/Pagos20"
  Version="4.0" Serie="A" Folio="1" Fecha="2026-08-20T12:00:00"
  ${o.formaPago ? `FormaPago="${o.formaPago}"` : 'FormaPago="03"'} ${tipo !== 'P' ? `MetodoPago="${o.metodoPago ?? 'PUE'}"` : ''}
  TipoDeComprobante="${tipo}" Moneda="${o.moneda ?? 'MXN'}" ${o.moneda && o.moneda !== 'MXN' ? 'TipoCambio="18.50"' : ''}
  SubTotal="${tipo === 'P' ? 0 : subtotal}" Total="${tipo === 'P' ? 0 : total}" LugarExpedicion="06600">
  ${relacionados}
  <cfdi:Emisor Rfc="${o.emisor ?? PROVEEDOR}" Nombre="Proveedor SA" RegimenFiscal="601"/>
  <cfdi:Receptor Rfc="${o.receptor ?? ENTITY.entityRfc}" Nombre="Demo Corp MX" UsoCFDI="G03" DomicilioFiscalReceptor="06600" RegimenFiscalReceptor="601"/>
  <cfdi:Conceptos>
    <cfdi:Concepto ClaveProdServ="${o.claveProdServ ?? '01010101'}" ClaveUnidad="E48" Descripcion="${o.descripcion ?? 'Servicio general'}"
      Cantidad="1" ValorUnitario="${tipo === 'P' ? 0 : subtotal}" Importe="${tipo === 'P' ? 0 : subtotal}" ObjetoImp="${o.objetoImp ?? '02'}">
      ${tipo === 'P' ? '' : impuestosConcepto}
    </cfdi:Concepto>
  </cfdi:Conceptos>
  ${tipo === 'P' || (iva === 0 && ieps === 0 && isrRet === 0) ? '' : `<cfdi:Impuestos TotalImpuestosTrasladados="${iva + ieps}" ${isrRet + ivaRet > 0 ? `TotalImpuestosRetenidos="${isrRet + ivaRet}"` : ''}/>`}
  <cfdi:Complemento>${timbre}${pagosComplemento}</cfdi:Complemento>
</cfdi:Comprobante>`;
}

// MNE-001-326: the cash limit and the restaurant rate are the seed's rows, read on the CFDI date.
const classify = (o: CfdiOpts = {}, extra: Record<string, unknown> = {}) =>
  classifyXml(cfdi(o), {
    ...ENTITY, roleMap: ROLE_MAP, satStatus: 'vigente', vendorExists: true, periodOpen: true,
    readLegalParameter: seedLawReader, ...extra,
  });

/** Sums debits and credits of the proposed entry. */
function totals(lines: Array<{ debit: number | null; credit: number | null }>) {
  return {
    debits: lines.reduce((s, l) => s + (l.debit ?? 0), 0),
    credits: lines.reduce((s, l) => s + (l.credit ?? 0), 0),
  };
}
const roleOf = (c: Awaited<ReturnType<typeof classify>>, role: string) =>
  c.lines.find((l) => l.role === role);

// ══════════════════════════════════════════════════════════════
describe('direction: issued vs received', () => {
  it('detects RECEIVED and records it as an expense', async () => {
    const c = await classify();
    expect(c.facts.direction).toBe('recibido');
    expect(c.case!.id).toBe('ingreso_recibido_pue');
    expect(roleOf(c, 'gasto')!.debit).toBe(1000);
    expect(roleOf(c, 'cxp')!.credit).toBe(1160);
  });

  it('detects ISSUED and records it as a SALE, not an expense', async () => {
    // This is the bug the previous pipeline had: it recorded the entity's
    // own sales as purchases.
    const c = await classify({ emisor: ENTITY.entityRfc, receptor: 'CLI010101AAA' });
    expect(c.facts.direction).toBe('emitido');
    expect(c.case!.id).toBe('ingreso_emitido_pue');
    expect(roleOf(c, 'ingreso')!.credit).toBe(1000);
    expect(roleOf(c, 'cxc')!.debit).toBe(1160);
    expect(roleOf(c, 'gasto')).toBeUndefined();
  });

  it('BLOCKS a CFDI that is neither inbound nor outbound', async () => {
    const c = await classify({ emisor: 'OTR010101AAA', receptor: 'TER010101AAA' });
    expect(c.facts.direction).toBe('ajeno');
    expect(c.verdict).toBe('blocked');
    expect(c.reason).toMatch(/wrong entity/);
  });
});

describe('PUE vs PPD: the timing of VAT', () => {
  // MNE-001-492: PUE is the issuer's label, not proof of payment (RMF 2.7.1.39).
  it('received PUE parks the VAT until it is paid, as a PPD does', async () => {
    const c = await classify({ metodoPago: 'PUE' });
    expect(c.case!.id).toBe('ingreso_recibido_pue');
    expect(roleOf(c, 'iva_pendiente_acreditar')!.debit).toBe(160);
    expect(roleOf(c, 'iva_acreditable')).toBeUndefined();
  });

  it('received PPD does NOT credit the VAT yet', async () => {
    // The VAT is credited when paying (with the REP), not when the invoice arrives.
    const c = await classify({ metodoPago: 'PPD' });
    expect(c.case!.id).toBe('ingreso_recibido_ppd');
    expect(roleOf(c, 'iva_pendiente_acreditar')!.debit).toBe(160);
    expect(roleOf(c, 'iva_acreditable')).toBeUndefined();
  });

  it('issued PPD does NOT trigger the VAT yet', async () => {
    const c = await classify({ emisor: ENTITY.entityRfc, receptor: 'CLI010101AAA', metodoPago: 'PPD' });
    expect(roleOf(c, 'iva_trasladado_no_cobrado')!.credit).toBe(160);
    expect(roleOf(c, 'iva_trasladado')).toBeUndefined();
  });
});

describe('type P (payment): neither revenue nor expense', () => {
  it('received REP applies the payment against the vendor, without touching expenses', async () => {
    const c = await classify({
      tipo: 'P', metodoPago: undefined,
      pagos: [{ uuid: 'FACT-1', pagado: 580, saldoAnt: 1160, saldoInsoluto: 580 }],
    });
    expect(c.case!.id).toBe('pago_recibido');
    expect(roleOf(c, 'cxp')!.debit).toBe(580);
    expect(roleOf(c, 'banco')!.credit).toBe(580);
    expect(roleOf(c, 'gasto')).toBeUndefined();
    expect(c.linkage).toEqual([{ uuid: 'FACT-1', amount: 580 }]);
  });

  it('issued REP records the collection, not new revenue', async () => {
    const c = await classify({
      tipo: 'P', emisor: ENTITY.entityRfc, receptor: 'CLI010101AAA', metodoPago: undefined,
      pagos: [{ uuid: 'FACT-9', pagado: 1160, saldoAnt: 1160, saldoInsoluto: 0 }],
    });
    expect(c.case!.id).toBe('pago_emitido');
    expect(roleOf(c, 'banco')!.debit).toBe(1160);
    expect(roleOf(c, 'cxc')!.credit).toBe(1160);
    expect(roleOf(c, 'ingreso')).toBeUndefined();
  });

  it('sums several related documents in a single payment', async () => {
    const c = await classify({
      tipo: 'P', metodoPago: undefined,
      pagos: [
        { uuid: 'F-1', pagado: 500, saldoAnt: 500, saldoInsoluto: 0 },
        { uuid: 'F-2', pagado: 300, saldoAnt: 800, saldoInsoluto: 500 },
      ],
    });
    expect(roleOf(c, 'cxp')!.debit).toBe(800);
    expect(c.linkage).toHaveLength(2);
  });
});

describe('type E (egreso): the TipoRelacion changes everything', () => {
  it('relation 01 received is a credit note on purchases', async () => {
    const c = await classify({ tipo: 'E', relacion: { tipo: '01', uuid: 'F-1' } });
    expect(c.case!.id).toBe('egreso_recibido_nota_credito');
    expect(roleOf(c, 'cxp')!.debit).toBe(1160);
    expect(roleOf(c, 'devolucion_compras')!.credit).toBe(1000);
  });

  it('relation 07 received is an ADVANCE APPLICATION, not a return', async () => {
    const c = await classify({ tipo: 'E', relacion: { tipo: '07', uuid: 'ANT-1' } });
    expect(c.case!.id).toBe('egreso_recibido_aplicacion_anticipo');
    expect(roleOf(c, 'anticipo_proveedores')!.credit).toBe(1000);
    expect(roleOf(c, 'devolucion_compras')).toBeUndefined();
  });

  it('relation 04 (substitution) generates no journal entry: the prior one must be reversed', async () => {
    const c = await classify({ tipo: 'E', relacion: { tipo: '04', uuid: 'F-CANCELADA' } });
    expect(c.case!.id).toBe('egreso_recibido_sustitucion');
    expect(c.verdict).toBe('no_posting');
    expect(c.reason).toMatch(/replaces/);
  });

  // MNE-001-895 (#1073): with two nodes the parser read no relation at all, and each of these fell to the credit note.
  it('an advance application (07) in a second node is still an advance application, and the linkage names every related CFDI', async () => {
    const c = await classify({ tipo: 'E', relacion: { tipo: '01', uuid: 'F-1' }, moreRelations: [{ tipo: '07', uuid: 'ANT-1' }] });
    expect(c.case!.id).toBe('egreso_recibido_aplicacion_anticipo');
    expect(roleOf(c, 'devolucion_compras')).toBeUndefined();
    expect(c.linkage).toEqual([{ uuid: 'F-1', amount: 1160 }, { uuid: 'ANT-1', amount: 1160 }]);
  });

  it('a substitution (04) in a second node still generates no journal entry', async () => {
    const c = await classify({ tipo: 'E', relacion: { tipo: '01', uuid: 'F-1' }, moreRelations: [{ tipo: '04', uuid: 'F-CANCELADA' }] });
    expect(c.case!.id).toBe('egreso_recibido_sustitucion');
    expect(c.verdict).toBe('no_posting');
  });

  it('an issued egreso that applies an advance in a second node is not a return on sales', async () => {
    const c = await classify({
      tipo: 'E', emisor: ENTITY.entityRfc, receptor: 'CLI010101AAA',
      relacion: { tipo: '01', uuid: 'F-9' }, moreRelations: [{ tipo: '07', uuid: 'ANT-9' }],
    });
    expect(c.case!.id).toBe('egreso_emitido_aplicacion_anticipo');
    expect(roleOf(c, 'anticipo_clientes')!.debit).toBe(1000);
    expect(roleOf(c, 'devolucion_ventas')).toBeUndefined();
  });

  it('an issued credit note is a return on SALES', async () => {
    const c = await classify({
      tipo: 'E', emisor: ENTITY.entityRfc, receptor: 'CLI010101AAA',
      relacion: { tipo: '01', uuid: 'F-9' },
    });
    expect(roleOf(c, 'devolucion_ventas')!.debit).toBe(1000);
    expect(roleOf(c, 'cxc')!.credit).toBe(1160);
  });
});

describe('types without a journal entry', () => {
  it('transfer (T) generates no entry', async () => {
    const c = await classify({ tipo: 'T', iva: 0, total: 1000 });
    expect(c.verdict).toBe('no_posting');
    expect(c.lines).toHaveLength(0);
  });

  it('a received payroll receipt does not belong to the company', async () => {
    const c = await classify({ tipo: 'N', iva: 0, total: 1000 });
    expect(c.case!.id).toBe('nomina_recibida');
    expect(c.verdict).toBe('no_posting');
  });

  it('BLOCKS a CFDI without a fiscal stamp', async () => {
    const c = await classify({ sinTimbre: true });
    expect(c.verdict).toBe('blocked');
    expect(c.reason).toMatch(/UUID/);
  });
});

describe('withholdings: withholder vs withheld', () => {
  it('received with withholdings: the company is the WITHHOLDER (liability)', async () => {
    const c = await classify({ isrRet: 100, ivaRet: 106.67, total: 953.33 });
    expect(roleOf(c, 'isr_retenido_por_pagar')!.credit).toBe(100);
    expect(roleOf(c, 'iva_retenido_por_pagar')!.credit).toBe(106.67);
    expect(roleOf(c, 'cxp')!.credit).toBe(953.33);
    const t = totals(c.lines);
    expect(t.debits).toBeCloseTo(t.credits, 2);
  });

  it('issued with withholdings: the company IS WITHHELD FROM (asset in favor)', async () => {
    const c = await classify({
      emisor: ENTITY.entityRfc, receptor: 'CLI010101AAA',
      isrRet: 100, ivaRet: 106.67, total: 953.33,
    });
    expect(roleOf(c, 'isr_retenido_a_favor')!.debit).toBe(100);
    expect(roleOf(c, 'iva_retenido_a_favor')!.debit).toBe(106.67);
    expect(roleOf(c, 'cxc')!.debit).toBe(953.33);
    const t = totals(c.lines);
    expect(t.debits).toBeCloseTo(t.credits, 2);
  });
});

describe('taxes: IEPS and exempt vs 0% rate', () => {
  it('separates IEPS from VAT', async () => {
    const c = await classify({ ieps: 80, total: 1240 }, { answers: { ieps_acreditable: 'acreditable' } });
    expect(c.facts.iepsTrasladado).toBe(80);
    expect(roleOf(c, 'ieps_pendiente_acreditar')!.debit).toBe(80);
  });

  // MNE-001-494 (#694): the received CFDI of the issue, SubTotal 1,000.00, IEPS 80.00 (8 %), VAT 172.80, Total 1,252.80.
  // `tratamiento_ieps` decides where the IEPS goes and nothing else: the expense line stays the expense line.
  describe('MNE-001-494 · a received IEPS follows tratamiento_ieps, and only the IEPS moves', () => {
    const IEPS_BILL = { ieps: 80, iva: 172.8, total: 1252.8 };
    const methods = ['PPD', 'PUE'] as const;
    const expense = (c: Awaited<ReturnType<typeof classify>>) => c.lines.filter((l) => l.role === 'gasto');

    for (const method of methods) {
      for (const [label, answers] of [['no answer', {}], ['costo', { ieps_acreditable: 'costo' }]] as const) {
        it(`${method}, ${label}: no IEPS role is used; the expense line carries 1,080.00 with its IEPS as cost`, async () => {
          const without = new Map(ROLE_MAP);
          without.delete('ieps_acreditable');
          without.delete('ieps_pendiente_acreditar');
          const c = await classify({ ...IEPS_BILL, metodoPago: method }, { answers, roleMap: without });
          expect(c.verdict).toBe('ready');
          expect(c.lines.filter((l) => l.role.startsWith('ieps'))).toEqual([]);
          expect(expense(c)).toHaveLength(1);
          expect(expense(c)[0]).toMatchObject({ accountCode: '6100', debit: 1080, iepsInCost: '80.00' });
          expect(roleOf(c, 'iva_pendiente_acreditar')!.debit).toBe(172.8);
          expect(totals(c.lines)).toEqual({ debits: 1252.8, credits: 1252.8 });
        });
      }

      it(`${method}, acreditable: the expense line is gasto 1,000.00 and only the 80.00 waits on the pending IEPS role (MNE-001-496)`, async () => {
        const c = await classify({ ...IEPS_BILL, metodoPago: method }, { answers: { ieps_acreditable: 'acreditable' } });
        expect(c.verdict).toBe('ready');
        expect(expense(c)).toHaveLength(1);
        expect(expense(c)[0]).toMatchObject({ accountCode: '6100', debit: 1000 });
        expect(expense(c)[0].iepsInCost).toBeUndefined();
        expect(c.lines.filter((l) => l.role.startsWith('ieps'))).toEqual([
          expect.objectContaining({ role: 'ieps_pendiente_acreditar', accountCode: '1161', debit: 80 }),
        ]);
        expect(totals(c.lines)).toEqual({ debits: 1252.8, credits: 1252.8 });
      });
    }

    it('under costo, the IEPS takes the role an answer gives the expense line (an asset)', async () => {
      const c = await classify(
        { subtotal: 50000, ieps: 4000, iva: 8640, total: 62640 },
        { answers: { gasto_vs_activo: 'activo_fijo', ieps_acreditable: 'costo' } }
      );
      expect(roleOf(c, 'activo_fijo')).toMatchObject({ debit: 54000, iepsInCost: '4000.00' });
      expect(c.lines.filter((l) => l.role.startsWith('ieps') || l.role === 'gasto')).toEqual([]);
    });

    it('under acreditable, an answer that moves the expense line still moves only it', async () => {
      const c = await classify(
        { subtotal: 50000, ieps: 4000, iva: 8640, total: 62640 },
        { answers: { gasto_vs_activo: 'activo_fijo', ieps_acreditable: 'acreditable' } }
      );
      expect(roleOf(c, 'activo_fijo')!.debit).toBe(50000);
      expect(roleOf(c, 'ieps_pendiente_acreditar')!.debit).toBe(4000);
    });

    // MNE-001-496: an entity seeded before the pending role existed waits, and is told which role is missing.
    it('acreditable with no account for the pending role: needs_input naming it, never 1165', async () => {
      const without = new Map(ROLE_MAP);
      without.delete('ieps_pendiente_acreditar');
      for (const method of methods) {
        const c = await classify({ ...IEPS_BILL, metodoPago: method }, { answers: { ieps_acreditable: 'acreditable' }, roleMap: without });
        expect(c.verdict).toBe('needs_input');
        expect(c.missingRoles).toEqual(['ieps_pendiente_acreditar']);
        expect(c.reason).toContain('ieps_pendiente_acreditar');
        expect(c.lines.some((l) => l.role === 'ieps_acreditable')).toBe(false);
      }
    });

    it('a non-Mexican entity keeps the IEPS line as before; a CFDI with no IEPS is unchanged', async () => {
      const foreign = await classify({ ...IEPS_BILL, metodoPago: 'PPD' }, { cashBasisVat: false });
      expect(expense(foreign)[0]).toMatchObject({ debit: 1000 });
      expect(expense(foreign)[0].iepsInCost).toBeUndefined();
      expect(roleOf(foreign, 'ieps_acreditable')!.debit).toBe(80);
      for (const answers of [{}, { ieps_acreditable: 'acreditable' }]) {
        const plain = await classify({ metodoPago: 'PPD' }, { answers });
        expect(expense(plain)[0]).toMatchObject({ debit: 1000 });
        expect(expense(plain)[0].iepsInCost).toBeUndefined();
        expect(plain.lines.some((l) => l.role.startsWith('ieps'))).toBe(false);
      }
    });
  });

  // MNE-001-505 (#699): the CFDI of #669, SubTotal 1,000.00, IEPS 80.00 (8 %), VAT 172.80 (16 % of 1,080.00).
  const IEPS_SALE = { emisor: ENTITY.entityRfc, receptor: 'CLI010101AAA', ieps: 80, iva: 172.8, total: 1252.8 };

  it('an issued PPD parks its IEPS in the uncollected role and credits ieps_por_pagar nothing', async () => {
    const c = await classify({ ...IEPS_SALE, metodoPago: 'PPD' });
    expect(c.case!.id).toBe('ingreso_emitido_ppd');
    expect(roleOf(c, 'ieps_trasladado_no_cobrado')).toMatchObject({ credit: 80, debit: null });
    expect(roleOf(c, 'ieps_por_pagar')).toBeUndefined();
    expect(roleOf(c, 'iva_trasladado_no_cobrado')!.credit).toBe(172.8);
    expect(totals(c.lines)).toEqual({ debits: 1252.8, credits: 1252.8 });
  });

  it('an issued PUE credits its IEPS to ieps_por_pagar, as before', async () => {
    const c = await classify({ ...IEPS_SALE, metodoPago: 'PUE' });
    expect(roleOf(c, 'ieps_por_pagar')!.credit).toBe(80);
    expect(roleOf(c, 'ieps_trasladado_no_cobrado')).toBeUndefined();
  });

  it('an issued PPD on an entity without the role names it as missing; one with no IEPS does not need it', async () => {
    const without = new Map(ROLE_MAP);
    without.delete('ieps_trasladado_no_cobrado');
    expect((await classify({ ...IEPS_SALE, metodoPago: 'PPD' }, { roleMap: without })).missingRoles)
      .toEqual(['ieps_trasladado_no_cobrado']);
    const plain = await classify({ emisor: ENTITY.entityRfc, receptor: 'CLI010101AAA', metodoPago: 'PPD' }, { roleMap: without });
    expect(plain.missingRoles).toEqual([]);
  });

  it('warns about EXEMPT items (they generate no creditable VAT)', async () => {
    const c = await classify({ iva: 0, objetoImp: '01', total: 1000 });
    expect(c.facts.importeExento).toBe(1000);
    expect(c.warnings.some((w) => /EXEMPT/.test(w))).toBe(true);
  });
});

describe('decisions for the user', () => {
  it('asks expense vs fixed asset when the amount exceeds the threshold', async () => {
    const c = await classify({ subtotal: 50000, iva: 8000, total: 58000 });
    const d = c.decisions.find((x) => x.id === 'gasto_vs_activo');
    expect(d).toBeDefined();
    expect(d!.severity).toBe('blocking');
    expect(c.verdict).toBe('needs_input');
    // #1508: the default of lleva_inventarios is perpetuos (LISR art. 76 fr. XIV),
    // so with no answer the inventory option is on offer; nothing posts until a
    // person picks one.
    expect(d!.options.map((o) => o.value)).toEqual(['activo_fijo', 'gasto', 'inventario']);
  });

  it("F02: under 'directo' the inventory option is not offered", async () => {
    const c = await classify(
      { subtotal: 50000, iva: 8000, total: 58000 },
      {
        thresholds: {
          capitalizationThreshold: 20000, restaurantPolicy: 'split_85',
          iepsTreatment: 'costo', inventoryPolicy: 'directo',
        },
      }
    );
    const d = c.decisions.find((x) => x.id === 'gasto_vs_activo');
    expect(d!.options.map((o) => o.value)).toEqual(['activo_fijo', 'gasto']);
  });

  it("F02: la política 'perpetuos' devuelve la opción de inventario a la mesa", async () => {
    const c = await classify(
      { subtotal: 50000, iva: 8000, total: 58000 },
      {
        thresholds: {
          capitalizationThreshold: 20000, restaurantPolicy: 'split_85',
          iepsTreatment: 'costo', inventoryPolicy: 'perpetuos',
        },
      }
    );
    const d = c.decisions.find((x) => x.id === 'gasto_vs_activo');
    expect(d!.options.map((o) => o.value)).toEqual(['activo_fijo', 'gasto', 'inventario']);
  });

  it('the answer changes the account in the entry', async () => {
    const c = await classify(
      { subtotal: 50000, iva: 8000, total: 58000 },
      { answers: { gasto_vs_activo: 'activo_fijo' } }
    );
    expect(roleOf(c, 'activo_fijo')!.debit).toBe(50000);
    expect(roleOf(c, 'gasto')).toBeUndefined();
    expect(c.verdict).toBe('ready');
  });

  it('blocks a cash payment above $2,000 (non-deductible)', async () => {
    const c = await classify({ formaPago: '01', subtotal: 5000, iva: 800, total: 5800 });
    const d = c.decisions.find((x) => x.id === 'efectivo_no_deducible');
    expect(d).toBeDefined();
    expect(d!.basis).toMatch(/LISR/);
  });

  // MNE-001-906, part 2 · LIVA art. 5o. fr. I: the IVA of a non-deductible expense is not creditable.
  const entryOf = (c: Awaited<ReturnType<typeof classify>>) =>
    c.lines.map((l) => `${l.role} ${l.accountCode} ${l.debit ?? 0}/${l.credit ?? 0}`);

  it('cash above the limit answered «no_deducible»: the expense and its IVA are one debit to 6900, none to 1135 or 1130', async () => {
    const c = await classify(
      { formaPago: '01', subtotal: 5000, iva: 800, total: 5800 },
      { answers: { efectivo_no_deducible: 'no_deducible' } }
    );
    // 5,000.00 + 800.00 = 5,800.00
    expect(entryOf(c)).toEqual(['gasto_no_deducible 6900 5800/0', 'cxp 2110 0/5800']);
    expect(c.verdict).toBe('ready');
    expect(c.lines[0].description).toMatch(/LIVA art\. 5/);
  });

  it('answered «gasto» the entry is the one of any PUE expense', async () => {
    const c = await classify(
      { formaPago: '01', subtotal: 5000, iva: 800, total: 5800 },
      { answers: { efectivo_no_deducible: 'gasto' } }
    );
    expect(entryOf(c)).toEqual(['gasto 6100 5000/0', 'iva_pendiente_acreditar 1135 800/0', 'cxp 2110 0/5800']);
  });

  it('fuel in cash answered «no_deducible» takes the same road: 1,000.00 + 160.00 to 6900', async () => {
    const c = await classify(
      { formaPago: '01', subtotal: 1000, iva: 160, total: 1160, claveProdServ: '15101514' },
      { answers: { combustible_efectivo: 'no_deducible' } }
    );
    expect(entryOf(c)).toEqual(['gasto_no_deducible 6900 1160/0', 'cxp 2110 0/1160']);
  });

  // Decision review #1511 · LP gas and natural gas (class 1511) are fuel for vehicles too; gaseous additives are not.
  it('LP gas and natural gas in cash under the limit are asked; another key of the class 1511 is not', async () => {
    const asked = async (productKey: string) =>
      (await classify({ formaPago: '01', subtotal: 1500, iva: 240, total: 1740, claveProdServ: productKey })).decisions.map((d) => d.id);
    for (const key of ['15111510', '15111511', '15111512']) expect(await asked(key), key).toContain('combustible_efectivo');
    expect(await asked('15111501')).not.toContain('combustible_efectivo');
  });

  // MNE-001-1004 · Every answer of the CFDI counts, not only the first in the order of DECISIONS.
  const assetInCash = { formaPago: '01', subtotal: 25000, iva: 4000, total: 29000 };
  const keyAnswered = {
    capitalizationThreshold: 20000, restaurantPolicy: 'split_85', iepsTreatment: 'costo', inventoryPolicy: 'perpetuos',
    capitalizedNotDeductible: 'vat_to_non_deductible_expense',
  };

  it('a period expense answered non-deductible: 25,000.00 + 4,000.00 to 6900, though gasto_vs_activo comes first', async () => {
    const c = await classify(assetInCash, { answers: { gasto_vs_activo: 'gasto', efectivo_no_deducible: 'no_deducible' } });
    expect(entryOf(c)).toEqual(['gasto_no_deducible 6900 29000/0', 'cxp 2110 0/29000']);
    expect(c.verdict).toBe('ready');
  });

  it('an asset answered non-deductible under vat_to_non_deductible_expense: the asset at its price, the IVA to 6900', async () => {
    const c = await classify(assetInCash, {
      answers: { gasto_vs_activo: 'activo_fijo', efectivo_no_deducible: 'no_deducible' }, thresholds: keyAnswered,
    });
    expect(entryOf(c)).toEqual(['activo_fijo 1210 25000/0', 'gasto_no_deducible 6900 4000/0', 'cxp 2110 0/29000']);
    expect(c.lines[1].description).toMatch(/LIVA art\. 5/);
    expect(c.warnings.join(' ')).toMatch(/LISR art\. 27 fr\. III/);
    const inventory = await classify(assetInCash, {
      answers: { gasto_vs_activo: 'inventario', efectivo_no_deducible: 'no_deducible' }, thresholds: keyAnswered,
    });
    expect(entryOf(inventory)).toEqual(['inventario 1150 25000/0', 'gasto_no_deducible 6900 4000/0', 'cxp 2110 0/29000']);
  });

  it('under the default of that key, or answers that contradict each other, no answer moves the expense', async () => {
    const c = await classify(assetInCash, { answers: { gasto_vs_activo: 'activo_fijo', efectivo_no_deducible: 'no_deducible' } });
    expect(roleOf(c, 'activo_fijo')).toBeUndefined();
    expect(roleOf(c, 'gasto_no_deducible')).toBeUndefined();
    const fuel = await classify(
      { formaPago: '01', subtotal: 5000, iva: 800, total: 5800, claveProdServ: '15101514' },
      { answers: { efectivo_no_deducible: 'gasto', combustible_efectivo: 'no_deducible' } }
    );
    expect(roleOf(fuel, 'gasto_no_deducible')).toBeUndefined();
  });

  it('on books that keep no cash-basis IVA the creditable line goes with the expense too', async () => {
    const c = await classify(
      { formaPago: '01', subtotal: 5000, iva: 800, total: 5800 },
      { answers: { efectivo_no_deducible: 'no_deducible' }, cashBasisVat: false }
    );
    expect(entryOf(c)).toEqual(['gasto_no_deducible 6900 5800/0', 'cxp 2110 0/5800']);
  });

  it('withholdings keep their lines: only the IVA transferred joins the expense', async () => {
    // 10,000.00 + 1,600.00 − 1,000.00 ISR − 1,066.67 IVA withheld = 9,533.33 in cash.
    const c = await classify(
      { formaPago: '01', subtotal: 10000, iva: 1600, isrRet: 1000, ivaRet: 1066.67, total: 9533.33 },
      { answers: { efectivo_no_deducible: 'no_deducible' } }
    );
    const lines = entryOf(c);
    expect(lines[0]).toBe('gasto_no_deducible 6900 11600/0');
    expect(lines.some((l) => /^iva_(acreditable|pendiente_acreditar) /.test(l))).toBe(false);
    expect(lines).toContain('cxp 2110 0/9533.33');
  });

  it('a restaurant meal under the panel answer «no_deducible»: the whole 2,320.00 to 6900', async () => {
    // Fixture description stays in Spanish: it is invoice data matched by the Spanish-language rules.
    const c = await classify(
      { descripcion: 'Consumo de alimentos en restaurante', claveProdServ: '90101501', subtotal: 2000, iva: 320, total: 2320 },
      { answers: { consumo_restaurante: 'no_deducible' } }
    );
    expect(entryOf(c)).toEqual(['gasto_no_deducible 6900 2320/0', 'cxp 2110 0/2320']);
  });

  it('suggests the 8.5% split for restaurant meals', async () => {
    // Fixture description stays in Spanish: it is invoice data matched by the Spanish-language rules.
    const c = await classify({ descripcion: 'Consumo de alimentos en restaurante', claveProdServ: '90101501', subtotal: 2000, iva: 320, total: 2320 });
    const d = c.decisions.find((x) => x.id === 'consumo_restaurante');
    expect(d!.severity).toBe('advisory');
    expect(d!.default).toBe('split_85');
    // Advisory does not block the record
    expect(c.verdict).toBe('ready');
  });

  it('asks about the vendor when it does not exist in the catalog', async () => {
    const c = await classify({}, { vendorExists: false });
    expect(c.decisions.some((d) => d.id === 'proveedor_nuevo')).toBe(true);
    expect(c.verdict).toBe('needs_input');
  });

  it('asks when the period is closed', async () => {
    const c = await classify({}, { periodOpen: false });
    expect(c.decisions.some((d) => d.id === 'periodo_cerrado')).toBe(true);
  });

  it('asks when the SAT reports the CFDI as cancelled', async () => {
    const c = await classify({}, { satStatus: 'cancelado' });
    const d = c.decisions.find((x) => x.id === 'cfdi_cancelado');
    expect(d!.default).toBe('rechazar');
  });

  it('warns if the CFDI was not validated against the SAT', async () => {
    const c = await classify({}, { satStatus: 'sin_validar' });
    expect(c.warnings.some((w) => /has not been validated/.test(w))).toBe(true);
  });
});

describe('integrity', () => {
  it('every proposed entry balances', async () => {
    const scenarios: CfdiOpts[] = [
      {},
      { metodoPago: 'PPD' },
      { emisor: ENTITY.entityRfc, receptor: 'CLI010101AAA' },
      { emisor: ENTITY.entityRfc, receptor: 'CLI010101AAA', metodoPago: 'PPD' },
      { tipo: 'E', relacion: { tipo: '01', uuid: 'F-1' } },
      { tipo: 'E', relacion: { tipo: '07', uuid: 'A-1' } },
      { tipo: 'E', emisor: ENTITY.entityRfc, receptor: 'CLI010101AAA', relacion: { tipo: '01', uuid: 'F-1' } },
      { isrRet: 100, ivaRet: 106.67, total: 953.33 },
      { ieps: 80, total: 1240 },
      { descripcion: 'Anticipo de servicios', claveProdServ: '84111506' },
    ];
    for (const s of scenarios) {
      const c = await classify(s);
      if (c.lines.length === 0) continue;
      const t = totals(c.lines);
      expect(t.debits, `imbalance in ${c.case?.id}`).toBeCloseTo(t.credits, 2);
    }
  });

  it('BLOCKS a CFDI whose total does not match its parts', async () => {
    const c = await classify({ subtotal: 1000, iva: 160, total: 9999 });
    expect(c.verdict).toBe('blocked');
    expect(c.reason).toMatch(/does not balance/);
  });

  it('reports roles without a configured account', async () => {
    const c = await classifyXml(cfdi(), {
      ...ENTITY, roleMap: new Map(), satStatus: 'vigente', vendorExists: true, periodOpen: true,
    });
    expect(c.verdict).toBe('needs_input');
    expect(c.missingRoles).toContain('gasto');
    expect(c.reason).toMatch(/Missing accounts/);
  });

  // MNE-001-894 (#1073), part 1: USD at 18.50, 1,000.00 + 160.00, whose figures the classifier proposed as pesos.
  it('holds a received CFDI in another currency on a decision that names it, proposes no entry, and its notice is true', async () => {
    const c = await classify({ moneda: 'USD', metodoPago: 'PPD' });
    expect(c.facts.esMonedaExtranjera).toBe(true);
    expect(c).toMatchObject({ verdict: 'needs_input', lines: [], missingRoles: [] });
    expect(c.decisions).toMatchObject([{
      id: 'received_foreign_currency', severity: 'blocking', basis: 'NIF B-15', topic: 'received_cfdi_exchange_rate',
      options: [{ value: 'document_rate' }, { value: 'published_rate' }],
    }]);
    expect(c.decisions[0].question).toBe(
      'CFDI in USD at an exchange rate of 18.5, and the books are kept in MXN. At which exchange rate is it recorded? ' +
        'The firm answers received_cfdi_exchange_rate in the panel.'
    );
    expect(c.warnings).toEqual([
      'CFDI in USD at an exchange rate of 18.5, and the books are kept in MXN: the amounts of this CFDI are in USD and are NOT converted to MXN.',
    ]);
  });

  it('a CFDI in another currency with no TipoCambio states no rate: the hold says so, never «exchange rate of 1»', async () => {
    const c = await classifyXml(cfdi({ moneda: 'USD' }).replace('TipoCambio="18.50"', ''), {
      ...ENTITY, roleMap: ROLE_MAP, satStatus: 'vigente', vendorExists: true, periodOpen: true,
    });
    expect(c.facts).toMatchObject({ moneda: 'USD', tipoCambio: 1, exchangeRateMissing: true });
    expect(c.decisions[0].question).toBe(
      'CFDI in USD that states no exchange rate (TipoCambio), and the books are kept in MXN. At which exchange rate is it recorded? ' +
        'The firm answers received_cfdi_exchange_rate in the panel.'
    );
    expect((await classify()).facts.exchangeRateMissing).toBeUndefined();
  });

  // Part 2: once the door has the firm's rate, the classifier proposes the CFDI's own figures and says how they are posted.
  it('with the rate the firm chose it proposes the entry in the CFDI\'s currency and its notice names the rate and the answer', async () => {
    const c = await classify({ moneda: 'USD', metodoPago: 'PPD' }, { foreignRate: { rate: '18.4', basis: 'published_rate' } });
    expect(c).toMatchObject({ verdict: 'ready', decisions: [] });
    expect([roleOf(c, 'gasto')!.debit, roleOf(c, 'iva_pendiente_acreditar')!.debit, roleOf(c, 'cxp')!.credit]).toEqual([1000, 160, 1160]);
    expect(c.warnings).toEqual([
      'CFDI in USD at an exchange rate of 18.5, and the books are kept in MXN: its entry is posted converted to MXN at 18.4 ' +
        '(received_cfdi_exchange_rate = published_rate), each line with its amount in USD.',
    ]);
    // An issued CFDI is not this door's: its notice stays the one that says nothing is converted.
    const issued = await classify({ moneda: 'USD', emisor: ENTITY.entityRfc, receptor: PROVEEDOR }, { foreignRate: { rate: '18.4', basis: 'published_rate' } });
    expect(issued.facts.direction).toBe('emitido');
    expect(issued.warnings.filter((w) => /CFDI in USD/.test(w))).toEqual([
      'CFDI in USD at an exchange rate of 18.5, and the books are kept in MXN: the amounts of this CFDI are in USD and are NOT converted to MXN.',
    ]);
  });

  it('the currency is foreign to the ENTITY: books in USD take a USD CFDI as before and hold one in MXN', async () => {
    const own = await classify({ moneda: 'USD' }, { functionalCurrency: 'USD' });
    expect(own.verdict).toBe('ready');
    expect(roleOf(own, 'cxp')!.credit).toBe(1160);
    expect(own.warnings.some((w) => /NOT converted/.test(w))).toBe(false);
    const mexican = await classify({}, { functionalCurrency: 'USD' });
    expect(mexican.decisions.map((d) => d.id)).toEqual(['received_foreign_currency']);
  });

  // MNE-001-999 (#1073): a received invoice of 1,000.00 + 160.00 whose CfdiRelacionados make it the purchase a second time.
  it('holds a received invoice that applies an advance (07), in any node, with no option and no entry', async () => {
    const advance = '0A0A0A0A-0000-4000-8000-000000000999';
    for (const o of [{ relacion: { tipo: '07', uuid: advance } }, { relacion: { tipo: '02', uuid: 'X' }, moreRelations: [{ tipo: '07', uuid: advance }] }]) {
      const c = await classify(o);
      expect(c).toMatchObject({ verdict: 'needs_input', lines: [], case: { id: 'ingreso_recibido_pue' } });
      expect(c.decisions).toMatchObject([{ id: 'received_applies_advance', severity: 'blocking', options: [] }]);
      expect(c.decisions[0].question).toMatch(/^This invoice applies an advance \(TipoRelacion 07\) of CFDI 0A0A0A0A-0000-4000-8000-000000000999: /);
    }
  });

  it('holds a received invoice that substitutes (04) a bill the door found live, naming it; with none found it is the purchase', async () => {
    const node = { tipo: '04', uuid: '0B0B0B0B-0000-4000-8000-000000000999' };
    const c = await classify({ relacion: node }, { substitutedBill: { uuid: node.uuid, billNumber: 'BILL-000007', status: 'posted' } });
    expect(c).toMatchObject({ verdict: 'needs_input', lines: [] });
    expect(c.decisions).toMatchObject([{ id: 'received_substitutes_live_bill', severity: 'blocking', options: [] }]);
    expect(c.decisions[0].question).toBe(
      'This invoice substitutes (TipoRelacion 04) CFDI 0B0B0B0B-0000-4000-8000-000000000999, which is bill BILL-000007, still posted: ' +
        'posting it would record the purchase twice. Void that bill first (`mnemosine bill void BILL-000007 --reason <text>`) and run this CFDI again.'
    );
    const free = await classify({ relacion: node });
    expect(free).toMatchObject({ verdict: 'ready', decisions: [] });
    expect([roleOf(free, 'gasto')!.debit, roleOf(free, 'cxp')!.credit]).toEqual([1000, 1160]);
  });

  // MNE-001-1032 (#1073): the live bill is reached through another CFDI of the chain A ← B ← C.
  it('names the CFDIs between the invoice and the live bill it substitutes along a chain', async () => {
    const node = { tipo: '04', uuid: '0B0B0B0B-0000-4000-8000-000000001032' };
    const bill = { uuid: '0A0A0A0A-0000-4000-8000-000000001032', billNumber: 'BILL-000032', status: 'posted', through: [node.uuid] };
    const c = await classify({ relacion: node }, { substitutedBill: bill });
    expect(c.decisions).toMatchObject([{ id: 'received_substitutes_live_bill', severity: 'blocking', options: [] }]);
    expect(c.decisions[0].question).toMatch(
      /^This invoice substitutes \(TipoRelacion 04\), through CFDI 0B0B0B0B-0000-4000-8000-000000001032, CFDI 0A0A0A0A-0000-4000-8000-000000001032, which is bill BILL-000032, still posted: /
    );
  });

  // MNE-001-1027 (#1073): the original of 1,000.00 + 160.00 that a later received invoice substitutes.
  it('holds a received invoice the door found substituted, naming its substitute, ahead of its own 07; an issued one is not', async () => {
    const substitute = '0C0C0C0C-0000-4000-8000-000000001027';
    const c = await classify({ relacion: { tipo: '07', uuid: 'X' } }, { substitutedBy: substitute });
    expect(c).toMatchObject({ verdict: 'needs_input', lines: [] });
    expect(c.decisions).toMatchObject([{ id: 'received_substituted_by', severity: 'blocking', options: [] }]);
    expect(c.decisions[0].question).toBe(
      'This invoice was substituted (TipoRelacion 04) by CFDI 0C0C0C0C-0000-4000-8000-000000001027, of the same issuer: the substitute is the ' +
        'purchase, and posting this one too would record it twice. Reject this CFDI, or reject its substitute and run this one again.'
    );
    const issued = await classify({ emisor: ENTITY.entityRfc, receptor: PROVEEDOR }, { substitutedBy: substitute });
    expect(issued.decisions.map((d) => d.id)).not.toContain('received_substituted_by');
  });

  it('the two holds are a received invoice\'s alone: an issued one, and a received egreso, keep their own cases', async () => {
    const issued = await classify({ emisor: ENTITY.entityRfc, receptor: PROVEEDOR, relacion: { tipo: '07', uuid: 'X' } });
    expect(issued.decisions.map((d) => d.id)).not.toContain('received_applies_advance');
    const egreso = await classify({ tipo: 'E', relacion: { tipo: '07', uuid: 'X' } });
    expect(egreso.case!.id).toBe('egreso_recibido_aplicacion_anticipo');
    expect(egreso.decisions.map((d) => d.id)).not.toContain('received_applies_advance');
  });

  it('an issued CFDI in another currency keeps its proposal, and no longer says its amounts are in the functional currency', async () => {
    const c = await classify({ moneda: 'USD', emisor: ENTITY.entityRfc, receptor: PROVEEDOR });
    expect(c.facts.direction).toBe('emitido');
    expect(c.decisions.map((d) => d.id)).not.toContain('received_foreign_currency');
    expect(c.lines.length).toBeGreaterThan(0);
    expect(c.warnings.filter((w) => /USD/.test(w))).toEqual([
      'CFDI in USD at an exchange rate of 18.5, and the books are kept in MXN: the amounts of this CFDI are in USD and are NOT converted to MXN.',
    ]);
  });
});

// MNE-001-1002 (#1318): the advance case has no expense line, so «gasto» had nowhere to land.
describe('an advance answered «gasto» (the service was already received)', () => {
  const ADVANCE = { descripcion: 'Anticipo de servicios', claveProdServ: '84111506' };
  const entry = (c: Awaited<ReturnType<typeof classify>>) => c.lines.map((l) => `${l.accountCode} ${l.debit ?? 0}/${l.credit ?? 0}`);

  it('unanswered, it waits on anticipo_o_gasto with the advance entry proposed', async () => {
    const c = await classify(ADVANCE);
    expect(c.case!.id).toBe('ingreso_recibido_anticipo');
    expect(c.verdict).toBe('needs_input');
    expect(c.decisions.map((d) => d.id)).toContain('anticipo_o_gasto');
  });

  it('PUE: the expense case, 1,000.00 to the gasto role and 160.00 parked as any expense\'s IVA; it waits no more', async () => {
    const c = await classify(ADVANCE, { answers: { anticipo_o_gasto: 'gasto' } });
    expect(c.case!.id).toBe('ingreso_recibido_pue');
    expect(entry(c)).toEqual(['6100 1000/0', '1135 160/0', '2110 0/1160']);
    expect(c.decisions.map((d) => d.id)).not.toContain('anticipo_o_gasto');
    expect(c.verdict).toBe('ready');
  });

  it('PPD: the expense case of a PPD', async () => {
    const c = await classify({ ...ADVANCE, metodoPago: 'PPD' }, { answers: { anticipo_o_gasto: 'gasto' } });
    expect(c.case!.id).toBe('ingreso_recibido_ppd');
    expect(entry(c)).toEqual(['6100 1000/0', '1135 160/0', '2110 0/1160']);
  });

  it('the answer names the role: a merchandise vendor on direct-cost books does not take it to cost of sales', async () => {
    const c = await classify(ADVANCE, {
      answers: { anticipo_o_gasto: 'gasto' }, merchandiseVendor: true,
      thresholds: { ...DEFAULT_THRESHOLDS, inventoryPolicy: 'directo' },
    });
    expect(roleOf(c, 'gasto')!.debit).toBe(1000);
    expect(roleOf(c, 'costo_ventas')).toBeUndefined();
  });

  it('answered «anticipo», the advance case as before', async () => {
    const c = await classify(ADVANCE, { answers: { anticipo_o_gasto: 'anticipo' } });
    expect(c.case!.id).toBe('ingreso_recibido_anticipo');
    expect(entry(c)).toEqual(['1190 1000/0', '1130 160/0', '2110 0/1160']);
  });
});
