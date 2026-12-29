import * as readline from 'node:readline/promises';
import Decimal from 'decimal.js';
import { readdirSync } from 'node:fs';
import * as path from 'node:path';
import { stdin, stdout } from 'node:process';
import { InvalidArgumentError, type Command } from 'commander';
import { bootstrapTenant } from '../ai/context.js';
import { resolveReviewer } from '../ai/draft-service.js';
import { entityScope, tenantScope, type Scope } from '../database/scope.js';
import {
  CAMPOS_SENSIBLES,
  TIPOS_DE_CUENTA,
  createBankAccount,
  getBankAccount,
  listBankAccounts,
  setBankGlMapping,
  updateBankAccount,
  type BankAccountWarning,
  type FichaCuentaBancaria,
  type ParcheCuenta,
  type RenglonCuentaBancaria,
  type TipoDeCuenta,
} from '../services/banking/bank-account-service.js';
import {
  StatementHoldsNothingNewError,
  importarEstadoDeCuenta,
  listarEstadosDeCuenta,
  MAX_STATEMENTS_LISTED,
  obtenerEstadoDeCuenta,
  resolverCuentaBancaria,
  verificarEstadosDeCuenta,
  type LeerExtracto,
  type ResultadoImportacion,
  type ResumenEstadoDeCuenta,
} from '../services/banking/bank-statement-service.js';
import {
  STATEMENT_CHECK_NAMES,
  type HallazgoEstado,
} from '../services/banking/statement-checks.js';
import { FORMATOS_DEL_CATALOGO, leerExtracto } from '../services/banking/parsers/index.js';
import {
  CAMPOS_SIN_EXTRACTOR,
  DIRECCIONES,
  TIPOS_DE_MOVIMIENTO,
  exigirTipoDeMovimiento,
  listarMovimientos,
  MAX_TRANSACTIONS_LISTED,
  obtenerMovimiento,
  reclassifyTransaction,
  type CriterioImporte,
  type Direccion,
  type FichaMovimiento,
  type RenglonMovimiento,
} from '../services/banking/transactions.js';
import {
  listarPartidasDeLibros,
  type PartidaDeLibros,
} from '../services/banking/book-items.js';
import {
  MODOS_RESIDUAL,
  MOTIVOS_DESAPLICACION,
  aplicarCotejos,
  correrCotejo,
  crearGrupoDeCotejo,
  desaplicarCotejo,
  previsualizarCotejo,
  type AjusteDeGrupo,
  type ModoResidual,
  type MotivoDesaplicacion,
  type MovimientoPrevisto,
  type ReferenciaDeLibros,
  type ResultadoAplicacion,
  type TipoCotejable,
} from '../services/banking/match-service.js';
import type { LineCeiling } from '../services/banking/matching.js';
import {
  ESTADOS_DE_SESION,
  PASOS_DE_CORRIDA,
  abrirSesion,
  aprobarSesion,
  cerrarSesion,
  contabilizarSesion,
  correrConciliacion,
  estadoDeSesion,
  LIMITE_SESIONES,
  listarSesiones,
  type EstadoDeSesion,
  type EstadoDeSesionConciliacion,
  type PasoDeCorrida,
  type RenglonSesion,
  type ResultadoAprobacion,
  type ResultadoContabilizacion,
  type ResultadoCorridaGuiada,
  type ReopenResult,
  reopenSession,
} from '../services/banking/reconciliation-service.js';
import {
  conciliarCheque,
  contabilizarComisiones,
  contabilizarIntereses,
  recordCustomerChecksCashing,
  type CustomerCheckCashing,
  type MovimientoOmitido,
  type ResultadoDeCobroDeCheque,
  type ResultadoDeComisiones,
  type ResultadoDeIntereses,
  type TratamientoDeRetencion,
} from '../services/banking/treasury-posting.js';
import { getCustomerPayment } from '../services/payments/payment-service.js';
import {
  listarPartidas,
  type PartidaConciliatoria,
  asignarPartida,
  reclasificarPartida,
  ESCALAMIENTOS,
} from '../services/banking/reconciling-items.js';
import {
  ROLES_QUE_FALTAN,
  TIPOS_DE_AJUSTE,
  crearAjuste,
  type AjusteDeSesion,
  type TipoDeAjuste,
} from '../services/banking/reconciliation-adjustments.js';
import {
  TIPOS_DE_PARTIDA,
  type LadoConciliado,
  type TipoDePartida,
} from '../services/banking/reconciliation-math.js';
import { MATCHED_ENTITY_TYPES } from '../database/enums.js';
import { conLlave, hashDeCarga } from '../services/idempotency/idempotency-store.js';
import type { Palette } from './palette.js';
import {
  ExitCode,
  checkExitCode,
  declareRisk,
  exitCodeFor,
  gateMutation,
  render,
  requireExplicitEntity,
  resolveActiveEntity,
  usageError,
  withContext,
  withForce,
  withNote,
  withOutput,
  withSelection,
  withStrict,
  abortedByUser,
  describeCommand,
  optionByKey,
  argumentByKey,
  type ExitCodeValue,
  type Row,
} from './kernel/index.js';
import { confirmarConReintento, noEntendi, yesNoPrompt } from './kernel/confirmacion.js';
import { getLanguage, t } from '../i18n/index.js';
import { isRealCalendarDate } from '../utils/calendar-date.js';
import { AppError, textIn } from '../utils/errors.js';

// ============================================================
// mnemosine bank · banco
//
// Cinco objetos y diecisiete hojas. F05a trajo dos: la CUENTA como dato
// maestro y el ESTADO DE CUENTA como documento. F05b trae los otros tres, que
// son los dos lados del cotejo y el cotejo mismo — el MOVIMIENTO (lo que el
// banco dice), la PARTIDA DE LIBROS (lo que nosotros dijimos) y el COTEJO (la
// aseveración de que hablan del mismo dinero).
//
// Toda la aritmética, la frontera de entidad y el cifrado viven en
// `services/banking/`; aquí se decide lo que sólo la terminal puede decidir —
// qué se imprime, qué se pregunta y con qué código se sale.
//
// TRES DECISIONES QUE NO SON DE ESTILO.
//
// LA PRIMERA · `bank statement import` ES ESCRITURA Y EL AGENTE PUEDE
// LLAMARLA. Es la única fila de esta familia con IA ✓ sobre un verbo que
// escribe, y `declareRisk` sólo la admite con `draftOnly: true`. Aquí eso es
// LITERALMENTE cierto, no una concesión: el importador escribe `bank_statements`
// y `bank_transactions`, que son staging bancario —la afirmación de un tercero
// sobre nuestro dinero, esperando cotejo—, y NO EXISTE CAMINO desde este
// comando al mayor. Ni con --force, que no declara, ni con un formato
// distinto, ni con un archivo enorme: `journal_entries` se escribe en el cotejo
// y en la conciliación, que son otros verbos con otra aprobación. Es
// exactamente lo que la fila del catálogo promete en negritas
// («**no contabiliza nada en el mayor**»), y por eso el agente puede traer un
// extracto sin que nadie lo autorice: lo peor que puede hacer es dejar un
// documento que un humano tendrá que mirar.
//
// LA SEGUNDA · `--format` EN `import` ES EL FORMATO DEL ARCHIVO. En el resto
// del CLI `--format` es la forma de la SALIDA, y el diccionario la gobierna con
// esa grafía. El catálogo escribe `--format <ofx|qfx|mt940|…>` en la fila de
// import, y ahí nombra lo que entra. Las dos no caben en una hoja, así que
// import lee el archivo con `--format` y emite con `--json`, y su descripción
// lo dice para que nadie descubra la diferencia por un error. El núcleo exige
// `--format` de salida en las hojas `list`, y las tres `list` de esta familia
// lo llevan completo.
//
// LA TERCERA · LA RAMA DE SALIDA MIRA `--fields`. `withOutput` declara
// `--format` con valor por omisión `'table'`, así que `opts.format` nunca es
// indefinido y la condición `if (opts.format)` deja muerta la rama humana; se
// compara contra `'table'`, como en `ap reconcile`. Y la ficha de `show` —un
// texto escrito a mano, no una tabla— cede el paso a `render` en cuanto llega
// un `--fields`: una bandera declarada que sólo se lee en json es una promesa
// incumplida, y ya cazaron esa exacta mentira en `ap reconcile`.
//
// Y TRES MÁS, DE F05b.
//
// LA CUARTA · `preview` Y `run` SON DOS HOJAS Y NO UNA CON BANDERA. Hacen la
// misma pregunta al mismo motor con las mismas cuatro compuertas; la única
// diferencia es que una escribe. Podrían ser `bank match run --dry-run`, y
// entonces el permiso del agente dependería del valor de una bandera:
// imposible de decidir al registrar y de hacer cumplir en ningún sitio. Por
// eso están partidas, `declareRisk` las declara ✓ y ✗ por separado, y las
// banderas de compuerta se escriben IGUAL en las dos (`--min-confidence`,
// `--max-amount`, `--rules-only`) para que la mitad de lectura siga prediciendo
// lo que hará la de escritura. Es literalmente lo que dice el catálogo en su
// nota sobre la columna IA, y la razón por la que `bank match preview` es la
// única hoja de cotejo que un agente puede invocar.
//
// LA QUINTA · `--bank` Y `--book` DEL CATÁLOGO SE LLAMAN AQUÍ `--transaction`
// Y `--book-item`. La fila 1227 escribe `--bank <ids>` para el lado de banco de
// un grupo, pero `--bank` YA existe en esta familia y significa la institución
// (`bank account create --bank BBVA`). Una grafía con dos significados en el
// mismo binario es exactamente lo que el diccionario de banderas existe para
// impedir, así que los dos lados se nombran por el sustantivo de su hoja:
// `bank transaction list` y `bank book-item list`. Es la única desviación de
// nombre de este tramo y está dicha aquí para que se pueda revertir a
// propósito, no descubrir por un error.
//
// LA SEXTA · LA CONFIRMACIÓN NO SE SALTA POR VENIR DE UNA TUBERÍA. `apply
// --stdin` consume la entrada estándar, así que no queda por dónde preguntar:
// `ask` devuelve `false` sin TTY y el acto se aborta pidiendo `-y` por su
// nombre. La alternativa —dar por buena la confirmación cuando nadie puede
// contestarla— convertiría la ausencia de humano en el permiso de escribir.
//
// Y CINCO MÁS, DE F05c — el tramo del que habla el comentario más largo del
// módulo, el del endpoint retirado: `status = 'balanced'` sin haber restado
// nada, leído por `period-close.ts` como la evidencia de que el efectivo se
// verificó contra el banco.
//
// LA SÉPTIMA · NINGUNA HOJA DE ESTA FAMILIA IMPRIME
// `reconciliation_sessions.variance` COMO LA RESPUESTA. `status`, `close` y
// `generate` recalculan la aritmética viva y enseñan la columna aparte,
// etiquetada como CONGELADA. Y donde el servicio devuelve `null` —«nadie
// observó este lado»— aquí se imprime «sin observar» y nunca un cero: el cero
// por DEFAULT presentado como cuadre ES el defecto histórico, y colapsar los
// dos en la superficie lo reintroduciría después de que la 053 lo volviera
// imposible en el esquema. En `list`, esa misma distinción es un HUECO en la
// columna `variance` cuando `arithmetic_computed_at` es NULL.
//
// LA OCTAVA · `open` Y `adjustment create` SON ESCRITURA CON IA ✓, Y
// `declareRisk` sólo lo admite con `draftOnly`. En las dos es literalmente
// cierto y está escrito junto a su declaración: `open` crea un CONTENEDOR DE
// TRABAJO —la sesión nace `in_progress` con `arithmetic_computed_at` en NULL, y
// el CHECK `sesion_balanceada_con_aritmetica` de la 053 impide que llegue a
// `balanced` por esta puerta— y `adjustment create` escribe un BORRADOR de
// `ai_drafts` que espera a `mnemosine review`, con `journal_entry_id` en NULL
// hasta que F05d lo contabilice. Ninguna de las dos tiene camino al mayor por
// ninguna bandera, y un criterio del plan lo verifica contra el servicio.
//
// LA NOVENA · `adjustment create --account` SE LLAMA AQUÍ `--gl-account`. El
// catálogo escribe `--account` para la cuenta de CONTRAPARTIDA del asiento,
// pero `--account` YA significa la cuenta BANCARIA en cinco hojas de esta misma
// familia (`statement import`, `match run`, `match create`, `reconciliation
// list`, `reconciliation status`). Una grafía con dos significados dentro del
// mismo sustantivo es lo que el diccionario existe para impedir —es el mismo
// caso que `--bank` en F05b—, así que se usa la grafía que ya nombra una cuenta
// de mayor en este binario: `bank account create --gl-account`.
//
// LA DÉCIMA · `generate --format pdf|xlsx` NO EXISTE Y SE DICE. El proyecto no
// tiene dependencia de PDF ni de XLSX y no se le añade una para fingir un
// documento: se rechaza nombrando lo que sí hay —json para el expediente
// entero, md/csv/tsv para el estado en renglones, y la salida de texto que se
// imprime y se archiva—. Un PDF inventado con un `console.log` sería peor que
// no tenerlo, porque acabaría en un expediente de auditoría.
//
// LA UNDÉCIMA · `close` PREGUNTA ANTES DE FIRMAR, y `adjustment create` SALE
// 11. Lo primero porque la orden es corta —tres palabras y un id— y el efecto
// es una aseveración firmada que el tablero de cierre lee como evidencia: se
// enseña la aritmética completa y después se pregunta (`-y` la salta, y sin
// TTY se nombra `-y` en vez de dejar un «abortado» que parece un fallo). Lo
// segundo porque el contrato de salida reserva el 11 para «no falló: espera a
// una persona», y eso es exactamente lo que deja un ajuste: un borrador en la
// cola de revisión.
//
// Y CINCO MÁS, DE F05d — el ÚNICO tramo de esta familia que toca el mayor. Las
// veintisiete hojas anteriores construyeron el documento, el cotejo y la
// aritmética sin postear un solo asiento; las cinco de aquí firman la sesión y
// contabilizan lo que descubrió, y por eso las cinco son irreversible + IA ✗
// sin excepción. El par no depende del valor de ninguna bandera: `--dry-run` no
// convierte una hoja irreversible en una de lectura, porque el permiso del
// agente se decide al REGISTRAR y una bandera se decide al invocar.
//
// LA DUODÉCIMA · LAS CINCO ENSEÑAN EL ACTO **ENSAYADO** ANTES DE PREGUNTAR. No
// se describe de memoria lo que va a pasar: se corre el acto de verdad con
// `dryRun`, se imprime lo que devolvió y se pregunta sobre ESO. Describirlo a
// mano sería una segunda implementación del acto viviendo en la capa de
// presentación, y el día que las dos discrepen la que miente es la que el
// operador leyó antes de decir que sí. Cuesta un recorrido de más y compra que
// la pantalla y el libro no puedan contar cosas distintas — es el mismo
// argumento por el que `close` ya leía el estado antes de firmar, llevado hasta
// el final. Con `-y` no hay ensayo previo: nadie va a leer nada.
//
// LA DECIMOTERCERA · `--idempotency-key` SE HONRA, NO SE ANUNCIA. El núcleo la
// inyecta en toda hoja irreversible, y una bandera declarada que nadie lee es
// la mentira que este mismo archivo ya cazó en `ap reconcile`. Las cinco pasan
// por `conLlave`: la misma llave con la misma carga devuelve el resultado
// GRABADO sin volver a ejecutar, y con otra carga acusa reuso (salida 6). En
// ensayo no se graba nada — una llave consumida por un acto que no escribió
// dejaría el reintento de verdad contestando con el informe de un ensayo.
//
// LA DECIMOCUARTA · EL SUSTANTIVO `check` VIVE A PROFUNDIDAD 3 A PROPÓSITO. La
// palabra ya es un VERBO en la lista cerrada (`check`·`verificar`, que es
// `bank statement check`), así que no puede existir a nivel raíz sin que una de
// las dos deje de ser aprendible. Colgado de `bank`, `bank check reconcile` es
// inequívoco: el segundo token está en posición de objeto y el tercero en la de
// acto. Es lo que el catálogo dice en la nota de §5.13, y por eso `cheque` es
// el alias de un SUSTANTIVO aunque `check` como verbo se traduzca `verificar`.
//
// LA DECIMOQUINTA · `fee post` E `interest post` EXIGEN EL IMPUESTO, Y SON DOS
// GRAFÍAS. El servicio no admite un tratamiento fiscal por omisión, y hace
// bien: un 16% escrito en el código es una política contable disfrazada de
// número, aplicada a todos los cargos del periodo a la vez y sin que nadie la
// vea. Así que `--iva-rate` es OBLIGATORIA en la comisión y `--withheld` lo es
// en el interés, y no comparten grafía porque no nombran lo mismo — una es el
// IVA que el cargo trae dentro y la otra la retención de ISR que el banco ya se
// llevó. `0` es una respuesta legítima en las dos (comisión exenta, abono sin
// retención) y hay que teclearla: eso es lo que la convierte en una decisión.
// #1501 · The interest takes an AMOUNT, not a rate: the bank withholds the LIF
// rate on the capital (LISR art. 54) and states the tax on its CFDI, so a rate
// applied to the interest gave another figure. `--rate` stays declared only to
// be refused with that remedy.
// ============================================================

export interface BankCommandDeps {
  palette: Palette;
  shutdown: (code: number) => Promise<void> | void;
  reportError: (err: unknown) => void;
  home?: string;
  /** Costura de prueba: responde la confirmación de `bank account edit`. */
  confirm?: (question: string) => Promise<boolean>;
  /**
   * Costura de prueba: la entrada estándar de `bank match apply --stdin`.
   *
   * Existe porque la alternativa es que una prueba escriba en el stdin del
   * proceso de vitest, que es del corredor y no del caso.
   */
  readStdin?: () => Promise<string>;
}

interface CommonOpts {
  entity?: string;
  tenant?: string;
  user?: string;
  format?: string;
  json?: boolean;
  fields?: string | boolean;
  quiet?: boolean;
  output?: string;
  limit?: number;
  offset?: number;
  all?: boolean;
  status?: string[];
  strict?: boolean;
}

const FECHA_RE = /^\d{4}-\d{2}-\d{2}$/;
const IMPORTE_RE = /^-?\d+(\.\d+)?$/;

/**
 * Una bandera mal escrita es un error de USO (2), no una validación fallida del
 * dominio (4): un guion de cierre que confunde los dos trata un typo como si
 * los libros estuvieran mal. La comprobación de ida y vuelta rechaza los días
 * que no existen — JS acepta `2026-02-31` y lo desplaza al 3 de marzo.
 */
function exigirFecha(flag: string, valor: string): string {
  if (!FECHA_RE.test(valor) || !isRealCalendarDate(valor)) {
    throw usageError(t('bank.parse.date_invalid', { flag, value: valor }));
  }
  return valor;
}

/**
 * Un entero para Commander. Va como `InvalidArgumentError` y no como
 * `usageError` porque una coerción de opción corre DENTRO de `parseAsync`,
 * fuera del `try` del manejador: cualquier otra excepción escaparía del
 * envoltorio que traduce errores a códigos de salida y se vería como un
 * volcado de pila. Es lo mismo que hace `parsePositiveInt` en el núcleo.
 */
function enteroPositivo(nombre: string) {
  return (valor: string): number => {
    const n = Number(valor);
    if (!Number.isSafeInteger(n) || n < 1) {
      throw new InvalidArgumentError(t('cli.flag.error_not_whole_from_one', { name: nombre, value: valor }));
    }
    return n;
  };
}

/** El dinero entra y sale como CADENA. Aquí sólo se comprueba la forma. */
function exigirImporte(flag: string, valor: string): string {
  const limpio = valor.trim().replace(/,/g, '');
  if (!IMPORTE_RE.test(limpio)) {
    throw usageError(t('bank.parse.amount_invalid', { flag, value: valor }));
  }
  return limpio;
}

/**
 * Una tasa como CADENA, entre 0 y 1.
 *
 * Se comprueba la forma aquí para que `--rate 16` —el error de teclado que se
 * comete de verdad, escribiendo el porcentaje en vez de la fracción— salga como
 * uso (2) y no como fallo de dominio (4). El rango lo vuelve a exigir el
 * servicio dentro de la transacción, que es donde manda: esto es la puerta que
 * lo dice ANTES de gastar una conexión, no la que lo decide.
 */
function exigirTasa(flag: string, valor: string): string {
  const limpio = valor.trim();
  if (!IMPORTE_RE.test(limpio)) {
    throw usageError(t('bank.parse.rate_invalid', { flag, value: valor }));
  }
  // Con `Decimal` y no con `Number`, por la misma regla que el dinero: una tasa
  // que llega como '0.9999999999999999999' se convierte en 1 al pasar por un
  // flotante, y entonces la puerta que rechaza «1 o más» la deja pasar por
  // redondeo. El servicio la vuelve a comprobar dentro de la transacción, que
  // es donde manda; esto es la puerta que lo dice antes de gastar una conexión.
  const tasa = new Decimal(limpio);
  if (tasa.lessThan(0) || tasa.greaterThanOrEqualTo(1)) {
    throw usageError(t('bank.parse.rate_out_of_range', { flag, value: valor }));
  }
  return limpio;
}

/**
 * #1501 · `--withheld` as the service's treatment. One bare amount is the
 * month's only credit (or 0 for all of them); otherwise each value is
 * `<transaction-id>=<amount>`. Mixing the two forms, or naming a credit twice,
 * is usage and spends no connection; which credits the month really has is
 * the service's to check, inside the transaction.
 */
function declaredWithholding(values: readonly string[]): TratamientoDeRetencion {
  const byId = values.filter((v) => v.includes('='));
  if (byId.length === 0 && values.length === 1) {
    return { modo: 'declarada', withheld: exigirImporte('--withheld', values[0]) };
  }
  const mixed = () => usageError({ key: 'bank.parse.withheld_mixed', params: { values: values.join(' · ') } });
  if (byId.length !== values.length) throw mixed();
  const perTransaction: Record<string, string> = {};
  for (const v of byId) {
    const eq = v.indexOf('=');
    const id = v.slice(0, eq).trim();
    if (id === '') throw mixed();
    if (Object.prototype.hasOwnProperty.call(perTransaction, id)) {
      throw usageError({ key: 'bank.parse.withheld_repeated', params: { id } });
    }
    perTransaction[id] = exigirImporte('--withheld', v.slice(eq + 1));
  }
  return { modo: 'importes', porMovimiento: perTransaction };
}

/** The declared withholdings as idempotency payload, independent of their order. */
function withholdingPayload(treatment: TratamientoDeRetencion): string[] {
  if (treatment.modo === 'declarada') return [treatment.withheld];
  if (treatment.modo !== 'importes') return [treatment.modo];
  return Object.entries(treatment.porMovimiento)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([id, amount]) => `${id}=${amount}`);
}

function exigirTipo(valor: string): TipoDeCuenta {
  const tipo = valor.trim().toLowerCase();
  if (!(TIPOS_DE_CUENTA as readonly string[]).includes(tipo)) {
    throw usageError(
      t('bank.parse.account_type_unknown', { value: valor, types: TIPOS_DE_CUENTA.join(', ') })
    );
  }
  return tipo as TipoDeCuenta;
}

/**
 * `-s/--status` de una cuenta bancaria tiene dos estados y no un ciclo de vida:
 * la 003 le dio `is_active` y nada más. Se traduce aquí en vez de inventar una
 * columna, y un valor que no existe se rechaza nombrando los dos que sí.
 */
function estadoDeCuenta(status: string[] | undefined, all: boolean | undefined): boolean | undefined {
  if (all) return undefined;
  if (!status?.length) return true;
  const pedidos = new Set(status.map((s) => s.trim().toLowerCase()));
  const desconocidos = [...pedidos].filter((s) => s !== 'active' && s !== 'archived');
  if (desconocidos.length) {
    throw usageError(
      t('bank.parse.account_status_unknown', { values: desconocidos.join(', ') })
    );
  }
  if (pedidos.size === 2) return undefined;
  return pedidos.has('active');
}

/** `''` significa «bórralo», y es distinto de no pasar la bandera. */
function opcionalNulo(valor: string | undefined): string | null | undefined {
  if (valor === undefined) return undefined;
  return valor.trim() === '' ? null : valor.trim();
}

/**
 * Un entero que admite el cero, para `--over-days 0` («sin antigüedad mínima»).
 * `enteroPositivo` rechazaría ese caso, que es legítimo y no un typo.
 */
function enteroDesdeCero(nombre: string) {
  return (valor: string): number => {
    const n = Number(valor);
    if (!Number.isSafeInteger(n) || n < 0) {
      throw new InvalidArgumentError(t('cli.flag.error_not_whole_from_zero', { name: nombre, value: valor }));
    }
    return n;
  };
}

/**
 * La confianza del motor es un DECIMAL(3,2) entre 0 y 1, no dinero: se compara
 * como número a propósito y `matching.ts` lo dice en su sitio. Lo que sí hay
 * que impedir es un 85 tecleado por 0.85, que abriría la compuerta del todo en
 * vez de cerrarla.
 */
function confianzaCero1(nombre: string) {
  return (valor: string): number => {
    const n = Number(valor);
    if (!Number.isFinite(n) || n < 0 || n > 1) {
      throw new InvalidArgumentError(t('bank.parse.confidence_invalid', { name: nombre, value: valor }));
    }
    return n;
  };
}

/**
 * El estado de cotejo de un movimiento, que sí es un estado de ciclo de vida y
 * por eso `-s` significa algo aquí (a diferencia de `bank statement list`).
 *
 * `--unmatched` es el atajo que nombra el catálogo, no un filtro paralelo: si
 * los dos llegan y se contradicen se rechaza en voz alta, porque obedecer a
 * uno de los dos en silencio devolvería un listado que no es el que se pidió.
 */
function estadoDeCotejo(status: string[] | undefined, unmatched: boolean | undefined): boolean | undefined {
  const pedidos = new Set((status ?? []).map((s) => s.trim().toLowerCase()));
  const desconocidos = [...pedidos].filter((s) => s !== 'matched' && s !== 'unmatched');
  if (desconocidos.length) {
    throw usageError(
      t('bank.parse.transaction_status_unknown', { values: desconocidos.join(', ') })
    );
  }
  if (unmatched) {
    if (pedidos.has('matched')) {
      throw usageError(t('bank.parse.unmatched_contradicts_status'));
    }
    return false;
  }
  if (pedidos.size !== 1) return undefined;
  return pedidos.has('matched');
}

function exigirDireccion(valor: string): Direccion {
  const d = valor.trim().toLowerCase();
  if (!(DIRECCIONES as readonly string[]).includes(d)) {
    throw usageError(t('bank.parse.direction_unknown', { value: valor }));
  }
  return d as Direccion;
}

// ── LA CONSULTA POSICIONAL ──────────────────────────────────────────────
//
// La fila 1198 pide `desc:` y `amt:` en un argumento posicional, con la
// sintaxis estilo hledger que el catálogo fija para TODOS los `list` (§4). La
// forma se copia del único precedente que hay en el repositorio,
// `bill inbox run --query`: lista de claves CERRADA, una clave desconocida se
// rechaza nombrando las que existen, y una consulta que no acota nada se
// rechaza en vez de significar «todo».
//
// La diferencia con aquel precedente es dónde vive: aquél es una bandera con
// pares `clave=valor` separados por comas; éste es el posicional con `clave:`
// separado por espacios, que es lo que el catálogo escribe para los listados.

/** Las dos claves que la fila 1198 nombra. Cerrada: una nueva se añade aquí. */
const CLAVES_DE_CONSULTA = ['desc', 'amt'] as const;

const AMT_RE = /^(>=|<=|>|<|=)?([+-]?\d+(?:\.\d+)?)$/;

export interface ConsultaDeMovimientos {
  texto: string[];
  importes: CriterioImporte[];
}

/**
 * Parte la consulta en términos respetando las comillas dobles.
 *
 * Sin esto, `desc:"pago de nomina"` se rompería en tres términos y los dos
 * últimos se leerían como búsquedas de texto sueltas: la consulta devolvería
 * de menos y nadie sabría por qué.
 */
function terminosDe(consulta: string): string[] {
  const terminos: string[] = [];
  let actual = '';
  let entreComillas = false;
  for (const ch of consulta) {
    if (ch === '"') {
      entreComillas = !entreComillas;
      continue;
    }
    if (!entreComillas && /\s/.test(ch)) {
      if (actual) terminos.push(actual);
      actual = '';
      continue;
    }
    actual += ch;
  }
  if (entreComillas) {
    throw usageError(t('bank.query.unclosed_quote', { query: consulta }));
  }
  if (actual) terminos.push(actual);
  return terminos;
}

export function consultaDeMovimientos(consulta: string): ConsultaDeMovimientos {
  const salida: ConsultaDeMovimientos = { texto: [], importes: [] };

  for (const termino of terminosDe(consulta)) {
    const corte = termino.indexOf(':');
    // Una palabra suelta es una búsqueda de texto. Es lo que cualquiera teclea
    // primero, y obligarla a llevar prefijo sólo enseña a nadie.
    const clave = corte === -1 ? 'desc' : termino.slice(0, corte).toLowerCase();
    const valor = corte === -1 ? termino : termino.slice(corte + 1);

    if (!(CLAVES_DE_CONSULTA as readonly string[]).includes(clave)) {
      throw usageError(
        t('bank.query.term_unknown', {
          term: clave,
          terms: CLAVES_DE_CONSULTA.map((c) => `${c}:`).join(', '),
        })
      );
    }
    if (!valor) {
      throw usageError(t('bank.query.term_without_value', { term: termino, key: clave }));
    }

    if (clave === 'desc') {
      salida.texto.push(valor);
      continue;
    }

    const m = AMT_RE.exec(valor.replace(/,/g, ''));
    if (!m) {
      throw usageError(t('bank.query.amount_invalid', { value: valor }));
    }
    salida.importes.push({
      comparador: (m[1] ?? '=') as CriterioImporte['comparador'],
      // Dinero como CADENA de punta a punta: entra al SQL como texto y se
      // castea a numeric allí. Un Number() aquí es el redondeo que después
      // nadie encuentra.
      valor: m[2].replace(/^\+/, ''),
      firmado: /^[+-]/.test(m[2]),
    });
  }

  if (salida.texto.length === 0 && salida.importes.length === 0) {
    throw usageError(
      t('bank.query.narrows_nothing', {
        query: consulta,
        terms: CLAVES_DE_CONSULTA.map((c) => `${c}:`).join(', '),
      })
    );
  }
  return salida;
}

// ── LOS IDS QUE ENTRAN POR BANDERA ──────────────────────────────────────

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Una lista de uuid separados por comas.
 *
 * Se valida la FORMA aquí, antes de abrir transacción, porque un id mal
 * tecleado dentro del acto abortaría un grupo a medio armar y el operador
 * tendría que volver a escribir los otros nueve. Los repetidos NO se filtran:
 * los rechaza el servicio nombrando cuál, y silenciarlos aquí haría que un
 * grupo que el usuario cree de tres patas se escribiera con dos.
 */
function idsDeBandera(flag: string, valor: string): string[] {
  const ids = valor.split(',').map((s) => s.trim()).filter(Boolean);
  if (ids.length === 0) throw usageError(t('bank.parse.id_list_empty', { flag }));
  const malos = ids.filter((id) => !UUID_RE.test(id));
  if (malos.length) {
    throw usageError(t('bank.parse.id_list_invalid', { flag, values: malos.join(', ') }));
  }
  return ids;
}

/** Un solo identificador, comprobado antes de gastar una conexión en él. */
function uuidDeBandera(flag: string, valor: string): string {
  const id = valor.trim();
  if (!UUID_RE.test(id)) {
    throw usageError(t('bank.parse.uuid_invalid', { flag, value: valor }));
  }
  return id;
}

/**
 * El lado de libros: `<id>` o `<tipo>:<id>`.
 *
 * Sin tipo se asume `journal_entry_line`, que es lo que «M partidas de libros»
 * significa y lo que el servicio ya toma por omisión. Los otros cuatro tipos
 * existen porque el mismo grupo puede cotejar contra una factura o un pago.
 */
function referenciasDeLibros(valor: string): ReferenciaDeLibros[] {
  return valor.split(',').map((s) => s.trim()).filter(Boolean).map((parte) => {
    const corte = parte.lastIndexOf(':');
    const tipo = corte === -1 ? 'journal_entry_line' : parte.slice(0, corte).toLowerCase();
    const id = corte === -1 ? parte : parte.slice(corte + 1);
    if (!(MATCHED_ENTITY_TYPES as readonly string[]).includes(tipo)) {
      throw usageError(
        t('bank.parse.matchable_type_unknown', {
          value: tipo,
          types: MATCHED_ENTITY_TYPES.join(', '),
        })
      );
    }
    if (!UUID_RE.test(id)) {
      throw usageError(t('bank.parse.book_item_uuid_missing', { value: parte }));
    }
    return { tipo: tipo as TipoCotejable, id };
  });
}

/** `--adjust "comision bancaria=-35.00"`, repetible. */
function ajusteDeGrupo(valor: string, previos: AjusteDeGrupo[]): AjusteDeGrupo[] {
  const corte = valor.lastIndexOf('=');
  if (corte <= 0) {
    throw new InvalidArgumentError(t('bank.parse.adjust_invalid', { value: valor }));
  }
  const concepto = valor.slice(0, corte).trim();
  const importe = valor.slice(corte + 1).trim().replace(/,/g, '');
  if (!concepto || !IMPORTE_RE.test(importe)) {
    throw new InvalidArgumentError(t('bank.parse.adjust_invalid', { value: valor }));
  }
  return [...previos, { concepto, importe }];
}

function exigirResidual(valor: string): ModoResidual {
  const m = valor.trim().toLowerCase();
  if (!(MODOS_RESIDUAL as readonly string[]).includes(m)) {
    throw usageError(t('bank.parse.residual_unknown', { value: valor }));
  }
  return m as ModoResidual;
}

function exigirMotivo(valor: string | undefined): MotivoDesaplicacion {
  const codigo = (valor ?? '').trim().toLowerCase();
  if (!(MOTIVOS_DESAPLICACION as readonly string[]).includes(codigo)) {
    throw usageError(
      t('bank.parse.unapply_reason_required', { codes: MOTIVOS_DESAPLICACION.join(', ') })
    );
  }
  return codigo as MotivoDesaplicacion;
}

// ── F05c · LOS VALORES TIPIFICADOS DE LA SESIÓN ─────────────────────────
//
// Las cuatro listas cerradas de este tramo (los seis tipos de partida, los
// cinco de ajuste, los cinco pasos del pase guiado y los cuatro estados de la
// sesión) se validan CONTRA LA CONSTANTE DEL SERVICIO, nunca contra una copia
// local: la del servicio sale del CHECK de la 053, y una lista local que se
// separe de ella haría que un valor imposible de insertar pareciera válido
// aquí y muriera después contra la base con el error de Postgres.

function exigirTipoDePartida(valor: string): TipoDePartida {
  const tipo = valor.trim().toLowerCase();
  if (!(TIPOS_DE_PARTIDA as readonly string[]).includes(tipo)) {
    throw usageError(
      t('bank.parse.item_type_unknown', { value: valor, types: TIPOS_DE_PARTIDA.join(', ') })
    );
  }
  return tipo as TipoDePartida;
}

function exigirTipoDeAjuste(valor: string): TipoDeAjuste {
  const tipo = valor.trim().toLowerCase();
  if (!(TIPOS_DE_AJUSTE as readonly string[]).includes(tipo)) {
    throw usageError(
      t('bank.parse.adjustment_type_unknown', { value: valor, types: TIPOS_DE_AJUSTE.join(', ') })
    );
  }
  return tipo as TipoDeAjuste;
}

function exigirPaso(valor: string): PasoDeCorrida {
  const paso = valor.trim().toLowerCase();
  if (!(PASOS_DE_CORRIDA as readonly string[]).includes(paso)) {
    throw usageError(
      t('bank.parse.run_step_unknown', { value: valor, steps: PASOS_DE_CORRIDA.join(' → ') })
    );
  }
  return paso as PasoDeCorrida;
}

/**
 * `-s/--status` de una sesión SÍ es un ciclo de vida —los cuatro estados del
 * CHECK de la 003—, a diferencia del de un estado de cuenta.
 *
 * Se admite uno solo porque el servicio filtra por uno: aceptar dos y quedarse
 * con el primero devolvería un listado que no es el que se pidió, en silencio.
 */
function exigirEstadoDeSesion(status: string[] | undefined): EstadoDeSesionConciliacion | undefined {
  if (!status?.length) return undefined;
  if (status.length > 1) {
    throw usageError(
      t('bank.parse.session_status_one_only', {
        count: status.length,
        statuses: ESTADOS_DE_SESION.join(', '),
      })
    );
  }
  const estado = status[0].trim().toLowerCase();
  if (!(ESTADOS_DE_SESION as readonly string[]).includes(estado)) {
    throw usageError(
      t('bank.parse.session_status_unknown', {
        value: status[0],
        statuses: ESTADOS_DE_SESION.join(', '),
      })
    );
  }
  return estado as EstadoDeSesionConciliacion;
}

/**
 * Abierta y resuelta son el ciclo de vida de una partida conciliatoria, así que
 * `-s` significa algo aquí. `--all` incluye las resueltas, que es lo que «no
 * default limit; include archived and closed» quiere decir para esta tabla.
 *
 * `resolved` a solas se filtra en JS y no en el SQL a propósito: el servicio
 * ofrece «con resueltas» y «sin resueltas», y las partidas de UNA sesión caben
 * en memoria por construcción. Inventar aquí un tercer filtro en SQL sería
 * duplicar la consulta de otro dueño para ahorrar un `filter`.
 */
function alcanceDePartidas(
  status: string[] | undefined,
  all: boolean | undefined
): { incluirResueltas: boolean; soloResueltas: boolean } {
  const pedidos = new Set((status ?? []).map((s) => s.trim().toLowerCase()));
  const desconocidos = [...pedidos].filter((s) => s !== 'open' && s !== 'resolved');
  if (desconocidos.length) {
    throw usageError(t('bank.parse.item_status_unknown', { values: desconocidos.join(', ') }));
  }
  if (all || pedidos.size === 2) return { incluirResueltas: true, soloResueltas: false };
  if (pedidos.has('resolved')) return { incluirResueltas: true, soloResueltas: true };
  return { incluirResueltas: false, soloResueltas: false };
}

const COLUMNAS_SESION = [
  'account', 'period', 'status', 'closing_bank', 'variance', 'open_items',
] as const;

function sesionComoFila(s: RenglonSesion): Row {
  return {
    account: s.cuenta,
    period: `${s.desde}..${s.hasta}`,
    status: s.estado,
    currency: s.moneda,
    opening: s.saldoInicial,
    closing_bank: s.saldoFinalBanco,
    // EL HUECO ES EL DATO. `varianceCongelada` llega `null` cuando
    // `arithmetic_computed_at` es NULL, y entonces la celda queda VACÍA en vez
    // de imprimir el 0.0000 que la columna guarda: ese cero significa «nadie
    // restó nada» y en una lista —donde no cabe un párrafo de contexto— se
    // leería como «cuadra». Es el defecto histórico, visto desde la columna.
    variance: s.varianceCongelada ?? '',
    computed_at: s.aritmeticaCalculadaEl ?? '',
    open_items: s.partidasAbiertas,
    entity_id: s.entityId,
    account_id: s.cuentaId,
    created: s.creadaEl,
    id: s.id,
  };
}

const COLUMNAS_PARTIDA_CONCILIATORIA = [
  'date', 'type', 'amount', 'age_days', 'owner', 'expected', 'escalation',
] as const;

function partidaConciliatoriaComoFila(p: PartidaConciliatoria): Row {
  return {
    date: p.fecha,
    type: p.tipo,
    side: p.lado,
    // Con los cuatro decimales de la columna: recortar a dos lo que después se
    // suma es el defecto que F05a cazó tres veces.
    amount: p.importe,
    age_days: p.antiguedadDias,
    // MNE-001-672: the age at the session's end date, the end of its statement.
    // `age_days` stays the live one, which is what the escalation chases.
    age_days_at_statement_end: p.ageAtStatementEndDays,
    owner: p.responsable ?? '',
    expected: p.fechaEsperada ?? '',
    // El VIVO —derivado de la fecha esperada contra hoy— y el GUARDADO, uno al
    // lado del otro. Cuando difieren, la diferencia es información: alguien
    // marcó algo que el calendario ya contradice.
    escalation: p.escalamiento,
    escalation_on_file: p.escalamientoRegistrado,
    transaction_id: p.bankTransactionId ?? '',
    book_item_id: p.journalEntryLineId ?? '',
    notes: p.notas ?? '',
    resolved: p.resuelta,
    resolved_at: p.resueltaEl ?? '',
    id: p.id,
  };
}

const COLUMNAS_AJUSTE = ['type', 'amount', 'draft', 'draft_status', 'journal_entry'] as const;

function ajusteComoFila(a: AjusteDeSesion): Row {
  return {
    type: a.tipo,
    amount: a.importe,
    draft: a.draftId ?? '',
    // `draft_status` y `journal_entry` viajan juntos a propósito: mientras el
    // segundo esté vacío y el primero diga `pending_review`, la promesa de que
    // esta hoja «nunca contabiliza por su cuenta» se COMPRUEBA mirando la
    // salida, no leyendo el código.
    draft_status: a.estadoDelBorrador ?? '',
    journal_entry: a.journalEntryId ?? '',
    reconciling_item: a.reconcilingItemId ?? '',
    created: a.creadoEl,
    created_by: a.creadoPor,
    id: a.id,
  };
}

/** Un lado de la conciliación, tal cual, con su `null` intacto. */
function ladoComoDocumento(l: LadoConciliado): Record<string, unknown> {
  return {
    // `null` y no `''`: en json la distinción entre «no observado» y «cero»
    // tiene que sobrevivir al serializador, que es justo donde un `?? 0` la
    // mataría para siempre.
    balance: l.saldo,
    items: l.partidas.map((p) => ({ type: p.tipo, amount: p.importe })),
    adjusted: l.ajustado,
  };
}

/**
 * La sesión entera como UN documento.
 *
 * Un documento por invocación, como en `bank statement show`: dos `render`
 * seguidos darían dos sobres pegados y eso no es JSON. Aquí importa más que
 * allá, porque lo que se está publicando es la aritmética que alguien va a
 * comparar contra la columna congelada.
 */
function estadoComoDocumento(e: EstadoDeSesion): Row {
  const a = e.aritmetica;
  return {
    account: e.sesion.cuenta.nombre,
    account_type: e.sesion.cuenta.tipo,
    currency: e.sesion.cuenta.moneda,
    period: `${e.sesion.desde}..${e.sesion.hasta}`,
    status: e.sesion.estado,
    statement_id: e.sesion.statementId ?? '',
    opening: e.sesion.saldoInicial,
    // Los DOS números del extracto: el que publica el banco y el normalizado al
    // marco del mayor. En una tarjeta de crédito no son el mismo —el saldo del
    // extracto es un pasivo y se niega—, y publicar sólo el segundo haría la
    // conversión silenciosa.
    bank_balance_as_published: e.saldoBancoDeclarado,
    bank: ladoComoDocumento(a.banco),
    books: ladoComoDocumento(a.libros),
    variance: a.variacion,
    balances: a.cuadra,
    tolerance: a.tolerancia,
    unclassified: a.sinClasificar,
    undated: a.sinFechar,
    resolved_items: a.resueltas,
    unexplained_lines: e.movimientosSinExplicar.cuantos,
    unexplained_amount: e.movimientosSinExplicar.importe,
    policy_tolerance: e.criterios.tolerancia.valor,
    policy_unexplained_line: e.criterios.lineaSinPartida.valor,
    items: e.partidas.map(partidaConciliatoriaComoFila),
    adjustments: e.ajustes.map(ajusteComoFila),
    // MNE-001-858: a finding arrives by key and is rendered here, for its reader.
    findings: a.reparos.map((r) => ({ code: r.codigo, detail: textIn(r.detalle, getLanguage()) })),
    blockers: e.bloqueantes.map((r) => ({ code: r.codigo, detail: textIn(r.detalle, getLanguage()) })),
    ready_to_close: e.listaParaCerrar,
    // EL RESUMEN CONGELADO, aparte y etiquetado. Nunca es la respuesta: es la
    // aseveración que se hizo, y contrastarla con la aritmética de arriba es lo
    // que permite descubrir que la sesión de marzo ya no dice la verdad.
    frozen: {
      variance: e.congelado.variance,
      books_balance: e.congelado.saldoLibros,
      outstanding_checks: e.congelado.chequesEnCirculacion,
      deposits_in_transit: e.congelado.depositosEnTransito,
      bank_charges: e.congelado.cargosDelBanco,
      bank_credits: e.congelado.abonosDelBanco,
      other_adjustments: e.congelado.otrosAjustes,
      computed_at: e.congelado.aritmeticaCalculadaEl,
    },
    closed_at: e.sesion.cerradaEl ?? '',
    closed_by: e.sesion.cerradaPor ?? '',
    approved_by: e.sesion.aprobadaPor ?? '',
    notes: e.sesion.notas ?? '',
    id: e.sesion.id,
  };
}

/**
 * El estado de conciliación en RENGLONES, para los formatos de tabla.
 *
 * `generate --format json` publica el documento anidado entero; csv, tsv y md
 * no pueden llevarlo, así que llevan lo que un estado de conciliación ES en
 * papel: una columna de conceptos y una de importes, en el orden en que se
 * suman. Las dos formas salen de la MISMA aritmética, así que no pueden
 * discrepar.
 */
function renglonesDelEstado(e: EstadoDeSesion): Row[] {
  const a = e.aritmetica;
  const filas: Row[] = [];
  const agregar = (seccion: string, concepto: string, importe: string | null, nota = ''): void => {
    filas.push({
      section: seccion,
      concept: concepto,
      amount: importe ?? '',
      note: importe === null ? 'sin observar' : nota,
      line: `${seccion}:${concepto}`,
    });
  };

  agregar('bank', 'ending-balance-per-bank', a.banco.saldo);
  for (const p of a.banco.partidas) agregar('bank', p.tipo, p.importe);
  agregar('bank', 'adjusted', a.banco.ajustado);
  agregar('books', 'balance-per-books', a.libros.saldo);
  for (const p of a.libros.partidas) agregar('books', p.tipo, p.importe);
  agregar('books', 'adjusted', a.libros.ajustado);
  agregar(
    'variance',
    'bank-adjusted-minus-books-adjusted',
    a.variacion,
    `tolerancia ${a.tolerancia} · ${e.criterios.tolerancia.valor}`
  );
  return filas;
}

/** El pase guiado como UN documento, con el estado final anidado. */
function corridaComoDocumento(r: ResultadoCorridaGuiada): Row {
  return {
    account: r.cuenta.nombre,
    account_id: r.cuenta.id,
    period: `${r.desde}..${r.hasta}`,
    steps: r.pasos.map((p) => ({ step: p.paso, done: p.hecho, detail: textIn(p.detalle, getLanguage()) })),
    statement: r.importacion
      ? {
          statement_id: r.importacion.statementId,
          file: r.importacion.archivo,
          imported: r.importacion.importadas,
          duplicated: r.importacion.duplicadas,
        }
      : null,
    matching: r.cotejo
      ? {
          applied: r.cotejo.aplicados.length,
          evaluated: r.cotejo.evaluados,
          skipped: r.cotejo.omitidos.length,
          truncated: r.cotejo.truncado,
        }
      : null,
    session_id: r.sesionId ?? '',
    classification: r.clasificacion
      ? {
          raised: r.clasificacion.levantadas.length,
          without_due_date: r.clasificacion.sinFechaEsperada,
          skipped: r.clasificacion.omitidas.length,
          limit_reached: r.clasificacion.topeAlcanzado,
        }
      : null,
    status: r.estado ? estadoComoDocumento(r.estado) : null,
    missing: r.loQueFalta.map((m) => textIn(m, getLanguage())),
    // Viaja como DATO y no sólo como texto para que ninguna superficie —ni un
    // agente— pueda leer esta corrida como si hubiera aprobado o contabilizado
    // algo.
    stopped_before_approve: r.detenidaAntesDeAprobar,
    dry_run: r.ensayo,
    id: r.sesionId ?? r.cuenta.id,
  };
}

// ============================================================
// F05d · LOS CINCO DOCUMENTOS DE LAS HOJAS QUE TOCAN EL MAYOR
// ============================================================

/**
 * La firma como UN documento, CON la instantánea dentro.
 *
 * El hash viaja con lo que resume y no solo. Un hash sin su documento no es
 * verificable por nadie: quien recibe el json podría repetir el sha256 pero no
 * tendría sobre qué, y «¿esto es lo que se aprobó?» volvería a contestarse con
 * una impresión. Con los dos, cualquiera reproduce la firma fuera de este
 * programa.
 */
function aprobacionComoDocumento(r: ResultadoAprobacion): Row {
  const s = r.instantanea;
  return {
    status: r.estado,
    approved_by: r.aprobadaPor,
    approved_at: r.aprobadaEl,
    reason: r.motivo,
    hash: r.hash,
    period: `${s.sesion.desde}..${s.sesion.hasta}`,
    currency: s.sesion.moneda,
    bank_account: s.sesion.bankAccountId,
    statement_id: s.sesion.statementId,
    variance: s.saldos.variacion,
    frozen_variance: s.congelado.variance,
    tolerance: s.saldos.tolerancia,
    balances: s.saldos.cuadra,
    items: s.miembros.partidas.length,
    matches: s.miembros.cotejos.length,
    adjustments: s.miembros.ajustes.length,
    segregation: {
      policy: r.segregacion.politica,
      policy_defined: r.segregacion.politicaDefinida,
      preparer: r.segregacion.preparador,
      approver_is_preparer: r.segregacion.coincide,
      note: r.segregacion.nota && textIn(r.segregacion.nota, getLanguage()),
    },
    // LO QUE SE FIRMÓ, entero. Es lo que el `approval_hash` de la 055 resume.
    snapshot: s,
    dry_run: r.ensayo,
    id: r.sesionId,
  };
}

/** Un ajuste contabilizado, con la distinción entre postear y adoptar intacta. */
function asientoDeAjusteComoFila(a: ResultadoContabilizacion['asientos'][number]): Row {
  return {
    type: a.tipo,
    amount: a.importe,
    journal_entry: a.journalEntryId,
    entry_number: a.entryNumber ?? '',
    draft: a.draftId ?? '',
    // `adoptado` no es cosmético: es la diferencia entre haber posteado el
    // asiento y haber reconocido uno que ya existía, y sin él un conteo de
    // asientos mentiría sobre lo que este acto hizo.
    adopted: a.adoptado,
    id: a.ajusteId,
  };
}

function contabilizacionComoDocumento(r: ResultadoContabilizacion): Row {
  return {
    status: r.estado,
    already_posted: r.yaContabilizada,
    entries: r.asientos.map(asientoDeAjusteComoFila),
    posted: r.posteados,
    adopted: r.adoptados,
    sealed_lines: r.partidasSelladas,
    matches_written: r.cotejosEscritos,
    seal_group: r.grupoDelSello,
    items_resolved: r.partidasResueltas,
    posted_at: r.contabilizadaEl,
    dry_run: r.ensayo,
    id: r.sesionId,
  };
}

/** Lo que NO se contabilizó, con su motivo. Nunca se calla ninguna. */
function omitidaComoFila(o: MovimientoOmitido): Row {
  return {
    date: o.fecha,
    amount: o.total,
    reason: o.motivo,
    detail: textIn(o.detalle, getLanguage()),
    id: o.transactionId,
  };
}

/**
 * `ya-contabilizada` NO ES UN HALLAZGO y los otros tres SÍ.
 *
 * Volver a correr el mes y encontrarlo hecho es el resultado normal de un acto
 * idempotente, y salir 4 por eso enseñaría a ignorar el 4. Un cargo sobre el
 * tope, uno en un periodo cerrado y uno con el signo al revés son otra cosa:
 * son dinero del extracto que nadie contabilizó y que nadie va a mirar si el
 * comando sale 0.
 */
function hayQueMirar(omitidas: readonly MovimientoOmitido[]): boolean {
  return omitidas.some((o) => o.motivo !== 'ya-contabilizada');
}

function comisionesComoDocumento(r: ResultadoDeComisiones): Row {
  return {
    account: r.cuenta.nombre,
    period: `${r.periodo.desde}..${r.periodo.hasta}`,
    posted: r.contabilizadas.map((c) => ({
      transaction: c.transactionId,
      date: c.fecha,
      description: c.descripcion,
      // Los tres renglones del asiento, con los CUATRO decimales de la columna.
      total: c.total,
      base: c.base,
      vat: c.iva,
      journal_entry: c.entryId,
      entry_number: c.entryNumber,
    })),
    skipped: r.omitidas.map(omitidaComoFila),
    // The fee's VAT moved from 1135 to 1130, each by its own entry.
    vat_released: r.releases.map((v) => ({
      transaction: v.transactionId,
      date: v.date,
      vat: v.iva,
      journal_entry: v.entryId,
      entry_number: v.entryNumber,
    })),
    totals: {
      total: r.totales.total,
      base: r.totales.base,
      vat: r.totales.iva,
      vat_released: r.totales.ivaReleased,
    },
    dry_run: r.ensayo,
    id: r.cuenta.id,
  };
}

function interesesComoDocumento(r: ResultadoDeIntereses): Row {
  return {
    account: r.cuenta.nombre,
    period: `${r.periodo.desde}..${r.periodo.hasta}`,
    posted: r.contabilizados.map((i) => ({
      transaction: i.transactionId,
      date: i.fecha,
      description: i.descripcion,
      gross: i.bruto,
      withheld: i.retencion,
      net: i.neto,
      journal_entry: i.entryId,
      entry_number: i.entryNumber,
    })),
    skipped: r.omitidos.map(omitidaComoFila),
    totals: { gross: r.totales.bruto, withheld: r.totales.retencion, net: r.totales.neto },
    dry_run: r.ensayo,
    id: r.cuenta.id,
  };
}

/**
 * A vendor cheque's cashing, or a receipt's with the IVA of an advance it caused (MNE-001-558).
 * MNE-001-794 · a receipt whose parts are caused on several days posts one entry per day: `entryViews`.
 */
type CheckCashingView = ResultadoDeCobroDeCheque & { advanceIva?: string | null; entryViews?: CheckCashingView[] };

/**
 * MNE-001-556 · a customer cheque's cashing in the shape the command shows a
 * vendor cheque's in: one preview, one confirmation and one summary for both.
 */
function receiptCashingAsClearing(r: CustomerCheckCashing): CheckCashingView {
  const whole: CheckCashingView = {
    advanceIva: r.advanceIva,
    paymentId: r.receiptId,
    paymentNumber: r.receiptNumber,
    checkNumber: r.checkNumber,
    movimiento: {
      id: r.transaction.id, fecha: r.transaction.date,
      importe: r.transaction.amount, descripcion: r.transaction.description,
    },
    fechaDeCobro: r.cashedOn,
    // MNE-001-794 · the day of its first entry: an invoice applied after the credit causes its IVA that day.
    releasedOn: r.releasedOn,
    periodo: r.period ? { nombre: r.period.name, status: r.period.status } : null,
    reclasificado: r.released,
    porGasto: r.byInvoice.map((i) => ({ billId: i.invoiceId, billNumber: i.invoiceNumber, importe: i.amount })),
    entryId: r.entryId,
    entryNumber: r.entryNumber,
    nota: r.note && { key: r.note },
    ensayo: r.dryRun,
  };
  if (r.entries.length < 2) return whole;
  return {
    ...whole,
    entryViews: r.entries.map((e) => ({
      ...whole,
      releasedOn: e.date,
      periodo: e.period ? { nombre: e.period.name, status: e.period.status } : null,
      reclasificado: e.released,
      porGasto: e.byInvoice.map((i) => ({ billId: i.invoiceId, billNumber: i.invoiceNumber, importe: i.amount })),
      advanceIva: e.advanceIva,
      entryId: e.entryId,
      entryNumber: e.entryNumber,
      nota: null,
    })),
  };
}

function cobroDeChequeComoDocumento(r: ResultadoDeCobroDeCheque): Row {
  return {
    payment_number: r.paymentNumber,
    check_number: r.checkNumber,
    // EL DÍA DEL COBRO Y EL MES EN QUE CAE EL ASIENTO, como datos y no sólo
    // como prosa: es lo que decide en qué declaración mensual entra este IVA.
    cleared_on: r.fechaDeCobro,
    period: r.periodo ? r.periodo.nombre : null,
    period_status: r.periodo ? r.periodo.status : null,
    transaction: {
      id: r.movimiento.id,
      date: r.movimiento.fecha,
      amount: r.movimiento.importe,
      description: r.movimiento.descripcion,
    },
    reclassified: r.reclasificado,
    by_bill: r.porGasto.map((g) => ({ bill: g.billNumber, bill_id: g.billId, amount: g.importe })),
    journal_entry: r.entryId,
    entry_number: r.entryNumber,
    note: r.nota && textIn(r.nota, getLanguage()),
    dry_run: r.ensayo,
    id: r.paymentId,
  };
}

const COLUMNAS_CUENTA = [
  'account', 'bank', 'type', 'currency', 'gl_code', 'book_balance', 'last_reconciled', 'active',
] as const;

function renglonComoFila(r: RenglonCuentaBancaria): Row {
  return {
    account: r.accountName,
    bank: r.bankName,
    type: r.accountType,
    currency: r.currencyCode,
    gl_code: r.glAccount?.code ?? '',
    gl_name: r.glAccount?.name ?? '',
    book_balance: r.saldoLibro,
    bank_balance: r.saldoBanco ?? '',
    last_reconciled: r.ultimaConciliacionAprobada ?? '',
    active: r.isActive,
    // El uuid completo va al final y es el `idField`: es lo que `-q` escupe y
    // lo que `bank account show` acepta, así que la tubería
    // `list -q | xargs -n1 mnemosine bank account show` tiene que funcionar.
    id: r.id,
  };
}

/**
 * La ficha, aplanada.
 *
 * `redactado` no es lo mismo que enmascarado. El servicio NUNCA devuelve un
 * identificador completo —la CLABE se guarda cifrada por la 051 y sólo salen
 * sus últimos 4—, así que `--redacted` no protege de una fuga: quita también
 * esos cuatro dígitos, que es lo que hace falta cuando la pantalla se comparte
 * o la salida se pega en un ticket. La clave de banco del SAT y el SWIFT se
 * quedan: identifican al BANCO, no a la cuenta, y sin ellos la ficha deja de
 * servir para lo único que se usa compartida, que es pedir ayuda con ella.
 *
 * Redactado NO es lo mismo que vacío, y por eso el valor oculto es una palabra
 * y no una cadena en blanco: «no hay CLABE en archivo» y «hay una y no te la
 * enseño» son hechos distintos, y colapsarlos haría que una cuenta sin
 * identificador registrado —que es un defecto— pasara por una cuenta discreta.
 */
const OCULTO = '(redacted)';

/** MNE-001-615 · a warning keyed by the service is rendered in the reader's language. */
const warningText = (a: BankAccountWarning): string => textIn(a, getLanguage());

function fichaComoFila(f: FichaCuentaBancaria, redactado: boolean): Row {
  const identificador = (valor: string | null): string =>
    valor === null ? '' : redactado ? OCULTO : valor;
  return {
    account: f.accountName,
    bank: f.bankName,
    branch: f.bankBranch ?? '',
    type: f.accountType,
    liability: f.esPasivo,
    currency: f.currencyCode,
    gl_code: f.glAccount?.code ?? '',
    gl_name: f.glAccount?.name ?? '',
    clabe: identificador(f.clabe),
    account_number: identificador(f.accountNumber),
    iban: identificador(f.iban),
    routing_on_file: f.routingEnArchivo,
    sat_bank_code: f.satBankCode ?? '',
    foreign_bank: f.foreignBank,
    swift: f.swiftCode ?? '',
    book_balance: f.saldoLibro,
    bank_balance: f.saldoBanco ?? '',
    difference: f.diferencia ?? '',
    last_reconciled: f.ultimaConciliacionAprobada ?? '',
    active: f.isActive,
    warnings: f.advertencias.map(warningText),
    id: f.id,
  };
}

const COLUMNAS_ESTADO = [
  'account', 'number', 'period', 'opening', 'closing', 'lines', 'chain',
] as const;

function estadoComoFila(s: ResumenEstadoDeCuenta): Row {
  return {
    account: s.cuenta,
    number: s.numeroDeEstado ?? '',
    period: `${s.periodoInicio}..${s.periodoFin}`,
    currency: s.moneda,
    opening: s.saldoInicial,
    closing: s.saldoFinal,
    lines: s.lineCount,
    stored: s.lineasEnBase,
    format: s.formato,
    profile: s.perfil ?? '',
    // El veredicto de la cadena de saldos se CALCULA al leer: `bank_statements`
    // no guarda ninguno, y un veredicto guardado envejece con cada import.
    chain: s.cadenaDeSaldos.cuadra ? 'ok' : s.cadenaDeSaldos.diferencia,
    imported: s.importadoEl,
    id: s.id,
  };
}

function hallazgoComoFila(h: HallazgoEstado, estado: string, cuenta: string): Row {
  return {
    statement: estado,
    account: cuenta,
    check: h.check,
    severity: h.severity,
    reference: h.referencia,
    detail: textIn(h.detalle, getLanguage()),
  };
}

const COLUMNAS_MOVIMIENTO = [
  'date', 'amount', 'currency', 'type', 'description', 'counterparty', 'matched',
] as const;

function movimientoComoFila(m: RenglonMovimiento): Row {
  return {
    date: m.fecha,
    value_date: m.fechaValor ?? '',
    // El importe sale con los cuatro decimales de la columna. Recortarlo a dos
    // aquí es el defecto que F05a cazó tres veces.
    amount: m.importe,
    currency: m.moneda,
    type: m.tipo,
    description: m.descripcion ?? '',
    counterparty: m.contraparte ?? '',
    category: m.categoria ?? '',
    reference: m.referencia ?? '',
    account: m.cuenta,
    matched: m.cotejada,
    confidence: m.confianza ?? '',
    statement_id: m.statementId ?? '',
    imported: m.importadoEl,
    id: m.id,
  };
}

function fichaMovimientoComoFila(f: FichaMovimiento, crudo: boolean): Row {
  return {
    ...movimientoComoFila(f),
    entity_id: f.entityId,
    content_hash: f.contentHash,
    matched_at: f.cotejadoEl ?? '',
    matched_by: f.cotejadoPor ?? '',
    import_batch_id: f.loteId ?? '',
    statement_number: f.estadoDeCuenta?.numero ?? '',
    statement_period: f.estadoDeCuenta?.periodo ?? '',
    // Los campos que el catálogo promete normalizados y que nadie extrae aún.
    // Van como lista de nombres y no como cuatro columnas vacías: «no lo trae»
    // y «nadie lo ha buscado» son hechos distintos.
    unextracted_fields: [...CAMPOS_SIN_EXTRACTOR],
    // Anidados y no en un segundo `render`: un documento por invocación.
    matches: f.cotejos,
    ...(crudo ? { raw: f.crudo } : {}),
    id: f.id,
  };
}

const COLUMNAS_PARTIDA = ['date', 'entry', 'amount', 'description', 'age_days'] as const;

function partidaComoFila(p: PartidaDeLibros): Row {
  return {
    date: p.fecha,
    entry: p.entryNumber,
    amount: p.importe,
    description: p.descripcion,
    age_days: p.antiguedadDias,
    sealed: p.sellada,
    entry_id: p.entryId,
    id: p.lineId,
  };
}

/**
 * La descomposición, en columnas.
 *
 * NO es el desglose interno del puntaje: `findBestMatch` devuelve un escalar y
 * los pesos .45/.25/.30 se quedan dentro del motor. Lo que sí se puede afirmar
 * son los HECHOS de la pareja que el motor mira —cuánto difiere el importe,
 * cuántos días hay entre las fechas, cuánto se parecen los textos— más la
 * regla que disparó y el veredicto de cada compuerta. Es lo que hace revisable
 * una propuesta: quien la lee puede rehacer el juicio sin creerle al número.
 */
function previstoComoFila(p: MovimientoPrevisto): Row {
  const s = p.senales;
  const c = p.propuesta;
  return {
    date: p.fecha,
    amount: p.importe,
    description: p.descripcion ?? '',
    candidate_type: c?.tipo ?? '',
    candidate: c?.referencia ?? c?.id ?? '',
    candidate_amount: c?.importe ?? '',
    candidate_date: c?.fecha ?? '',
    // La confianza es un DECIMAL(3,2), no dinero: dos decimales es su
    // precisión completa y no un recorte.
    confidence: c ? c.confianza.toFixed(2) : '',
    rule: c?.regla ?? '',
    amount_diff: s?.diferenciaImporte ?? '',
    exact_amount: s ? s.importeExacto : '',
    same_direction: s ? s.mismaDireccion : '',
    days_apart: s ? s.diasDeDiferencia : '',
    within_window: s ? s.dentroDeVentana : '',
    description_similarity: s ? s.similitudDescripcion.toFixed(2) : '',
    period: p.periodo ? `${p.periodo.nombre} (${p.periodo.estado})` : '',
    applicable: p.aplicable,
    reason: p.motivo ?? '',
    // MNE-001-1082: the ceiling the line was weighed against, in its currency.
    ceiling: p.ceiling ? new Decimal(p.ceiling.amount).toFixed(2) : '',
    ceiling_currency: p.ceiling?.currency ?? '',
    id: p.txId,
  };
}

/** The ceiling of a line, naming its currency and, when converted, the panel's figure and rate (MNE-001-1082). */
function ceilingText(c: LineCeiling): string {
  if (c.missingRate) return t('bank.match.preview.ceiling_no_rate', c.missingRate);
  const amount = new Decimal(c.amount).toFixed(2);
  if (!c.converted) return `${amount} ${c.currency}`;
  return t('bank.match.preview.ceiling_converted', {
    amount,
    currency: c.currency,
    panel: new Decimal(c.converted.amount).toFixed(2),
    panelCurrency: c.converted.currency,
    rate: c.converted.rate,
    source: c.converted.source,
    date: c.converted.date,
  });
}

function aplicacionComoFilas(r: ResultadoAplicacion): Row[] {
  return [
    ...r.aplicados.map((a) => ({
      outcome: 'applied',
      transaction: a.txId,
      match: a.matchId,
      group: a.groupId,
      type: a.tipo,
      matched_entity: a.entidadId,
      amount: a.importe,
      confidence: a.confianza === null ? '' : a.confianza.toFixed(2),
      sealed: a.selloEscrito,
      id: a.matchId,
    })),
    // Un reintento tiene que poder ver que NO hizo falta, y con qué cotejo.
    ...r.yaAplicados.map((y) => ({
      outcome: 'already-applied',
      transaction: y.txId,
      match: y.matchId,
      group: '',
      type: '',
      matched_entity: '',
      amount: '',
      confidence: '',
      sealed: false,
      id: y.matchId,
    })),
    ...r.omitidos.map((o) => ({
      outcome: 'skipped',
      transaction: o.txId,
      match: '',
      group: '',
      type: '',
      matched_entity: '',
      amount: '',
      confidence: '',
      sealed: false,
      reason: o.motivo,
      id: o.txId,
    })),
  ];
}

/**
 * El puerto del lector, cableado.
 *
 * `bank-statement-service` recibe el lector por parámetro y no lo importa: así
 * el importador entero —dedupe, transacción, ensayo, las siete pruebas— se
 * ejercita sobre un extracto escrito a mano. El único sitio donde las dos
 * mitades se juntan es éste, y es una línea.
 */
const leerConParsers: LeerExtracto = ({ contenido, formato, perfil }) =>
  leerExtracto(contenido, { formato, perfil });

/** Los posicionales más `--dir`, sin repetidos y en orden estable. */
function archivosAImportar(posicionales: string[], dir: string | undefined): string[] {
  const candidatos = [...posicionales];
  if (dir !== undefined) {
    let entryViews;
    try {
      entryViews = readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      throw usageError(t('bank.dir.unreadable', { dir, error: (err as Error).message }));
    }
    const dentro = entryViews
      .filter((e) => e.isFile() && !e.name.startsWith('.'))
      .map((e) => path.join(dir, e.name))
      .sort();
    if (dentro.length === 0) throw usageError(t('bank.dir.no_files', { dir }));
    candidatos.push(...dentro);
  }
  if (candidatos.length === 0) {
    throw usageError(t('bank.import.no_file'));
  }
  // La deduplicación por ruta absoluta NO es cosmética: `import extracto.csv
  // --dir .` nombraría el mismo archivo dos veces, y la segunda moriría contra
  // el UNIQUE(bank_account_id, file_sha256) de la 051 — un conflicto inventado
  // por la línea de órdenes que el operador tendría que ir a entender.
  return [...new Set(candidatos.map((c) => path.resolve(c)))];
}

/**
 * La entrada estándar, entera, como texto.
 *
 * Se escribe con eventos y no con `for await (const trozo of stdin)` porque
 * ahí el trozo llega tipado `any` y el archivo entero dejaría de compilar
 * limpio bajo las reglas de tipos; con `setEncoding` el manejador recibe
 * `string` y no hay ninguna aserción que revisar.
 */
function leerEntradaEstandar(): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let texto = '';
    stdin.setEncoding('utf8');
    stdin.on('data', (trozo: string) => {
      texto += trozo;
    });
    stdin.on('end', () => resolve(texto));
    stdin.on('error', (err: Error) => reject(err));
  });
}

// ============================================================
// EJEMPLOS · invocaciones copiables, con datos mexicanos
//
// Treinta y dos hojas y ni una invocación: era, con diferencia, el hueco más
// grande del árbol de ayuda, y sobre el trabajo que un contador hace TODOS los
// meses. `bank match run --help` enumeraba nueve banderas y ninguna corrida.
//
// TRES COSAS QUE ESTOS EJEMPLOS TIENEN QUE ENSEÑAR, Y NO SON DECORADO.
//
// LA PRIMERA · `--account` DE ESTA FAMILIA ES LA CUENTA BANCARIA. En `entry`,
// `ledger`, `report` y `bill` la misma grafía recibe un CÓDIGO del catálogo;
// aquí recibe el nombre —o el uuid— de una cuenta de banco, y su cuenta de
// mayor se llama `--gl-account`. Por eso los ejemplos escriben
// `--account "BBVA Operativa MXN"` con comillas y `--gl-account 1111` sin
// ellas: quien copia uno tiene que ver la diferencia sin ir a leer la ayuda de
// al lado.
//
// LA SEGUNDA · EL SEGUNDO EJEMPLO DE CADA HOJA ES EL ERROR CARO. No es un
// segundo caso corriente: es lo que las cuatro auditorías de F05 encontraron
// roto. `close` enseña que `balanced` se GANA —era un UPDATE que ponía la
// palabra sin restar nada, y el tablero de cierre la leía como la evidencia de
// que el efectivo se verificó contra el banco—; `check reconcile` enseña que
// el asiento se fecha el día que el banco pagó —se fechaba en la víspera, y el
// día 1 de mes eso manda el IVA a otra declaración—; `fee post` enseña que la
// tasa se teclea, cero incluido; `match run` enseña que un parecido de texto
// no aplica un cotejo por alto que puntúe.
//
// LA TERCERA · NINGÚN EJEMPLO ENSEÑA ALGO QUE NO EXISTE. Los formatos de
// archivo con parser son csv, camt053, mt940, ofx y qfx —los otros cuatro que
// `--format` acepta no tienen lector todavía—, `generate` no hace pdf ni xlsx
// y lo dice en su bloque, y la ruta REST que «completaba» una conciliación
// responde 501 desde F05c: aquí el equivalente honesto son close → approve →
// post, tres actos con tres firmas, y así se escriben.
//
// Las cuentas citadas existen en el catálogo que el repositorio siembra —el
// base de chart-seed.ts más las requeridas de account-roles-seed.ts, que
// `ensureEntityAccounting` crea en la MISMA transacción—: 6310 «Comisiones y
// Gastos Bancarios» y 4310 «Productos Financieros» son de las segundas, y son
// las que F05d separó a propósito de 6300 y 4300. Las CLABE llevan sus 18
// dígitos con el verificador que `exigirClabe` calcula: se pueden teclear.
// La prosa va en inglés porque es el idioma del nodo; los datos son mexicanos.
// ============================================================
const EJEMPLOS = {
  accountCreate: `
Examples:
  # The peso operating account, mapped 1:1 to the cash account of the chart.
  # The CLABE is 18 digits and its check digit is verified before anything is written.
  mnemosine bank account create "BBVA Operativa MXN" --bank "BBVA Mexico" --gl-account 1111 --currency MXN --clabe 012180001234567899
  # A second peso account on its own GL account. --currency is re-checked
  # against the GL account, so a mismatch is refused and never converted.
  # HEADS UP, measured: the chart seeds 1112 "Banco Nacional - USD" with NO
  # currency_code (src/services/accounting/chart-seed.ts:94), and the service
  # resolves it through COALESCE(a.currency_code, le.functional_currency),
  # which lands on MXN. So an example using --currency USD against 1112 parses
  # and is then REFUSED. Until the seed gives that account its own currency, no
  # dollar account is written here: a copyable example that does not run is
  # worse than no example at all.
  mnemosine bank account create "Santander Operativa MXN" --bank "Santander Mexico" --gl-account 1115 --currency MXN --clabe 014180011223344558
  # A company card is a LIABILITY and maps to a liability account. --dry-run
  # runs the real insert, unique 1:1 index included, and rolls it back.
  mnemosine bank account create "Banorte Empresarial" --bank "Banorte" --gl-account 2110 --currency MXN --type credit-card --dry-run
  # An account at a bank not resident in Mexico: its account number, no CLABE
  # and no SAT code, and the mark with the reason the audit trail keeps.
  mnemosine bank account create "First Example Operativa" --bank "First Example Bank, N.A." --gl-account 1115 --currency MXN --account-number 000123456789 --foreign-bank --reason "Account opened in New York" --dry-run
`,
  accountList: `
Examples:
  # Every account of the active entity, with its GL mapping and both balances.
  mnemosine bank account list
  # Only the dollar ones, as JSON.
  mnemosine bank account list --currency USD --json
  # Every entity of the firm at once; the tenant bound stays inside the SQL.
  mnemosine bank account list --all-entities --format csv
`,
  accountShow: `
Examples:
  # One account: masked identifiers, SAT bank key and the reconciliation anchor.
  mnemosine bank account show "BBVA Operativa MXN"
  # For a screen somebody else can see: not even the last four digits.
  mnemosine bank account show "BBVA Operativa MXN" --redacted
`,
  accountEdit: `
Examples:
  # Rename it and record the branch: nothing sensitive changes here.
  mnemosine bank account edit "BBVA Operativa MXN" --name "BBVA Operativa Principal" --branch "Polanco"
  # The CLABE is the identifier the money leaves by, so --reason is required,
  # the before and after land MASKED in the append-only audit trail, and it
  # asks before writing. -y skips the question, never the reason.
  mnemosine bank account edit "BBVA Operativa MXN" --clabe 012180001234567899 --reason "Cambio de CLABE notificado por el banco el 2026-07-01"
  # An empty value CLEARS the field; omitting the flag leaves it alone.
  mnemosine bank account edit "Santander Operativa MXN" --swift ""
  # The bank is not resident in Mexico: its vouchers declare c_Banco 999 and the
  # bank name. Only a person sets the mark, always with --reason, and an
  # account at a foreign bank keeps no SAT code and no CLABE.
  mnemosine bank account edit "First Example USD" --sat-bank-code "" --foreign-bank --reason "Account opened in New York"
`,
  accountSet: `
Examples:
  # Point the account at the GL account it really is; refused when the old one
  # already carries posted entries.
  mnemosine bank account set "BBVA Operativa MXN" --gl-account 1111
  # Remap over an account that DOES have posted entries: --force, and --force
  # is what makes --reason mandatory.
  mnemosine bank account set "Santander Operativa MXN" --gl-account 1115 --force --reason "El mayor quedo mal asignado en la migracion de abril"
`,
  statementImport: `
Examples:
  # A CAMT.053 the bank publishes: the format is sniffed and both balances come
  # inside it. Re-importing the same file adds nothing, because the dedupe is by
  # the content hash a trigger computes and not by an id the bank may not publish.
  mnemosine bank statement import ./extractos/bbva-2026-07.xml --account "BBVA Operativa MXN"
  # A CSV carries no closing balance: assert it. If the file does carry one and
  # they differ the import is refused, which is what catches a truncated download.
  mnemosine bank statement import ./extractos/santander-2026-07.csv --account "Santander Operativa MXN" --format csv --profile santander-mx --closing-balance 184320.55
  # A whole folder, parsed and run through the seven checks, writing nothing.
  mnemosine bank statement import ./extractos/julio/bbva-01.csv --dir ./extractos/julio --account "BBVA Operativa MXN" --dry-run
`,
  statementList: `
Examples:
  # Every statement imported for one account, with opening and closing balance.
  mnemosine bank statement list --account "BBVA Operativa MXN"
  # The third quarter across every account, as CSV for the audit file.
  mnemosine bank statement list --since 2026-07-01 --until 2026-09-30 --format csv
`,
  statementShow: `
Examples:
  # The document: sequence number, date range, hash of the file and the profile used.
  mnemosine bank statement show 9d3f1c26-5a4b-4f77-9c1e-2b7d84a6e510
  # With its lines, capped so a four-thousand-line statement does not fill the screen.
  mnemosine bank statement show 9d3f1c26-5a4b-4f77-9c1e-2b7d84a6e510 --lines --limit 200
`,
  statementCheck: `
Examples:
  # Bare --check lists the seven checks and touches no database.
  mnemosine bank statement check --check
  # The latest statement of every account; exit 4 NAMES the check that broke.
  mnemosine bank statement check
  # One statement, balance chain only, with warnings blocking as well.
  mnemosine bank statement check 9d3f1c26-5a4b-4f77-9c1e-2b7d84a6e510 --check cadena-de-saldos --strict
`,
  txList: `
Examples:
  # What the bank says happened in July and nobody has explained yet.
  mnemosine bank transaction list --account "BBVA Operativa MXN" --since 2026-07-01 --until 2026-07-31 --unmatched
  # hledger-style terms in one quoted argument: a bare word searches the
  # description, amt: compares the amount. Money out, over 10,000.
  mnemosine bank transaction list "desc:CFE amt:>10000" --direction out --account "BBVA Operativa MXN"
  # Only what the BANK classified as a fee, which is its nature and not its direction.
  mnemosine bank transaction list --type fee --account "BBVA Operativa MXN" --json
`,
  txShow: `
Examples:
  # One movement, the statement it came from and the live matches that explain it.
  mnemosine bank transaction show 4c8e21b7-0f53-4a19-9d62-71ea3c05b8d4
  # With raw_data exactly as the bank published it: it can carry the
  # counterparty in the clear, so it is opt-in.
  mnemosine bank transaction show 4c8e21b7-0f53-4a19-9d62-71ea3c05b8d4 --raw
`,
  txReclassify: `
Examples:
  # A commission the importer did not recognize, so \`bank fee post\` sees it.
  mnemosine bank transaction reclassify 4c8e21b7-0f53-4a19-9d62-71ea3c05b8d4 --type fee --reason "Monthly account fee"
  # Check what would happen without writing.
  mnemosine bank transaction reclassify 4c8e21b7-0f53-4a19-9d62-71ea3c05b8d4 --type debit --dry-run
`,
  bookList: `
Examples:
  # What the books say went through the bank and the bank has not shown yet,
  # oldest first. The argument is the BANK account, not its GL code.
  mnemosine bank book-item list "BBVA Operativa MXN"
  # Only what has been waiting more than 30 days: the outstanding-check candidates.
  mnemosine bank book-item list "BBVA Operativa MXN" --over-days 30 --format csv
`,
  matchPreview: `
Examples:
  # What the engine would propose for one movement, signal by signal and gate
  # by gate, applying nothing.
  mnemosine bank match preview 4c8e21b7-0f53-4a19-9d62-71ea3c05b8d4
  # Sweep July with the SAME gates run would use. Write them identically or the
  # preview stops predicting what the write will do.
  mnemosine bank match preview --account "BBVA Operativa MXN" --since 2026-07-01 --until 2026-07-31 --min-confidence 0.9 --max-amount 50000
`,
  matchRun: `
Examples:
  # Apply only what clears every gate. A proposal decided by description
  # similarity alone is never applied, however high it scores.
  mnemosine bank match run --account "BBVA Operativa MXN" --since 2026-07-01 --until 2026-07-31 --min-confidence 0.9
  # The same run, rolled back, to read what it would seal before sealing it.
  mnemosine bank match run --account "BBVA Operativa MXN" --since 2026-07-01 --until 2026-07-31 --dry-run
  # Tie the matches to the open session so the arithmetic of the month counts them.
  mnemosine bank match run --account "BBVA Operativa MXN" --session 6b2a5f80-3c14-4d92-a7e6-5081bc93f2d7 --max-amount 25000
`,
  matchApply: `
Examples:
  # Apply the engine proposal for two movements, in ONE database transaction.
  mnemosine bank match apply 4c8e21b7-0f53-4a19-9d62-71ea3c05b8d4 7a1d09f4-6b28-4c31-8e05-9f42d7c1a63b
  # The whole effect, rolled back.
  mnemosine bank match apply 4c8e21b7-0f53-4a19-9d62-71ea3c05b8d4 --dry-run
  # Ids from a file: --stdin eats standard input, so no TTY is left to ask on
  # and the confirmation has to be given by name with -y.
  mnemosine bank match apply --stdin -y < movimientos-julio.txt
`,
  matchCreate: `
Examples:
  # One deposit that settles two invoices. The group is refused unless
  # the bank side, the book side and the adjustments add up to each other.
  mnemosine bank match create --account "BBVA Operativa MXN" --transaction 4c8e21b7-0f53-4a19-9d62-71ea3c05b8d4 --book-item invoice:2e6c94b1-7d05-4f83-a219-64bd8c30f7a5,invoice:3d91e7a5-24bf-4c68-9013-8ad5f6207e4c
  # A short payment: the wire fee the bank kept is DECLARED as an adjustment and
  # written off. Declaring it is not posting it: no journal entry is created here.
  mnemosine bank match create --account "BBVA Operativa MXN" --transaction 7a1d09f4-6b28-4c31-8e05-9f42d7c1a63b --book-item 2e6c94b1-7d05-4f83-a219-64bd8c30f7a5 --adjust "comision por transferencia=-35.00" --residual write-off --write-off-account 6310
`,
  matchUnapply: `
Examples:
  # Undo a match with its typed reason: the whole group goes with it and the
  # book-item seal is released. It refuses once the session is approved or posted.
  mnemosine bank match unapply 1f8b47c9-90d2-4e35-b6a1-c73f025d8e91 --reason cotejo-erroneo
  # A movement the bank published twice, without the confirmation prompt.
  mnemosine bank match unapply 1f8b47c9-90d2-4e35-b6a1-c73f025d8e91 --reason duplicado -y
`,
  reconRun: `
Examples:
  # The guided monthly pass over one account: statement, matching engine,
  # session and reconciling items. It ALWAYS stops before approve and post,
  # and prints what is still missing.
  mnemosine bank reconciliation run "BBVA Operativa MXN" --period 2026-07 --file ./extractos/bbva-2026-07.xml
  # Stop after the matching step to look before anything is opened, and roll back.
  mnemosine bank reconciliation run "BBVA Operativa MXN" --period 2026-07 --stop-at cotejo --dry-run
  # Continue the session already open for the period instead of refusing.
  mnemosine bank reconciliation run "BBVA Operativa MXN" --period 2026-07 --resume --min-confidence 0.9
`,
  reconOpen: `
Examples:
  # Open July: the opening balance must equal the previous session closing, and
  # a gap or an overlap of dates is refused.
  mnemosine bank reconciliation open "BBVA Operativa MXN" --period 2026-07
  # Assert the closing balance you were given: it is COMPARED against the
  # statement, never substituted for it.
  mnemosine bank reconciliation open "BBVA Operativa MXN" --since 2026-07-01 --until 2026-07-31 --closing-balance 1284730.18
  # The account's FIRST session, from the migrated opening: only July is left to
  # explain. Refused, with the difference, if the books at June 30 disagree.
  mnemosine bank reconciliation open "BBVA Operativa MXN" --period 2026-07 --baseline 260000.00 --dry-run
`,
  reconList: `
Examples:
  # The sessions of one account with their FROZEN variance and open items.
  mnemosine bank reconciliation list --account "BBVA Operativa MXN"
  # The quarter, still open ones only. An EMPTY variance column means nobody
  # computed the arithmetic; it is never printed as a zero.
  mnemosine bank reconciliation list --since 2026-07-01 --until 2026-09-30 --status in_progress --format csv
`,
  reconStatus: `
Examples:
  # Recompute the variance LIVE and print both sides item by item. The frozen
  # column is shown apart and labelled: it is never the answer.
  mnemosine bank reconciliation status --account "BBVA Operativa MXN"
  # One session by id, as JSON, with the residual a close could absorb.
  mnemosine bank reconciliation status 6b2a5f80-3c14-4d92-a7e6-5081bc93f2d7 --tolerance 0.50 --json
`,
  itemList: `
Examples:
  # Everything that explains the difference, with age, owner and escalation.
  mnemosine bank reconciling-item list 6b2a5f80-3c14-4d92-a7e6-5081bc93f2d7
  # Outstanding checks that have been waiting more than 30 days.
  mnemosine bank reconciling-item list 6b2a5f80-3c14-4d92-a7e6-5081bc93f2d7 --type cheque-en-circulacion --over-days 30
`,
  itemAssign: `
Examples:
  # Give it an owner and the date it is expected to settle. close refuses to
  # sign while a single item has no expected date, and nothing invents one:
  # neither the statement nor the ledger knows when a check will be cashed.
  mnemosine bank reconciling-item assign 6b2a5f80-3c14-4d92-a7e6-5081bc93f2d7 3d91e7a5-24bf-4c68-9013-8ad5f6207e4c --owner "Tesoreria" --expected 2026-08-15
  # Mark one that already went past its date, with the note that goes with it.
  mnemosine bank reconciling-item assign 6b2a5f80-3c14-4d92-a7e6-5081bc93f2d7 3d91e7a5-24bf-4c68-9013-8ad5f6207e4c --escalation vencido --note "Segundo aviso al proveedor"
`,
  itemCorrect: `
Examples:
  # The automatic classification proposes by SIGN, and a sign cannot tell a
  # bank charge from a bank ERROR. That is what decides who gets billed.
  mnemosine bank reconciling-item correct 6b2a5f80-3c14-4d92-a7e6-5081bc93f2d7 3d91e7a5-24bf-4c68-9013-8ad5f6207e4c --type error-del-banco --reason "El banco cobro una comision que habia condonado"
  # Moving it to the other side needs its new contribution, signed.
  mnemosine bank reconciling-item correct 6b2a5f80-3c14-4d92-a7e6-5081bc93f2d7 3d91e7a5-24bf-4c68-9013-8ad5f6207e4c --type error-de-libros --amount "-1250.00"
`,
  adjCreate: `
Examples:
  # The fee the reconciliation uncovered, created AS A DRAFT for review: this
  # leaf posts nothing and exits 11 because it is waiting for a person.
  # --amount is SIGNED by its effect on the bank account, so a charge is negative.
  mnemosine bank adjustment create 6b2a5f80-3c14-4d92-a7e6-5081bc93f2d7 --type comision --amount "-348.00" --gl-account 6310
  # The interest the statement credited: 4310 and not 4300, so the only income
  # line a treasurer reads does not get mixed with the occasional.
  mnemosine bank adjustment create 6b2a5f80-3c14-4d92-a7e6-5081bc93f2d7 --type interes --amount 1275.40 --gl-account 4310
  # The ISR the bank withheld on that interest is a SEPARATE adjustment, it
  # LEAVES the account, and it needs no account: its role is already seeded.
  mnemosine bank adjustment create 6b2a5f80-3c14-4d92-a7e6-5081bc93f2d7 --type isr-retenido --amount "-15.94" --item 3d91e7a5-24bf-4c68-9013-8ad5f6207e4c
`,
  reconClose: `
Examples:
  # Recompute the whole arithmetic and move the session to balanced ONLY if it
  # really balances. balanced is what the period-close checklist reads as the
  # evidence that this account was verified against the bank: it is not a word
  # that gets written, it is one that gets earned.
  mnemosine bank reconciliation close 6b2a5f80-3c14-4d92-a7e6-5081bc93f2d7
  # Read the arithmetic and roll it back, before answering the question it asks.
  mnemosine bank reconciliation close 6b2a5f80-3c14-4d92-a7e6-5081bc93f2d7 --dry-run
  # Absorb a residual of half a peso, only where the tolerance policy admits
  # one. The tolerance is stored with the session, so the signature later reads
  # the tolerance it was closed with and not today's.
  mnemosine bank reconciliation close 6b2a5f80-3c14-4d92-a7e6-5081bc93f2d7 --tolerance 0.50 --note "Diferencia de redondeo del extracto"
`,
  reconApprove: `
Examples:
  # Sign the balanced session: the approver may not be the preparer, and the
  # snapshot freezes with a hash of its members and its balances.
  mnemosine bank reconciliation approve 6b2a5f80-3c14-4d92-a7e6-5081bc93f2d7 --reason "Revisada contra el estado de cuenta de julio"
  # A signature is not withdrawn: read what would be frozen before freezing it.
  mnemosine bank reconciliation approve 6b2a5f80-3c14-4d92-a7e6-5081bc93f2d7 --dry-run
`,
  reconReopen: `
Examples:
  # Take a signed session back to in_progress to correct a wrong item or match.
  # The signature leaves the session but not the audit trail, which keeps its hash.
  mnemosine bank reconciliation reopen 6b2a5f80-3c14-4d92-a7e6-5081bc93f2d7 --reason "El cargo del 20 era un error de libros"
  # See which signature would be withdrawn, writing nothing. On a posted session
  # it also names each adjustment entry it would reverse (never delete).
  mnemosine bank reconciliation reopen 6b2a5f80-3c14-4d92-a7e6-5081bc93f2d7 --dry-run
  # A closed fiscal period wins: the refusal names the \`period reopen\` to run
  # first, and --force as well when the month is hard-closed.
  mnemosine bank reconciliation reopen 6b2a5f80-3c14-4d92-a7e6-5081bc93f2d7 --reason "Cotejo equivocado en julio" --yes
`,
  reconPost: `
Examples:
  # Post the adjustment entries the signature froze and seal the book lines
  # they produced. \`bank reconciliation reopen\` reverses what this posts;
  # \`bank fee post\` and \`bank interest post\` book entries of their own.
  mnemosine bank reconciliation post 6b2a5f80-3c14-4d92-a7e6-5081bc93f2d7
  # Rehearsed: the real act runs and is rolled back, so what it prints is the
  # entry that would exist and not a description of it.
  mnemosine bank reconciliation post 6b2a5f80-3c14-4d92-a7e6-5081bc93f2d7 --dry-run
  # A retry with the same key and the same payload returns the RECORDED result
  # instead of posting a second time.
  mnemosine bank reconciliation post 6b2a5f80-3c14-4d92-a7e6-5081bc93f2d7 --idempotency-key conciliacion-bbva-2026-07
`,
  reconGenerate: `
Examples:
  # The two-sided reconciliation statement for the audit file, as text to print.
  mnemosine bank reconciliation generate 6b2a5f80-3c14-4d92-a7e6-5081bc93f2d7
  # The whole document as json. There is no pdf and no xlsx: this leaf refuses
  # them by name instead of writing a file that would sit in an audit file
  # pretending to be one.
  mnemosine bank reconciliation generate 6b2a5f80-3c14-4d92-a7e6-5081bc93f2d7 --json --output conciliacion-bbva-2026-07.json
`,
  feePost: `
Examples:
  # July's bank fees, one entry per charge, and a second entry per charge that
  # moves its VAT to creditable. --iva-rate is the VAT the charge already
  # carries INSIDE it, as a fraction, and it has no default: a rate written
  # into the code is a tax decision nobody takes and nobody sees.
  mnemosine bank fee post "BBVA Operativa MXN" --period 2026-07 --iva-rate 0.16
  # An exempt fee: 0 is a legitimate answer, and it has to be typed.
  mnemosine bank fee post "BBVA Operativa MXN" --period 2026-07 --iva-rate 0
  # Leave the unusually large charges for human eyes, and rehearse first.
  mnemosine bank fee post "BBVA Operativa MXN" --period 2026-07 --iva-rate 0.16 --max-amount 5000 --dry-run
`,
  interestPost: `
Examples:
  # July's interest as income at its GROSS amount, and the ISR the bank
  # withheld as a payment in the entity's favour, never as an expense.
  # --withheld is the ISR withheld that the bank's CFDI states: the bank
  # withholds on the capital (LISR art. 54), so it is read, never computed
  # from the interest. 7,583.33 credited + 750.00 withheld = 8,333.33 income.
  mnemosine bank interest post "BBVA Operativa MXN" --period 2026-07 --withheld 750.00
  # A month in which the bank withheld nothing, rehearsed first.
  mnemosine bank interest post "BBVA Operativa MXN" --period 2026-07 --withheld 0 --dry-run
  # Several credits in the month: the CFDI's withholding of each one, by id.
  mnemosine bank interest post "BBVA Operativa MXN" --period 2026-07 --withheld <id-1>=500.00 --withheld <id-2>=250.00
`,
  checkReconcile: `
Examples:
  # Prove the check against the movement that cleared it. Under the VAT law the
  # payment counts when the bank actually paid, so the reclassification posts IN
  # THE MONTH IT CLEARED: a check signed in January and cashed in March belongs
  # to March, and to March's return.
  mnemosine bank check reconcile 8f27d3e6-1a94-4b50-9c83-fe6120a75d38
  # Name the movement by hand when several charges of the account could be it.
  mnemosine bank check reconcile 8f27d3e6-1a94-4b50-9c83-fe6120a75d38 --transaction 4c8e21b7-0f53-4a19-9d62-71ea3c05b8d4
  # Assert the clearing date: it is CONTRASTED against the movement and never
  # imposed on it. The bank dates the clearing.
  mnemosine bank check reconcile 8f27d3e6-1a94-4b50-9c83-fe6120a75d38 --as-of 2026-03-10 --dry-run
  # A customer's cheque: its receipt held the VAT in 2125, and the bank credit
  # that cashed it moves it to 2120 on the credit's date.
  mnemosine bank check reconcile --receipt PMT-2026-00042 --transaction 4c8e21b7-0f53-4a19-9d62-71ea3c05b8d4
`,
} as const;

export function registerBankCommand(program: Command, deps: BankCommandDeps): void {
  // Help by key (#314): help.bank[.<group>.<leaf>].{description,option.<flag>,argument.<name>}.
  const bank = describeCommand(program.command('bank').alias('banco'), 'help.bank.description');

  /**
   * El manejador DEVUELVE su código y `run` lo cierra UNA vez.
   *
   * La forma heredada —`shutdown(4)` dentro del manejador y otro `shutdown(0)`
   * al volver— sólo funciona porque el `shutdown` real llama a `process.exit` y
   * nunca regresa. Contra un doble de prueba el segundo se ejecuta y el código
   * observado es 0: `bank statement check` informaría un extracto roto y el
   * guion que lo vigila lo leería como limpio.
   */
  /** Las advertencias van SIEMPRE a stderr, también en formato máquina. */
  const avisar = (mensajes: readonly BankAccountWarning[]): void => {
    for (const m of mensajes) process.stderr.write(deps.palette.yellow(`  ${warningText(m)}\n`));
  };

  /**
   * Ni `listBankAccounts` ni `listarEstadosDeCuenta` devuelven un total, así
   * que `render` no puede anunciar el truncado por su cuenta. Un `--limit` que
   * deja filas fuera EN SILENCIO es la falla que el contrato de salida nombra
   * primero: produce un estado financiero incompleto sin que nadie lo note.
   * Llegar justo al tope no demuestra que sobren filas, pero es la única señal
   * disponible, y decirla de más cuesta un renglón en stderr.
   *
   * `ceiling` is the most the service gives, whatever `--limit` asks: there the
   * advice is to narrow the query, because neither `--limit` nor `--all` gives more.
   */
  const avisarTope = (obtenidas: number, tope: number | undefined, comando: string, ceiling = Infinity, narrow = t('bank.list.narrow_account_and_dates')): void => {
    if (obtenidas >= ceiling) {
      process.stderr.write(
        deps.palette.yellow(`${t('bank.list.hit_ceiling', { count: obtenidas, command: comando, narrow })}\n`)
      );
    } else if (tope !== undefined && obtenidas >= tope) {
      process.stderr.write(
        deps.palette.yellow(`${t('bank.list.hit_limit', { count: obtenidas, command: comando })}\n`)
      );
    }
  };

  /**
   * `--offset` no se puede honrar: ninguno de los dos servicios pagina por
   * desplazamiento. Traer de más y recortar en JS daría un `--limit` que miente
   * sobre cuántas filas existen, así que se rechaza en voz alta.
   */
  const rechazarOffset = (opts: CommonOpts, alternativa: string): void => {
    if (opts.offset !== undefined) {
      throw usageError(t('bank.offset.unsupported', { alternative: alternativa }));
    }
  };

  const run = async (fn: () => Promise<ExitCodeValue | void>): Promise<void> => {
    try {
      const code = await fn();
      await deps.shutdown(code ?? 0);
    } catch (err) {
      deps.reportError(err);
      await deps.shutdown(exitCodeFor(err));
    }
  };

  const entityOf = async (opts: CommonOpts) => {
    bootstrapTenant(opts.tenant);
    const { ctx } = await resolveActiveEntity(
      { entity: opts.entity },
      { home: deps.home, warn: (m) => process.stderr.write(deps.palette.yellow(`${m}\n`)) }
    );
    return ctx;
  };

  /** Una escritura no adivina la entidad: la nombra o la tiene fijada. */
  const entityForWrite = async (opts: CommonOpts) => {
    // Inquilino PRIMERO: la resolución de entidad va acotada por RLS, así que
    // un --tenant aplicado después no resuelve nada.
    bootstrapTenant(opts.tenant);
    return requireExplicitEntity({ entity: opts.entity }, { home: deps.home });
  };

  const ask = async (question: string): Promise<boolean> => {
    if (deps.confirm) return deps.confirm(question);
    if (!stdin.isTTY) return false;
    const rl = readline.createInterface({ input: stdin, output: stdout });
    try {
      const veredicto = await confirmarConReintento(
        (p) => rl.question(p).catch(() => null),
        deps.palette.cyan(yesNoPrompt(question))
      );
      if (veredicto.incomprendida !== undefined) {
        process.stderr.write(
          `${t('bank.confirm.taken_as_no', { reason: noEntendi(veredicto.incomprendida) })}\n`
        );
      }
      return veredicto.si;
    } finally {
      rl.close();
    }
  };

  /** Cede la ficha escrita a mano en cuanto el usuario pide otra forma. */
  const legible = (opts: CommonOpts): boolean =>
    !opts.json &&
    (opts.format ?? 'table') === 'table' &&
    !opts.quiet &&
    opts.output === undefined &&
    opts.fields === undefined;

  // ============================================================
  // F05d · LO QUE COMPARTEN LAS CINCO HOJAS QUE TOCAN EL MAYOR
  // ============================================================

  /**
   * La confirmación de un acto irreversible, con el aborto que NO parece un
   * fallo.
   *
   * Sin TTY se nombra `-y` por su nombre en vez de dejar un «abortado» a secas:
   * quien corre esto desde un guion tiene que poder distinguir «el mayor no se
   * movió porque nadie contestó» de «el mayor no se movió porque algo falló».
   */
  const exigirConfirmacion = async (pregunta: string, comando: string): Promise<void> => {
    if (await ask(pregunta)) return;
    throw abortedByUser(
      stdin.isTTY
        ? t('no_changes_ledger_untouched')
        : t('no_changes_no_terminal', { command: comando })
    );
  };

  /**
   * EL ACTO IRREVERSIBLE, ENSAYADO ANTES DE PREGUNTAR.
   *
   * `correr(true)` recorre el camino real y lo deshace, así que lo que se
   * imprime antes de la pregunta SALE DEL MISMO CÓDIGO que va a escribir. La
   * alternativa —componer la vista previa a mano desde las banderas— es una
   * segunda implementación del acto viviendo en la capa de presentación, y el
   * día que discrepen la que miente es justo la que el operador leyó antes de
   * decir que sí.
   *
   * Tres caminos y ninguno solapado: con `--dry-run` sólo se ensaya; con `-y`
   * no se ensaya (nadie va a leer la vista previa y el ensayo costaría un
   * recorrido entero por nada); y sin ninguna de las dos se ensaya, se enseña,
   * se pregunta y entonces se escribe.
   *
   * La vista previa sólo se imprime en la salida legible. En `--json` un
   * preámbulo por stdout dejaría de ser JSON, que es el error que convierte un
   * guion en una llamada a soporte; la pregunta se sigue haciendo, y sin
   * terminal se aborta nombrando `-y`.
   */
  const actoIrreversible = async <T>(args: {
    opts: CommonOpts & { yes?: boolean };
    dryRun: boolean;
    comando: string;
    /** El camino real, deshecho por el centinela del servicio. */
    ensayar: () => Promise<T>;
    /** El camino real, bajo llave de idempotencia. Sólo se llega aquí si se escribe. */
    ejecutar: () => Promise<{ repetido: boolean; resultado: T }>;
    mostrar: (r: T) => void;
    pregunta: (r: T) => string;
  }): Promise<{ repetido: boolean; resultado: T }> => {
    if (args.dryRun) return { repetido: false, resultado: await args.ensayar() };
    if (args.opts.yes !== true) {
      const ensayo = await args.ensayar();
      if (legible(args.opts)) args.mostrar(ensayo);
      await exigirConfirmacion(args.pregunta(ensayo), args.comando);
    }
    return args.ejecutar();
  };

  /**
   * `--idempotency-key`, HONRADA Y NO ANUNCIADA.
   *
   * El núcleo la inyecta en toda hoja irreversible y una bandera declarada que
   * nadie lee es una promesa incumplida —ya se cazó esa mentira exacta en `ap
   * reconcile`—. La misma llave con la misma carga devuelve el resultado
   * GRABADO sin volver a ejecutar; con otra carga, `conLlave` acusa el reuso.
   *
   * EN ENSAYO NO SE GRABA NADA, y por eso esta función sólo la llama el camino
   * de escritura de `actoIrreversible`. Una llave consumada por un acto que no
   * escribió dejaría el reintento de verdad contestando con el informe de un
   * ensayo, y el operador creería que el mayor se movió cuando no se movió.
   */
  const bajoLlave = async <T>(
    ctx: { tenantId: string; entityId: string },
    acto: { scope: string; clave?: string; payloadHash: string },
    correr: () => Promise<T>
  ): Promise<{ repetido: boolean; resultado: T }> => {
    const hecho = await conLlave(
      { tenantId: ctx.tenantId, entityId: ctx.entityId },
      { scope: acto.scope, clave: acto.clave, payloadHash: acto.payloadHash },
      async () => ({ v: await correr() })
    );
    return { repetido: hecho.repetido, resultado: hecho.resultado.v };
  };

  /** El aviso de que nada se ejecutó otra vez, con la llave por su nombre. */
  const avisarRepetido = (clave: string | undefined, que: string): void => {
    process.stderr.write(
      deps.palette.yellow(
        `↩ ${t('bank.idempotency.hit', { key: clave ?? '', what: que })}\n`
      )
    );
  };

  const account = describeCommand(bank.command('account').alias('cuenta'), 'help.bank.account.description');

  const statement = describeCommand(
    bank.command('statement').alias('estado-cuenta'),
    'help.bank.statement.description'
  );

  // ---- bank account create -----------------------------------------
  const create = describeCommand(
    argumentByKey(account.command('create').alias('crear'), '<name>', 'help.bank.account.create.argument.name'),
    'help.bank.account.create.description'
  );
  withContext(create);
  optionByKey(create, '--bank <name>', 'help.bank.account.create.option.bank', { mandatory: true });
  optionByKey(create, '--gl-account <code>', 'help.bank.account.create.option.gl_account', { mandatory: true });
  optionByKey(create, '--currency <code>', 'help.bank.account.create.option.currency', { mandatory: true });
  optionByKey(create, `--type <${TIPOS_DE_CUENTA.join('|')}>`, 'help.bank.account.create.option.type', {
    defaultValue: 'checking',
  });
  optionByKey(create, '--clabe <18 digits>', 'help.bank.account.create.option.clabe');
  optionByKey(create, '--account-number <number>', 'help.bank.account.create.option.account_number');
  optionByKey(create, '--routing-ach <9 digits>', 'help.bank.account.create.option.routing_ach');
  optionByKey(create, '--routing-wire <9 digits>', 'help.bank.account.create.option.routing_wire');
  optionByKey(create, '--sat-bank-code <ccc>', 'help.bank.account.create.option.sat_bank_code');
  optionByKey(create, '--branch <text>', 'help.bank.account.create.option.branch');
  optionByKey(create, '--swift <code>', 'help.bank.account.create.option.swift');
  optionByKey(create, '--iban <code>', 'help.bank.account.create.option.iban');
  // MNE-001-615 · the mark at creation, only with a reason; `--no-foreign-bank`
  // has nothing to undo on a new account, so it is `edit`'s alone.
  optionByKey(create, '--foreign-bank', 'help.bank.account.create.option.foreign_bank');
  optionByKey(create, '--reason <text>', 'help.bank.account.create.option.reason');
  optionByKey(create, '--dry-run', 'help.bank.account.create.option.dry_run');
  optionByKey(create, '--json', 'help.bank.account.create.option.json');
  declareRisk(create, {
    risk: 'escritura',
    agent: false,
    writes: 'bank_accounts (with clabe_encrypted / account_number_encrypted)',
  });
  create.addHelpText('after', EJEMPLOS.accountCreate);
  create.action(
    (
      nombre: string,
      opts: CommonOpts & {
        bank: string; glAccount: string; currency: string; type?: string;
        clabe?: string; accountNumber?: string; routingAch?: string; routingWire?: string;
        satBankCode?: string; branch?: string; swift?: string; iban?: string; dryRun?: boolean;
        foreignBank?: boolean; reason?: string;
      }
    ) =>
      run(async () => {
        const ctx = await entityForWrite(opts);
        const { dryRun } = gateMutation(create, opts as unknown as Record<string, unknown>);
        // The same gate as `edit`'s mark: a missing reason is a usage error (2).
        if (opts.foreignBank === true && !opts.reason?.trim()) {
          throw usageError(t('bank.account.foreign_bank.reason_required'));
        }
        const reviewer = await resolveReviewer(ctx.tenantId, opts.user);

        const r = await createBankAccount(
          entityScope(ctx.tenantId, ctx.entityId),
          {
            accountName: nombre,
            bankName: opts.bank,
            glAccount: opts.glAccount,
            currencyCode: opts.currency,
            accountType: opts.type ? exigirTipo(opts.type) : undefined,
            clabe: opts.clabe ?? null,
            accountNumber: opts.accountNumber ?? null,
            routingAch: opts.routingAch ?? null,
            routingWire: opts.routingWire ?? null,
            satBankCode: opts.satBankCode ?? null,
            bankBranch: opts.branch ?? null,
            swiftCode: opts.swift ?? null,
            iban: opts.iban ?? null,
            foreignBank: opts.foreignBank === true,
          },
          { userId: reviewer.userId, reason: opts.reason ?? null, dryRun }
        );

        if (opts.json) {
          render([fichaComoFila(r.cuenta, false)], { json: true, idField: 'id' });
        } else {
          const p = deps.palette;
          const gl = r.cuenta.glAccount;
          process.stdout.write(
            `${dryRun ? p.yellow('◑') : p.green('✔')} ${p.bold(r.cuenta.accountName)} ` +
              `${p.dim(
                `· ${r.cuenta.bankName} · ${r.cuenta.accountType} · ${r.cuenta.currencyCode}` +
                  (gl ? ` · ${gl.code} ${gl.name}` : '') +
                  (r.cuenta.clabe ? ` · CLABE ${r.cuenta.clabe}` : '')
              )}\n`
          );
        }
        avisar(r.advertencias);
        if (dryRun) {
          process.stderr.write(
            deps.palette.yellow(`  ${t('bank.account.create.dry_run')}\n`)
          );
        }
      })
  );

  // ---- bank account list -------------------------------------------
  const list = describeCommand(
    argumentByKey(account.command('list').alias('listar'), '[query]', 'help.bank.account.list.argument.query'),
    'help.bank.account.list.description'
  );
  withOutput(withSelection(withContext(list)));
  optionByKey(list, `--type <${TIPOS_DE_CUENTA.join('|')}>`, 'help.bank.account.list.option.type');
  optionByKey(list, '--currency <code>', 'help.bank.account.list.option.currency');
  optionByKey(list, '--all-entities', 'help.bank.account.list.option.all_entities');
  declareRisk(list, { risk: 'lectura', agent: true });
  list.addHelpText('after', EJEMPLOS.accountList);
  list.action(
    (busqueda: string | undefined, opts: CommonOpts & { type?: string; currency?: string; allEntities?: boolean }) =>
      run(async () => {
        rechazarOffset(opts, t('bank.offset.narrow_accounts'));
        const ctx = await entityOf(opts);
        // El alcance de inquilino sigue yendo DENTRO del SQL —`entity_id IN
        // (SELECT id FROM legal_entities WHERE tenant_id = $1)`—, nunca
        // filtrando en JS después de traer de más.
        const scope: Scope = opts.allEntities
          ? tenantScope(ctx.tenantId)
          : entityScope(ctx.tenantId, ctx.entityId);

        const tope = opts.all ? undefined : (opts.limit ?? 50);
        const filas = await listBankAccounts(scope, {
          search: busqueda,
          accountType: opts.type ? exigirTipo(opts.type) : undefined,
          currencyCode: opts.currency,
          isActive: estadoDeCuenta(opts.status, opts.all),
          limit: tope,
        });

        render(filas.map(renglonComoFila), {
          ...opts,
          idField: 'id',
          numeric: ['book_balance', 'bank_balance'],
          fields: opts.fields ?? (filas.length ? COLUMNAS_CUENTA.join(',') : undefined),
        });
        avisarTope(filas.length, tope, 'bank account list');
      })
  );

  // ---- bank account show -------------------------------------------
  const show = describeCommand(
    argumentByKey(account.command('show').alias('ver'), '<account>', 'help.bank.account.show.argument.account'),
    'help.bank.account.show.description'
  );
  withOutput(withContext(show));
  optionByKey(show, '--redacted', 'help.bank.account.show.option.redacted');
  declareRisk(show, { risk: 'lectura', agent: true });
  show.addHelpText('after', EJEMPLOS.accountShow);
  show.action((ref: string, opts: CommonOpts & { redacted?: boolean }) =>
    run(async () => {
      const ctx = await entityOf(opts);
      const f = await getBankAccount(entityScope(ctx.tenantId, ctx.entityId), ref);
      const redactado = opts.redacted === true;

      if (!legible(opts)) {
        render([fichaComoFila(f, redactado)], { ...opts, idField: 'id' });
      } else {
        const p = deps.palette;
        const out = process.stdout;
        out.write(
          `\n${p.bold(f.accountName)} ${p.dim(
            `· ${f.bankName}${f.bankBranch ? ` (${f.bankBranch})` : ''} · ${f.accountType}` +
              `${f.esPasivo ? ` · ${t('bank.account.show.liability')}` : ''} · ${f.currencyCode}`
          )}\n\n`
        );
        const linea = (etiqueta: string, valor: string) => {
          if (valor !== '') out.write(`  ${p.dim(etiqueta.padEnd(24))}${valor}\n`);
        };
        // El renglón desaparece cuando el dato NO EXISTE, y dice `(redacted)`
        // cuando existe y se está ocultando: son dos cosas distintas.
        const identificador = (valor: string | null): string =>
          valor === null ? '' : redactado ? p.dim(OCULTO) : valor;
        // CLABE, IBAN y SWIFT/BIC NO PASAN POR EL CATÁLOGO: son los nombres de
        // tres estándares, se escriben igual en los dos idiomas, y una clave
        // cuya traducción es la fuente copiada es lo que
        // `tests/i18n/sync.spec.ts` §5 rechaza por su nombre. Es la misma
        // decisión —y por la misma razón— que ya se tomó con `hash` en
        // `bank reconciliation approve`. Los otros quince rótulos sí van al
        // catálogo: estaban en inglés, que el carril del idioma no cuenta
        // porque mide español, y aun así dejaban la ficha en inglés al
        // operador que pide es-MX.
        linea('CLABE', identificador(f.clabe));
        linea(t('bank.account.show.label.account_number'), identificador(f.accountNumber));
        linea('IBAN', identificador(f.iban));
        linea(
          t('bank.account.show.label.routing'),
          f.routingEnArchivo ? t('bank.account.show.routing_on_file') : ''
        );
        linea(t('bank.account.show.label.sat_bank_key'), f.satBankCode ?? '');
        linea(t('bank.account.show.label.foreign_bank'), f.foreignBank ? t('bank.account.show.foreign_bank_marked') : '');
        linea('SWIFT/BIC', f.swiftCode ?? '');
        linea(
          t('bank.account.show.label.gl_account'),
          f.glAccount
            ? `${f.glAccount.code} ${f.glAccount.name}`
            : p.red(t('bank.account.show.gl_unmapped'))
        );
        out.write('\n');
        linea(t('bank.account.show.label.book_balance'), f.saldoLibro);
        linea(
          t('bank.account.show.label.bank_balance'),
          f.saldoBanco ?? p.dim(t('bank.account.show.bank_balance_never_synced'))
        );
        linea(t('bank.account.show.label.difference'), f.diferencia ?? '');
        linea(
          t('bank.account.show.label.last_reconciled'),
          f.ultimaConciliacionAprobada ?? p.dim(t('bank.account.show.never_reconciled'))
        );
        linea(
          t('bank.account.show.label.status'),
          f.isActive
            ? t('bank.account.show.status_active')
            : t('bank.account.show.status_archived')
        );
        out.write('\n');
        // Ni firmantes ni límites: no hay columnas ni tablas para ninguno de
        // los dos (`bank signer` y `bank limit` son fase 3). Se omiten en vez
        // de inventarles una forma vacía que luego habría que migrar.
      }
      avisar(f.advertencias);
    })
  );

  // ---- bank account edit -------------------------------------------
  const edit = describeCommand(
    argumentByKey(account.command('edit').alias('editar'), '<account>', 'help.bank.account.edit.argument.account'),
    'help.bank.account.edit.description'
  );
  withContext(edit);
  optionByKey(edit, '--name <text>', 'help.bank.account.edit.option.name');
  optionByKey(edit, '--bank <name>', 'help.bank.account.edit.option.bank');
  optionByKey(edit, '--branch <text>', 'help.bank.account.edit.option.branch');
  optionByKey(edit, `--type <${TIPOS_DE_CUENTA.join('|')}>`, 'help.bank.account.edit.option.type');
  optionByKey(edit, '--currency <code>', 'help.bank.account.edit.option.currency');
  optionByKey(edit, '--clabe <18 digits>', 'help.bank.account.edit.option.clabe');
  optionByKey(edit, '--account-number <number>', 'help.bank.account.edit.option.account_number');
  optionByKey(edit, '--routing-ach <9 digits>', 'help.bank.account.edit.option.routing_ach');
  optionByKey(edit, '--routing-wire <9 digits>', 'help.bank.account.edit.option.routing_wire');
  optionByKey(edit, '--sat-bank-code <ccc>', 'help.bank.account.edit.option.sat_bank_code');
  optionByKey(edit, '--swift <code>', 'help.bank.account.edit.option.swift');
  optionByKey(edit, '--iban <code>', 'help.bank.account.edit.option.iban');
  // MNE-001-502 · declared as a pair, so commander leaves it undefined when
  // neither is passed: the mark is only ever what a person wrote.
  optionByKey(edit, '--foreign-bank', 'help.bank.account.edit.option.foreign_bank');
  optionByKey(edit, '--no-foreign-bank', 'help.bank.account.edit.option.no_foreign_bank');
  optionByKey(edit, '--reason <text>', 'help.bank.account.edit.option.reason');
  optionByKey(edit, '--dry-run', 'help.bank.account.edit.option.dry_run');
  // The one generic flag here worded as the kernel words it, and it does just
  // that (it skips the confirmation the action asks), so it takes cli.flag.yes.
  optionByKey(edit, '-y, --yes', 'cli.flag.yes');
  optionByKey(edit, '--json', 'help.bank.account.edit.option.json');
  // El catálogo (fila 1140) clasifica esta hoja `irreversible` y pide además
  // `--idempotency-key` y una SEGUNDA APROBACIÓN de otro usuario. Se declara
  // `escritura` porque es lo que la orden de este tramo comete, y las dos
  // diferencias quedan dichas aquí en vez de calladas: no hay clave de
  // idempotencia —no la habría cómo honrar sin `idempotency_keys` en la ruta, y
  // una bandera aceptada y no leída es peor que ninguna— y no hay segunda
  // firma, porque no existe tabla donde registrarla. Lo que sí hay: `--reason`
  // obligatorio para los tres identificadores, bitácora campo por campo con el
  // antes y el después ENMASCARADOS, y una confirmación cuando el dato que
  // cambia es aquel por el que sale el dinero.
  declareRisk(edit, {
    risk: 'escritura',
    agent: false,
    writes: 'bank_accounts + audit_log (field by field, with the identifiers masked)',
  });
  edit.addHelpText('after', EJEMPLOS.accountEdit);
  edit.action(
    (
      ref: string,
      opts: CommonOpts & {
        name?: string; bank?: string; branch?: string; type?: string; currency?: string;
        clabe?: string; accountNumber?: string; routingAch?: string; routingWire?: string;
        satBankCode?: string; swift?: string; iban?: string; foreignBank?: boolean;
        reason?: string; dryRun?: boolean; yes?: boolean;
      }
    ) =>
      run(async () => {
        const ctx = await entityForWrite(opts);
        const { dryRun } = gateMutation(edit, opts as unknown as Record<string, unknown>);

        const patch: ParcheCuenta = {};
        if (opts.name !== undefined) patch.accountName = opts.name;
        if (opts.bank !== undefined) patch.bankName = opts.bank;
        if (opts.branch !== undefined) patch.bankBranch = opcionalNulo(opts.branch) ?? null;
        if (opts.type !== undefined) patch.accountType = exigirTipo(opts.type);
        if (opts.currency !== undefined) patch.currencyCode = opts.currency;
        if (opts.satBankCode !== undefined) patch.satBankCode = opcionalNulo(opts.satBankCode) ?? null;
        if (opts.swift !== undefined) patch.swiftCode = opcionalNulo(opts.swift) ?? null;
        if (opts.iban !== undefined) patch.iban = opcionalNulo(opts.iban) ?? null;
        if (opts.foreignBank !== undefined) patch.foreignBank = opts.foreignBank;

        const sensibles: string[] = [];
        if (opts.clabe !== undefined) {
          patch.clabe = opcionalNulo(opts.clabe) ?? null;
          sensibles.push('--clabe');
        }
        if (opts.accountNumber !== undefined) {
          patch.accountNumber = opcionalNulo(opts.accountNumber) ?? null;
          sensibles.push('--account-number');
        }
        if (opts.routingAch !== undefined) {
          patch.routingAch = opcionalNulo(opts.routingAch) ?? null;
          sensibles.push('--routing-ach');
        }
        if (opts.routingWire !== undefined) {
          patch.routingWire = opcionalNulo(opts.routingWire) ?? null;
          sensibles.push('--routing-wire');
        }

        if (Object.keys(patch).length === 0) {
          throw usageError(t('bank.account.edit.nothing_to_change'));
        }
        // El servicio también lo exige, y ahí es una ValidationError (4). Aquí
        // se adelanta como error de USO (2), que es lo que de verdad pasó:
        // falta una bandera, no falla una regla contable.
        if (sensibles.length && !opts.reason?.trim()) {
          throw usageError(
            t('bank.account.edit.reason_required', {
              fields: sensibles.join(', '),
              sensitive: CAMPOS_SENSIBLES.join(', '),
            })
          );
        }
        // MNE-001-502 · the mark, in either direction, the same way: a missing
        // flag is a usage error (2); the service's ValidationError backs it.
        if (opts.foreignBank !== undefined && !opts.reason?.trim()) {
          throw usageError(t('bank.account.foreign_bank.reason_required'));
        }
        if (sensibles.length && !dryRun && opts.yes !== true) {
          const ok = await ask(
            t('bank.account.edit.confirm', { fields: sensibles.join(', '), account: ref })
          );
          if (!ok) throw abortedByUser(t('bank.aborted.no_changes'));
        }

        const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
        const r = await updateBankAccount(entityScope(ctx.tenantId, ctx.entityId), ref, patch, {
          userId: reviewer.userId,
          reason: opts.reason ?? null,
          dryRun,
        });

        if (opts.json) {
          render(
            r.cambios.map((c) => ({ field: c.campo, before: c.antes, after: c.despues })),
            { json: true, idField: 'field' }
          );
        } else if (r.cambios.length === 0) {
          process.stderr.write(deps.palette.dim(`  ${t('bank.account.edit.nothing_changed')}\n`));
        } else {
          const p = deps.palette;
          process.stdout.write(
            `${dryRun ? p.yellow('◑') : p.green('✔')} ${p.bold(r.cuenta.accountName)} ` +
              `${p.dim(`· ${t('bank.account.edit.fields_changed', { count: r.cambios.length })}`)}\n`
          );
          render(
            r.cambios.map((c) => ({ field: c.campo, before: c.antes, after: c.despues })),
            { format: 'table', idField: 'field' }
          );
        }
        avisar(r.advertencias);
        if (dryRun) {
          process.stderr.write(
            deps.palette.yellow(`  ${t('bank.account.edit.dry_run')}\n`)
          );
        }
      })
  );

  // ---- bank account set --------------------------------------------
  const set = describeCommand(
    argumentByKey(account.command('set').alias('fijar'), '<account>', 'help.bank.account.set.argument.account'),
    'help.bank.account.set.description'
  );
  withContext(set);
  withForce(set);
  optionByKey(set, '--gl-account <code>', 'help.bank.account.set.option.gl_account', { mandatory: true });
  optionByKey(set, '--reason <text>', 'help.bank.account.set.option.reason');
  optionByKey(set, '--dry-run', 'help.bank.account.set.option.dry_run');
  optionByKey(set, '--json', 'help.bank.account.set.option.json');
  declareRisk(set, {
    risk: 'escritura',
    agent: false,
    writes: 'bank_accounts.gl_account_id + audit_log',
  });
  set.addHelpText('after', EJEMPLOS.accountSet);
  set.action(
    (ref: string, opts: CommonOpts & { glAccount: string; reason?: string; force?: boolean; dryRun?: boolean }) =>
      run(async () => {
        const ctx = await entityForWrite(opts);
        // La compuerta es la que exige --reason con --force: ese es exactamente
        // su trabajo, y duplicar la comprobación aquí sería la segunda copia
        // que diverge en la primera prisa.
        const { dryRun, reason } = gateMutation(set, opts as unknown as Record<string, unknown>);
        const reviewer = await resolveReviewer(ctx.tenantId, opts.user);

        const r = await setBankGlMapping(
          entityScope(ctx.tenantId, ctx.entityId),
          ref,
          opts.glAccount,
          { userId: reviewer.userId, reason: reason ?? null, force: opts.force === true, dryRun }
        );

        if (opts.json) {
          render(
            [
              {
                account: r.cuenta.accountName,
                previous: r.anterior ? `${r.anterior.code} ${r.anterior.name}` : '',
                current: `${r.nueva.code} ${r.nueva.name}`,
                posted_lines: r.movimientosPosteados,
                forced: r.forzado,
                changed: r.cambio,
                dry_run: r.dryRun,
                id: r.cuenta.id,
              },
            ],
            { json: true, idField: 'id' }
          );
        } else {
          const p = deps.palette;
          if (!r.cambio) {
            process.stderr.write(
              p.dim(
                `  ${t('bank.account.set.already_mapped', {
                  account: r.cuenta.accountName,
                  gl: r.nueva.code,
                })}\n`
              )
            );
          } else {
            process.stdout.write(
              `${r.dryRun ? p.yellow('◑') : p.green('✔')} ${p.bold(r.cuenta.accountName)} ` +
                `${p.dim(
                  `· ${r.anterior ? `${r.anterior.code} → ` : ''}${r.nueva.code} ${r.nueva.name}` +
                    (r.forzado
                      ? ` · ${t('bank.account.set.forced', { count: r.movimientosPosteados })}`
                      : '')
                )}\n`
            );
          }
        }
        avisar(r.advertencias);
      })
  );

  // ---- bank statement import ---------------------------------------
  const importar = describeCommand(
    argumentByKey(
      statement.command('import').alias('importar'),
      '<file...>',
      'help.bank.statement.import.argument.file'
    ),
    'help.bank.statement.import.description'
  );
  withContext(importar);
  optionByKey(importar, '--account <ref>', 'help.bank.statement.import.option.account', { mandatory: true });
  optionByKey(
    importar,
    `--format <${FORMATOS_DEL_CATALOGO.map((f) => f.nombre).join('|')}>`,
    'help.bank.statement.import.option.format'
  );
  optionByKey(importar, '--profile <name>', 'help.bank.statement.import.option.profile');
  optionByKey(importar, '--dir <path>', 'help.bank.statement.import.option.dir');
  optionByKey(importar, '--closing-balance <amount>', 'help.bank.statement.import.option.closing_balance');
  optionByKey(importar, '--dry-run', 'help.bank.statement.import.option.dry_run');
  optionByKey(importar, '--json', 'help.bank.statement.import.option.json');
  // ESCRITURA + IA ✓, y `declareRisk` sólo lo admite con `draftOnly`. Aquí es
  // HONESTO y no una concesión: todo lo que este comando escribe es staging
  // bancario (`bank_statements`, `bank_transactions`) y no hay camino desde
  // aquí al mayor por ninguna bandera. El asiento nace en el cotejo y en la
  // conciliación, que son otros verbos con otra aprobación humana. Es lo que
  // la fila 1161 del catálogo promete en negritas, y la razón por la que el
  // agente puede traer un extracto sin que nadie lo autorice: lo peor que
  // puede hacer es dejar un documento que un humano tendrá que mirar.
  declareRisk(importar, {
    risk: 'escritura',
    agent: true,
    draftOnly: true,
    writes: 'bank_statements and bank_transactions (bank staging); NEVER journal_entries',
  });
  importar.addHelpText('after', EJEMPLOS.statementImport);
  importar.action(
    (
      archivos: string[],
      opts: CommonOpts & {
        account: string; format?: string; profile?: string; dir?: string;
        closingBalance?: string; dryRun?: boolean;
      }
    ) =>
      run(async () => {
        const ctx = await entityForWrite(opts);
        const { dryRun } = gateMutation(importar, opts as unknown as Record<string, unknown>);
        const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
        const rutas = archivosAImportar(archivos, opts.dir);
        const cuenta = await resolverCuentaBancaria(ctx.entityId, opts.account);

        const hechos: ResultadoImportacion[] = [];
        const fallidos: Array<{ archivo: string; err: unknown }> = [];
        for (const ruta of rutas) {
          try {
            hechos.push(
              await importarEstadoDeCuenta(
                { entityId: ctx.entityId, userId: reviewer.userId, bankAccountId: cuenta.id, ruta },
                {
                  formato: opts.format,
                  perfil: opts.profile,
                  saldoFinalEsperado: opts.closingBalance
                    ? exigirImporte('--closing-balance', opts.closingBalance)
                    : undefined,
                  dryRun,
                  leer: leerConParsers,
                }
              )
            );
          } catch (err) {
            // Un solo archivo se comporta como cualquier otro comando: el error
            // sube y su código de salida es el suyo (un duplicado es 6, no 1).
            // Con varios eso no cabe, así que se informan TODOS y se sale con el
            // código del primero: un lote a medias que saliera 0 escondería
            // justo lo que hay que ir a mirar.
            //
            // MNE-001-671: a file that brings nothing new is refused with its
            // counts, and `--json` owes them on stdout as a row, so with
            // `--json` that one refusal is listed here even when it is alone.
            if (rutas.length === 1 && !(opts.json && err instanceof StatementHoldsNothingNewError)) throw err;
            fallidos.push({ archivo: path.basename(ruta), err });
          }
        }

        const p = deps.palette;
        if (opts.json) {
          const refused = fallidos.flatMap((f): Record<string, unknown>[] => {
            if (!(f.err instanceof StatementHoldsNothingNewError)) return [];
            const v = f.err.verdict;
            return [{
              statement_id: '',
              stored: false,
              file: v.file,
              sha256: v.sha256,
              account: v.account.name,
              read: v.linesRead,
              imported: 0,
              duplicated: v.duplicates,
              skipped: v.skipped,
              existing_statements: v.existingStatements,
              dry_run: v.dryRun,
            }];
          });
          render(
            hechos.map((r): Record<string, unknown> => ({
              statement_id: r.statementId,
              stored: true,
              file: r.archivo,
              sha256: r.sha256,
              format: r.formato,
              profile: r.perfil ?? '',
              account: r.cuenta.nombre,
              number: r.numeroDeEstado ?? '',
              period: `${r.periodoInicio}..${r.periodoFin}`,
              currency: r.moneda,
              opening: r.saldoInicial,
              closing: r.saldoFinal,
              read: r.lineasLeidas,
              imported: r.importadas,
              duplicated: r.duplicadas,
              skipped: r.skipped,
              overlaps: r.overlaps,
              overlap_policy: r.overlapPolicy,
              findings: r.hallazgos.length,
              dry_run: r.ensayo,
            })).concat(refused),
            { json: true, idField: 'statement_id' }
          );
        } else {
          for (const r of hechos) {
            process.stdout.write(
              `${r.ensayo ? p.yellow('◑') : p.green('✔')} ${p.bold(r.archivo)} ` +
                `${p.dim(
                  `· ${r.cuenta.nombre} · ${r.periodoInicio}..${r.periodoFin} · ` +
                    `${r.saldoInicial} → ${r.saldoFinal} ${r.moneda} · ` +
                    t('bank.import.counts', { added: r.importadas, duplicated: r.duplicadas })
                )}\n`
            );
          }
        }

        for (const r of hechos) {
          avisar(r.avisos);
          if (r.hallazgos.length) {
            process.stderr.write(
              p.yellow(
                `  ${t('bank.import.findings', {
                  file: r.archivo,
                  count: r.hallazgos.length,
                })}\n`
              )
            );
            for (const h of r.hallazgos) {
              process.stderr.write(`    ${h.severity === 'blocking' ? p.red('✘') : p.yellow('!')} ${h.check}: ${textIn(h.detalle, getLanguage())}\n`);
            }
          }
        }
        if (dryRun) {
          process.stderr.write(p.yellow(`  ${t('bank.import.dry_run')}\n`));
        }
        process.stderr.write(p.dim(`  ${t('bank.import.staging_note')}\n`));

        if (fallidos.length) {
          for (const f of fallidos) {
            const message = f.err instanceof AppError ? f.err.localized() : (f.err as Error).message;
            process.stderr.write(`${p.red('✘')} ${f.archivo}: ${message}\n`);
          }
          return exitCodeFor(fallidos[0].err);
        }
      })
  );

  // ---- bank statement list -----------------------------------------
  const statementList = describeCommand(
    statement.command('list').alias('listar'),
    'help.bank.statement.list.description'
  );
  withOutput(withSelection(withContext(statementList)));
  // `--since`/`--until` sueltas y no con `withTime()`: el grupo entero arrastra
  // `--period`, `--as-of` y `--date-basis`, y un estado de cuenta no tiene base
  // de fecha que elegir —su fecha ES su periodo—. Declarar cinco banderas para
  // rechazar tres es peor superficie que declarar dos; el diccionario gobierna
  // la grafía y la forma corta (ninguna), no el grupo. Mismo criterio que
  // `ap reconcile` con `--as-of`.
  optionByKey(statementList, '--account <ref>', 'help.bank.statement.list.option.account');
  optionByKey(statementList, '--since <date>', 'help.bank.statement.list.option.since');
  optionByKey(statementList, '--until <date>', 'help.bank.statement.list.option.until');
  declareRisk(statementList, { risk: 'lectura', agent: true });
  statementList.addHelpText('after', EJEMPLOS.statementList);
  statementList.action((opts: CommonOpts & { account?: string; since?: string; until?: string }) =>
    run(async () => {
      rechazarOffset(opts, t('bank.offset.narrow_statements'));
      // Un estado de cuenta no tiene ciclo de vida: su único veredicto —la
      // cadena de saldos— se CALCULA al leerlo y vive en la columna `chain`.
      // Aceptar `-s` en silencio haría creer que se filtró por algo.
      if (opts.status?.length) {
        throw usageError(t('bank.statement.list.status_not_applicable'));
      }
      const ctx = await entityOf(opts);
      const tope = opts.all ? MAX_STATEMENTS_LISTED : (opts.limit ?? 50);
      const filas = await listarEstadosDeCuenta(ctx.entityId, {
        account: opts.account,
        since: opts.since ? exigirFecha('--since', opts.since) : undefined,
        until: opts.until ? exigirFecha('--until', opts.until) : undefined,
        limit: tope,
      });

      render(filas.map(estadoComoFila), {
        ...opts,
        idField: 'id',
        numeric: ['opening', 'closing', 'lines', 'stored'],
        fields: opts.fields ?? (filas.length ? COLUMNAS_ESTADO.join(',') : undefined),
      });
      avisarTope(filas.length, tope, 'bank statement list', MAX_STATEMENTS_LISTED);

      const rotas = filas.filter((s) => !s.cadenaDeSaldos.cuadra);
      if (rotas.length) {
        process.stderr.write(
          deps.palette.yellow(
            `${t('bank.statement.list.broken_chains', { count: rotas.length })}\n`
          )
        );
      }
    })
  );

  // ---- bank statement show -----------------------------------------
  const statementShow = describeCommand(
    argumentByKey(statement.command('show').alias('ver'), '<id>', 'help.bank.statement.show.argument.id'),
    'help.bank.statement.show.description'
  );
  withOutput(withContext(statementShow));
  optionByKey(statementShow, '--lines', 'help.bank.statement.show.option.lines');
  optionByKey(statementShow, '-n, --limit <n>', 'help.bank.statement.show.option.limit', {
    parser: enteroPositivo('--limit'),
  });
  declareRisk(statementShow, { risk: 'lectura', agent: true });
  statementShow.addHelpText('after', EJEMPLOS.statementShow);
  statementShow.action((id: string, opts: CommonOpts & { lines?: boolean }) =>
    run(async () => {
      const ctx = await entityOf(opts);
      const d = await obtenerEstadoDeCuenta(ctx.entityId, id, {
        lineas: opts.lines === true,
        limiteLineas: opts.limit,
      });

      const cabecera: Row = {
        ...estadoComoFila(d),
        entity_id: d.entityId,
        file: d.archivo ?? '',
        sha256: d.sha256,
        imported_by: d.importadoPor,
        chain_sum: d.cadenaDeSaldos.suma,
        chain_expected: d.cadenaDeSaldos.esperado,
        chain_difference: d.cadenaDeSaldos.diferencia,
        // Las líneas van ANIDADAS y no en un segundo `render`: dos llamadas
        // escribirían dos sobres JSON pegados en stdout, y eso no es JSON. Un
        // documento por invocación, siempre.
        ...(d.lineas ? { lines: d.lineas, lines_omitted: d.lineasOmitidas } : {}),
      };

      if (!legible(opts)) {
        render([cabecera], { ...opts, idField: 'id' });
        return;
      }

      const p = deps.palette;
      const out = process.stdout;
      out.write(
        `\n${p.bold(d.numeroDeEstado ?? d.id)} ${p.dim(
          `· ${d.cuenta} · ${d.periodoInicio}..${d.periodoFin} · ${d.formato}` +
            (d.perfil ? ` (${d.perfil})` : '')
        )}\n\n`
      );
      const linea = (etiqueta: string, valor: string) =>
        out.write(`  ${p.dim(etiqueta.padEnd(22))}${valor}\n`);
      linea('Opening', `${d.saldoInicial} ${d.moneda}`);
      linea('Closing', `${d.saldoFinal} ${d.moneda}`);
      linea('Lines (document)', String(d.lineCount));
      linea('Lines (stored)', String(d.lineasEnBase));
      linea('File', d.archivo ?? '—');
      linea('sha256', d.sha256);
      linea('Imported', d.importadoEl);
      out.write(
        d.cadenaDeSaldos.cuadra
          ? `\n${p.green('✔')} ${t('bank.statement.show.chain_closes')}\n`
          : `\n${p.red('✘')} ${t('bank.statement.show.chain_off', {
              difference: p.bold(d.cadenaDeSaldos.diferencia), opening: d.saldoInicial, sum: d.cadenaDeSaldos.suma,
              expected: d.cadenaDeSaldos.esperado, declared: d.cadenaDeSaldos.declarado,
            })}\n`
      );
      if (d.lineCount !== d.lineasEnBase) {
        process.stderr.write(
          p.yellow(
            `  ${t('bank.statement.show.line_count_mismatch', {
              document: d.lineCount,
              stored: d.lineasEnBase,
            })}\n`
          )
        );
      }
      if (d.lineas) {
        out.write(`\n${p.bold('Lines')} ${p.dim(`(${d.lineas.length})`)}\n`);
        render(d.lineas as unknown as Row[], {
          format: 'table',
          idField: 'id',
          numeric: ['importe'],
          fields: 'fecha,fechaValor,tipo,importe,descripcion,referencia,cotejada,overlap',
        });
        if (d.lineasOmitidas > 0) {
          process.stderr.write(
            p.yellow(`  ${t('bank.statement.show.lines_omitted', { count: d.lineasOmitidas })}\n`)
          );
        }
      }
    })
  );

  // ---- bank statement check ----------------------------------------
  const check = describeCommand(
    argumentByKey(statement.command('check').alias('verificar'), '[id]', 'help.bank.statement.check.argument.id'),
    'help.bank.statement.check.description'
  );
  withStrict(withOutput(withContext(check)));
  optionByKey(check, '--check [names]', 'help.bank.statement.check.option.check', {
    params: { checks: STATEMENT_CHECK_NAMES.join(', ') },
  });
  optionByKey(check, '-a, --all', 'help.bank.statement.check.option.all');
  optionByKey(check, '--account <ref>', 'help.bank.statement.check.option.account');
  optionByKey(check, '--since <date>', 'help.bank.statement.check.option.since');
  declareRisk(check, { risk: 'lectura', agent: true });
  check.addHelpText('after', EJEMPLOS.statementCheck);
  check.action(
    (id: string | undefined, opts: CommonOpts & { check?: string | boolean; account?: string; since?: string }) =>
      run(async () => {
        // `--check` a secas es el catálogo de la batería y no toca la base: la
        // pregunta «¿qué se puede verificar?» no debería costar una conexión.
        if (opts.check === true) {
          render(
            STATEMENT_CHECK_NAMES.map((n) => ({ check: n })),
            { ...opts, idField: 'check' }
          );
          return;
        }
        const ctx = await entityOf(opts);
        const r = await verificarEstadosDeCuenta(ctx.entityId, id, {
          checks: typeof opts.check === 'string' ? opts.check.split(',') : undefined,
          account: opts.account,
          since: opts.since ? exigirFecha('--since', opts.since) : undefined,
          all: opts.all === true,
        });

        const p = deps.palette;
        const filas = r.estados.flatMap((e) =>
          e.hallazgos.map((h) => hallazgoComoFila(h, e.numeroDeEstado ?? e.id, e.cuenta))
        );

        if (!legible(opts)) {
          render(filas, { ...opts, idField: 'reference' });
        } else {
          const out = process.stdout;
          out.write(
            `\n${p.bold(t('bank.statement.check.title'))} ${p.dim(
              t('bank.statement.check.scope', { statements: r.estados.length, checks: r.checks.length, names: r.checks.join(', ') })
            )}\n\n`
          );
          for (const e of r.estados) {
            const roto = e.hallazgos.some((h) => h.severity === 'blocking');
            out.write(
              `  ${roto ? p.red('✘') : e.hallazgos.length ? p.yellow('!') : p.green('✔')} ` +
                `${p.bold(e.numeroDeEstado ?? e.id)} ${p.dim(`· ${e.cuenta} · ${e.periodoInicio}..${e.periodoFin}`)}\n`
            );
            for (const h of e.hallazgos) {
              out.write(
                `      ${h.severity === 'blocking' ? p.red('blocking') : p.yellow('warning ')} ` +
                  `${p.bold(h.check)} — ${textIn(h.detalle, getLanguage())}\n`
              );
            }
          }
          out.write(
            r.cuadra
              ? `\n${p.green('✔')} ${t('bank.statement.check.clean', { warnings: r.advertencias })}\n`
              : `\n${p.red('✘')} ${t('bank.statement.check.findings', { blocking: r.bloqueantes, warnings: r.advertencias })}\n`
          );
        }

        if (r.omitidos > 0) {
          process.stderr.write(
            p.yellow(`\n${t('bank.statement.check.skipped', { count: r.omitidos })}\n`)
          );
        }
        // 4 es «encontré algo», no «fallé»: es lo que permite que esto entre en
        // un guion de cierre sin envolverlo. Un check que NO PUDO correr sale
        // 1/2/3, nunca 4, y de eso se encargan los errores que suben.
        return checkExitCode(
          { blocking: r.bloqueantes, warning: r.advertencias },
          { strict: opts.strict === true }
        );
      })
  );

  // ============================================================
  // F05b · LOS DOS LADOS Y EL COTEJO
  // ============================================================

  const transaction = describeCommand(
    bank.command('transaction').alias('movimiento'),
    'help.bank.transaction.description'
  );

  const bookItem = describeCommand(
    bank.command('book-item').alias('partida-libros'),
    'help.bank.book_item.description'
  );

  const match = describeCommand(bank.command('match').alias('cotejo'), 'help.bank.match.description');

  // ---- bank transaction list ---------------------------------------
  const txList = describeCommand(
    argumentByKey(
      transaction.command('list').alias('listar'),
      '[query]',
      'help.bank.transaction.list.argument.query'
    ),
    'help.bank.transaction.list.description'
  );
  withOutput(withSelection(withContext(txList)));
  optionByKey(txList, '--account <ref>', 'help.bank.transaction.list.option.account');
  optionByKey(txList, '--since <date>', 'help.bank.transaction.list.option.since');
  optionByKey(txList, '--until <date>', 'help.bank.transaction.list.option.until');
  optionByKey(txList, '--unmatched', 'help.bank.transaction.list.option.unmatched');
  optionByKey(txList, '--direction <in|out>', 'help.bank.transaction.list.option.direction');
  optionByKey(txList, `--type <${TIPOS_DE_MOVIMIENTO.join('|')}>`, 'help.bank.transaction.list.option.type');
  declareRisk(txList, { risk: 'lectura', agent: true });
  txList.addHelpText('after', EJEMPLOS.txList);
  txList.action(
    (
      consulta: string | undefined,
      opts: CommonOpts & { account?: string; since?: string; until?: string; unmatched?: boolean; direction?: string; type?: string }
    ) =>
      run(async () => {
        const ctx = await entityOf(opts);
        // A diferencia de las otras dos listas de la familia, ésta SÍ pagina por
        // desplazamiento: su consulta la escribe este tramo y ordena por fecha
        // con el id de desempate, así que `--offset` significa algo y no hay
        // razón para rechazarlo.
        const q = consulta ? consultaDeMovimientos(consulta) : undefined;
        const tope = opts.all ? MAX_TRANSACTIONS_LISTED : (opts.limit ?? 50);

        const filas = await listarMovimientos(ctx.entityId, {
          account: opts.account,
          since: opts.since ? exigirFecha('--since', opts.since) : undefined,
          until: opts.until ? exigirFecha('--until', opts.until) : undefined,
          cotejada: estadoDeCotejo(opts.status, opts.unmatched),
          direccion: opts.direction ? exigirDireccion(opts.direction) : undefined,
          tipo: opts.type ? exigirTipoDeMovimiento(opts.type) : undefined,
          texto: q?.texto,
          importes: q?.importes,
          limit: tope,
          offset: opts.offset,
        });

        render(filas.map(movimientoComoFila), {
          ...opts,
          idField: 'id',
          numeric: ['amount', 'confidence'],
          fields: opts.fields ?? (filas.length ? COLUMNAS_MOVIMIENTO.join(',') : undefined),
        });
        avisarTope(filas.length, tope, 'bank transaction list', MAX_TRANSACTIONS_LISTED);
      })
  );

  // ---- bank transaction show ---------------------------------------
  const txShow = describeCommand(
    argumentByKey(transaction.command('show').alias('ver'), '<id>', 'help.bank.transaction.show.argument.id'),
    'help.bank.transaction.show.description'
  );
  withOutput(withContext(txShow));
  optionByKey(txShow, '--raw', 'help.bank.transaction.show.option.raw');
  declareRisk(txShow, { risk: 'lectura', agent: true });
  txShow.addHelpText('after', EJEMPLOS.txShow);
  txShow.action((id: string, opts: CommonOpts & { raw?: boolean }) =>
    run(async () => {
      const ctx = await entityOf(opts);
      const crudo = opts.raw === true;
      const m = await obtenerMovimiento(ctx.entityId, id, { crudo });

      if (!legible(opts)) {
        render([fichaMovimientoComoFila(m, crudo)], { ...opts, idField: 'id' });
      } else {
        const p = deps.palette;
        const out = process.stdout;
        out.write(
          `\n${p.bold(m.importe)} ${p.dim(
            `${m.moneda} · ${m.fecha} · ${m.cuenta} · ${m.tipo}` +
              (m.cotejada ? '' : ` · ${p.yellow(t('bank.transaction.show.unmatched'))}`)
          )}\n\n`
        );
        const linea = (etiqueta: string, valor: string) => {
          if (valor !== '') out.write(`  ${p.dim(etiqueta.padEnd(22))}${valor}\n`);
        };
        linea('Description', m.descripcion ?? '');
        linea('Counterparty', m.contraparte ?? '');
        linea('Category', m.categoria ?? '');
        linea('Bank reference', m.referencia ?? '');
        linea('Value date', m.fechaValor ?? '');
        linea(
          'Statement',
          m.estadoDeCuenta ? `${m.estadoDeCuenta.numero ?? m.estadoDeCuenta.id} · ${m.estadoDeCuenta.periodo}` : ''
        );
        linea('content_hash', m.contentHash);
        linea('Imported', m.importadoEl);
        out.write('\n');

        if (m.cotejos.length === 0) {
          out.write(`  ${p.dim(t('bank.transaction.show.no_match'))}\n`);
        } else {
          out.write(`  ${p.bold('Matches')} ${p.dim(`(${m.cotejos.length})`)}\n`);
          for (const c of m.cotejos) {
            out.write(
              `    ${p.green('✔')} ${c.tipo} ${c.entidadId} ${p.dim(
                `· ${c.importe}${c.parcial ? ' (partial)' : ''} · ${c.origen}` +
                  (c.groupId ? ` · group ${c.groupId}` : '')
              )}\n`
            );
          }
        }
        if (crudo) {
          out.write(`\n  ${p.bold('raw_data')}\n${JSON.stringify(m.crudo, null, 2)}\n`);
        }
        // La fila 1199 promete además clave de rastreo, CLABE y RFC de la
        // contraparte y número de cheque. No existen: `raw_data` está ahí desde
        // la 003 y no hay extractores ni columnas donde poner lo extraído.
        // Decirlo es más honesto que enseñar cuatro renglones vacíos, que se
        // leerían como «este movimiento no los trae».
        process.stderr.write(
          p.dim(
            `  ${t('bank.transaction.show.no_extractors', {
              fields: CAMPOS_SIN_EXTRACTOR.join(', '),
            })}\n`
          )
        );
      }
    })
  );

  // ---- bank transaction reclassify ---------------------------------
  // The importer classifies by bank code, description and sign, and it can be
  // wrong. `transaction_type` is what `bank fee post` and `bank interest post`
  // read, so without this leaf a misclassified commission could only be fixed
  // with SQL (#95).
  const txReclassify = describeCommand(
    argumentByKey(
      transaction.command('reclassify').alias('reclasificar'),
      '<id>',
      'help.bank.transaction.reclassify.argument.id'
    ),
    'help.bank.transaction.reclassify.description'
  );
  withContext(txReclassify);
  optionByKey(
    txReclassify,
    `--type <${TIPOS_DE_MOVIMIENTO.join('|')}>`,
    'help.bank.transaction.reclassify.option.type',
    { mandatory: true }
  );
  optionByKey(txReclassify, '--reason <text>', 'help.bank.transaction.reclassify.option.reason');
  optionByKey(txReclassify, '--dry-run', 'help.bank.transaction.reclassify.option.dry_run');
  optionByKey(txReclassify, '--json', 'help.bank.transaction.reclassify.option.json');
  // ✗: calling a charge a fee decides that `bank fee post` will book it as an
  // expense with creditable VAT. That is a fiscal treatment, and a person
  // chooses it.
  declareRisk(txReclassify, {
    risk: 'escritura',
    agent: false,
    writes: 'bank_transactions.transaction_type + audit_log',
  });
  txReclassify.addHelpText('after', EJEMPLOS.txReclassify);
  txReclassify.action(
    (id: string, opts: CommonOpts & { type: string; reason?: string; dryRun?: boolean }) =>
      run(async () => {
        const ctx = await entityForWrite(opts);
        const { dryRun, reason } = gateMutation(txReclassify, opts as unknown as Record<string, unknown>);
        const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
        const r = await reclassifyTransaction(ctx.entityId, id, opts.type, {
          userId: reviewer.userId,
          reason: reason ?? null,
          dryRun,
        });
        render(
          [
            {
              id: r.id,
              amount: r.amount,
              previous_type: r.previousType,
              type: r.type,
              changed: r.changed,
              dry_run: r.dryRun,
            },
          ],
          { ...opts, idField: 'id', numeric: ['amount'] }
        );
      })
  );

  // ---- bank book-item list -----------------------------------------
  const bookList = describeCommand(
    argumentByKey(bookItem.command('list').alias('listar'), '<account>', 'help.bank.book_item.list.argument.account'),
    'help.bank.book_item.list.description'
  );
  withOutput(withSelection(withContext(bookList)));
  optionByKey(bookList, '--since <date>', 'help.bank.book_item.list.option.since');
  optionByKey(bookList, '--until <date>', 'help.bank.book_item.list.option.until');
  optionByKey(bookList, '--over-days <n>', 'help.bank.book_item.list.option.over_days', {
    parser: enteroDesdeCero('--over-days'),
  });
  declareRisk(bookList, { risk: 'lectura', agent: true });
  bookList.addHelpText('after', EJEMPLOS.bookList);
  bookList.action(
    (ref: string, opts: CommonOpts & { since?: string; until?: string; overDays?: number }) =>
      run(async () => {
        const ctx = await entityOf(opts);
        const cuenta = await resolverCuentaBancaria(ctx.entityId, ref);
        const todas = await listarPartidasDeLibros(ctx.entityId, cuenta.id, {
          since: opts.since ? exigirFecha('--since', opts.since) : undefined,
          until: opts.until ? exigirFecha('--until', opts.until) : undefined,
          overDays: opts.overDays,
        });

        // EL TOPE SE APLICA AQUÍ Y SE DICE. `listarPartidasDeLibros` no pagina:
        // devuelve las partidas sin sellar de UNA cuenta, que es un conjunto
        // acotado por construcción —lo que no se ha conciliado— y no la tabla
        // de pólizas entera. Recortar en JS sería una mentira si no se
        // reportara el total; como sí se conoce, `render` anuncia el truncado
        // en las tres formas de salida y `--offset` significa algo.
        const desde = opts.offset ?? 0;
        const tope = opts.all ? todas.length : (opts.limit ?? 50);
        const filas = todas.slice(desde, desde + tope);

        render(filas.map(partidaComoFila), {
          ...opts,
          idField: 'id',
          numeric: ['amount', 'age_days'],
          total: todas.length,
          fields: opts.fields ?? (filas.length ? COLUMNAS_PARTIDA.join(',') : undefined),
        });

        if (todas.length && legible(opts)) {
          const vieja = todas[0];
          process.stderr.write(
            deps.palette.dim(
              `  ${t('bank.book_item.oldest_unseen', {
                days: vieja.antiguedadDias,
                entry: vieja.entryNumber,
              })}\n`
            )
          );
        }
      })
  );

  // ---- bank match preview ------------------------------------------
  const preview = describeCommand(
    argumentByKey(match.command('preview').alias('previsualizar'), '[tx-id]', 'help.bank.match.preview.argument.tx_id'),
    'help.bank.match.preview.description'
  );
  withOutput(withContext(preview));
  optionByKey(preview, '--account <ref>', 'help.bank.match.preview.option.account');
  optionByKey(preview, '--since <date>', 'help.bank.match.preview.option.since');
  optionByKey(preview, '--until <date>', 'help.bank.match.preview.option.until');
  optionByKey(preview, '--top <n>', 'help.bank.match.preview.option.top', { parser: enteroPositivo('--top') });
  optionByKey(preview, '--min-confidence <n>', 'help.bank.match.preview.option.min_confidence', {
    parser: confianzaCero1('--min-confidence'),
  });
  optionByKey(preview, '--max-amount <amount>', 'help.bank.match.preview.option.max_amount');
  optionByKey(preview, '--rules-only', 'help.bank.match.preview.option.rules_only');
  // LA MITAD DE LECTURA. Es ✓ mientras `run` es ✗ y las dos hacen la misma
  // pregunta: por eso son dos hojas y no una con bandera (regla R11).
  declareRisk(preview, { risk: 'lectura', agent: true });
  preview.addHelpText('after', EJEMPLOS.matchPreview);
  preview.action(
    (
      txId: string | undefined,
      opts: CommonOpts & {
        account?: string; since?: string; until?: string; top?: number;
        minConfidence?: number; maxAmount?: string; rulesOnly?: boolean;
      }
    ) =>
      run(async () => {
        if (!txId && !opts.account) {
          throw usageError(t('bank.match.preview.needs_target'));
        }
        const ctx = await entityOf(opts);
        const cuenta = opts.account
          ? await resolverCuentaBancaria(ctx.entityId, opts.account)
          : null;

        const previstos = await previsualizarCotejo(entityScope(ctx.tenantId, ctx.entityId), {
          cuentaId: cuenta?.id,
          txId,
          desde: opts.since ? exigirFecha('--since', opts.since) : undefined,
          hasta: opts.until ? exigirFecha('--until', opts.until) : undefined,
          top: opts.top,
          minConfianza: opts.minConfidence,
          maxMonto: opts.maxAmount ? exigirImporte('--max-amount', opts.maxAmount) : undefined,
          soloReglas: opts.rulesOnly === true,
        });

        if (!legible(opts)) {
          // SIN JUEGO DE COLUMNAS POR OMISIÓN, a diferencia de las tres listas
          // de esta familia. Aquí sólo se llega pidiendo una forma de máquina
          // (o `--fields` a mano), y lo que hace valer a esta hoja es
          // justamente la descomposición: recortarla a las ocho columnas
          // «bonitas» le quitaría al agente exactamente lo que vino a leer.
          render(previstos.map(previstoComoFila), {
            ...opts,
            idField: 'id',
            numeric: ['amount', 'candidate_amount', 'confidence', 'amount_diff', 'days_apart'],
          });
          return;
        }

        const p = deps.palette;
        const out = process.stdout;
        for (const m of previstos) {
          out.write(
            `\n${p.bold(m.importe)} ${p.dim(`· ${m.fecha} · ${m.descripcion ?? ''}`)}\n`
          );
          const c = m.propuesta;
          const s = m.senales;
          if (!c || !s) {
            out.write(
              `  ${p.dim('—')} ${t('bank.match.preview.no_proposal')} ` +
                `${p.dim(`(${m.motivo ?? 'sin-candidato'})`)}\n`
            );
            continue;
          }
          out.write(
            `  ${m.aplicable ? p.green('✔') : p.yellow('◑')} ${c.tipo} ` +
              `${p.bold(c.referencia ?? c.id)} ${p.dim(
                `· ${c.importe} · ${c.fecha} · ` +
                  t('bank.match.preview.candidate', {
                    confidence: c.confianza.toFixed(2),
                    rule: c.regla,
                  })
              )}\n`
          );
          // LA DESCOMPOSICIÓN. No son los pesos internos del motor —devuelve un
          // escalar y los .45/.25/.30 se quedan dentro—: son los tres hechos
          // que las cuatro reglas miran, cada uno con su veredicto. Con esto
          // quien lee puede rehacer el juicio sin creerle al número.
          const marca = (ok: boolean) => (ok ? p.green('✔') : p.red('✘'));
          // La etiqueta se rellena con `padEnd` y ya no con espacios escritos a
          // mano: `descripción` mide 11 y `description` también, pero `fecha`
          // mide 5 y `date` 4, y una columna cuadrada en un idioma se torcía en
          // el otro en cuanto la cadena dejó de traer su propio relleno.
          const signalLabel = (key: Parameters<typeof t>[0]): string => p.dim(t(key).padEnd(11));
          out.write(
            `      ${signalLabel('bank.match.preview.label.amount')} ` +
              `${t('bank.match.preview.amount_signal', {
                bank: s.importeBanco,
                candidate: s.importeCandidato,
                difference: s.diferenciaImporte,
                exact: marca(s.importeExacto),
                sameDirection: marca(s.mismaDireccion),
              })}\n`
          );
          out.write(
            `      ${signalLabel('bank.match.preview.label.date')} ` +
              `${t('bank.match.preview.date_signal', {
                days: s.diasDeDiferencia,
                withinWindow: marca(s.dentroDeVentana),
              })}\n`
          );
          out.write(
            `      ${signalLabel('bank.match.preview.label.description')} ` +
              `${t('bank.match.preview.description_signal', {
                similarity: s.similitudDescripcion.toFixed(2),
              })} ${p.dim(t('bank.match.preview.soft_signal'))}\n`
          );
          if (m.periodo) {
            out.write(
              `      ${signalLabel('bank.match.preview.label.period')} ` +
                `${m.periodo.nombre} (${m.periodo.estado})\n`
            );
          }
          if (m.ceiling) {
            out.write(`      ${signalLabel('bank.match.preview.label.ceiling')} ${ceilingText(m.ceiling)}\n`);
          }
          out.write(
            `      ${signalLabel('bank.match.preview.label.verdict')} ${
              m.aplicable
                ? p.green(t('bank.match.preview.would_apply'))
                : `${p.yellow(t('bank.match.preview.not_applied'))} — ${m.motivo ?? ''}`
            }\n`
          );
        }

        const aplicables = previstos.filter((m) => m.aplicable).length;
        out.write(
          `\n${p.bold(String(previstos.length))} ` +
            `${t('bank.match.preview.summary', {
              count: previstos.length,
              applicable: aplicables,
            })}\n`
        );
        if (opts.top !== undefined && previstos.length >= opts.top) {
          process.stderr.write(
            p.yellow(`  ${t('bank.match.preview.hit_top', { count: previstos.length })}\n`)
          );
        }
      })
  );

  // ---- bank match run ----------------------------------------------
  const matchRun = describeCommand(match.command('run').alias('ejecutar'), 'help.bank.match.run.description');
  withContext(matchRun);
  optionByKey(matchRun, '--account <ref>', 'help.bank.match.run.option.account', { mandatory: true });
  optionByKey(matchRun, '--since <date>', 'help.bank.match.run.option.since');
  optionByKey(matchRun, '--until <date>', 'help.bank.match.run.option.until');
  optionByKey(matchRun, '--min-confidence <n>', 'help.bank.match.run.option.min_confidence', {
    parser: confianzaCero1('--min-confidence'),
  });
  optionByKey(matchRun, '--max-amount <amount>', 'help.bank.match.run.option.max_amount');
  optionByKey(matchRun, '--rules-only', 'help.bank.match.run.option.rules_only');
  optionByKey(matchRun, '--top <n>', 'help.bank.match.run.option.top', { parser: enteroPositivo('--top') });
  optionByKey(matchRun, '--session <id>', 'help.bank.match.run.option.session');
  optionByKey(matchRun, '--dry-run', 'help.bank.match.run.option.dry_run');
  optionByKey(matchRun, '--json', 'help.bank.match.run.option.json');
  // ESCRITURA Y ✗. Escribe una aseveración sobre el dinero de un tercero y
  // SELLA la línea de póliza, que es la única mutación que la 041 admite sobre
  // un asiento contabilizado. No es `irreversible` porque `bank match unapply`
  // la deshace por diseño, y por eso tampoco lleva --idempotency-key: la
  // idempotencia aquí es del acto (no crea un segundo cotejo vivo) y no de una
  // clave de cliente.
  declareRisk(matchRun, {
    risk: 'escritura',
    agent: false,
    writes:
      'reconciliation_match_groups + reconciliation_matches + the seal on journal_entry_lines ' +
      '(is_reconciled/reconciled_at/reconciliation_id); NEVER a journal entry',
  });
  matchRun.addHelpText('after', EJEMPLOS.matchRun);
  matchRun.action(
    (
      opts: CommonOpts & {
        account: string; since?: string; until?: string; top?: number;
        minConfidence?: number; maxAmount?: string; rulesOnly?: boolean;
        session?: string; dryRun?: boolean;
      }
    ) =>
      run(async () => {
        const ctx = await entityForWrite(opts);
        const { dryRun } = gateMutation(matchRun, opts as unknown as Record<string, unknown>);
        const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
        const cuenta = await resolverCuentaBancaria(ctx.entityId, opts.account);

        const r = await correrCotejo(
          entityScope(ctx.tenantId, ctx.entityId),
          {
            cuentaId: cuenta.id,
            desde: opts.since ? exigirFecha('--since', opts.since) : undefined,
            hasta: opts.until ? exigirFecha('--until', opts.until) : undefined,
            top: opts.top,
            minConfianza: opts.minConfidence,
            maxMonto: opts.maxAmount ? exigirImporte('--max-amount', opts.maxAmount) : undefined,
            soloReglas: opts.rulesOnly === true,
            sesionId: opts.session ? uuidDeBandera('--session', opts.session) : undefined,
          },
          { userId: reviewer.userId, dryRun }
        );

        const p = deps.palette;
        if (opts.json) {
          render(aplicacionComoFilas(r), { json: true, idField: 'id' });
        } else {
          render(
            aplicacionComoFilas(r).filter((f) => f.outcome === 'applied'),
            { format: 'table', idField: 'id', numeric: ['amount', 'confidence'] }
          );
          process.stdout.write(
            `${dryRun ? p.yellow('◑') : p.green('✔')} ` +
              `${p.bold(t('bank.match.applied', { count: r.aplicados.length }))} ` +
              `${p.dim(
                t('bank.match.run.tally', {
                  already: r.yaAplicados.length,
                  skipped: r.omitidos.length,
                  evaluated: r.evaluados,
                })
              )}\n`
          );
        }

        // POR QUÉ NO SE APLICÓ, AGRUPADO. Una corrida que dice «3 de 200» y
        // calla las 197 obliga a previsualizar de nuevo para enterarse; los
        // motivos son una taxonomía cerrada justamente para poder contarse.
        const porMotivo = new Map<string, number>();
        for (const o of r.omitidos) porMotivo.set(o.motivo, (porMotivo.get(o.motivo) ?? 0) + 1);
        for (const [motivo, n] of [...porMotivo].sort((a, b) => b[1] - a[1])) {
          process.stderr.write(p.dim(`  ${String(n).padStart(5)}  ${motivo}\n`));
        }
        if (r.truncado) {
          process.stderr.write(p.yellow(`  ${t('bank_run_hit_cap')}\n`));
        }
        if (dryRun) {
          process.stderr.write(p.yellow(`  ${t('dry_run_rolled_back')}\n`));
        }
      })
  );

  // ---- bank match apply --------------------------------------------
  const matchApply = describeCommand(
    argumentByKey(match.command('apply').alias('aplicar'), '[id...]', 'help.bank.match.apply.argument.id'),
    'help.bank.match.apply.description'
  );
  withContext(matchApply);
  optionByKey(matchApply, '--stdin', 'help.bank.match.apply.option.stdin');
  optionByKey(matchApply, '--session <id>', 'help.bank.match.apply.option.session');
  optionByKey(matchApply, '--dry-run', 'help.bank.match.apply.option.dry_run');
  optionByKey(matchApply, '-y, --yes', 'help.bank.match.apply.option.yes');
  optionByKey(matchApply, '--json', 'help.bank.match.apply.option.json');
  declareRisk(matchApply, {
    risk: 'escritura',
    agent: false,
    writes:
      'reconciliation_match_groups + reconciliation_matches + the seal on journal_entry_lines; ' +
      'NEVER a journal entry',
  });
  matchApply.addHelpText('after', EJEMPLOS.matchApply);
  matchApply.action(
    (
      ids: string[],
      opts: CommonOpts & { stdin?: boolean; session?: string; dryRun?: boolean; yes?: boolean }
    ) =>
      run(async () => {
        const ctx = await entityForWrite(opts);
        const { dryRun } = gateMutation(matchApply, opts as unknown as Record<string, unknown>);

        // Los dos orígenes se SUMAN en vez de excluirse: `preview -q | apply
        // --stdin <uno-más>` es una corrección normal y prohibirla no protege
        // de nada. Lo que no se admite es ninguno de los dos.
        const desdeStdin = opts.stdin
          ? (deps.readStdin ? await deps.readStdin() : await leerEntradaEstandar())
            .split(/\s+/)
            .filter(Boolean)
          : [];
        const todos = [...ids, ...desdeStdin];
        if (todos.length === 0) {
          throw usageError(
            opts.stdin
              ? t('bank.match.apply.stdin_empty')
              : t('bank.match.apply.no_transactions')
          );
        }
        for (const id of todos) uuidDeBandera('<id>', id);

        if (!dryRun && opts.yes !== true) {
          const ok = await ask(t('bank.match.apply.confirm', { count: todos.length }));
          if (!ok) {
            // Sin TTY —que es justo el caso de `--stdin`— `ask` contesta que
            // no. Se nombra `-y` en vez de dejar un «abortado» que parece un
            // fallo del guion.
            throw abortedByUser(
              stdin.isTTY
                ? t('bank.aborted.no_changes')
                : t('bank.match.apply.no_terminal')
            );
          }
        }

        const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
        const r = await aplicarCotejos(
          entityScope(ctx.tenantId, ctx.entityId),
          todos,
          { userId: reviewer.userId, dryRun },
          { sesionId: opts.session ? uuidDeBandera('--session', opts.session) : undefined }
        );

        const p = deps.palette;
        const filas = aplicacionComoFilas(r);
        if (opts.json) {
          render(filas, { json: true, idField: 'id' });
        } else {
          render(filas, { format: 'table', idField: 'id', numeric: ['amount', 'confidence'] });
          process.stdout.write(
            `${dryRun ? p.yellow('◑') : p.green('✔')} ` +
              `${p.bold(t('bank.match.applied', { count: r.aplicados.length }))} ` +
              `${p.dim(
                t('bank.match.apply.tally', {
                  already: r.yaAplicados.length,
                  skipped: r.omitidos.length,
                })
              )}\n`
          );
        }
        if (dryRun) {
          process.stderr.write(p.yellow(`  ${t('dry_run_rolled_back')}\n`));
        }
        // Un `apply` que pide diez y aplica tres no puede salir 0 en silencio:
        // el guion que lo llama tiene que poder notarlo. 4 es «encontré algo
        // que mirar», el mismo código con el que `statement check` informa.
        if (r.omitidos.length > 0 && r.aplicados.length === 0) {
          return exitCodeFor({ statusCode: 422 });
        }
      })
  );

  // ---- bank match create -------------------------------------------
  const matchCreate = describeCommand(match.command('create').alias('crear'), 'help.bank.match.create.description');
  withContext(matchCreate);
  optionByKey(matchCreate, '--account <ref>', 'help.bank.match.create.option.account', { mandatory: true });
  optionByKey(matchCreate, '--transaction <ids>', 'help.bank.match.create.option.transaction', { mandatory: true });
  optionByKey(matchCreate, '--book-item <ids>', 'help.bank.match.create.option.book_item', {
    mandatory: true,
    params: { types: MATCHED_ENTITY_TYPES.join(', ') },
  });
  optionByKey(matchCreate, '--adjust <concept=amount>', 'help.bank.match.create.option.adjust', {
    // Commander hands the parser what --adjust holds so far: the [] default, then the earlier values.
    parser: (value, previous) => ajusteDeGrupo(value, previous as AjusteDeGrupo[]),
    defaultValue: [] as AjusteDeGrupo[],
  });
  optionByKey(matchCreate, `--residual <${MODOS_RESIDUAL.join('|')}>`, 'help.bank.match.create.option.residual');
  optionByKey(matchCreate, '--write-off-account <account>', 'help.bank.match.create.option.write_off_account');
  optionByKey(matchCreate, '--session <id>', 'help.bank.match.create.option.session');
  optionByKey(matchCreate, '--dry-run', 'help.bank.match.create.option.dry_run');
  optionByKey(matchCreate, '--json', 'help.bank.match.create.option.json');
  // Sin `-y`: aquí no hay nada que confirmar que el operador no haya escrito ya
  // —los ids de los dos lados, los ajustes y qué hacer con el residual—, y
  // `--dry-run` enseña el cuadre antes de comprometerlo. La confirmación existe
  // donde la orden es corta y el efecto largo, que es `apply` y `unapply`.
  declareRisk(matchCreate, {
    risk: 'escritura',
    agent: false,
    writes:
      'reconciliation_match_groups + reconciliation_matches + the seal on journal_entry_lines; ' +
      'NEVER a journal entry (the write-off is DECLARED, never booked)',
  });
  matchCreate.addHelpText('after', EJEMPLOS.matchCreate);
  matchCreate.action(
    (
      opts: CommonOpts & {
        account: string; transaction: string; bookItem: string; adjust: AjusteDeGrupo[];
        residual?: string; writeOffAccount?: string; session?: string; dryRun?: boolean;
      }
    ) =>
      run(async () => {
        const ctx = await entityForWrite(opts);
        const { dryRun } = gateMutation(matchCreate, opts as unknown as Record<string, unknown>);
        const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
        const cuenta = await resolverCuentaBancaria(ctx.entityId, opts.account);

        const r = await crearGrupoDeCotejo(
          entityScope(ctx.tenantId, ctx.entityId),
          {
            cuentaId: cuenta.id,
            banco: idsDeBandera('--transaction', opts.transaction),
            libros: referenciasDeLibros(opts.bookItem),
            ajustes: opts.adjust,
            residual: opts.residual ? exigirResidual(opts.residual) : undefined,
            cuentaWriteOff: opts.writeOffAccount
              ? uuidDeBandera('--write-off-account', opts.writeOffAccount)
              : undefined,
            sesionId: opts.session ? uuidDeBandera('--session', opts.session) : undefined,
          },
          { userId: reviewer.userId, dryRun }
        );

        const p = deps.palette;
        if (opts.json) {
          render(
            [
              {
                group: r.groupId,
                total_bank: r.cuadre.totalBanco,
                total_books: r.cuadre.totalLibros,
                total_adjustments: r.cuadre.totalAjustes,
                residual: r.residual,
                residual_mode: r.residualMode,
                write_off_account: r.cuentaWriteOff ?? '',
                matches: r.cotejos,
                sealed_lines: r.partidasSelladas,
                dry_run: r.dryRun,
                id: r.groupId,
              },
            ],
            { json: true, idField: 'id' }
          );
        } else {
          process.stdout.write(
            `${dryRun ? p.yellow('◑') : p.green('✔')} ${p.bold(r.groupId)} ` +
              `${p.dim(
                t('bank.match.create.summary', {
                  bank: r.cuadre.totalBanco,
                  books: r.cuadre.totalLibros,
                  adjustments: r.cuadre.totalAjustes,
                  residual: r.residual,
                  mode: r.residualMode,
                  matches: r.cotejos.length,
                  sealed: r.partidasSelladas.length,
                })
              )}\n`
          );
          render(
            r.cotejos.map((c) => ({
              transaction: c.txId,
              type: c.tipo,
              matched_entity: c.entidadId,
              amount: c.importe,
              partial: c.parcial,
              id: c.matchId,
            })),
            { format: 'table', idField: 'id', numeric: ['amount'] }
          );
        }
        if (r.residualMode === 'write-off') {
          // La 052 guarda `write_off_account_id` y no hay póliza detrás. Un
          // residual cancelado que nunca toca el mayor es media promesa, y
          // callarla la volvería una mentira.
          process.stderr.write(
            p.yellow(`  ${t('bank.match.create.write_off_declared', { amount: r.residual })}\n`)
          );
        }
        if (dryRun) {
          process.stderr.write(p.yellow(`  ${t('bank.match.create.dry_run')}\n`));
        }
      })
  );

  // ---- bank match unapply ------------------------------------------
  const matchUnapply = describeCommand(
    argumentByKey(
      match.command('unapply').alias('desaplicar'),
      '<match-id>',
      'help.bank.match.unapply.argument.match_id'
    ),
    'help.bank.match.unapply.description'
  );
  withContext(matchUnapply);
  optionByKey(matchUnapply, '--reason <code>', 'help.bank.match.unapply.option.reason', {
    params: { codes: MOTIVOS_DESAPLICACION.join(' | ') },
  });
  optionByKey(matchUnapply, '--dry-run', 'help.bank.match.unapply.option.dry_run');
  optionByKey(matchUnapply, '-y, --yes', 'help.bank.match.unapply.option.yes');
  optionByKey(matchUnapply, '--json', 'help.bank.match.unapply.option.json');
  declareRisk(matchUnapply, {
    risk: 'escritura',
    agent: false,
    writes:
      'reconciliation_matches (CLOSURE: unapplied_at/by/reason, no row is ever deleted) + ' +
      'releases the seal on journal_entry_lines',
  });
  matchUnapply.addHelpText('after', EJEMPLOS.matchUnapply);
  matchUnapply.action(
    (matchId: string, opts: CommonOpts & { reason?: string; dryRun?: boolean; yes?: boolean }) =>
      run(async () => {
        const ctx = await entityForWrite(opts);
        gateMutation(matchUnapply, opts as unknown as Record<string, unknown>);
        const dryRun = opts.dryRun === true;
        // `unapply` no está en los REASON_VERBS del núcleo, así que la
        // compuerta no exige el motivo por él: se exige aquí, y además
        // TIPIFICADO, que es lo que la 052 pide y lo que su columna de 40
        // caracteres admite.
        const motivo = exigirMotivo(opts.reason);
        const id = uuidDeBandera('<match-id>', matchId);

        if (!dryRun && opts.yes !== true) {
          const ok = await ask(t('bank.match.unapply.confirm', { match: id }));
          if (!ok) throw abortedByUser(t('bank.aborted.no_changes'));
        }

        const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
        const r = await desaplicarCotejo(entityScope(ctx.tenantId, ctx.entityId), id, {
          userId: reviewer.userId,
          motivo,
          dryRun,
        });

        const p = deps.palette;
        if (opts.json) {
          render(
            [
              {
                group: r.groupId ?? '',
                closed_matches: r.cotejos,
                released_transactions: r.movimientosLiberados,
                released_book_items: r.partidasLiberadas,
                reason: r.motivo,
                dry_run: r.dryRun,
                id,
              },
            ],
            { json: true, idField: 'id' }
          );
        } else {
          process.stdout.write(
            `${dryRun ? p.yellow('◑') : p.green('✔')} ` +
              `${p.bold(t('bank.match.unapply.closed', { count: r.cotejos.length }))} ` +
              `${p.dim(
                t('bank.match.unapply.released', {
                  transactions: r.movimientosLiberados.length,
                  items: r.partidasLiberadas.length,
                  reason: r.motivo,
                }) + (r.groupId ? ` · ${t('bank.match.unapply.group', { group: r.groupId })}` : '')
              )}\n`
          );
        }
        process.stderr.write(p.dim(`  ${t('bank.match.unapply.closure_note')}\n`));
        if (dryRun) {
          process.stderr.write(p.yellow(`  ${t('bank.match.unapply.dry_run')}\n`));
        }
      })
  );

  // ============================================================
  // F05c · LA SESIÓN QUE CUADRA
  //
  // Tres sustantivos y ocho hojas. La sesión es el contenedor del mes, la
  // partida conciliatoria es lo que explica la diferencia, y el ajuste es lo
  // que la conciliación descubre y deja como BORRADOR.
  //
  // Toda la aritmética vive en `services/banking/reconciliation-math.ts` y en
  // `reconciliation-service.ts`; aquí no se resta nada. Lo único que esta capa
  // decide es cómo se enseña —y esa decisión es el tramo entero: un `null` que
  // se imprime como cero vuelve a convertir «nadie restó nada» en «la cuenta
  // cuadra», que es el defecto que la 053 hizo imposible en el esquema.
  // ============================================================

  const reconciliation = describeCommand(
    bank.command('reconciliation').alias('conciliacion'),
    'help.bank.reconciliation.description'
  );

  const reconcilingItem = describeCommand(
    bank.command('reconciling-item').alias('partida-conciliatoria'),
    'help.bank.reconciling_item.description'
  );

  const adjustment = describeCommand(bank.command('adjustment').alias('ajuste'), 'help.bank.adjustment.description');

  /**
   * Un lado que nadie observó NUNCA se imprime como cero.
   *
   * Es una FUNCIÓN y no una constante a propósito: el idioma se deriva en cada
   * `t()`, y una constante de módulo lo dejaría clavado al importar — el mismo
   * defecto que I6 cerró en `src/i18n/index.ts` (`activeLanguage`).
   */
  const notObserved = (): string => t('bank.reconciliation.not_observed');

  /**
   * EL DESGLOSE DE LOS DOS LADOS, que es lo que hace auditable una
   * conciliación: saldo, sus partidas una por una, y el ajustado.
   *
   * Un número solo no sirve. Con esto, quien lo lee puede rehacer la resta a
   * mano y descubrir dónde se separan los dos lados; sin esto tendría que
   * creerle a una variación.
   */
  const imprimirAritmetica = (e: EstadoDeSesion): void => {
    const p = deps.palette;
    const out = process.stdout;
    const a = e.aritmetica;

    // Las tintas se envuelven en flechas: pasar `p.red` como valor separaría el
    // método de su objeto, que es lo que `unbound-method` prohíbe.
    const rojo = (s: string): string => p.red(s);
    const fuerte = (s: string): string => p.bold(s);

    // El texto se compone y DESPUÉS se colorea: al revés, los códigos de
    // escape cuentan como caracteres y las columnas dejan de alinearse.
    const renglon = (etiqueta: string, valor: string, estilo?: (s: string) => string): void => {
      const texto = `    ${etiqueta.padEnd(34)}${valor.padStart(18)}`;
      out.write(`${estilo ? estilo(texto) : texto}\n`);
    };

    const lado = (titulo: string, etiqueta: string, l: LadoConciliado): void => {
      out.write(`\n  ${p.bold(titulo)}\n`);
      renglon(etiqueta, l.saldo ?? notObserved(), l.saldo === null ? rojo : undefined);
      // Una por una y en el orden de `TIPOS_DE_PARTIDA`, que es estable entre
      // corridas: un desglose que cambia de orden no se compara de un vistazo.
      // El TIPO no se traduce: es el valor del CHECK de la 053, no prosa.
      for (const partida of l.partidas) renglon(partida.tipo, partida.importe);
      renglon(
        t('bank.reconciliation.label.adjusted'),
        l.ajustado ?? notObserved(),
        l.ajustado === null ? rojo : fuerte
      );
    };

    lado(
      t('bank.reconciliation.side.bank'),
      t('bank.reconciliation.label.statement_balance'),
      a.banco
    );
    lado(
      t('bank.reconciliation.side.books'),
      t('bank.reconciliation.label.book_balance'),
      a.libros
    );
    out.write('\n');

    if (a.variacion === null) {
      renglon(
        t('bank.reconciliation.label.variance'),
        t('bank.reconciliation.variance_not_computed'),
        rojo
      );
      out.write(`    ${p.dim(t('bank.reconciliation.variance_missing_side'))}\n`);
      return;
    }
    renglon(t('bank.reconciliation.label.variance'), a.variacion, (s) =>
      a.cuadra ? p.green(s) : p.yellow(s)
    );
    out.write(
      `    ${p.dim(
        t('bank.reconciliation.tolerance_line', {
          tolerance: a.tolerancia,
          policy: e.criterios.tolerancia.valor,
        })
      )}\n`
    );
  };

  /** Los conteos que la aritmética levanta, y el extracto sin explicar. */
  const imprimirContadores = (e: EstadoDeSesion): void => {
    const p = deps.palette;
    const a = e.aritmetica;
    process.stdout.write(
      `\n  ${p.dim(t('bank.reconciliation.counters.items_label'))} ` +
        `${t('bank.reconciliation.counters.items', {
          total: e.partidas.length,
          unclassified: a.sinClasificar,
          undated: a.sinFechar,
          resolved: a.resueltas,
        })}\n` +
        `  ${p.dim(t('bank.reconciliation.counters.statement_label'))} ` +
        `${t('bank.reconciliation.counters.unexplained', {
          count: e.movimientosSinExplicar.cuantos,
          amount: e.movimientosSinExplicar.importe,
        })}\n`
    );
  };

  /**
   * The items of a session in the hand-written sheet, and from which date their
   * age is measured (MNE-001-672).
   *
   * A session that ended before today shows each item's age at its end date:
   * the reconciliation of December 2025 read a year later says how old the
   * item was on 31 December, not 341 days. A session still running shows the
   * live age. Which of the two is read from the item itself — the live age
   * minus the age at the end date is today minus the end date, both from the
   * same query — so no second clock enters. The live age stays in --json.
   */
  const printItems = (e: EstadoDeSesion, title: string): void => {
    if (!e.partidas.length) return;
    const p = deps.palette;
    const pastSession = e.partidas[0].antiguedadDias > e.partidas[0].ageAtStatementEndDays;
    const ageField = pastSession ? 'age_days_at_statement_end' : 'age_days';
    process.stdout.write(
      `\n  ${p.bold(title)} ${p.dim(
        pastSession
          ? t('bank.reconciliation.items.age_at_statement_end', { date: e.sesion.hasta })
          : t('bank.reconciliation.items.age_today')
      )}\n`
    );
    render(e.partidas.map(partidaConciliatoriaComoFila), {
      format: 'table',
      idField: 'id',
      numeric: ['amount', ageField],
      fields: COLUMNAS_PARTIDA_CONCILIATORIA.map((c) => (c === 'age_days' ? ageField : c)).join(','),
    });
  };

  /**
   * El resumen congelado, CONTRASTADO con la aritmética viva.
   *
   * Es la única superficie donde `reconciliation_sessions.variance` aparece, y
   * aparece etiquetada: la columna es la aseveración que se hizo, no la
   * respuesta. Cuando nadie ha hecho la aritmética, el cero de la columna se
   * NOMBRA como lo que es.
   */
  const imprimirCongelado = (e: EstadoDeSesion): void => {
    const p = deps.palette;
    const out = process.stdout;
    const c = e.congelado;
    out.write(
      `\n  ${p.bold(t('bank.reconciliation.frozen.title'))} ` +
        `${p.dim(t('bank.reconciliation.frozen.caption'))}\n`
    );
    if (c.aritmeticaCalculadaEl === null) {
      out.write(
        `    ${p.yellow(
          t('bank.reconciliation.frozen.never_computed', { variance: c.variance })
        )}\n`
      );
      return;
    }
    out.write(
      `    ${t('bank.reconciliation.frozen.line', {
        variance: c.variance,
        books: c.saldoLibros,
        checks: c.chequesEnCirculacion,
        deposits: c.depositosEnTransito,
        charges: c.cargosDelBanco,
        credits: c.abonosDelBanco,
        other: c.otrosAjustes,
      })}\n` +
        `    ${p.dim(
          t('bank.reconciliation.frozen.computed_on', { date: c.aritmeticaCalculadaEl })
        )}\n`
    );
    if (e.aritmetica.variacion !== null && e.aritmetica.variacion !== c.variance) {
      // Justo para esto existe el contraste: la sesión de marzo puede haber
      // dejado de decir la verdad sin que nadie tocara su fila.
      out.write(
        `    ${p.yellow('!')} ${t('bank.reconciliation.frozen.drifted', {
          live: e.aritmetica.variacion,
          frozen: c.variance,
        })}\n`
      );
    }
  };

  /** El veredicto de cierre con sus reparos, cada uno con su código. */
  const imprimirBloqueantes = (e: EstadoDeSesion): void => {
    const p = deps.palette;
    const out = process.stdout;
    if (e.listaParaCerrar) {
      out.write(`\n  ${p.green('✔')} ${t('bank.reconciliation.ready_to_close')}\n`);
      return;
    }
    out.write(`\n  ${p.bold(t('bank.reconciliation.whats_missing'))}\n`);
    for (const r of e.bloqueantes) {
      out.write(`    ${p.red('✘')} ${p.dim(`[${r.codigo}]`)} ${textIn(r.detalle, getLanguage())}\n`);
    }
  };

  // ---- bank reconciliation run -------------------------------------
  const reconRun = describeCommand(
    argumentByKey(
      reconciliation.command('run').alias('ejecutar'),
      '<account>',
      'help.bank.reconciliation.run.argument.account'
    ),
    'help.bank.reconciliation.run.description'
  );
  withContext(reconRun);
  withNote(reconRun);
  optionByKey(reconRun, '--period <yyyy-mm>', 'help.bank.reconciliation.run.option.period');
  optionByKey(reconRun, '--since <date>', 'help.bank.reconciliation.run.option.since');
  optionByKey(reconRun, '--until <date>', 'help.bank.reconciliation.run.option.until');
  optionByKey(reconRun, '--file <path>', 'help.bank.reconciliation.run.option.file');
  optionByKey(
    reconRun,
    `--format <${FORMATOS_DEL_CATALOGO.map((f) => f.nombre).join('|')}>`,
    'help.bank.reconciliation.run.option.format'
  );
  optionByKey(reconRun, '--profile <name>', 'help.bank.reconciliation.run.option.profile');
  optionByKey(reconRun, '--min-confidence <n>', 'help.bank.reconciliation.run.option.min_confidence', {
    parser: confianzaCero1('--min-confidence'),
  });
  optionByKey(reconRun, '--max-amount <amount>', 'help.bank.reconciliation.run.option.max_amount');
  optionByKey(reconRun, `--stop-at <${PASOS_DE_CORRIDA.join('|')}>`, 'help.bank.reconciliation.run.option.stop_at');
  optionByKey(reconRun, '--resume', 'help.bank.reconciliation.run.option.resume');
  optionByKey(reconRun, '--dry-run', 'help.bank.reconciliation.run.option.dry_run');
  optionByKey(reconRun, '--json', 'help.bank.reconciliation.run.option.json');
  // ESCRITURA Y ✗, aunque cada uno de sus pasos ya tenga su propia
  // declaración: el pase encadena un import, un cotejo que sella líneas de
  // póliza y la apertura de una sesión, y el agente no invoca esa cadena. La
  // mitad que sí puede leer es `bank reconciliation status`.
  declareRisk(reconRun, {
    risk: 'escritura',
    agent: false,
    writes:
      'bank_statements + bank_transactions (with --file) + reconciliation_match_groups/matches + ' +
      'the seal on journal_entry_lines + reconciliation_sessions + reconciling_items; ' +
      'NEVER a journal entry, and NEVER approve or post',
  });
  reconRun.addHelpText('after', EJEMPLOS.reconRun);
  reconRun.action(
    (
      ref: string,
      opts: CommonOpts & {
        period?: string; since?: string; until?: string; file?: string; profile?: string;
        minConfidence?: number; maxAmount?: string; stopAt?: string; resume?: boolean;
        note?: string; dryRun?: boolean;
      }
    ) =>
      run(async () => {
        const ctx = await entityForWrite(opts);
        const { dryRun } = gateMutation(reconRun, opts as unknown as Record<string, unknown>);
        // `--format` y `--profile` describen el archivo de `--file`. Sin
        // archivo no describen nada, y aceptarlas en silencio haría creer que
        // se leyó un extracto que nadie pasó.
        if (opts.file === undefined && (opts.format !== undefined || opts.profile !== undefined)) {
          throw usageError(t('bank.reconciliation.run.file_flags_without_file'));
        }
        const reviewer = await resolveReviewer(ctx.tenantId, opts.user);

        const r = await correrConciliacion(
          entityScope(ctx.tenantId, ctx.entityId),
          {
            cuenta: ref,
            periodo: opts.period,
            desde: opts.since ? exigirFecha('--since', opts.since) : undefined,
            hasta: opts.until ? exigirFecha('--until', opts.until) : undefined,
            archivo: opts.file,
            formato: opts.format,
            perfil: opts.profile,
            minConfianza: opts.minConfidence,
            maxMonto: opts.maxAmount ? exigirImporte('--max-amount', opts.maxAmount) : undefined,
            detenerEn: opts.stopAt ? exigirPaso(opts.stopAt) : undefined,
            reanudar: opts.resume === true,
            // El lector de formatos se CABLEA aquí, como en `import`: el
            // servicio lo recibe y no lo importa, que es lo que permite
            // ejercitar el pase entero sobre un extracto escrito a mano.
            leer: opts.file ? leerConParsers : undefined,
            notas: opts.note,
          },
          { userId: reviewer.userId, dryRun }
        );

        const p = deps.palette;
        if (opts.json) {
          render([corridaComoDocumento(r)], { json: true, idField: 'id' });
        } else {
          const out = process.stdout;
          out.write(
            `\n${p.bold(r.cuenta.nombre)} ${p.dim(`· ${r.desde} → ${r.hasta}`)}` +
              `${
                r.sesionId
                  ? p.dim(` · ${t('bank.reconciliation.session_label', { session: r.sesionId })}`)
                  : ''
              }\n\n`
          );
          for (const paso of r.pasos) {
            out.write(
              `  ${paso.hecho ? p.green('✔') : p.yellow('◑')} ${p.bold(paso.paso.padEnd(9))} ` +
                `${textIn(paso.detalle, getLanguage())}\n`
            );
          }
          if (r.estado) {
            imprimirAritmetica(r.estado);
            imprimirContadores(r.estado);
          }
          // LO QUE FALTA ES LA SALIDA DE ESTA HOJA, no una advertencia: por eso
          // va a stdout, y va al final, que es donde se lee. Una corrida que
          // termina en verde y calla lo que queda se lee como una conciliación
          // terminada.
          out.write(`\n  ${p.bold(t('bank.reconciliation.whats_missing'))}\n`);
          for (const falta of r.loQueFalta) out.write(`    · ${textIn(falta, getLanguage())}\n`);
        }
        if (r.ensayo) {
          process.stderr.write(p.yellow(`  ${t('bank.reconciliation.run.dry_run')}\n`));
        }
        // Un paso que NO SE PUDO hacer —no hay extracto del periodo— es un
        // hallazgo, no un fallo: 4 es el código con el que esta familia informa
        // «encontré algo que mirar», y un guion que encadena el mes tiene que
        // poder notarlo sin leer la prosa.
        if (r.pasos.some((paso) => !paso.hecho)) return exitCodeFor({ statusCode: 422 });
      })
  );

  // ---- bank reconciliation open ------------------------------------
  const reconOpen = describeCommand(
    argumentByKey(
      reconciliation.command('open').alias('abrir'),
      '<account>',
      'help.bank.reconciliation.open.argument.account'
    ),
    'help.bank.reconciliation.open.description'
  );
  withContext(reconOpen);
  withNote(reconOpen);
  optionByKey(reconOpen, '--period <yyyy-mm>', 'help.bank.reconciliation.open.option.period');
  optionByKey(reconOpen, '--since <date>', 'help.bank.reconciliation.open.option.since');
  optionByKey(reconOpen, '--until <date>', 'help.bank.reconciliation.open.option.until');
  optionByKey(reconOpen, '--closing-balance <amount>', 'help.bank.reconciliation.open.option.closing_balance');
  optionByKey(reconOpen, '--statement <id>', 'help.bank.reconciliation.open.option.statement');
  optionByKey(reconOpen, '--baseline <amount>', 'help.bank.reconciliation.open.option.baseline');
  optionByKey(reconOpen, '--baseline-date <date>', 'help.bank.reconciliation.open.option.baseline_date');
  optionByKey(reconOpen, '--dry-run', 'help.bank.reconciliation.open.option.dry_run');
  optionByKey(reconOpen, '--json', 'help.bank.reconciliation.open.option.json');
  // ESCRITURA + IA ✓, y `declareRisk` sólo lo admite con `draftOnly`. Aquí es
  // HONESTO y no una concesión: lo único que esta hoja escribe es el
  // CONTENEDOR DE TRABAJO del mes. La sesión nace `in_progress` con
  // `arithmetic_computed_at` en NULL, y el CHECK
  // `sesion_balanceada_con_aritmetica` de la 053 hace que con ese NULL la fila
  // no pueda llegar a 'balanced' por ninguna puerta —así que abrir no puede
  // producir lo que `period-close.ts` lee como evidencia de que el efectivo se
  // verificó—. No hay camino de aquí al mayor por ninguna bandera: quien firma
  // es `close`, que es ✗, y quien contabiliza es `post`, que es de F05d.
  declareRisk(reconOpen, {
    risk: 'escritura',
    agent: true,
    draftOnly: true,
    writes:
      'reconciliation_sessions (in_progress, with arithmetic_computed_at NULL: the CHECK ' +
      'sesion_balanceada_con_aritmetica of migration 054 keeps it from reaching balanced ' +
      'through this door); NEVER journal_entries',
  });
  reconOpen.addHelpText('after', EJEMPLOS.reconOpen);
  reconOpen.action(
    (
      ref: string,
      opts: CommonOpts & {
        period?: string; since?: string; until?: string; closingBalance?: string;
        statement?: string; note?: string; dryRun?: boolean;
        baseline?: string; baselineDate?: string;
      }
    ) =>
      run(async () => {
        // A date with no balance declares nothing to check against the books.
        if (opts.baselineDate !== undefined && opts.baseline === undefined) {
          throw usageError(t('bank.reconciliation.open.baseline_date_without_baseline'));
        }
        const ctx = await entityForWrite(opts);
        const { dryRun } = gateMutation(reconOpen, opts as unknown as Record<string, unknown>);
        const reviewer = await resolveReviewer(ctx.tenantId, opts.user);

        const r = await abrirSesion(
          entityScope(ctx.tenantId, ctx.entityId),
          {
            cuenta: ref,
            periodo: opts.period,
            desde: opts.since ? exigirFecha('--since', opts.since) : undefined,
            hasta: opts.until ? exigirFecha('--until', opts.until) : undefined,
            saldoFinalDeclarado: opts.closingBalance
              ? exigirImporte('--closing-balance', opts.closingBalance)
              : undefined,
            statementId: opts.statement ? uuidDeBandera('--statement', opts.statement) : undefined,
            notas: opts.note,
            baseline:
              opts.baseline === undefined
                ? undefined
                : {
                    balance: exigirImporte('--baseline', opts.baseline),
                    date: opts.baselineDate ? exigirFecha('--baseline-date', opts.baselineDate) : undefined,
                  },
          },
          { userId: reviewer.userId, dryRun }
        );

        const p = deps.palette;
        if (opts.json) {
          render(
            [
              {
                account: r.cuenta.nombre,
                account_id: r.cuenta.id,
                account_type: r.cuenta.tipo,
                currency: r.cuenta.moneda,
                period: `${r.desde}..${r.hasta}`,
                statement_id: r.statementId,
                statements: r.extractos,
                opening: r.saldoInicial,
                closing_bank: r.saldoFinalBanco,
                // Los dos números del extracto, como en `status`: en una
                // tarjeta de crédito el declarado y el normalizado no son el
                // mismo, y publicar sólo uno haría silenciosa la conversión.
                closing_as_published: r.saldoFinalDeclaradoPorElBanco,
                previous_session: r.sesionAnterior?.id ?? '',
                previous_closing: r.sesionAnterior?.saldoFinal ?? '',
                baseline_date: r.baseline?.date ?? '',
                baseline_balance: r.baseline?.balance ?? '',
                warnings: r.avisos.map((w) => textIn(w, getLanguage())),
                dry_run: r.ensayo,
                id: r.sesionId,
              },
            ],
            { json: true, idField: 'id' }
          );
        } else {
          process.stdout.write(
            `${dryRun ? p.yellow('◑') : p.green('✔')} ${p.bold(r.sesionId)} ` +
              `${p.dim(
                `· ${r.cuenta.nombre} · ${r.desde} → ${r.hasta} · ` +
                  t('bank.reconciliation.open.summary', {
                    opening: r.saldoInicial,
                    closingBank: r.saldoFinalBanco,
                    currency: r.cuenta.moneda,
                    statement: r.statementId,
                  }) +
                  (r.sesionAnterior
                    ? ` · ${t('bank.reconciliation.open.continues', {
                        session: r.sesionAnterior.id,
                      })}`
                    : '') +
                  (r.baseline
                    ? ` · ${t('bank.reconciliation.open.baseline', {
                        balance: r.baseline.balance,
                        date: r.baseline.date,
                      })}`
                    : '')
              )}\n`
          );
        }
        avisar(r.avisos);
        // La frase que impide leer una sesión abierta como una cuenta
        // verificada: abrir NO es calcular, y el CHECK de la 053 lo sostiene.
        process.stderr.write(p.dim(`  ${t('bank.reconciliation.open.no_arithmetic_yet')}\n`));
        if (dryRun) {
          process.stderr.write(p.yellow(`  ${t('bank.reconciliation.open.dry_run')}\n`));
        }
      })
  );

  // ---- bank reconciliation list ------------------------------------
  const reconList = describeCommand(
    reconciliation.command('list').alias('listar'),
    'help.bank.reconciliation.list.description'
  );
  withOutput(withSelection(withContext(reconList)));
  optionByKey(reconList, '--account <ref>', 'help.bank.reconciliation.list.option.account');
  optionByKey(reconList, '--period <yyyy-mm>', 'help.bank.reconciliation.list.option.period');
  optionByKey(reconList, '--since <date>', 'help.bank.reconciliation.list.option.since');
  optionByKey(reconList, '--until <date>', 'help.bank.reconciliation.list.option.until');
  optionByKey(reconList, '--all-entities', 'help.bank.reconciliation.list.option.all_entities');
  declareRisk(reconList, { risk: 'lectura', agent: true });
  reconList.addHelpText('after', EJEMPLOS.reconList);
  reconList.action(
    (
      opts: CommonOpts & {
        account?: string; period?: string; since?: string; until?: string; allEntities?: boolean;
      }
    ) =>
      run(async () => {
        rechazarOffset(opts, t('bank.offset.narrow_sessions'));
        const ctx = await entityOf(opts);
        const scope: Scope = opts.allEntities
          ? tenantScope(ctx.tenantId)
          : entityScope(ctx.tenantId, ctx.entityId);

        const tope = opts.all ? LIMITE_SESIONES : (opts.limit ?? 50);
        const filas = await listarSesiones(scope, {
          cuenta: opts.account,
          estado: exigirEstadoDeSesion(opts.status),
          periodo: opts.period,
          desde: opts.since ? exigirFecha('--since', opts.since) : undefined,
          hasta: opts.until ? exigirFecha('--until', opts.until) : undefined,
          limit: tope,
        });

        render(filas.map(sesionComoFila), {
          ...opts,
          idField: 'id',
          numeric: ['opening', 'closing_bank', 'variance', 'open_items'],
          fields: opts.fields ?? (filas.length ? COLUMNAS_SESION.join(',') : undefined),
        });
        avisarTope(filas.length, tope, 'bank reconciliation list', LIMITE_SESIONES,
          t('bank.list.narrow_sessions', { period: opts.period ? 'yes' : 'no', scope: scope.kind }));

        // El hueco necesita una frase la primera vez que se ve, y sólo cuando
        // lo hay: una celda vacía en `variance` no es «cero», es «nadie hizo la
        // aritmética». Sin esto, la columna vacía se lee como un cuadre igual
        // que se leía el 0.0000 de la fila.
        const sinCalcular = filas.filter((f) => f.varianceCongelada === null).length;
        if (sinCalcular > 0 && legible(opts)) {
          process.stderr.write(
            deps.palette.dim(
              `  ${t('bank.reconciliation.list.variance_blank', { count: sinCalcular })}\n`
            )
          );
        }
      })
  );

  // ---- bank reconciliation status ----------------------------------
  const reconStatus = describeCommand(
    argumentByKey(
      reconciliation.command('status').alias('estado'),
      '[session]',
      'help.bank.reconciliation.status.argument.session'
    ),
    'help.bank.reconciliation.status.description'
  );
  withOutput(withContext(reconStatus));
  optionByKey(reconStatus, '--account <ref>', 'help.bank.reconciliation.status.option.account');
  optionByKey(reconStatus, '--tolerance <amount>', 'help.bank.reconciliation.status.option.tolerance');
  declareRisk(reconStatus, { risk: 'lectura', agent: true });
  reconStatus.addHelpText('after', EJEMPLOS.reconStatus);
  reconStatus.action(
    (sesion: string | undefined, opts: CommonOpts & { account?: string; tolerance?: string }) =>
      run(async () => {
        if (!sesion && !opts.account) {
          throw usageError(t('bank.reconciliation.status.needs_target'));
        }
        if (sesion && opts.account) {
          // Las dos formas nombran una sesión, y obedecer a una en silencio
          // enseñaría la aritmética de una sesión que no es la que se pidió.
          throw usageError(t('bank.reconciliation.status.two_ways'));
        }
        const ctx = await entityOf(opts);
        const e = await estadoDeSesion(entityScope(ctx.tenantId, ctx.entityId), {
          sesionId: sesion,
          cuenta: opts.account,
          tolerancia: opts.tolerance
            ? exigirImporte('--tolerance', opts.tolerance)
            : undefined,
        });

        if (!legible(opts)) {
          render([estadoComoDocumento(e)], { ...opts, idField: 'id' });
          return;
        }

        const p = deps.palette;
        const out = process.stdout;
        out.write(
          `\n${p.bold(e.sesion.id)} ${p.dim(
            `· ${e.sesion.cuenta.nombre} (${e.sesion.cuenta.tipo}) · ${e.sesion.desde} → ` +
              `${e.sesion.hasta} · ${e.sesion.estado} · ${e.sesion.cuenta.moneda}`
          )}\n`
        );
        out.write(
          `  ${p.dim(
            e.sesion.statementId
              ? t('bank.reconciliation.status.statement_line', {
                  statement: e.sesion.statementId,
                  declared: e.saldoBancoDeclarado ?? '—',
                  opening: e.sesion.saldoInicial,
                })
              : t('bank.reconciliation.status.no_statement')
          )}\n`
        );

        imprimirAritmetica(e);
        imprimirContadores(e);

        printItems(e, t('bank.reconciliation.status.items_title'));
        if (e.ajustes.length) {
          out.write(
            `\n  ${p.bold(t('bank.reconciliation.status.adjustments_title'))} ` +
              `${p.dim(t('bank.reconciliation.status.adjustments_caption'))}\n`
          );
          render(e.ajustes.map(ajusteComoFila), {
            format: 'table',
            idField: 'id',
            numeric: ['amount'],
            fields: COLUMNAS_AJUSTE.join(','),
          });
        }

        imprimirCongelado(e);
        imprimirBloqueantes(e);
        out.write('\n');
      })
  );

  // ---- bank reconciling-item list ----------------------------------
  const itemList = describeCommand(
    argumentByKey(
      reconcilingItem.command('list').alias('listar'),
      '<session>',
      'help.bank.reconciling_item.list.argument.session'
    ),
    'help.bank.reconciling_item.list.description'
  );
  withOutput(withSelection(withContext(itemList)));
  // Los seis tipos van en la DESCRIPCIÓN y no en el marcador: escritos ahí,
  // el marcador mide 117 caracteres y descuadra la columna entera de la
  // ayuda, que es la única superficie donde alguien los va a leer.
  optionByKey(itemList, '--type <name>', 'help.bank.reconciling_item.list.option.type', {
    params: { types: TIPOS_DE_PARTIDA.join(', ') },
  });
  optionByKey(itemList, '--over-days <n>', 'help.bank.reconciling_item.list.option.over_days', {
    parser: enteroDesdeCero('--over-days'),
  });
  declareRisk(itemList, { risk: 'lectura', agent: true });
  itemList.addHelpText('after', EJEMPLOS.itemList);
  itemList.action(
    (sesion: string, opts: CommonOpts & { type?: string; overDays?: number }) =>
      run(async () => {
        const ctx = await entityOf(opts);
        const alcance = alcanceDePartidas(opts.status, opts.all);
        // La forma del identificador se comprueba aquí porque este servicio no
        // lo hace: sin esto, un id mal tecleado sale como el error crudo de
        // Postgres («invalid input syntax for type uuid»), que no le dice nada
        // a quien lo tecleó.
        const todas = await listarPartidas(ctx.entityId, uuidDeBandera('<session>', sesion), {
          tipo: opts.type ? exigirTipoDePartida(opts.type) : undefined,
          overDays: opts.overDays,
          incluirResueltas: alcance.incluirResueltas,
        });
        const vivas = alcance.soloResueltas ? todas.filter((x) => x.resuelta) : todas;

        // EL TOPE SE APLICA AQUÍ Y SE DICE, como en `bank book-item list`:
        // `listarPartidas` devuelve las partidas de UNA sesión, que es un
        // conjunto acotado por construcción, así que el total se conoce y
        // `render` puede anunciar el truncado en las tres formas de salida —lo
        // que hace que `--offset` signifique algo en vez de mentir—.
        const desde = opts.offset ?? 0;
        const tope = opts.all ? vivas.length : (opts.limit ?? 50);
        const filas = vivas.slice(desde, desde + tope);

        render(filas.map(partidaConciliatoriaComoFila), {
          ...opts,
          idField: 'id',
          numeric: ['amount', 'age_days'],
          total: vivas.length,
          fields: opts.fields ?? (filas.length ? COLUMNAS_PARTIDA_CONCILIATORIA.join(',') : undefined),
        });

        if (legible(opts) && vivas.length) {
          const p = deps.palette;
          const vencidas = vivas.filter((x) => x.escalamiento === 'vencido').length;
          const sinFecha = vivas.filter((x) => !x.resuelta && x.fechaEsperada === null).length;
          process.stderr.write(
            p.dim(
              `  ${t('bank.item.list.ageing', {
                days: vivas[0].antiguedadDias,
                overdue: vencidas,
                undated: sinFecha,
              })}\n`
            )
          );
        }
      })
  );

  // ---- bank reconciling-item assign --------------------------------
  //
  // LO QUE HACÍA `close` INALCANZABLE DESDE EL BINARIO.
  //
  // `clasificarPartidas` levanta TODA partida sin `fecha_esperada` —a
  // propósito: nada en el extracto ni en el mayor sabe cuándo se cobrará un
  // cheque, e inventarla sería fabricar el patrón contra el que después se mide
  // el escalamiento—. Y `close` exige toda partida CLASIFICADA Y FECHADA. El
  // único escritor de esa fecha vivía sin puerta, así que la primera sesión con
  // una sola partida se quedaba bloqueada para siempre.
  //
  // El catálogo tampoco tenía fila: publicaba «responsable, fecha esperada y
  // estado de escalamiento» en el listado y no daba forma de fijar ninguno de
  // los tres. La fila se añadió en F05c con ese motivo escrito en su celda.
  //
  // The leaf's name keeps a line of its own and its help is keyed below it:
  // the E1.2 mutant of reconciling-item-datable-and-correctable anchors there,
  // byte for byte. `correct` keeps the same shape.
  const itemAssign = reconcilingItem
    .command('assign')
    .alias('asignar');
  argumentByKey(itemAssign, '<session>', 'help.bank.reconciling_item.assign.argument.session');
  argumentByKey(itemAssign, '<item>', 'help.bank.reconciling_item.assign.argument.item');
  describeCommand(itemAssign, 'help.bank.reconciling_item.assign.description');
  withContext(itemAssign);
  optionByKey(itemAssign, '--owner <name>', 'help.bank.reconciling_item.assign.option.owner');
  optionByKey(itemAssign, '--expected <date>', 'help.bank.reconciling_item.assign.option.expected');
  optionByKey(itemAssign, '--clear-expected', 'help.bank.reconciling_item.assign.option.clear_expected');
  optionByKey(itemAssign, '--escalation <level>', 'help.bank.reconciling_item.assign.option.escalation', {
    params: { values: ESCALAMIENTOS.join(', ') },
  });
  optionByKey(itemAssign, '--note <text>', 'help.bank.reconciling_item.assign.option.note');
  optionByKey(itemAssign, '--reason <text>', 'help.bank.reconciling_item.assign.option.reason');
  optionByKey(itemAssign, '--json', 'help.bank.reconciling_item.assign.option.json');
  // ✗ y no ✓: la fecha esperada es LA PROMESA DE ALGUIEN. Un agente que la
  // invente fabrica justo el patrón contra el que luego se mide si una partida
  // se está persiguiendo o envejeciendo sola.
  declareRisk(itemAssign, {
    risk: 'escritura',
    agent: false,
    // Las cuatro columnas llevan nombre castellano en el esquema (054) y NO
    // se renombran: lo persistido es contrato. Lo que sí se escribe en inglés
    // es la frase que las presenta, que es la parte que un lector lee.
    writes:
      'reconciling_items: who chases it, when it is expected, how far it has escalated and ' +
      'the note (responsable, fecha_esperada, escalamiento, notas) + audit_log',
  });
  itemAssign.addHelpText('after', EJEMPLOS.itemAssign);
  itemAssign.action(
    (
      sesion: string,
      item: string,
      opts: CommonOpts & {
        owner?: string;
        expected?: string;
        clearExpected?: boolean;
        escalation?: string;
        note?: string;
      }
    ) =>
      run(async () => {
        const { dryRun, reason } = gateMutation(itemAssign, opts as unknown as Record<string, unknown>);
        const ctx = await entityOf(opts);

        if (opts.expected && opts.clearExpected) {
          throw usageError(t('bank.item.assign.expected_contradiction'));
        }
        if (
          opts.owner === undefined && opts.expected === undefined &&
          !opts.clearExpected && opts.escalation === undefined && opts.note === undefined
        ) {
          throw usageError(t('bank.item.assign.nothing_to_assign'));
        }
        if (opts.escalation && !ESCALAMIENTOS.includes(opts.escalation as never)) {
          throw usageError(
            t('bank.item.assign.escalation_unknown', {
              values: ESCALAMIENTOS.join(', '),
              value: opts.escalation,
            })
          );
        }

        // `--clear-expected` manda un null EXPLÍCITO. Sin distinguirlo de
        // «no lo mencionó», quitar la fecha sería imposible: el servicio sólo
        // toca los campos presentes.
        const seguimiento = {
          ...(opts.owner !== undefined ? { responsable: opts.owner } : {}),
          ...(opts.clearExpected
            ? { fechaEsperada: null }
            : opts.expected !== undefined
              ? { fechaEsperada: opts.expected }
              : {}),
          ...(opts.escalation !== undefined
            ? { escalamiento: opts.escalation as (typeof ESCALAMIENTOS)[number] }
            : {}),
          ...(opts.note !== undefined ? { notas: opts.note } : {}),
        };

        if (dryRun) {
          process.stdout.write(
            `${deps.palette.bold(t('bank.item.assign.would'))} ${deps.palette.dim(JSON.stringify(seguimiento))}\n`
          );
          return;
        }

        // MNE-001-958: who assigned it goes to the audit row the service writes.
        const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
        const r = await asignarPartida(
          ctx.entityId,
          uuidDeBandera('<session>', sesion),
          uuidDeBandera('<item>', item),
          seguimiento,
          { userId: reviewer.userId, reason: reason ?? null }
        );
        render([partidaConciliatoriaComoFila(r)], { ...opts, idField: 'id' });
      })
  );

  // ---- bank reconciling-item correct -------------------------------
  //
  // La clasificación automática propone POR SIGNO, y el signo no distingue una
  // comisión de un error del banco. Sin esta hoja, cuatro de los seis tipos
  // —los dos errores entre ellos— eran inalcanzables desde el binario.
  const itemCorrect = reconcilingItem
    .command('correct')
    .alias('corregir');
  argumentByKey(itemCorrect, '<session>', 'help.bank.reconciling_item.correct.argument.session');
  argumentByKey(itemCorrect, '<item>', 'help.bank.reconciling_item.correct.argument.item');
  describeCommand(itemCorrect, 'help.bank.reconciling_item.correct.description');
  withContext(itemCorrect);
  optionByKey(itemCorrect, '--type <name>', 'help.bank.reconciling_item.correct.option.type', {
    mandatory: true,
    params: { types: TIPOS_DE_PARTIDA.join(', ') },
  });
  optionByKey(itemCorrect, '--amount <amount>', 'help.bank.reconciling_item.correct.option.amount');
  optionByKey(itemCorrect, '--reason <text>', 'help.bank.reconciling_item.correct.option.reason');
  optionByKey(itemCorrect, '--json', 'help.bank.reconciling_item.correct.option.json');
  // ✗: decidir que una diferencia fue error DEL BANCO y no DE LOS LIBROS
  // decide a quién se le reclama.
  declareRisk(itemCorrect, {
    risk: 'escritura',
    agent: false,
    writes: 'reconciling_items: what the item really was, and for how much (tipo, importe) + audit_log',
  });
  itemCorrect.addHelpText('after', EJEMPLOS.itemCorrect);
  itemCorrect.action(
    (sesion: string, item: string, opts: CommonOpts & { type: string; amount?: string }) =>
      run(async () => {
        const { dryRun, reason } = gateMutation(itemCorrect, opts as unknown as Record<string, unknown>);
        const ctx = await entityOf(opts);
        const tipo = exigirTipoDePartida(opts.type);

        if (dryRun) {
          process.stdout.write(
            `${deps.palette.bold(t('bank.item.correct.would', { type: tipo }))}` +
              (opts.amount ? deps.palette.dim(` ${t('bank.item.correct.contribution', { amount: opts.amount })}`) : '') +
              '\n'
          );
          return;
        }

        // MNE-001-958: who corrected it goes to the audit row the service writes.
        const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
        const r = await reclasificarPartida(
          ctx.entityId,
          uuidDeBandera('<session>', sesion),
          uuidDeBandera('<item>', item),
          { tipo, ...(opts.amount !== undefined ? { importe: opts.amount } : {}) },
          { userId: reviewer.userId, reason: reason ?? null }
        );
        render([partidaConciliatoriaComoFila(r)], { ...opts, idField: 'id' });
      })
  );

  // ---- bank adjustment create --------------------------------------
  const adjCreate = describeCommand(
    argumentByKey(
      adjustment.command('create').alias('crear'),
      '<session>',
      'help.bank.adjustment.create.argument.session'
    ),
    'help.bank.adjustment.create.description'
  );
  withContext(adjCreate);
  withNote(adjCreate);
  optionByKey(adjCreate, `--type <${TIPOS_DE_AJUSTE.join('|')}>`, 'help.bank.adjustment.create.option.type', {
    mandatory: true,
  });
  optionByKey(adjCreate, '--amount <amount>', 'help.bank.adjustment.create.option.amount', { mandatory: true });
  optionByKey(adjCreate, '--gl-account <code>', 'help.bank.adjustment.create.option.gl_account', {
    params: { types: ROLES_QUE_FALTAN.map((r) => r.tipo).join(', ') },
  });
  optionByKey(adjCreate, '--item <id>', 'help.bank.adjustment.create.option.item');
  optionByKey(adjCreate, '--json', 'help.bank.adjustment.create.option.json');
  // ESCRITURA + IA ✓ con `draftOnly`, y aquí también es literal: lo que se
  // escribe es una fila en `reconciliation_adjustments` con
  // `journal_entry_id` NULL y un BORRADOR en `ai_drafts` que espera a
  // `mnemosine review`. La columna se rellena en F05d, al contabilizar detrás
  // de una firma; ninguna bandera de esta hoja abre ese camino. Es lo que el
  // catálogo promete en negritas («crea **como borradores**; nunca contabiliza
  // por su cuenta») y lo que `bank reconciliation status` deja COMPROBAR fila a
  // fila, enseñando `draft_status` junto a `journal_entry` vacío.
  declareRisk(adjCreate, {
    risk: 'escritura',
    agent: true,
    draftOnly: true,
    writes:
      'reconciliation_adjustments (journal_entry_id NULL) + ai_drafts (a draft awaiting ' +
      'review); NEVER journal_entries',
  });
  adjCreate.addHelpText('after', EJEMPLOS.adjCreate);
  adjCreate.action(
    (
      sesion: string,
      opts: CommonOpts & {
        type: string; amount: string; glAccount?: string; item?: string; note?: string;
      }
    ) =>
      run(async () => {
        const ctx = await entityForWrite(opts);
        gateMutation(adjCreate, opts as unknown as Record<string, unknown>);
        const reviewer = await resolveReviewer(ctx.tenantId, opts.user);

        const r = await crearAjuste(
          ctx.entityId,
          uuidDeBandera('<session>', sesion),
          {
            tipo: exigirTipoDeAjuste(opts.type),
            cuenta: opts.glAccount,
            // Firmado y como CADENA: el servicio comprueba que el signo y el
            // tipo estén de acuerdo y RECHAZA en vez de voltearlo, porque
            // voltear un signo por su cuenta es cómo un dato equivocado se
            // convierte en un asiento correcto de algo que no pasó.
            importe: exigirImporte('--amount', opts.amount),
          },
          reviewer.userId,
          {
            reconcilingItemId: opts.item ? uuidDeBandera('--item', opts.item) : undefined,
            descripcion: opts.note,
          }
        );

        const p = deps.palette;
        if (opts.json) {
          render(
            [
              {
                type: r.tipo,
                amount: r.importe,
                counterparty_account: r.cuenta,
                bank_account: r.cuentaDeBanco,
                draft: r.draftId,
                // SIEMPRE null aquí, y sale en la salida para que la promesa se
                // pueda comprobar sin abrir el código.
                journal_entry: r.journalEntryId,
                lines: r.lineas,
                id: r.id,
              },
            ],
            { json: true, idField: 'id' }
          );
        } else {
          process.stdout.write(
            `${p.green('✔')} ${p.bold(r.id)} ${p.dim(
              t('bank.adjustment.create.summary', {
                type: r.tipo,
                amount: r.importe,
                account: r.cuenta,
                bankAccount: r.cuentaDeBanco,
                draft: r.draftId,
              })
            )}\n`
          );
          for (const l of r.lineas) {
            process.stdout.write(
              `    ${l.account_code.padEnd(12)}${
                l.debit === undefined ? ''.padStart(14) : String(l.debit).padStart(14)
              }${l.credit === undefined ? '' : String(l.credit).padStart(14)}\n`
            );
          }
        }
        process.stderr.write(p.dim(`  ${t('bank.adjustment.create.draft_note')}\n`));
        // 11 es «no falló: espera a una persona», que es exactamente lo que
        // deja esta hoja. Un 0 diría que el ajuste ya está en los libros.
        return ExitCode.NEEDS_HUMAN;
      })
  );

  // ---- bank reconciliation close -----------------------------------
  const reconClose = describeCommand(
    argumentByKey(
      reconciliation.command('close').alias('cerrar'),
      '<session>',
      'help.bank.reconciliation.close.argument.session'
    ),
    'help.bank.reconciliation.close.description'
  );
  withContext(reconClose);
  withNote(reconClose);
  optionByKey(reconClose, '--tolerance <amount>', 'help.bank.reconciliation.close.option.tolerance');
  optionByKey(reconClose, '--dry-run', 'help.bank.reconciliation.close.option.dry_run');
  optionByKey(reconClose, '-y, --yes', 'help.bank.reconciliation.close.option.yes');
  optionByKey(reconClose, '--json', 'help.bank.reconciliation.close.option.json');
  // ESCRITURA Y ✗, y es la hoja que el tramo entero existe para hacer
  // verdadera: mueve `status` a 'balanced', que es lo que `period-close.ts` lee
  // como la evidencia de que el efectivo de esta cuenta se verificó contra el
  // banco. Un agente no firma eso.
  declareRisk(reconClose, {
    risk: 'escritura',
    agent: false,
    writes:
      'reconciliation_sessions (status=balanced + arithmetic_computed_at + closed_at/by + the six ' +
      'FROZEN summary columns, ending_balance_per_books through other_adjustments, plus variance ' +
      'and closing_tolerance); NEVER a journal entry — the adjustments stay drafts',
  });
  reconClose.addHelpText('after', EJEMPLOS.reconClose);
  reconClose.action(
    (
      sesion: string,
      opts: CommonOpts & { tolerance?: string; note?: string; dryRun?: boolean; yes?: boolean }
    ) =>
      run(async () => {
        const ctx = await entityForWrite(opts);
        const { dryRun } = gateMutation(reconClose, opts as unknown as Record<string, unknown>);
        const scope = entityScope(ctx.tenantId, ctx.entityId);
        const tolerancia = opts.tolerance
          ? exigirImporte('--tolerance', opts.tolerance)
          : undefined;

        // SE LEE ANTES DE ACTUAR, y por una razón que no es la comodidad: un
        // rechazo que sólo dice «no cuadra» obliga a rehacer la resta a mano.
        // La verificación que MANDA sigue siendo la del servicio —recalcula
        // dentro de la transacción, con la fila bajo candado—; esto es la misma
        // lectura, para poder enseñar la aritmética completa antes de pedir la
        // firma y para nombrar lo que falta cuando no se puede dar.
        const previo = await estadoDeSesion(scope, { sesionId: sesion, tolerancia });
        if (previo.sesion.estado === 'in_progress' && !previo.listaParaCerrar) {
          const a = previo.aritmetica;
          if (opts.json) {
            render([{ ...estadoComoDocumento(previo), closed: false }], {
              json: true,
              idField: 'id',
            });
          } else {
            imprimirAritmetica(previo);
            imprimirContadores(previo);
            imprimirBloqueantes(previo);
            process.stdout.write(
              `\n  ${deps.palette.red('✘')} ${t('bank.reconciliation.close.refused', {
                session: previo.sesion.id,
                variance: a.variacion ?? t('bank.reconciliation.close.variance_missing_side'),
                unclassified: a.sinClasificar,
                undated: a.sinFechar,
              })}\n`
            );
          }
          process.stderr.write(
            deps.palette.dim(`  ${t('bank.reconciliation.close.what_balanced_would_claim')}\n`)
          );
          return exitCodeFor({ statusCode: 422 });
        }

        // No se pregunta por una sesión que ya está firmada: la respuesta no
        // podría cambiar nada, y quien la conteste creería que sí. `cerrarSesion`
        // la rechaza con el conflicto que corresponde.
        if (!dryRun && opts.yes !== true && previo.sesion.estado === 'in_progress') {
          // La aritmética se enseña ANTES de preguntar: la orden es corta —tres
          // palabras y un id— y lo que se firma es una aseveración que otro
          // tablero lee como evidencia.
          if (legible(opts)) {
            imprimirAritmetica(previo);
            imprimirContadores(previo);
          }
          const ok = await ask(
            t('bank.reconciliation.close.confirm', {
              account: previo.sesion.cuenta.nombre,
              until: previo.sesion.hasta,
              variance: previo.aritmetica.variacion ?? '—',
            })
          );
          if (!ok) {
            throw abortedByUser(
              stdin.isTTY
                ? t('bank.aborted.no_changes')
                : t('bank.reconciliation.close.no_terminal')
            );
          }
        }

        const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
        const r = await cerrarSesion(
          scope,
          sesion,
          { tolerancia, notas: opts.note },
          { userId: reviewer.userId, dryRun }
        );

        const p = deps.palette;
        if (opts.json) {
          render(
            [
              {
                status: r.estado,
                variance: r.congelado.variance,
                books_balance: r.congelado.saldoLibros,
                outstanding_checks: r.congelado.chequesEnCirculacion,
                deposits_in_transit: r.congelado.depositosEnTransito,
                bank_charges: r.congelado.cargosDelBanco,
                bank_credits: r.congelado.abonosDelBanco,
                other_adjustments: r.congelado.otrosAjustes,
                arithmetic_computed_at: r.congelado.aritmeticaCalculadaEl,
                tolerance: r.aritmetica.tolerancia,
                policy_tolerance: r.criterios.tolerancia.valor,
                policy_unexplained_line: r.criterios.lineaSinPartida.valor,
                bank_adjusted: r.aritmetica.banco.ajustado,
                books_adjusted: r.aritmetica.libros.ajustado,
                closed: true,
                dry_run: r.ensayo,
                id: r.sesionId,
              },
            ],
            { json: true, idField: 'id' }
          );
        } else {
          process.stdout.write(
            `${dryRun ? p.yellow('◑') : p.green('✔')} ${p.bold(r.sesionId)} ${p.dim(
              t('bank.reconciliation.close.summary', {
                status: r.estado,
                variance: r.aritmetica.variacion ?? '—',
                bankAdjusted: r.aritmetica.banco.ajustado ?? '—',
                booksAdjusted: r.aritmetica.libros.ajustado ?? '—',
              })
            )}\n`
          );
          process.stdout.write(
            `  ${p.dim(
              t('bank.reconciliation.close.frozen_summary', {
                books: r.congelado.saldoLibros,
                checks: r.congelado.chequesEnCirculacion,
                deposits: r.congelado.depositosEnTransito,
                charges: r.congelado.cargosDelBanco,
                credits: r.congelado.abonosDelBanco,
                other: r.congelado.otrosAjustes,
              })
            )}\n`
          );
        }
        // La marca que salió DE LA BASE: es la que el CHECK
        // `sesion_balanceada_con_aritmetica` de la 053 acaba de aceptar, y sin
        // ella la fila no habría podido llegar a 'balanced'.
        process.stderr.write(
          p.dim(
            `  ${t('bank.reconciliation.close.arithmetic_stamp', {
              date: r.congelado.aritmeticaCalculadaEl ?? '—',
            })}\n`
          )
        );
        if (dryRun) {
          process.stderr.write(p.yellow(`  ${t('bank.reconciliation.close.dry_run')}\n`));
        }
      })
  );

  // ---- bank reconciliation approve ---------------------------------
  //
  // LA FIRMA. Es la primera hoja de esta familia declarada `irreversible`, y no
  // porque escriba en el mayor —no lo hace— sino porque una firma no se retira:
  // volver a aprobar escribiría otro hash encima del primero y «¿esto es lo que
  // se aprobó?» dejaría de tener una sola respuesta. El servicio lo rechaza; la
  // declaración lo dice. Retirarla es otro acto, `reopen` (MNE-001-044), que
  // exige motivo y deja la firma vieja en la bitácora.
  const reconApprove = describeCommand(
    argumentByKey(
      reconciliation.command('approve').alias('aprobar'),
      '<session>',
      'help.bank.reconciliation.approve.argument.session'
    ),
    'help.bank.reconciliation.approve.description'
  );
  withContext(reconApprove);
  optionByKey(reconApprove, '--reason <text>', 'help.bank.reconciliation.approve.option.reason');
  optionByKey(reconApprove, '--json', 'help.bank.reconciliation.approve.option.json');
  declareRisk(reconApprove, {
    risk: 'irreversible',
    llave: { scope: 'bank reconciliation approve' },
    agent: false,
    writes:
      'reconciliation_sessions (status=approved + approved_by/at + approval_reason + ' +
      'approval_snapshot + approval_hash, all in ONE statement because the 055 CHECKs ' +
      'sesion_firma_coherente and sesion_aprobada_con_firma refuse half a signature); ' +
      'NEVER journal_entries — the ledger is moved by `post`',
  });
  reconApprove.addHelpText('after', EJEMPLOS.reconApprove);
  reconApprove.action(
    (
      sesion: string,
      opts: CommonOpts & {
        reason?: string; dryRun?: boolean; yes?: boolean; idempotencyKey?: string;
      }
    ) =>
      run(async () => {
        const ctx = await entityForWrite(opts);
        const { dryRun } = gateMutation(reconApprove, opts as unknown as Record<string, unknown>);
        const scope = entityScope(ctx.tenantId, ctx.entityId);
        // La forma se comprueba antes de gastar una conexión: un id mal
        // tecleado es uso (2), no una sesión que no cuadra (4).
        const sesionId = uuidDeBandera('<session>', sesion);
        const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
        const p = deps.palette;

        const firmar = (ensayo: boolean): Promise<ResultadoAprobacion> =>
          aprobarSesion(
            scope,
            sesionId,
            { motivo: opts.reason },
            { userId: reviewer.userId, dryRun: ensayo }
          );

        /**
         * QUÉ SE ESTÁ FIRMANDO, ANTES DE FIRMARLO.
         *
         * Firmar a ciegas es exactamente el defecto que la instantánea viene a
         * impedir: la 055 guarda un documento congelado para que un auditor
         * pueda saber qué había sobre la mesa, y una superficie que pide la
         * firma sin enseñar ese documento deja al firmante en la posición del
         * auditor sin instantánea. Los números salen del ENSAYO, así que son
         * los mismos que la escritura real va a congelar, hash incluido.
         */
        const mostrarLoQueSeFirma = (r: ResultadoAprobacion): void => {
          const s = r.instantanea;
          const out = process.stdout;
          const renglon = (etiqueta: string, valor: string): void => {
            out.write(`    ${etiqueta.padEnd(20)}${valor}\n`);
          };
          out.write(`\n  ${p.bold(t('bank.reconciliation.approve.title'))}\n`);
          renglon(
            t('bank.reconciliation.approve.label.session'),
            `${r.sesionId} · ${s.sesion.desde} → ${s.sesion.hasta} · ${s.sesion.moneda}`
          );
          renglon(t('bank.reconciliation.approve.label.account'), s.sesion.bankAccountId);
          renglon(
            t('bank.reconciliation.approve.label.statement'),
            s.sesion.statementId ?? t('bank.reconciliation.approve.no_statement')
          );
          // La variación VIVA y la CONGELADA, las dos: aprobar exige que la
          // segunda reproduzca la primera, y enseñarlas juntas es lo que
          // permite ver que se comparó algo.
          renglon(
            t('bank.reconciliation.approve.label.variance'),
            t('bank.reconciliation.approve.variance_value', {
              live: s.saldos.variacion ?? t('bank.reconciliation.variance_not_computed'),
              frozen: s.congelado.variance,
            })
          );
          renglon(
            t('bank.reconciliation.approve.label.members'),
            t('bank.reconciliation.approve.members_value', {
              items: s.miembros.partidas.length,
              matches: s.miembros.cotejos.length,
              adjustments: s.miembros.ajustes.length,
            })
          );
          // `hash` no pasa por el catálogo: se escribe igual en los dos
          // idiomas, y una clave cuya traducción es la fuente copiada es lo
          // que `tests/i18n/sync.spec.ts` §5 rechaza por su nombre.
          renglon('hash', r.hash);
          renglon(
            t('bank.reconciliation.approve.label.segregation'),
            t('bank.reconciliation.approve.segregation_value', {
              preparer:
                r.segregacion.preparador ?? t('bank.reconciliation.approve.nobody_recorded'),
              policy: r.segregacion.politica,
            }) +
              (r.segregacion.politicaDefinida
                ? ''
                : ` ${t('bank.reconciliation.approve.policy_default')}`)
          );
          if (r.segregacion.nota) out.write(`    ${p.yellow(textIn(r.segregacion.nota, getLanguage()))}\n`);
        };

        const { repetido, resultado: r } = await actoIrreversible({
          opts,
          dryRun,
          comando: 'bank reconciliation approve',
          ensayar: () => firmar(true),
          ejecutar: () =>
            bajoLlave(
              ctx,
              {
                scope: 'bank reconciliation approve',
                clave: opts.idempotencyKey,
                // El MOTIVO entra en la carga: aprobar con otra justificación
                // es otro acto, y devolverle el informe del primero lo
                // escondería detrás de una llave reutilizada.
                payloadHash: hashDeCarga(sesionId, opts.reason ?? ''),
              },
              () => firmar(false)
            ),
          mostrar: mostrarLoQueSeFirma,
          pregunta: (previo) =>
            t('bank.reconciliation.approve.confirm', {
              session: previo.sesionId,
              hash: previo.hash.slice(0, 12),
              items: previo.instantanea.miembros.partidas.length,
              adjustments: previo.instantanea.miembros.ajustes.length,
              variance: previo.instantanea.saldos.variacion ?? '—',
            }),
        });
        if (repetido) {
          avisarRepetido(
            opts.idempotencyKey,
            t('bank.reconciliation.approve.already_signed', { session: r.sesionId })
          );
        }

        if (opts.json) {
          render([aprobacionComoDocumento(r)], { json: true, idField: 'id' });
        } else {
          // Sin ensayo previo no se ha enseñado nada todavía: se enseña ahora.
          if (opts.yes === true || dryRun) mostrarLoQueSeFirma(r);
          process.stdout.write(
            `${dryRun ? p.yellow('◑') : p.green('✔')} ${p.bold(r.sesionId)} ${p.dim(
              t('bank.reconciliation.approve.summary', {
                status: r.estado,
                by: r.aprobadaPor,
                on: r.aprobadaEl,
              }) + `${r.motivo ? ` · ${r.motivo}` : ''}`
            )}\n`
          );
          process.stdout.write(`  ${p.dim('hash')} ${r.hash}\n`);
        }
        process.stderr.write(p.dim(`  ${t('bank.reconciliation.approve.not_posted_yet')}\n`));
        if (dryRun) {
          process.stderr.write(p.yellow(`  ${t('bank.reconciliation.approve.dry_run')}\n`));
        }
      })
  );

  // ---- bank reconciliation reopen ----------------------------------
  //
  // MNE-001-044 and MNE-001-130 (#302). The way out of a trapped month: an
  // approved or posted session with a wrong item or match goes back to
  // `in_progress`, and the same range is closed and signed again. A posted
  // session's adjustment entries are reversed, never deleted. Irreversible for the same reason as `approve`:
  // the signature it withdraws cannot be put back, only given again. The
  // kernel adds --dry-run, --yes and --idempotency-key, and --reason is
  // required because `reopen` is an undo verb.
  const reconReopen = describeCommand(
    argumentByKey(
      reconciliation.command('reopen').alias('reabrir'),
      '<session>',
      'help.bank.reconciliation.reopen.argument.session'
    ),
    'help.bank.reconciliation.reopen.description'
  );
  withContext(reconReopen);
  optionByKey(reconReopen, '--json', 'help.bank.reconciliation.reopen.option.json');
  declareRisk(reconReopen, {
    risk: 'irreversible',
    llave: { scope: 'bank reconciliation reopen' },
    agent: false,
    writes:
      'reconciliation_sessions (status approved|posted → in_progress, signature, close and post ' +
      'columns cleared in ONE guarded statement); for a posted session, journal_entries ' +
      '(a reversing mirror per adjustment entry, never a delete), ai_drafts (a new pending ' +
      'draft per adjustment), reconciliation_matches (closed) and the seals; audit_log action ' +
      'reopen with the withdrawn hash and snapshot',
  });
  reconReopen.addHelpText('after', EJEMPLOS.reconReopen);
  reconReopen.action(
    (
      session: string,
      opts: CommonOpts & {
        reason?: string; dryRun?: boolean; yes?: boolean; idempotencyKey?: string;
      }
    ) =>
      run(async () => {
        const ctx = await entityForWrite(opts);
        const { dryRun, reason } = gateMutation(
          reconReopen,
          opts as unknown as Record<string, unknown>
        );
        const scope = entityScope(ctx.tenantId, ctx.entityId);
        const sessionId = uuidDeBandera('<session>', session);
        const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
        const p = deps.palette;

        const reopen = (rehearsal: boolean): Promise<ReopenResult> =>
          reopenSession(
            scope,
            sessionId,
            { reason: reason ?? '' },
            { userId: reviewer.userId, dryRun: rehearsal }
          );

        const show = (r: ReopenResult): void => {
          process.stdout.write(`\n  ${p.bold(t('bank.reconciliation.reopen.title'))}\n`);
          process.stdout.write(
            `    ${t('bank.reconciliation.reopen.transition', {
              session: r.sessionId, from: r.from, to: r.to, previous: r.previousStatus,
            })}\n`
          );
          for (const x of r.reversals) {
            process.stdout.write(
              `    ${t('bank.reconciliation.reopen.reversal', {
                entry: x.entryNumber, reversal: x.reversalNumber,
              })}\n`
            );
          }
          process.stdout.write(
            `    ${t('bank.reconciliation.reopen.withdrawn', {
              by: r.withdrawnSignature.approvedBy, on: r.withdrawnSignature.approvedAt,
            })}\n`
          );
          process.stdout.write(`    hash ${r.withdrawnSignature.hash}\n`);
        };

        const { repetido: repeated, resultado: r } = await actoIrreversible({
          opts,
          dryRun,
          comando: 'bank reconciliation reopen',
          ensayar: () => reopen(true),
          ejecutar: () =>
            bajoLlave(
              ctx,
              {
                scope: 'bank reconciliation reopen',
                clave: opts.idempotencyKey,
                payloadHash: hashDeCarga(sessionId, reason ?? ''),
              },
              () => reopen(false)
            ),
          mostrar: show,
          pregunta: (preview) =>
            t('bank.reconciliation.reopen.confirm', {
              session: preview.sessionId,
              hash: preview.withdrawnSignature.hash.slice(0, 12),
              reversals: preview.reversals.length,
            }),
        });
        if (repeated) {
          avisarRepetido(
            opts.idempotencyKey,
            t('bank.reconciliation.reopen.already_reopened', { session: r.sessionId })
          );
        }

        if (opts.json) {
          render(
            [
              {
                id: r.sessionId,
                status: r.status,
                previous_status: r.previousStatus,
                period: `${r.from}..${r.to}`,
                withdrawn_hash: r.withdrawnSignature.hash,
                withdrawn_approved_by: r.withdrawnSignature.approvedBy,
                withdrawn_approved_at: r.withdrawnSignature.approvedAt,
                reversals: r.reversals.map((x) => ({
                  adjustment: x.adjustmentId,
                  entry: x.entryNumber,
                  reversal: x.reversalNumber,
                  new_draft: x.newDraftId,
                })),
                reason: r.reason,
                dry_run: r.dryRun,
              },
            ],
            { json: true, idField: 'id' }
          );
        } else {
          if (opts.yes === true || dryRun) show(r);
          process.stdout.write(
            `${dryRun ? p.yellow('◑') : p.green('✔')} ${p.bold(r.sessionId)} ${p.dim(
              t('bank.reconciliation.reopen.summary', { status: r.status }) + ` · ${r.reason}`
            )}\n`
          );
        }
        process.stderr.write(p.dim(`  ${t('bank.reconciliation.reopen.next')}\n`));
        if (dryRun) {
          process.stderr.write(p.yellow(`  ${t('bank.reconciliation.reopen.dry_run')}\n`));
        }
      })
  );

  // ---- bank reconciliation post ------------------------------------
  //
  // LA HOJA QUE MUEVE EL MAYOR. Postea los asientos de los ajustes que la firma
  // congeló, sella las líneas de libros que produjeron —el ÚNICO UPDATE que la
  // 041 admite sobre una línea posteada—, escribe el cotejo contra el
  // movimiento del extracto que las explica y resuelve la partida que el ajuste
  // dejó sin objeto. Los cuatro caen juntos o no cae ninguno.
  const reconPost = describeCommand(
    argumentByKey(
      reconciliation.command('post').alias('contabilizar'),
      '<session>',
      'help.bank.reconciliation.post.argument.session'
    ),
    'help.bank.reconciliation.post.description'
  );
  withContext(reconPost);
  withNote(reconPost);
  optionByKey(reconPost, '--json', 'help.bank.reconciliation.post.option.json');
  declareRisk(reconPost, {
    risk: 'irreversible',
    llave: { scope: 'bank reconciliation post' },
    agent: false,
    writes:
      'journal_entries + journal_entry_lines (POSTED, by the engine); ' +
      'reconciliation_adjustments.journal_entry_id; ai_drafts (closes the draft that was posted); ' +
      'reconciliation_match_groups + reconciliation_matches (the match that closes the circle); ' +
      'journal_entry_lines.is_reconciled/reconciled_at/reconciliation_id (the SEAL: the only ' +
      'three columns migration 041 lets anyone touch on a posted line); ' +
      'reconciling_items.resuelta_at; ' +
      'reconciliation_sessions (status=posted + posted_at + posted_by)',
  });
  reconPost.addHelpText('after', EJEMPLOS.reconPost);
  reconPost.action(
    (
      sesion: string,
      opts: CommonOpts & {
        note?: string; dryRun?: boolean; yes?: boolean; idempotencyKey?: string;
      }
    ) =>
      run(async () => {
        const ctx = await entityForWrite(opts);
        const { dryRun } = gateMutation(reconPost, opts as unknown as Record<string, unknown>);
        const scope = entityScope(ctx.tenantId, ctx.entityId);
        const sesionId = uuidDeBandera('<session>', sesion);
        const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
        const p = deps.palette;

        const contabilizar = (ensayo: boolean): Promise<ResultadoContabilizacion> =>
          contabilizarSesion(
            scope,
            sesionId,
            { notas: opts.note },
            { userId: reviewer.userId, dryRun: ensayo }
          );

        /**
         * LOS ASIENTOS, UNO POR UNO, ANTES DE ESCRIBIRLOS.
         *
         * Salen del ENSAYO, así que llevan el número de póliza que la escritura
         * real va a asignar y la distinción entre POSTEAR y ADOPTAR ya resuelta
         * —adoptar es reconocer el asiento que `mnemosine review` ya creó por
         * este mismo ajuste, y contarlo como posteado diría que este acto
         * escribió algo que no escribió—.
         *
         * LA CONTRAPARTIDA NO SE IMPRIME AQUÍ Y HAY QUE DECIRLO. Cada asiento
         * mueve dos cuentas: la de mayor del banco —la del sello, común a
         * todos, la que esta hoja nombra— y la que se eligió al crear el ajuste
         * (`--gl-account`, o el rol de su tipo), que vive dentro del borrador.
         * Esta capa no lee `ai_drafts`: inventar aquí un código de cuenta
         * «probable» sería adivinar en la pantalla que alguien mira antes de
         * mover el mayor. La imprimió `bank adjustment create` línea a línea, y
         * la vuelve a imprimir `mnemosine review` sobre el borrador.
         */
        const mostrarAsientos = (r: ResultadoContabilizacion): void => {
          const out = process.stdout;
          if (r.yaContabilizada) {
            out.write(
              `\n  ${p.yellow(t('bank.reconciliation.post.already_posted'))}: ` +
                `${t('bank.reconciliation.post.already_posted_detail', {
                  count: r.asientos.length,
                })}\n`
            );
            return;
          }
          out.write(`\n  ${p.bold(t('bank.reconciliation.post.entries_title'))}\n`);
          if (r.asientos.length === 0) {
            out.write(`    ${p.dim(t('bank.reconciliation.post.no_entries'))}\n`);
          }
          for (const a of r.asientos) {
            out.write(
              `    ${a.tipo.padEnd(14)}${a.importe.padStart(16)}  ` +
                `${
                  a.adoptado
                    ? p.dim(t('bank.reconciliation.post.adopted'))
                    : p.green(t('bank.reconciliation.post.new'))
                } ` +
                `${t('bank.reconciliation.post.entry_ref', {
                  entry: a.entryNumber ?? a.journalEntryId,
                  draft: a.draftId ?? '—',
                })}\n`
            );
          }
          out.write(`    ${p.dim(t('bank.reconciliation.post.counterpart_note'))}\n`);
          out.write(
            `\n  ${p.bold(t('bank.reconciliation.post.sealed_title'))}\n` +
              `    ${String(r.partidasSelladas).padStart(4)} ` +
              `${t('bank.reconciliation.post.sealed_lines', { count: r.partidasSelladas })}\n` +
              `    ${String(r.cotejosEscritos).padStart(4)} ` +
              `${t('bank.reconciliation.post.sealed_matches', { count: r.cotejosEscritos })}\n` +
              `    ${String(r.partidasResueltas).padStart(4)} ` +
              `${t('bank.reconciliation.post.sealed_items', { count: r.partidasResueltas })}\n`
          );
        };

        const { repetido, resultado: r } = await actoIrreversible({
          opts,
          dryRun,
          comando: 'bank reconciliation post',
          ensayar: () => contabilizar(true),
          ejecutar: () =>
            bajoLlave(
              ctx,
              {
                scope: 'bank reconciliation post',
                clave: opts.idempotencyKey,
                payloadHash: hashDeCarga(sesionId, opts.note ?? ''),
              },
              () => contabilizar(false)
            ),
          mostrar: mostrarAsientos,
          pregunta: (previo) =>
            previo.yaContabilizada
              ? t('bank.reconciliation.post.confirm_noop', { session: previo.sesionId })
              : t('bank.reconciliation.post.confirm', {
                  entries: previo.asientos.filter((a) => !a.adoptado).length,
                  session: previo.sesionId,
                  lines: previo.partidasSelladas,
                }),
        });
        if (repetido) {
          avisarRepetido(
            opts.idempotencyKey,
            t('bank.reconciliation.post.already_posted_short', { session: r.sesionId })
          );
        }

        if (opts.json) {
          render([contabilizacionComoDocumento(r)], { json: true, idField: 'id' });
        } else {
          if (opts.yes === true || dryRun) mostrarAsientos(r);
          process.stdout.write(
            `${dryRun ? p.yellow('◑') : p.green('✔')} ${p.bold(r.sesionId)} ${p.dim(
              t('bank.reconciliation.post.summary', {
                status: r.estado,
                posted: r.posteados,
                adopted: r.adoptados,
                lines: r.partidasSelladas,
                matches: r.cotejosEscritos,
                items: r.partidasResueltas,
              })
            )}\n`
          );
        }
        // EL SELLO NO ALCANZA A LAS PARTIDAS DE LIBROS, y decirlo aquí evita la
        // pregunta que sigue: un cheque en circulación sigue sin aparecer en el
        // banco después de contabilizar, y sellarlo lo escondería justo el mes
        // en que el banco por fin lo va a mostrar.
        process.stderr.write(p.dim(`  ${t('bank.reconciliation.post.seal_note')}\n`));
        if (dryRun) {
          process.stderr.write(p.yellow(`  ${t('bank.reconciliation.post.dry_run')}\n`));
        }
      })
  );

  // ---- bank reconciliation generate --------------------------------
  const reconGenerate = describeCommand(
    argumentByKey(
      reconciliation.command('generate').alias('generar'),
      '<session>',
      'help.bank.reconciliation.generate.argument.session'
    ),
    'help.bank.reconciliation.generate.description'
  );
  withOutput(withContext(reconGenerate));
  declareRisk(reconGenerate, { risk: 'lectura', agent: true });
  reconGenerate.addHelpText('after', EJEMPLOS.reconGenerate);
  reconGenerate.action((sesion: string, opts: CommonOpts) =>
    run(async () => {
      // EL PDF Y EL XLSX QUE NO SE FINGEN. El catálogo escribe
      // `--format <pdf|xlsx|json>` y el proyecto no tiene dependencia de
      // ninguno de los dos. Añadir una para este tramo, o peor, escribir un
      // archivo con extensión .pdf que no lo sea, pondría un documento falso en
      // un expediente de auditoría. Se rechaza nombrando lo que sí hay.
      const pedido = (opts.format ?? 'table').trim().toLowerCase();
      if (pedido === 'pdf' || pedido === 'xlsx') {
        throw usageError(t('bank.reconciliation.generate.no_pdf_or_xlsx', { format: pedido }));
      }

      const ctx = await entityOf(opts);
      const e = await estadoDeSesion(entityScope(ctx.tenantId, ctx.entityId), { sesionId: sesion });

      if (opts.json || pedido === 'json') {
        render([estadoComoDocumento(e)], { ...opts, json: true, idField: 'id' });
        return;
      }
      if (!legible(opts)) {
        // Un formato de tabla no puede llevar un documento anidado, así que
        // lleva lo que un estado de conciliación ES en papel: conceptos e
        // importes en el orden en que se suman. Sale de la MISMA aritmética que
        // el json, así que los dos no pueden discrepar.
        render(renglonesDelEstado(e), {
          ...opts,
          idField: 'line',
          numeric: ['amount'],
        });
        return;
      }

      const p = deps.palette;
      const out = process.stdout;
      out.write(`\n${p.bold(t('bank.reconciliation.generate.title'))}\n`);
      // El relleno lo pone `padEnd` y ya no la cadena: `extracto` mide 8 y
      // `statement` 9, y una columna cuadrada en español se torcía en inglés.
      const footLabel = (key: Parameters<typeof t>[0]): string => p.dim(t(key).padEnd(9));
      out.write(
        `  ${footLabel('bank.reconciliation.approve.label.account')} ${e.sesion.cuenta.nombre} ` +
          `(${e.sesion.cuenta.tipo}, ${e.sesion.cuenta.moneda})\n` +
          `  ${footLabel('bank.match.preview.label.period')} ${e.sesion.desde} → ${e.sesion.hasta}\n` +
          `  ${footLabel('bank.reconciliation.approve.label.statement')} ` +
          `${e.sesion.statementId ?? t('bank.reconciliation.approve.no_statement')}\n` +
          `  ${footLabel('bank.reconciliation.approve.label.session')} ${e.sesion.id} · ${e.sesion.estado}\n`
      );
      imprimirAritmetica(e);
      imprimirContadores(e);

      printItems(e, t('bank.reconciliation.generate.items_title'));
      if (e.ajustes.length) {
        out.write(
          `\n  ${p.bold(t('bank.reconciliation.status.adjustments_title'))} ` +
            `${p.dim(t('bank.reconciliation.generate.drafts_caption'))}\n`
        );
        render(e.ajustes.map(ajusteComoFila), {
          format: 'table',
          idField: 'id',
          numeric: ['amount'],
          fields: COLUMNAS_AJUSTE.join(','),
        });
      }
      imprimirCongelado(e);
      imprimirBloqueantes(e);

      // EL PIE DEL EXPEDIENTE. Se escribe lo que la fila DICE, sin inventar
      // firmas: una sesión sin `approved_by` sale como no aprobada, que es la
      // información que un auditor viene a buscar aquí.
      out.write(
        `\n  ${footLabel('bank.reconciliation.generate.prepared_by')} ` +
          `${e.sesion.cerradaPor ?? t('bank.reconciliation.generate.not_closed')}` +
          `${e.sesion.cerradaEl ? ` (${e.sesion.cerradaEl})` : ''}\n` +
          `  ${footLabel('bank.reconciliation.generate.approved_by')} ` +
          `${e.sesion.aprobadaPor ?? t('bank.reconciliation.generate.not_approved')}\n\n`
      );
    })
  );

  // ============================================================
  // F05d · LA TESORERÍA QUE SE CONTABILIZA SOLA (filas 1259, 1260 y 1271)
  //
  // Tres sustantivos más y tres hojas, las tres irreversible + IA ✗. Lo que las
  // separa de la conciliación es que no firman nada: leen el extracto —o el
  // pago— y escriben la póliza que le corresponde, una por hecho.
  //
  // LAS CUENTAS SE IMPRIMEN POR SU ROL Y NO POR SU CÓDIGO. `roleAccounts`
  // resuelve `comision_bancaria` al código que ESTA entidad tenga mapeado, y la
  // semilla apunta al 6310 sólo porque es la que trae el catálogo de cuentas
  // por omisión. Escribir «6310» en la pantalla sería adivinar el catálogo de
  // otro despacho justo en la vista que alguien lee antes de mover el mayor; el
  // rol es lo que de verdad decide la cuenta, y es lo que se enseña.
  // ============================================================

  /** Un renglón de asiento: concepto a la izquierda, cargo y abono en columna. */
  const renglonDeAsiento = (concepto: string, cargo: string | null, abono: string | null): void => {
    process.stdout.write(
      `      ${concepto.padEnd(28)}${(cargo ?? '').padStart(16)}${(abono ?? '').padStart(16)}\n`
    );
  };

  /**
   * LO QUE NO SE CONTABILIZÓ, SIEMPRE Y CON SU MOTIVO.
   *
   * Un movimiento del periodo que el comando decide no tocar y no dice es
   * dinero del extracto que desaparece de la vista: nadie va a buscar el cargo
   * de 40 000 que se saltó el tope si el comando salió 0 sin mencionarlo.
   */
  const imprimirOmitidas = (omitidas: readonly MovimientoOmitido[]): void => {
    if (omitidas.length === 0) return;
    const p = deps.palette;
    process.stdout.write(`\n  ${p.bold(t('bank.skipped.title'))}\n`);
    for (const o of omitidas) {
      const marca = o.motivo === 'ya-contabilizada' ? p.dim('·') : p.yellow('!');
      process.stdout.write(
        `    ${marca} ${o.fecha}  ${o.total.padStart(16)}  ${p.dim(`[${o.motivo}]`)} ${textIn(o.detalle, getLanguage())}\n`
      );
    }
  };

  // ---- bank fee post -----------------------------------------------
  const fee = describeCommand(bank.command('fee').alias('comision'), 'help.bank.fee.description');

  const feePost = describeCommand(
    argumentByKey(fee.command('post').alias('contabilizar'), '<account>', 'help.bank.fee.post.argument.account'),
    'help.bank.fee.post.description'
  );
  withContext(feePost);
  optionByKey(feePost, '--period <YYYY-MM>', 'help.bank.fee.post.option.period', { mandatory: true });
  // OBLIGATORIA Y SIN VALOR POR OMISIÓN. Un 16% escrito en el código sería
  // una decisión fiscal invisible aplicada a todos los cargos del periodo a
  // la vez; hubo un 15%, hay una tasa de frontera del 8% y hay comisiones
  // exentas. `0` es una respuesta legítima y hay que teclearla.
  optionByKey(feePost, '--iva-rate <rate>', 'help.bank.fee.post.option.iva_rate', { mandatory: true });
  optionByKey(feePost, '--max-amount <amount>', 'help.bank.fee.post.option.max_amount');
  optionByKey(feePost, '--json', 'help.bank.fee.post.option.json');
  declareRisk(feePost, {
    risk: 'irreversible',
    llave: { scope: 'bank fee post' },
    agent: false,
    writes:
      'journal_entries + journal_entry_lines POSTED (source_type=bank_fee, one per charge, and ' +
      'source_type=bank_fee_vat_release, 1135 to 1130; idempotent by (source_type, source_id))',
  });
  feePost.addHelpText('after', EJEMPLOS.feePost);
  feePost.action(
    (
      cuenta: string,
      opts: CommonOpts & {
        period: string; ivaRate: string; maxAmount?: string;
        dryRun?: boolean; yes?: boolean; idempotencyKey?: string;
      }
    ) =>
      run(async () => {
        const ctx = await entityForWrite(opts);
        const { dryRun } = gateMutation(feePost, opts as unknown as Record<string, unknown>);
        const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
        const p = deps.palette;
        const tasa = exigirTasa('--iva-rate', opts.ivaRate);
        const tope = opts.maxAmount ? exigirImporte('--max-amount', opts.maxAmount) : undefined;

        const contabilizar = (ensayo: boolean): Promise<ResultadoDeComisiones> =>
          contabilizarComisiones(ctx.entityId, cuenta, {
            periodo: opts.period,
            iva: { modo: 'tasa', tasa },
            maxAmount: tope,
            userId: reviewer.userId,
            dryRun: ensayo,
          });

        /** El asiento entero de cada cargo: tres renglones y su póliza. */
        const mostrar = (r: ResultadoDeComisiones): void => {
          const out = process.stdout;
          out.write(
            `\n  ${p.bold(t('bank.fee.post.title'))} ${p.dim(
              `${r.periodo.desde} → ${r.periodo.hasta} · ${r.cuenta.nombre} · IVA ${tasa}`
            )}\n`
          );
          if (r.contabilizadas.length === 0) {
            out.write(`    ${p.dim(t('bank.fee.post.nothing_to_post'))}\n`);
          }
          for (const c of r.contabilizadas) {
            out.write(
              `\n    ${c.fecha} ${p.dim(
                t('bank.entry_ref', {
                  description: c.descripcion ?? t('bank.no_description'),
                  entry: c.entryNumber ?? t('bank.entry_dry_run'),
                })
              )}\n`
            );
            renglonDeAsiento('comision_bancaria', c.base, null);
            if (c.iva !== '0.0000') renglonDeAsiento('iva_pendiente_acreditar', c.iva, null);
            renglonDeAsiento(r.cuenta.nombre, null, c.total);
          }
          // The second entry of each fee: its VAT leaves 1135 for 1130.
          for (const v of r.releases) {
            out.write(
              `\n    ${v.date} ${p.dim(
                t('bank.fee.post.vat_release_ref', { entry: v.entryNumber ?? t('bank.entry_dry_run') })
              )}\n`
            );
            renglonDeAsiento('iva_acreditable', v.iva, null);
            renglonDeAsiento('iva_pendiente_acreditar', null, v.iva);
          }
          imprimirOmitidas(r.omitidas);
          out.write(
            `\n  ${p.dim(
              t('bank.fee.post.totals', {
                charge: r.totales.total,
                expense: r.totales.base,
                vat: r.totales.iva,
              })
            )}\n`
          );
        };

        const { repetido, resultado: r } = await actoIrreversible({
          opts,
          dryRun,
          comando: 'bank fee post',
          ensayar: () => contabilizar(true),
          ejecutar: () =>
            bajoLlave(
              ctx,
              {
                scope: 'bank fee post',
                clave: opts.idempotencyKey,
                // La TASA entra en la carga: el mismo mes con otra tasa es otro
                // acto y no puede contestarse con el informe del primero.
                payloadHash: hashDeCarga(cuenta, opts.period, tasa, tope ?? ''),
              },
              () => contabilizar(false)
            ),
          mostrar,
          pregunta: (previo) =>
            t('bank.fee.post.confirm', {
              count: previo.contabilizadas.length,
              from: previo.periodo.desde,
              to: previo.periodo.hasta,
              account: previo.cuenta.nombre,
              total: previo.totales.total,
              vat: previo.totales.iva,
              released: previo.totales.ivaReleased,
            }),
        });
        if (repetido) {
          avisarRepetido(
            opts.idempotencyKey,
            t('bank.fee.post.fees', { count: r.contabilizadas.length })
          );
        }

        if (opts.json) {
          render([comisionesComoDocumento(r)], { json: true, idField: 'id' });
        } else {
          if (opts.yes === true || dryRun) mostrar(r);
          process.stdout.write(
            `${dryRun ? p.yellow('◑') : p.green('✔')} ${p.bold(r.cuenta.nombre)} ${p.dim(
              t('bank.fee.post.summary', {
                posted: r.contabilizadas.length,
                skipped: r.omitidas.length,
                charge: r.totales.total,
                vat: r.totales.iva,
              })
            )}\n`
          );
        }
        if (r.releases.length > 0) {
          process.stderr.write(
            p.dim(`  ${t('bank.fee.post.vat_released_note', { vat: r.totales.ivaReleased })}\n`)
          );
        }
        if (dryRun) {
          process.stderr.write(p.yellow(`  ${t('bank.posting.dry_run')}\n`));
        }
        // 4 es «hay algo que mirar», como en `bank statement check`. Volver a
        // correr el mes y encontrarlo hecho NO lo es.
        if (hayQueMirar(r.omitidas)) return ExitCode.VALIDATION;
      })
  );

  // ---- bank interest post ------------------------------------------
  const interest = describeCommand(bank.command('interest').alias('interes'), 'help.bank.interest.description');

  const interestPost = describeCommand(
    argumentByKey(
      interest.command('post').alias('contabilizar'),
      '<account>',
      'help.bank.interest.post.argument.account'
    ),
    'help.bank.interest.post.description'
  );
  withContext(interestPost);
  optionByKey(interestPost, '--period <YYYY-MM>', 'help.bank.interest.post.option.period', { mandatory: true });
  // #1501 · THE WITHHOLDING IS READ, NOT COMPUTED. The interest is what the
  // statement credited and the ISR withheld is what the bank's CFDI states:
  // the bank applies the LIF rate to the capital, which this command never
  // sees. Repeatable for a month with several credits, one per credit.
  optionByKey(interestPost, '--withheld <amount>', 'help.bank.interest.post.option.withheld', {
    mandatory: true,
    parser: (value: string, previous: unknown) => [...((previous as string[] | undefined) ?? []), value],
  });
  // SIN VALOR POR OMISIÓN, a propósito, como `account map check --level`: la
  // bandera ya no hace nada y lo único honesto es decírselo a quien la escribe.
  optionByKey(interestPost, '--rate <rate>', 'help.bank.interest.post.option.rate');
  optionByKey(interestPost, '--json', 'help.bank.interest.post.option.json');
  declareRisk(interestPost, {
    risk: 'irreversible',
    llave: { scope: 'bank interest post' },
    agent: false,
    writes:
      'journal_entries + journal_entry_lines POSTED (source_type=bank_interest, one per credit, ' +
      'idempotent by (source_type, source_id))',
  });
  interestPost.addHelpText('after', EJEMPLOS.interestPost);
  interestPost.action(
    (
      cuenta: string,
      opts: CommonOpts & {
        period: string; withheld: string[]; rate?: string;
        dryRun?: boolean; yes?: boolean; idempotencyKey?: string;
      }
    ) =>
      run(async () => {
        if (opts.rate !== undefined) throw usageError({ key: 'bank.parse.rate_retired' });
        const withholding = declaredWithholding(opts.withheld);
        const ctx = await entityForWrite(opts);
        const { dryRun } = gateMutation(interestPost, opts as unknown as Record<string, unknown>);
        const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
        const p = deps.palette;

        const contabilizar = (ensayo: boolean): Promise<ResultadoDeIntereses> =>
          contabilizarIntereses(ctx.entityId, cuenta, {
            periodo: opts.period,
            retencion: withholding,
            userId: reviewer.userId,
            dryRun: ensayo,
          });

        const mostrar = (r: ResultadoDeIntereses): void => {
          const out = process.stdout;
          out.write(
            `\n  ${p.bold(t('bank.interest.post.title'))} ${p.dim(
              `${r.periodo.desde} → ${r.periodo.hasta} · ${r.cuenta.nombre} · ` +
                t('bank.interest.post.withholding')
            )}\n`
          );
          if (r.contabilizados.length === 0) {
            out.write(`    ${p.dim(t('bank.interest.post.nothing_to_post'))}\n`);
          }
          for (const i of r.contabilizados) {
            out.write(
              `\n    ${i.fecha} ${p.dim(
                t('bank.entry_ref', {
                  description: i.descripcion ?? t('bank.no_description'),
                  entry: i.entryNumber ?? t('bank.entry_dry_run'),
                })
              )}\n`
            );
            renglonDeAsiento(r.cuenta.nombre, i.neto, null);
            // La retención es un ACTIVO —un pago provisional a favor—, nunca un
            // gasto: es lo que la fila 1260 del catálogo pide en negritas.
            if (i.retencion !== '0.0000') {
              renglonDeAsiento('isr_retenido_a_favor', i.retencion, null);
            }
            renglonDeAsiento('producto_financiero', null, i.bruto);
          }
          imprimirOmitidas(r.omitidos);
          out.write(
            `\n  ${p.dim(
              t('bank.interest.post.totals', {
                gross: r.totales.bruto,
                withheld: r.totales.retencion,
                net: r.totales.neto,
              })
            )}\n`
          );
        };

        const { repetido, resultado: r } = await actoIrreversible({
          opts,
          dryRun,
          comando: 'bank interest post',
          ensayar: () => contabilizar(true),
          ejecutar: () =>
            bajoLlave(
              ctx,
              {
                scope: 'bank interest post',
                clave: opts.idempotencyKey,
                // The declared withholdings are the act: the same month with
                // another figure is another act, whatever order they came in.
                payloadHash: hashDeCarga(cuenta, opts.period, ...withholdingPayload(withholding)),
              },
              () => contabilizar(false)
            ),
          mostrar,
          pregunta: (previo) =>
            t('bank.interest.post.confirm', {
              count: previo.contabilizados.length,
              from: previo.periodo.desde,
              to: previo.periodo.hasta,
              account: previo.cuenta.nombre,
              gross: previo.totales.bruto,
              withheld: previo.totales.retencion,
            }),
        });
        if (repetido) {
          avisarRepetido(
            opts.idempotencyKey,
            t('bank.interest.post.credits', { count: r.contabilizados.length })
          );
        }

        if (opts.json) {
          render([interesesComoDocumento(r)], { json: true, idField: 'id' });
        } else {
          if (opts.yes === true || dryRun) mostrar(r);
          process.stdout.write(
            `${dryRun ? p.yellow('◑') : p.green('✔')} ${p.bold(r.cuenta.nombre)} ${p.dim(
              t('bank.interest.post.summary', {
                posted: r.contabilizados.length,
                skipped: r.omitidos.length,
                gross: r.totales.bruto,
                withheld: r.totales.retencion,
              })
            )}\n`
          );
        }
        process.stderr.write(p.dim(`  ${t('bank.interest.post.withholding_note')}\n`));
        if (dryRun) {
          process.stderr.write(p.yellow(`  ${t('bank.posting.dry_run')}\n`));
        }
        if (hayQueMirar(r.omitidos)) return ExitCode.VALIDATION;
      })
  );

  // ---- bank check reconcile ----------------------------------------
  //
  // EL SUSTANTIVO `check` VIVE AQUÍ Y NO EN LA RAÍZ. La palabra ya es un verbo
  // de la lista cerrada —`bank statement check`—, así que a nivel raíz una de
  // las dos dejaría de ser aprendible. Colgado de `bank`, el segundo token está
  // en posición de objeto y el tercero en la de acto, y no hay ambigüedad. Es
  // lo que dice la nota de §5.13 del catálogo.
  //
  // Del registro de cheques completo —`list|issue|void|lock|remit|export`— sólo
  // se adelanta `reconcile`, que es la única fila de fase 1: media máquina de
  // estados es una que miente sobre los estados que no modela.
  const cheque = describeCommand(bank.command('check').alias('cheque'), 'help.bank.check.description');

  const checkReconcile = describeCommand(
    argumentByKey(cheque.command('reconcile').alias('conciliar'), '[id]', 'help.bank.check.reconcile.argument.id'),
    'help.bank.check.reconcile.description'
  );
  withContext(checkReconcile);
  optionByKey(checkReconcile, '--receipt <ref>', 'help.bank.check.reconcile.option.receipt', {
    parser: (value: string, previous: unknown) => [...((previous as string[] | undefined) ?? []), value],
  });
  optionByKey(checkReconcile, '--transaction <id>', 'help.bank.check.reconcile.option.transaction');
  optionByKey(checkReconcile, '--as-of <date>', 'help.bank.check.reconcile.option.as_of');
  optionByKey(checkReconcile, '--json', 'help.bank.check.reconcile.option.json');
  declareRisk(checkReconcile, {
    risk: 'irreversible',
    llave: { scope: 'bank check reconcile' },
    agent: false,
    writes:
      'vendor_payments.check_cleared_date + check_cleared_tx_id (together, because of the ' +
      '`pago_cheque_cobro_coherente` CHECK of migration 055) + journal_entries POSTED ' +
      '(source_type=bank_check_clearing) when there is VAT to reclassify; with --receipt, ' +
      'customer_payments.check_cashed_date + check_cashed_tx_id (together, migration 331) + ' +
      'payment_allocations.iva_reclass_amount + journal_entries POSTED (source_type=customer_cheque_cashing)',
  });
  checkReconcile.addHelpText('after', EJEMPLOS.checkReconcile);
  checkReconcile.action(
    (
      pago: string | undefined,
      opts: CommonOpts & {
        transaction?: string; asOf?: string; receipt?: string[];
        dryRun?: boolean; yes?: boolean; idempotencyKey?: string;
      }
    ) =>
      run(async () => {
        // The vendor payment or the customer receipts, said before anything is read.
        const receipts = opts.receipt ?? [];
        if ((pago === undefined) === (receipts.length === 0)) {
          throw usageError(t('bank.check.reconcile.one_of'));
        }
        // MNE-001-557 · a deposit of several cheques names its credit: their sum may be another day's.
        if (receipts.length > 1 && !opts.transaction) {
          throw usageError(t('bank.check.cashing.refused.several_need_transaction', { receipt: receipts.join(', ') }));
        }
        const ctx = await entityForWrite(opts);
        const { dryRun } = gateMutation(checkReconcile, opts as unknown as Record<string, unknown>);
        const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
        const p = deps.palette;
        const receipt = pago === undefined;
        const receiptIds: string[] = [];
        for (const ref of receipts) receiptIds.push((await getCustomerPayment(ctx.entityId, ref)).id);
        // Sorted, so one deposit is one idempotent payload whatever order its receipts are named in.
        const pagoId = receipt ? [...new Set(receiptIds)].sort().join(',') : uuidDeBandera('<id>', pago);
        const movimientoId = opts.transaction
          ? uuidDeBandera('--transaction', opts.transaction)
          : undefined;
        const asOf = opts.asOf ? exigirFecha('--as-of', opts.asOf) : undefined;

        // One result per cheque: a vendor payment's, or each receipt's of one credit.
        const conciliar = (ensayo: boolean): Promise<CheckCashingView[]> => {
          const how = { transactionId: movimientoId, asOf, userId: reviewer.userId, dryRun: ensayo };
          return receipt
            ? recordCustomerChecksCashing(ctx.entityId, receiptIds, how).then((rs) => rs.map(receiptCashingAsClearing))
            : conciliarCheque(ctx.entityId, pagoId, how).then((r) => [r]);
        };
        // A receipt's IVA is charged, not creditable: 2125 empties with a debit and 2120 fills.
        const [debited, credited] = receipt
          ? ['iva_trasladado_no_cobrado', 'iva_trasladado']
          : ['iva_acreditable', 'iva_pendiente_acreditar'];

        /**
         * EN QUÉ MES CAE EL ASIENTO, Y POR QUÉ.
         *
         * Es la parte que se equivoca sola: quien mira un cheque piensa en el
         * día que lo firmó, y bajo la LIVA el pago se entiende efectuado el día
         * que el banco lo PAGÓ. La diferencia entre los dos meses es la
         * diferencia entre dos declaraciones mensuales de IVA, así que el mes
         * y su razón se imprimen antes de preguntar, no después.
         */
        const mostrar = (r: CheckCashingView): void => {
          // MNE-001-794 · one block per entry, each with its own day and month.
          if (r.entryViews) {
            r.entryViews.forEach(mostrar);
            return;
          }
          const out = process.stdout;
          const renglon = (etiqueta: string, valor: string): void => {
            out.write(`    ${etiqueta.padEnd(16)}${valor}\n`);
          };
          out.write(`\n  ${p.bold(t('bank.check.reconcile.title'))}\n`);
          renglon(
            t('bank.check.reconcile.label.check'),
            t(receipt ? 'bank.check.cashing.check_value' : 'bank.check.reconcile.check_value', {
              check: r.checkNumber ?? t('bank.check.reconcile.no_number'),
              payment: r.paymentNumber,
            })
          );
          renglon(
            t('bank.check.reconcile.label.cleared_on'),
            `${r.fechaDeCobro} ${p.dim(
              t('bank.check.reconcile.dated_by_bank', {
                transaction: r.movimiento.id,
                amount: r.movimiento.importe,
              })
            )}`
          );
          // MNE-001-778 · applied after the bank's charge: the entry takes the later day.
          if (r.releasedOn !== null && r.releasedOn !== r.fechaDeCobro) {
            renglon(
              t('bank.check.reconcile.label.entry_date'),
              `${r.releasedOn} ${p.dim(t(receipt ? 'bank.check.cashing.entry_after_cashing' : 'bank.check.reconcile.entry_after_cashing'))}`
            );
          }
          renglon(
            t('bank.match.preview.label.period'),
            r.periodo
              ? `${r.periodo.nombre} (${r.periodo.status})`
              : t('bank.check.reconcile.no_open_period')
          );
          out.write(`    ${p.dim(t(receipt ? 'bank.check.cashing.why' : 'bank.check.reconcile.why'))}\n`);

          out.write(`\n  ${p.bold(t('bank.check.reconcile.entry_title'))}\n`);
          if (r.porGasto.length === 0 && !r.advanceIva) {
            out.write(`      ${p.dim(t('bank.check.reconcile.no_vat'))}\n`);
          }
          for (const g of r.porGasto) {
            renglonDeAsiento(`${debited} · ${g.billNumber}`, g.importe, null);
            renglonDeAsiento(`${credited} · ${g.billNumber}`, null, g.importe);
          }
          if (r.advanceIva) {
            renglonDeAsiento(`anticipo_clientes · ${r.paymentNumber}`, r.advanceIva, null);
            renglonDeAsiento(`${credited} · ${r.paymentNumber}`, null, r.advanceIva);
          }
          out.write(
            `      ${p.dim(t('bank.check.reconcile.total', { amount: r.reclasificado }))}\n`
          );
          if (r.nota) out.write(`    ${p.yellow(textIn(r.nota, getLanguage()))}\n`);
        };

        const { repetido, resultado: recorded } = await actoIrreversible({
          opts,
          dryRun,
          comando: 'bank check reconcile',
          ensayar: () => conciliar(true),
          ejecutar: () =>
            bajoLlave(
              ctx,
              {
                scope: 'bank check reconcile',
                clave: opts.idempotencyKey,
                payloadHash: hashDeCarga(pagoId, movimientoId ?? '', asOf ?? ''),
              },
              () => conciliar(false)
            ),
          mostrar: (rs) => rs.forEach(mostrar),
          pregunta: (previo) =>
            t('bank.check.reconcile.confirm', {
              check: previo.map((x) => x.checkNumber ?? x.paymentNumber).join(', '),
              date: previo[0].fechaDeCobro,
              amount: previo.reduce((sum, x) => sum.plus(x.reclasificado), new Decimal(0)).toFixed(4),
              // MNE-001-794 · every month an entry falls in, a deposit's and a split receipt's.
              period: [...new Set(previo.flatMap((x) => (x.entryViews ?? [x])
                .map((e) => e.periodo?.nombre ?? t('bank.check.reconcile.no_period'))))].join(', '),
            }),
        });
        // A key recorded before MNE-001-557 replays one result, not a list.
        const rs = ([] as CheckCashingView[]).concat(recorded);
        if (repetido) {
          avisarRepetido(
            opts.idempotencyKey,
            t('bank.check.reconcile.already_cleared', { date: rs[0].fechaDeCobro })
          );
        }

        if (opts.json) {
          const rows = rs.map((r) => {
            const { by_bill: byDocument, ...doc } = cobroDeChequeComoDocumento(r);
            // CONTRACT: `by_bill` for a vendor cheque; a receipt's cashing lists its invoices and an advance's IVA.
            return receipt
              ? {
                  ...doc, advance_iva: r.advanceIva ?? null,
                  by_invoice: r.porGasto.map((g) => ({ invoice: g.billNumber, invoice_id: g.billId, amount: g.importe })),
                  // MNE-001-794 · the day of its first entry, and one row per entry when its parts fall on several days.
                  entry_date: r.releasedOn,
                  entries: (r.entryViews ?? (r.releasedOn ? [r] : [])).map((e) => ({
                    entry_date: e.releasedOn, period: e.periodo?.nombre ?? null, reclassified: e.reclasificado,
                    journal_entry: e.entryId, entry_number: e.entryNumber,
                  })),
                }
              : { ...doc, by_bill: byDocument, entry_date: r.releasedOn };
          });
          render(rows, { json: true, idField: 'id' });
        }
        for (const r of rs) {
          if (!opts.json) {
            if (opts.yes === true || dryRun) mostrar(r);
            // MNE-001-794 · one line per entry, each with its month.
            for (const e of r.entryViews ?? [r]) {
              process.stdout.write(
                `${dryRun ? p.yellow('◑') : p.green('✔')} ${p.bold(
                  e.checkNumber ?? e.paymentNumber
                )} ${p.dim(
                  t('bank.check.reconcile.summary', {
                    date: e.fechaDeCobro,
                    period: e.periodo?.nombre ?? '—',
                    amount: e.reclasificado,
                  }) +
                    `${
                      e.entryNumber
                        ? ` · ${t('bank.entry_number', { entry: e.entryNumber })}`
                        : ''
                    }`
                )}\n`
              );
            }
          }
          // CERO ES UN RESULTADO LEGÍTIMO y se dice en voz alta con su porqué:
          // casi siempre significa que el asiento del pago ya liberó el IVA en la
          // fecha del cheque en vez de esperar al cobro.
          if (r.nota) process.stderr.write(p.yellow(`  ${textIn(r.nota, getLanguage())}\n`));
        }
        if (dryRun) {
          process.stderr.write(p.yellow(`  ${t('bank.check.reconcile.dry_run')}\n`));
        }
      })
  );
}
