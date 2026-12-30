import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

vi.mock('../../../src/database/connection.js', () => ({
  query: vi.fn(),
  currentTenant: vi.fn(() => 'tenant-1'),
}));

// El criterio del cierre es una lectura de panel, y estas pruebas cuentan
// aritmética de flujo, no consultas de política. Se fija en su valor POR
// OMISIÓN —el estado de resultados excluye el cierre— y `predicadoSinCierre`
// se deja REAL, porque es el SQL que algunas aserciones comprueban.
vi.mock('../../../src/services/reporting/criterio-cierre.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/services/reporting/criterio-cierre.js')>();
  return {
    ...actual,
    criterioDeCierreEnInformes: vi.fn(async () => ({
      valor: 'estado_sin_cierre_balanza_con_cierre',
      enEstadoDeResultados: false,
      enBalanza: true,
    })),
    avisoDeCierreEnRango: vi.fn(async () => null),
  };
});

vi.mock('../../../src/services/policy/policy-service.js', () => ({
  getPolicy: vi.fn(),
}));

// MNE-001-052 (#101): the statement reads its balances through report-service.
// The real helpers run (their SQL reaches the mocked `query`), wrapped in spies
// so a test can say which layer was asked, and how many times.
vi.mock('../../../src/services/reporting/report-service.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../src/services/reporting/report-service.js')>();
  return {
    ...real,
    queryPeriodMovementByAccount: vi.fn(real.queryPeriodMovementByAccount),
    queryEntryMovementsTouching: vi.fn(real.queryEntryMovementsTouching),
    queryAssetDisposalMovements: vi.fn(real.queryAssetDisposalMovements),
  };
});

import {
  clasificarCuenta,
  construirIndirecto,
  descontarOperacionesSinEfectivo,
  autoComprobar,
  netoDe,
  resolverCuentasDeEfectivo,
  resolveCashAccounts,
  queryMovimientosNoEfectivo,
  queryOperacionesSinEfectivo,
  politicasDeFlujo,
  getCashFlowStatement,
  type MovimientoDeCuenta,
  type LineaSinEfectivo,
  type DisposalLine,
} from '../../../src/services/reporting/cash-flow-service.js';
import { ROLES_DE_EFECTIVO } from '../../../src/services/reporting/cash-flow-reconcile.js';
import { query } from '../../../src/database/connection.js';
import { getPolicy } from '../../../src/services/policy/policy-service.js';
import { ValidationError } from '../../../src/utils/errors.js';
import {
  queryPeriodMovementByAccount,
  queryEntryMovementsTouching,
  queryMovementFromSourceOnAccounts,
  queryAssetDisposalMovements,
} from '../../../src/services/reporting/report-service.js';

const mockQuery = query as unknown as Mock;
const mockPolicy = getPolicy as unknown as Mock;
const movementReader = queryPeriodMovementByAccount as unknown as Mock;
const nonCashReader = queryEntryMovementsTouching as unknown as Mock;
const disposalReader = queryAssetDisposalMovements as unknown as Mock;
const ENTITY = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

beforeEach(() => {
  mockQuery.mockReset();
  mockPolicy.mockReset();
  movementReader.mockClear();
  nonCashReader.mockClear();
  disposalReader.mockClear();
});

const sql = (call: number) => String(mockQuery.mock.calls[call][0]).replace(/\s+/g, ' ');
const params = (call: number) => mockQuery.mock.calls[call][1] as unknown[];

/**
 * Un movimiento tal como lo entrega Postgres: el dinero, cadena; el tipo y la
 * categoría, las dos columnas con CHECK sobre las que se clasifica.
 */
const mov = (
  code: string,
  name: string,
  account_type: string,
  fs_category: string | null,
  debit: string,
  credit: string
): MovimientoDeCuenta => ({
  account_id: `id-${code}`,
  code,
  name,
  account_type,
  account_subtype: null,
  fs_category,
  debit_total: debit,
  credit_total: credit,
});

// ============================================================
// EL EJERCICIO DE ENERO, HECHO A MANO
//
// Nada aquí sale de una corrida: son las cifras de un mes escritas a mano y
// sus resultados calculados aparte. Si el motor cambia de signo o de sección,
// estas cifras dejan de cuadrar antes de que ningún estado se firme.
//
//   Ventas                 100 000 al haber
//   Gastos                  40 000 al debe
//   Depreciación (gasto)     5 000 al debe
//   Depreciación acumulada   5 000 al haber   (contra-activo: no movió dinero)
//   Clientes                30 000 al debe    (creció la cartera)
//   Proveedores             12 000 al haber   (creció el pasivo)
//   Mobiliario              20 000 al debe    (comprado con efectivo)
//   Capital social          50 000 al haber   (aportación)
//   Préstamo largo plazo     8 000 al haber
//
//   Utilidad neta  = 100 000 − 40 000 − 5 000        =  55 000
//   No monetarias  = + 5 000                         =   5 000
//   Capital trabajo= − 30 000 + 12 000               = −18 000
//   OPERACIÓN      = 55 000 + 5 000 − 18 000         =  42 000
//   INVERSIÓN      = − 20 000                        = −20 000
//   FINANCIAMIENTO = 50 000 + 8 000                  =  58 000
//   FLUJO NETO                                       =  80 000
// ============================================================

const ENERO: MovimientoDeCuenta[] = [
  mov('4100', 'Ventas', 'revenue', 'revenue', '0', '100000'),
  mov('6100', 'Gastos de Administración', 'expense', 'operating_expenses', '40000', '0'),
  mov('6140', 'Depreciación', 'expense', 'operating_expenses', '5000', '0'),
  mov('1290', 'Depreciación Acumulada', 'contra_asset', 'non_current_assets', '0', '5000'),
  mov('1120', 'Clientes', 'asset', 'current_assets', '30000', '0'),
  mov('2110', 'Proveedores', 'liability', 'current_liabilities', '0', '12000'),
  mov('1210', 'Mobiliario y Equipo', 'asset', 'non_current_assets', '20000', '0'),
  mov('3100', 'Capital Social', 'equity', 'equity', '0', '50000'),
  mov('2210', 'Préstamo Bancario a Largo Plazo', 'liability', 'long_term_liabilities', '0', '8000'),
];

describe('la aritmética del método indirecto', () => {
  it('utilidad + partidas no monetarias ± capital de trabajo, con las cifras de enero', () => {
    const f = construirIndirecto(ENERO);

    expect(f.net_income).toBe('55000.0000');
    expect(f.operating_activities.non_cash.total).toBe('5000.0000');
    expect(f.operating_activities.working_capital.total).toBe('-18000.0000');
    expect(f.operating_activities.total).toBe('42000.0000');
    expect(f.investing_activities.total).toBe('-20000.0000');
    expect(f.financing_activities.total).toBe('58000.0000');
    expect(f.net_cash_flow).toBe('80000.0000');
  });

  it('el flujo neto es EXACTAMENTE menos la suma de los netos: la identidad de la partida doble', () => {
    // Ésta es la propiedad de la que cuelga que el estado cuadre. Si alguien
    // cambia un signo de sección, la suma deja de dar y esta prueba lo dice
    // aunque los totales de arriba se hayan reajustado a mano.
    const sumaDeNetos = ENERO.reduce((s, m) => s + Number(netoDe(m).toFixed(4)), 0);
    const f = construirIndirecto(ENERO);
    expect(Number(f.net_cash_flow)).toBe(-sumaDeNetos);
    expect(sumaDeNetos).toBe(-80000);
  });

  it('el ingreso aporta en positivo y el gasto en negativo sin un signo por sección', () => {
    const f = construirIndirecto([
      mov('4100', 'Ventas', 'revenue', 'revenue', '0', '1000'),
      mov('6100', 'Gastos', 'expense', 'operating_expenses', '400', '0'),
    ]);
    expect(f.net_income).toBe('600.0000');
    expect(f.operating_activities.total).toBe('600.0000');
  });

  it('la cartera que crece RESTA y el proveedor que crece SUMA', () => {
    const f = construirIndirecto([
      mov('1120', 'Clientes', 'asset', 'current_assets', '30000', '0'),
      mov('2110', 'Proveedores', 'liability', 'current_liabilities', '0', '12000'),
    ]);
    const clientes = f.operating_activities.working_capital.lines.find((l) => l.code === '1120');
    const proveedores = f.operating_activities.working_capital.lines.find((l) => l.code === '2110');
    expect(clientes?.amount).toBe('-30000.0000');
    expect(proveedores?.amount).toBe('12000.0000');
    expect(f.operating_activities.working_capital.total).toBe('-18000.0000');
  });

  it('la depreciación no mueve el flujo neto: baja la utilidad y la partida no monetaria la devuelve', () => {
    const sinDepreciacion = construirIndirecto([
      mov('4100', 'Ventas', 'revenue', 'revenue', '0', '1000'),
    ]);
    const conDepreciacion = construirIndirecto([
      mov('4100', 'Ventas', 'revenue', 'revenue', '0', '1000'),
      mov('6140', 'Depreciación', 'expense', 'operating_expenses', '300', '0'),
      mov('1290', 'Depreciación Acumulada', 'contra_asset', 'non_current_assets', '0', '300'),
    ]);
    expect(conDepreciacion.net_income).toBe('700.0000');
    expect(conDepreciacion.operating_activities.non_cash.total).toBe('300.0000');
    expect(conDepreciacion.net_cash_flow).toBe(sinDepreciacion.net_cash_flow);
    expect(conDepreciacion.net_cash_flow).toBe('1000.0000');
  });

  it('una cuenta que se movió y volvió a su sitio no imprime renglón', () => {
    const f = construirIndirecto([mov('1120', 'Clientes', 'asset', 'current_assets', '500', '500')]);
    expect(f.operating_activities.working_capital.lines).toHaveLength(0);
    expect(f.operating_activities.working_capital.total).toBe('0.0000');
  });

  it('el dinero es cadena de cuatro decimales, nunca un número de JS', () => {
    const f = construirIndirecto([
      mov('4100', 'Ventas', 'revenue', 'revenue', '0', '0.1'),
      mov('6100', 'Gastos', 'expense', 'operating_expenses', '0.2', '0'),
    ]);
    // 0.1 y 0.2 en coma flotante dan 0.30000000000000004; con Decimal, no.
    expect(f.net_income).toBe('-0.1000');
    expect(typeof f.net_cash_flow).toBe('string');
  });
});

describe('el financiamiento se calcula — antes era la cadena 0.0000', () => {
  it('la aportación de capital y el préstamo de largo plazo entran al renglón', () => {
    const f = construirIndirecto([
      mov('3100', 'Capital Social', 'equity', 'equity', '0', '50000'),
      mov('2210', 'Préstamo Bancario', 'liability', 'long_term_liabilities', '0', '8000'),
    ]);
    expect(f.financing_activities.total).toBe('58000.0000');
    expect(f.financing_activities.lines.map((l) => l.code)).toEqual(['3100', '2210']);
  });

  it('el dividendo pagado y la amortización de la deuda salen en negativo', () => {
    const f = construirIndirecto([
      mov('3200', 'Resultado de Ejercicios Anteriores', 'equity', 'equity', '20000', '0'),
      mov('2210', 'Préstamo Bancario', 'liability', 'long_term_liabilities', '5000', '0'),
    ]);
    expect(f.financing_activities.total).toBe('-25000.0000');
  });
});

// ============================================================
// MNE-001-873 · LA ACTIVIDAD DECLARADA Y EL EFECTO CAMBIARIO
//
//   2195 Préstamo bancario a 90 días   100 000 al haber  (pasivo circulante,
//                                       `cash-flow-activity=financing`)
//   4320 Utilidad cambiaria              5 000 al haber  (la revaluación del
//                                       banco en dólares, 10 000 × (19.00 − 18.50))
//   1112 Banco en dólares                5 000 al debe   (la misma revaluación,
//                                       del lado del efectivo)
//
//   Utilidad neta                                     =   5 000
//   Efecto cambiario, llevado abajo                   =  −5 000
//   OPERACIÓN      = 5 000 − 5 000                    =       0   (hoy 105 000)
//   FINANCIAMIENTO = + 100 000                        = 100 000   (hoy       0)
//   FLUJOS NETOS                                      = 100 000
//   EFECTO CAMBIARIO SOBRE EL EFECTIVO                =   5 000
//   CAMBIO NETO EN EL EFECTIVO                        = 105 000
// ============================================================

describe('MNE-001-873 · la actividad que declara la cuenta, y el efecto cambiario en su renglón', () => {
  const LOAN = { ...mov('2195', 'Préstamo bancario a 90 días', 'liability', 'current_liabilities', '0', '100000'), cash_flow_activity: 'financing' };
  const FX_GAIN = mov('4320', 'Utilidad cambiaria', 'revenue', 'other_income', '0', '5000');
  const REVALUATION = mov('1112', 'Banco en dólares', 'asset', 'current_assets', '5000', '0');

  it('la marca de la cuenta gana a su categoría; sin marca, la regla de hoy', () => {
    expect(clasificarCuenta({ account_type: 'liability', fs_category: 'current_liabilities', cash_flow_activity: 'financing' })).toBe('financiamiento');
    expect(clasificarCuenta({ account_type: 'asset', fs_category: 'current_assets', cash_flow_activity: 'investing' })).toBe('inversion');
    expect(clasificarCuenta({ account_type: 'liability', fs_category: 'long_term_liabilities', cash_flow_activity: 'operating' })).toBe('capital_de_trabajo');
    expect(clasificarCuenta({ account_type: 'liability', fs_category: 'current_liabilities', cash_flow_activity: null })).toBe('capital_de_trabajo');
    // Ingreso, gasto y contra-activo no admiten marca: componen la utilidad o la valúan.
    expect(clasificarCuenta({ account_type: 'expense', fs_category: 'other_expenses', cash_flow_activity: 'financing' })).toBe('resultado');
  });

  it('el caso a mano: operación 0, financiamiento 100 000, efecto 5 000, cambio neto 105 000', () => {
    const f = construirIndirecto([LOAN, FX_GAIN], undefined, [REVALUATION]);
    expect(f.net_income).toBe('5000.0000');
    expect([f.operating_activities.total, f.investing_activities.total, f.financing_activities.total]).toEqual([
      '0.0000',
      '0.0000',
      '100000.0000',
    ]);
    expect(f.operating_activities.fx_effect_adjustment).toBe('-5000.0000');
    expect(f.net_cash_flow).toBe('100000.0000');
    expect(f.fx_effect_on_cash.total).toBe('5000.0000');
    expect(f.fx_effect_on_cash.lines.map((l) => [l.code, l.amount])).toEqual([['1112', '5000.0000']]);
    expect(f.net_change_in_cash).toBe('105000.0000');
  });

  it('sin revaluación sobre el efectivo no hay renglón, y el cambio neto es el de las tres actividades', () => {
    const f = construirIndirecto([LOAN, FX_GAIN]);
    expect(f.fx_effect_on_cash).toEqual({ total: '0.0000', lines: [] });
    expect(f.operating_activities.fx_effect_adjustment).toBe('0.0000');
    expect(f.net_change_in_cash).toBe(f.net_cash_flow);
    // Una revaluación y su espejo dentro del mismo rango se cancelan: tampoco hay renglón.
    const mirror = construirIndirecto([LOAN], undefined, [mov('1112', 'Banco en dólares', 'asset', 'current_assets', '5000', '5000')]);
    expect(mirror.fx_effect_on_cash.lines).toEqual([]);
  });

  it('sin cuentas de efectivo no pregunta nada al mayor', async () => {
    expect(
      await queryMovementFromSourceOnAccounts(ENTITY, { startDate: '2026-01-01', endDate: '2026-01-31', accountIds: [], sourceType: 'fx_revaluation' })
    ).toEqual([]);
    expect(mockQuery).not.toHaveBeenCalled();
  });
});

describe('MNE-001-1172 · NIF B-2: interest received in investing, interest paid in financing', () => {
  // The month by hand: 1,200.00 of interest collected into the bank and
  // 3,000.00 of interest paid from it, and nothing else. Net income −1,800.00.
  // Before: operating −1,800.00. Under NIF B-2: operating 0.00, investing
  // +1,200.00, financing −3,000.00; the net is −1,800.00 either way.
  const RECEIVED = { ...mov('4310', 'Intereses ganados', 'revenue', 'other_income', '0', '1200'), cash_flow_interest: 'received' };
  const PAID = { ...mov('6310', 'Intereses pagados', 'expense', 'other_expenses', '3000', '0'), cash_flow_interest: 'paid' };

  it('moves the marked interest out of operating, and net income stays the income statement\'s', () => {
    const f = construirIndirecto([RECEIVED, PAID], undefined, [], [], true);
    expect(f.net_income).toBe('-1800.0000');
    expect([f.operating_activities.total, f.investing_activities.total, f.financing_activities.total]).toEqual([
      '0.0000',
      '1200.0000',
      '-3000.0000',
    ]);
    expect(f.net_cash_flow).toBe('-1800.0000');
    expect(f.investing_activities.lines.map((l) => [l.code, l.amount, l.interest])).toEqual([['4310', '1200.0000', 'received']]);
    expect(f.financing_activities.lines.map((l) => [l.code, l.amount, l.interest])).toEqual([['6310', '-3000.0000', 'paid']]);
    // The adjustments that take it out of net income, by name, in non_cash.
    expect(f.operating_activities.non_cash.lines.map((l) => [l.code, l.amount, l.interest])).toEqual([
      ['4310', '-1200.0000', 'received'],
      ['6310', '3000.0000', 'paid'],
    ]);
  });

  it('without NIF books, or without the mark, the interest stays in operating as today', () => {
    const other = construirIndirecto([RECEIVED, PAID]);
    expect([other.operating_activities.total, other.investing_activities.total, other.financing_activities.total]).toEqual([
      '-1800.0000',
      '0.0000',
      '0.0000',
    ]);
    const unmarked = construirIndirecto([{ ...RECEIVED, cash_flow_interest: null }, { ...PAID, cash_flow_interest: null }], undefined, [], [], true);
    expect(unmarked.operating_activities.total).toBe('-1800.0000');
    expect(unmarked.operating_activities.non_cash.lines).toEqual([]);
  });

  it('the books are asked once, and only when an interest account moved', async () => {
    mockPolicy.mockImplementation(async (_ctx: unknown, key: string) => ({ key, value: 'avisar', defined: false, question: '', rationale: null }));
    const statement = async (books: { incorporation_country: string; accounting_standard: string }) => {
      mockQuery.mockReset();
      mockQuery
        .mockResolvedValueOnce({ rows: [{ id: 'id-1111', code: '1111', name: 'Banco', via: 'rol' }] })
        .mockResolvedValueOnce({ rows: [RECEIVED, PAID] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [books] });
      return getCashFlowStatement(ENTITY, { startDate: '2026-08-01', endDate: '2026-08-31' });
    };
    const nif = await statement({ incorporation_country: 'MX', accounting_standard: 'mx_nif' });
    expect([nif.operating_activities.total, nif.investing_activities.total, nif.financing_activities.total]).toEqual([
      '0.0000',
      '1200.0000',
      '-3000.0000',
    ]);
    expect(sql(3)).toBe('SELECT incorporation_country, accounting_standard FROM legal_entities WHERE id = $1');
    expect(params(3)).toEqual([ENTITY]);
    expect(mockQuery).toHaveBeenCalledTimes(4);
    const gaap = await statement({ incorporation_country: 'MX', accounting_standard: 'us_gaap' });
    expect([gaap.operating_activities.total, gaap.investing_activities.total, gaap.financing_activities.total]).toEqual([
      '-1800.0000',
      '0.0000',
      '0.0000',
    ]);
  });
});

describe('la clasificación es por columnas con CHECK, no por el nombre', () => {
  it('«Clientes» y «Proveedores», en español, SÍ son capital de trabajo', () => {
    // El motor viejo preguntaba `name ILIKE '%receivable%'` contra un catálogo
    // sembrado en español: no casaba nada y el capital de trabajo salía en
    // cero, que se lee igual que «no cambió».
    expect(clasificarCuenta({ account_type: 'asset', fs_category: 'current_assets' })).toBe(
      'capital_de_trabajo'
    );
    expect(clasificarCuenta({ account_type: 'liability', fs_category: 'current_liabilities' })).toBe(
      'capital_de_trabajo'
    );
    const f = construirIndirecto([
      mov('1120', 'Clientes', 'asset', 'current_assets', '30000', '0'),
    ]);
    expect(f.operating_activities.working_capital.total).not.toBe('0.0000');
  });

  it('la depreciación acumulada es partida no monetaria y NO inversión, aunque viva en el activo no circulante', () => {
    // Por categoría caería en inversión y fingiría una entrada de efectivo por
    // la depreciación del ejercicio. El tipo gana a la categoría, y este orden
    // es lo que la prueba fija.
    expect(clasificarCuenta({ account_type: 'contra_asset', fs_category: 'non_current_assets' })).toBe(
      'no_monetario'
    );
  });

  it('capital y deuda de largo plazo son financiamiento; el activo no circulante, inversión', () => {
    expect(clasificarCuenta({ account_type: 'equity', fs_category: 'equity' })).toBe('financiamiento');
    expect(clasificarCuenta({ account_type: 'contra_equity', fs_category: 'equity' })).toBe(
      'financiamiento'
    );
    expect(clasificarCuenta({ account_type: 'liability', fs_category: 'long_term_liabilities' })).toBe(
      'financiamiento'
    );
    expect(clasificarCuenta({ account_type: 'asset', fs_category: 'non_current_assets' })).toBe(
      'inversion'
    );
  });

  it('ingreso y gasto componen la utilidad, sea cual sea su categoría', () => {
    expect(clasificarCuenta({ account_type: 'revenue', fs_category: 'other_income' })).toBe('resultado');
    expect(clasificarCuenta({ account_type: 'expense', fs_category: 'tax' })).toBe('resultado');
  });

  it('lo que no encaja NO se acomoda: cae en sin_clasificar', () => {
    // `fs_category` es nullable, y un catálogo importado puede no traerla.
    // Adivinarle la sección sería volver a inventar.
    expect(clasificarCuenta({ account_type: 'asset', fs_category: null })).toBe('sin_clasificar');
    expect(clasificarCuenta({ account_type: 'liability', fs_category: 'revenue' })).toBe(
      'sin_clasificar'
    );
  });
});

describe('el activo comprado a crédito no es una salida de efectivo', () => {
  // El motor viejo sacaba la inversión de la tabla `fixed_assets`: toda alta
  // del periodo se publicaba como salida de efectivo, la hubiera pagado o no.
  const brutos: MovimientoDeCuenta[] = [
    mov('1210', 'Mobiliario y Equipo', 'asset', 'non_current_assets', '20000', '0'),
    mov('2110', 'Proveedores', 'liability', 'current_liabilities', '0', '8000'),
  ];
  const aCredito: LineaSinEfectivo[] = [
    {
      entry_id: 'e1',
      entry_number: 'JE-0001',
      entry_date: '2026-01-15',
      description: 'Equipo comprado a crédito',
      account_id: 'id-1210',
      code: '1210',
      name: 'Mobiliario y Equipo',
      debit_total: '8000',
      credit_total: '0',
    },
    {
      entry_id: 'e1',
      entry_number: 'JE-0001',
      entry_date: '2026-01-15',
      description: 'Equipo comprado a crédito',
      account_id: 'id-2110',
      code: '2110',
      name: 'Proveedores',
      debit_total: '0',
      credit_total: '8000',
    },
  ];

  it('se descuenta del renglón de inversión y se revela aparte', () => {
    const { movimientos, operaciones } = descontarOperacionesSinEfectivo(brutos, aCredito);
    const f = construirIndirecto(movimientos);

    // 20 000 de altas, 8 000 a crédito: sólo 12 000 salieron del banco.
    expect(f.investing_activities.total).toBe('-12000.0000');
    // Y el aumento del proveedor que financió el equipo tampoco infla la
    // operación: el asiento se fue ENTERO, no sólo su mitad.
    expect(f.operating_activities.working_capital.total).toBe('0.0000');
    expect(operaciones).toHaveLength(1);
    expect(operaciones[0].entry_number).toBe('JE-0001');
    expect(operaciones[0].amount).toBe('8000.0000');
  });

  it('sacar el asiento entero deja intacto el amarre contra el efectivo', () => {
    // Un asiento está balanceado por CHECK de tabla, así que la suma de sus
    // aportes es cero: quitarlo no puede mover el Δefectivo. Aquí se
    // comprueba sobre la identidad, que es de donde sale el amarre: el neto
    // publicado sigue siendo −Σ(netos) de lo que QUEDÓ.
    const { movimientos } = descontarOperacionesSinEfectivo(brutos, aCredito);
    const f = construirIndirecto(movimientos);
    const sumaDeNetos = movimientos.reduce((s, m) => s + Number(netoDe(m).toFixed(4)), 0);
    expect(Number(f.net_cash_flow)).toBe(-sumaDeNetos);
    expect(f.net_cash_flow).toBe('-12000.0000');
    expect(autoComprobar(f).ties).toBe(true);
  });

  it('la depreciación del mes NO se excluye: se cancela sola dentro de la operación', () => {
    // Es la otra mitad de la regla. La depreciación tampoco mueve efectivo,
    // pero vive entera dentro de operación (baja la utilidad, la devuelve la
    // partida no monetaria); sacarla dejaría la utilidad neta sin su ajuste.
    const conDepreciacion = [
      ...brutos,
      mov('6140', 'Depreciación', 'expense', 'operating_expenses', '300', '0'),
      mov('1290', 'Depreciación Acumulada', 'contra_asset', 'non_current_assets', '0', '300'),
    ];
    const { movimientos } = descontarOperacionesSinEfectivo(conDepreciacion, aCredito);
    const f = construirIndirecto(movimientos);
    expect(f.net_income).toBe('-300.0000');
    expect(f.operating_activities.non_cash.total).toBe('300.0000');
    expect(f.operating_activities.total).toBe('0.0000');
  });
});

// ============================================================
// DECISION REVIEW #1504 · AN ASSET SOLD FOR CASH, AND A NON-CASH
// TRANSACTION DISCLOSED ONCE
//
// IAS 7, in the IASB summary the issue quotes: investing is «the acquisition
// and disposal of long-term assets», and the indirect method adjusts profit
// for «items of income or expense associated with investing or financing cash
// flows» (NIF B-2 converges, per niif-pymes-convergencia.md). The acceptance,
// by hand: a period whose only entry is the sale of a machine
//
//   DR 1111 Bancos                    30 000.00
//   DR 1290 Depreciación Acumulada    80 000.00
//      CR 1230 Equipo                         100 000.00
//      CR 4330 Utilidad en venta               10 000.00
//
//   net income 10 000.00 − the gain 10 000.00   = operating      0.00
//   100 000.00 − 80 000.00 + 10 000.00          = investing +30 000.00 (the proceeds)
//
// Before: the released depreciation was a non-cash add-back (−80 000.00) and
// the gain stayed in operating: operating −70 000.00, investing +100 000.00.
// ============================================================

describe('Decision review #1504 · an asset sold for cash lands in investing at its proceeds', () => {
  const SALE_MOVEMENT: MovimientoDeCuenta[] = [
    mov('1290', 'Depreciación Acumulada', 'contra_asset', 'non_current_assets', '80000', '0'),
    mov('1230', 'Equipo de Transporte', 'asset', 'non_current_assets', '0', '100000'),
    mov('4330', 'Utilidad en Venta de Activo', 'revenue', 'other_income', '0', '10000'),
  ];
  const line = (m: MovimientoDeCuenta, entry = 'e-sale', debit = m.debit_total, credit = m.credit_total): DisposalLine => ({
    entry_id: entry,
    entry_number: entry.toUpperCase(),
    entry_date: '2026-09-15',
    description: 'Sale of a machine',
    account_id: m.account_id,
    code: m.code,
    name: m.name,
    account_type: m.account_type,
    account_subtype: m.account_subtype,
    fs_category: m.fs_category,
    cash_flow_activity: null,
    debit_total: debit,
    credit_total: credit,
  });
  const SALE: DisposalLine[] = SALE_MOVEMENT.map((m) => line(m));

  it('the acceptance: operating 0.00 (10,000.00 less the gain), investing +30,000.00', () => {
    const f = construirIndirecto(SALE_MOVEMENT, 4, [], SALE);
    expect(f.net_income).toBe('10000.0000');
    expect(f.operating_activities.non_cash.lines.map((l) => [l.code, l.amount, l.on_disposal])).toEqual([
      ['4330', '-10000.0000', true],
    ]);
    expect(f.operating_activities.total).toBe('0.0000');
    expect(f.investing_activities.lines.map((l) => [l.code, l.amount, l.on_disposal])).toEqual([
      ['1230', '100000.0000', undefined],
      ['1290', '-80000.0000', true],
      ['4330', '10000.0000', true],
    ]);
    expect(f.investing_activities.total).toBe('30000.0000');
    expect(f.net_cash_flow).toBe('30000.0000');
    expect(autoComprobar(f).all_classified).toBe(true);
  });

  it('without the disposal the same movement reads as before: operating −70,000.00, investing +100,000.00', () => {
    const f = construirIndirecto(SALE_MOVEMENT);
    expect([f.operating_activities.total, f.investing_activities.total, f.net_cash_flow]).toEqual([
      '-70000.0000',
      '100000.0000',
      '30000.0000',
    ]);
  });

  it('a loss: sold for 15,000.00 at a book value of 20,000.00, operating 0.00 and investing +15,000.00', () => {
    const movement = [
      mov('1290', 'Depreciación Acumulada', 'contra_asset', 'non_current_assets', '80000', '0'),
      mov('1230', 'Equipo de Transporte', 'asset', 'non_current_assets', '0', '100000'),
      mov('6330', 'Pérdida en Baja de Activo', 'expense', 'other_expenses', '5000', '0'),
    ];
    const f = construirIndirecto(movement, 4, [], movement.map((m) => line(m)));
    expect(f.net_income).toBe('-5000.0000');
    expect(f.operating_activities.non_cash.total).toBe('5000.0000');
    expect(f.operating_activities.total).toBe('0.0000');
    expect(f.investing_activities.total).toBe('15000.0000');
  });

  it("the year's depreciation on the same account stays a non-cash add-back; only what the sale released moves", () => {
    // 1290 took 5,000.00 of depreciation in the period and released 80,000.00
    // with the sale; the expense is 5,000.00 more in net income.
    const movement = [
      mov('1290', 'Depreciación Acumulada', 'contra_asset', 'non_current_assets', '80000', '5000'),
      mov('6140', 'Depreciación', 'expense', 'operating_expenses', '5000', '0'),
      ...SALE_MOVEMENT.slice(1),
    ];
    const f = construirIndirecto(movement, 4, [], SALE);
    expect(f.net_income).toBe('5000.0000');
    expect(f.operating_activities.non_cash.lines.map((l) => [l.code, l.amount])).toEqual([
      ['1290', '5000.0000'],
      ['4330', '-10000.0000'],
    ]);
    expect(f.operating_activities.total).toBe('0.0000');
    expect(f.investing_activities.total).toBe('30000.0000');
  });

  it('a sale and its reversal in the same range cancel: no disposal line is printed', () => {
    const reversal = SALE_MOVEMENT.map((m) => line(m, 'e-mirror', m.credit_total, m.debit_total));
    const f = construirIndirecto([], 4, [], [...SALE, ...reversal]);
    expect(f.operating_activities.non_cash.lines).toEqual([]);
    expect(f.investing_activities.lines).toEqual([]);
    expect(f.net_cash_flow).toBe('0.0000');
  });

  it('a line of the sale that is neither the released depreciation nor its result keeps its section', () => {
    // The VAT the sale transferred is a current liability: working capital.
    const vat = mov('2130', 'IVA Trasladado', 'liability', 'current_liabilities', '0', '4800');
    const f = construirIndirecto([...SALE_MOVEMENT, vat], 4, [], [...SALE, line(vat)]);
    expect(f.operating_activities.working_capital.lines.map((l) => [l.code, l.amount])).toEqual([['2130', '4800.0000']]);
    expect(f.operating_activities.total).toBe('4800.0000');
    expect(f.investing_activities.total).toBe('30000.0000');
  });
});

describe('Decision review #1504 · a non-cash transaction is disclosed once, at the larger of its two sides', () => {
  const nonCash = (entry: string, code: string, name: string, debit: string, credit: string): LineaSinEfectivo => ({
    entry_id: entry,
    entry_number: entry.toUpperCase(),
    entry_date: '2026-10-05',
    description: entry,
    account_id: `id-${code}`,
    code,
    name,
    debit_total: debit,
    credit_total: credit,
  });
  const movement: MovimientoDeCuenta[] = [
    mov('1210', 'Mobiliario y Equipo', 'asset', 'non_current_assets', '150000', '0'),
    mov('2210', 'Préstamo Bancario a Largo Plazo', 'liability', 'long_term_liabilities', '0', '100000'),
    mov('3100', 'Capital Social', 'equity', 'equity', '0', '50000'),
  ];

  it('equipment bought with a long-term loan: 100,000.00, not 200,000.00', () => {
    const disclosed = descontarOperacionesSinEfectivo(movement, [
      nonCash('e-loan', '1210', 'Mobiliario y Equipo', '100000', '0'),
      nonCash('e-loan', '2210', 'Préstamo Bancario a Largo Plazo', '0', '100000'),
    ]);
    expect(disclosed.operaciones.map((o) => [o.entry_number, o.amount])).toEqual([['E-LOAN', '100000.0000']]);
  });

  it('a contribution in kind: 50,000.00, not 100,000.00', () => {
    const disclosed = descontarOperacionesSinEfectivo(movement, [
      nonCash('e-kind', '1210', 'Mobiliario y Equipo', '50000', '0'),
      nonCash('e-kind', '3100', 'Capital Social', '0', '50000'),
    ]);
    expect(disclosed.operaciones.map((o) => [o.entry_number, o.amount])).toEqual([['E-KIND', '50000.0000']]);
  });

  it('two lines on one side add up: 100,000.00 of equipment for 60,000.00 of loan and 40,000.00 of capital', () => {
    const disclosed = descontarOperacionesSinEfectivo(movement, [
      nonCash('e-mix', '1210', 'Mobiliario y Equipo', '100000', '0'),
      nonCash('e-mix', '2210', 'Préstamo Bancario a Largo Plazo', '0', '60000'),
      nonCash('e-mix', '3100', 'Capital Social', '0', '40000'),
    ]);
    expect(disclosed.operaciones[0].amount).toBe('100000.0000');
  });
});

describe('el residuo se imprime, no se absorbe', () => {
  const sinCategoria = mov('9999', 'Cuenta Importada', 'asset', null, '7000', '0');

  it('lo que no se supo clasificar queda FUERA del flujo neto', () => {
    const f = construirIndirecto([...ENERO, sinCategoria]);
    // Los 80 000 de enero no se contaminan con la cuenta que nadie clasificó.
    expect(f.net_cash_flow).toBe('80000.0000');
    expect(f.unclassified.total).toBe('-7000.0000');
    expect(f.unclassified.lines).toHaveLength(1);
  });

  it('el estado sabe que no puede cuadrar, y por cuánto, antes de mirar el banco', () => {
    const f = construirIndirecto([...ENERO, sinCategoria]);
    const a = autoComprobar(f);
    // El efectivo real se movió 7 000 menos que lo que el estado publica, y
    // eso se sabe SIN consultar el mayor: lo dice la cuenta sin clasificar.
    expect(a.ties).toBe(false);
    expect(a.all_classified).toBe(false);
    expect(a.unclassified_total).toBe('-7000.0000');
    expect(a.candidates.map((l) => l.code)).toEqual(['9999']);
    expect(a.note).toContain('cannot tie');
  });

  it('cuando todo cae en una sección, cuadra por construcción', () => {
    const a = autoComprobar(construirIndirecto(ENERO));
    expect(a.ties).toBe(true);
    expect(a.all_classified).toBe(true);
    expect(a.unclassified_total).toBe('0.0000');
    expect(a.candidates).toHaveLength(0);
    expect(a.note).toContain('ties to cash by construction');
  });

  // MNE-001-1301: the difference against the ledger is the accounts with no section plus the cash of the close
  // left out. `ties` is true exactly when the two add up to zero, whatever `all_classified` says.
  it.each([
    // [unclassified debit, unclassified credit, cash of the close, classified, ties]
    ['0', '0', '0', true, true],
    ['0', '0', '300', true, false],
    ['0', '0', '-300', true, false],
    ['300', '0', '0', false, false],
    ['300', '0', '300', false, true],
    ['0', '300', '300', false, false],
    ['0.0001', '0', '0', false, false],
  ])('no section %s/%s and a close that moved %s on cash: classified %s, ties %s', (debit, credit, closingCash, classified, ties) => {
    const f = construirIndirecto([...ENERO, mov('9999', 'Cuenta Importada', 'asset', null, debit, credit)]);
    const a = autoComprobar(f, 4, closingCash);
    expect([a.all_classified, a.ties]).toEqual([classified, ties]);
    expect(Number(a.unclassified_total) + Number(a.closing_cash_movement) === 0).toBe(ties);
    expect(/\bties to cash by construction\b/.test(a.note)).toBe(classified && ties);
    if (closingCash !== '0') expect(a.note).toContain(`${Number(closingCash).toFixed(4)} on cash`);
    if (!classified) expect(a.note).toContain(closingCash === '0' ? 'account(s) moved' : '9999');
  });

  // ============================================================
  // ESTAS DOS PRUEBAS FIJAN LO QUE LA AUTOCOMPROBACIÓN NO MEDÍA.
  //
  // El instrumento afirmaba «every account that moved was classified» mirando
  // la SUMA de la sección sin clasificar. Dos cuentas importadas sin
  // `fs_category` —una de +5 000 y otra de −5 000— dan suma cero, y con la
  // suma en cero el estado firmaba una frase sobre una lista que nunca miró.
  // Lo que hay que separar con cuidado es qué sigue siendo cierto: el NETO sí
  // ata contra el efectivo (la identidad de la partida doble no depende de que
  // el motor sepa clasificar), y decir lo contrario sería inventar un
  // descuadre que el banco desmentiría. Lo que NO es cierto es la frase, y lo
  // que está roto son los tres subtotales.
  // ============================================================
  const importadaDeudora = mov('1295', 'Equipo importado', 'asset', null, '5000', '0');
  const importadaAcreedora = mov('2295', 'Crédito importado', 'liability', null, '0', '5000');

  it('dos cuentas sin sección que se COMPENSAN: el neto ata y la lista NO está vacía', () => {
    const f = construirIndirecto([...ENERO, importadaDeudora, importadaAcreedora]);
    const a = autoComprobar(f);

    // Lo que sigue siendo cierto, y se dice: el neto ata.
    expect(a.ties).toBe(true);
    expect(a.unclassified_total).toBe('0.0000');
    // Lo que NO era cierto y se afirmaba: que todo se había clasificado.
    expect(a.all_classified).toBe(false);
    expect(a.candidates.map((l) => l.code)).toEqual(['1295', '2295']);
  });

  it('y la nota deja de afirmar lo que no midió: nombra las cuentas y los subtotales', () => {
    const a = autoComprobar(construirIndirecto([...ENERO, importadaDeudora, importadaAcreedora]));
    // La frase vieja —la que el instrumento firmaba— ya no aparece.
    expect(a.note).not.toContain('Every account that moved was classified');
    // Ni se inventa el descuadre contrario: el neto ata y lo dice.
    expect(a.note).toContain('the net still ties to cash');
    // Y NO AFIRMA MÁS DE LO MEDIDO. Aquí se exigía «subtotals are each wrong»,
    // que es un hecho que la autocomprobación NO comprueba: depende de si esas
    // cuentas tocaron efectivo, y si no lo tocaron los tres subtotales están
    // bien y lo que falta es la revelación de la operación sin efectivo. La
    // prueba pedía al instrumento el mismo exceso que el tramo diagnostica.
    expect(a.note).not.toContain('subtotals are each wrong');
    expect(a.note).toContain('can be read as sound when at least one section is not');
    // Y las cuentas salen con nombre y apellido, que es lo que convierte un
    // aviso en una pista.
    expect(a.note).toContain('1295 Equipo importado (-5000.0000)');
    expect(a.note).toContain('2295 Crédito importado (5000.0000)');
  });
});

describe('qué cuentas son efectivo', () => {
  // ESTA PRUEBA ANCLABA EL DEFECTO. Afirmaba `ar.role = 'banco'` como texto,
  // que es exactamente el literal a mano que `ROLES_DE_EFECTIVO` promete que
  // no existe («el conjunto crece aquí y en ningún otro sitio»,
  // cash-flow-reconcile.ts:39-47). Mientras la afirmación fuera ésa, el día
  // que la taxonomía separe caja de bancos la lista crecería, esta consulta no
  // se enteraría, y la prueba seguiría verde defendiendo el rezago. Ahora se
  // afirma lo que de verdad importa: que la consulta pregunta por LA LISTA, y
  // que la lista que viaja es la del punto único de crecimiento — así, el día
  // que crezca, esta prueba crece con ella sin que nadie la toque.
  it('las resuelve por LA LISTA de roles de efectivo, por la cuenta bancaria atada, y por el ÁRBOL', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: 'id-1111', code: '1111', name: 'Banco' }] });
    await resolverCuentasDeEfectivo(ENTITY, 'rol');

    const s = sql(0);
    expect(s).toContain('account_roles');
    expect(s).toContain('ar.role = ANY($2::text[])');
    expect(s).toContain('bank_accounts');
    // El rol apunta a 1110 «Caja y Bancos», que es la MADRE de 1111/1112/1115,
    // donde de verdad caen los movimientos. Sin la recursiva, el conjunto de
    // efectivo se queda sin movimiento y el estado entero se va al residuo.
    expect(s).toContain('WITH RECURSIVE');
    expect(s).toContain('h.parent_id = t.id');
    // Y la frontera de entidad va dentro del SQL, también en el paso recursivo.
    expect(s).toContain('h.entity_id = $1');
    expect(params(0)).toEqual([ENTITY, ROLES_DE_EFECTIVO]);
  });

  it('no queda ni un rol de efectivo escrito a mano en la consulta', async () => {
    // El literal, muerto. The list already grew once (BAN-1 added
    // `efectivo`), and it grew in one place only. Se comprueba
    // sobre CADA rol de la lista, y no sobre la palabra 'banco', porque un
    // criterio escrito contra un rol concreto es la misma trampa una capa más
    // arriba.
    mockQuery.mockResolvedValueOnce({ rows: [{ id: 'id-1111', code: '1111', name: 'Banco' }] });
    await resolverCuentasDeEfectivo(ENTITY, 'rol');
    for (const rol of ROLES_DE_EFECTIVO) {
      expect(sql(0)).not.toContain(`'${rol}'`);
    }
    expect(params(0)[1]).toBe(ROLES_DE_EFECTIVO);
  });

  it('no queda ni un ILIKE de nombre en la resolución', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: 'id-1111', code: '1111', name: 'Banco' }] });
    await resolverCuentasDeEfectivo(ENTITY, 'rol');
    expect(sql(0).toLowerCase()).not.toContain('ilike');
  });

  it('falla cerrado cuando no hay efectivo identificable, y dice cómo mapearlo', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await expect(resolverCuentasDeEfectivo(ENTITY, 'rol')).rejects.toThrow(ValidationError);
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await expect(resolverCuentasDeEfectivo(ENTITY, 'rol')).rejects.toThrow(
      /account role set efectivo/
    );
  });

  it('«lista» falla cerrado: no hay dónde guardar la lista todavía', async () => {
    // Aceptarla sería el criterio por rol con otro nombre.
    await expect(resolverCuentasDeEfectivo(ENTITY, 'lista')).rejects.toThrow(
      /cashflow category set/
    );
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('«subtipo» falla cerrado si ninguna cuenta declara el subtipo', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await expect(resolverCuentasDeEfectivo(ENTITY, 'subtipo')).rejects.toThrow(ValidationError);
  });
  // MNE-001-438 · ONE RESOLVER. The statement and its tie-out read the same
  // query: `resolveCashAccounts` says how each account came in, and each
  // caller keeps the shape it has always published.
  it('the one resolver says how each account came in, by an explicit priority', async () => {
    const found = [
      { id: 'id-1110', code: '1110', name: 'Caja y Bancos', via: 'rol' },
      { id: 'id-1111', code: '1111', name: 'Banco', via: 'descendiente' },
      { id: 'id-1185', code: '1185', name: 'Banco Extranjero', via: 'cuenta_bancaria' },
    ];
    mockQuery.mockResolvedValueOnce({ rows: found });
    expect(await resolveCashAccounts(ENTITY, 'rol')).toEqual(found);
    const s = sql(0);
    expect(s).toContain('DISTINCT ON (id)');
    expect(s).toMatch(/ORDER BY id, CASE via WHEN 'rol' THEN 1 WHEN 'cuenta_bancaria' THEN 2 ELSE 3 END/);
    expect(s).toMatch(/ORDER BY a\.code$/);
    expect(params(0)).toEqual([ENTITY, ROLES_DE_EFECTIVO]);

    mockQuery.mockResolvedValueOnce({ rows: [{ id: 'id-1110', code: '1110', name: 'Caja', via: 'subtipo' }] });
    expect(await resolveCashAccounts(ENTITY, 'subtipo')).toEqual([{ id: 'id-1110', code: '1110', name: 'Caja', via: 'subtipo' }]);
  });

  it('the one resolver hands back an empty set; the statement is the caller that refuses it', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    expect(await resolveCashAccounts(ENTITY, 'rol')).toEqual([]);
  });

  it('the statement publishes { id, code, name } and hands the way in to its tie-out only (MNE-001-1301)', async () => {
    const bank = { id: 'id-1111', code: '1111', name: 'Banco', via: 'descendiente' };
    mockQuery.mockResolvedValue({ rows: [] }).mockResolvedValueOnce({ rows: [bank] });
    const cf = await getCashFlowStatement(ENTITY, { startDate: '2026-01-01', endDate: '2026-01-31' });
    expect(cf.cash_accounts).toEqual([{ id: 'id-1111', code: '1111', name: 'Banco' }]);
    expect(cf.cash_basis).toMatchObject({ criterion: 'rol', accounts: [bank] });
  });

  it('«lista» is refused once, with both ways out, before any query', async () => {
    const refusal = resolveCashAccounts(ENTITY, 'lista');
    await expect(refusal).rejects.toThrow(/cashflow category set/);
    await expect(resolveCashAccounts(ENTITY, 'lista')).rejects.toThrow(/pending define flujo_efectivo_cuentas_de_efectivo/);
    expect(mockQuery).not.toHaveBeenCalled();
  });
});

describe('la consulta del movimiento', () => {
  it('excluye el efectivo, respeta el par (jel JOIN je) y acota la entidad en el SQL', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await queryMovimientosNoEfectivo(ENTITY, {
      startDate: '2026-01-01',
      endDate: '2026-01-31',
      cashAccountIds: ['id-1111'],
    });

    const s = sql(0);
    expect(s).toContain('JOIN (journal_entry_lines jel JOIN journal_entries je');
    expect(s).toContain("je.status = 'posted'");
    expect(s).toContain('a.entity_id = $1');
    expect(s).toContain('NOT (a.id = ANY($4::uuid[]))');
    // El criterio del cierre es el del estado de resultados: la primera línea
    // del indirecto es la utilidad neta y las dos tienen que salir de los
    // mismos asientos.
    expect(s).toContain('NOT (je.entry_type');
    expect(params(0)).toEqual([ENTITY, '2026-01-01', '2026-01-31', ['id-1111']]);
  });

  it('no clasifica por nombre: ni un ILIKE en la consulta del movimiento', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await queryMovimientosNoEfectivo(ENTITY, {
      startDate: '2026-01-01',
      endDate: '2026-01-31',
      cashAccountIds: [],
    });
    expect(sql(0).toLowerCase()).not.toContain('ilike');
    expect(sql(0)).not.toContain('fixed_assets');
  });
});

describe('one balance layer: the statement reads through report-service (MNE-001-052)', () => {
  it('the movement by account comes from queryPeriodMovementByAccount, with the cash left out', async () => {
    mockQuery.mockResolvedValueOnce({ rows: ENERO });
    const rows = await queryMovimientosNoEfectivo(ENTITY, {
      startDate: '2026-01-01',
      endDate: '2026-01-31',
      cashAccountIds: ['id-1111'],
    });
    expect(rows).toEqual(ENERO);
    expect(movementReader.mock.calls).toEqual([
      [ENTITY, { startDate: '2026-01-01', endDate: '2026-01-31', excludeAccountIds: ['id-1111'] }],
    ]);
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });

  it('the entries that move no cash come from queryEntryMovementsTouching', async () => {
    const line: LineaSinEfectivo = {
      entry_id: 'je-7',
      entry_number: 'JE-7',
      entry_date: '2026-01-20',
      description: 'Mobiliario a crédito',
      account_id: 'id-1210',
      code: '1210',
      name: 'Mobiliario y Equipo',
      debit_total: '20000.0000',
      credit_total: '0.0000',
    };
    mockQuery.mockResolvedValueOnce({ rows: [line] });
    const rows = await queryOperacionesSinEfectivo(ENTITY, {
      startDate: '2026-01-01',
      endDate: '2026-01-31',
      cashAccountIds: ['id-1111'],
      inversionOFinanciamientoIds: ['id-1210', 'id-3100'],
    });
    expect(rows).toEqual([line]);
    expect(nonCashReader.mock.calls).toEqual([
      [
        ENTITY,
        { startDate: '2026-01-01', endDate: '2026-01-31', withLineOn: ['id-1210', 'id-3100'], withoutLineOn: ['id-1111'] },
      ],
    ]);
  });

  it('with no investing or financing account it asks nothing at all', async () => {
    const rows = await queryOperacionesSinEfectivo(ENTITY, {
      startDate: '2026-01-01',
      endDate: '2026-01-31',
      cashAccountIds: ['id-1111'],
      inversionOFinanciamientoIds: [],
    });
    expect(rows).toEqual([]);
    expect(nonCashReader).not.toHaveBeenCalled();
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('a whole statement is five ledger reads, whatever the number of accounts, and the hand figures hold', async () => {
    mockPolicy.mockImplementation(async (_ctx: unknown, key: string) => ({
      key,
      value: { flujo_efectivo_metodo: 'indirecto', flujo_efectivo_cuentas_de_efectivo: 'rol', flujo_efectivo_descuadre: 'avisar', flujo_efectivo_sin_clasificar: 'avisar' }[key],
      defined: true,
      question: '',
      rationale: null,
    }));
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: 'id-1111', code: '1111', name: 'Banco', via: 'rol' }] })
      .mockResolvedValueOnce({ rows: ENERO })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });

    const cf = await getCashFlowStatement(ENTITY, { startDate: '2026-01-01', endDate: '2026-01-31' });

    // The January figures written by hand above the fixture.
    expect(cf.net_income).toBe('55000.0000');
    expect(cf.operating_activities.total).toBe('42000.0000');
    expect(cf.investing_activities.total).toBe('-20000.0000');
    expect(cf.financing_activities.total).toBe('58000.0000');
    expect(cf.net_cash_flow).toBe('80000.0000');
    // No revaluation of cash in January: no effect, and the change in cash is the three activities.
    expect(cf.fx_effect_on_cash).toEqual({ total: '0.0000', lines: [] });
    expect(cf.net_change_in_cash).toBe('80000.0000');
    // The cash accounts, the movement of the nine accounts, the entries that
    // move no cash, the asset disposals (decision review #1504) and what the
    // closing revaluation moved on cash (MNE-001-873): one query each, never
    // one per account.
    expect(mockQuery).toHaveBeenCalledTimes(5);
    expect(sql(4)).toMatch(/je\.source_type = \$5/);
    expect(sql(4)).toMatch(/o\.id = je\.reverses_entry_id/);
    expect(params(4)).toEqual([ENTITY, '2026-01-01', '2026-01-31', ['id-1111'], 'fx_revaluation']);
    expect(movementReader).toHaveBeenCalledTimes(1);
    expect(nonCashReader).toHaveBeenCalledTimes(1);
    expect(nonCashReader.mock.calls[0][1].withLineOn).toEqual(['id-1210', 'id-3100', 'id-2210']);
    expect(disposalReader.mock.calls).toEqual([
      [ENTITY, { startDate: '2026-01-01', endDate: '2026-01-31', excludeAccountIds: ['id-1111'], producer: 'mnemosine/asset-disposal' }],
    ]);
  });

  it('decision review #1504: the disposals come from queryAssetDisposalMovements, and one disclosed as non-cash is not moved twice', async () => {
    mockPolicy.mockImplementation(async (_ctx: unknown, key: string) => ({
      key,
      value: { flujo_efectivo_metodo: 'indirecto', flujo_efectivo_cuentas_de_efectivo: 'rol', flujo_efectivo_descuadre: 'avisar', flujo_efectivo_sin_clasificar: 'avisar' }[key],
      defined: true,
      question: '',
      rationale: null,
    }));
    // September by hand: the sale of the acceptance (cash 30,000.00), and a
    // machine written off with no proceeds (DR 1290 20,000.00 · CR 1230
    // 20,000.00), which moved no cash and is disclosed apart.
    const movement = [
      mov('1290', 'Depreciación Acumulada', 'contra_asset', 'non_current_assets', '100000', '0'),
      mov('1230', 'Equipo de Transporte', 'asset', 'non_current_assets', '0', '120000'),
      mov('4330', 'Utilidad en Venta de Activo', 'revenue', 'other_income', '0', '10000'),
    ];
    const at = (entry: string, code: string, type: string, debit: string, credit: string) => ({
      entry_id: entry, entry_number: entry, entry_date: '2026-09-15', description: entry, account_id: `id-${code}`, code, name: code,
      account_type: type, account_subtype: null, fs_category: type === 'revenue' ? 'other_income' : 'non_current_assets',
      cash_flow_activity: null, debit_total: debit, credit_total: credit,
    });
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: 'id-1111', code: '1111', name: 'Banco', via: 'rol' }] })
      .mockResolvedValueOnce({ rows: movement })
      .mockResolvedValueOnce({ rows: [at('WO', '1290', 'contra_asset', '20000', '0'), at('WO', '1230', 'asset', '0', '20000')] })
      .mockResolvedValueOnce({
        rows: [
          at('SALE', '1290', 'contra_asset', '80000', '0'),
          at('SALE', '1230', 'asset', '0', '100000'),
          at('SALE', '4330', 'revenue', '0', '10000'),
          at('WO', '1290', 'contra_asset', '20000', '0'),
          at('WO', '1230', 'asset', '0', '20000'),
        ],
      })
      .mockResolvedValueOnce({ rows: [] });

    const cf = await getCashFlowStatement(ENTITY, { startDate: '2026-09-01', endDate: '2026-09-30' });
    expect(cf.net_income).toBe('10000.0000');
    expect(cf.operating_activities.total).toBe('0.0000');
    expect(cf.investing_activities.total).toBe('30000.0000');
    expect(cf.net_cash_flow).toBe('30000.0000');
    expect(cf.non_cash_transactions.map((o) => [o.entry_number, o.amount])).toEqual([['WO', '20000.0000']]);
    expect(disposalReader).toHaveBeenCalledTimes(1);
  });

  it('decision review #1504: with no investing account moving there is no disposal to ask about', async () => {
    mockPolicy.mockImplementation(async (_ctx: unknown, key: string) => ({
      key, value: 'avisar', defined: false, question: '', rationale: null,
    }));
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: 'id-1111', code: '1111', name: 'Banco', via: 'rol' }] })
      .mockResolvedValueOnce({ rows: [mov('4100', 'Ventas', 'revenue', 'revenue', '0', '9000')] })
      .mockResolvedValueOnce({ rows: [] });
    const cf = await getCashFlowStatement(ENTITY, { startDate: '2026-01-01', endDate: '2026-01-31' });
    expect(cf.operating_activities.total).toBe('9000.0000');
    expect(disposalReader).not.toHaveBeenCalled();
    expect(mockQuery).toHaveBeenCalledTimes(3);
  });
});

describe('las tres políticas tienen lector', () => {
  it('lee las CUATRO claves del panel: el descuadre y la falta de sección son preguntas distintas', async () => {
    mockPolicy.mockImplementation(async (_ctx: unknown, key: string) => ({
      key,
      value: { flujo_efectivo_metodo: 'indirecto', flujo_efectivo_cuentas_de_efectivo: 'rol', flujo_efectivo_descuadre: 'avisar', flujo_efectivo_sin_clasificar: 'avisar' }[key],
      defined: false,
      question: '',
      rationale: null,
    }));
    const p = await politicasDeFlujo(ENTITY);
    const leidas = mockPolicy.mock.calls.map((c) => c[1] as string).sort();
    expect(leidas).toEqual([
      'flujo_efectivo_cuentas_de_efectivo',
      'flujo_efectivo_descuadre',
      'flujo_efectivo_metodo',
      'flujo_efectivo_sin_clasificar',
    ]);
    expect(p).toEqual({
      metodo: 'indirecto',
      cuentasDeEfectivo: 'rol',
      descuadre: 'avisar',
      sinClasificar: 'avisar',
    });
  });

  it('un valor que el panel no reconoce cae al defecto declarado', async () => {
    mockPolicy.mockResolvedValue({ key: 'x', value: 'ni idea', defined: false, question: '', rationale: null });
    expect(await politicasDeFlujo(ENTITY)).toEqual({
      metodo: 'indirecto',
      cuentasDeEfectivo: 'rol',
      descuadre: 'avisar',
      sinClasificar: 'avisar',
    });
  });
});

describe('el método directo falla cerrado', () => {
  const conPolitica = (metodo: string) => {
    mockPolicy.mockImplementation(async (_ctx: unknown, key: string) => ({
      key,
      value: key === 'flujo_efectivo_metodo' ? metodo : { flujo_efectivo_cuentas_de_efectivo: 'rol', flujo_efectivo_descuadre: 'avisar' }[key],
      defined: true,
      question: '',
      rationale: null,
    }));
  };

  it('jamás devuelve el indirecto rotulado como directo', async () => {
    conPolitica('directo');
    // El defecto de hoy: `method` se aceptaba, se devolvía y no cambiaba un
    // número. Ahora se niega, diciendo qué falta.
    await expect(
      getCashFlowStatement(ENTITY, { startDate: '2026-01-01', endDate: '2026-01-31' })
    ).rejects.toThrow(/cannot be built/);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('el motivo que da es el que se puede arreglar: falta el concepto del movimiento', async () => {
    conPolitica('directo');
    await expect(
      getCashFlowStatement(ENTITY, { startDate: '2026-01-01', endDate: '2026-01-31' })
    ).rejects.toThrow(/BY ITEM/);
  });

  it('el --method del CLI pesa sobre la política, y falla igual', async () => {
    conPolitica('indirecto');
    await expect(
      getCashFlowStatement(ENTITY, {
        startDate: '2026-01-01',
        endDate: '2026-01-31',
        metodo: 'directo',
      })
    ).rejects.toThrow(ValidationError);
  });
});
