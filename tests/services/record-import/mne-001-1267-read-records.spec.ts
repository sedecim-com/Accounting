import { describe, it, expect } from 'vitest';
import { readRecords, headerKey } from '../../../src/services/record-import/engine.js';
import { customerImport } from '../../../src/services/ar/customer-import.js';
import { entityScope } from '../../../src/database/scope.js';
import { ValidationError } from '../../../src/utils/errors.js';

/** MNE-001-1267 (#1327) · what the engine reads and refuses, before any database. */

const ctx = { scope: entityScope('t1', 'e1'), country: 'MX', userId: 'u1' };
const read = (csv: string | Buffer, country: string | null = 'MX') =>
  readRecords(customerImport, Buffer.from(csv as string), { ...ctx, country });
const refusal = async (csv: string | Buffer, country?: string | null): Promise<ValidationError> => {
  const err = await read(csv, country).then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(ValidationError);
  return err as ValidationError;
};
type Listed = { row: number; column: string; reason: string }[];
const defects = async (csv: string, country?: string | null) =>
  ((await refusal(csv, country)).details as { defects: Listed }).defects.map((d) => [d.row, d.column]);

describe('MNE-001-1267 · the header', () => {
  it('answers to its Spanish names, with accents, case and spaces', async () => {
    expect(headerKey(' Teléfono  de Contacto ')).toBe('telefono_de_contacto');
    const [one] = await read('Razón Social;R.F.C.;Correo electrónico;MONEDA\nUna SA;abc800101ab1;a@example.com;usd\n'.replace('R.F.C.', 'RFC'));
    expect(one).toMatchObject({
      row: 2,
      input: { company_name: 'Una SA', tax_id: 'ABC800101AB1', tax_id_type: 'rfc', email: 'a@example.com', currency_code: 'USD' },
    });
  });

  it('refuses a column it does not load, one named twice, none with a name, and an empty file', async () => {
    expect((await refusal('name,credit limit\nUna,5\n')).message).toMatch(/credit limit.*It loads: name, first_name/);
    expect((await refusal('name,nombre\nUna,Una\n')).message).toMatch(/Two columns of the file are name/);
    expect((await refusal('rfc,email\nABC800101AB1,a\n')).message).toMatch(/needs one of these: name, first_name/);
    for (const empty of ['', 'name\n', 'name\n\n']) expect((await refusal(empty)).message).toMatch(/no rows to load/);
  });

  it('refuses bytes that are not UTF-8 instead of storing broken names', async () => {
    expect((await refusal(Buffer.from('name\nPeña\n', 'latin1'))).message).toMatch(/not UTF-8/);
    await expect(read(Buffer.from('\ufeffname\r\nPeña\r\n'))).resolves.toHaveLength(1);
  });
});

describe('MNE-001-1267 · the rows', () => {
  it('a cell with a line break is one line, and the rows after it keep the number a spreadsheet shows', async () => {
    const rows = await read('name,phone\n"Una\nSA de CV",55\n\nDos,66\n');
    expect(rows.map((r) => [r.row, r.identity.name])).toEqual([[2, 'Una SA de CV'], [4, 'Dos']]);
  });

  it('names every defect of the file with its row and its column', async () => {
    const csv =
      'nombre,rfc,tipo de identificador,moneda,telefono,\n' +
      ',ABC800101AB1,,,,\n' + // 2: no name
      'Tres,XX,,,,\n' + // 3: malformed RFC
      'Cuatro,,rfc,,,\n' + // 4: a type alone
      'Cinco,ABC800101AB1,curp,,,\n' + // 5: unknown type
      'Seis,,,pesos,,\n' + // 6: currency
      `Siete,,,,${'5'.repeat(51)},\n` + // 7: too long
      'Ocho,ABC800101AB2\n' + // 8: short
      'Nueve,,,,,,sobra\n' + // 9: long
      'Diez,,,,,suelta\n' + // 10: a value under no name
      'Once,ABC800101AB3,,,,\n' +
      'Doce,abc800101ab3,,,,\n' + // 12: the RFC of row 11
      'Trece,,,,,\n' +
      'TRECE,,,,,\n'; // 14: the name of row 13
    expect(await defects(csv)).toEqual([
      [2, 'nombre'], [3, 'rfc'], [4, 'tipo de identificador'], [5, 'tipo de identificador'], [6, 'moneda'], [7, 'telefono'],
      [8, 'tipo de identificador'], [9, '7'], [10, '6'], [12, 'rfc'], [14, 'nombre'],
    ]);
    const err = await refusal(csv);
    expect(err.message).toMatch(/^Nothing was written: 11 data of the file/);
    expect(err.localized('es')).toMatch(/Renglón 12, columna rfc: es el mismo que el del renglón 11/);
  });

  it('asks for the type of the tax id where the country has none', async () => {
    expect(await defects('name,tax_id\nUna,123\n', 'DE')).toEqual([[2, 'tax_id_type']]);
    expect((await read('name,tax_id,tax_id_type\nUna,DE123456789,VAT\n', 'DE'))[0].input.tax_id_type).toBe('vat');
    expect(await defects('name,tax_id\nUna,123\n', null)).toEqual([[2, 'tax_id_type']]);
  });

  it('lists fifty defects and counts the rest', async () => {
    const err = await refusal(`name,currency\n${Array.from({ length: 60 }, (_, i) => `N${i},x`).join('\n')}\n`);
    expect(err.message.match(/^Row \d+/gm)).toHaveLength(50);
    expect(err.message).toMatch(/10 more are not listed/);
    expect((err.details as { defects: Listed }).defects).toHaveLength(60);
  });

  it('a generic RFC identifies nobody, and an individual is known by both names', async () => {
    const rows = await read('first_name,last_name,rfc\nAna,Ruiz,XAXX010101000\nAna,Díaz,XAXX010101000\n');
    expect(rows.map((r) => r.identity)).toEqual([
      { keys: [], hasTaxId: true, name: 'Ana Ruiz' },
      { keys: [], hasTaxId: true, name: 'Ana Díaz' },
    ]);
  });
});
