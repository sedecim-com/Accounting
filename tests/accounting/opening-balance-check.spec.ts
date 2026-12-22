import { describe, it, expect } from 'vitest';
import {
  compareToSource,
  renderBalanceComparison,
  shapesFromRows,
  type AccountShape,
  type BalanceComparison,
} from '../../src/services/accounting/opening-balance-check.js';
import { t } from '../../src/i18n/index.js';
import type { BalanceFileRow } from '../../src/services/sat/anexo24/balance-reader.js';
import { MEMORANDUM_DOCTRINE } from '../../src/services/accounting/sat-agrupador-account-type.js';

// ============================================================
// O1 · EL COTEJO AL PESO
//
// El criterio de aceptación de la tarjeta, probado sin base de datos: dos
// listas de filas de balanza y la forma del árbol. Lo que aquí se fija es
// exactamente lo que la prueba de integración vuelve a exigir contra Postgres.
// ============================================================

/** The comparison as a surface under es-MX prints it (#1373: by key). */
const inSpanish = (c: BalanceComparison): string => renderBalanceComparison(c, (key, params) => t(key, params, 'es'));

let siguiente = 1;
const fila = (numCta: string, saldoFin: string, extra: Partial<BalanceFileRow> = {}): BalanceFileRow => ({
  fila: siguiente++,
  numCta,
  saldoIni: '0.00',
  debe: '0.00',
  haber: '0.00',
  saldoFin,
  ...extra,
});

const forma = (code: string, parentCode: string | null, natur: 'D' | 'A' = 'D'): AccountShape => ({
  code,
  parentCode,
  natur,
});

describe('shapesFromRows · la traducción de normal_balance', () => {
  it('credit es ACREEDORA y todo lo demás DEUDORA', () => {
    expect(
      shapesFromRows([
        { code: '100', parent_code: null, normal_balance: 'debit' },
        { code: '200', parent_code: null, normal_balance: 'credit' },
      ])
    ).toEqual([
      { code: '100', parentCode: null, natur: 'D' },
      { code: '200', parentCode: null, natur: 'A' },
    ]);
  });
});

describe('compareToSource · iguales al peso', () => {
  it('both sides declare the ledger account WITH its subaccounts (#323), so they match as is', () => {
    const shapes = [forma('1100', null), forma('1110', '1100'), forma('1120', '1100')];
    const origen = [fila('1100', '130.00'), fila('1110', '100.00'), fila('1120', '30.00')];
    const nuestra = [fila('1100', '130.00'), fila('1110', '100.00'), fila('1120', '30.00')];
    const c = compareToSource(origen, nuestra, shapes);
    expect(c.iguales).toBe(true);
    expect(c.comparadas).toBe(3);
    expect(inSpanish(c)).toContain('IGUALES AL PESO');
  });

  it('a ledger account of ours declared at zero is a real difference, not re-summed here', () => {
    // The pre-#323 balanza: the money in the leaves, the parent at zero.
    const c = compareToSource(
      [fila('1100', '130.00'), fila('1110', '100.00'), fila('1120', '30.00')],
      [fila('1100', '0.00'), fila('1110', '100.00'), fila('1120', '30.00')],
      [forma('1100', null), forma('1110', '1100'), forma('1120', '1100')]
    );
    expect(c.diferencias.map((d) => d.numCta)).toEqual(['1100']);
  });

  it('LA TRAMPA DEL SIGNO: la depreciación acumulada NO se suma, se resta', () => {
    // 1200 Activo fijo (deudora) con 1290 Depreciación acumulada (ACREEDORA)
    // debajo. El archivo declara las dos en POSITIVO, cada una en su
    // naturaleza. Agregar las cifras declaradas daría 1 000 + 200 = 1 200; el
    // activo fijo neto es 800. Sólo el eje del mayor da la respuesta buena.
    const shapes = [forma('1200', null, 'D'), forma('1210', '1200', 'D'), forma('1290', '1200', 'A')];
    const origen = [fila('1200', '800.00'), fila('1210', '1000.00'), fila('1290', '200.00')];
    const nuestra = [fila('1200', '800.00'), fila('1210', '1000.00'), fila('1290', '200.00')];
    expect(compareToSource(origen, nuestra, shapes).iguales).toBe(true);
  });

  it('un peso de diferencia se NOMBRA con la cuenta y el importe', () => {
    const shapes = [forma('1110', null)];
    const c = compareToSource([fila('1110', '100.00')], [fila('1110', '99.00')], shapes);
    expect(c.iguales).toBe(false);
    expect(c.diferencias).toEqual([
      { numCta: '1110', esperado: '100.0000', obtenido: '99.0000', diferencia: '-1.0000' },
    ]);
    expect(inSpanish(c)).toContain('el origen dice 100.0000 y aquí hay 99.0000');
  });

  it('la diferencia se imprime EN LA NATURALEZA de la cuenta, que es donde se busca', () => {
    // Acreedora: el origen declara 500 y aquí hay 400. En el eje del mayor eso
    // es −500 contra −400; en la balanza del contador es 500 contra 400.
    const c = compareToSource(
      [fila('2110', '500.00')],
      [fila('2110', '400.00')],
      [forma('2110', null, 'A')]
    );
    expect(c.diferencias[0]).toEqual({
      numCta: '2110',
      esperado: '500.0000',
      obtenido: '400.0000',
      diferencia: '-100.0000',
    });
  });

  it('una cuenta del origen que no existe en el plan sale como FALTANTE, no como diferencia', () => {
    const c = compareToSource([fila('9999', '10.00')], [], [forma('1110', null)]);
    expect(c.faltantes).toEqual(['9999']);
    expect(c.diferencias).toEqual([]);
    expect(c.comparadas).toBe(0);
    expect(c.iguales).toBe(false);
    expect(inSpanish(c)).toContain('no existe en el plan de cuentas');
  });

  it('dinero nuestro que el origen no declara NI BAJO UN PADRE SUYO sale como sobrante', () => {
    const shapes = [forma('1110', null), forma('7777', null)];
    const c = compareToSource([fila('1110', '10.00')], [fila('1110', '10.00'), fila('7777', '5.00')], shapes);
    expect(c.sobrantes).toEqual([{ numCta: '7777', importe: '5.0000' }]);
    expect(inSpanish(c)).toContain('7777');
  });

  it('una subcuenta nuestra que el origen no enumera NO es sobrante: cuenta dentro de su padre', () => {
    // El exportador entregó hasta el nivel 2. Nuestras subcuentas de nivel 3
    // no aparecen en el archivo y su dinero ya está dentro del agregado del
    // padre: enumerarlas sería llenar el informe de ecos.
    const shapes = [forma('1100', null), forma('1110', '1100'), forma('1110-01', '1110')];
    const c = compareToSource(
      [fila('1100', '10.00')],
      [fila('1100', '10.00'), fila('1110', '10.00'), fila('1110-01', '10.00')],
      shapes
    );
    expect(c.sobrantes).toEqual([]);
    expect(c.iguales).toBe(true);
  });

  it('una cuenta que el origen declara y que en nuestro mayor está EN CERO difiere por todo su importe', () => {
    // El caso del renglón que la carga se saltó: aquí no hay nada, y la
    // diferencia tiene que valer el saldo entero, no pasar por «igual a cero».
    const c = compareToSource([fila('1110', '250.00')], [], [forma('1110', null)]);
    expect(c.diferencias).toEqual([
      { numCta: '1110', esperado: '250.0000', obtenido: '0.0000', diferencia: '-250.0000' },
    ]);
  });

  it('el ascenso que llega a una raíz sin encontrar nada declarado termina', () => {
    // «X» cuelga de «Y», y «Y» es raíz y tampoco está declarada: el dinero de
    // X no está dentro de ningún agregado del origen, así que es sobrante.
    const c = compareToSource(
      [fila('1110', '1.00')],
      [fila('1110', '1.00'), fila('X', '4.00')],
      [forma('1110', null), forma('X', 'Y'), forma('Y', null)]
    );
    expect(c.sobrantes).toEqual([{ numCta: 'X', importe: '4.0000' }]);
  });

  it('un ciclo de padres tampoco cuelga el reparto de sobrantes', () => {
    // El mismo `parent_id` corregido a mano: aquí el ascenso busca un
    // antepasado declarado y podría dar vueltas para siempre.
    const c = compareToSource(
      [fila('1110', '1.00')],
      [fila('1110', '1.00'), fila('A', '3.00')],
      [forma('1110', null), forma('A', 'B'), forma('B', 'A')]
    );
    // B no lleva saldo propio, así que no es un sobrante: sólo A.
    expect(c.sobrantes.map((x) => x.numCta)).toEqual(['A']);
  });

  it('se puede cotejar otra columna: SaldoIni es la que cuadra a partir del segundo periodo', () => {
    const shapes = [forma('1110', null)];
    const origen = [fila('1110', '0.00', { saldoIni: '77.00' })];
    const nuestra = [fila('1110', '0.00', { saldoIni: '77.00' })];
    const c = compareToSource(origen, nuestra, shapes, 'SaldoIni');
    expect(c.columna).toBe('SaldoIni');
    expect(c.iguales).toBe(true);
  });

  it('Debe y Haber también se pueden cotejar, y se agregan igual', () => {
    const shapes = [forma('1100', null), forma('1110', '1100')];
    const origen = [fila('1100', '0.00', { debe: '5.00', haber: '2.00' })];
    const nuestra = [
      fila('1100', '0.00', { debe: '5.00', haber: '2.00' }),
      fila('1110', '0.00', { debe: '5.00', haber: '2.00' }),
    ];
    expect(compareToSource(origen, nuestra, shapes, 'Debe').iguales).toBe(true);
    expect(compareToSource(origen, nuestra, shapes, 'Haber').iguales).toBe(true);
  });

  it('…y CON UNA HIJA ACREEDORA, que es donde el movimiento NO lleva signo', () => {
    // ESTA ES LA PRUEBA QUE FALTABA, y su ausencia escondía un defecto: la de
    // arriba usa un árbol enteramente DEUDOR, donde la traducción al eje del
    // mayor multiplica por +1 y por tanto no puede fallar nunca.
    //
    // Un SALDO lleva la naturaleza dentro y hay que llevarlo al eje único del
    // mayor antes de sumarlo. Un CARGO no: el Debe de una cuenta de mayor es
    // la suma llana de los cargos de sus subcuentas, y un cargo sobre una
    // cuenta acreedora sigue siendo un cargo. Con «171 Depreciación» —Natur A—
    // colgando de «100 Activo», tratar el Debe como si fuera un saldo le
    // cambia el signo a la hija y el padre sale con la RESTA de los
    // movimientos: un descuadre inventado del doble del Debe de la
    // contracuenta, en el cotejo cuyo trabajo entero es no inventarlos.
    const shapes = [forma('100', null), forma('101', '100'), forma('171', '100', 'A')];
    const origen = [
      fila('100', '0.00', { debe: '1500.00', haber: '300.00' }),
      fila('101', '0.00', { debe: '1000.00', haber: '100.00' }),
      fila('171', '0.00', { debe: '500.00', haber: '200.00' }),
    ];
    // Nuestra balanza, como el origen, declara «100» con sus subcuentas.
    const nuestra = [
      fila('100', '0.00', { debe: '1500.00', haber: '300.00' }),
      fila('101', '0.00', { debe: '1000.00', haber: '100.00' }),
      fila('171', '0.00', { debe: '500.00', haber: '200.00' }),
    ];
    expect(compareToSource(origen, nuestra, shapes, 'Debe').diferencias).toEqual([]);
    expect(compareToSource(origen, nuestra, shapes, 'Haber').diferencias).toEqual([]);
  });

  it('una cuenta NUESTRA que el plan no conoce no envenena la comparación', () => {
    // `nuestra` puede traer una fila cuya cuenta no está en `shapes` si el
    // plan se leyó antes de crearla: se ignora en vez de contarse como cero.
    const c = compareToSource([fila('1110', '1.00')], [fila('1110', '1.00'), fila('ZZZ', '9.00')], [
      forma('1110', null),
    ]);
    expect(c.iguales).toBe(true);
  });
});

// MNE-001-019 · #219: memorandum accounts (8xx) do not migrate (owner, 2026-09-26),
// so the source declares them and our chart never has them. The check leaves
// them out of the footing BY NAME instead of calling them a missing account.
describe('compareToSource · memorandum accounts are excluded from the footing', () => {
  const shapes = [forma('1110', null), forma('3100', null, 'A')];
  const source = () => [
    fila('1110', '1000.00'),
    fila('3100', '1000.00'),
    fila('800', '250000.00'),
    fila('810', '250000.00'),
  ];
  const ours = () => [fila('1110', '1000.00'), fila('3100', '1000.00')];

  it('comes out equal to the penny and names each excluded account with the source figure', () => {
    const c = compareToSource(source(), ours(), shapes, 'SaldoFin', new Set(['800', '810']));
    expect(c.iguales).toBe(true);
    expect(c.faltantes).toEqual([]);
    expect(c.comparadas).toBe(2);
    expect(c.excluded).toEqual([
      { code: '800', amount: '250000.0000' },
      { code: '810', amount: '250000.0000' },
    ]);
    const text = inSpanish(c);
    expect(text).toContain('IGUALES AL PESO');
    expect(text).toContain('800: cuenta de orden, fuera del cuadre');
    expect(text).toContain(MEMORANDUM_DOCTRINE);
  });

  it('without the memorandum set the same source is a missing account, as before', () => {
    const c = compareToSource(source(), ours(), shapes, 'SaldoFin');
    expect(c.iguales).toBe(false);
    expect(c.faltantes).toEqual(['800', '810']);
    expect(c.excluded).toEqual([]);
  });

  it('an exclusion never hides a real difference elsewhere, and is named in the failing report too', () => {
    const c = compareToSource(
      source(),
      [fila('1110', '999.00'), fila('3100', '1000.00')],
      shapes,
      'SaldoFin',
      new Set(['800', '810'])
    );
    expect(c.iguales).toBe(false);
    expect(c.diferencias.map((d) => d.numCta)).toEqual(['1110']);
    expect(inSpanish(c)).toContain('810: cuenta de orden, fuera del cuadre');
  });

  it('money OUR ledger carries on an excluded code is a surplus: the source keeps it off the balance', () => {
    const c = compareToSource(
      source(),
      [...ours(), fila('800', '5.00')],
      [...shapes, forma('800', null)],
      'SaldoFin',
      new Set(['800', '810'])
    );
    expect(c.sobrantes).toEqual([{ numCta: '800', importe: '5.0000' }]);
    expect(c.iguales).toBe(false);
  });

  // WIT-01 (PR #415): an ancestor the source declares used to swallow it.
  it('money of ours on an excluded code surfaces even when a declared ancestor covers it', () => {
    const tree = [forma('P', null), forma('M', 'P')];
    const c = compareToSource(
      [fila('P', '100.00'), fila('M', '5.00')],
      [fila('P', '100.00'), fila('M', '5.00')],
      tree,
      'SaldoFin',
      new Set(['M'])
    );
    expect(c.iguales).toBe(false);
    expect(c.sobrantes).toEqual([{ numCta: 'M', importe: '5.0000' }]);
    expect(c.excluded).toEqual([{ code: 'M', amount: '5.0000' }]);
    expect(inSpanish(c)).toContain(
      'M: aquí lleva 5.0000 en una cuenta de orden, que no se migra'
    );
  });

  it('a non-excluded subaccount under a declared ancestor is still covered by it, as before', () => {
    const tree = [forma('P', null), forma('C', 'P')];
    const c = compareToSource(
      [fila('P', '100.00')],
      [fila('P', '100.00'), fila('C', '5.00')],
      tree,
      'SaldoFin',
      new Set(['M'])
    );
    expect(c.sobrantes).toEqual([]);
    expect(c.iguales).toBe(true);
  });
});

// MNE-001-483: a previous system's export may list only the accounts that
// carry a balance of their own. The load accepts it, so the check must tie.
describe('compareToSource · a source that declares only the accounts with a balance of their own', () => {
  const tree = [
    forma('1000', null),
    forma('1100', '1000'),
    forma('1110', '1100'),
    forma('1111', '1110'),
    forma('1120', '1100'),
    forma('1140', '1100'),
    forma('2000', null, 'A'),
    forma('2100', '2000', 'A'),
    forma('2110', '2100', 'A'),
    forma('3000', null, 'A'),
    forma('3100', '3000', 'A'),
  ];
  const leaves = () => [
    fila('1111', '100000.00'),
    fila('1120', '3480.00'),
    fila('2110', '2320.00'),
    fila('3100', '101160.00'),
  ];
  /** Ours, rolled up the tree as both callers hand it over; `assets` is what 1100 and 1000 carry. */
  const ours = (assets = '103480.00') => [
    fila('1000', assets),
    fila('1100', assets),
    fila('1110', '100000.00'),
    fila('1111', '100000.00'),
    fila('1120', '3480.00'),
    fila('2000', '2320.00'),
    fila('2100', '2320.00'),
    fila('2110', '2320.00'),
    fila('3000', '101160.00'),
    fila('3100', '101160.00'),
  ];

  it('U1 · undeclared headers whose declared subaccounts carry all their money are not surplus', () => {
    const c = compareToSource(leaves(), ours(), tree);
    expect(c.sobrantes).toEqual([]);
    expect(c.iguales).toBe(true);
    expect(c.comparadas).toBe(4);
  });

  it('U2 · money on an undeclared leaf is surplus at the leaf, not at the headers above it', () => {
    const c = compareToSource(leaves(), [...ours('103530.00'), fila('1140', '50.00')], tree);
    expect(c.sobrantes).toEqual([{ numCta: '1140', importe: '50.0000' }]);
    expect(c.iguales).toBe(false);
  });

  it('U3 · money an undeclared header carries of its own is surplus at that header', () => {
    // 1100 holds 50.00 that none of its subaccounts carries.
    const c = compareToSource(leaves(), ours('103530.00'), tree);
    expect(c.sobrantes).toEqual([{ numCta: '1100', importe: '50.0000' }]);
  });

  it('U4 · two undeclared leaves that net to zero under an undeclared root are both listed', () => {
    const c = compareToSource(
      leaves(),
      [...ours(), fila('9000', '0.00'), fila('9100', '5.00'), fila('9200', '-5.00')],
      [...tree, forma('9000', null), forma('9100', '9000'), forma('9200', '9000')]
    );
    expect(c.sobrantes).toEqual([
      { numCta: '9100', importe: '5.0000' },
      { numCta: '9200', importe: '-5.0000' },
    ]);
  });

  it('U5 · a source that stops at level 2 covers what is below it and ties what is above', () => {
    const c = compareToSource(
      [fila('1100', '103480.00'), fila('2100', '2320.00'), fila('3100', '101160.00')],
      ours(),
      tree
    );
    expect(c.sobrantes).toEqual([]);
    expect(c.iguales).toBe(true);
    expect(c.comparadas).toBe(3);
  });

  it('U6 · Debe and Haber, which are plain sums, tie against a leaves-only source too', () => {
    const moved = (code: string, debit: string, credit: string) =>
      fila(code, '0.00', { debe: debit, haber: credit });
    const source = [moved('1111', '700.00', '200.00'), moved('2110', '200.00', '700.00')];
    const rolled = [
      moved('1000', '700.00', '200.00'),
      moved('1100', '700.00', '200.00'),
      moved('1110', '700.00', '200.00'),
      moved('1111', '700.00', '200.00'),
      moved('2000', '200.00', '700.00'),
      moved('2100', '200.00', '700.00'),
      moved('2110', '200.00', '700.00'),
    ];
    for (const column of ['Debe', 'Haber'] as const) {
      const c = compareToSource(source, rolled, tree, column);
      expect(c.sobrantes).toEqual([]);
      expect(c.iguales).toBe(true);
    }
  });
});
