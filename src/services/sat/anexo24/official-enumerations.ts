import * as fs from 'node:fs';
import * as path from 'node:path';

// ============================================================
// The closed lists of the Anexo 24, read from the SAT's own XSD (#404).
//
// CodAgrup, Moneda, the national bank attributes and the payment method are
// not patterns: CatalogosParaEsqContE.xsd declares each as an `xs:enumeration`
// list. A value off the list makes the whole file invalid, so the generators
// refuse it before building anything.
//
// CONTRACT: the lists are read from the vendored XSD in `xsd/`, which is kept
// byte for byte with its SHA-256 in provenance.json. They are never copied into
// code by hand: a hand-copied list drifts from the schema the day the SAT
// republishes it, and nothing would notice. `npm run build:api` copies `xsd/`
// next to the compiled module for the same reason.
//
// NOTE: a missing or unreadable XSD throws. It never yields an empty list,
// because an empty list would either refuse every file or, worse, be read as
// «nothing to check».
// ============================================================

/** The vendored schema that declares the four lists, relative to `xsd/`. */
export const OFFICIAL_ENUMERATIONS_XSD =
  'ContabilidadE/1_3/CatalogosParaEsqContE/CatalogosParaEsqContE.xsd';

/**
 * THE c_Banco CODE A FOREIGN BANK IS DECLARED WITH, next to its full name in
 * the matching `*Ext` attribute (#532, the answer of 17 Nov 2026).
 *
 * NOTE: Anexo 24 RMF 2026, apartado G, lists c_Banco for «bancos nacionales»,
 * and `999 N/A` is its only entry that names no institution. No SAT text found
 * assigns it to a foreign bank: it is a reading, the only encoding that
 * validates and declares no resident bank that was not used. The spec ties it
 * to the vendored list, so a republished c_Banco without it turns red.
 */
export const FOREIGN_BANK_CODE = '999';

/**
 * MNE-001-502 · THE LONGEST FOREIGN BANK NAME A `*Ext` ATTRIBUTE TAKES.
 * PolizasPeriodo 1.3 restricts BanEmisExt, BancoOriExt and BancoDestExt to
 * `xs:maxLength 150`, and an XSD length counts characters, which are code
 * points, not UTF-16 units. The spec ties it to the vendored schema.
 */
export const EXT_MAX_CHARACTERS = 150;

/** How long a text is for `xs:maxLength`, and for a VARCHAR column: in code points, not in UTF-16 units. */
export const xsdLength = (text: string): number => [...text].length;

/**
 * MNE-001-615 · How long a foreign bank's name is in its `*Ext` attribute: the
 * text as the vouchers' sanitizer leaves it (each run of whitespace one space,
 * trimmed), counted in code points as the XSD counts characters. The vouchers
 * file and `bank account create|edit|show` read the same count.
 */
export function extCharacters(name: string): number {
  return xsdLength(name.replace(/\s+/g, ' ').trim());
}

/** The `xs:simpleType` names the generators check against. */
export type OfficialEnumeration = 'c_CodAgrup' | 'c_Banco' | 'c_Moneda' | 'c_MetPagos';

let cache: Map<string, ReadonlySet<string>> | undefined;

/** Every enumerated simple type in the schema text, by name. */
export function parseEnumerations(xsd: string): Map<string, ReadonlySet<string>> {
  const types = new Map<string, ReadonlySet<string>>();
  for (const block of xsd.matchAll(/<xs:simpleType name="([^"]+)">([\s\S]*?)<\/xs:simpleType>/g)) {
    const values = [...block[2].matchAll(/<xs:enumeration value="([^"]*)"\s*\/>/g)].map((v) => v[1]);
    if (values.length > 0) types.set(block[1], new Set(values));
  }
  return types;
}

/** The values the official XSD admits for one of the closed lists. */
export function officialEnumeration(type: OfficialEnumeration): ReadonlySet<string> {
  cache ??= parseEnumerations(
    fs.readFileSync(path.join(__dirname, 'xsd', OFFICIAL_ENUMERATIONS_XSD), 'utf-8')
  );
  const values = cache.get(type);
  if (values === undefined) {
    throw new Error(`${OFFICIAL_ENUMERATIONS_XSD} declares no enumeration named ${type}.`);
  }
  return values;
}

/** The characters the Num attribute of a check node admits (maxLength in the vouchers schema), as `xsdLength` counts them. A longer one fails the whole file. */
export const CHECK_NUMBER_MAX = 20;
