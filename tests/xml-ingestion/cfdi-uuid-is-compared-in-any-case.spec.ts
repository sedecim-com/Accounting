import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The UUID of a CFDI names the same document in either letter case, so a query
 * that looks for one writes lower() on the column (migration 420 has the index).
 * This reads the SQL of src and names the comparisons that do not.
 */
const SRC = path.resolve(__dirname, '../../src');
const sources = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    return e.isDirectory() ? sources(full) : /\.ts$/.test(e.name) ? [full] : [];
  });

/** `cfdi_uuid = $1`, `x.cfdi_uuid = b.bill_cfdi_uuid`, `cfdi_uuid IN (`: the column as it is on either side. */
const RAW = /(?<!lower\()(?<!upper\()\b(?:\w+\.)?(?:bill_)?cfdi_uuid(?:::text)?\s*(?:=\s*(?:\$\d|ANY\b|\w+\.\w+)|(?:NOT\s+)?IN\s*\()/g;

/**
 * Not a search of a CFDI: file → how many times. A SET that writes the column,
 * and the two columns of type uuid (the SAT census and the payroll receipts),
 * which have no letter case.
 */
const NOT_A_SEARCH: Record<string, number> = {
  // SET cfdi_uuid = $n
  'api/rest/routes/invoices.ts': 1,
  'services/ap/bill-support.ts': 1,
  'services/ap/opening-bills.ts': 1,
  'services/ar/opening-invoices.ts': 1,
  'services/payroll/mx/cfdi-nomina-generator.ts': 1,
  'services/xml-ingestion/rep-linkage.ts': 1,
  // sat_cfdi_census.cfdi_uuid is of type uuid, and prints in lower case.
  'services/sat-census/reconcile.ts': 1,
};

describe('a query compares the UUID of a CFDI in any letter case', () => {
  it('no comparison in src takes the column as it is written', () => {
    const found: Record<string, number> = {};
    const lines: string[] = [];
    for (const file of sources(SRC)) {
      const text = fs.readFileSync(file, 'utf8');
      for (const m of text.matchAll(RAW)) {
        const name = path.relative(SRC, file).split(path.sep).join('/');
        found[name] = (found[name] ?? 0) + 1;
        lines.push(`${name}:${text.slice(0, m.index).split('\n').length}: ${m[0]}`);
      }
    }
    expect(found, lines.join('\n')).toEqual(NOT_A_SEARCH);
  });
});
