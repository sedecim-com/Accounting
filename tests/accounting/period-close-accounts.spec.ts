import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { ROLE_MAP } from '../../src/services/xml-ingestion/account-roles-seed.js';

/**
 * Guards the year-end sweep against the account it must NOT use.
 * In the seeded Mexican chart 3100 is "Capital Social" and 3200 is
 * "Resultado de Ejercicios Anteriores": closing the year's result into
 * 3100 would misstate equity and violate NIF C-11 (share capital only
 * moves by formal corporate acts).
 *
 * MNE-001-867 (#1068): the close reads three roles, not three codes. The
 * guard moves with it: the roles are seeded on 3900, 3300 and 3200, never on
 * 3100, and the close names no account code of its own.
 */
const SRC = path.join(__dirname, '..', '..', 'src');

describe('generateClosingEntries — cuentas del cierre anual', () => {
  const source = fs.readFileSync(path.join(SRC, 'services', 'accounting', 'period-close.ts'), 'utf-8');
  const close = source.slice(source.indexOf('async function generateClosingEntries'), source.indexOf('async function unsweptBalances'));

  it('seeds retained earnings on 3200, never 3100 (Capital Social)', () => {
    expect(ROLE_MAP.resultados_acumulados).toBe('3200');
    expect(Object.entries(ROLE_MAP).filter(([, code]) => code === '3100')).toEqual([]);
  });

  it('seeds the income summary on 3900 and the result of the year on 3300', () => {
    expect(ROLE_MAP.resumen_de_resultados).toBe('3900');
    expect(ROLE_MAP.resultado_del_ejercicio).toBe('3300');
  });

  it('the close resolves its accounts by role and names no account code', () => {
    expect(close).toContain('closeAccountsByRole(');
    expect(close).not.toMatch(/'3[0-9]{3}'/);
  });

  it('the seeded chart of accounts still assigns those codes as expected', () => {
    const seed = fs.readFileSync(path.join(SRC, 'database', 'seed.ts'), 'utf-8');
    expect(seed).toMatch(/code: '3100', name: 'Capital Social'/);
    expect(seed).toMatch(/code: '3200', name: 'Resultado de Ejercicios Anteriores'/);
    expect(seed).toMatch(/code: '3900', name: 'Resumen de Ingresos y Gastos'/);
  });
});
