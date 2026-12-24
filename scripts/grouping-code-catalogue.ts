/**
 * Extracts the SAT grouping codes (c_CodAgrup) from the Anexo 24 as the DOF
 * publishes it, into src/services/accounting/sat-agrupadores-catalogo.ts.
 *
 *   pdftotext -layout Anexo_24_RMF2026-13012026.pdf anexo24.txt
 *   npx tsx scripts/grouping-code-catalogue.ts anexo24.txt
 *
 * It rewrites the rows and nothing else: the header of that file, with its
 * source and its counts, is written by a person. It writes nothing when the
 * codes are not the ones the official XSD enumerates, because then either the
 * text was cut or the SAT changed one of the two.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { officialEnumeration } from '../src/services/sat/anexo24/official-enumerations.js';

const OUT = path.resolve(__dirname, '..', 'src/services/accounting/sat-agrupadores-catalogo.ts');
const LIST = /(export const C_CODAGRUP[^\n]*= \[\n)[\s\S]*?(\];\n)/;

/** The rows of the table of section A, in the order of the publication. */
export function groupingCodeRows(anexo24: string): { code: string; name: string }[] {
  const lines = anexo24.split(/[\n\f]/);
  const start = lines.findIndex((l) => l.includes('Código agrupador de cuentas del SAT.'));
  const end = lines.findIndex((l, i) => i > start && /^\s*n\* = /.test(l));
  if (start === -1 || end === -1) throw new Error('The text holds no grouping-code table of the Anexo 24.');
  const rows: { code: string; name: string }[] = [];
  for (const line of lines.slice(start + 1, end)) {
    const row = /^\s*(?:(?:1|2|n\*)\s+)?(\d{3}(?:\.\d{2})?)\s+(\S.*?)\s*$/.exec(line);
    if (row) {
      rows.push({ code: row[1], name: row[2].replace(/\s+/g, ' ') });
    } else if (line.trim() !== '' && !line.includes('DIARIO OFICIAL') && rows.length > 0) {
      // A long name goes on in the next line, which carries no code.
      rows[rows.length - 1].name += ` ${line.trim()}`;
    }
  }
  return rows;
}

if (require.main === module) {
  const source = process.argv[2];
  if (source === undefined) throw new Error('Usage: npx tsx scripts/grouping-code-catalogue.ts <anexo24.txt>');
  const rows = groupingCodeRows(fs.readFileSync(source, 'utf-8'));
  const official = officialEnumeration('c_CodAgrup');
  const codes = new Set(rows.map((r) => r.code));
  const apart = [...official].filter((c) => !codes.has(c)).concat([...codes].filter((c) => !official.has(c)));
  if (apart.length > 0 || rows.length !== official.size) {
    throw new Error(`Nothing was written: ${rows.length} rows against ${official.size} of the XSD; apart: ${apart.join(', ')}`);
  }
  const body = rows
    .map((r) => `  { codigo: '${r.code}', nombre: '${r.name.replace(/[\\']/g, '\\$&')}', nivel: ${r.code.includes('.') ? 2 : 1} },\n`)
    .join('');
  fs.writeFileSync(OUT, fs.readFileSync(OUT, 'utf-8').replace(LIST, (_all, open: string, close: string) => open + body + close));
  process.stdout.write(`${rows.length} rows written to ${path.relative(process.cwd(), OUT)}\n`);
}
