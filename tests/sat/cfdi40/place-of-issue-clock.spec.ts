import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  POSTAL_CODE_ZONES,
  cfdiTimestampAt,
  placeOfIssueZone,
} from '../../../src/services/sat/cfdi40/place-of-issue-clock.js';
import { ValidationError } from '../../../src/utils/errors.js';

// ============================================================
// MNE-001-768 (#1340) · THE Fecha OF A CFDI IS THE LOCAL TIME OF ITS PLACE OF ISSUE
//
// The zone comes from the SAT's catalogue CodigoPostal (catCFDI_V_4_20261204.xls),
// as RMF 2.7.2.9 fr. I asks. The expected hours are worked by hand from the UTC
// difference that sheet prints for each code.
// ============================================================

const WINTER = new Date('2027-01-15T18:30:05Z');
const SUMMER = new Date('2027-07-15T18:30:05Z');

describe('the wall clock of the place of issue', () => {
  it.each([
    ['06000', 'Mexico City, the central zone: -6 all year', '2027-01-15T12:30:05', '2027-07-15T12:30:05'],
    ['64000', 'Monterrey, central, with no daylight saving time', '2027-01-15T12:30:05', '2027-07-15T12:30:05'],
    ['77500', 'Cancún, Quintana Roo: -5 all year', '2027-01-15T13:30:05', '2027-07-15T13:30:05'],
    ['80000', 'Culiacán, the Pacific: -7 all year', '2027-01-15T11:30:05', '2027-07-15T11:30:05'],
    ['83000', 'Hermosillo, the Pacific: -7 all year', '2027-01-15T11:30:05', '2027-07-15T11:30:05'],
    ['22000', 'Tijuana, the northwest: -8, and -7 in summer', '2027-01-15T10:30:05', '2027-07-15T11:30:05'],
    ['88000', 'Nuevo Laredo, the northern border: -6, and -5 in summer', '2027-01-15T12:30:05', '2027-07-15T13:30:05'],
    ['32000', 'Ciudad Juárez: -7 all year, the lesser of the catalogue and the clock of the city', '2027-01-15T11:30:05', '2027-07-15T11:30:05'],
    ['63732', 'Bahía de Banderas, central inside a Pacific state', '2027-01-15T12:30:05', '2027-07-15T12:30:05'],
  ])('%s · %s', (code, _where, winter, summer) => {
    expect(cfdiTimestampAt(code, WINTER)).toBe(winter);
    expect(cfdiTimestampAt(code, SUMMER)).toBe(summer);
  });

  it('the day is the local one too: 05:30 UTC on 1 January is still 31 December in Tijuana and already January in Cancún', () => {
    const at = new Date('2027-01-01T05:30:00Z');
    expect(cfdiTimestampAt('22000', at)).toBe('2026-12-31T21:30:00');
    expect(cfdiTimestampAt('06000', at)).toBe('2026-12-31T23:30:00');
    expect(cfdiTimestampAt('77500', at)).toBe('2027-01-01T00:30:00');
  });

  it('the season changes at 02:00 local on the second Sunday of March and the first Sunday of November', () => {
    // 2027: 14 March and 7 November.
    expect(cfdiTimestampAt('22000', new Date('2027-03-14T09:59:59Z'))).toBe('2027-03-14T01:59:59');
    expect(cfdiTimestampAt('22000', new Date('2027-03-14T10:00:00Z'))).toBe('2027-03-14T03:00:00');
    expect(cfdiTimestampAt('22000', new Date('2027-11-07T08:59:59Z'))).toBe('2027-11-07T01:59:59');
    expect(cfdiTimestampAt('22000', new Date('2027-11-07T09:00:00Z'))).toBe('2027-11-07T01:00:00');
    expect(cfdiTimestampAt('88000', new Date('2027-03-14T07:59:59Z'))).toBe('2027-03-14T01:59:59');
    expect(cfdiTimestampAt('88000', new Date('2027-03-14T08:00:00Z'))).toBe('2027-03-14T03:00:00');
  });

  it.each([
    ['06000', 'America/Mexico_City'], ['77500', 'America/Cancun'], ['83000', 'America/Hermosillo'], ['23000', 'America/Mazatlan'],
    ['22000', 'America/Tijuana'], ['88000', 'America/Matamoros'], ['63732', 'America/Bahia_Banderas'],
  ])('%s reads the same clock as %s, every six hours of 2026 to 2028', (code, timeZone) => {
    const f = new Intl.DateTimeFormat('sv-SE', { timeZone, dateStyle: 'short', timeStyle: 'medium' });
    for (let t = Date.UTC(2026, 0, 1); t < Date.UTC(2029, 0, 1); t += 6 * 3_600_000) {
      const at = new Date(t);
      if (cfdiTimestampAt(code, at) !== f.format(at).replace(' ', 'T')) {
        expect.fail(`${at.toISOString()}: ${cfdiTimestampAt(code, at)} against ${f.format(at)}`);
      }
    }
  });
});

describe('Ciudad Juárez, where the catalogue and IANA contradict each other', () => {
  it('Fecha is never in the future for a PAC that reads either, and at most one hour old', () => {
    const f = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Ciudad_Juarez', dateStyle: 'short', timeStyle: 'medium' });
    const catalogue = placeOfIssueZone('32000')!;
    expect([catalogue.winter, catalogue.summer]).toEqual([-6, -7]);
    for (const [at, hours] of [[WINTER, catalogue.winter], [SUMMER, catalogue.summer]] as const) {
      const fecha = Date.parse(`${cfdiTimestampAt('32000', at)}Z`);
      for (const now of [at.getTime() + hours * 3_600_000, Date.parse(`${f.format(at).replace(' ', 'T')}Z`)]) {
        expect([0, 3_600_000]).toContain(now - fecha);
      }
    }
  });
});

describe('a postal code with no known zone', () => {
  it.each(['00000', '21998x', '2200', '', '00999', '99999x'])('«%s» is refused by key, never given a zone in silence', (code) => {
    expect(placeOfIssueZone(code)).toBeNull();
    const refusal = ((): unknown => { try { cfdiTimestampAt(code, WINTER); return null; } catch (e) { return e; } })();
    expect(refusal).toBeInstanceOf(ValidationError);
    expect((refusal as ValidationError).message).toContain('--tax-postal-code');
  });

  it('a code inside a range that the SAT does not list is refused as well', () => {
    const listed = codesOfTheSchema();
    const inside = Array.from({ length: 100_000 }, (_, i) => String(i).padStart(5, '0'))
      .find((c) => !listed.has(c) && POSTAL_CODE_ZONES.some((r) => r.from <= c && c <= r.to));
    expect(inside).toBeDefined();
    expect(placeOfIssueZone(inside as string)).toBeNull();
  });
});

describe('the table', () => {
  it('its 38 ranges are in order, do not overlap, and hold every code of the schema but 00000', () => {
    expect(POSTAL_CODE_ZONES).toHaveLength(38);
    for (const [i, r] of POSTAL_CODE_ZONES.entries()) {
      expect(r.from <= r.to, r.from).toBe(true);
      if (i > 0) expect(POSTAL_CODE_ZONES[i - 1].to < r.from, r.from).toBe(true);
    }
    const codes = [...codesOfTheSchema()];
    expect(codes).toHaveLength(95_749);
    expect(codes.filter((c) => placeOfIssueZone(c) === null)).toEqual(['00000']);
  });

  it('counts per zone what mexico-cfdi.md counts on the SAT sheet', () => {
    const count: Record<string, number> = {};
    for (const code of codesOfTheSchema()) {
      const z = placeOfIssueZone(code);
      if (z) count[`${z.name} ${z.winter}/${z.summer}`] = (count[`${z.name} ${z.winter}/${z.summer}`] ?? 0) + 1;
    }
    expect(count).toEqual({
      'Tiempo del Centro -6/-6': 81_888,
      'Tiempo del Pacífico -7/-7': 7_990,
      'Tiempo del Sureste -5/-5': 1_000,
      'Tiempo del Noroeste -8/-7': 2_000,
      'Tiempo del Centro en Frontera -6/-5': 2_040,
      'Tiempo del Centro en Frontera -6/-7': 830,
    });
  });
});

function codesOfTheSchema(): Set<string> {
  const xsd = fs.readFileSync(path.join(__dirname, '../../../src/services/sat/cfdi40/xsd/cfd/catalogos/catCFDI.xsd'), 'utf8');
  const from = xsd.indexOf('name="c_CodigoPostal"');
  return new Set([...xsd.slice(from, xsd.indexOf('</xs:simpleType>', from)).matchAll(/enumeration value="(\d{5})"/g)].map((m) => m[1]));
}
