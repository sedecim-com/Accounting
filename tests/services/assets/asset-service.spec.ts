import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

vi.mock('../../../src/database/connection.js', () => ({
  query: vi.fn(),
  withTransaction: vi.fn(),
  currentTenant: vi.fn(() => 'tenant-1'),
}));

import { withTransaction } from '../../../src/database/connection.js';
import {
  CATALOGO_LISR,
  US_ASSET_CLASSES,
  crearActivo,
  inicioDeDepreciacion,
  montosDelAlta,
  sembrarCategoriasDeActivo,
  assetTaxRate,
  vidaUtilCoherente,
  type DatosDeAlta,
} from '../../../src/services/assets/asset-service.js';
import { ConflictError, NotFoundError, ValidationError, textIn } from '../../../src/utils/errors.js';
import { MACRS_CLASSES } from '../../../src/services/assets/depreciation-math.js';
import { clienteFalso, type ReglaConsulta } from '../../helpers/fake-pg.js';

const mockTx = withTransaction as unknown as Mock;

const ENTIDAD = 'e0000000-0000-0000-0000-000000000001';
const AJENA = 'e0000000-0000-0000-0000-000000000002';
const CATEGORIA = 'c0000000-0000-0000-0000-000000000001';
const CUENTA_ACTIVO = 'a0000000-0000-0000-0000-00000000121a';
const CUENTA_ACUMULADA = 'a0000000-0000-0000-0000-00000000129a';
const CUENTA_GASTO = 'a0000000-0000-0000-0000-00000000614a';
const USUARIO = 'u0000000-0000-0000-0000-000000000001';

const categoriaBase = (over: Record<string, unknown> = {}) => ({
  id: CATEGORIA,
  name: 'Equipo de Cómputo',
  is_active: true,
  default_useful_life_years: 4,
  default_useful_life_months: null,
  max_tax_rate: null,
  default_depreciation_method: 'straight_line',
  default_asset_account_id: CUENTA_ACTIVO,
  default_depreciation_account_id: CUENTA_ACUMULADA,
  default_expense_account_id: CUENTA_GASTO,
  ...over,
});

const altaMinima = (over: Partial<DatosDeAlta> = {}): DatosDeAlta => ({
  asset_name: 'Laptop de dirección',
  category_id: CATEGORIA,
  acquisition_date: '2026-03-20',
  acquisition_cost: '33333.33',
  contabilizacion: 'ya_contabilizado',
  ...over,
});

/**
 * El arnés del alta. Ante SQL no previsto LANZA (fake-pg), así que cada regla
 * que aparece aquí es una consulta que `crearActivo` TIENE que hacer: si un
 * día dejara de acotar por entidad, la regla dejaría de casar y la prueba
 * moriría en vez de pasar en verde.
 */
function arnesDeAlta(opciones: {
  categoria?: Record<string, unknown> | null;
  cuentas?: string[];
  politicas?: Record<string, string>;
  vendors?: Record<string, unknown>[];
  fallaInsert?: { code: string };
  /** MNE-001-1043 · The currency the entity keeps its books in. */
  currency?: string;
} = {}) {
  const categoria = opciones.categoria === undefined ? categoriaBase() : opciones.categoria;
  const cuentas = opciones.cuentas ?? [CUENTA_ACTIVO, CUENTA_ACUMULADA, CUENTA_GASTO];
  const politicas = opciones.politicas ?? {};

  const reglas: ReglaConsulta[] = [
    {
      cuando: /SELECT functional_currency FROM legal_entities WHERE id = \$1/,
      responde: { rows: [{ functional_currency: opciones.currency ?? 'MXN' }] },
    },
    {
      // MNE-001-1354 · Whose tax schedule: complete months are the LISR's.
      cuando: /SELECT incorporation_country, accounting_standard FROM legal_entities/,
      responde: { rows: [{ incorporation_country: 'MX', accounting_standard: 'mx_nif' }] },
    },
    {
      cuando: /FROM asset_categories WHERE id = \$1 AND entity_id = \$2/,
      responde: { rows: categoria === null ? [] : [categoria] },
    },
    {
      cuando: /FROM policy_decisions/,
      responde: (_sql, params) => {
        const clave = String(params[1]);
        const valor = politicas[clave];
        if (valor === undefined) return { rows: [] };
        return {
          rows: [
            {
              key: clave,
              status: 'resolved',
              resolved_value: valor,
              question: 'q',
              resolution_notes: null,
              default_value: null,
              default_rationale: null,
            },
          ],
        };
      },
    },
    {
      cuando: /FROM accounts WHERE entity_id = \$1 AND is_header = false AND id = ANY/,
      responde: { rows: cuentas.map((id) => ({ id })) },
    },
    {
      cuando: /FROM vendors WHERE id = \$1 AND entity_id = \$2/,
      responde: { rows: opciones.vendors ?? [] },
    },
    { cuando: /INSERT INTO entity_sequences/, responde: { rows: [{ value: '7' }] } },
    {
      cuando: /INSERT INTO fixed_assets/,
      responde: () => {
        if (opciones.fallaInsert) throw Object.assign(new Error('duplicado'), opciones.fallaInsert);
        return { rows: [{ id: 'af-1', asset_number: 'AF-2026-00007' }] };
      },
    },
    { cuando: /INSERT INTO audit_log/, responde: { rowCount: 1 } },
  ];

  const f = clienteFalso(reglas);
  mockTx.mockImplementation((fn: (c: unknown) => unknown) => Promise.resolve(fn(f.client)));
  return f;
}

/** Los parámetros del INSERT de la ficha, por posición. */
const paramsDelAlta = (f: ReturnType<typeof clienteFalso>): unknown[] =>
  f.consultas.find((c) => /INSERT INTO fixed_assets/.test(c.sql))?.params ?? [];

beforeEach(() => {
  vi.clearAllMocks();
});

// ============================================================
describe('vidaUtilCoherente', () => {
  it('con sólo los años, los meses son los años por doce', () => {
    expect(vidaUtilCoherente(10, undefined, null)).toEqual({ anios: 10, meses: 120 });
  });

  it('con sólo los meses, los años son el TECHO: los 40 meses del 30% son 4 años', () => {
    expect(vidaUtilCoherente(undefined, 40, null)).toEqual({ anios: 4, meses: 40 });
  });

  it('acepta el par que casa aunque los meses no sean múltiplo de doce', () => {
    expect(vidaUtilCoherente(4, 40, null)).toEqual({ anios: 4, meses: 40 });
  });

  it('rechaza el par que no casa: 40 meses no son 3 años', () => {
    expect(() => vidaUtilCoherente(3, 40, null)).toThrow(ValidationError);
    expect(() => vidaUtilCoherente(3, 40, null)).toThrow(/40 months fit in 4 year/);
  });

  it('rechaza el par que miente en el otro sentido: 12 meses no son 5 años', () => {
    expect(() => vidaUtilCoherente(5, 12, null)).toThrow(ValidationError);
  });

  it('sin años ni meses, toma la vida por omisión de la categoría', () => {
    expect(vidaUtilCoherente(undefined, undefined, 20)).toEqual({ anios: 20, meses: 240 });
  });

  it('sin años, sin meses y sin defecto de categoría, exige que alguien lo diga', () => {
    expect(() => vidaUtilCoherente(undefined, undefined, null)).toThrow(
      /Neither the registration nor the class says how long/
    );
  });

  it('rechaza una vida de cero meses', () => {
    expect(() => vidaUtilCoherente(undefined, 0, null)).toThrow(ValidationError);
  });

  it('rechaza una vida fraccionaria en años', () => {
    expect(() => vidaUtilCoherente(3.5, undefined, null)).toThrow(ValidationError);
  });
});

// ============================================================
describe('montosDelAlta', () => {
  it('conserva los CUATRO decimales de la columna, no dos', () => {
    expect(montosDelAlta('33333.3333', undefined)).toEqual({
      costo: '33333.3333',
      salvamento: '0.0000',
    });
  });

  it('rechaza el costo cero', () => {
    expect(() => montosDelAlta('0', undefined)).toThrow(/greater than zero/);
  });

  it('rechaza el costo negativo', () => {
    expect(() => montosDelAlta('-1500', undefined)).toThrow(ValidationError);
  });

  it('rechaza el costo que no es número, en vez de dejarlo llegar al INSERT', () => {
    expect(() => montosDelAlta('mil quinientos', undefined)).toThrow(/is not a number/);
  });

  it('rechaza el salvamento negativo', () => {
    expect(() => montosDelAlta('1000', '-1')).toThrow(/cannot be negative/);
  });

  it('rechaza el salvamento que supera el costo', () => {
    expect(() => montosDelAlta('1000', '1200')).toThrow(/cannot reach or exceed the acquisition cost/);
  });

  it('rechaza el salvamento IGUAL al costo: el CHECK del esquema es estricto', () => {
    expect(() => montosDelAlta('1000', '1000')).toThrow(ValidationError);
  });

  it('acepta el salvamento por debajo del costo y lo normaliza a cuatro decimales', () => {
    expect(montosDelAlta('1000', '250.5')).toEqual({ costo: '1000.0000', salvamento: '250.5000' });
  });
});

// ============================================================
describe('inicioDeDepreciacion', () => {
  it('con mes completo arranca el día 1 del mes de la compra', () => {
    expect(inicioDeDepreciacion('2026-03-20', 'mes_completo')).toBe('2026-03-01');
  });

  it('con proporcional por días arranca el día de la compra', () => {
    expect(inicioDeDepreciacion('2026-03-20', 'proporcional_dias')).toBe('2026-03-20');
  });
});

// ============================================================
describe('crearActivo · la frontera de entidad', () => {
  it('busca la categoría acotada por entity_id DENTRO del SQL', async () => {
    const f = arnesDeAlta();
    await crearActivo(ENTIDAD, altaMinima(), USUARIO);
    const consulta = f.consultas.find((c) => /FROM asset_categories/.test(c.sql));
    expect(consulta?.sql).toMatch(/WHERE id = \$1 AND entity_id = \$2/);
    expect(consulta?.params).toEqual([CATEGORIA, ENTIDAD]);
  });

  it('la categoría de otra entidad es indistinguible de la que no existe', async () => {
    arnesDeAlta({ categoria: null });
    await expect(crearActivo(AJENA, altaMinima(), USUARIO)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('comprueba las tres cuentas contra el catálogo de la entidad, en el SQL', async () => {
    const f = arnesDeAlta();
    await crearActivo(ENTIDAD, altaMinima(), USUARIO);
    const consulta = f.consultas.find((c) => /FROM accounts/.test(c.sql));
    expect(consulta?.sql).toMatch(/entity_id = \$1 AND is_header = false/);
    expect(consulta?.params[0]).toBe(ENTIDAD);
  });

  it('rechaza la cuenta que no está en el catálogo de la entidad, nombrando el campo', async () => {
    // El catálogo devuelve sólo dos de las tres: la de gasto es ajena.
    arnesDeAlta({ cuentas: [CUENTA_ACTIVO, CUENTA_ACUMULADA] });
    await expect(crearActivo(ENTIDAD, altaMinima(), USUARIO)).rejects.toThrow(
      /depreciation_expense_account_id/
    );
  });

  it('rechaza el proveedor de otra entidad', async () => {
    arnesDeAlta({ vendors: [] });
    await expect(
      crearActivo(ENTIDAD, altaMinima({ vendor_id: 'v0000000-0000-0000-0000-000000000001' }), USUARIO)
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});

// ============================================================
describe('crearActivo · lo que valida que el esquema no puede', () => {
  it('rechaza la categoría dada de baja', async () => {
    arnesDeAlta({ categoria: categoriaBase({ is_active: false }) });
    await expect(crearActivo(ENTIDAD, altaMinima(), USUARIO)).rejects.toThrow(/is deactivated/);
  });

  it('rechaza el nombre vacío', async () => {
    arnesDeAlta();
    await expect(crearActivo(ENTIDAD, altaMinima({ asset_name: '   ' }), USUARIO)).rejects.toThrow(
      /needs a name/
    );
  });

  it('rechaza la fecha que no viene como YYYY-MM-DD', async () => {
    arnesDeAlta();
    await expect(
      crearActivo(ENTIDAD, altaMinima({ acquisition_date: '20/03/2026' }), USUARIO)
    ).rejects.toThrow(/YYYY-MM-DD/);
  });

  it('rechaza el arranque EXPLÍCITO anterior a la adquisición', async () => {
    arnesDeAlta();
    await expect(
      crearActivo(ENTIDAD, altaMinima({ depreciation_start_date: '2026-02-01' }), USUARIO)
    ).rejects.toThrow(/before the acquisition/);
  });

  it('acepta el arranque explícito posterior a la adquisición', async () => {
    const f = arnesDeAlta();
    const r = await crearActivo(
      ENTIDAD,
      altaMinima({ depreciation_start_date: '2026-04-01' }),
      USUARIO
    );
    expect(r.depreciation_start_date).toBe('2026-04-01');
    expect(paramsDelAlta(f)[14]).toBe('2026-04-01');
  });

  it('exige la cuenta que ni el alta ni la categoría traen', async () => {
    arnesDeAlta({ categoria: categoriaBase({ default_asset_account_id: null }) });
    await expect(crearActivo(ENTIDAD, altaMinima(), USUARIO)).rejects.toThrow(
      /The asset is missing accounts \(asset_account_id\)/
    );
  });

  it('traduce el choque de folio duplicado a un conflicto legible', async () => {
    arnesDeAlta({ fallaInsert: { code: '23505' } });
    await expect(
      crearActivo(ENTIDAD, altaMinima({ asset_number: 'AF-2026-00007' }), USUARIO)
    ).rejects.toBeInstanceOf(ConflictError);
  });
});

// ============================================================
describe('crearActivo · lo que escribe', () => {
  it('el valor en libros arranca en el costo y la acumulada en cero', async () => {
    const f = arnesDeAlta();
    const r = await crearActivo(ENTIDAD, altaMinima(), USUARIO);
    expect(r.current_book_value).toBe('33333.3300');
    // $7 costo y $16 valor en libros son el mismo importe, con los cuatro
    // decimales de la columna.
    expect(paramsDelAlta(f)[6]).toBe('33333.3300');
    expect(paramsDelAlta(f)[15]).toBe('33333.3300');
    expect(f.consultas.find((c) => /INSERT INTO fixed_assets/.test(c.sql))?.sql).toMatch(
      /accumulated_depreciation/
    );
  });

  it('deja rastro de auditoría en la MISMA transacción que la ficha', async () => {
    const f = arnesDeAlta();
    await crearActivo(ENTIDAD, altaMinima(), USUARIO);
    expect(f.coincidencias(/INSERT INTO audit_log/)).toHaveLength(1);
  });

  it('NO postea: el alta no toca el mayor por ninguno de los dos caminos', async () => {
    const f = arnesDeAlta();
    await crearActivo(ENTIDAD, altaMinima({ contabilizacion: 'sin_contabilizar' }), USUARIO);
    expect(f.coincidencias(/INSERT INTO journal_entries/)).toHaveLength(0);
    expect(f.coincidencias(/INSERT INTO journal_entry_lines/)).toHaveLength(0);
  });

  it('avisa del cargo que falta cuando el costo NO está en el mayor', async () => {
    arnesDeAlta();
    const r = await crearActivo(
      ENTIDAD,
      altaMinima({ contabilizacion: 'sin_contabilizar' }),
      USUARIO
    );
    const [first] = r.avisos;
    expect(textIn(first, 'en')).toBe(
      'The cost of this asset is NOT in the ledger: the registration records the asset and posts nothing. The debit ' +
        'of 33333.3300 to the asset account is missing; its credit depends on how it was paid (bank, accounts ' +
        'payable, or equity if it was contributed), and the registration cannot make that decision for you.'
    );
    expect(textIn(first, 'es')).toBe(
      'El costo de este activo NO está en el mayor: el alta registra el bien y no postea. Falta el cargo de ' +
        '33333.3300 a la cuenta de activo; el abono depende de cómo se pagó (banco, cuentas por pagar o capital si ' +
        'fue aportación) y esa es una decisión que el alta no puede tomar por ti.'
    );
  });

  it('no avisa de cargo faltante cuando el CFDI ya capitalizó el importe', async () => {
    arnesDeAlta();
    const r = await crearActivo(ENTIDAD, altaMinima(), USUARIO);
    expect(r.avisos.map((a) => a.key)).not.toContain('assets.asset.create.cost_not_posted');
  });
});

// ============================================================
describe('MNE-001-1043 · crearActivo refuses an amount finer than the minor unit of the books', () => {
  const KEY = 'error.VALIDATION_ERROR.asset.amount_minor_unit';
  const refusal = async (over: Partial<DatosDeAlta>, currency?: string) => {
    const f = arnesDeAlta({ currency });
    const e = await crearActivo(ENTIDAD, altaMinima(over), USUARIO).then(
      () => { throw new Error('registered'); },
      (err: unknown) => err as ValidationError
    );
    expect(e).toBeInstanceOf(ValidationError);
    expect(f.coincidencias(/INSERT INTO fixed_assets/)).toHaveLength(0);
    expect(f.coincidencias(/INSERT INTO audit_log/)).toHaveLength(0);
    return e;
  };

  it('a cost of 10,000.005 in pesos, by key, naming the amount, in English and Spanish', async () => {
    const e = await refusal({ acquisition_cost: '10000.005' });
    expect(e.messageKey).toEqual({
      key: KEY,
      params: { field: 'acquisition_cost', amount: '10000.005', currency: 'MXN', decimals: 2 },
    });
    expect(e.field).toBe('acquisition_cost');
    expect(e.localized('en')).toMatch(/^The amount of acquisition_cost, 10000\.005, is finer than the minor unit of MXN \(2 decimals\)/);
    expect(e.localized('es')).toMatch(/^El importe de acquisition_cost, 10000\.005, es más fino que la unidad mínima de MXN \(2 decimales\)/);
  });

  it('a salvage value of 100.001, by key', async () => {
    const e = await refusal({ acquisition_cost: '10000.00', salvage_value: '100.001' });
    expect(e.messageKey?.params).toEqual({ field: 'salvage_value', amount: '100.001', currency: 'MXN', decimals: 2 });
    expect(e.field).toBe('salvage_value');
  });

  it('the column form the CLI hands over (10000.0050) is named as the number, not trimmed', async () => {
    const e = await refusal({ acquisition_cost: '10000.0050' });
    expect(e.messageKey?.params).toMatchObject({ amount: '10000.005' });
  });

  it('a yen entity has no minor unit below the yen: 150,000.5 is refused, 150,000 passes', async () => {
    const e = await refusal({ acquisition_cost: '150000.5' }, 'JPY');
    expect(e.messageKey?.params).toEqual({ field: 'acquisition_cost', amount: '150000.5', currency: 'JPY', decimals: 0 });
    arnesDeAlta({ currency: 'JPY' });
    await expect(crearActivo(ENTIDAD, altaMinima({ acquisition_cost: '150000' }), USUARIO)).resolves.toMatchObject({
      acquisition_cost: '150000.0000',
    });
  });

  it('cents and the column\'s trailing zeros pass as they are', async () => {
    const f = arnesDeAlta();
    await crearActivo(ENTIDAD, altaMinima({ acquisition_cost: '100000.0000', salvage_value: '250.50' }), USUARIO);
    expect(paramsDelAlta(f)[6]).toBe('100000.0000');
    expect(paramsDelAlta(f)[8]).toBe('250.5000');
  });
});

describe('MNE-001-1043 · every door that creates an asset goes through crearActivo', () => {
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
      d.isDirectory() ? files(join(dir, d.name)) : d.name.endsWith('.ts') ? [join(dir, d.name)] : []
    );
  const src = files(join(__dirname, '../../../src')).map((p) => ({
    path: relative(join(__dirname, '../../..'), p).replace(/\\/g, '/'),
    text: readFileSync(p, 'utf8'),
  }));

  it('the only INSERT into fixed_assets in src/ is the one in asset-service.ts', () => {
    expect(src.filter((f) => /INSERT INTO fixed_assets\s*\(/.test(f.text)).map((f) => f.path)).toEqual([
      'src/services/assets/asset-service.ts',
    ]);
  });

  it('crearActivo is called only by `asset create` and `asset import`: no REST route and no agent tool registers an asset', () => {
    expect(src.filter((f) => /\bcrearActivo\s*\(/.test(f.text)).map((f) => f.path).sort()).toEqual([
      'src/cli/asset-command.ts',
      'src/services/assets/asset-import.ts',
      'src/services/assets/asset-service.ts',
    ]);
    // And the load is reached only from the terminal, by a person (`agent: false` in record-import-command.ts).
    expect(src.filter((f) => /\/asset-import\.js'/.test(f.text)).map((f) => f.path)).toEqual(['src/cli/asset-command.ts']);
  });
});

describe('crearActivo · los dos criterios que se leen del panel', () => {
  it('con base_depreciacion sin contestar rige el método CONTABLE', async () => {
    const f = arnesDeAlta();
    const r = await crearActivo(
      ENTIDAD,
      altaMinima({
        book_depreciation_method: 'declining_balance_200' as DatosDeAlta['book_depreciation_method'],
        tax_depreciation_method: 'straight_line' as DatosDeAlta['tax_depreciation_method'],
      }),
      USUARIO
    );
    expect(r.depreciation_method).toBe('declining_balance_200');
    // $12 es la columna que lee el motor; $13 y $14 conservan los dos.
    expect(paramsDelAlta(f)[11]).toBe('declining_balance_200');
    expect(paramsDelAlta(f)[12]).toBe('declining_balance_200');
    expect(paramsDelAlta(f)[13]).toBe('straight_line');
  });

  it('con base_depreciacion = tasa_lisr rige el método FISCAL', async () => {
    const f = arnesDeAlta({ politicas: { base_depreciacion: 'tasa_lisr' } });
    const r = await crearActivo(
      ENTIDAD,
      altaMinima({
        book_depreciation_method: 'declining_balance_200' as DatosDeAlta['book_depreciation_method'],
        tax_depreciation_method: 'straight_line' as DatosDeAlta['tax_depreciation_method'],
      }),
      USUARIO
    );
    expect(r.depreciation_method).toBe('straight_line');
    expect(paramsDelAlta(f)[11]).toBe('straight_line');
  });

  it('lee las dos políticas DENTRO de la transacción del alta', async () => {
    const f = arnesDeAlta();
    await crearActivo(ENTIDAD, altaMinima(), USUARIO);
    const claves = f.coincidencias(/FROM policy_decisions/).map((c) => c.params[1]);
    expect(claves).toContain('base_depreciacion');
    expect(claves).toContain('convencion_primer_mes');
  });

  it('con la convención por omisión el arranque se normaliza al día 1 del mes', async () => {
    arnesDeAlta();
    const r = await crearActivo(ENTIDAD, altaMinima(), USUARIO);
    expect(r.politicas.convencion_primer_mes).toBe('mes_completo');
    expect(r.depreciation_start_date).toBe('2026-03-01');
  });

  it('con proporcional_dias el arranque es el día de la compra', async () => {
    arnesDeAlta({ politicas: { convencion_primer_mes: 'proporcional_dias' } });
    const r = await crearActivo(ENTIDAD, altaMinima(), USUARIO);
    expect(r.depreciation_start_date).toBe('2026-03-20');
  });

  it.each(['mes_completo', 'proporcional_dias'])('MNE-001-1354: with %s the tax schedule starts on the first month used whole, and the asset stores it', async (convention) => {
    const harness = arnesDeAlta({ politicas: { convencion_primer_mes: convention } });
    expect((await crearActivo(ENTIDAD, altaMinima(), USUARIO)).tax_start_date).toBe('2026-04-01');
    expect(JSON.stringify(paramsDelAlta(harness))).toContain('tax_start\\":\\"2026-04-01');
    arnesDeAlta({ politicas: { convencion_primer_mes: convention } });
    expect((await crearActivo(ENTIDAD, altaMinima({ acquisition_date: '2026-03-01' }), USUARIO)).tax_start_date).toBe('2026-03-01');
  });

  it('dice cuándo el criterio es un defecto y no una elección del despacho', async () => {
    arnesDeAlta();
    const r = await crearActivo(ENTIDAD, altaMinima(), USUARIO);
    expect(r.avisos.map((a) => textIn(a, 'en'))).toEqual([
      'Depreciation runs on vida_util_nif because nobody has answered `base_depreciacion`: it is the declared ' +
        'default, not a choice of the firm.',
      'The start was set on 2026-03-01 by the convention mes_completo, which is the default of ' +
        '`convencion_primer_mes` and not a choice of the firm.',
    ]);
    expect(r.avisos.map((a) => textIn(a, 'es'))).toEqual([
      'Rige la depreciación vida_util_nif porque nadie ha contestado `base_depreciacion`: es el defecto declarado, ' +
        'no una elección del despacho.',
      'El arranque se fijó en 2026-03-01 por la convención mes_completo, que es el defecto de ' +
        '`convencion_primer_mes` y no una elección del despacho.',
    ]);
  });

  it('calla cuando el despacho ya contestó', async () => {
    arnesDeAlta({
      politicas: { base_depreciacion: 'tasa_lisr', convencion_primer_mes: 'mes_completo' },
    });
    const r = await crearActivo(ENTIDAD, altaMinima(), USUARIO);
    expect(r.avisos).toEqual([]);
  });
});

// ============================================================
describe('sembrarCategoriasDeActivo', () => {
  function arnesDeSiembra(existentes: string[], codigos: string[], country = 'MX', standard = 'mx_nif') {
    const f = clienteFalso([
      {
        cuando: /SELECT incorporation_country, accounting_standard FROM legal_entities WHERE id = \$1/,
        responde: { rows: [{ incorporation_country: country, accounting_standard: standard }] },
      },
      {
        cuando: /SELECT name FROM asset_categories WHERE entity_id = \$1/,
        responde: { rows: existentes.map((name) => ({ name })) },
      },
      {
        cuando: /FROM accounts WHERE entity_id = \$1 AND is_header = false AND code = ANY/,
        responde: { rows: codigos.map((code) => ({ code, id: `id-${code}` })) },
      },
      {
        cuando: /FROM legal_parameters/,
        responde: (_sql, params) => ({
          rows: [{ key: params[1], effectiveFrom: '2014-01-01', value: RATES[String(params[1])],
            unit: 'rate', sourceUrl: 'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf' }],
        }),
      },
      { cuando: /INSERT INTO asset_categories/, responde: { rowCount: 1 } },
    ]);
    mockTx.mockImplementation((fn: (c: unknown) => unknown) => Promise.resolve(fn(f.client)));
    return f;
  }
  const RATES: Record<string, string> = {
    'income_tax.depreciation_max_rate.buildings': '0.0500',
    'income_tax.depreciation_max_rate.office_furniture': '0.1000',
    'income_tax.depreciation_max_rate.computers': '0.3000',
    'income_tax.depreciation_max_rate.vehicles': '0.2500',
    'income_tax.depreciation_max_rate.machinery_other': '0.1000',
    'income_tax.depreciation_max_rate.dies_and_tools': '0.3500',
  };
  const ALL_CODES = ['1210', '1220', '1230', '1240', '1260', '1270', '1290', '6140'];

  it('stores the rate read from legal_parameters, its legal basis and the book life in months', async () => {
    const f = arnesDeSiembra([], ALL_CODES);
    await sembrarCategoriasDeActivo(ENTIDAD, { asOf: '2026-09-26' });
    const read = f.coincidencias(/FROM legal_parameters/)[0];
    expect(read.params).toEqual(['MX', 'income_tax.depreciation_max_rate.buildings', '2026-09-26']);
    const dies = f
      .coincidencias(/INSERT INTO asset_categories/)
      .find((c) => c.params[1] === 'Herramientas, Dados, Troqueles, Moldes y Matrices');
    // [entity, name, years, months, max_tax_rate, legal_basis, asset, accumulated, expense]
    expect(dies?.params).toEqual([
      ENTIDAD, 'Herramientas, Dados, Troqueles, Moldes y Matrices', 3, 35, '0.3500',
      'LISR art. 34, fr. VIII', 'id-1270', 'id-1290', 'id-6140',
    ]);
  });

  it('siembra las seis categorías del catálogo en una entidad virgen', async () => {
    arnesDeSiembra([], ['1210', '1220', '1230', '1290', '6140']);
    const r = await sembrarCategoriasDeActivo(ENTIDAD);
    expect(r.creadas).toHaveLength(CATALOGO_LISR.length);
    expect(r.yaExistian).toEqual([]);
  });

  it('cita el artículo de la LISR en cada categoría que crea', async () => {
    arnesDeSiembra([], ['1210', '1220', '1230', '1290', '6140']);
    const r = await sembrarCategoriasDeActivo(ENTIDAD);
    expect(r.creadas.every((c) => /LISR art\. 3[45]/.test(c))).toBe(true);
  });

  it('es idempotente: no reinserta lo que ya está', async () => {
    const f = arnesDeSiembra(['Equipo de Cómputo'], ['1210', '1220', '1230', '1290', '6140']);
    const r = await sembrarCategoriasDeActivo(ENTIDAD);
    expect(r.yaExistian).toEqual(['Equipo de Cómputo']);
    expect(f.coincidencias(/INSERT INTO asset_categories/)).toHaveLength(CATALOGO_LISR.length - 1);
  });

  it('no pisa nada cuando ya están todas', async () => {
    const f = arnesDeSiembra(
      CATALOGO_LISR.map((e) => e.nombre),
      ['1210', '1220', '1230', '1290', '6140']
    );
    const r = await sembrarCategoriasDeActivo(ENTIDAD);
    expect(r.creadas).toEqual([]);
    expect(f.coincidencias(/INSERT INTO asset_categories/)).toHaveLength(0);
  });

  it('lee lo existente acotado por entidad', async () => {
    const f = arnesDeSiembra([], ['1210', '1220', '1230', '1290', '6140']);
    await sembrarCategoriasDeActivo(ENTIDAD);
    const [read] = f.coincidencias(/FROM asset_categories WHERE entity_id = \$1/);
    expect(read.params).toEqual([ENTIDAD]);
    expect(f.coincidencias(/FROM legal_entities WHERE id = \$1/)[0].params).toEqual([ENTIDAD]);
  });

  it('gives every class its asset account when the chart is the current base one', async () => {
    arnesDeSiembra([], ALL_CODES);
    expect((await sembrarCategoriasDeActivo(ENTIDAD)).sinCuentaDeActivo).toEqual([]);
  });

  it('reports the classes left without an asset account on an older chart', async () => {
    arnesDeSiembra([], ['1210', '1220', '1230', '1290', '6140']);
    const r = await sembrarCategoriasDeActivo(ENTIDAD);
    expect(r.sinCuentaDeActivo).toEqual([
      'Edificios y Construcciones',
      'Maquinaria y Equipo',
      'Herramientas, Dados, Troqueles, Moldes y Matrices',
    ]);
  });

  it('reporta las cuentas de depreciación ausentes en vez de sembrar en silencio', async () => {
    arnesDeSiembra([], ['1210', '1220', '1230']);
    const r = await sembrarCategoriasDeActivo(ENTIDAD);
    expect(r.cuentasFaltantes).toEqual(['1290', '6140']);
  });

  // MNE-001-990 (#124): the classes follow the entity's law.
  it('a United States entity gets the six Table B-1 classes: MACRS class in the basis, GDS life, no LISR rate', async () => {
    const f = arnesDeSiembra([], ALL_CODES, 'US', 'us_gaap');
    const r = await sembrarCategoriasDeActivo(ENTIDAD);
    expect(r.law).toBe('MACRS');
    expect(f.coincidencias(/FROM legal_parameters/)).toEqual([]);
    const inserts = f.coincidencias(/INSERT INTO asset_categories/);
    expect(inserts).toHaveLength(US_ASSET_CLASSES.length);
    const furniture = inserts.find((c) => c.params[1] === 'Office Furniture, Fixtures, and Equipment');
    // [entity, name, years, months, max_tax_rate, legal_basis, asset, accumulated, expense]
    expect(furniture?.params).toEqual([
      ENTIDAD, 'Office Furniture, Fixtures, and Equipment', 7, 84, null,
      'IRS Pub. 946 (2025), Table B-1, asset class 00.11: GDS recovery period 7 years (MACRS 7-year property)',
      'id-1210', 'id-1290', 'id-6140',
    ]);
    expect(inserts.map((c) => c.params[3])).toEqual([84, 60, 60, 60, 60, 60]);
    expect(r.creadas.some((c) => /LISR/.test(c))).toBe(false);
  });

  it('every Table B-1 class names a MACRS class the engine has a table for (MNE-001-989)', () => {
    for (const c of US_ASSET_CLASSES) expect(MACRS_CLASSES, c.name).toContain(`${c.gdsYears}-year`);
  });

  it('a Mexican entity reads its LISR rates, as before', async () => {
    const f = arnesDeSiembra([], ALL_CODES);
    const r = await sembrarCategoriasDeActivo(ENTIDAD);
    expect(r.law).toBe('LISR');
    expect(f.coincidencias(/INSERT INTO asset_categories/)).toHaveLength(CATALOGO_LISR.length);
  });

  it('an entity of neither law is refused by key before anything is read or written', async () => {
    const f = arnesDeSiembra([], ALL_CODES, 'CA', 'ifrs');
    const e = await sembrarCategoriasDeActivo(ENTIDAD).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ValidationError);
    expect((e as ValidationError).messageKey?.key).toBe('error.VALIDATION_ERROR.asset.category_seed_no_law');
    expect((e as ValidationError).localized('es')).toContain('CA');
    expect(f.consultas).toHaveLength(1);
  });

  it('the caller that already knows the stratum saves the read', async () => {
    const f = arnesDeSiembra([], ALL_CODES);
    await sembrarCategoriasDeActivo(ENTIDAD, { stratum: 'US' });
    expect(f.coincidencias(/FROM legal_entities/)).toEqual([]);
    expect(f.coincidencias(/INSERT INTO asset_categories/)).toHaveLength(US_ASSET_CLASSES.length);
  });

  it('nunca apunta una categoría a una cuenta de encabezado', async () => {
    const f = arnesDeSiembra([], ['1210', '1220', '1230', '1290', '6140']);
    await sembrarCategoriasDeActivo(ENTIDAD);
    const consulta = f.consultas.find((c) => /FROM accounts/.test(c.sql));
    expect(consulta?.sql).toMatch(/is_header = false/);
  });
});

// ============================================================
describe('the tax rate of the asset (#322)', () => {
  const lisrClass = () =>
    categoriaBase({ default_useful_life_months: 40, max_tax_rate: '0.3000' });

  it('takes the class maximum and the class life in MONTHS (40, not 48)', async () => {
    const f = arnesDeAlta({ categoria: lisrClass() });
    const r = await crearActivo(ENTIDAD, altaMinima(), USUARIO);
    expect(r.tax_rate).toBe('0.3000');
    expect(r.useful_life_months).toBe(40);
    expect(paramsDelAlta(f)[26]).toBe('0.3000');
  });

  it('accepts a slower rate and refuses one above the LISR maximum', async () => {
    arnesDeAlta({ categoria: lisrClass() });
    const r = await crearActivo(ENTIDAD, altaMinima({ tax_rate: '0.25' }), USUARIO);
    expect(r.tax_rate).toBe('0.2500');
    expect(() => assetTaxRate('0.35', '0.3000', 'Equipo de Cómputo')).toThrow(/never faster/);
    expect(() => assetTaxRate('0', '0.3000', 'Equipo de Cómputo')).toThrow(ValidationError);
  });
});
