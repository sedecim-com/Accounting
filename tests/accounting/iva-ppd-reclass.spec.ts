import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

vi.mock('../../src/utils/logger.js', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('../../src/database/connection.js', () => ({
  query: vi.fn(async () => ({ rows: [] })),
  withTransaction: vi.fn(),
  currentTenant: vi.fn(),
}));
vi.mock('../../src/services/fiscal/filed-returns.js', () => ({
  filedReturnInForce: vi.fn(async () => null),
}));

import fs from 'node:fs';
import path from 'node:path';
import { censarIvaPpd, censusUnpaidLegacyPue, unpaidShareOfIva } from '../../src/services/accounting/iva-ppd-reclass.js';
import { filedReturnInForce } from '../../src/services/fiscal/filed-returns.js';
import type { AppError } from '../../src/utils/errors.js';
import { sqlKeepsMexicanBooks } from '../../src/services/jurisdiction/jurisdiction.js';
import { query } from '../../src/database/connection.js';

const mockQuery = query as unknown as Mock;

const TENANT = '11111111-2222-3333-4444-555555555555';

beforeEach(() => {
  mockQuery.mockReset();
  mockQuery.mockResolvedValue({ rows: [] });
});

async function sqlDelCenso(): Promise<string> {
  await censarIvaPpd(TENANT);
  const [sql] = mockQuery.mock.calls[0] as [string, unknown[]];
  return sql;
}

// ============================================================
// EL BORDE DE JURISDICCIÓN DE ESTE CENSO VIVE DENTRO DEL SQL
//
// Este censo alimenta a `reclasificar`, que ESCRIBE asientos y puede reabrir
// periodos cerrados. Su frontera no puede ser un `filter` en memoria: si la
// consulta trae de más, basta un olvido para que la corrección toque libros
// que no le tocan. Estas pruebas fijan las dos mitades de esa promesa — que
// el predicado sigue en el `WHERE`, y que es EL predicado y no una copia.
// ============================================================

describe('censarIvaPpd — la frontera de jurisdicción, dentro de la consulta', () => {
  it('el predicado que acota por jurisdicción está en el WHERE, antes del ORDER BY', async () => {
    const sql = await sqlDelCenso();
    const posicion = sql.indexOf(sqlKeepsMexicanBooks('le'));
    expect(posicion).toBeGreaterThan(-1);
    expect(posicion).toBeGreaterThan(sql.indexOf('WHERE'));
    expect(posicion).toBeLessThan(sql.indexOf('ORDER BY'));
  });

  /**
   * No basta con que el predicado esté: tiene que ser el MISMO texto que el
   * módulo de jurisdicción emite. Una copia escrita a mano aquí sería el
   * defecto original con otro nombre — cuatro predicados que coincidían en el
   * caso normal y diferían en el borde.
   */
  it('el texto lo emite el conmutador, no está escrito a mano en este archivo', async () => {
    const sql = await sqlDelCenso();
    expect(sql).toContain(sqlKeepsMexicanBooks('le'));
    // Y las dos comparaciones en crudo que este archivo tenía ya no están: si
    // vuelven, es que alguien reintrodujo la copia.
    expect(sql).not.toContain("le.incorporation_country = 'MX'");
    expect(sql).not.toMatch(/incorporation_country\s*=\s*'MX'/);
  });

  /**
   * El borde de este consumidor es el mismo que el del módulo, y por eso se
   * pregunta desde aquí: la escritura de la columna —dos espacios en blanco,
   * minúsculas— no puede dejar fuera del censo a una entidad cuyo catálogo es
   * mexicano. `CHAR(2)` sin CHECK admite las dos formas y el `= 'MX'` que
   * este archivo tenía las descartaba.
   */
  it('el borde de la columna viaja con el predicado: btrim, upper y el nulo como ausente', async () => {
    const sql = await sqlDelCenso();
    expect(sql).toContain("coalesce(upper(btrim(le.incorporation_country)), '') IN ('', 'MX')");
    expect(sql).toContain("coalesce(le.accounting_standard, '') = 'mx_nif'");
  });

  it('sigue acotando por inquilino y por entidad dentro del SQL, no después', async () => {
    const sql = await sqlDelCenso();
    expect(sql).toContain('le.tenant_id = $1');
    expect(sql).toContain('le.id = $2::uuid');
  });

  it('pasa el inquilino, la entidad opcional y la marca de idempotencia como parámetros', async () => {
    await censarIvaPpd(TENANT, null);
    const [, params] = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(params[0]).toBe(TENANT);
    expect(params[1]).toBeNull();
    expect(params[2]).toBe('iva_reclass');
  });

  // MNE-001-1160: a reversed reclass gave its VAT back to 1130, so the census lists the bill again.
  it('counts as already reclassed only a reclass that stands, not a reversed one', async () => {
    const sql = (await sqlDelCenso()).replace(/\s+/g, ' ');
    expect(sql).toContain("WHERE r.source_type = $3 AND r.source_id = je.id AND r.status = 'posted' AND r.reversed_by_entry_id IS NULL )");
  });
});

// #95 (MNE-001-041): the unpaid share was rounded at one scale and posted at
// another. MNE-001-1006: the ledger posts the cent since MNE-001-862 part 2g,
// so the one rounding is to the cent: at four decimals the entry was refused.
describe('unpaidShareOfIva', () => {
  it('rounds once, half up, to the cent the entry is posted at', () => {
    // 160 x 773.33 / 1160 = 106.66620...: four decimals were refused by the ledger.
    expect(unpaidShareOfIva('160.0000', '773.33', '1160.00').toFixed(4)).toBe('106.6700');
    // 160 x 333.33 / 1160 = 45.97655...: half up, once, from the exact quotient.
    expect(unpaidShareOfIva('160.0000', '333.33', '1160.00').toFixed(4)).toBe('45.9800');
  });

  it('moves the whole IVA of an unpaid document and none of a paid one', () => {
    expect(unpaidShareOfIva('160.0000', '1160.00', '1160.00').toFixed(4)).toBe('160.0000');
    expect(unpaidShareOfIva('160.0000', '0', '1160.00').toFixed(4)).toBe('0.0000');
  });
});

// MNE-001-681 (#854): the legacy received PUE, one entity and one month at a time.
describe('censusUnpaidLegacyPue', () => {
  const scope = { kind: 'entity' as const, tenantId: TENANT, entityId: '99999999-2222-3333-4444-555555555555' };

  it('asks for the PUE of that entity and month inside the SQL, under the same jurisdiction predicate', async () => {
    await censusUnpaidLegacyPue(scope, '2026-03');
    const [sql, params] = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(params).toEqual([TENANT, scope.entityId, 'iva_reclass', 'PUE', '2026-03-01']);
    const where = sql.indexOf('WHERE le.tenant_id');
    expect(sql.indexOf(sqlKeepsMexicanBooks('le'))).toBeGreaterThan(where);
    expect(sql.indexOf('xd.metodo_pago = $4')).toBeGreaterThan(where);
    expect(sql.indexOf("date_trunc('month', je.entry_date) = $5::date")).toBeGreaterThan(where);
    expect(sql).toContain('b.amount_due > 0');
    expect(vi.mocked(filedReturnInForce).mock.calls[0].slice(0, 3)).toEqual([scope, 'iva_monthly', '2026-03']);
  });

  it('refuses a malformed month by key before reading anything', async () => {
    const err = await censusUnpaidLegacyPue(scope, '2026-3').catch((e: AppError) => e);
    expect((err as AppError).messageKey?.key).toBe('iva_reclass.month_invalid');
    expect(mockQuery).not.toHaveBeenCalled();
  });

  // Writing is agent: false. The remedy is a script a person runs (npm run reclass:iva-ppd);
  // no agent tool and no CLI leaf may reach the module that writes it.
  it('no module under src/ai or src/cli imports the reclass', () => {
    const root = path.join(__dirname, '..', '..', 'src');
    const files = ['ai', 'cli'].flatMap((d) => fs.readdirSync(path.join(root, d), { recursive: true, encoding: 'utf8' })
      .filter((f) => f.endsWith('.ts')).map((f) => path.join(root, d, f)));
    expect(files.length).toBeGreaterThan(0);
    expect(files.filter((f) => fs.readFileSync(f, 'utf8').includes('iva-ppd-reclass'))).toEqual([]);
  });
});
