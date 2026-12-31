import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Command } from 'commander';

// ============================================================
// G1b · LA FAMILIA `cashflow` · `flujo` EN EL BINARIO
//
// El patrón es el de closing-command.spec y report-command.spec: la CLI se
// ejercita sin base —el SQL vive en los dos motores y tiene su propia suite,
// unitaria y de integración— y lo que se afirma aquí es la PUERTA: nombres,
// alias, banderas del catálogo, riesgo declarado, el contrato de salida, y
// las tres cosas que sólo esta capa puede equivocar:
//
//   1. que `--method direct` LLEGUE al motor como «directo» y no se
//      convierta en indirecto en silencio, que es letra por letra lo que
//      hacía la ruta REST;
//   2. que el amarre —inicio, movimiento, final, residuo— salga EN BANDA,
//      de modo que el csv que alguien importa traiga el documento entero;
//   3. que `generate` y `reconcile` construyan el estado con la MISMA
//      función, para que no puedan publicar dos cifras del mismo periodo.
// ============================================================

vi.mock('../../src/ai/context.js', () => ({
  bootstrapTenant: vi.fn(),
  resolveEntity: vi.fn(async () => ({
    entityId: 'ent-1',
    entityName: 'Demo Corp MX',
    tenantId: 'ten-1',
    currency: 'MXN',
    country: 'MX',
    accountingStandard: 'NIF',
    taxId: 'X',
  })),
  listEntities: vi.fn(async () => [{ id: 'ent-1' }]),
}));

/** Whether the snapshot of the command is open: a read outside it may see another ledger. */
const reads = vi.hoisted(() => ({ inside: false }));
vi.mock('../../src/database/connection.js', async (o) => ({
  ...(await o<Record<string, unknown>>()),
  withReadSnapshot: vi.fn(async (fn: () => Promise<unknown>) => {
    reads.inside = true;
    try {
      return await fn();
    } finally {
      reads.inside = false;
    }
  }),
}));

vi.mock('../../src/services/reporting/report-service.js', () => ({
  LEDGER_SCALE: 4,
  resolvePeriodRange: vi.fn(async () => ({
    period_name: '2026-07',
    fiscal_period_id: 'fp-1',
    matched_fiscal_period: true,
    start_date: '2026-07-01',
    end_date: '2026-07-31',
  })),
  comparedPeriodRange: vi.fn(),
}));

vi.mock('../../src/services/reporting/cash-flow-service.js', () => ({
  getCashFlowStatement: vi.fn(),
}));

vi.mock('../../src/services/reporting/cash-flow-reconcile.js', () => ({
  movimientoRealDeEfectivo: vi.fn(),
  conciliarFlujoDeEfectivo: vi.fn(),
}));

import {
  registerCashFlowCommand,
  metodoPedido,
  rotuloDelMetodo,
  filasDelEstado,
  filasDelAmarre,
  residuoDe,
  type CashFlowCommandDeps,
} from '../../src/cli/cashflow-command.js';
import { auditProgram } from '../../src/cli/kernel/audit.js';
import { riskOf, resetDeclarations } from '../../src/cli/kernel/risk.js';
import { FLAG_DICTIONARY } from '../../src/cli/kernel/flags.js';
import { ExitCode, checkExitCode } from '../../src/cli/kernel/exit.js';
import { palette } from '../../src/cli/palette.js';
import type {
  CashFlowStatement,
  LineaDeFlujo,
  SeccionDeFlujo,
} from '../../src/services/reporting/cash-flow-service.js';
import type { MovimientoRealDeEfectivo } from '../../src/services/reporting/cash-flow-reconcile.js';
import { withReadSnapshot } from '../../src/database/connection.js';
import * as motor from '../../src/services/reporting/cash-flow-service.js';
import * as amarre from '../../src/services/reporting/cash-flow-reconcile.js';
import * as informes from '../../src/services/reporting/report-service.js';
import type { CliError } from '../../src/cli/kernel/cli-error.js';
import { LOCALE_ENV_VAR } from '../../src/i18n/locale.js';

const noColor = palette({ isTTY: false } as NodeJS.WriteStream);

// Un home que no existe: `readState` devuelve {} y la resolución de entidad
// cae en el doble de `resolveEntity`. Sin esto la prueba leería el
// ~/.mnemosine/state.json de quien la corra.
const DEPS: Omit<CashFlowCommandDeps, 'shutdown' | 'reportError'> = {
  palette: noColor,
  home: '/tmp/mnemosine-tests-no-home',
};

// ---- material de prueba --------------------------------------------

function linea(code: string, name: string, neto: string, amount: string): LineaDeFlujo {
  return { account_id: `a-${code}`, code, name, renglon: 'capital_de_trabajo', neto, amount };
}

function seccion(total: string, lines: LineaDeFlujo[]): SeccionDeFlujo {
  return { total, lines };
}

function estado(over: Partial<CashFlowStatement> = {}): CashFlowStatement {
  return {
    entity_id: 'ent-1',
    start_date: '2026-07-01',
    end_date: '2026-07-31',
    method: 'indirect',
    policies: { metodo: 'indirecto', cuentasDeEfectivo: 'rol', descuadre: 'avisar', sinClasificar: 'avisar' },
    net_income: '30000.0000',
    operating_activities: {
      net_income: '30000.0000',
      non_cash: seccion('5000.0000', [
        linea('1290', 'Depreciación acumulada', '-5000.0000', '5000.0000'),
      ]),
      working_capital: seccion('-2000.0000', [
        linea('1120', 'Clientes', '2000.0000', '-2000.0000'),
      ]),
      fx_effect_adjustment: '0.0000',
      total: '33000.0000',
    },
    investing_activities: seccion('-10000.0000', [
      linea('1210', 'Maquinaria', '10000.0000', '-10000.0000'),
    ]),
    financing_activities: seccion('50000.0000', [
      linea('3100', 'Capital social', '-50000.0000', '50000.0000'),
    ]),
    unclassified: seccion('0.0000', []),
    net_cash_flow: '73000.0000',
    fx_effect_on_cash: seccion('0.0000', []),
    net_change_in_cash: '73000.0000',
    non_cash_transactions: [],
    cash_accounts: [{ id: 'a1', code: '1110', name: 'Caja y Bancos' }],
    cash_basis: {
      criterion: 'rol', criterion_defined: true, untied: 'avisar', untied_defined: true,
      accounts: [{ id: 'a1', code: '1110', name: 'Caja y Bancos', via: 'rol' }],
    },
    self_check: {
      unclassified_total: '0.0000',
      candidates: [],
      closing_cash_movement: '0.0000',
      all_classified: true,
      ties: true,
      note: 'Every account that moved was classified into a section.',
    },
    ...over,
  };
}

function efectivo(over: Partial<MovimientoRealDeEfectivo> = {}): MovimientoRealDeEfectivo {
  return {
    criterio: 'rol',
    criterio_definido: true,
    cuentas: [{ account_id: 'a1', code: '1110', name: 'Caja y Bancos', via: 'rol' }],
    saldo_inicial: '100000.0000',
    saldo_final: '173000.0000',
    variacion: '73000.0000',
    ...over,
  };
}

// ---- arranque -------------------------------------------------------

function construir(): Command {
  resetDeclarations();
  const program = new Command('mnemosine');
  registerCashFlowCommand(program, {
    ...DEPS,
    shutdown: () => undefined,
    reportError: () => undefined,
  });
  return program;
}

const familia = (program: Command) =>
  program.commands.find((c) => c.name() === 'cashflow') as Command;

const hoja = (program: Command, nombre: string) =>
  familia(program).commands.find((c) => c.name() === nombre) as Command;

async function correr(argv: string[]) {
  resetDeclarations();
  let code: number | undefined;
  const errs: unknown[] = [];
  const program = new Command('mnemosine').exitOverride();
  registerCashFlowCommand(program, {
    ...DEPS,
    shutdown: (c: number) => {
      code = c;
    },
    reportError: (e: unknown) => {
      errs.push(e);
    },
  });

  let out = '';
  let err = '';
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    out += String(chunk);
    return true;
  });
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    err += String(chunk);
    return true;
  });
  try {
    await program.parseAsync(['node', 'mnemosine', ...argv]);
  } finally {
    outSpy.mockRestore();
    errSpy.mockRestore();
  }
  return { code, out, err, errs };
}

beforeEach(() => {
  vi.mocked(motor.getCashFlowStatement).mockReset();
  vi.mocked(amarre.movimientoRealDeEfectivo).mockReset();
  vi.mocked(motor.getCashFlowStatement).mockResolvedValue(estado());
  vi.mocked(amarre.movimientoRealDeEfectivo).mockResolvedValue(efectivo());
});

afterEach(() => {
  resetDeclarations();
});

// ============================================================
// LA SUPERFICIE
// ============================================================

describe('cashflow · flujo — la familia', () => {
  it('registra las DOS hojas de fase 1 del catálogo, con sus alias, y ninguna más', () => {
    const program = construir();
    expect(familia(program)).toBeDefined();
    expect(familia(program).aliases()).toContain('flujo');
    const hojas = Object.fromEntries(familia(program).commands.map((c) => [c.name(), c.aliases()]));
    expect(hojas.generate).toContain('generar');
    expect(hojas.reconcile).toContain('conciliar');
    // `category set`, `explain` y `check` son fases 2 y 3: aquí NO existen.
    // Un comando que existe y no hace lo que su fila promete es peor que su
    // ausencia — que es justo el defecto que esta familia vino a cerrar.
    expect(Object.keys(hojas).sort()).toEqual(['generate', 'reconcile']);
  });

  it('pasa la auditoría de consistencia del núcleo sin violaciones', () => {
    expect(auditProgram(construir())).toEqual([]);
  });

  it('las dos son lectura y abiertas al agente, como dice el catálogo (✓)', () => {
    const program = construir();
    for (const nombre of ['generate', 'reconcile']) {
      const r = riskOf(hoja(program, nombre));
      expect(r?.risk, nombre).toBe('lectura');
      expect(r?.agentAllowed, nombre).toBe(true);
    }
  });

  it('ninguna declara bandera de mutación: construir e informar no escriben nada', () => {
    const program = construir();
    for (const nombre of ['generate', 'reconcile']) {
      const largas = hoja(program, nombre).options.map((o) => o.long);
      for (const prohibida of ['--yes', '--force', '--dry-run', '--idempotency-key', '--live']) {
        expect(largas, `${nombre} ${prohibida}`).not.toContain(prohibida);
      }
    }
  });

  it('las dos llevan el grupo de salida COMPLETO, no --json suelto', () => {
    const program = construir();
    for (const nombre of ['generate', 'reconcile']) {
      const largas = hoja(program, nombre).options.map((o) => o.long);
      expect(largas, nombre).toEqual(
        expect.arrayContaining(['--format', '--json', '--fields', '--output', '--quiet'])
      );
    }
  });

  it('las dos llevan el grupo de contexto: la entidad se nombra, nunca se adivina a medias', () => {
    const program = construir();
    for (const nombre of ['generate', 'reconcile']) {
      const largas = hoja(program, nombre).options.map((o) => o.long);
      expect(largas, nombre).toEqual(expect.arrayContaining(['--entity', '--tenant', '--user']));
    }
  });

  it('generate lleva las cuatro banderas de su fila; reconcile las tres de la suya', () => {
    const program = construir();
    const gen = hoja(program, 'generate').options.map((o) => o.long);
    expect(gen).toEqual(expect.arrayContaining(['--method', '--period', '--gross', '--format']));
    const rec = hoja(program, 'reconcile').options.map((o) => o.long);
    expect(rec).toEqual(expect.arrayContaining(['--period', '--show-candidates', '--strict']));
  });

  it('`--strict` es de reconcile y NO de generate: el veredicto es de la hoja que verifica', () => {
    const program = construir();
    expect(hoja(program, 'generate').options.map((o) => o.long)).not.toContain('--strict');
  });

  it('las dos banderas nuevas quedan congeladas en el diccionario, sin forma corta', () => {
    // Sin esta entrada `--gross` reaparece la próxima sesión como --detail o
    // --expanded, que son OTRA promesa: enseñar más renglones no es dejar de
    // compensar entradas contra salidas.
    expect(FLAG_DICTIONARY).toHaveProperty('--gross', null);
    expect(FLAG_DICTIONARY).toHaveProperty('--show-candidates', null);
    // `--method` se reutiliza tal como estaba congelada en F06a: sin forma
    // corta, porque `-m` ya es el modelo de IA en este binario.
    expect(FLAG_DICTIONARY['--method']).toBeNull();
  });
});

// ============================================================
// LAS PIEZAS PURAS
// ============================================================

describe('metodoPedido — la traducción que impide que vuelva el defecto', () => {
  it('acepta las dos grafías del catálogo y las dos del panel', () => {
    expect(metodoPedido('indirect')).toBe('indirecto');
    expect(metodoPedido('indirecto')).toBe('indirecto');
    expect(metodoPedido('direct')).toBe('directo');
    expect(metodoPedido('directo')).toBe('directo');
    expect(metodoPedido('  DIRECT ')).toBe('directo');
  });

  it('sin bandera no impone nada: manda la política del panel', () => {
    expect(metodoPedido(undefined)).toBeUndefined();
  });

  it('un valor desconocido es error de USO, jamás un valor por omisión', () => {
    // Ésta es la prueba que cuida el defecto original: `comoMetodo` del motor
    // colapsa a «indirecto» todo lo que no sea 'directo', así que dejar pasar
    // la cadena cruda convertiría `--method direct` en indirecto en silencio.
    expect(() => metodoPedido('idirect')).toThrow(/must be one of/);
    try {
      metodoPedido('brutos');
    } catch (e) {
      expect((e as { exitCode: number }).exitCode).toBe(ExitCode.USAGE);
    }
  });
});

describe('rotuloDelMetodo — un estado que no declara su método no es un estado', () => {
  it('dice el método y de dónde salió cuando manda la política', () => {
    expect(rotuloDelMetodo(estado(), undefined)).toBe(
      'method: indirect (policy `flujo_efectivo_metodo` · indirecto)'
    );
  });

  it('dice que fue la bandera cuando la hubo', () => {
    expect(rotuloDelMetodo(estado(), 'indirecto')).toMatch(/--method/);
  });
});

describe('filasDelEstado — el documento, subtotales incluidos', () => {
  const filas = filasDelEstado(estado());
  const nombres = filas.map((f) => f.name);

  it('trae las tres secciones con su neto y el cambio total en efectivo', () => {
    expect(nombres).toContain('Net cash from operating activities');
    expect(nombres).toContain('Net cash from investing activities');
    expect(nombres).toContain('Net cash from financing activities');
    expect(nombres).toContain('Net change in cash');
  });

  it('los subtotales viajan EN BANDA, etiquetados por `line`', () => {
    const total = filas.find((f) => f.name === 'Net change in cash');
    expect(total?.line).toBe('total');
    expect(total?.amount).toBe('73000.0000');
    expect(filas.find((f) => f.code === '1290')?.line).toBe('account');
  });

  it('la utilidad neta es el primer renglón del método indirecto', () => {
    expect(filas[0]).toMatchObject({ name: 'Net income', amount: '30000.0000' });
  });

  it('sin cuentas huérfanas no imprime la sección `unclassified`', () => {
    expect(filas.some((f) => f.section === 'unclassified')).toBe(false);
  });

  it('con cuentas huérfanas las imprime CON NOMBRE, fuera del neto', () => {
    // El residuo se nombra, nunca se absorbe: es la mitad del arreglo.
    const con = filasDelEstado(
      estado({
        unclassified: seccion('-4000.0000', [linea('9999', 'Cuenta sin categoría', '4000.0000', '-4000.0000')]),
      })
    );
    const huerfana = con.find((f) => f.code === '9999');
    expect(huerfana).toMatchObject({ section: 'unclassified', amount: '-4000.0000' });
    // Y el neto publicado NO la incluye: sigue siendo el del motor.
    expect(con.find((f) => f.name === 'Net change in cash')?.amount).toBe('73000.0000');
  });
});

describe('MNE-001-873 · el efecto cambiario sobre el efectivo, en su renglón', () => {
  const withEffect = estado({
    operating_activities: { ...estado().operating_activities, fx_effect_adjustment: '-5000.0000', total: '28000.0000' },
    fx_effect_on_cash: seccion('5000.0000', [linea('1112', 'Banco en dólares', '5000.0000', '5000.0000')]),
    net_cash_flow: '68000.0000',
    net_change_in_cash: '73000.0000',
  });
  const rows = filasDelEstado(withEffect);
  const names = rows.map((f) => f.name);

  it('sale después de las tres actividades y antes del cambio neto, que lo suma', () => {
    const effect = rows.find((f) => f.name === 'Effect of exchange-rate changes on cash');
    expect(effect).toMatchObject({ section: 'fx_effect', line: 'total', amount: '5000.0000' });
    expect(names.indexOf('Effect of exchange-rate changes on cash')).toBeGreaterThan(names.indexOf('Net cash from financing activities'));
    expect(names.indexOf('Effect of exchange-rate changes on cash')).toBeLessThan(names.indexOf('Net change in cash'));
    expect(rows.find((f) => f.name === 'Net change in cash')?.amount).toBe('73000.0000');
    expect(rows.find((f) => f.code === '1112')).toMatchObject({ section: 'fx_effect', amount: '5000.0000' });
  });

  it('la operación lo descuenta de la utilidad en un renglón con nombre', () => {
    const adjustment = rows.find((f) => f.name === 'Exchange-rate effect on cash, presented after the three activities');
    expect(adjustment).toMatchObject({ section: 'operating', amount: '-5000.0000' });
  });

  it('sin efecto no imprime ninguno de los dos renglones', () => {
    const without = filasDelEstado(estado()).map((f) => f.section);
    expect(without).not.toContain('fx_effect');
    expect(filasDelEstado(estado()).some((f) => f.line === 'adjustment')).toBe(false);
  });
});

describe('el amarre visible', () => {
  it('inicio, movimiento y final salen como filas, no como una nota', () => {
    const filas = filasDelAmarre(estado(), efectivo());
    expect(filas.map((f) => f.amount)).toEqual([
      '100000.0000',
      '73000.0000',
      '173000.0000',
      '0.0000',
    ]);
    expect(filas.every((f) => f.section === 'cash')).toBe(true);
  });

  it('el residuo es derivado − real, el MISMO orden que `conciliarFlujoDeEfectivo`', () => {
    // Si las dos hojas restaran al revés, un lector vería el mismo descuadre
    // con el signo cambiado según qué comando corrió.
    expect(residuoDe(estado(), efectivo({ variacion: '8000.0000' }))).toBe('65000.0000');
    expect(residuoDe(estado({ net_cash_flow: '0.0000', net_change_in_cash: '0.0000' }), efectivo())).toBe('-73000.0000');
  });

  it('MNE-001-873 · el residuo cuenta el efecto cambiario: flujos + efecto − movimiento del mayor', () => {
    // 73 000 de flujos y 5 000 de revaluación del banco en dólares: el mayor
    // se movió 78 000, y el estado que los suma ata en cero.
    const withEffect = estado({ fx_effect_on_cash: seccion('5000.0000', []), net_change_in_cash: '78000.0000' });
    expect(residuoDe(withEffect, efectivo({ variacion: '78000.0000' }))).toBe('0.0000');
  });

  it('el saldo inicial y el final se imprimen aunque la política sea «silencio»', () => {
    const filas = filasDelAmarre(
      estado({ policies: { metodo: 'indirecto', cuentasDeEfectivo: 'rol', descuadre: 'silencio', sinClasificar: 'avisar' } }),
      efectivo()
    );
    expect(filas.filter((f) => f.line === 'tie')).toHaveLength(3);
  });
});

// ============================================================
// LA CONDUCTA
// ============================================================

describe('cashflow generate — la conducta', () => {
  it('encabeza con entidad, moneda, periodo y MÉTODO, y sale 0 cuando amarra', async () => {
    const r = await correr(['cashflow', 'generate', '--period', '2026-07']);
    expect(r.err).toMatch(/Statement of cash flows · Demo Corp MX · MXN · 2026-07-01 → 2026-07-31/);
    expect(r.err).toMatch(/method: indirect \(policy `flujo_efectivo_metodo`/);
    expect(r.err).toMatch(/Ties: the statement net equals the movement/);
    expect(r.code).toBe(ExitCode.OK);
  });

  it('el amarre sale en la tabla, con las cuatro cifras que el lector compara contra su banco', async () => {
    const r = await correr(['cashflow', 'generate', '--period', '2026-07', '--json']);
    const sobre = JSON.parse(r.out) as { rows: Array<Record<string, string>> };
    const tie = sobre.rows.filter((f) => f.section === 'cash');
    expect(tie.map((f) => f.line)).toEqual(['tie', 'tie', 'tie', 'residue']);
    expect(tie[0].amount).toBe('100000.0000');
    expect(tie[2].amount).toBe('173000.0000');
  });

  it('`--method direct` LLEGA al motor como «directo», no se convierte en indirecto en silencio', async () => {
    vi.mocked(motor.getCashFlowStatement).mockRejectedValueOnce(new Error('el directo no se construye'));
    await correr(['cashflow', 'generate', '--period', '2026-07', '--method', 'direct']);
    expect(vi.mocked(motor.getCashFlowStatement).mock.calls[0][1]).toMatchObject({
      metodo: 'directo',
    });
  });

  it('un `--method` desconocido es exit 2 y NO cuesta una conexión', async () => {
    const r = await correr(['cashflow', 'generate', '--period', '2026-07', '--method', 'bruto']);
    expect(r.code).toBe(ExitCode.USAGE);
    expect(vi.mocked(motor.getCashFlowStatement)).not.toHaveBeenCalled();
  });

  it('`--gross` se rehúsa diciendo qué falta, antes de tocar la base', async () => {
    const r = await correr(['cashflow', 'generate', '--period', '2026-07', '--gross']);
    expect(r.code).toBe(ExitCode.USAGE);
    expect(String((r.errs[0] as Error).message)).toMatch(/GROSS terms/);
    expect(vi.mocked(motor.getCashFlowStatement)).not.toHaveBeenCalled();
  });

  it('sin periodo se rehúsa en vez de inventar el mes en curso', async () => {
    const r = await correr(['cashflow', 'generate']);
    expect(r.code).toBe(ExitCode.USAGE);
    expect(String((r.errs[0] as Error).message)).toMatch(/movement between two dates/);
  });

  it('--since y --until sirven de rango cuando no hay periodo fiscal', async () => {
    const r = await correr([
      'cashflow', 'generate', '--since', '2026-07-01', '--until', '2026-07-31',
    ]);
    expect(r.code).toBe(ExitCode.OK);
    expect(vi.mocked(motor.getCashFlowStatement).mock.calls[0][1]).toMatchObject({
      startDate: '2026-07-01',
      endDate: '2026-07-31',
    });
  });

  it('--fields se lee TAMBIÉN en la salida por omisión', async () => {
    const r = await correr(['cashflow', 'generate', '--period', '2026-07', '--fields', 'name']);
    expect(r.out).toContain('Net change in cash');
    // La columna de importes no se pidió: una bandera aceptada y no leída es
    // una promesa incumplida.
    expect(r.out).not.toContain('73,000.00');
  });

  it('revela las operaciones de inversión y financiamiento que no movieron efectivo', async () => {
    vi.mocked(motor.getCashFlowStatement).mockResolvedValue(
      estado({
        non_cash_transactions: [
          {
            entry_id: 'je-9',
            entry_number: 'JE-0009',
            entry_date: '2026-07-14',
            description: 'Maquinaria a crédito',
            amount: '250000.0000',
            accounts: [],
          },
        ],
      })
    );
    const r = await correr(['cashflow', 'generate', '--period', '2026-07']);
    expect(r.err).toMatch(/non-cash investing\/financing transaction/);
    expect(r.err).toMatch(/JE-0009/);
    // Y no entra en el cuerpo del estado: no es un flujo.
    expect(r.out).not.toContain('250,000.00');
  });
});

describe('cashflow generate — el residuo y quién decide su gravedad', () => {
  const conResiduo = () => {
    vi.mocked(amarre.movimientoRealDeEfectivo).mockResolvedValue(
      efectivo({ saldo_final: '108000.0000', variacion: '8000.0000' })
    );
  };

  it('«avisar»: nombra el residuo por stderr, lo imprime en banda y sale 0', async () => {
    conResiduo();
    const r = await correr(['cashflow', 'generate', '--period', '2026-07', '--json']);
    expect(r.err).toMatch(/does not tie to cash/);
    expect(r.err).toMatch(/Residue of 65000\.0000/);
    const sobre = JSON.parse(r.out) as { rows: Array<Record<string, string>> };
    expect(sobre.rows.find((f) => f.line === 'residue')?.amount).toBe('65000.0000');
    expect(r.code).toBe(ExitCode.OK);
  });

  it('«bloquear»: el mismo residuo pasa a ser hallazgo y sale 4', async () => {
    conResiduo();
    vi.mocked(motor.getCashFlowStatement).mockResolvedValue(
      estado({ policies: { metodo: 'indirecto', cuentasDeEfectivo: 'rol', descuadre: 'bloquear', sinClasificar: 'avisar' } })
    );
    const r = await correr(['cashflow', 'generate', '--period', '2026-07']);
    expect(r.code).toBe(ExitCode.VALIDATION);
    expect(r.err).toMatch(/«bloquear»/);
  });

  it('«silencio» degrada a nota y LO DICE: apagar el aviso no es no haber medido', async () => {
    conResiduo();
    vi.mocked(motor.getCashFlowStatement).mockResolvedValue(
      estado({ policies: { metodo: 'indirecto', cuentasDeEfectivo: 'rol', descuadre: 'silencio', sinClasificar: 'avisar' } })
    );
    const r = await correr(['cashflow', 'generate', '--period', '2026-07', '--json']);
    expect(r.code).toBe(ExitCode.OK);
    expect(r.err).toMatch(/«silencio»/);
    // El residuo SIGUE en la tabla: la política gobierna la gravedad, no si
    // el lector puede ver contra qué se compara el estado.
    const sobre = JSON.parse(r.out) as { rows: Array<Record<string, string>> };
    expect(sobre.rows.find((f) => f.line === 'residue')?.amount).toBe('65000.0000');
  });

  // EL CASO QUE NO TENÍA VEREDICTO: residuo CERO y secciones sin clasificar.
  // La hoja imprimía «Ties: …» y salía 0, porque su única pregunta era si el
  // neto igualaba la variación del mayor — y la iguala. Un lector que mira la
  // última línea de stderr se llevaba «amarra» sobre un estado cuyos tres
  // subtotales están mal.
  it('residuo CERO con cuentas sin sección: avisa en vez de decir «Ties»', async () => {
    vi.mocked(motor.getCashFlowStatement).mockResolvedValue(
      estado({
        unclassified: seccion('0.0000', [
          linea('1295', 'Equipo importado', '5000.0000', '-5000.0000'),
          linea('2295', 'Crédito importado', '-5000.0000', '5000.0000'),
        ]),
        self_check: {
          unclassified_total: '0.0000',
          candidates: [],
          closing_cash_movement: '0.0000',
          all_classified: false,
          ties: true,
          note: '2 account(s) moved without falling into any section, and their amounts cancel out.',
        },
      })
    );
    const r = await correr(['cashflow', 'generate', '--period', '2026-07']);
    expect(r.err).not.toMatch(/Ties: the statement net equals/);
    expect(r.err).toMatch(/it is not classified/);
    expect(r.err).toMatch(/The subtotals above do not stand; the net does\./);
    // La advertencia sin --strict no cambia el código de salida —es la misma
    // convención que el residuo bajo «avisar»—: lo que cambia es que deja de
    // decirse una frase que no se midió.
    expect(r.code).toBe(checkExitCode({ blocking: 0, warning: 1 }));
  });
});

describe('las dos hojas no pueden publicar dos cifras del mismo periodo', () => {
  it('reconcile construye el estado con la MISMA función que generate', async () => {
    vi.mocked(amarre.conciliarFlujoDeEfectivo).mockResolvedValue({
      entity_id: 'ent-1',
      start_date: '2026-07-01',
      end_date: '2026-07-31',
      method: 'indirect',
      efectivo: efectivo(),
      residuo: { derivado: '73000.0000', real: '73000.0000', importe: '0.0000', cuadra: true },
      politica_descuadre: 'avisar',
      politica_descuadre_definida: true,
      trato: 'sin_residuo',
      aviso: null,
      hallazgos: { blocking: 0, warning: 0 },
    });
    const r = await correr(['cashflow', 'reconcile', '--period', '2026-07']);
    expect(r.code).toBe(ExitCode.OK);
    // El constructor inyectado es `getCashFlowStatement`: si `reconcile`
    // resolviera el estado por su cuenta habría dos estados de flujos, el que
    // se firma y el que se concilia.
    expect(vi.mocked(motor.getCashFlowStatement)).toHaveBeenCalledWith('ent-1', {
      startDate: '2026-07-01',
      endDate: '2026-07-31',
    });
  });
});

// ============================================================
// I8.1 · THE REPORT FAMILY SPEAKS BY KEY (MNE-001-218, #263)
//
// The ten Spanish strings of `cashflow` and `cashflow reconcile` come from the
// I8.1 block of the catalogue. One assertion per key in English, and the same
// residue in es-MX. The `concept` column follows the user's language in the
// table only: --json and csv always carry the English catalogue, so a script
// reads the same text under any locale (the amendment to decision 2 on #263).
// Figures by hand: a residue of 65 000, of which two suspects explain 50 000.
// ============================================================
function reconciliation(over: Partial<amarre.Conciliacion> = {}): amarre.Conciliacion {
  return {
    entity_id: 'ent-1',
    start_date: '2026-07-01',
    end_date: '2026-07-31',
    method: 'indirect',
    efectivo: efectivo(),
    residuo: { derivado: '73000.0000', real: '73000.0000', importe: '0.0000', cuadra: true },
    politica_descuadre: 'avisar',
    politica_descuadre_definida: true,
    trato: 'sin_residuo',
    aviso: null,
    hallazgos: { blocking: 0, warning: 0 },
    ...over,
  };
}

function suspect(n: number): amarre.Sospechoso {
  return {
    entry_number: `JE-00${n}`,
    entry_date: '2026-07-10',
    description: `Movement ${n}`,
    efecto_en_efectivo: '25000.0000',
    counterpart_code: '4100',
    counterpart_name: 'Sales',
    counterpart_type: 'revenue',
    categoria_probable: 'operacion',
    motivo: 'sin_reclamar',
  };
}

const RESIDUE = {
  efectivo: efectivo({ criterio_definido: false }),
  residuo: { derivado: '138000.0000', real: '73000.0000', importe: '65000.0000', cuadra: false },
  trato: 'nombrado' as const,
  aviso: [
    {
      key: 'report.cashflow_reconcile.notice.residue' as const,
      params: { derived: '138000.0000', ledger: '73000.0000', residue: '65000.0000' },
    },
    { key: 'report.cashflow_reconcile.notice.blocked' as const },
  ],
  hallazgos: { blocking: 0, warning: 1 },
  candidatos: [suspect(1), suspect(2)],
  cobertura: { explicado: '50000.0000', sin_explicar: '15000.0000' },
};

describe('I8.1 · cashflow reconcile speaks by key (en-US)', () => {
  it('a tie says so, names the cash accounts and labels the three contrast rows', async () => {
    vi.mocked(amarre.conciliarFlujoDeEfectivo).mockResolvedValue(reconciliation());
    const r = await correr(['cashflow', 'reconcile', '--period', '2026-07']);
    expect(r.err).toContain('Ties: the cash flow statement equals the actual movement of cash.');
    expect(r.err).toContain('Cash: 1110 (criterion "rol") · 100000.0000 → 173000.0000');
    expect(r.out).toContain('Cash flow statement, net (indirect method)');
    expect(r.out).toContain('Cash and banks, change in the ledger');
    expect(r.out).toContain('Residue (derived − actual)');
  });

  it('a residue lists its suspects, with the plural, the coverage and the default criterion', async () => {
    vi.mocked(amarre.conciliarFlujoDeEfectivo).mockResolvedValue(reconciliation(RESIDUE));
    const r = await correr(['cashflow', 'reconcile', '--period', '2026-07', '--show-candidates']);
    expect(r.err).toContain('2 suspects — this is a LIST OF SUSPECTS, not a verdict');
    // MNE-001-733: the notice comes from the service as keys, one after another.
    expect(r.err).toContain(
      'Residue of 65000.0000, not absorbed in any line. The policy `flujo_efectivo_descuadre` is "bloquear"'
    );
    expect(r.err).toContain(
      'They explain 50000.0000 of the residue 65000.0000; 15000.0000 remain that none of them explains.'
    );
    expect(r.err).toContain('(criterion "rol", by default)');
  });

  it('one suspect takes the singular', async () => {
    vi.mocked(amarre.conciliarFlujoDeEfectivo).mockResolvedValue(
      reconciliation({ ...RESIDUE, candidatos: [suspect(1)] })
    );
    const r = await correr(['cashflow', 'reconcile', '--period', '2026-07', '--show-candidates']);
    expect(r.err).toContain('1 suspect — this is a LIST OF SUSPECTS');
  });

  it('a residue with no suspects says where the residue is', async () => {
    vi.mocked(amarre.conciliarFlujoDeEfectivo).mockResolvedValue(
      reconciliation({ ...RESIDUE, candidatos: [], cobertura: undefined })
    );
    const r = await correr(['cashflow', 'reconcile', '--period', '2026-07', '--show-candidates']);
    expect(r.err).toContain(
      'No suspects to offer: every cash movement of the period falls in a section of the statement'
    );
  });
});

describe('I8.1 · cashflow reconcile in es-MX', () => {
  const argvOutside = process.argv;
  const localeOutside = process.env[LOCALE_ENV_VAR];
  beforeEach(() => {
    process.argv = ['node', 'vitest'];
    process.env[LOCALE_ENV_VAR] = 'es-MX';
  });
  afterEach(() => {
    process.argv = argvOutside;
    if (localeOutside === undefined) delete process.env[LOCALE_ENV_VAR];
    else process.env[LOCALE_ENV_VAR] = localeOutside;
  });

  it('the notes and the table speak Spanish', async () => {
    vi.mocked(amarre.conciliarFlujoDeEfectivo).mockResolvedValue(reconciliation(RESIDUE));
    const r = await correr(['cashflow', 'reconcile', '--period', '2026-07', '--show-candidates']);
    expect(r.err).toContain('2 sospechosos — es una LISTA DE SOSPECHOSOS, no un veredicto');
    expect(r.err).toContain(
      'Residuo de 65000.0000, sin absorber en ningún renglón. La política `flujo_efectivo_descuadre` está en «bloquear»'
    );
    expect(r.err).toContain('Explican 50000.0000 del residuo 65000.0000; quedan 15000.0000 que no explica ninguno.');
    expect(r.err).toContain('(criterio «rol», por omisión)');
    expect(r.out).toContain('Residuo (derivado − real)');
  });

  it('--json keeps the English concept while the table shows «Residuo (derivado − real)»', async () => {
    vi.mocked(amarre.conciliarFlujoDeEfectivo).mockResolvedValue(reconciliation(RESIDUE));
    const table = await correr(['cashflow', 'reconcile', '--period', '2026-07']);
    expect(table.out).toContain('Residuo (derivado − real)');
    const json = await correr(['cashflow', 'reconcile', '--period', '2026-07', '--json']);
    expect(json.out).toContain('Residue (derived − actual)');
    expect(json.out).toContain('Cash flow statement, net (indirect method)');
    expect(json.out).not.toContain('Residuo (derivado − real)');
    const csv = await correr(['cashflow', 'reconcile', '--period', '2026-07', '--format', 'csv']);
    expect(csv.out).toContain('Cash and banks, change in the ledger');
  });

  it('--gross refuses in Spanish', async () => {
    const r = await correr(['cashflow', 'generate', '--period', '2026-07', '--gross']);
    expect((r.errs[0] as CliError).localized('es')).toContain('BRUTOS');
  });
});

// ============================================================
// MNE-001-872 (#1067) · LA COLUMNA COMPARATIVA
// ============================================================

describe('cashflow generate --compare', () => {
  it('June beside July, each row with its compared amount and change, the tie included', async () => {
    vi.mocked(informes.comparedPeriodRange).mockResolvedValue({
      basis: 'prior-period', start_date: '2026-06-01', end_date: '2026-06-30', available: true,
    });
    const asked = estado().cash_basis;
    const compared = { ...asked, criterion: 'subtipo' as const };
    vi.mocked(motor.getCashFlowStatement)
      .mockResolvedValueOnce(estado({ cash_basis: asked }))
      .mockResolvedValueOnce(estado({ cash_basis: compared, net_income: '20000.0000', operating_activities: { ...estado().operating_activities, net_income: '20000.0000' } }));
    vi.mocked(amarre.movimientoRealDeEfectivo)
      .mockResolvedValueOnce(efectivo())
      .mockResolvedValueOnce(efectivo({ saldo_inicial: '90000.0000', saldo_final: '100000.0000', variacion: '10000.0000' }));
    const r = await correr(['cashflow', 'generate', '--period', '2026-07', '--compare', 'prior-period', '--json']);
    expect(vi.mocked(motor.getCashFlowStatement).mock.calls[1][1]).toEqual({ startDate: '2026-06-01', endDate: '2026-06-30', metodo: undefined });
    // Each tie measures the accounts of its own statement, and reads no panel (MNE-001-1301).
    expect(vi.mocked(amarre.movimientoRealDeEfectivo).mock.calls.map((c) => c[1])).toEqual([
      { startDate: '2026-07-01', endDate: '2026-07-31', basis: asked },
      { startDate: '2026-06-01', endDate: '2026-06-30', basis: compared },
    ]);
    const rows = (JSON.parse(r.out) as { rows: Array<Record<string, string>> }).rows;
    const byName = (name: string) => rows.find((x) => x.name === name)!;
    expect([byName('Net income').amount, byName('Net income').prior_amount, byName('Net income').change_amount]).toEqual([
      '30000.0000', '20000.0000', '10000.0000',
    ]);
    expect(byName('Cash and equivalents, opening balance').prior_amount).toBe('90000.0000');
    expect(r.err).toContain('Comparative column (prior-period): 2026-06-01 → 2026-06-30');
  });

  it('an unknown basis is refused before the engine runs', async () => {
    const r = await correr(['cashflow', 'generate', '--period', '2026-07', '--compare', 'ytd']);
    expect(r.code).toBe(2);
    expect(motor.getCashFlowStatement).not.toHaveBeenCalled();
  });

  it.each([
    [['generate', '--compare', 'prior-period']], [['reconcile']],
  ])('%s reads the statement and the movement of cash inside one snapshot', async (args) => {
    const at: boolean[] = [];
    const inside = <T>(value: T) => async () => { at.push(reads.inside); return value as never; };
    vi.mocked(informes.comparedPeriodRange).mockImplementation(inside({ basis: 'prior-period', start_date: '2026-06-01', end_date: '2026-06-30', available: true }));
    vi.mocked(motor.getCashFlowStatement).mockImplementation(inside(estado()));
    vi.mocked(amarre.movimientoRealDeEfectivo).mockImplementation(inside(efectivo()));
    vi.mocked(amarre.conciliarFlujoDeEfectivo).mockImplementation(inside(null));
    vi.mocked(withReadSnapshot).mockClear();
    await correr(['cashflow', ...args, '--period', '2026-07', '--json']).catch(() => undefined);
    expect(at).toEqual(Array(args[0] === 'generate' ? 5 : 2).fill(true));
    expect(withReadSnapshot).toHaveBeenCalledTimes(1);
  });
});
