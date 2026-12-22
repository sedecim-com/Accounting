import Decimal from 'decimal.js';
import type { KeyedText } from '../../../utils/errors.js';
import { baseDelDesglose, sumarDesgloses, DECIMALES_DIOT, type Casilla, type Desglose } from './desglose.js';
import type { DiotConstruida, DocumentoDelRenglon, RenglonDiot } from './modelo.js';
import type { BorderRegion } from '../../jurisdiction/border-region.js';
import { RFC_GENERICO_EXTRANJERO, RFC_GENERICO_NACIONAL } from './rfc.js';
import { OPERATIONS_BY_PARTY_TYPE } from './tercero.js';
import { DIOT_COUNTRY_KEYS, OTHER_COUNTRY } from './countries.js';

// ============================================================
// MNE-001-055 · #307 · THE DIOT BATCH FILE THE SAT RECEIVES
//
// CONTRACT: this module writes the .txt the taxpayer uploads through «Agregar
// desde archivo» in the DIOT portal. Every choice below is grounded in ONE
// official document, cited with the date it was consulted. The source is
// data, not memory: the repository once shipped an invented DIOT layout
// (`generateDIOT`, deleted) and this file exists so that never happens again.
//
// The criterion `E1.2 diot-sat-layout-cited` (src/plan/criteria/e1-2.ts)
// turns red if the citation below disappears.
//
// VERSIONED BY VALIDITY, NOT OVERWRITTEN (issue #307): the SAT replaced the
// 2024 layout for fiscal years 2025 onward. `SAT_BATCH_LAYOUTS` lists each
// layout with the first fiscal year it governs; a period before the first one
// is refused (DiotFormatoNoFundamentado, raised by the caller), never written
// in the newer shape.
//
// Presenting stays a human act: this module returns a string. Nothing here
// opens a connection, signs, or uploads.
// ============================================================

export const SAT_SOURCE = Object.freeze({
  title:
    'SAT · Instructivo para el armado del archivo de carga masiva, Declaración Informativa de ' +
    'Operaciones con Terceros (DIOT), Enero 2025',
  url: 'https://www.sat.gob.mx/cs/Satellite?blobcol=urldata&blobkey=id&blobtable=MungoBlobs&blobwhere=1461176417476&ssbinary=true',
  consulted: '2026-09-29',
});

export interface LayoutAnswer {
  question: string;
  answer: string;
  /** Section of `SAT_SOURCE` that grounds the answer. */
  section: string;
}

/**
 * The seven questions that kept the serializer refusing (issue #307), each
 * answered from `SAT_SOURCE`. The answers are what `serializeSatBatch` does.
 */
export const LAYOUT_ANSWERS: readonly LayoutAnswer[] = Object.freeze([
  {
    question: 'Field order and count of each record.',
    answer:
      '54 pipe-separated fields per record, in the order of sections 3.1 (7 third-party fields), ' +
      '3.2 (10 values of acts), 3.3 (10 creditable IVA), 3.4 (20 non-creditable IVA) and 3.5 (7 ' +
      'additional data).',
    section: '§3, §3.1–§3.5',
  },
  {
    question: 'Rounding of amounts.',
    answer:
      'Every amount is "Numérico máximo 14 posiciones · No permite decimales". The layout names no ' +
      'rule. CFF art. 20 governs the payment of contributions, not informative values, so it is ' +
      'applied BY ANALOGY (1–50 cents go down, 51–99 go up): the reason is consistency with the ' +
      'monthly IVA return, whose amounts are adjusted the same way.',
    section: '§3.2–§3.5',
  },
  {
    question: 'Header record.',
    answer:
      'None. The file starts with the first third party; taxpayer, year and period are chosen in ' +
      'the portal, and the example in §3.6 opens with "04|02|…".',
    section: '§3.1, §3.6',
  },
  {
    question: 'Where withheld IVA goes.',
    answer: 'In the third party\'s own record: field 48, "IVA retenido por el contribuyente".',
    section: '§3.5',
  },
  {
    question: 'Border region (8 %) and imports.',
    answer:
      'Each has its own fields: northern border region, southern border region, 16 %, customs ' +
      'import of tangible goods at 16 %, and import of intangibles and services at 16 % — a value ' +
      'and a returns field in §3.2, two IVA boxes in §3.3 and four in §3.4. Exempt imports have ' +
      'their own field in §3.5. The 8 % goes to the boxes of the region the entity declared ' +
      '(BORDER_FIELDS, MNE-001-1200); with no region in force in the month it is refused.',
    section: '§3.2–§3.5',
  },
  {
    question: 'Record terminator, encoding and trailing pipe.',
    answer:
      'UTF-8 (§2 tells Notepad users to switch from ANSI to UTF-8). The example in §3.6 ends each ' +
      'record at its last value, with no trailing pipe. The layout names no terminator; the file ' +
      'is written as Notepad saves it — CRLF between records, none after the last one.',
    section: '§2, §3.6',
  },
  {
    question: 'A third party with several rates.',
    answer:
      'One record with every box: the rates are columns of the record, not a key that repeats ' +
      'it. The §3.6 example fills 16 %, border and import boxes on a single line. For the same ' +
      'reason one key (third-party type, operation type, RFC or foreign tax id) is one record: ' +
      'vendor records that share it — every global (15) supplier, or two records with one RFC — ' +
      'are added up before rounding, a document of the month with negative amounts included (a ' +
      'vendor payment unapplied or reversed, MNE-001-682). A negative net is refused, once per ' +
      'third party: the amounts carry no sign. A received credit note is not netted: its base ' +
      'goes in the §3.2 "devoluciones, descuentos y bonificaciones" field of its rate, up to the ' +
      'value field before it, and its IVA lowers the §3.3 box (MNE-001-791).',
    section: '§3.2, §3.6',
  },
]);

export interface SatBatchLayout {
  /** First fiscal year the layout governs. */
  firstYear: number;
  fields: number;
}

/** Newest first. A period older than the last entry has no grounded layout. */
export const SAT_BATCH_LAYOUTS: readonly SatBatchLayout[] = Object.freeze([
  { firstYear: 2025, fields: 54 },
]);

export function layoutForYear(year: number): SatBatchLayout | null {
  return SAT_BATCH_LAYOUTS.find((l) => year >= l.firstYear) ?? null;
}

/**
 * MNE-001-1200 · The boxes of the border regions, 1-based. The instructivo (re-read in its source on
 * 2026-12-17; its box names are quoted in src/ai/docs/payables.md) does not number its fields; counted
 * in its order, each section opens with the northern region and then the southern one:
 *   §3.2 the value of acts paid in the region (8, 10), each followed by its returns field (9, 11);
 *   §3.3 the IVA of exclusively taxed activities (18, 20) and of activities under a proportion (19, 21),
 *        entered when the §3.2 value is above zero;
 *   §3.4 the proportion's non-creditable IVA (28, 32) and the IVA that fails a requisite (29, 33).
 */
export const BORDER_FIELDS: Readonly<Record<BorderRegion, {
  value: number; creditable: number; prorated: number; notCreditableProrated: number; notMeetingRequisites: number;
}>> = Object.freeze({
  northern: Object.freeze({ value: 8, creditable: 18, prorated: 19, notCreditableProrated: 28, notMeetingRequisites: 29 }),
  southern: Object.freeze({ value: 10, creditable: 20, prorated: 21, notCreditableProrated: 32, notMeetingRequisites: 33 }),
});

/**
 * MNE-001-1200 · The region whose boxes take the month's 8 %: the one the entity declared with
 * `entity edit --border-region`, when it applies on some day of the month. null when the entity
 * declared none, declared `none`, or declared it from a day after the month.
 *
 * NOTE: the entity's region and not the vendor's, as MNE-001-1200's acceptance reads: the vendor file
 * holds no region, and the boxes name acts paid in the region, not the seller's domicile.
 */
export function borderRegionOfMonth(diot: Pick<DiotConstruida, 'borderRegion' | 'periodo'>): BorderRegion | null {
  const b = diot.borderRegion;
  if (!b || b.region === 'none' || b.from > diot.periodo.hasta) return null;
  return b.region;
}

/**
 * MNE-001-791 · The returns boxes of §3.2 follow the value of their group: 9 and 11 (border regions), 13
 * (16 %), 15 (customs import), 17 (import of intangibles and services). Re-read in its source on
 * 2026-12-22, quoted in src/ai/docs/payables.md: each must be equal to or below the value before it. No
 * other section has one: §3.3 and §3.4 hold no IVA of returns, and §3.5 no returns of acts at 0 %, exempt
 * or not subject.
 */
const RETURNS_AFTER_VALUE = 1;

const BOXES = ['tasa16', 'tasa8', 'tasa0', 'exento', 'notSubject'] as const;

/** A record's month with its received credit notes taken apart. */
export interface CreditNoteSplit {
  /** The acts paid, before the notes. */
  acts: Desglose;
  /** The notes' base each box declares, unsigned and never above its acts. */
  returned: Record<(typeof BOXES)[number], string>;
  /** What the month credits and, where the layout has no returns field, the value net of the notes. */
  net: Desglose;
  /** What the notes return above the month's acts and creditable IVA: no field holds it. */
  above: { base: Decimal; iva: Decimal };
}

/**
 * MNE-001-791 · Takes the notes out of a third party's row, whose amounts are net of them. The IVA of a
 * note lowers the creditable IVA of its month (LIVA art. 7o., third paragraph), down to zero in this
 * record: the amounts carry no sign. An undone payment that leaves the acts negative stays negative, to
 * be refused: the notes do not hide it.
 */
export function splitCreditNotes(r: Pick<RenglonDiot, 'desglose' | 'documentos'>): CreditNoteSplit {
  const notes = r.documentos.filter((x) => x.creditNote !== undefined).map((x) => x.desglose);
  const text = (x: Decimal): string => x.toFixed(DECIMALES_DIOT);
  const above = { base: new Decimal(0), iva: new Decimal(0) };
  const [acts, net] = [{ ...r.desglose }, { ...r.desglose }];
  const returned = { tasa16: '0', tasa8: '0', tasa0: '0', exento: '0', notSubject: '0' };
  for (const box of notes.length === 0 ? [] : BOXES) {
    const back = {
      base: notes.reduce((sum, n) => sum.minus(n[box].base), new Decimal(0)),
      iva: notes.reduce((sum, n) => sum.minus(n[box].iva), new Decimal(0)),
    };
    const paid = { base: back.base.plus(r.desglose[box].base), iva: back.iva.plus(r.desglose[box].iva) };
    const fits = {
      base: Decimal.min(back.base, Decimal.max(paid.base, 0)),
      iva: Decimal.min(back.iva, Decimal.max(paid.iva, 0)),
    };
    acts[box] = { base: text(paid.base), iva: text(paid.iva) };
    net[box] = { base: text(paid.base.minus(fits.base)), iva: text(paid.iva.minus(fits.iva)) };
    returned[box] = text(fits.base);
    above.base = above.base.plus(back.base).minus(fits.base);
    above.iva = above.iva.plus(back.iva).minus(fits.iva);
  }
  return { acts, returned, net, above };
}

const hasAmounts = (c: Casilla): boolean => !new Decimal(c.base).isZero() || !new Decimal(c.iva).isZero();

/** Whether a breakdown holds acts or IVA at 8 %. */
export const hasBorderRate = (d: Pick<Desglose, 'tasa8'>): boolean => hasAmounts(d.tasa8);

/**
 * MNE-001-1200 · The IVA paid and not creditable of each document, by the group of §3.4 it belongs to:
 * a document at 8 % goes to its region's box (`border`), any other to the 16 % one (`standard`). A
 * document with amounts at both rates cannot be split from the ledger, so it is named in `mixed`.
 */
export function notCreditableByGroup(documents: readonly DocumentoDelRenglon[]): { standard: Decimal; border: Decimal; mixed: string[] } {
  const split = { standard: new Decimal(0), border: new Decimal(0), mixed: [] as string[] };
  for (const x of documents) {
    const vat = new Decimal(x.nonCreditableVat ?? '0');
    if (vat.isZero()) continue;
    const at8 = hasBorderRate(x.desglose);
    if (at8 && hasAmounts(x.desglose.tasa16)) split.mixed.push(x.billNumber);
    else if (at8) split.border = split.border.plus(vat);
    else split.standard = split.standard.plus(vat);
  }
  return split;
}

/** Operation types §3.1 accepts for each third-party type (2025 layout). */
const OPERATIONS: Readonly<Record<string, readonly string[]>> = OPERATIONS_BY_PARTY_TYPE;

const SEP = '|';
const EOL = '\r\n';
const MAX_DIGITS = 14;

/** A reason one third party cannot be written. Collected, never thrown one by one. */
export interface SatBatchRefusal {
  /** The vendor records behind the refused record; empty for a file-wide refusal. */
  vendorIds: string[];
  /** A key the error renders in its reader's language (MNE-001-726). */
  message: KeyedText;
}

export interface SatBatchOptions {
  /** `diot_creditable_iva_proportion`: 'taxed_only' | 'workpaper_proration' | 'block'. */
  proportion: string;
}

/** The answers the file accepts; 'block' and anything else refuse it whole. */
const PROPORTIONS_WRITTEN: readonly string[] = ['taxed_only', 'workpaper_proration'];

/** MNE-001-1167 · The paper's acts, taxed over all: what multiplies a record's IVA paid. */
interface Share {
  taxed: Decimal;
  total: Decimal;
}

/** CFF art. 20 by analogy: 1–50 cents go to the lower peso, 51–99 to the upper one. */
export function toWholeUnits(amount: string): string {
  const units = new Decimal(amount)
    .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
    .toDecimalPlaces(0, Decimal.ROUND_HALF_DOWN)
    .toFixed(0);
  // A few negative cents round to zero, not to a signed "-0".
  return units === '-0' ? '0' : units;
}

function clean(value: string): string {
  return value.replace(/[|\r\n]+/g, ' ').trim();
}

function operationOf(r: RenglonDiot): string {
  return r.tercero.tipoTercero === '15' ? '87' : r.tercero.tipoOperacion;
}

/** The identity of a record in the file: what the SAT treats as a duplicate. */
function recordKey(r: RenglonDiot): string {
  const t = r.tercero;
  const id = t.tipoTercero === '05' ? (t.idFiscalExtranjero ?? '') : (t.rfc ?? '');
  return `${t.tipoTercero}|${operationOf(r)}|${id}`;
}

interface Group {
  row: RenglonDiot;
  vendorIds: string[];
}

/**
 * One record per key. `construirDiot` builds one row per vendor record, and
 * every global supplier (15) — or two vendor records with one RFC — would
 * otherwise repeat the key, which the SAT rejects as a duplicate at upload.
 * Amounts are added in Decimal BEFORE rounding, so the record declares the
 * rounded sum and not the sum of rounded parts.
 */
function groupByKey(rows: readonly RenglonDiot[]): Group[] {
  const groups = new Map<string, Group>();
  for (const r of rows) {
    const key = recordKey(r);
    const g = groups.get(key);
    if (!g) {
      groups.set(key, { row: r, vendorIds: [r.tercero.vendorId] });
      continue;
    }
    g.row = {
      tercero: g.row.tercero,
      desglose: sumarDesgloses(g.row.desglose, r.desglose),
      ivaRetenido: new Decimal(g.row.ivaRetenido)
        .plus(r.ivaRetenido)
        .toDecimalPlaces(DECIMALES_DIOT)
        .toFixed(DECIMALES_DIOT),
      documentos: [...g.row.documentos, ...r.documentos],
    };
    g.vendorIds.push(r.tercero.vendorId);
  }
  return [...groups.values()];
}

/** A third party the month holds nothing of but credit notes: §3.2 admits no return above its acts, so it has no record. */
const onlyCreditNotes = (r: RenglonDiot): boolean =>
  r.documentos.length > 0 && r.documentos.every((x) => x.creditNote !== undefined);

/**
 * MNE-001-791 · The records whose credit notes return more than the month's acts or creditable IVA, with
 * what no field declares. By record and not by vendor, because the file adds vendors of one key up.
 */
export function returnsAboveActs(
  rows: readonly RenglonDiot[]
): { row: RenglonDiot; notes: DocumentoDelRenglon[]; base: string; iva: string }[] {
  return groupByKey(rows)
    .map(({ row }) => {
      const { above } = splitCreditNotes(row);
      return { row, notes: row.documentos.filter((x) => x.creditNote !== undefined), base: above.base.toFixed(2), iva: above.iva.toFixed(2) };
    })
    .filter((x) => Number(x.base) > 0 || Number(x.iva) > 0);
}

/** The entity's border region for the month, and what it declared, to name it in a refusal. */
interface Border {
  region: BorderRegion | null;
  declared: string;
  from: string;
}

function record(r: RenglonDiot, share: Share | null, border: Border, refuse: (m: KeyedText) => void): string[] {
  const t = r.tercero;
  const { acts, returned, net: d } = splitCreditNotes(r);
  const f: string[] = new Array<string>(54).fill('');
  const who = `${t.nombre} (${t.rfc ?? t.idFiscalExtranjero ?? t.vendorId})`;

  const operation = operationOf(r);
  if (!OPERATIONS[t.tipoTercero]?.includes(operation)) {
    refuse({
      key: 'error.DIOT_NO_ENTREGABLE.sat_batch.operation',
      params: { who, partyType: t.tipoTercero, operation, allowed: (OPERATIONS[t.tipoTercero] ?? []).join(', ') },
    });
  }
  f[0] = t.tipoTercero;
  f[1] = operation;
  if (t.tipoTercero === '05') {
    if (t.rfc !== undefined && t.rfc !== RFC_GENERICO_EXTRANJERO) f[2] = t.rfc;
    f[3] = clean(t.idFiscalExtranjero ?? '');
    f[4] = clean(t.nombre);
    f[5] = (t.paisResidencia ?? '').trim().toUpperCase();
    // §3.1 field 7, the place of the tax jurisdiction: required with key ZZZ
    // (other) and empty with any other key (decision review #1516).
    if (!DIOT_COUNTRY_KEYS.has(f[5])) {
      refuse({ key: 'error.DIOT_NO_ENTREGABLE.sat_batch.country', params: { who, country: f[5] } });
    } else if (f[5] === OTHER_COUNTRY) {
      f[6] = clean(t.foreignJurisdiction ?? '');
      if (f[6] === '') refuse({ key: 'error.DIOT_NO_ENTREGABLE.sat_batch.country_other', params: { who } });
    }
    if (f[3].length > 40 || f[4].length > 300 || f[6].length > 300) {
      refuse({ key: 'error.DIOT_NO_ENTREGABLE.sat_batch.too_long', params: { who } });
    }
  } else {
    f[2] = t.tipoTercero === '15' ? RFC_GENERICO_NACIONAL : (t.rfc ?? '');
  }

  /** The fields whose net of the month is negative: refused once, together, at the end. */
  const negative: KeyedText[] = [];
  const amount = (i: number, value: string, keepZero = false): void => {
    if (!keepZero && new Decimal(value).isZero()) return;
    const units = toWholeUnits(value);
    if (units.startsWith('-')) {
      negative.push({ key: 'error.DIOT_NO_ENTREGABLE.sat_batch.negative_net.field', params: { field: i + 1, amount: value } });
    } else if (units.length > MAX_DIGITS) {
      refuse({ key: 'error.DIOT_NO_ENTREGABLE.sat_batch.too_wide', params: { who, amount: value, digits: MAX_DIGITS } });
    }
    f[i] = units;
  };
  /**
   * Value of acts and its creditable IVA. §3.3: the IVA box is entered "cuando
   * el valor del campo Valor total … es mayor a cero" — so only then; an IVA
   * with no value to hang from is refused rather than dropped, since the file
   * would stop agreeing with the IVA that `diot check` reconciled.
   */
  const taxed = (valueIndex: number, ivaIndex: number, base: string, iva: string): void => {
    amount(valueIndex, base);
    if (f[valueIndex] !== '' && new Decimal(f[valueIndex]).greaterThan(0)) {
      amount(ivaIndex, iva, true);
    } else if (f[valueIndex].startsWith('-')) {
      amount(ivaIndex, iva);
    } else if (toWholeUnits(iva) !== '0') {
      refuse({ key: 'error.DIOT_NO_ENTREGABLE.sat_batch.iva_without_acts', params: { who, iva, ivaField: ivaIndex + 1, valueField: valueIndex + 1 } });
    }
  };

  /**
   * MNE-001-1167 · §3.3's second box and §3.4's first, the IVA of activities to which a proportion was
   * applied (re-read 2026-12-15, quoted in payables.md): with a share, the IVA paid at the paper's
   * proportion goes in the first and the rest in the second, which closes the group to the rounded IVA
   * paid, so the exclusively-taxed box stays empty. Without one, the IVA goes in the exclusive box.
   */
  const creditable = (valueIndex: number, ivaIndex: number, notCreditableIndex: number, base: string, iva: string): void => {
    if (share === null) {
      taxed(valueIndex, ivaIndex, base, iva);
      return;
    }
    const credited = new Decimal(iva).times(share.taxed).dividedBy(share.total).toDecimalPlaces(DECIMALES_DIOT).toFixed(DECIMALES_DIOT);
    taxed(valueIndex, ivaIndex + 1, base, credited);
    amount(notCreditableIndex, new Decimal(toWholeUnits(iva)).minus(toWholeUnits(credited)).toFixed(0));
  };

  // MNE-001-1200 · The 8 % goes to the boxes of the entity's region (BORDER_FIELDS), at the same
  // proportion as the 16 %; with no region in force in the month the record has no box for it.
  const borderBoxes = border.region === null ? null : BORDER_FIELDS[border.region];
  if (hasBorderRate(acts)) {
    if (borderBoxes === null) {
      refuse({ key: 'error.DIOT_NO_ENTREGABLE.sat_batch.border_region', params: { who, declared: border.declared, from: border.from } });
    } else {
      creditable(borderBoxes.value - 1, borderBoxes.creditable - 1, borderBoxes.notCreditableProrated - 1, acts.tasa8.base, d.tasa8.iva);
      amount(borderBoxes.value - 1 + RETURNS_AFTER_VALUE, returned.tasa8);
    }
  }
  if (d.otras.length > 0) {
    refuse({ key: 'error.DIOT_NO_ENTREGABLE.sat_batch.unnamed_rates', params: { who, rates: d.otras.map((o) => o.etiqueta).join(', ') } });
  }
  // A foreign supplier does not charge Mexican IVA: the IVA paid on its
  // services is the IVA of importing them (§3.2 fields 16–17, §3.3 26–27).
  if (t.tipoTercero === '05') {
    creditable(15, 25, 43, acts.tasa16.base, d.tasa16.iva);
    amount(15 + RETURNS_AFTER_VALUE, returned.tasa16);
    amount(48, d.exento.base);
  } else {
    creditable(11, 21, 35, acts.tasa16.base, d.tasa16.iva);
    amount(11 + RETURNS_AFTER_VALUE, returned.tasa16);
    amount(49, d.exento.base);
  }
  // MNE-001-918 · The IVA the month paid and may not credit (MNE-001-906, -908)
  // fails a requisite of LIVA art. 5o. fr. I. §3.4 (re-read 2026-12-09, quoted
  // in payables.md) gives each group four boxes: proportion, does not meet the
  // requisites, exempt, not subject. Field 37 is the second box of the 16 %
  // group; 45, of the import of intangibles and services; 29 and 33, of the
  // northern and southern border regions (MNE-001-1200). Other rates are
  // refused above. The box closes its group to the rounded IVA paid, so fields
  // 22 and 37 add to it and 22 stays what the month credits (23 and 36 instead
  // of 22 under the paper's proportion, MNE-001-1167).
  const notCreditable = notCreditableByGroup(r.documentos);
  const closeGroup = (box: number, vat: Decimal, credited: string): void => {
    if (vat.isZero()) return;
    amount(box, vat.isNegative()
      ? vat.toFixed(DECIMALES_DIOT)
      : new Decimal(toWholeUnits(vat.plus(credited).toFixed(DECIMALES_DIOT))).minus(toWholeUnits(credited)).toFixed(0));
  };
  closeGroup(t.tipoTercero === '05' ? 44 : 36, notCreditable.standard, d.tasa16.iva);
  if (borderBoxes !== null) closeGroup(borderBoxes.notMeetingRequisites - 1, notCreditable.border, d.tasa8.iva);
  if (notCreditable.mixed.length > 0) {
    refuse({ key: 'error.DIOT_NO_ENTREGABLE.sat_batch.border_not_creditable_mixed', params: { who, bills: notCreditable.mixed.join(', ') } });
  }
  // #1511 · §3.5 (re-read 2026-12-17): field 52 holds the acts not subject to
  // VAT carried out in Mexico; field 53, those not subject because the supplier
  // has no establishment in Mexico, which is a non-resident supplier's (05).
  // They are the acts a bill line states are not subject.
  amount(t.tipoTercero === '05' ? 52 : 51, d.notSubject.base);
  if (t.tipoTercero === '05') {
    // Field 51 is for DOMESTIC 0 % acts (LIVA art. 2-A). An untaxed bill from a
    // non-resident belongs in field 53 (not subject: no establishment in
    // Mexico), in the import boxes (IVA self-assessed) or in field 49 (exempt
    // import) — a fact of each operation that the ledger does not hold.
    if (!new Decimal(d.tasa0.base).isZero()) {
      refuse({ key: 'error.DIOT_NO_ENTREGABLE.sat_batch.foreign_zero_rate', params: { who, base: d.tasa0.base } });
    }
  } else {
    amount(50, d.tasa0.base);
  }
  amount(47, r.ivaRetenido);
  if (negative.length > 0) {
    // MNE-001-682: the documents the month took out, which is what a vendor payment undone in it leaves.
    const undone = r.documentos.filter((x) => x.creditNote === undefined).filter((x) => new Decimal(x.ivaPagado).isNegative() || new Decimal(baseDelDesglose(x.desglose)).isNegative());
    refuse({
      key: 'error.DIOT_NO_ENTREGABLE.sat_batch.negative_net',
      params: { who, anyUndone: undone.length > 0 ? 'yes' : 'no', undone: undone.map((x) => x.billNumber).join(', ') },
      lists: { fields: { join: '; ', items: negative } },
    });
  }
  // The IVA was credited in the ledger, so the CFDIs were given tax effects.
  f[53] = '01';
  return f;
}

/**
 * The batch file, or the list of every third party that cannot be written.
 * All of them are named at once, for the same reason `construirDiot` collects
 * findings instead of throwing at the first one.
 */
export function serializeSatBatch(
  diot: DiotConstruida,
  options: SatBatchOptions
): { file: string; refusals: SatBatchRefusal[] } {
  const refusals: SatBatchRefusal[] = [];
  if (!PROPORTIONS_WRITTEN.includes(options.proportion)) {
    refusals.push({
      vendorIds: [],
      message: { key: 'error.DIOT_NO_ENTREGABLE.sat_batch.proportion', params: { proportion: options.proportion } },
    });
  }
  // MNE-001-1167 · Only an answered `workpaper_proration` writes the proportion boxes; `taxed_only` is refused
  // upstream (DIOT-WORKPAPER-PRORATION-UNDER-TAXED-ONLY) when the paper prorates the month.
  const p = options.proportion === 'workpaper_proration' ? diot.proration : null;
  const share = p ? { taxed: new Decimal(p.taxedActs), total: new Decimal(p.totalActs) } : null;
  const border: Border = {
    region: borderRegionOfMonth(diot),
    declared: diot.borderRegion?.region ?? 'undeclared',
    from: diot.borderRegion?.from ?? '',
  };
  const lines = groupByKey(diot.renglones).filter((g) => !onlyCreditNotes(g.row)).map((g) =>
    record(g.row, share, border, (message) => refusals.push({ vendorIds: g.vendorIds, message })).join(SEP)
  );
  return { file: lines.join(EOL), refusals };
}
