import { describe, it, expect } from 'vitest';
import {
  DiotFormatoNoFundamentado,
  DiotNoEntregable,
  SERIALIZADOR_SAT,
} from '../../../src/services/sat/diot/serializador.js';
import {
  LAYOUT_ANSWERS,
  SAT_SOURCE,
  returnsAboveActs,
  borderRegionOfMonth,
  layoutForYear,
  serializeSatBatch,
  toWholeUnits,
} from '../../../src/services/sat/diot/sat-batch.js';
import { desgloseCero, type Desglose } from '../../../src/services/sat/diot/desglose.js';
import type { DiotConstruida, RenglonDiot } from '../../../src/services/sat/diot/modelo.js';
import type { TerceroDiot } from '../../../src/services/sat/diot/tercero.js';
import { proportionFindings } from '../../../src/services/sat/diot/diot-service.js';
import type { KeyedText } from '../../../src/utils/errors.js';

// ============================================================
// MNE-001-055 · #307 · The SAT batch file against a hand-built example
//
// EXPECTED was written BY HAND from the SAT instructivo (Enero 2025, §3.1–§3.5,
// cited in sat-batch.ts), not copied from the serializer's output. Field by
// field, 54 per record, 1-based:
//   1 third-party type · 2 operation · 3 RFC · 4 foreign tax id · 5 foreign
//   name · 6 country · 7 other jurisdiction · 8–17 value of acts (northern
//   border, southern border, 16 %, customs import, import of intangibles and
//   services; value + returns each) · 18–27 creditable IVA (same five, two
//   boxes each: exclusively taxed, proportion) · 28–47 non-creditable IVA ·
//   48 IVA withheld · 49 exempt imports · 50 exempt · 51 0 % · 52–53 not
//   subject · 54 tax effects given (01 yes).
//
// Row 1, national, several rates and an exempt purchase:
//   16 % 1000.50 → field 12 = 1000 (50 cents go down, CFF art. 20)
//   IVA 160.08 → field 22 = 160 · withheld 10.67 → 48 = 11
//   exempt 99.49 → 50 = 99 · 0 % 250.51 → 51 = 251
// Row 2, foreign, services at 16 % are an import: 2000 → 16, IVA 320 → 26,
//   exempt import 100 → 49.
// Row 3, global: operation 87 and XAXX010101000 whatever the vendor file says;
//   500.51 → 12 = 501, IVA 80.08 → 22 = 80.
// ============================================================

const EXPECTED =
  '04|85|ABC010101AA1|||||||||1000||||||||||160||||||||||||||||||||||||||11||99|251|||01\r\n' +
  '05|03||US123456789|Cloud Services Inc|USA||||||||||2000||||||||||320|||||||||||||||||||||||100|||||01\r\n' +
  '15|87|XAXX010101000|||||||||501||||||||||80||||||||||||||||||||||||||||||||01';

const row = (party: TerceroDiot, fill: (d: Desglose) => void, withheld = '0.0000'): RenglonDiot => {
  const breakdown = desgloseCero();
  fill(breakdown);
  return { tercero: party, desglose: breakdown, ivaRetenido: withheld, documentos: [] };
};

const origin = { tipoTercero: 'declarado', tipoOperacion: 'declarado' } as const;

const diot = (): DiotConstruida => ({
  periodo: { anio: 2026, mes: 4, desde: '2026-04-01', hasta: '2026-04-30' },
  rfc: 'AAA010101AA1',
  razonSocial: 'Contribuyente de prueba',
  renglones: [
    row(
      { vendorId: 'v1', nombre: 'Papelería del Centro', tipoTercero: '04', tipoOperacion: '85', rfc: 'ABC010101AA1', procedencia: origin },
      (d) => {
        d.tasa16 = { base: '1000.5000', iva: '160.0800' };
        d.tasa0 = { base: '250.5100', iva: '0.0000' };
        d.exento = { base: '99.4900', iva: '0.0000' };
      },
      '10.6700'
    ),
    row(
      {
        vendorId: 'v2',
        nombre: 'Cloud Services Inc',
        tipoTercero: '05',
        tipoOperacion: '03',
        idFiscalExtranjero: 'US123456789',
        paisResidencia: 'usa',
        nacionalidad: 'Estadounidense',
        procedencia: origin,
      },
      (d) => {
        d.tasa16 = { base: '2000.0000', iva: '320.0000' };
        d.exento = { base: '100.0000', iva: '0.0000' };
      }
    ),
    row(
      { vendorId: 'v3', nombre: 'Público en general', tipoTercero: '15', tipoOperacion: '85', rfc: 'XAXX010101000', procedencia: origin },
      (d) => {
        d.tasa16 = { base: '500.5100', iva: '80.0800' };
      }
    ),
  ],
  totales: { desglose: desgloseCero(), ivaRetenido: '10.6700', ivaAcreditablePagado: '560.1600', terceros: 3, documentos: 0 },
  politicas: [{ clave: 'diot_creditable_iva_proportion', valor: 'taxed_only', definida: false }],
  hallazgos: [],
});

const refusal = (d: DiotConstruida): string => {
  try {
    SERIALIZADOR_SAT.serializar(d);
  } catch (e) {
    expect(e).toBeInstanceOf(DiotNoEntregable);
    return (e as Error).message;
  }
  return expect.unreachable('the serializer had to refuse');
};

describe('the SAT batch file (2025 layout)', () => {
  it('matches the hand-built example byte for byte', () => {
    expect(SERIALIZADOR_SAT.serializar(diot())).toBe(EXPECTED);
    expect(SERIALIZADOR_SAT.esArchivoDeclarable).toBe(true);
  });

  it('rounds to whole pesos by CFF art. 20: 1–50 cents down, 51–99 up', () => {
    expect(toWholeUnits('10.5000')).toBe('10');
    expect(toWholeUnits('10.5100')).toBe('11');
    expect(toWholeUnits('10.5050')).toBe('11');
    expect(toWholeUnits('10.4999')).toBe('10');
    expect(toWholeUnits('0.0000')).toBe('0');
  });

  it('fills the IVA box with 0 when the value is declared and the IVA is nil', () => {
    const d = diot();
    d.renglones = [d.renglones[0]];
    d.renglones[0].desglose.tasa16.iva = '0.0000';
    expect(SERIALIZADOR_SAT.serializar(d).split('|')[21]).toBe('0');
  });

  it('refuses a period before the first grounded layout', () => {
    const d = diot();
    d.periodo = { anio: 2024, mes: 12, desde: '2024-12-01', hasta: '2024-12-31' };
    expect(layoutForYear(2024)).toBeNull();
    expect(() => SERIALIZADOR_SAT.serializar(d)).toThrow(DiotFormatoNoFundamentado);
  });

  it('refuses 8 % purchases while the entity has declared no border region (MNE-001-1200)', () => {
    const d = diot();
    d.renglones[0].desglose.tasa8 = { base: '100.0000', iva: '8.0000' };
    expect(refusal(d)).toContain('the entity has not declared its border region');
  });

  it('refuses rates the layout does not name, never folding them into 16 %', () => {
    const d = diot();
    d.renglones[0].desglose.otras = [{ etiqueta: '11.00', base: '100.0000', iva: '11.0000' }];
    expect(refusal(d)).toContain('11.00');
  });

  it('names every third party the layout cannot express, not only the first', () => {
    const d = diot();
    d.renglones[1].tercero.tipoOperacion = '85';
    d.renglones[1].tercero.paisResidencia = 'ZZZ';
    const msg = refusal(d);
    expect(msg).toContain('operation type 85');
    expect(msg).toContain('ZZZ');
  });

  it('writes the place of a ZZZ country in field 7, and refuses ZZZ without it (decision review #1516)', () => {
    const d = diot();
    d.renglones[1].tercero.paisResidencia = 'ZZZ';
    d.renglones[1].tercero.foreignJurisdiction = 'Isla|Sintetica';
    expect(SERIALIZADOR_SAT.serializar(d).split('\r\n')[1].split('|').slice(5, 7)).toEqual(['ZZZ', 'Isla Sintetica']);
    delete d.renglones[1].tercero.foreignJurisdiction;
    expect(refusal(d)).toContain('--other-jurisdiction');
  });

  it('refuses a three-letter country the §5 catalogue does not list', () => {
    const d = diot();
    d.renglones[1].tercero.paisResidencia = 'MEX';
    expect(refusal(d)).toContain('"MEX"');
  });

  it('refuses when the entity applies the LIVA art. 5-V proportion', () => {
    const d = diot();
    d.politicas = [{ clave: 'diot_creditable_iva_proportion', valor: 'block', definida: true }];
    expect(refusal(d)).toContain('art. 5 frac. V');
  });

  it('refuses an amount wider than 14 digits', () => {
    const d = diot();
    d.renglones[0].desglose.tasa0.base = '123456789012345.0000';
    expect(refusal(d)).toContain('14 positions');
  });

  it('refuses a negative net naming the returns fields, not the field width', () => {
    const d = diot();
    d.renglones[0].desglose.tasa0.base = '-5.0000';
    const msg = refusal(d);
    expect(msg).toContain('returns, discounts and rebates');
    expect(msg).not.toContain('14 positions');
  });

  it('refuses a third party whose month nets negative once, with every field and the bill of the undone payment (MNE-001-682)', () => {
    const d = diot();
    const taken = { base: '-1000.0000', iva: '-160.0000' };
    d.renglones = [d.renglones[0]];
    d.renglones[0].desglose = { ...desgloseCero(), tasa16: taken };
    d.renglones[0].ivaRetenido = '-106.6700';
    d.renglones[0].documentos = [{
      billId: 'b1', billNumber: 'BILL-UNDONE', metodo: 'PPD', origenDelMetodo: 'cfdi', ivaPagado: '-160.0000',
      ivaRetenido: '-106.6700', desglose: { ...desgloseCero(), tasa16: taken },
    }];
    const { refusals } = serializeSatBatch(d, { proportion: 'taxed_only' });
    expect(refusals).toHaveLength(1);
    // A key since MNE-001-726: every field, in order, and the bill of the undone payment.
    expect(refusals[0].message).toMatchObject({
      key: 'error.DIOT_NO_ENTREGABLE.sat_batch.negative_net',
      params: { anyUndone: 'yes', undone: 'BILL-UNDONE' },
    });
    expect(refusals[0].message.lists?.fields.items.map((i) => (i as KeyedText).params)).toEqual([
      { field: 12, amount: '-1000.0000' },
      { field: 22, amount: '-160.0000' },
      { field: 48, amount: '-106.6700' },
    ]);
  });

  // MNE-001-791 · §3.2 fields 9, 11, 13 and 17, «igual o menor que el valor del campo anterior».
  describe('a received credit note', () => {
    /** A row with one bill's amounts and one note's (written positive, held negative), its totals net of both. */
    const withNote = (r: RenglonDiot, box: 'tasa16' | 'tasa8' | 'tasa0', bill: [string, string], note: [string, string]): RenglonDiot => {
      const part = (base: number, iva: number): Desglose => ({ ...desgloseCero(), [box]: { base: base.toFixed(4), iva: iva.toFixed(4) } });
      const [paid, back] = [part(Number(bill[0]), Number(bill[1])), part(-Number(note[0]), -Number(note[1]))];
      return {
        ...r,
        desglose: part(Number(bill[0]) - Number(note[0]), Number(bill[1]) - Number(note[1])),
        ivaRetenido: '0.0000',
        documentos: [
          { billId: 'b1', billNumber: 'BILL-1', metodo: 'PUE', origenDelMetodo: 'cfdi', ivaPagado: paid[box].iva, ivaRetenido: '0.0000', desglose: paid },
          { billId: 'b1', billNumber: 'BILL-1 (note)', creditNote: 'NOTE-1', ivaPagado: back[box].iva, ivaRetenido: '0.0000', desglose: back },
        ],
      };
    };
    const fields = (d: DiotConstruida, ...at: number[]): string[] => {
      const record = SERIALIZADOR_SAT.serializar(d).split('\r\n')[0].split('|');
      return at.map((i) => record[i - 1]);
    };

    it('at 16 %: the acts in field 12, the note unsigned in 13, the net IVA in 22', () => {
      const d = diot();
      d.renglones = [withNote(d.renglones[0], 'tasa16', ['1000', '160'], ['100', '16'])];
      expect(fields(d, 12, 13, 22)).toEqual(['1000', '100', '144']);
      expect(returnsAboveActs(d.renglones)).toEqual([]);
    });

    it('at 8 %: fields 8, 9 and 18 of the northern region, 10, 11 and 20 of the southern', () => {
      const d = diot();
      d.renglones = [withNote(d.renglones[0], 'tasa8', ['1000', '80'], ['100', '8'])];
      d.borderRegion = { region: 'northern', from: '2026-01-01' };
      expect(fields(d, 8, 9, 18, 13)).toEqual(['1000', '100', '72', '']);
      d.borderRegion = { region: 'southern', from: '2026-01-01' };
      expect(fields(d, 10, 11, 20, 9)).toEqual(['1000', '100', '72', '']);
    });

    it('of a foreign supplier: fields 16, 17 and 26', () => {
      const d = diot();
      d.renglones = [withNote(d.renglones[1], 'tasa16', ['1000', '160'], ['100', '16'])];
      expect(fields(d, 16, 17, 26, 13)).toEqual(['1000', '100', '144', '']);
    });

    it('under the workpaper proportion: the net IVA is what is split between fields 23 and 36', () => {
      const d = diot();
      d.renglones = [withNote(d.renglones[0], 'tasa16', ['1000', '160'], ['100', '16'])];
      d.politicas = [{ clave: 'diot_creditable_iva_proportion', valor: 'workpaper_proration', definida: true }];
      d.proration = { taxedActs: '1.0000', totalActs: '2.0000', factor: '0.500000' } as DiotConstruida['proration'];
      expect(fields(d, 12, 13, 22, 23, 36)).toEqual(['1000', '100', '', '72', '72']);
    });

    it('above the acts: 13 stops at 12 and 22 at zero, and what no field holds is returned by name', () => {
      const d = diot();
      d.renglones = [withNote(d.renglones[0], 'tasa16', ['50', '8'], ['100', '16'])];
      expect(fields(d, 12, 13, 22)).toEqual(['50', '50', '0']);
      expect(returnsAboveActs(d.renglones)).toMatchObject([{ base: '50.00', iva: '8.00', notes: [{ creditNote: 'NOTE-1' }] }]);
    });

    it('is measured against the record, not the vendor: another vendor of the same RFC has room for it', () => {
      const d = diot();
      const second = withNote(d.renglones[0], 'tasa16', ['1000', '160'], ['0', '0']);
      second.documentos.pop();
      d.renglones = [withNote(d.renglones[0], 'tasa16', ['50', '8'], ['100', '16']), second];
      expect(fields(d, 12, 13, 22)).toEqual(['1050', '100', '152']);
      expect(returnsAboveActs(d.renglones)).toEqual([]);
    });

    it('at 0 %: the layout has no returns field, so field 51 is net of it, never below zero', () => {
      const d = diot();
      d.renglones = [withNote(d.renglones[0], 'tasa0', ['300', '0'], ['100', '0'])];
      expect(fields(d, 13, 51)).toEqual(['', '200']);
      d.renglones = [withNote(d.renglones[0], 'tasa0', ['300', '0'], ['400', '0'])];
      expect(fields(d, 51)).toEqual(['']);
      expect(returnsAboveActs(d.renglones)).toMatchObject([{ base: '100.00', iva: '0.00' }]);
    });

    it('does not hide an undone payment: the negative acts are still refused, naming the bill and not the note', () => {
      const d = diot();
      d.renglones = [withNote(d.renglones[0], 'tasa16', ['-1000', '-160'], ['100', '16'])];
      const { refusals } = serializeSatBatch(d, { proportion: 'taxed_only' });
      expect(refusals).toHaveLength(1);
      expect(refusals[0].message.params).toMatchObject({ undone: 'BILL-1' });
    });

    it('with no acts of any vendor in the month there is no file', () => {
      const d = diot();
      d.renglones = [withNote(d.renglones[0], 'tasa16', ['0', '0'], ['100', '16'])];
      d.renglones[0].documentos.shift();
      expect(refusal(d)).toContain('no third parties');
    });
  });

  it('answers the seven layout questions, each from the cited SAT source', () => {
    expect(LAYOUT_ANSWERS).toHaveLength(7);
    expect(SAT_SOURCE.url).toMatch(/^https:\/\/www\.sat\.gob\.mx\//);
    expect(SAT_SOURCE.consulted).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    for (const a of LAYOUT_ANSWERS) expect(a.section).toMatch(/§\d/);
  });

  it('writes one record per key: every global supplier and two records with one RFC add up before rounding', () => {
    const d = diot();
    const global2 = row(
      { vendorId: 'v4', nombre: 'Mostrador', tipoTercero: '15', tipoOperacion: '85', rfc: 'XAXX010101000', procedencia: origin },
      (b) => {
        b.tasa16 = { base: '0.5000', iva: '0.0800' };
      }
    );
    const sameRfc = row(
      { vendorId: 'v5', nombre: 'Papelería del Centro (sucursal)', tipoTercero: '04', tipoOperacion: '85', rfc: 'ABC010101AA1', procedencia: origin },
      (b) => {
        b.tasa16 = { base: '0.4000', iva: '0.0600' };
      },
      '0.4000'
    );
    d.renglones.push(global2, sameRfc);
    const lines = SERIALIZADOR_SAT.serializar(d).split('\r\n');
    expect(lines).toHaveLength(3);
    const national = lines[0].split('|');
    // 1000.50 + 0.40 = 1000.90 → 1001 (each part rounded alone would give 1000)
    expect([national[11], national[21], national[47]]).toEqual(['1001', '160', '11']);
    // 500.51 + 0.50 = 501.01 → 501; IVA 80.08 + 0.08 = 80.16 → 80
    expect(lines[2].split('|').slice(0, 3)).toEqual(['15', '87', 'XAXX010101000']);
    expect(lines[2].split('|')[11]).toBe('501');
  });

  it('refuses 0 % acts of a foreign supplier instead of writing them in the domestic 0 % field', () => {
    const d = diot();
    d.renglones[1].desglose.tasa0 = { base: '300.0000', iva: '0.0000' };
    expect(refusal(d)).toContain('from a foreign vendor');
  });

  it('leaves the IVA box empty when the value rounds to zero (§3.3: only when the value is above zero)', () => {
    const d = diot();
    d.renglones = [d.renglones[0]];
    d.renglones[0].desglose.tasa16 = { base: '0.4000', iva: '0.0000' };
    const fields = SERIALIZADOR_SAT.serializar(d).split('|');
    expect([fields[11], fields[21]]).toEqual(['0', '']);
  });

  it('refuses an IVA with no value of acts instead of dropping it', () => {
    const d = diot();
    d.renglones[0].desglose.tasa16 = { base: '0.0000', iva: '16.0000' };
    expect(refusal(d)).toContain('with no value of acts');
  });

  // Decision review #1511 · §3.5, re-read 2026-12-17: field 52 «Actos o actividades no objeto del IVA
  // realizados en territorio nacional», field 53 the same «por no contar con establecimiento en territorio
  // nacional», which is a non-resident supplier's.
  it('writes not-subject acts in field 52 for a national supplier and in field 53 for a foreign one', () => {
    const d = diot();
    d.renglones[0].desglose.notSubject = { base: '1000.4900', iva: '0.0000' };
    d.renglones[1].desglose.notSubject = { base: '300.5100', iva: '0.0000' };
    const [national, foreign] = SERIALIZADOR_SAT.serializar(d).split('\r\n').map((l) => l.split('|'));
    expect(national.slice(49, 53)).toEqual(['99', '251', '1000', '']);
    expect(foreign.slice(48, 53)).toEqual(['100', '', '', '', '301']);
  });

  it('refuses a country that is not a three-letter key of the §5 catalogue', () => {
    const d = diot();
    d.renglones[1].tercero.paisResidencia = 'US';
    expect(refusal(d)).toContain('"US"');
  });
});

// ============================================================
// MNE-001-918 (#1075) · THE IVA PAID AND NOT CREDITABLE GOES IN ITS §3.4 BOX
//
// SAT instructivo, Enero 2025, re-read 2026-12-09: §3.4 «IVA no acreditable»
// gives each group four boxes (proportion, «no cumple con requisitos»,
// exempt, not subject); the 16 % group is fields 36–39, so «no cumple con
// requisitos» is field 37; the import of intangibles and services, 44–47, so
// 45. Hand figures: the meal of 2,000.00 + 320.00 credits 27.20 and not
// 292.80 → 12 = 2000, 22 = 27, 37 = 320 − 27 = 293.
// ============================================================

describe('the IVA not creditable (MNE-001-918, §3.4)', () => {
  const doc = (iva: string, notCreditable: string, base: string) => ({
    billId: `b-${base}`, billNumber: `BILL-${base}`, metodo: 'PUE' as const, origenDelMetodo: 'cfdi', ivaPagado: iva,
    ivaRetenido: '0.0000', nonCreditableVat: notCreditable,
    desglose: { ...desgloseCero(), tasa16: { base, iva } },
  });
  const national = (docs: ReturnType<typeof doc>[]): DiotConstruida => {
    const d = diot();
    d.renglones = [d.renglones[0]];
    d.renglones[0].desglose = docs.reduce(
      (acc, x) => ({ ...acc, tasa16: { base: String(Number(acc.tasa16.base) + Number(x.desglose.tasa16.base)), iva: String(Number(acc.tasa16.iva) + Number(x.desglose.tasa16.iva)) } }),
      desgloseCero()
    );
    d.renglones[0].ivaRetenido = '0.0000';
    d.renglones[0].documentos = docs;
    return d;
  };
  const fieldsOf = (d: DiotConstruida, i = 0) => SERIALIZADOR_SAT.serializar(d).split('\r\n')[i].split('|');

  it('the meal: 2000 of acts, 27 creditable in field 22 and 293 in field 37; the other §3.4 boxes stay empty', () => {
    const f = fieldsOf(national([doc('27.2000', '292.8000', '2000.0000')]));
    expect([f[11], f[21], f[36]]).toEqual(['2000', '27', '293']);
    expect(f.slice(27, 47).filter((x, i) => i !== 9 && x !== '')).toEqual([]);
    expect(f).toHaveLength(54);
  });

  it('the two boxes add to the rounded IVA paid: 27.50 + 292.50 writes 27 and 293', () => {
    const f = fieldsOf(national([doc('27.5000', '292.5000', '2000.0000')]));
    expect([f[21], f[36]]).toEqual(['27', '293']);
  });

  it('a non-deductible bill: 0 creditable and its whole IVA in field 37; documents of one record add before rounding', () => {
    const f = fieldsOf(national([doc('0.0000', '800.0000', '5000.0000'), doc('0.0000', '400.0000', '2500.0000')]));
    expect([f[11], f[21], f[36]]).toEqual(['7500', '0', '1200']);
  });

  it('a foreign supplier: field 45, the import of intangibles and services, beside fields 16 and 26', () => {
    const d = diot();
    d.renglones = [d.renglones[1]];
    d.renglones[0].desglose = { ...desgloseCero(), tasa16: { base: '5000.0000', iva: '0.0000' } };
    d.renglones[0].documentos = [doc('0.0000', '800.0000', '5000.0000')];
    const f = fieldsOf(d);
    expect([f[15], f[25], f[44], f[36]]).toEqual(['5000', '0', '800', '']);
  });

  it('a month that undid the payment nets negative: refused, field 37 named with the others', () => {
    const d = national([doc('-13.6000', '-146.4000', '-1000.0000')]);
    const { refusals } = serializeSatBatch(d, { proportion: 'taxed_only' });
    expect(refusals).toHaveLength(1);
    expect(refusals[0].message.lists?.fields.items.map((i) => (i as KeyedText).params?.field)).toEqual([12, 22, 37]);
  });
});

describe('diot_creditable_iva_proportion findings', () => {
  it('blocks the default when the ledger has exempt revenue, whether answered or not', () => {
    for (const defined of [true, false]) {
      const codes = proportionFindings({ value: 'taxed_only', defined }, '500.0000').map((h) => h.codigo);
      expect(codes).toContain('DIOT-EXEMPT-REVENUE-WITHOUT-PROPORTION');
    }
  });

  it('names the default when it was not answered, and says nothing once answered', () => {
    expect(proportionFindings({ value: 'taxed_only', defined: false }, '0').map((h) => h.severidad)).toEqual(['aviso']);
    expect(proportionFindings({ value: 'taxed_only', defined: true }, '0')).toEqual([]);
    expect(proportionFindings({ value: 'block', defined: true }, '500')).toEqual([]);
  });
});

// ============================================================
// MNE-001-1167 (#1075) · THE PROPORTION BOXES, AT THE IVA WORKPAPER'S PROPORTION
//
// SAT instructivo, Enero 2025, re-read 2026-12-15: §3.3 gives each group a
// second box, «Asociado a actividades por las cuales se aplicó una
// proporción» (16 %: field 23; import of intangibles and services: 27), and
// §3.4 a first box of the same name (16 %: field 36; intangibles: 44).
// Hand figures: May collected 3,000.00 taxed of 4,500.00 (LIVA art. 5o.
// fr. V, the paper's monthly proportion 0.666600). A vendor's 1,000.00 +
// 160.00: 160 × 0.6666 = 106.6560 → 23 = 107, 36 = 160 − 107 = 53,
// and field 22 (exclusively taxed) stays empty.
// ============================================================

describe('the proportion boxes (MNE-001-1167, §3.3 and §3.4)', () => {
  const may = {
    method: 'monthly' as const,
    reference: { desde: '2026-05-01', hasta: '2026-05-31' },
    taxedActs: '3000.0000',
    totalActs: '4500.0000',
    factor: '0.666600',
    paid: '160.0000',
    creditable: '106.6560',
  };
  const prorated = (fill: (d: Desglose) => void, party = 0): DiotConstruida => {
    const d = diot();
    d.renglones = [d.renglones[party]];
    d.renglones[0].desglose = desgloseCero();
    d.renglones[0].ivaRetenido = '0.0000';
    fill(d.renglones[0].desglose);
    d.politicas = [{ clave: 'diot_creditable_iva_proportion', valor: 'workpaper_proration', definida: true }];
    d.proration = may;
    return d;
  };
  const fieldsOf = (d: DiotConstruida) => SERIALIZADOR_SAT.serializar(d).split('|');

  it('a national vendor: 1000 of acts, 107 in field 23 and 53 in field 36; field 22 stays empty', () => {
    const f = fieldsOf(prorated((b) => { b.tasa16 = { base: '1000.0000', iva: '160.0000' }; }));
    expect([f[11], f[21], f[22], f[35]]).toEqual(['1000', '', '107', '53']);
    expect(f.slice(27, 47).filter((x, i) => i !== 8 && x !== '')).toEqual([]);
    expect(f).toHaveLength(54);
  });

  it('the proportion is the cut one of the paper, not the quotient of its acts: 106,656 and 53,344 (MNE-001-1431)', () => {
    const f = fieldsOf(prorated((b) => { b.tasa16 = { base: '1000000.0000', iva: '160000.0000' }; }));
    // 160,000 × 0.6666 = 106,656; at 800,000 / 1,200,000 it would be 106,667 and 53,333.
    expect([f[22], f[35]]).toEqual(['106656', '53344']);
  });

  it('is no longer refused: workpaper_proration is a value the file accepts', () => {
    const d = prorated((b) => { b.tasa16 = { base: '1000.0000', iva: '160.0000' }; });
    expect(serializeSatBatch(d, { proportion: 'workpaper_proration' }).refusals).toEqual([]);
  });

  it('a foreign vendor: field 27 and field 44, the import of intangibles and services', () => {
    const f = fieldsOf(prorated((b) => { b.tasa16 = { base: '2000.0000', iva: '320.0000' }; }, 1));
    // 320 × 0.6666 = 213.3120 → 213; 320 − 213 = 107.
    expect([f[15], f[25], f[26], f[43], f[22], f[35]]).toEqual(['2000', '', '213', '107', '', '']);
  });

  it('beside the IVA that fails a requisite (MNE-001-918): 23, 36 and 37 add to the rounded IVA paid', () => {
    const d = prorated((b) => { b.tasa16 = { base: '2000.0000', iva: '27.2000' }; });
    d.renglones[0].documentos = [{
      billId: 'b-meal', billNumber: 'BILL-MEAL', metodo: 'PUE', origenDelMetodo: 'cfdi', ivaPagado: '27.2000',
      ivaRetenido: '0.0000', nonCreditableVat: '292.8000', desglose: d.renglones[0].desglose,
    }];
    const f = fieldsOf(d);
    // 27.20 × 0.6666 = 18.1315 → 18; 27 − 18 = 9; 320 − 27 = 293.
    expect([f[21], f[22], f[35], f[36]]).toEqual(['', '18', '9', '293']);
  });

  it('a month the paper does not prorate declares as the exclusively-taxed box does, byte for byte', () => {
    const d = diot();
    d.politicas = [{ clave: 'diot_creditable_iva_proportion', valor: 'workpaper_proration', definida: true }];
    d.proration = null;
    expect(SERIALIZADOR_SAT.serializar(d)).toBe(EXPECTED);
  });

  it('under taxed_only the proportion is never written, whatever the paper did', () => {
    const d = prorated((b) => { b.tasa16 = { base: '1000.0000', iva: '160.0000' }; });
    d.politicas = [{ clave: 'diot_creditable_iva_proportion', valor: 'taxed_only', definida: true }];
    const f = fieldsOf(d);
    expect([f[21], f[22], f[35]]).toEqual(['160', '', '']);
  });
});

// ============================================================
// MNE-001-1200 (#1465) · THE 8 % IN THE BOXES OF THE ENTITY'S BORDER REGION
//
// SAT instructivo, Enero 2025, re-read in its source on 2026-12-17 (quoted in
// payables.md): each section opens with the northern region, then the
// southern one. §3.2: 8 northern value, 10 southern; §3.3: 18 and 20
// exclusively taxed, 19 and 21 proportion; §3.4: 28 and 32 proportion, 29 and
// 33 «no cumple con requisitos». Hand figures: a vendor's 10,000.00 + 800.00
// at 8 % → 8 = 10000, 18 = 800 (northern); 10 = 10000, 20 = 800 (southern).
// Under May's proportion 0.6666: 800 × 0.6666 = 533.2800 → 19 = 533, 28 =
// 800 − 533 = 267. A non-deductible 8 % bill of 5,000.00 + 400.00: 29 = 400.
// ============================================================

describe('the border region boxes (MNE-001-1200, §3.2, §3.3 and §3.4)', () => {
  const border = (region: 'northern' | 'southern' | 'none' | null, from = '2026-01-01'): DiotConstruida => {
    const d = diot();
    d.renglones = [d.renglones[0]];
    d.renglones[0].desglose = { ...desgloseCero(), tasa8: { base: '10000.0000', iva: '800.0000' } };
    d.renglones[0].ivaRetenido = '0.0000';
    d.borderRegion = region === null ? null : { region, from };
    return d;
  };
  const fieldsOf = (d: DiotConstruida) => SERIALIZADOR_SAT.serializar(d).split('|');
  const keys = (d: DiotConstruida) => serializeSatBatch(d, { proportion: 'taxed_only' }).refusals.map((r) => r.message.key);

  it('northern: 10000 in field 8 and 800 in field 18; no 16 % and no southern box', () => {
    const f = fieldsOf(border('northern'));
    expect([f[7], f[17]]).toEqual(['10000', '800']);
    expect(f.slice(7, 47).filter((x) => x !== '')).toEqual(['10000', '800']);
    expect(f).toHaveLength(54);
  });

  it('southern: 10000 in field 10 and 800 in field 20', () => {
    const f = fieldsOf(border('southern'));
    expect(f.slice(7, 47).map((x, i) => (x === '' ? '' : `${i + 8}=${x}`)).filter(Boolean)).toEqual(['10=10000', '20=800']);
  });

  it('a record at 16 % and at 8 % fills both groups on one line', () => {
    const d = border('northern');
    d.renglones[0].desglose.tasa16 = { base: '1000.0000', iva: '160.0000' };
    const f = fieldsOf(d);
    expect([f[7], f[11], f[17], f[21]]).toEqual(['10000', '1000', '800', '160']);
  });

  it('refused by key while the region does not reach the month: undeclared, none, or declared from after it', () => {
    for (const [d, declared] of [[border(null), 'undeclared'], [border('none'), 'none'], [border('northern', '2026-05-01'), 'northern']] as const) {
      const { refusals } = serializeSatBatch(d, { proportion: 'taxed_only' });
      expect(refusals.map((r) => r.message.key)).toEqual(['error.DIOT_NO_ENTREGABLE.sat_batch.border_region']);
      expect(refusals[0].message.params).toMatchObject({ declared });
    }
    expect(borderRegionOfMonth(border('northern', '2026-04-30'))).toBe('northern');
  });

  it('under the paper\'s proportion: 533 in field 19 and 267 in field 28; field 18 stays empty', () => {
    const d = border('northern');
    d.politicas = [{ clave: 'diot_creditable_iva_proportion', valor: 'workpaper_proration', definida: true }];
    d.proration = {
      method: 'monthly', reference: { desde: '2026-05-01', hasta: '2026-05-31' },
      taxedActs: '3000.0000', totalActs: '4500.0000', factor: '0.666600', paid: '800.0000', creditable: '533.2800',
    };
    const f = fieldsOf(d);
    expect([f[7], f[17], f[18], f[27]]).toEqual(['10000', '', '533', '267']);
  });

  const nonDeductible = (breakdown: Desglose, billNumber = 'BILL-ND') => ({
    billId: billNumber, billNumber, metodo: 'PUE' as const, origenDelMetodo: 'cfdi', ivaPagado: '0.0000',
    ivaRetenido: '0.0000', nonCreditableVat: '400.0000', desglose: breakdown,
  });

  it('IVA at 8 % that fails a requisite goes to the region\'s box: field 29 northern, 33 southern, never 37', () => {
    for (const [region, box] of [['northern', 28], ['southern', 32]] as const) {
      const d = border(region);
      const at8 = { ...desgloseCero(), tasa8: { base: '5000.0000', iva: '0.0000' } };
      d.renglones[0].desglose = at8;
      d.renglones[0].documentos = [nonDeductible(at8)];
      const f = fieldsOf(d);
      expect([f[box], f[36]]).toEqual(['400', '']);
    }
  });

  it('a bill with IVA not creditable on lines at 8 % and at 16 % is refused by key, naming it', () => {
    const d = border('northern');
    const mixed = { ...desgloseCero(), tasa16: { base: '1000.0000', iva: '0.0000' }, tasa8: { base: '5000.0000', iva: '0.0000' } };
    d.renglones[0].desglose = mixed;
    d.renglones[0].documentos = [nonDeductible(mixed, 'BILL-MIXED')];
    expect(keys(d)).toEqual(['error.DIOT_NO_ENTREGABLE.sat_batch.border_not_creditable_mixed']);
    expect(refusal(d)).toContain('BILL-MIXED');
  });
});

describe('diot_creditable_iva_proportion findings against the paper\'s proportion (MNE-001-1167)', () => {
  const proration = {
    method: 'monthly' as const, reference: { desde: '2026-05-01', hasta: '2026-05-31' },
    taxedActs: '3000.0000', totalActs: '4500.0000', factor: '0.666600', paid: '0.0000', creditable: '0.0000',
  };
  const codes = (value: string, exempt: string, p: typeof proration | null, defined = true) =>
    proportionFindings({ value, defined }, exempt, p).map((h) => `${h.severidad}:${h.codigo}`);

  it('taxed_only blocks when the paper prorates the month, even with no exempt revenue mapped', () => {
    expect(codes('taxed_only', '0', proration)).toEqual(['bloqueante:DIOT-WORKPAPER-PRORATION-UNDER-TAXED-ONLY']);
  });

  it('workpaper_proration never blocks: it names the proportion it declares', () => {
    expect(codes('workpaper_proration', '500.0000', proration)).toEqual(['aviso:DIOT-IVA-AT-WORKPAPER-PROPORTION']);
  });

  it('workpaper_proration with exempt revenue and no proportion in the reference period says so', () => {
    expect(codes('workpaper_proration', '500.0000', null)).toEqual(['aviso:DIOT-EXEMPT-REVENUE-NOT-PRORATED']);
    expect(codes('workpaper_proration', '0', null)).toEqual([]);
  });
});
