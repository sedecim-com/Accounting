import { describe, it, expect } from 'vitest';
import {
  CLOSE_CHECK_CODES,
  CLOSE_CHECK_ITEMS,
  severidadDeLineaSinPartida,
  severidadDelAgrupadorFaltante,
  casillaDelAgrupador,
  subledgerDeltaCheck,
  inventorySubledgerBox,
  severityOfMissingAccrual,
  prepaidAmortizedCheck,
  yearMonthsSealedBox,
  yearSealNeedsSealedMonths,
  nameUnsealed,
  severityOfMissingCloseStep,
  fxRevaluedBox,
  previousPeriodClosedBox,
  bankReconciledBox,
  benefitsAccruedBox,
} from '../../../src/services/accounting/period-close.js';
import {
  REMEDIO_DE,
  esCodigoDeCierre,
  explainCloseCheck,
} from '../../../src/services/accounting/close-explain.js';
import type { InventoryReconciliation } from '../../../src/services/inventory/reconcile.js';
import { ValidationError } from '../../../src/utils/errors.js';

// ============================================================
// F06b · EL REGISTRO DE CASILLAS — lo separable, sin base de datos.
//
// El contrato que estas pruebas congelan: cada casilla tiene un código
// kebab-case ESTABLE, una prosa y un remedio; `closing explain` valida el
// código ANTES de tocar la base; y la política de la línea de banco sin
// explicar sólo bloquea con su literal exacto.
// ============================================================

describe('el registro de códigos del cierre', () => {
  it('todo código es kebab-case: minúsculas, dígitos y guiones', () => {
    for (const codigo of CLOSE_CHECK_CODES) {
      expect(codigo, `"${codigo}" no es kebab-case`).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
    }
  });

  it('no hay códigos repetidos', () => {
    expect(new Set(CLOSE_CHECK_CODES).size).toBe(CLOSE_CHECK_CODES.length);
  });

  it('cada código tiene su prosa en CLOSE_CHECK_ITEMS', () => {
    for (const codigo of CLOSE_CHECK_CODES) {
      expect(CLOSE_CHECK_ITEMS[codigo], `${codigo} sin prosa`).toBeTruthy();
    }
  });

  it('las prosas históricas no cambian: hay pruebas y renders que las buscan', () => {
    // Los cinco textos que existían antes de F06b, literales.
    expect(CLOSE_CHECK_ITEMS['entries-posted']).toBe('All journal entries posted');
    expect(CLOSE_CHECK_ITEMS['bank-reconciled']).toBe('Bank reconciliations complete');
    expect(CLOSE_CHECK_ITEMS['invoices-reviewed']).toBe('All invoices reviewed');
    expect(CLOSE_CHECK_ITEMS['depreciation-posted']).toBe('Depreciation calculated and posted');
    expect(CLOSE_CHECK_ITEMS['trial-balance']).toBe('Trial balance balanced');
    expect(CLOSE_CHECK_ITEMS['rep-parked']).toBe('Parked payment receipts (REP) resolved');
    expect(CLOSE_CHECK_ITEMS['rep-missing']).toBe('Payments in period have their REP');
  });

  it('cada código tiene remedio, y el remedio es un comando de mnemosine', () => {
    for (const codigo of CLOSE_CHECK_CODES) {
      expect(REMEDIO_DE[codigo], `${codigo} sin remedio`).toMatch(/^mnemosine /);
    }
  });

  it('esCodigoDeCierre distingue el registro de lo inventado', () => {
    expect(esCodigoDeCierre('bank-lines-unexplained')).toBe(true);
    expect(esCodigoDeCierre('bank_lines_unexplained')).toBe(false);
    expect(esCodigoDeCierre('')).toBe(false);
  });
});

describe('severidadDeLineaSinPartida', () => {
  it("sólo el literal 'bloquear_cierre' bloquea", () => {
    expect(severidadDeLineaSinPartida('bloquear_cierre')).toBe('blocking');
  });

  it('las otras dos opciones del panel avisan', () => {
    expect(severidadDeLineaSinPartida('partida_conciliatoria')).toBe('warning');
    expect(severidadDeLineaSinPartida('suspenso')).toBe('warning');
  });

  it('un valor raro del panel no puede congelar el cierre: avisa', () => {
    expect(severidadDeLineaSinPartida('lo-que-sea')).toBe('warning');
    expect(severidadDeLineaSinPartida('')).toBe('warning');
    expect(severidadDeLineaSinPartida('BLOQUEAR_CIERRE')).toBe('warning');
  });
});

describe('explainCloseCheck valida ANTES de tocar la base', () => {
  it('un código desconocido es error de uso que lista los disponibles', async () => {
    await expect(explainCloseCheck('e-1', 'p-1', 'no-existe')).rejects.toThrow(ValidationError);
    await expect(explainCloseCheck('e-1', 'p-1', 'no-existe')).rejects.toThrow(
      /previous-period-closed/
    );
  });

  it('un límite ilegible también, con el valor que llegó', async () => {
    await expect(
      explainCloseCheck('e-1', 'p-1', 'entries-posted', { limit: 0 })
    ).rejects.toThrow(ValidationError);
    await expect(
      explainCloseCheck('e-1', 'p-1', 'entries-posted', { limit: 2.5 })
    ).rejects.toThrow(/2\.5/);
  });
});

// ============================================================
// F07a · LA CASILLA DEL AGRUPADOR — el juicio, sin base de datos.
//
// Mismo patrón que F06b: lo que se prueba renglón por renglón es CUÁNDO la
// casilla está completa, con qué peso y qué dice — no la consulta que la
// alimenta. La distinción que sostiene el caso de vacuidad: cero cuentas con
// movimiento no es cobertura completa, es que no había nada que mirar.
// ============================================================

/** Una cuenta cualquiera de las que salen sin agrupador. */
function hueco(code: string, name: string): { code: string; name: string } {
  return { code, name };
}

describe('severidadDelAgrupadorFaltante', () => {
  it("sólo el literal 'bloquear' bloquea", () => {
    expect(severidadDelAgrupadorFaltante('bloquear')).toBe('blocking');
  });

  it("el defecto del panel ('avisar') deja cerrar: los libros y la presentación son dos plazos", () => {
    expect(severidadDelAgrupadorFaltante('avisar')).toBe('warning');
  });

  it('un valor raro del panel no puede congelar el cierre de un despacho: avisa', () => {
    expect(severidadDelAgrupadorFaltante('lo-que-sea')).toBe('warning');
    expect(severidadDelAgrupadorFaltante('')).toBe('warning');
    expect(severidadDelAgrupadorFaltante('BLOQUEAR')).toBe('warning');
    expect(severidadDelAgrupadorFaltante('bloquear_cierre')).toBe('warning');
  });
});

describe('casillaDelAgrupador', () => {
  it('el código y la prosa son los del registro', () => {
    const c = casillaDelAgrupador({ poblacion: 3, huecos: [] }, 'avisar', '2026-01-31');
    expect(c.codigo).toBe('sat-agrupador-missing');
    expect(c.item).toBe(CLOSE_CHECK_ITEMS['sat-agrupador-missing']);
  });

  it('con cuentas movidas y todas mapeadas, la casilla está completa y sin detalle', () => {
    const c = casillaDelAgrupador({ poblacion: 7, huecos: [] }, 'avisar', '2026-01-31');
    expect(c.is_complete).toBe(true);
    expect(c.details).toBeUndefined();
  });

  it('VACUIDAD: sin una sola cuenta movida NO da verde, y confiesa por qué', () => {
    // El defecto que las casillas de banco y depreciación ya confesaron: cero
    // universo firmaba «revisado». Nada-que-revisar no es revisado-y-bien.
    const c = casillaDelAgrupador({ poblacion: 0, huecos: [] }, 'avisar', '2026-01-31');
    expect(c.is_complete).toBe(false);
    expect(c.details).toBe('0 cuentas con movimiento posteado hasta 2026-01-31: no se pudo comprobar');
  });

  it('la fecha del detalle de vacuidad es el CORTE del periodo, no el reloj', () => {
    const c = casillaDelAgrupador({ poblacion: 0, huecos: [] }, 'avisar', '2022-06-30');
    expect(c.details).toContain('2022-06-30');
  });

  it('los huecos se NOMBRAN: un conteo manda a buscar, una lista manda a mapear', () => {
    const c = casillaDelAgrupador(
      { poblacion: 5, huecos: [hueco('1120', 'Bancos'), hueco('5100', 'Gastos generales')] },
      'avisar',
      '2026-01-31'
    );
    expect(c.is_complete).toBe(false);
    expect(c.details).toBe(
      '2 de 5 cuenta(s) con movimiento sin agrupador: 1120 Bancos; 5100 Gastos generales'
    );
  });

  it('a partir de la sexta el detalle resume con «+N», sin perder la cuenta', () => {
    const huecos = ['1110', '1120', '1130', '2110', '5100', '6100', '7100'].map((c) =>
      hueco(c, `Cuenta ${c}`)
    );
    const c = casillaDelAgrupador({ poblacion: 40, huecos }, 'avisar', '2026-01-31');
    expect(c.details).toContain('7 de 40 cuenta(s)');
    expect(c.details).toContain('1110 Cuenta 1110');
    expect(c.details).toContain('5100 Cuenta 5100');
    expect(c.details).not.toContain('6100 Cuenta 6100');
    expect(c.details).toMatch(/\(\+2\)$/);
  });

  it("con el defecto del panel la casilla se pone en rojo y NO bloquea", () => {
    const c = casillaDelAgrupador(
      { poblacion: 5, huecos: [hueco('1120', 'Bancos')] },
      'avisar',
      '2026-01-31'
    );
    expect(c.is_complete).toBe(false);
    expect(c.severity).toBe('warning');
  });

  it("contestada 'bloquear', la misma casilla detiene el cierre", () => {
    const c = casillaDelAgrupador(
      { poblacion: 5, huecos: [hueco('1120', 'Bancos')] },
      'bloquear',
      '2026-01-31'
    );
    expect(c.severity).toBe('blocking');
  });

  it('completa, la casilla sigue publicando con qué peso vigila', () => {
    // El contrato de `severity` en una casilla completa: qué pasaría si dejara
    // de estarlo. `closing check` lo imprime también en verde.
    expect(casillaDelAgrupador({ poblacion: 9, huecos: [] }, 'bloquear', '2026-01-31').severity).toBe(
      'blocking'
    );
    expect(casillaDelAgrupador({ poblacion: 9, huecos: [] }, 'avisar', '2026-01-31').severity).toBe(
      'warning'
    );
  });
});

describe('el remedio de la casilla del agrupador', () => {
  it('manda al comando que escribe el mapeo, con su esquema', () => {
    expect(REMEDIO_DE['sat-agrupador-missing']).toContain('account map set');
    expect(REMEDIO_DE['sat-agrupador-missing']).toContain('--scheme sat-agrupador');
  });

  it('el código nuevo es del registro y `closing explain` lo acepta', () => {
    expect(esCodigoDeCierre('sat-agrupador-missing')).toBe(true);
    expect(CLOSE_CHECK_CODES).toContain('sat-agrupador-missing');
  });

  it('su prosa queda congelada como las demás: el código es el contrato, la prosa el rótulo', () => {
    expect(CLOSE_CHECK_ITEMS['sat-agrupador-missing']).toBe(
      'Accounts with movement have their SAT grouping code'
    );
  });
});

describe('inventorySubledgerBox (MNE-001-1214, #1464)', () => {
  const agrees: InventoryReconciliation = {
    as_of: '2026-03-31', applies: true,
    accounts: [{ account: '1140', name: 'Inventarios', control: '1650.00', subledger: '1650.00', difference: '0.00' }],
    control: '1650.00', subledger: '1650.00', difference: '0.00', balanced: true,
    causes: [], causes_omitted: 0, waiting: [], uncosted: [], stale_items: [],
  };
  const cause = (n: number) => ({ cause: 'entry' as const, account: '1140', reference: `JE-${n}`, date: '2026-03-25', amount: '5.00', description: null });
  const caseH: InventoryReconciliation = {
    ...agrees, accounts: [{ ...agrees.accounts[0], control: '1680.00', difference: '30.00' }],
    control: '1680.00', difference: '30.00', balanced: false, causes: [1, 2, 3, 4, 5, 6].map(cause),
  };

  it('both sides equal and nothing pending: green, no detail, and the weight of its key', () => {
    const c = inventorySubledgerBox(agrees, 'block');
    expect(c).toMatchObject({ codigo: 'inventory-subledger-delta', item: CLOSE_CHECK_ITEMS['inventory-subledger-delta'], is_complete: true, severity: 'blocking' });
    expect(c.details).toBeUndefined();
  });

  it('case H: 30.00 blocks by default and on any odd value, and warns on the literal warn', () => {
    expect([['block'], ['Warn'], ['']].map(([v]) => inventorySubledgerBox(caseH, v).severity)).toEqual(['blocking', 'blocking', 'blocking']);
    expect(inventorySubledgerBox(caseH, 'warn')).toMatchObject({ is_complete: false, severity: 'warning' });
    const { details } = inventorySubledgerBox(caseH, 'block');
    expect(details).toContain('1140: control 1680.00 vs subledger 1650.00 · delta 30.00 (inventory reconcile --as-of 2026-03-31 lists the causes)');
    expect(details).toContain('JE-5');
    expect(details).not.toContain('JE-6');
    expect(details).toContain('(+1)');
  });

  it('two accounts whose differences cancel are each named, and red', () => {
    const c = inventorySubledgerBox({
      ...agrees, balanced: false,
      accounts: [{ ...agrees.accounts[0], difference: '30.00' }, { ...agrees.accounts[0], account: '1141', difference: '-30.00' }],
    }, 'block');
    expect(c.is_complete).toBe(false);
    expect(c.details).toMatch(/1140: .*delta 30\.00; 1141: .*delta -30\.00/);
  });

  it('green still names the re-costing drafts, the uncosted sales and the items apart from their movements, and no other draft', () => {
    const c = inventorySubledgerBox({
      ...agrees,
      waiting: [
        { draft: 'd1', proposes: 'recost', item: 'SODA', date: '2026-04-01', amount: '40.00' },
        { draft: 'd2', proposes: 'count', item: 'CUP', date: '2026-03-31', amount: '11.00' },
      ],
      uncosted: [{ item: 'BARE', invoice: 'INV-7', date: '2026-03-10', quantity: '5.0000' }],
      stale_items: [{ item: 'OLD', quantity: '1', value: '2.00', movements_quantity: '1', movements_value: '1.00' }],
    }, 'block');
    expect(c.is_complete).toBe(true);
    expect(c.details).toBe(
      '1 re-costing draft(s) not reviewed: SODA 40.00 dated 2026-04-01 (mnemosine review); ' +
      '1 sale(s) with no cost yet: INV-7 BARE x 5.0000; 1 item(s) whose totals are not those of their movements: OLD'
    );
  });

  it('its remedy is the command that names the entries', () => {
    expect(esCodigoDeCierre('inventory-subledger-delta')).toBe(true);
    expect(REMEDIO_DE['inventory-subledger-delta']).toMatch(/^mnemosine inventory reconcile --as-of/);
  });
});

describe('subledgerDeltaCheck (MNE-001-035, #98)', () => {
  const agrees = { control: '1190000.00', subledger: '1190000.00', delta: '0.00', balanced: true };
  const gap = { control: '1240000.00', subledger: '1190000.00', delta: '50000.00', balanced: false };

  it('a subledger that agrees with its control is green, and still says it would block', () => {
    const c = subledgerDeltaCheck('ar-subledger-delta', agrees);
    expect(c).toMatchObject({ codigo: 'ar-subledger-delta', is_complete: true, severity: 'blocking' });
    expect(c.details).toBeUndefined();
  });

  it('a delta is a BLOCKING finding that names both sides and the command that lists the causes', () => {
    for (const [code, command] of [
      ['ar-subledger-delta', 'ar reconcile'],
      ['ap-subledger-delta', 'ap reconcile'],
    ] as const) {
      const c = subledgerDeltaCheck(code, gap);
      expect(c.is_complete).toBe(false);
      expect(c.severity).toBe('blocking');
      expect(c.item).toBe(CLOSE_CHECK_ITEMS[code]);
      expect(c.details).toBe(
        `control 1240000.00 vs subledger 1190000.00 · delta 50000.00 (${command} lists the causes)`
      );
    }
  });

  it('without a control account it warns instead of signing a vacuous green', () => {
    const c = subledgerDeltaCheck('ap-subledger-delta', null);
    expect(c.is_complete).toBe(false);
    expect(c.severity).toBe('warning');
    expect(c.details).toContain('role cxp');
  });

  it('both codes are in the registry, with a remedy that is a mnemosine command', () => {
    for (const code of ['ar-subledger-delta', 'ap-subledger-delta'] as const) {
      expect(esCodigoDeCierre(code)).toBe(true);
      expect(REMEDIO_DE[code]).toMatch(/^mnemosine a[rp] reconcile/);
    }
  });
});

describe('severityOfMissingAccrual (MNE-001-129, #128)', () => {
  it("only the literal 'bloquear' blocks", () => {
    expect(severityOfMissingAccrual('bloquear')).toBe('blocking');
  });

  it("the panel default 'avisar', and any odd value, warn: an odd value cannot freeze a close", () => {
    expect(severityOfMissingAccrual('avisar')).toBe('warning');
    expect(severityOfMissingAccrual('')).toBe('warning');
    expect(severityOfMissingAccrual('BLOQUEAR')).toBe('warning');
  });
});

describe('prepaidAmortizedCheck (MNE-001-129, #128)', () => {
  const pending = [{ id: 'p1', description: 'Fleet insurance', remaining_amount: '12000.0000' }];
  const review = (reaction: string, rows: typeof pending) => ({
    periodo: 'Enero 2026',
    reaccion: reaction,
    reaccionDefinida: true,
    pendientes: rows,
    nothingToPost: [],
    settledLater: [],
    bloquea: reaction === 'bloquear' && rows.length > 0,
    mensaje: rows.length > 0 ? 'x' : null,
  });

  it('a schedule not run under the default is a red box that only warns, and names the command', () => {
    const c = prepaidAmortizedCheck(review('avisar', pending));
    expect(c).toMatchObject({ codigo: 'prepaid-amortized', is_complete: false, severity: 'warning' });
    expect(c.item).toBe(CLOSE_CHECK_ITEMS['prepaid-amortized']);
    expect(c.details).toBe('1 prepaid schedule(s) not amortized in Enero 2026 (prepaid run)');
  });

  it("answered 'bloquear', the same box stops the close", () => {
    expect(prepaidAmortizedCheck(review('bloquear', pending)).severity).toBe('blocking');
  });

  it('with nothing pending the box is green and still says with what weight it watches', () => {
    const c = prepaidAmortizedCheck(review('bloquear', []));
    expect(c).toMatchObject({ is_complete: true, severity: 'blocking' });
    expect(c.details).toBeUndefined();
  });

  it('settled by a later date, the box is red and asks for no run, each case with its own way out (MNE-001-1433)', () => {
    const settled = (after: 'put_back' | 'cancelled' | 'reversed' | 'unproven') => ({ ...pending[0], id: after, after, entry: 'JE-9', entry_date: '2026-03-01' });
    const c = prepaidAmortizedCheck({
      ...review('bloquear', pending),
      settledLater: [settled('put_back'), settled('cancelled'), settled('reversed'), settled('unproven')],
    });
    expect(c).toMatchObject({ is_complete: false, severity: 'blocking' });
    expect(c.details).toBe(
      '1 prepaid schedule(s) not amortized in Enero 2026 (prepaid run); ' +
      '2 whose entry of Enero 2026 is held by a later date: Enero 2026 does not have it, and running the month again would count it twice. To have it in Enero 2026, reverse that later entry first (closing explain names it); ' +
      '1 reversed after Enero 2026, which still holds it: running the month again would post it there twice. If the month was right, reverse that later reversal, dated its reverse_on (closing explain names it); ' +
      '1 whose charge of Enero 2026 cannot be proven: the schedule does not record what the ledger holds, so no run posts it. Reverse the entry closing explain names, dated its reverse_on, and run the month again'
    );
  });

  it('the code is in the registry and its remedy is the prepaid run', () => {
    expect(esCodigoDeCierre('prepaid-amortized')).toBe(true);
    expect(REMEDIO_DE['prepaid-amortized']).toMatch(/^mnemosine prepaid run --period/);
  });
});

describe('yearMonthsSealedBox (MNE-001-661, #602)', () => {
  const december = { period_name: 'December 2025', status: 'soft_close' };
  const november = { period_name: 'November 2025', status: 'open' };

  it("only the literal 'accept_unsealed' lets a year be sealed over unsealed periods", () => {
    expect(yearSealNeedsSealedMonths('accept_unsealed')).toBe(false);
    expect(yearSealNeedsSealedMonths('require_hard_close')).toBe(true);
  });

  it('an odd panel value falls on the default: it never sweeps a year early', () => {
    expect(yearSealNeedsSealedMonths('')).toBe(true);
    expect(yearSealNeedsSealedMonths('ACCEPT_UNSEALED')).toBe(true);
    expect(yearSealNeedsSealedMonths('avisar')).toBe(true);
  });

  it('names each period with its status, in the order given', () => {
    expect(nameUnsealed([november, december])).toBe('November 2025 (open), December 2025 (soft_close)');
    expect(nameUnsealed([])).toBe('');
  });

  it('with every other period sealed the box is green, and at the seal it says it would block', () => {
    const box = yearMonthsSealedBox([], 'require_hard_close', 'soft_close');
    expect(box).toMatchObject({ codigo: 'year-months-sealed', is_complete: true, severity: 'blocking' });
    expect(box.item).toBe(CLOSE_CHECK_ITEMS['year-months-sealed']);
    expect(box.details).toBeUndefined();
  });

  it('under the default, at the seal, an unsealed period BLOCKS and is named with the policy', () => {
    const box = yearMonthsSealedBox([november, december], 'require_hard_close', 'soft_close');
    expect(box.is_complete).toBe(false);
    expect(box.severity).toBe('blocking');
    expect(box.details).toBe(
      'November 2025 (open), December 2025 (soft_close): not hard-closed. ' +
        'The fiscal year is not sealed over a period that still takes entries: hard-close each first, ' +
        'or answer the policy year_seal_with_unsealed_months'
    );
  });

  it('under the default, while the last period is still open, it only warns that the seal will be refused', () => {
    const box = yearMonthsSealedBox([december], 'require_hard_close', 'open');
    expect(box.is_complete).toBe(false);
    expect(box.severity).toBe('warning');
    expect(box.details).toBe(
      'December 2025 (soft_close): not hard-closed. ' +
        'The seal of the fiscal year will be refused until each is, or until the policy ' +
        'year_seal_with_unsealed_months accepts it'
    );
  });

  it('under accept_unsealed it warns in every state and says the firm accepts it', () => {
    for (const status of ['open', 'soft_close']) {
      const box = yearMonthsSealedBox([december], 'accept_unsealed', status);
      expect(box.is_complete).toBe(false);
      expect(box.severity).toBe('warning');
      expect(box.details).toBe(
        'December 2025 (soft_close): not hard-closed. ' +
          'The firm accepts sealing the fiscal year over them (policy year_seal_with_unsealed_months)'
      );
    }
  });

  it('the code is in the registry, with a remedy that names the hard close and the policy', () => {
    expect(esCodigoDeCierre('year-months-sealed')).toBe(true);
    expect(REMEDIO_DE['year-months-sealed']).toMatch(/^mnemosine close --period <period> --hard/);
    expect(REMEDIO_DE['year-months-sealed']).toContain('year_seal_with_unsealed_months');
  });
});

// ============================================================
// MNE-001-957 (#1068) · THE TWO STEPS `closing run` TAKES, AS BOXES.
//
// The case of the acceptance: USD 10,000.00 in the bank at 17.5000 (book
// 175,000.00) and October closing at 18.2000. Until `closing fx revalue`
// runs, fx-revalued is red; under the default it blocks.
// ============================================================

describe('MNE-001-957 · severityOfMissingCloseStep', () => {
  it("only the literal 'warn' warns; 'block' and any odd value block", () => {
    expect(severityOfMissingCloseStep('fx_revaluation_missing_at_close', 'warn')).toBe('warning');
    expect(severityOfMissingCloseStep('fx_revaluation_missing_at_close', 'block')).toBe('blocking');
    expect(severityOfMissingCloseStep('benefit_accrual_missing_at_close', 'avisar')).toBe('blocking');
    expect(severityOfMissingCloseStep('benefit_accrual_missing_at_close', '')).toBe('blocking');
  });
});

describe('MNE-001-957 · the fx-revalued box', () => {
  const usd = { accountCode: '1111', currency: 'USD', foreignBalance: '10000.0000', bookBalance: '175000.0000', rate: '18.2000' };

  it('nothing in a foreign currency, or a live run: green, and it says with what weight it watches', () => {
    expect(fxRevaluedBox([], 'block', '2026-10-31')).toEqual({
      codigo: 'fx-revalued',
      item: 'Foreign-currency balances revalued at the closing rate',
      is_complete: true,
      severity: 'blocking',
      details: undefined,
    });
  });

  it('a balance with no run is red under the default, named with its book value and closing rate', () => {
    const box = fxRevaluedBox([usd], 'block', '2026-10-31');
    expect(box.is_complete).toBe(false);
    expect(box.severity).toBe('blocking');
    expect(box.details).toBe(
      '1 foreign-currency balance(s) at 2026-10-31 with no revaluation run: ' +
        '1111 USD 10000.0000 (book 175000.0000, rate 18.2000) (closing fx revalue)'
    );
  });

  it('under warn it only warns; a missing rate is said; past five balances it sums up the rest', () => {
    expect(fxRevaluedBox([usd], 'warn', '2026-10-31').severity).toBe('warning');
    expect(fxRevaluedBox([{ ...usd, rate: null }], 'block', '2026-10-31').details).toContain('(book 175000.0000, no closing rate)');
    const seven = Array.from({ length: 7 }, (_, i) => ({ ...usd, accountCode: `11${i}` }));
    expect(fxRevaluedBox(seven, 'block', '2026-10-31').details).toMatch(/^7 foreign-currency .* 114 USD 10000\.0000 \(book 175000\.0000, rate 18\.2000\) \(\+2\) \(closing fx revalue\)$/);
  });

  it('the code is in the registry, with a remedy that names the run and the policy', () => {
    expect(esCodigoDeCierre('fx-revalued')).toBe(true);
    expect(REMEDIO_DE['fx-revalued']).toMatch(/^mnemosine closing fx revalue <period>/);
    expect(REMEDIO_DE['fx-revalued']).toContain('fx_revaluation_missing_at_close');
  });
});

describe('MNE-001-957 · the benefits-accrued box', () => {
  const october = { id: 'p10', inicio: new Date(2026, 9, 1), fin: new Date(2026, 9, 31), nombre: 'October 2026', numero: 10, tipo: 'regular', estado: 'open' };
  const plan = (rows: number, errors: string[] = []) => ({
    rows: Array.from({ length: rows }, () => ({}) as never),
    errors,
    total: rows > 0 ? '2972.6100' : '0.0000',
    periodo: october as never,
  });

  it('nothing to accrue (no worker, or all already accrued): green', () => {
    expect(benefitsAccruedBox(plan(0), 'block')).toMatchObject({
      codigo: 'benefits-accrued', item: 'Employee benefits accrued for the period', is_complete: true, severity: 'blocking', details: undefined,
    });
  });

  it('a worker still to accrue is red under the default, with the month and the amount', () => {
    const box = benefitsAccruedBox(plan(1), 'block');
    expect(box).toMatchObject({ is_complete: false, severity: 'blocking' });
    expect(box.details).toBe('1 employee(s) still to accrue in October 2026, 2972.6100 in all (payroll accrue)');
  });

  it('a record that stops the accrual is red too, and under warn both only warn', () => {
    const box = benefitsAccruedBox(plan(0, ['Trabajador E-1: sin salario']), 'warn');
    expect(box).toMatchObject({ is_complete: false, severity: 'warning' });
    expect(box.details).toBe('1 employee(s) whose record stops the accrual: Trabajador E-1: sin salario');
  });

  it('a firm that expenses the benefits when paid accrues nothing: green, and the box says why', () => {
    expect(benefitsAccruedBox(null, 'block')).toMatchObject({
      is_complete: true,
      details: 'the firm expenses these benefits when paid (benefit_payment_against_provision = expense_on_payment): nothing accrues',
    });
  });

  it('the code is in the registry, with a remedy that names payroll accrue and the policy', () => {
    expect(esCodigoDeCierre('benefits-accrued')).toBe(true);
    expect(REMEDIO_DE['benefits-accrued']).toMatch(/^mnemosine payroll accrue --period <YYYY-MM>/);
    expect(REMEDIO_DE['benefits-accrued']).toContain('benefit_accrual_missing_at_close');
  });
});

// MNE-001-950 (#1068). The two boxes whose weight was a fixed warning, now
// the panel's: block by default, warn on answer, and an entity with no bank
// account is never blocked.
describe('MNE-001-950 · the previous-period-closed box', () => {
  it('green when no earlier period is open, whatever the answer', () => {
    expect(previousPeriodClosedBox(undefined, 'block')).toMatchObject({
      codigo: 'previous-period-closed', is_complete: true, severity: 'blocking', details: undefined,
    });
  });

  it('red and blocking by default, naming the oldest earlier period open; a warning under warn', () => {
    const january = { period_name: 'January 2026', status: 'open' };
    expect(previousPeriodClosedBox(january, 'block')).toMatchObject({
      is_complete: false, severity: 'blocking', details: "January 2026 sigue 'open': cerrar fuera de orden deja huecos",
    });
    expect(previousPeriodClosedBox(january, 'warn').severity).toBe('warning');
    expect(previousPeriodClosedBox(january, 'bloquear').severity).toBe('blocking');
  });
});

describe('MNE-001-950 · the bank-reconciled box', () => {
  it('names each bank account no session covers, and blocks by default', () => {
    expect(bankReconciledBox(2, ['BBVA 0123'], 'block')).toMatchObject({
      codigo: 'bank-reconciled', is_complete: false, severity: 'blocking', details: '1 accounts not reconciled: BBVA 0123',
    });
    expect(bankReconciledBox(2, ['BBVA 0123'], 'warn').severity).toBe('warning');
    const seven = ['A', 'B', 'C', 'D', 'E', 'F', 'G'];
    expect(bankReconciledBox(7, seven, 'block').details).toBe('7 accounts not reconciled: A; B; C; D; E (+2)');
  });

  it('green when every account is covered', () => {
    expect(bankReconciledBox(2, [], 'block')).toMatchObject({ is_complete: true, details: undefined });
  });

  it('an entity with no bank account is not blocked under either answer: the box says it could not verify', () => {
    for (const answer of ['block', 'warn']) {
      expect(bankReconciledBox(0, [], answer)).toEqual({
        codigo: 'bank-reconciled', item: 'Bank reconciliations complete', is_complete: false, severity: 'warning',
        details: '0 cuentas bancarias registradas: no se pudo comprobar',
      });
    }
  });
});
