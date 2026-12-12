import { crc32, deflateRawSync } from 'node:zlib';

// ============================================================
// HOW AN ANEXO 24 FILE IS NAMED AND PACKED FOR THE SAT (MNE-001-905, #608).
//
// CONTRACT: the SAT's own text, read on 2026-12-09. The Anexo 24 of the RMF
// 2026 (DOF 13-01-2026) describes the contents and names no file: it defers to
// the SAT's technical document, whose page on the SAT portal (application
// 42150) did not open from here. What names them is the SAT's FAQ on
// electronic accounting, on its official site at gob.mx (the URL is in
// src/ai/docs/mexico-cfdi.md), question 5: RFC + year + month + key + extension (12 or 13 characters of
// RFC, 4 of year, 2 of month; CT, BN, BC, PL, XC, XF; the extension zip), and
// question 40: each file is compressed as a .zip. The verbatim quotes and
// their source are in src/ai/docs/mexico-cfdi.md.
//
// NOT SETTLED by any text that opened: the name of the XML inside the ZIP. It
// keeps the stem and the `.XML` the generators always used; if the technical
// document ever says otherwise, `deliveryXmlName` is the line to change.
// ============================================================

/** The key of question 5, by document. */
export const SAT_FILE_KEYS = Object.freeze({
  chart: 'CT',
  trialBalanceNormal: 'BN',
  trialBalanceAmended: 'BC',
  journal: 'PL',
  accountSubledger: 'XC',
  folioSubledger: 'XF',
} as const);

export type SatFileKind = keyof typeof SAT_FILE_KEYS;

export interface DeliveryPeriod {
  rfc: string;
  year: number;
  /** 1–13, or already two characters ('13' is the year-end balance). */
  month: number | string;
}

/** RFC + year + month + key, with no extension. */
export function deliveryStem(p: DeliveryPeriod, kind: SatFileKind): string {
  return `${p.rfc}${p.year}${String(p.month).padStart(2, '0')}${SAT_FILE_KEYS[kind]}`;
}

/** The XML's own name, inside the ZIP (its extension is the unsettled part). */
export function deliveryXmlName(p: DeliveryPeriod, kind: SatFileKind): string {
  return `${deliveryStem(p, kind)}.XML`;
}

/** The name of the file uploaded to the SAT. */
export function deliveryZipName(p: DeliveryPeriod, kind: SatFileKind): string {
  return `${deliveryStem(p, kind)}.zip`;
}

/** The SAT's zip name for an XML named by `deliveryXmlName`. */
export function zipNameOf(xmlName: string): string {
  return xmlName.replace(/\.xml$/i, '') + '.zip';
}

/**
 * A ZIP holding one deflated entry. Its timestamp is fixed at 1980-01-01
 * 00:00, the earliest the format holds, so the same XML always gives the same bytes:
 * a ZIP is packaging, and the hash that identifies the document stays the
 * XML's.
 */
export function deliveryZip(entryName: string, data: Buffer): Buffer {
  const name = Buffer.from(entryName, 'utf8');
  const packed = deflateRawSync(data);
  if (data.length > 0xffffffff || packed.length > 0xffffffff) throw new RangeError('File too large for a ZIP without ZIP64');
  const crc = crc32(data);
  const MSDOS_EPOCH_DATE = 0x21;

  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0, 6);
  local.writeUInt16LE(8, 8);
  local.writeUInt16LE(0, 10);
  local.writeUInt16LE(MSDOS_EPOCH_DATE, 12);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(packed.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(name.length, 26);
  local.writeUInt16LE(0, 28);

  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0, 8);
  central.writeUInt16LE(8, 10);
  central.writeUInt16LE(0, 12);
  central.writeUInt16LE(MSDOS_EPOCH_DATE, 14);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(packed.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(name.length, 28);
  // Extra, comment, disk, attributes and the local header's offset (0) stay zero.

  const centralAt = local.length + name.length + packed.length;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + name.length, 12);
  end.writeUInt32LE(centralAt, 16);

  return Buffer.concat([local, name, packed, central, name, end]);
}
