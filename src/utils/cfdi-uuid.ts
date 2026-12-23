// ============================================================
// THE UUID OF A CFDI: ITS OFFICIAL FORM, AND THE ONE WAY IT IS WRITTEN HERE
//
// Anexo 20 gives the UUID one form (the pattern of cfdv40.xsd and of
// the Anexo 24's PolizasPeriodo): 8-4-4-4-12 hexadecimal digits, in either
// letter case. The two cases name one document, so a comparison of two of them
// in SQL is `lower(a) = lower(b)`: that is what the indexes of migration 420
// are built on.
//
// What the program writes is upper case: the case the SAT stamps and prints,
// and the one the Anexo 24 files carry. Rows an earlier version stored in
// lower case stay as they are; no reader depends on the case.
// ============================================================

const OFFICIAL_FORM = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i;

/** True when `text`, exactly as it is, has the official form in either letter case. */
export function isCfdiUuid(text: string): boolean {
  return OFFICIAL_FORM.test(text);
}

/**
 * `text` as the program stores it: with no space around it, and in upper case
 * when it is a UUID. A text that is not one keeps its letters: whoever requires
 * the form asks `isCfdiUuid`.
 */
export function canonicalCfdiUuid(text: string): string {
  const trimmed = text.trim();
  return isCfdiUuid(trimmed) ? trimmed.toUpperCase() : trimmed;
}
