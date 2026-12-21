import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

vi.mock('../../src/database/connection.js', () => ({ query: vi.fn(), withTransaction: vi.fn() }));

import { classifyXml } from '../../src/services/xml-ingestion/cfdi-classifier.js';
import { AppError } from '../../src/utils/errors.js';
import { seedLawReader } from '../helpers/seed-law-reader.js';

// ============================================================
// MNE-001-922 (#1465) · VAT at 8 % exists while the border decrees grant it, on the CFDI's date.
//
// The rows are migration 376's, read here from the file itself: northern 0.0800 from
// 2019-01-01, southern 0.0800 from 2021-01-01, and both repealed from 2027-01-01 (the
// decree of DOF 31-12-2025 extends them «hasta el 31 de diciembre de 2026»). The
// EXTENDED rows are SYNTHETIC — no 2027 extension is published — and stand for the
// migration that would load one.
//
// Hand figures: 10,000.00 × 0.08 = 800.00; total 10,800.00. The ended date is the day
// before the repeal row: 2027-01-01 − 1 day = 2026-12-31.
// ============================================================

type Row = { key: string; from: string; value: string | null; url: string; note?: string };
const MIGRATION = readFileSync(join(process.cwd(), 'src/database/migrations/376_the_border_region_rate_is_dated_law.sql'), 'utf8');
const MIGRATED: Row[] = [...MIGRATION.matchAll(/\('MX', '(vat\.border_rate\.\w+)', '([\d-]+)', (NULL|'[\d.]+'), 'rate',\s*'([^']+)',\s*'((?:[^']|'')*)'\)/g)]
  .map((m) => ({ key: m[1], from: m[2], value: m[3] === 'NULL' ? null : m[3].slice(1, -1), url: m[4], note: m[5] }));
const SYNTHETIC = 'https://example.invalid/mne-001-922-synthetic-extension';
const EXTENDED: Row[] = [
  ...MIGRATED.filter((r) => r.value !== null),
  { key: 'vat.border_rate.northern', from: '2028-01-01', value: null, url: SYNTHETIC },
  { key: 'vat.border_rate.southern', from: '2028-01-01', value: null, url: SYNTHETIC },
];
const DOF_2025 = 'https://dof.gob.mx/nota_detalle.php?codigo=5777697&fecha=31/12/2025';

/** `findLegalParameterAt` over rows in memory: the greatest `from` not after the date, repeal included. */
const readerOf = (rows: Row[], calls: string[] = []) => async (key: string, onDate: string) => {
  calls.push(`${key}@${onDate}`);
  const row = rows.filter((r) => r.key === key && r.from <= onDate).sort((a, b) => b.from.localeCompare(a.from))[0];
  return row
    ? { jurisdiction: 'MX', key, value: row.value, unit: 'rate', effectiveFrom: row.from, sourceUrl: row.url, sourceNote: null }
    : null;
};

const OWN = 'FRO190101AB1';
const OTHER = 'PRV010101AB1';

function xml(o: { date: string; issued?: boolean; rate?: '0.080000' | '0.160000' }): string {
  const rate = o.rate ?? '0.080000';
  const vat = rate === '0.080000' ? '800.00' : '1600.00';
  const total = rate === '0.080000' ? '10800.00' : '11600.00';
  const [issuer, receiver] = o.issued ? [OWN, OTHER] : [OTHER, OWN];
  const tax = `<cfdi:Traslados><cfdi:Traslado Base="10000.00" Impuesto="002" TipoFactor="Tasa" TasaOCuota="${rate}" Importe="${vat}"/></cfdi:Traslados>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<cfdi:Comprobante xmlns:cfdi="http://www.sat.gob.mx/cfd/4" xmlns:tfd="http://www.sat.gob.mx/TimbreFiscalDigital"
  Version="4.0" Serie="F" Folio="1" Fecha="${o.date}T12:00:00" FormaPago="03" MetodoPago="PUE"
  TipoDeComprobante="I" Moneda="MXN" SubTotal="10000.00" Total="${total}" LugarExpedicion="22000">
  <cfdi:Emisor Rfc="${issuer}" Nombre="Emisor SA" RegimenFiscal="601"/>
  <cfdi:Receptor Rfc="${receiver}" Nombre="Receptor SA" UsoCFDI="G03" DomicilioFiscalReceptor="22000" RegimenFiscalReceptor="601"/>
  <cfdi:Conceptos>
    <cfdi:Concepto ClaveProdServ="43211500" ClaveUnidad="H87" Descripcion="Equipo" Cantidad="1" ValorUnitario="10000.00" Importe="10000.00" ObjetoImp="02">
      <cfdi:Impuestos>${tax}</cfdi:Impuestos>
    </cfdi:Concepto>
  </cfdi:Conceptos>
  <cfdi:Impuestos TotalImpuestosTrasladados="${vat}">${tax}</cfdi:Impuestos>
  <cfdi:Complemento><tfd:TimbreFiscalDigital Version="1.1" UUID="AAAAAAAA-BBBB-CCCC-DDDD-000000000922" FechaTimbrado="${o.date}T12:05:00" RfcProvCertif="SAT970701NN3" SelloCFD="s" NoCertificadoSAT="30001" SelloSAT="s"/></cfdi:Complemento>
</cfdi:Comprobante>`;
}

const ROLE_MAP = new Map(
  [['gasto', '6100'], ['cxp', '2110'], ['cxc', '1150'], ['ingreso', '4100'], ['iva_acreditable', '1130'],
    ['iva_pendiente_acreditar', '1135'], ['iva_trasladado', '2120'], ['iva_trasladado_cobrado', '2121']]
    .map(([r, code]) => [r, { code, name: `Cuenta ${code}` }])
);

const classify = (o: Parameters<typeof xml>[0], rows: Row[], extra: Record<string, unknown> = {}, calls: string[] = []) =>
  classifyXml(xml(o), {
    entityId: 'e1', entityRfc: OWN, roleMap: ROLE_MAP, satStatus: 'vigente', vendorExists: true, periodOpen: true,
    readLegalParameter: seedLawReader, readBorderRate: readerOf(rows, calls), ...extra,
  } as Parameters<typeof classifyXml>[1]);

async function refusal(p: Promise<unknown>): Promise<AppError> {
  const e = await p.then(() => null, (err: unknown) => err);
  expect(e).toBeInstanceOf(AppError);
  return e as AppError;
}

describe('migration 376: the rows of the two decrees', () => {
  it('loads 0.0800 from the day each decree took effect and a repeal from 2027-01-01, each with its DOF note', () => {
    expect(MIGRATED.map((r) => `${r.key} ${r.from} ${r.value}`)).toEqual([
      'vat.border_rate.northern 2019-01-01 0.0800',
      'vat.border_rate.northern 2027-01-01 null',
      'vat.border_rate.southern 2021-01-01 0.0800',
      'vat.border_rate.southern 2027-01-01 null',
    ]);
    expect(MIGRATED.filter((r) => r.value === null).map((r) => r.url)).toEqual([DOF_2025, DOF_2025]);
    for (const r of MIGRATED) expect(r.note, r.key).toMatch(/[Rr]ead on dof\.gob\.mx on 2026-12-12/);
  });
});

describe('a received CFDI at 8 %: 10,000.00 + 800.00', () => {
  it('dated 2026-03-10 it is classified with its 800.00 of VAT at 8 %', async () => {
    const c = await classify({ date: '2026-03-10' }, MIGRATED);
    expect(c.facts.ivaTrasladado8).toBe(800);
    expect(c.facts.total).toBe(10800);
  });

  it('dated 2026-12-31, the last day of the decree, it is classified', async () => {
    expect((await classify({ date: '2026-12-31' }, MIGRATED)).facts.ivaTrasladado8).toBe(800);
  });

  it('dated 2027-01-15 with no extension it is refused by key, naming the end of the decree and its DOF note', async () => {
    const e = await refusal(classify({ date: '2027-01-15' }, MIGRATED));
    expect(e.code).toBe('BORDER_RATE_NOT_IN_FORCE');
    expect(e.statusCode).toBe(422);
    expect(e.messageKey).toEqual({
      key: 'error.BORDER_RATE_NOT_IN_FORCE',
      params: { date: '2027-01-15', region: 'any', gap: 'ended', ended: '2026-12-31', source: DOF_2025 },
    });
    expect(e.localized('en')).toContain('its validity ended on 2026-12-31');
    expect(e.localized('es')).toContain('su vigencia terminó el 2026-12-31');
  });

  it('dated 2027-01-15 with an extension loaded it is classified', async () => {
    expect((await classify({ date: '2027-01-15' }, EXTENDED)).facts.ivaTrasladado8).toBe(800);
  });

  it('at 16 % the border rows are never read', async () => {
    const calls: string[] = [];
    await classify({ date: '2027-01-15', rate: '0.160000' }, MIGRATED, {}, calls);
    expect(calls).toEqual([]);
  });
});

describe('an issued CFDI at 8 % is a sale: the entity declares its region', () => {
  it('with no region declared it is refused by key', async () => {
    const e = await refusal(classify({ date: '2026-03-10', issued: true }, MIGRATED));
    expect(e.code).toBe('BORDER_REGION_NOT_DECLARED');
    expect(e.messageKey?.params).toEqual({ date: '2026-03-10', declared: 'undeclared', from: '' });
    expect(e.localized('es')).toContain('no ha declarado su región fronteriza');
  });

  it('declared in no region, or in the northern one only from a later day, it is refused', async () => {
    const none = await refusal(classify({ date: '2026-03-10', issued: true }, MIGRATED, { borderRegion: { region: 'none', from: '2026-01-01' } }));
    expect(none.messageKey?.params).toMatchObject({ declared: 'none' });
    const later = await refusal(classify({ date: '2026-03-10', issued: true }, MIGRATED, { borderRegion: { region: 'northern', from: '2026-06-01' } }));
    expect(later.messageKey?.params).toEqual({ date: '2026-03-10', declared: 'northern', from: '2026-06-01' });
    expect(later.localized('es')).toContain('declaró la región fronteriza norte sólo desde el 2026-06-01');
  });

  it('declared northern from 2026-01-01 it is classified, and in 2027 refused naming the northern decree', async () => {
    const northern = { borderRegion: { region: 'northern', from: '2026-01-01' } };
    expect((await classify({ date: '2026-03-10', issued: true }, MIGRATED, northern)).facts.ivaTrasladado8).toBe(800);
    const e = await refusal(classify({ date: '2027-01-15', issued: true }, MIGRATED, northern));
    expect(e.messageKey?.params).toMatchObject({ region: 'northern', gap: 'ended', ended: '2026-12-31' });
  });

  it('declared southern, a sale of 2020-06-01 predates the southern decree (2021-01-01)', async () => {
    const e = await refusal(classify({ date: '2020-06-01', issued: true }, MIGRATED, { borderRegion: { region: 'southern', from: '2020-01-01' } }));
    expect(e.messageKey?.params).toEqual({ date: '2020-06-01', region: 'southern', gap: 'not_in_force', ended: '', source: '' });
  });
});
