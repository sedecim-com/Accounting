import * as fs from 'node:fs';
import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

vi.mock('../../../src/database/connection.js', () => ({ query: vi.fn(), withTransaction: vi.fn() }));

import { query } from '../../../src/database/connection.js';
import { C_CODAGRUP } from '../../../src/services/accounting/sat-agrupadores-catalogo.js';
import { validarCodigoAgrupador } from '../../../src/services/accounting/sat-agrupadores.js';
import { readAgrupador } from '../../../src/services/accounting/sat-agrupador-account-type.js';
import { officialEnumeration } from '../../../src/services/sat/anexo24/official-enumerations.js';
import { t } from '../../../src/i18n/index.js';

/**
 * MNE-001-1280 · The seeded c_CodAgrup is the SAT's, whole, and a heading code
 * is noticed. The list stopped at 811.01: a well-classified memorandum account
 * was refused.
 */

const FILE = 'src/services/accounting/sat-agrupadores-catalogo.ts';
const mockQuery = query as unknown as Mock;
const CONTEXT = { politica: 'rechazar', hayCatalogo: true, fecha: '2026-07-31' };

beforeEach(() => {
  mockQuery.mockReset();
  mockQuery.mockResolvedValue({ rows: [{ codigo: 'x', nombre: 'The row the table holds', nivel: 1 }] });
});

async function noticeOf(code: string, context = CONTEXT): Promise<string | null> {
  const r = await validarCodigoAgrupador(context, code);
  expect(r.accion).not.toBe('rechazar');
  return r.headingNotice === undefined ? null : t(r.headingNotice.key, r.headingNotice.params, 'es');
}

describe('the list is the enumeration of the official XSD', () => {
  it('holds the 1,080 codes of c_CodAgrup, none missing and none extra', () => {
    const official = officialEnumeration('c_CodAgrup');
    const seeded = new Set(C_CODAGRUP.map((row) => row.codigo));
    expect([...official].filter((code) => !seeded.has(code))).toEqual([]);
    expect([...seeded].filter((code) => !official.has(code))).toEqual([]);
    expect(C_CODAGRUP).toHaveLength(official.size);
    expect(official.size).toBe(1080);
  });

  it('its header states the counts of the list it heads', () => {
    const header = fs.readFileSync(FILE, 'utf-8').split('export interface')[0];
    const headings = C_CODAGRUP.filter((row) => row.nivel === 1).length;
    expect(header).toContain(`${C_CODAGRUP.length} códigos: ${headings} rubros (nivel 1)`);
    expect(header).toContain(`y ${C_CODAGRUP.length - headings} subcuentas (nivel 2)`);
  });

  it('keeps the whole of a name the DOF prints on two lines', () => {
    const cut = C_CODAGRUP.filter((row) => /\s(?:de|y|o|a|en|por|con|para|del|la|el|los|las|cuentas de)$/.test(row.nombre));
    expect(cut).toEqual([]);
    expect(C_CODAGRUP.find((row) => row.codigo === '899.02')?.nombre).toBe('Contra cuenta otras cuentas de orden');
  });
});

describe('a heading code is accepted with a notice that names its subaccounts', () => {
  it('105 proposes 105.01 and the others', async () => {
    const text = await noticeOf('105');
    expect(text).toContain('2.8.1.5');
    for (const code of ['105.01 Clientes nacionales', '105.02', '105.03', '105.04']) expect(text).toContain(code);
  });

  it('a heading of 84 subaccounts names the first and says where the list ends', async () => {
    const text = await noticeOf('601');
    expect(text).toContain('601.01');
    expect(text).toContain('601.84');
    expect(text!.length).toBeLessThan(1200);
  });

  it('is given too when the year has no catalogue loaded, next to that warning', async () => {
    const r = await validarCodigoAgrupador({ ...CONTEXT, hayCatalogo: false }, '105');
    expect(r.aviso?.key).toBe('accounting.grouping_code.catalog_not_seeded');
    expect(r.headingNotice?.key).toBe('accounting.grouping_code.heading');
  });

  it('the codes with no subaccount, and the subaccounts, carry none', async () => {
    for (const code of ['000', '300', '400', '500', '600', '700', '800', '105.01', '899.01']) {
      expect(await noticeOf(code), code).toBeNull();
    }
  });

  it('100 and 200 carry none: fr. I says their rows are not first-level subaccounts', async () => {
    for (const code of ['100', '100.01', '200', '200.02']) expect(await noticeOf(code), code).toBeNull();
  });
});

describe('what the added codes say about an account', () => {
  it('812 to 816 and 899 are memorandum accounts', () => {
    for (const code of ['811.02', '812', '813.02', '814.01', '815', '816.02', '899', '899.01']) {
      expect(readAgrupador(code).verdict, code).toBe('cuentas_de_orden');
    }
  });

  it('000 is the code of the financial sector and says nothing about the type', () => {
    expect(C_CODAGRUP.find((row) => row.codigo === '000')?.nombre).toMatch(/exclusivo .* sector financiero/);
    expect(readAgrupador('000').base).toBeNull();
  });
});
