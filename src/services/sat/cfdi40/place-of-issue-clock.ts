import * as fs from 'node:fs';
import * as path from 'node:path';
import { ValidationError } from '../../../utils/errors.js';
import { CFDI40_XSD_ROOT } from './official-xsd.js';

// ============================================================
// THE CLOCK OF A CFDI: THE LOCAL TIME OF ITS PLACE OF ISSUE (MNE-001-768, #1340)
//
// CONTRACT: `Fecha` is the moment of issue on the wall clock of the postal
// code written in LugarExpedicion, with no offset. The Anexo 20 filling guide
// asks for «la hora local donde se expide el comprobante», and RMF 2026 rule
// 2.7.2.9 fr. I has the PAC refuse a Fecha older than 72 hours or in the
// future «haciendo uso del huso horario correspondiente al Código Postal
// registrado en el campo LugarExpedicion, conforme al catálogo “CodigoPostal”
// del Anexo 20» (both quoted, with their sources, in src/ai/docs/mexico-cfdi.md).
// The payroll CFDI wrote 10:00:00 of the pay date.
//
// WHERE THE ZONES COME FROM. That catalogue: sheets c_CodigoPostal_Parte_1 and
// _Parte_2 of catCFDI_V_4_20261204.xls (revision 8, published 2026-01-22,
// SHA-256 f3a5a8c2758890414ab71720957f433f5619c3029b3ba6907535916bda02bf76).
// Its 95,748 codes, sorted, are the 38 ranges below: consecutive codes with the
// same «Referencias del Huso Horario» are one range. Whether a code exists is
// the vendored schema's to say (catCFDI.xsd enumerates the same codes and
// 00000), so a code between two listed ones is not given its neighbours' zone.
//
// OFFSETS, NOT IANA ZONES. The catalogue gives the municipalities of Janos,
// Ascensión, Juárez, Práxedis G. Guerrero and Guadalupe -6 in winter and -7 in
// summer. So does the Ley de los Husos Horarios (DOF 28-10-2022, last reform
// DOF 29-11-2022): Chihuahua is in the central zone, meridian 90 (art. 3 fr. I),
// and in the seasonal period those five apply meridian 105 (art. 5 fr. III).
// IANA's America/Ciudad_Juarez, the clock people there live by, has the two the
// other way round. The table keeps the catalogue; Fecha takes -7 all year there
// (`offsetAt`): the lesser of the two readings is never in the future by either,
// and at most one hour old, while -6 in winter would be one hour in the future
// for a PAC that reads the clock of the city.
//
// NO FALLBACK. A code with no zone is refused by key with the command that
// corrects it; it never takes Mexico City's clock in silence.
// ============================================================

/** One zone of the catalogue: its name there and its UTC difference, in hours, in winter and in summer. */
export interface PlaceOfIssueZone {
  readonly name: string;
  readonly winter: number;
  readonly summer: number;
}

const zone = (name: string, winter: number, summer = winter): PlaceOfIssueZone => Object.freeze({ name, winter, summer });

const CENTRAL = zone('Tiempo del Centro', -6);
const PACIFIC = zone('Tiempo del Pacífico', -7);
const SOUTHEAST = zone('Tiempo del Sureste', -5);
const NORTHWEST = zone('Tiempo del Noroeste', -8, -7);
const BORDER = zone('Tiempo del Centro en Frontera', -6, -5);
const CHIHUAHUA_BORDER = zone('Tiempo del Centro en Frontera', -6, -7);

const RANGES: readonly (readonly [from: string, to: string, zone: PlaceOfIssueZone])[] = [
  ['01000', '20999', CENTRAL],
  ['21000', '22999', NORTHWEST],
  ['23000', '23999', PACIFIC],
  ['24000', '25999', CENTRAL],
  ['26000', '26339', BORDER],
  ['26340', '26399', CENTRAL],
  ['26400', '26699', BORDER],
  ['26700', '27499', CENTRAL],
  ['27500', '27549', BORDER],
  ['27550', '31819', CENTRAL],
  ['31820', '31849', CHIHUAHUA_BORDER],
  ['31850', '31999', CENTRAL],
  ['32000', '32799', CHIHUAHUA_BORDER],
  ['32800', '62999', CENTRAL],
  ['63000', '63725', PACIFIC],
  ['63726', '63726', CENTRAL],
  ['63727', '63727', PACIFIC],
  ['63728', '63730', CENTRAL],
  ['63731', '63731', PACIFIC],
  ['63732', '63732', CENTRAL],
  ['63733', '63733', PACIFIC],
  ['63734', '63739', CENTRAL],
  ['63740', '63999', PACIFIC],
  ['64000', '64999', CENTRAL],
  ['65000', '65069', BORDER],
  ['65070', '68317', CENTRAL],
  ['68318', '68318', PACIFIC],
  ['68319', '76999', CENTRAL],
  ['77000', '77999', SOUTHEAST],
  ['78000', '79999', CENTRAL],
  ['80000', '85999', PACIFIC],
  ['86000', '87299', CENTRAL],
  ['87300', '87599', BORDER],
  ['87600', '87999', CENTRAL],
  ['88000', '88879', BORDER],
  ['88880', '88899', CENTRAL],
  ['88900', '88999', BORDER],
  ['89000', '99999', CENTRAL],
];

/** The ranges of the catalogue, first and last listed code of each, in order. */
export const POSTAL_CODE_ZONES: readonly { from: string; to: string; zone: PlaceOfIssueZone }[] = Object.freeze(
  RANGES.map(([from, to, z]) => Object.freeze({ from, to, zone: z }))
);

let listed: ReadonlySet<string> | undefined;

/** The codes the SAT's vendored schema enumerates, read once per process. */
function listedCodes(): ReadonlySet<string> {
  if (!listed) {
    const xsd = fs.readFileSync(path.join(CFDI40_XSD_ROOT, 'cfd', 'catalogos', 'catCFDI.xsd'), 'utf8');
    const from = xsd.indexOf('name="c_CodigoPostal"');
    const block = xsd.slice(from, xsd.indexOf('</xs:simpleType>', from));
    listed = new Set(Array.from(block.matchAll(/enumeration value="(\d{5})"/g), (m) => m[1]));
  }
  return listed;
}

/** The catalogue's zone of a postal code, or null when the SAT lists no such code or gives it no zone. */
export function placeOfIssueZone(postalCode: string): PlaceOfIssueZone | null {
  const range = POSTAL_CODE_ZONES.find((r) => r.from <= postalCode && postalCode <= r.to);
  return range && listedCodes().has(postalCode) ? range.zone : null;
}

const HOUR = 3_600_000;

/** Midnight UTC of the nth Sunday of a month (0 = January). */
function nthSunday(year: number, month: number, nth: number): number {
  const firstWeekday = new Date(Date.UTC(year, month, 1)).getUTCDay();
  return Date.UTC(year, month, 1 + ((7 - firstWeekday) % 7) + 7 * (nth - 1));
}

/**
 * The zone's difference at one instant. The summer one runs from 02:00 local
 * on the second Sunday of March to 02:00 local on the first Sunday of November,
 * the dates the catalogue prints and art. 5 of the law fixes.
 */
function offsetAt(z: PlaceOfIssueZone, at: number): number {
  // One hour all year; and the five municipalities whose summer hour is the earlier one, which take it always (above).
  if (z.summer <= z.winter) return z.summer;
  const year = new Date(at).getUTCFullYear();
  const start = nthSunday(year, 2, 2) + (2 - z.winter) * HOUR;
  const end = nthSunday(year, 10, 1) + (2 - z.summer) * HOUR;
  return at >= start && at < end ? z.summer : z.winter;
}

/** `YYYY-MM-DDThh:mm:ss`, the Fecha of a CFDI issued at that instant from that postal code. */
export function cfdiTimestampAt(postalCode: string, at: Date): string {
  const z = placeOfIssueZone(postalCode);
  if (!z) {
    throw new ValidationError(
      { key: 'error.VALIDATION_ERROR.cfdi.place_of_issue_zone_unknown', params: { value: postalCode } },
      'tax_postal_code'
    );
  }
  return new Date(at.getTime() + offsetAt(z, at.getTime()) * HOUR).toISOString().slice(0, 19);
}
