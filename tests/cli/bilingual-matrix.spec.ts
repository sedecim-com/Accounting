import { describe, it, expect, beforeAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

// ============================================================
// BILINGUAL MATRIX — pins the language policy:
//   1. Every canonical command/subcommand name is ENGLISH.
//   2. The Spanish surface is COMPLETE: every command whose
//      English name differs in Spanish has a working alias.
//   3. The ENGLISH help text has no leftovers from the translation.
// Runs the real CLI (--help never touches the database).
// ============================================================

const CLI = path.join(process.cwd(), 'src/cli/mnemosine.ts');

// ============================================================
// TODA PANTALLA DE ESTA MATRIZ SE PIDE EN en-US (I7 · regla 6 del epic #141)
//
// Hasta I6 el binario tenía UN idioma y esta matriz podía no nombrarlo. I7
// (issue #149) pone el cromo de commander y la descripción de cada comando a
// rendirse POR CLAVE, de modo que el MISMO `--help` pueda imprimir «Usage:» o
// «Uso:» según el locale que resuelva `describeLocale` (src/i18n/locale.ts). Y
// las tres cosas que este archivo mide son de la FUENTE INGLESA: los nombres
// canónicos, sus alias, y que el catálogo inglés no arrastre restos de la
// traducción.
//
// LA BANDERA SÍ CAMBIA ESTAS PANTALLAS, y hay que decirlo porque este mismo
// comentario afirmaba lo contrario dos párrafos después de explicar que el
// binario ya imprime en dos idiomas. Medido hoy: `bank --help` con el entorno
// limpio y con `--locale en-US` difieren en diez renglones, empezando por
// «Uso:» contra «Usage:». Lo que NO cambia es el resultado de correr ESTA
// suite, y por otra razón: `vitest.config.ts` arranca con
// MNEMOSINE_LOCALE=en-US y el hijo hereda el entorno, así que los once bloques
// `it` de abajo pasan con la bandera y sin ella. Se pone igual, y el párrafo
// siguiente dice por qué depender de aquel renglón no basta.
//
// UNPINNED, THE LANGUAGE WOULD BE CHOSEN BY WHOEVER RUNS THE SUITE. The child
// inherits `process.env` (see the `env:` below), and the resolver's order is
// `--locale` > MNEMOSINE_LOCALE > MNEMOSINE_LANG > ~/.mnemosine/config.json >
// ./mnemosine.config.json > the entity's language > `DEFAULT_LOCALE`. Two
// rungs of that list are files on the contributor's machine.
//
// SE FIJA CON LA BANDERA, QUE ES EL ESCALÓN DE ARRIBA, Y NO CON LA VARIABLE.
// La variable YA está puesta: vitest.config.ts arranca la suite unitaria con
// MNEMOSINE_LOCALE=en-US, así que hoy —medido— estas pantallas ya salen en
// inglés sin tocar nada. Lo que la bandera añade no es color: es que el
// archivo deje de depender de un renglón que vive en otro fichero y que nadie
// relaciona con esta prueba. El día que alguien corra este spec con otra
// configuración, o quite aquel renglón, el último escalón del resolutor es
// es-MX (`DEFAULT_LOCALE`) y el bloque «help text is English» se pondría rojo
// contra un binario CORRECTO. Un instrumento que se pone rojo por una razón
// que no está escrita en él es el defecto que I6 dejó de deuda.
//
// LO QUE ESTA MATRIZ NO COMPRUEBA, dicho para que nadie lo suponga: la mitad
// ESPAÑOLA. Aquí no hay una sola aserción sobre `--locale es-MX`; quien la
// escriba tendrá que pedirla explícitamente, porque con esta constante toda
// pantalla que pase por `help()` es inglesa por construcción.
//
// VA PEGADA AL BINARIO, donde van las opciones de la raíz —la declara la RAÍZ
// (src/cli/mnemosine.ts), como `-T, --tenant`—. Medido: commander también la
// acepta DESPUÉS del subcomando, porque una opción de la raíz se reconoce en
// cualquier posición mientras no haya `enablePositionalOptions`. Se pone
// delante igual, que es donde el lector la busca y donde el catálogo la
// documenta.
// ============================================================
const IN_ENGLISH = ['--locale', 'en-US'] as const;

/**
 * ONE LIMIT FOR A SPAWNED HELP SCREEN, used by the spawn AND by the test around it.
 *
 * WIT-02, from the Witness review of #228. Every family case below spawns
 * `npx tsx mnemosine <family> --help`, and `execFileSync` already allowed that
 * 30 s — but vitest's default test timeout is 5 s, so the effective limit was
 * the smaller one and the 30 s were dead. Measured in the CI run that failed
 * (job 104059869646): all seventeen family cases took between 4 843 and
 * 5 058 ms, i.e. they sat on the 5 s edge, and whichever one the load pushed
 * over it failed (`period` that time). It was not a flaky behaviour; it was a
 * wrong limit. Tying both to this constant makes the bound explicit and the
 * same in the two places that enforce it.
 */
const SPAWN_TIMEOUT_MS = 30_000;

function help(...args: string[]): string {
  return execFileSync('npx', ['tsx', CLI, ...IN_ENGLISH, ...args, '--help'], {
    encoding: 'utf-8',
    timeout: SPAWN_TIMEOUT_MS,
    env: { ...process.env, NO_COLOR: '1' },
  });
}

/** canonical → Spanish alias ('' = same word in both languages). */
const TOP_LEVEL: Record<string, string> = {
  // A2: la familia de métricas del agente.
  ai: 'ia',
  // F01: el mayor como sustantivo de primera clase.
  ledger: 'mayor',
  entity: 'entidad',
  // MNE-001-085: the firm, created and listed without SQL.
  tenant: 'despacho',
  // MNE-001-086: the firm's logins, without a terminal.
  user: 'usuario',
  account: 'cuenta',
  entry: 'poliza',
  period: 'periodo',
  year: 'ejercicio',
  vendor: 'proveedor',
  bill: 'factura-proveedor',
  customer: 'cliente',
  invoice: 'factura',
  // El dinero que sale y el que entra. Los nombres los fija
  // docs/cli-command-catalog.md: 'payment create' y 'receipt record'.
  payment: 'pago',
  receipt: 'cobro',
  // F03: la otra mitad del ciclo de cobro y los controles de la cartera.
  'credit-note': 'nota-credito',
  // MNE-001-1000: the received credit note; CxP qualifies its alias (docs/cli-command-catalog.md).
  'vendor-credit': 'nota-credito-proveedor',
  ar: 'cxc',
  // F04: el gemelo de `ar` del lado del pasivo — cuadra el subdiario de
  // proveedores contra su cuenta de control y enseña los asientos manuales
  // posteados directo al control, que es con lo que se cierra CxP.
  ap: 'cxp',
  // F05a: la tesorería. `bank` es el sustantivo raíz; `account` y `statement`
  // son calificadores suyos, no sustantivos de primer nivel.
  bank: 'banco',
  // F06a: el activo y su corrida. Dos familias y no una: `asset` es el
  // maestro, `depreciation` es el ACTO mensual — igual que `bank` no absorbe
  // a `reconciliation` genérica.
  asset: 'activo',
  depreciation: 'depreciacion',
  // MNE-001-1204 (#1464): the inventory family; `item` qualifies it, as `account` qualifies `bank`.
  inventory: 'inventario',
  // F06c: el lote que F01 dejaba en un staging sin salida.
  batch: 'lote',
  // F06b: la lectura del cierre. `closing` es el proceso; `close` (que ya
  // existía) es el acto. El alias compuesto viene del catálogo.
  closing: 'cierre-proceso',
  // G4b: las suscripciones de SALIDA. `webhooks`·`ganchos` es la familia de
  // ENTRADA y son tablas distintas: un solo sustantivo para las dos cosas
  // sería el defecto de nombre que esta casa lleva un mes cazando.
  subscription: 'suscripcion',
  // G3: el rastro que responde «quién cambió qué». `auditoria` sin tilde,
  // como el resto del vocabulario español del binario.
  audit: 'auditoria',
  // G1b: el estado de flujos. `cashflow` es UNA palabra en inglés y su alias
  // español es `flujo` a secas — «efectivo» no se repite porque en español el
  // flujo contable ya es de efectivo; el catálogo lo fijó así.
  cashflow: 'flujo',
  // MNE-001-871: the catalogue's own spelling, `statement equity show` · `estado-financiero capital ver`.
  statement: 'estado-financiero',
  // MNE-001-874: the catalogue's own spelling, `tie-out check` · `amarre verificar`.
  'tie-out': 'amarre',
  // F07b: la contabilidad electrónica del Anexo 24. El alias no se abrevia:
  // «contabilidad-electronica» es como la nombra la ley y como la busca quien
  // la necesita.
  'e-accounting': 'contabilidad-electronica',
  // D1a: el gasto que cubre periodos futuros. El alias es «pago-anticipado»
  // y no «anticipo»: un anticipo A PROVEEDOR (1150) es otra cosa —dinero que
  // sale antes de recibir— y confundirlos en la terminal sería confundirlos
  // en los libros.
  prepaid: 'pago-anticipado',
  // MNE-001-299: the revenue side of the same register. «ingreso-diferido» names the
  // contract liability by what it becomes, not «anticipo», which is 2150's.
  'deferred-revenue': 'ingreso-diferido',
  // D1: el devengo de prestaciones. `payroll`·`nomina` es la familia y
  // `accrue`·`devengar` su acto — no `provision`, que el registro de comandos
  // adjudicó a fiscal-us (la provisión del impuesto corporativo) en su
  // dictamen 39, y no `benefit`, que ya nombra los PLANES de prestaciones.
  payroll: 'nomina',
  // MNE-001-068: the run of a pay period, with the catalog's noun.
  'pay-run': 'corrida',
  // MNE-001-403 (#587), MNE-001-404 (#613): the calendar the run needs, with the catalog's nouns.
  'pay-schedule': 'calendario-nomina',
  'pay-period': 'periodo-nomina',
  // MNE-001-018: the Anexo 24 migration, with the catalog's own nouns.
  chart: 'catalogo',
  'opening-balance': 'saldo-inicial',
  // R4: el tipo de cambio como sustantivo raíz. `fx` no se traduce a
  // «divisa»: el catálogo fijó `cambio`, que es como el despacho lo dice.
  fx: 'cambio',
  // S3: la vía de recuperación que el propio esquema nombra.
  backup: 'respaldo',
  report: 'reporte',
  entities: 'entidades', // deprecated alias of `entity list`; kept working per R9

  providers: 'proveedores',
  ask: 'pregunta',
  chat: '',
  sessions: 'sesiones',
  drafts: 'borradores',
  review: 'revisar',
  ingest: 'ingesta',
  lang: 'idioma',
  onboard: 'alta',
  // S0.6: familias partidas. El alias español pasa a singular (catálogo);
  // `envios`/`questions`/`dudas` siguen vivos como aliases de compatibilidad.
  outbox: 'envio',
  question: 'duda',
  sat: '',
  // F07c: la DIOT no se traduce, como sat y cfdi: es el nombre del trámite.
  diot: '',
  // MNE-001-060: the filing family (catalog §5.21); its Spanish alias is the registry's.
  filing: 'declaracion',
  // #1321: the obligations of a month (catalog §5.21, REGISTRY).
  obligation: 'obligacion',
  // MNE-001-1264: the clients of the firm (registry §2.1).
  portfolio: 'cartera',
  // #1456: the drafts for review, by id (catalog, agent governance).
  draft: 'borrador',
  // MNE-001-457: the annual return's family (catalog §5.21, registry :262).
  annual: 'anual',
  // MNE-001-298: PTU is the abbreviation in both languages (registry R2), as isn.
  ptu: '',
  // isr is the name of the Mexican income tax in both languages.
  isr: '',
  // MNE-001-982: the W-2, the same abbreviation in both languages (registry R2).
  w2: '',
  // MNE-001-328: the figures of the law with their validity and source.
  'legal-parameter': 'parametro-legal',
  // MNE-001-306: the INPC keeps its abbreviation in both languages (registry R2).
  inpc: '',
  // F08a: el ISN tampoco — es la sigla del impuesto, igual en los dos idiomas.
  isn: '',
  'tax-deposit': 'entero',
  // F08: la retención judicial. `embargo` es el alias que
  // docs/cli-command-registry.md ya adjudicó a este sustantivo, y la familia
  // es una sola: `pension-alimenticia` NO se registra — el tipo se guarda por
  // `garnishment record --type`, y hoy el escritor lo rechaza porque el motor
  // no corre para México.
  garnishment: 'embargo',
  // MNE-001-066: the payroll roll.
  employee: 'empleado',
  // MNE-001-070: the paycheck, and the IMSS family (the same word in both languages).
  payslip: 'recibo',
  imss: '',
  // F02: cfdi es la misma palabra en los dos idiomas, como sat.
  cfdi: '',
  rep: '',
  pending: 'pendientes',
  login: 'entrar',
  logout: 'salir',
  whoami: 'quien',
  doctor: '',
  memory: 'memoria',
  'prompt-size': 'tamano-prompt',
  init: 'configurar',
  close: 'cierre',
  compact: 'compactar',
  approvals: 'aprobaciones',
  usage: 'uso',
  status: 'estado',
  jobs: 'tareas',
  skills: 'habilidades',
  webhooks: 'ganchos',
  // El guion de completado del shell. `completion` ya estaba reservado en
  // OBJECTLESS_COMMANDS y no existía; el alias lo fija el registro
  // (docs/cli-command-registry.md §2.12: `completion`·`completado`), no el
  // gusto de quien lo registra.
  completion: 'completado',
  // W0: the web gateway's family. `web` stays the same word in both languages
  // (`tablero` already names `dashboard` in the command registry); its leaf carries
  // the Spanish verb.
  web: '',
  // MNE-001-969: the vault of secrets (registry, §platform).
  vault: 'boveda',
  // MNE-001-975: the settings of the folder (registry: `config`·`configuracion`).
  config: 'configuracion',
};

const SUBCOMMANDS: Record<string, Record<string, string>> = {
  memory: { teach: 'enseña', correct: 'corrige', retire: 'retira', restore: 'restaura' },
  pending: { define: 'definir', dismiss: 'descartar', reopen: 'reabrir' },
  entity: { list: 'listar', show: 'ver', use: 'usar', create: 'crear', archive: 'archivar', unset: 'limpiar' },
  tenant: { list: 'listar', create: 'crear' },
  user: { list: 'listar', create: 'crear', archive: 'archivar' },
  // F01: deactivate se retiró a archive (R9; los nombres viejos quedan como
  // alias) y la familia ganó set/balance/role/map.
  account: {
    list: 'listar', show: 'ver', create: 'crear', edit: 'editar',
    archive: 'archivar', restore: 'restaurar', set: 'fijar',
    balance: 'saldo', role: 'rol', map: 'mapeo',
  },
  entry: { list: 'listar', show: 'ver', explain: 'explicar', create: 'crear', check: 'verificar', post: 'contabilizar', reverse: 'reversar', void: 'anular' },
  // F06b: la reapertura auditada del periodo cerrado gana su hoja.
  period: { list: 'listar', show: 'ver', open: 'abrir', reopen: 'reabrir' },
  year: { list: 'listar', show: 'ver', create: 'crear' },
  // MNE-001-664: `vendor tax set`, under the alias of `customer tax`.
  vendor: { list: 'listar', show: 'ver', create: 'crear', edit: 'editar', terms: 'terminos', tax: 'fiscal' },
  // MNE-001-947: `bill void`.
  bill: { list: 'listar', show: 'ver', create: 'crear', line: 'linea', approve: 'aprobar', void: 'anular' },
  customer: {
    list: 'listar', show: 'ver', create: 'crear', edit: 'editar',
    archive: 'archivar', restore: 'restaurar', tax: 'fiscal',
  },
  invoice: {
    list: 'listar', show: 'ver', create: 'crear', edit: 'editar', delete: 'eliminar',
    issue: 'emitir', void: 'anular', series: 'serie',
  },
  // F03: el cobro completo (su familia propia), la nota de crédito y los
  // controles de la cartera.
  receipt: {
    record: 'registrar', show: 'ver', list: 'listar',
    apply: 'aplicar', unapply: 'desaplicar', reverse: 'reversar', cause: 'causa',
  },
  // MNE-001-511: `cause` qualifies `receipt`, as `rate` qualifies `fx`.
  'receipt cause': { record: 'registrar' },
  'credit-note': { create: 'crear', show: 'ver', list: 'listar', issue: 'emitir', apply: 'aplicar', void: 'anular' },
  'vendor-credit': { unapply: 'desaplicar', refund: 'reembolso' },
  // MNE-001-1251: `refund` qualifies `vendor-credit`, as `cause` qualifies `receipt`.
  'vendor-credit refund': { record: 'registrar' },
  inventory: {
    item: 'articulo', opening: 'apertura', count: 'conteo', nrv: 'vnr', reconcile: 'conciliar',
    card: 'tarjeta', valuation: 'valuacion', 'cost-of-sales': 'costo-de-ventas',
  },
  'inventory card': { show: 'ver' },
  'inventory valuation': { show: 'ver' },
  'inventory cost-of-sales': { show: 'ver' },
  'inventory item': { create: 'crear', list: 'listar', show: 'ver' },
  'inventory opening': { record: 'registrar' },
  'inventory count': { record: 'registrar' },
  'inventory nrv': { record: 'registrar' },
  ar: { reconcile: 'conciliar', check: 'verificar' },
  ap: { reconcile: 'conciliar' },
  // R4: `rate` es calificador de `fx`, como `statement` lo es de `bank`.
  fx: { rate: 'tipo' },
  prepaid: { create: 'crear', list: 'listar', show: 'ver', run: 'ejecutar', cancel: 'cancelar' },
  'deferred-revenue': { create: 'crear', run: 'ejecutar', cancel: 'cancelar' },
  payroll: { accrue: 'devengar' },
  'pay-run': { create: 'crear', calculate: 'calcular', approve: 'aprobar' },
  'pay-schedule': { create: 'crear', list: 'listar' },
  'pay-period': { create: 'crear', list: 'listar' },
  chart: { import: 'importar' },
  'opening-balance': { import: 'importar', check: 'verificar' },
  'e-accounting': { catalog: 'catalogo', balance: 'balanza' },
  // F08a. `rate` es la tasa del impuesto y `list`/`set` sus dos actos; el
  // pasivo patronal vive aparte porque lleva IMSS e INFONAVIT además del ISN.
  isn: { rate: 'tasa', calculate: 'calcular' },
  'tax-deposit': { list: 'listar' },
  // F08. Las tres hojas de la orden judicial: darla de alta, ver la cascada
  // en el orden en que se cobra, y detener la retención.
  garnishment: { record: 'registrar', list: 'listar', archive: 'archivar' },
  // MNE-001-066: the payroll roll, one file per leaf.
  employee: { create: 'crear', show: 'ver', list: 'listar' },
  payslip: { list: 'listar', show: 'ver' },
  // MNE-001-070: nested one level down, `imss sua`; the path is split on spaces.
  'imss sua': { export: 'exportar' },
  // MNE-001-457: `annual figure record`, nested the same way.
  // MNE-001-300: `annual income-tax close`, beside it; MNE-001-884: `annual inventory close`.
  annual: { figure: 'cifra', 'income-tax': 'isr', inventory: 'inventario' },
  'annual figure': { record: 'registrar' },
  // MNE-001-850: the annual ISR workpaper (`show`) and its captured items (`record`), beside the close.
  'annual income-tax': { close: 'cerrar', record: 'registrar', show: 'ver' },
  'annual inventory': { close: 'cerrar' },
  // MNE-001-298: `ptu close`, the PTU of the year proposed at close; MNE-001-849: `ptu accrue`, its monthly twelfth;
  // MNE-001-943: `ptu run`, which pays it, and `ptu void`.
  ptu: { close: 'cerrar', accrue: 'devengar', run: 'ejecutar', void: 'anular' },
  // MNE-001-934: `isr annual-adjustment calculate`, the annual ISR of each worker.
  isr: { 'annual-adjustment': 'ajuste-anual' },
  'isr annual-adjustment': { calculate: 'calcular' },
  // MNE-001-328: `legal-parameter list|import`.
  'legal-parameter': { list: 'listar', import: 'importar' },
  // MNE-001-306: `inpc import|list|check`.
  inpc: { import: 'importar', list: 'listar', check: 'verificar' },
  // MNE-001-577: `filing record`, beside the workpaper group of MNE-001-060; MNE-001-629: `filing correct`.
  filing: { workpaper: 'papel-trabajo', record: 'registrar', correct: 'corregir' },
  // MNE-001-982: one worker's W-2, box by box; part 2, the W-3 against the four 941s.
  w2: { prepare: 'preparar', reconcile: 'conciliar' },
  // G1b: las dos hojas de fase 1 del catálogo.
  cashflow: { generate: 'generar', reconcile: 'conciliar' },
  // MNE-001-871: the statement of changes in equity.
  statement: { equity: 'capital' },
  // MNE-001-874: the ties between the statements.
  'tie-out': { check: 'verificar' },
  obligation: { list: 'listar' },
  draft: { list: 'listar', show: 'ver', explain: 'explicar', approve: 'aprobar', reject: 'rechazar' },
  subscription: { delivery: 'entrega' },
  // F05b: los tres sustantivos del cotejo. `match` es OBJETO aquí (el cotejo),
  // no acto: el verbo `cotejar` sigue reservado para `bank transaction match`.
  bank: {
    account: 'cuenta', statement: 'estado-cuenta',
    transaction: 'movimiento', 'book-item': 'partida-libros', match: 'cotejo',
    // F05c · la sesión. `conciliacion` es de la SESIÓN y `cotejo` del
    // emparejamiento de dos renglones: el registro los declara disjuntos, así
    // que los dos sustantivos conviven aquí sin compartir alias.
    reconciliation: 'conciliacion', 'reconciling-item': 'partida-conciliatoria',
    adjustment: 'ajuste',
    // F05d · los tres sustantivos de tesorería. `check` vive a profundidad 3 a
    // propósito: la palabra ya es el VERBO de `bank statement check`, y a nivel
    // raíz una de las dos dejaría de ser aprendible. Por eso su alias es el
    // sustantivo `cheque` y no el verbo `verificar`.
    fee: 'comision', interest: 'interes', check: 'cheque',
  },
  backup: { create: 'crear', list: 'listar', verify: 'comprobar', restore: 'restaurar' },
  report: { 'trial-balance': 'balanza', 'balance-sheet': 'balance', 'income-statement': 'resultados', 'general-ledger': 'mayor', 'aged-receivable': 'antiguedad-cobrar', 'aged-payable': 'antiguedad-pagar', view: 'vista' },
  outbox: { list: 'listar', run: 'ejecutar' },
  question: { list: 'listar', answer: 'responder' },
  // MNE-001-969: `key` qualifies `vault`; its two leaves act on the key file.
  vault: { key: 'llave' },
  config: { approve: 'aprobar' },
  'vault key': { create: 'crear', rotate: 'rotar' },
  web: { start: 'iniciar' },
};

const SAT_CRED: Record<string, string> = {
  add: 'agregar', status: 'estado', audit: 'auditoria', revoke: 'revocar',
};

// Leftovers the translation audit actually found — the realistic regressions.
const SPANISH_LEFTOVERS = [
  /Solo muestra/, /No interactivo/, /conversa con/, /salud del sistema/,
  /Nombre de la entidad/, /Proveedor de IA/, /\(opcional\)/, /Quedan cosas/,
  /Listo\. Prueba/, /túnel/,
];

let topHelp = '';
let memoryHelp = '';
let pendingHelp = '';
let satCredHelp = '';
let entityHelp = '';
let accountHelp = '';

beforeAll(() => {
  topHelp = help();
  memoryHelp = help('memory');
  pendingHelp = help('pending');
  satCredHelp = help('sat', 'cred');
  entityHelp = help('entity');
  accountHelp = help('account');
}, 120_000);

describe('canonical English names', () => {
  it('every top-level command in the help is a known English canonical', () => {
    // Rows look like "  drafts|borradores [options]  Description…"
    const names = [...topHelp.matchAll(/^ {2}([a-z][a-z0-9-]*)(?:\|| )/gm)]
      .map((m) => m[1])
      .filter((n) => n !== 'help');
    for (const name of names) {
      expect(Object.keys(TOP_LEVEL), `"${name}" is not in the canonical matrix`).toContain(name);
    }
  });

  it('no Spanish word survives as a canonical (aliases are the Spanish surface)', () => {
    const spanishNames = Object.values(TOP_LEVEL).filter(Boolean);
    for (const alias of spanishNames) {
      // The alias must appear AFTER a pipe, never as the row's first name.
      expect(topHelp).not.toMatch(new RegExp(`^ {2}${alias}[| ]`, 'm'));
    }
  });
});

describe('Spanish surface is complete', () => {
  it('every top-level command shows its Spanish alias in the help', () => {
    for (const [canonical, alias] of Object.entries(TOP_LEVEL)) {
      if (!alias) continue;
      expect(topHelp, `${canonical} is missing its alias ${alias}`)
        .toMatch(new RegExp(`^ {2}${canonical}\\|${alias}`, 'm'));
    }
  });

  it('memory subcommands are bilingual', () => {
    for (const [canonical, alias] of Object.entries(SUBCOMMANDS.memory)) {
      expect(memoryHelp).toMatch(new RegExp(`${canonical}\\|${alias}`));
    }
  });

  it('pending subcommands are bilingual', () => {
    for (const [canonical, alias] of Object.entries(SUBCOMMANDS.pending)) {
      expect(pendingHelp).toMatch(new RegExp(`${canonical}\\|${alias}`));
    }
  });

  it('entity subcommands are bilingual', () => {
    for (const [canonical, alias] of Object.entries(SUBCOMMANDS.entity)) {
      expect(entityHelp).toMatch(new RegExp(`${canonical}\\|${alias}`));
    }
  });

  it('account subcommands are bilingual', () => {
    for (const [canonical, alias] of Object.entries(SUBCOMMANDS.account)) {
      expect(accountHelp).toMatch(new RegExp(`${canonical}\\|${alias}`));
    }
  });

  // Every accounting family added on the kernel: one assertion, so a new family
  // only has to appear in SUBCOMMANDS to be held to the bilingual policy.
  it.each(['entry', 'draft', 'period', 'year', 'vendor', 'bill', 'customer', 'invoice', 'report', 'outbox', 'question', 'receipt', 'receipt cause', 'credit-note', 'vendor-credit', 'vendor-credit refund', 'inventory', 'inventory item', 'inventory opening', 'inventory count', 'inventory nrv', 'ar', 'backup', 'bank', 'prepaid', 'deferred-revenue', 'payroll', 'pay-run', 'pay-schedule', 'pay-period', 'garnishment', 'employee', 'payslip', 'imss sua', 'annual', 'annual inventory', 'annual figure', 'annual income-tax', 'ptu', 'isr', 'isr annual-adjustment', 'filing', 'w2', 'vault', 'vault key', 'config', 'web', 'tenant', 'user'])(
    '%s subcommands are bilingual',
    (family) => {
      const text = help(...family.split(' '));
      for (const [canonical, alias] of Object.entries(SUBCOMMANDS[family])) {
        expect(text, `${family} ${canonical} is missing its alias ${alias}`)
          .toMatch(new RegExp(`${canonical}\\|${alias}`));
      }
    },
    SPAWN_TIMEOUT_MS
  );

  it('sat cred subcommands are bilingual', () => {
    for (const [canonical, alias] of Object.entries(SAT_CRED)) {
      expect(satCredHelp).toMatch(new RegExp(`${canonical}\\|${alias}`));
    }
  });

  it('a Spanish alias resolves to the canonical command (deep path)', () => {
    // No pasa por `help()` porque el alias español va EN MEDIO de la ruta
    // (`memoria corrige`), no al final; `IN_ENGLISH` se repite aquí a mano por
    // la misma razón por la que se pone allí, y con más motivo: la aserción de
    // abajo espera literalmente «Usage:», que es cromo de commander y desde I7
    // sale como «Uso:» en cuanto el locale es es-MX. Sin la bandera esta línea
    // mediría el idioma del que ejecuta y no la resolución del alias, que es
    // lo único que la prueba dice comprobar.
    const out = execFileSync('npx', ['tsx', CLI, ...IN_ENGLISH, 'memoria', 'corrige', '--help'], {
      encoding: 'utf-8', timeout: SPAWN_TIMEOUT_MS, env: { ...process.env, NO_COLOR: '1' },
    });
    expect(out).toMatch(/Usage: mnemosine memory correct\|corrige/);
  }, SPAWN_TIMEOUT_MS);
});

// Las pantallas de este bloque vienen todas de `help()`, es decir con
// `--locale en-US`: lo que se afirma es que el CATÁLOGO INGLÉS está limpio, no
// que el binario hable inglés pase lo que pase. Desde I7 lo segundo sería
// falso —y debe serlo: con `--locale es-MX` estas mismas pantallas salen en
// español a propósito—.
describe('help text is English', () => {
  it('no translation leftovers in the English help screens', () => {
    for (const screen of [topHelp, memoryHelp, pendingHelp, satCredHelp]) {
      for (const leftover of SPANISH_LEFTOVERS) {
        expect(screen).not.toMatch(leftover);
      }
    }
  });

  it('flags use English names (the audit found --buscar/--todos/--nota/--tema)', () => {
    for (const screen of [topHelp, memoryHelp, pendingHelp, satCredHelp]) {
      expect(screen).not.toMatch(/--buscar|--todos|--nota|--tema\b|--min-confianza|--max-monto/);
    }
  });
});
