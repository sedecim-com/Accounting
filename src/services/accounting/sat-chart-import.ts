import { v4 as uuidv4 } from 'uuid';
import { query, withTransaction } from '../../database/connection.js';
import { ValidationError } from '../../utils/errors.js';
import type { MessageParams } from '../../i18n/index.js';
import { registrarAuditoria, tenantDe } from '../audit/audit-log.js';
import { archiveSourceFile, sourceFileOf, sourceText } from './source-file-archive.js';
import type { PolicyContext } from '../policy/policy-service.js';
import { assertSatTaxpayer } from '../jurisdiction/jurisdiction.js';
import {
  readCtaCatalogo,
  type CatalogFileRead,
  type CatalogFileRow,
} from '../sat/anexo24/catalog-reader.js';
import {
  readAgrupador,
  accountTypeFrom,
  baseDesdeNaturaleza,
  baseOfAccountType,
  naturalezaDelTipo,
  MEMORANDUM_DOCTRINE,
  type AgrupadorReading,
  type AgrupadorVerdict,
  type BaseAccountType,
} from './sat-agrupador-account-type.js';
import type { AccountType, NormalBalance } from './account-service.js';
import {
  findingLines,
  keyedFinding,
  localizeFindings,
  rendered,
  unrendered,
  type FindingText,
  type MigrationFinding,
  type Translate,
} from './migration-findings.js';

// ============================================================
// O1 · EL ALTA DE CUENTAS DESDE EL CtaCatalogo — LA PRIMERA CAPA
//
// El onboarding de este sistema tiene cuatro capas —catálogo, balanza de
// apertura al corte, auxiliares abiertos, CFDI del ejercicio— y ésta es la
// primera. Sin ella las otras tres no tienen dónde posar un peso.
//
// Está partido en dos, igual que su espejo `catalogo-cuentas.ts`:
//
//   · `planSatChartImport` es PURO: recibe el archivo ya leído y las cuentas
//     que la entidad ya tiene, y devuelve QUÉ se crearía, qué no, y por qué.
//     No toca la base. Es lo que permite enseñar el plan antes de escribir —
//     un `--dry-run` de verdad, no una promesa— y probar cada borde sin
//     levantar un Postgres.
//   · `importSatChart` es la E/S: comprueba entidad, inquilino y RFC dentro
//     del SQL, llama al plan y escribe en una sola transacción.
//
// ── LAS TRES DECISIONES QUE HAY QUE ARGUMENTAR ──────────────────────────
//
// 1. LOS CÓDIGOS DEL CLIENTE SE RESPETAN TAL CUAL. `NumCta` entra a
//    `accounts.code` sin tocar: ni se renumera, ni se rellena con ceros, ni
//    se normaliza el separador. Es el catálogo del despacho y lo va a seguir
//    leyendo en su balanza, en sus pólizas y en sus papeles de trabajo; un
//    sistema que le cambia los números le pide que aprenda su propia
//    contabilidad otra vez. Donde este sistema necesita saber QUÉ es una
//    cuenta —el banco, el IVA— existen los ROLES, que son otro asunto y no
//    dependen del número.
//
// 2. QUIÉN GANA AL REIMPORTAR: EL SISTEMA, SIEMPRE. Una cuenta cuyo código
//    ya existe en la entidad NO se toca —ni el nombre, ni el agrupador, ni la
//    naturaleza— y sus diferencias contra el archivo se NOMBRAN en el
//    informe. El motivo es cuál de los dos errores se puede deshacer: si el
//    archivo gana, la corrección que un contador hizo a mano después de la
//    primera importación desaparece sin dejar rastro y nadie sabe que
//    existió; si gana el sistema, la diferencia sigue ahí, escrita en el
//    informe, y arreglarla es un cambio deliberado de una persona. Volver a
//    correr la importación es, además, lo que uno hace cuando la primera se
//    quedó a medias — no un acto que deba revertir el trabajo hecho entre
//    medias.
//
// 3. TODO O NADA, SALVO QUE SE PIDA LO CONTRARIO. Si alguna fila no se puede
//    crear, por omisión NO SE ESCRIBE NADA (`parcial: false`). Un catálogo a
//    medias es peor que ninguno: la balanza de apertura que viene detrás
//    cuadraría o no cuadraría por razones que nadie puede rastrear, y el
//    criterio de esta tarjeta —la balanza vieja y la nuestra iguales AL
//    PESO— dejaría de significar nada. Con `parcial: true` se escribe lo que
//    se pueda, a sabiendas y por decisión de quien migra.
//    The one exception is the memorandum accounts (8xx): they stay out by
//    doctrine (#219, `MEMORANDUM_DOCTRINE`), not by defect, so they never
//    make the chart incomplete.
//
// ── DOS COSAS QUE EL ARCHIVO NO DICE Y AQUÍ NO SE INVENTAN ──────────────
//
// `is_header` NO se deduce de tener hijos. Es tentador —una cuenta con
// subcuentas suele ser de agrupación— y tendría una consecuencia inmediata:
// el CHECK de la 001 obliga a `allow_manual_entries = false` en una cuenta
// cabecera, así que la capa siguiente, la de la balanza de apertura, no
// podría posar un saldo sobre ella. Y la balanza del Anexo 24 declara saldo
// para TODOS los niveles. Toda cuenta importada nace posteable; quien quiera
// convertir una en cabecera lo hace a propósito, con `account edit`.
//
// `fs_category` se queda en NULL. Se podría intuir del rubro —los 1xx del 100
// al 121 son circulante y del 151 en adelante fijo—, pero eso es una lectura
// NUESTRA de dónde puso el SAT cada rubro, no algo que la publicación
// declare, y `fs_category` decide en qué renglón del balance aparece la
// cuenta. Una casilla vacía se ve; una mal puesta se presenta.
// ============================================================

/** Por qué una fila del archivo no llegó a ser cuenta. */
export type SkipReason =
  /** `SubCtaDe` no está en el archivo ni entre las cuentas de la entidad. */
  | 'padre_ausente'
  /** El padre tampoco se pudo crear, así que el hijo no tiene de dónde colgar. */
  | 'padre_omitido'
  /** La cadena de `SubCtaDe` se muerde la cola. */
  | 'jerarquia_ciclica'
  /** Ni el agrupador ni el padre dicen de qué es la cuenta. */
  | 'sin_tipo_deducible'
  /** Cuenta de orden: este esquema no tiene casilla para ella. */
  | 'cuentas_de_orden';

/** De dónde salió el `account_type` con el que la cuenta va a nacer. */
export type TypeOrigin =
  /** El rubro del agrupador lo dijo. */
  | 'agrupador'
  /** El rubro admitía los dos signos (700) y la naturaleza desempató. */
  | 'agrupador_y_naturaleza'
  /** El agrupador no servía y la cuenta hereda el tipo de su padre. */
  | 'padre';

/** Una cuenta de la entidad tal como está HOY. El plan se calcula contra esto. */
export interface ExistingAccountRow {
  id: string;
  code: string;
  name: string;
  account_type: string;
  normal_balance: string;
  account_level: number;
  codigo_agrupador_sat: string | null;
  /**
   * The code of its parent in the entity's own tree (`null` at the root). Optional
   * because only the memorandum walk needs it; without it the file's SubCtaDe
   * is the only hierarchy known for that account.
   */
  parent_code?: string | null;
}

export interface PlannedAccount {
  fila: number;
  code: string;
  name: string;
  /** El código del padre al que se enganchará, o `null` si nace de raíz. */
  parentCode: string | null;
  /** true si ese padre ya vive en la entidad y no viene en este archivo. */
  parentYaExistia: boolean;
  codAgrup: string;
  accountType: AccountType;
  base: BaseAccountType;
  normalBalance: NormalBalance;
  /** El `Nivel` que el archivo declara. */
  nivelDeclarado: number;
  /** La profundidad que la jerarquía produce de verdad. */
  nivelEfectivo: number;
  agrupador: AgrupadorReading;
  origenDelTipo: TypeOrigin;
}

export interface SkippedRow {
  fila: number;
  code: string;
  motivo: SkipReason;
  detalle: string;
  /** The detail by key, when it is a sentence and not an attribute of the file (#1373). */
  detailKey?: FindingText;
}

/** Una diferencia entre lo que el archivo dice y lo que la entidad tiene. */
export interface Divergence {
  campo: 'name' | 'codigo_agrupador_sat' | 'normal_balance';
  enElArchivo: string;
  enElSistema: string;
}

export interface ExistingMatch {
  fila: number;
  code: string;
  id: string;
  divergencias: readonly Divergence[];
}

export interface ChartImportPlan {
  /** En orden de dependencia: el padre SIEMPRE antes que el hijo. */
  aCrear: readonly PlannedAccount[];
  yaExistian: readonly ExistingMatch[];
  omitidas: readonly SkippedRow[];
  findings: readonly MigrationFinding[];
  /** false si el archivo trae un defecto que impide importar nada. */
  puedeImportarse: boolean;
  /**
   * true when every row of the file is created, already existed, or is a
   * memorandum account left out BY DOCTRINE (`MEMORANDUM_DOCTRINE`, #219):
   * that omission is the rule, not a defect, so it must not trip the
   * all-or-nothing refusal.
   */
  completa: boolean;
}

/** The rows left out by a defect, as opposed to the memorandum accounts left out by doctrine. */
function defectiveOmissions(skipped: readonly SkippedRow[]): SkippedRow[] {
  return skipped.filter((o) => o.motivo !== 'cuentas_de_orden');
}

/**
 * Ordena las filas por dependencia y devuelve las que forman ciclo.
 *
 * EL ORDEN DEL ARCHIVO NO SIRVE, y no es una hipótesis: el generador de este
 * mismo repositorio ordena por código —`100-01` antes que `100-02`, sí, pero
 * también antes que un padre que se llamara `900`—, y un exportador ajeno
 * ordena por lo que le convenga. `accounts.parent_id` es una clave foránea a
 * la propia tabla: el padre tiene que estar insertado ANTES.
 *
 * NO HACE FALTA CONTAR GRADOS DE ENTRADA. `SubCtaDe` es uno solo: cada fila
 * tiene A LO SUMO UN padre, así que el grafo es un bosque más, si acaso,
 * algún ciclo. Basta con salir de las raíces y bajar. Y lo que sobra ES la
 * respuesta: lo que no se alcanza desde ninguna raíz es exactamente lo que
 * cuelga de un ciclo, con nombre y apellido, que es lo que hay que decir.
 */
function ordenarPorDependencia(rows: readonly CatalogFileRow[]): {
  orden: CatalogFileRow[];
  ciclo: CatalogFileRow[];
} {
  const porCodigo = new Map(rows.map((r) => [r.numCta, r]));
  const hijos = new Map<string, CatalogFileRow[]>();
  const orden: CatalogFileRow[] = [];

  for (const r of rows) {
    // Sólo cuenta como dependencia el padre que viene EN EL ARCHIVO. Uno que
    // ya vive en la entidad no impone orden: está insertado desde antes.
    //
    // La cuenta que se declara padre de SÍ MISMA cae aquí como hija suya, no
    // como raíz: es un ciclo de uno y tiene que salir por donde salen los
    // ciclos. Tratarla como raíz haría que el informe dijera «padre ausente»
    // de un padre que está en la misma fila.
    if (r.subCtaDe !== null && porCodigo.has(r.subCtaDe)) {
      const lista = hijos.get(r.subCtaDe) ?? [];
      lista.push(r);
      hijos.set(r.subCtaDe, lista);
    } else {
      orden.push(r);
    }
  }

  // `orden` crece mientras se recorre: cada hijo entra justo detrás de su
  // padre, y como el padre es único ninguno entra dos veces.
  for (let i = 0; i < orden.length; i++) {
    for (const hijo of hijos.get(orden[i].numCta) ?? []) orden.push(hijo);
  }

  const colocadas = new Set(orden.map((r) => r.numCta));
  return { orden, ciclo: rows.filter((r) => !colocadas.has(r.numCta)) };
}

/**
 * The rows of a catalog whose SubCtaDe bites its own tail. `chart import`
 * refuses such a file with IMP-CICLO, and the opening refuses it as `--chart`.
 */
export function rowsInAHierarchyCycle(rows: readonly CatalogFileRow[]): CatalogFileRow[] {
  return ordenarPorDependencia(rows).ciclo;
}

/**
 * WHICH CODES ARE MEMORANDUM ACCOUNTS. One walk for `chart import` and the
 * opening (MNE-001-419), so they cannot disagree on which codes are 8xx.
 *
 * A subaccount of UFIN is UFIN too, whatever its own CodAgrup says, so the
 * whole 8xx subtree stays out by the same doctrine and none of it blocks.
 * That holds THROUGH accounts that already exist (WIT-03, PR #415): an
 * existing C under an existing 8xx M makes a new G under C memorandum too.
 * So it is not decided row by row in file order: each code walks its
 * ancestors in BOTH trees —the entity's own and the file's SubCtaDe— and is
 * memorandum if any of them carries an 8xx agrupador, stored or declared.
 * Excluding is the safe direction: it never adds money to the balance.
 *
 * A code that is in neither tree is never memorandum: the classification
 * comes from the agrupador and the hierarchy, never from the code's digits
 * and never from the account being unknown.
 */
export function memorandumClassifier(
  fileRows: readonly Pick<CatalogFileRow, 'numCta' | 'codAgrup' | 'subCtaDe'>[],
  existing: readonly Pick<ExistingAccountRow, 'code' | 'codigo_agrupador_sat' | 'parent_code'>[]
): (code: string) => boolean {
  const ownMemorandum = new Set<string>();
  const parentsOf = new Map<string, string[]>();
  const addParent = (code: string, parent: string | null | undefined): void => {
    if (parent === null || parent === undefined) return;
    parentsOf.set(code, [...(parentsOf.get(code) ?? []), parent]);
  };
  for (const e of existing) {
    if (readAgrupador(e.codigo_agrupador_sat ?? '').verdict === 'cuentas_de_orden') ownMemorandum.add(e.code);
    addParent(e.code, e.parent_code);
  }
  for (const r of fileRows) {
    if (readAgrupador(r.codAgrup).verdict === 'cuentas_de_orden') ownMemorandum.add(r.numCta);
    addParent(r.numCta, r.subCtaDe);
  }
  return (code: string): boolean => {
    const seen = new Set<string>();
    const pending = [code];
    for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
      if (ownMemorandum.has(next)) return true;
      if (seen.has(next)) continue;
      seen.add(next);
      pending.push(...(parentsOf.get(next) ?? []));
    }
    return false;
  };
}

/**
 * Qué se crearía y qué no. Función pura: mismas entradas, mismo plan.
 */
export function planSatChartImport(
  lectura: CatalogFileRead,
  existentes: readonly ExistingAccountRow[]
): ChartImportPlan {
  const findings: MigrationFinding[] = [...lectura.findings];

  if (!lectura.puedeImportarse) {
    // No se planea sobre un archivo que ya se sabe que no se puede importar:
    // el plan diría qué cuentas nacerían de unas filas que no se van a leer,
    // y eso es una promesa que nadie va a cumplir.
    return {
      aCrear: [],
      yaExistian: [],
      omitidas: [],
      findings,
      puedeImportarse: false,
      completa: false,
    };
  }

  const porCodigoExistente = new Map(existentes.map((e) => [e.code, e]));
  const { orden, ciclo } = ordenarPorDependencia(lectura.rows);

  if (ciclo.length > 0) {
    // Se devuelve AQUÍ, sin plan. Un ciclo no deja fuera sólo a sus miembros:
    // deja el archivo sin un orden en el que insertarlo, y presentar un plan
    // de creación junto a un veredicto de «no se puede importar» invita a que
    // alguien ejecute la mitad de arriba.
    findings.push(
      keyedFinding('IMP-CICLO', 'bloquea', undefined, 'migration.chart.cycle', {}, undefined, {
        rows: ciclo.map((r) => ({
          key: 'migration.chart.cycle_row',
          params: { account: r.numCta, row: r.fila, parent: r.subCtaDe ?? '' },
        })),
      })
    );
    return {
      aCrear: [],
      yaExistian: [],
      omitidas: ciclo.map((r) => ({
        fila: r.fila,
        code: r.numCta,
        motivo: 'jerarquia_ciclica' as const,
        detalle: `SubCtaDe="${r.subCtaDe ?? ''}"`,
      })),
      findings,
      puedeImportarse: false,
      completa: false,
    };
  }

  const omitidas: SkippedRow[] = [];
  const aCrear: PlannedAccount[] = [];
  const yaExistian: ExistingMatch[] = [];
  /** El tipo base con el que cada código quedará, para que sus hijos hereden. */
  const baseResuelta = new Map<string, BaseAccountType>();
  /** La profundidad efectiva de cada código, ya sea nueva o preexistente. */
  const nivelResuelto = new Map<string, number>();
  const descartadas = new Set<string>();
  const isMemorandum = memorandumClassifier(orden, existentes);
  const leaveOutAsMemorandum = (r: CatalogFileRow, detail: string, why: MessageParams): void => {
    descartadas.add(r.numCta);
    omitidas.push({ fila: r.fila, code: r.numCta, motivo: 'cuentas_de_orden', detalle: detail });
    findings.push(
      keyedFinding(
        'IMP-CUENTAS-DE-ORDEN',
        'aviso',
        r.numCta,
        'migration.chart.memorandum',
        { account: r.numCta, parent: '', existing: 'no', group: '', groupName: '', ...why, doctrine: MEMORANDUM_DOCTRINE },
        r.fila
      )
    );
  };

  for (const e of existentes) {
    const base = baseOfAccountType(e.account_type);
    if (base !== null) baseResuelta.set(e.code, base);
    nivelResuelto.set(e.code, e.account_level);
  }

  for (const r of orden) {
    const yaEsta = porCodigoExistente.get(r.numCta);
    if (yaEsta !== undefined) {
      const divergencias: Divergence[] = [];
      if (yaEsta.name !== r.desc) {
        divergencias.push({ campo: 'name', enElArchivo: r.desc, enElSistema: yaEsta.name });
      }
      const agrupadorSistema = yaEsta.codigo_agrupador_sat ?? '';
      if (agrupadorSistema !== r.codAgrup) {
        divergencias.push({
          campo: 'codigo_agrupador_sat',
          enElArchivo: r.codAgrup,
          enElSistema: agrupadorSistema,
        });
      }
      const naturSistema = yaEsta.normal_balance === 'debit' ? 'D' : 'A';
      if (naturSistema !== r.natur) {
        divergencias.push({
          campo: 'normal_balance',
          enElArchivo: r.natur === 'D' ? 'debit' : 'credit',
          enElSistema: yaEsta.normal_balance,
        });
      }
      yaExistian.push({ fila: r.fila, code: r.numCta, id: yaEsta.id, divergencias });

      // The file saying 8xx is enough to classify it, even when the entity's
      // row lost its agrupador. The account stays as it is; the conflict with
      // the doctrine is declared, and its new subaccounts stay out.
      if (isMemorandum(r.numCta)) {
        findings.push(
          keyedFinding(
          'IMP-ORDEN-YA-EN-EL-MAYOR',
          'aviso',
          r.numCta,
          'migration.chart.memorandum_in_ledger',
          { account: r.numCta, type: yaEsta.account_type, doctrine: MEMORANDUM_DOCTRINE },
          r.fila
        )
        );
      }

      if (divergencias.length > 0) {
        findings.push(
          keyedFinding(
            'IMP-YA-EXISTIA-DISTINTA',
            'aviso',
            r.numCta,
            'migration.chart.already_different',
            { account: r.numCta },
            r.fila,
            {
              differences: divergencias.map((d) => ({
                key: 'migration.chart.difference',
                params: { field: d.campo, file: d.enElArchivo, system: d.enElSistema },
              })),
            }
          )
        );
      }
      continue;
    }

    // ── EL PADRE ────────────────────────────────────────────────────────
    let parentCode: string | null = null;
    let parentYaExistia = false;
    let nivelDelPadre = 0;
    if (r.subCtaDe !== null) {
      if (isMemorandum(r.subCtaDe)) {
        const existing = porCodigoExistente.has(r.subCtaDe) ? 'yes' : 'no';
        leaveOutAsMemorandum(r, `SubCtaDe="${r.subCtaDe}"`, { why: 'parent', parent: r.subCtaDe, existing });
        continue;
      }
      if (descartadas.has(r.subCtaDe)) {
        descartadas.add(r.numCta);
        omitidas.push({
          fila: r.fila,
          code: r.numCta,
          motivo: 'padre_omitido',
          detalle: `SubCtaDe="${r.subCtaDe}"`,
        });
        findings.push(
          keyedFinding(
          'IMP-PADRE-OMITIDO',
          'aviso',
          r.numCta,
          'migration.chart.parent_left_out',
          { account: r.numCta, parent: r.subCtaDe },
          r.fila
        )
        );
        continue;
      }
      // `nivelResuelto` es el superconjunto: lleva toda cuenta que existe o
      // que se va a crear, incluida la que existe con un tipo que este módulo
      // no sabe traducir (ésa está aquí y NO en `baseResuelta`, que es justo
      // lo que hace que sus hijos caigan en «sin tipo deducible» en vez de
      // heredar un tipo inventado).
      const nivelPadre = nivelResuelto.get(r.subCtaDe);
      if (nivelPadre === undefined) {
        descartadas.add(r.numCta);
        omitidas.push({
          fila: r.fila,
          code: r.numCta,
          motivo: 'padre_ausente',
          detalle: `SubCtaDe="${r.subCtaDe}"`,
        });
        findings.push(
          keyedFinding(
          'IMP-PADRE-AUSENTE',
          'aviso',
          r.numCta,
          'migration.chart.parent_missing',
          { account: r.numCta, parent: r.subCtaDe },
          r.fila
        )
        );
        continue;
      }
      parentCode = r.subCtaDe;
      parentYaExistia = porCodigoExistente.has(r.subCtaDe);
      nivelDelPadre = nivelPadre;
    }

    // ── EL TIPO ─────────────────────────────────────────────────────────
    const agrupador = readAgrupador(r.codAgrup);
    let base: BaseAccountType | null = null;
    let origenDelTipo: TypeOrigin = 'agrupador';

    if (agrupador.verdict === 'cuentas_de_orden') {
      // NO hereda del padre a propósito: heredar metería una cuenta de orden
      // en el balance, que es justo lo que se está evitando.
      const groupName = agrupador.rubroNombre ?? '';
      leaveOutAsMemorandum(r, `CodAgrup="${r.codAgrup}" (${groupName})`, { why: 'group', group: r.codAgrup, groupName });
      continue;
    }

    if (agrupador.verdict === 'oficial' && agrupador.base !== null) {
      base = agrupador.base;
    } else if (agrupador.verdict === 'oficial_ambiguo') {
      base = baseDesdeNaturaleza(r.natur);
      origenDelTipo = 'agrupador_y_naturaleza';
      findings.push(
        keyedFinding(
          'IMP-RUBRO-AMBIGUO',
          'aviso',
          r.numCta,
          'migration.chart.group_ambiguous',
          { account: r.numCta, group: r.codAgrup, groupName: agrupador.rubroNombre ?? '', nature: r.natur, type: base },
          r.fila
        )
      );
    } else {
      // Agrupador ausente, fuera de catálogo o sin regla: no se inventa. Lo
      // único que puede decir de qué es esta cuenta es su sitio en la
      // jerarquía, que lo declara el propio archivo.
      const heredado = parentCode === null ? undefined : baseResuelta.get(parentCode);
      // `no_rule` is 000, the financial sector's: it is on the list (MNE-001-1280).
      const states: Partial<Record<AgrupadorVerdict, string>> = { ausente: 'absent', sin_regla: 'no_rule' };
      const groupRead = { state: states[agrupador.verdict] ?? 'unknown', group: r.codAgrup };
      if (heredado === undefined) {
        const detailKey: FindingText = { key: 'migration.chart.no_type_detail', params: groupRead };
        descartadas.add(r.numCta);
        omitidas.push({
          fila: r.fila,
          code: r.numCta,
          motivo: 'sin_tipo_deducible',
          detalle: rendered(detailKey, unrendered),
          detailKey,
        });
        findings.push(
          keyedFinding(
          'IMP-SIN-TIPO',
          'aviso',
          r.numCta,
          'migration.chart.no_type',
          { account: r.numCta, ...groupRead },
          r.fila
        )
        );
        continue;
      }
      base = heredado;
      origenDelTipo = 'padre';
      findings.push(
        keyedFinding(
          'IMP-TIPO-HEREDADO',
          'aviso',
          r.numCta,
          'migration.chart.type_inherited',
          { account: r.numCta, type: heredado, parent: parentCode ?? '', ...groupRead },
          r.fila
        )
      );
    }

    const accountType = accountTypeFrom(base, r.natur);
    const normalBalance: NormalBalance = r.natur === 'D' ? 'debit' : 'credit';

    // ── EL NIVEL, QUE LO DECIDE LA JERARQUÍA Y NO EL ARCHIVO ────────────
    //
    // `accounts.account_level` NO se inserta: lo calcula el disparador
    // `compute_account_full_code` de la 001 a partir de `parent_id`. Así que
    // el `Nivel` del XML no es un dato que se guarde, es una AFIRMACIÓN que
    // se puede contrastar — y cuando no coincide, lo que quedará en la base
    // es lo que diga la jerarquía. Decirlo aquí evita la conversación de
    // «pero si el archivo decía 3».
    const nivelEfectivo = parentCode === null ? 1 : nivelDelPadre + 1;

    aCrear.push({
      fila: r.fila,
      code: r.numCta,
      name: r.desc,
      parentCode,
      parentYaExistia,
      codAgrup: r.codAgrup,
      accountType,
      base,
      normalBalance,
      nivelDeclarado: r.nivel,
      nivelEfectivo,
      agrupador,
      origenDelTipo,
    });
    baseResuelta.set(r.numCta, base);
    nivelResuelto.set(r.numCta, nivelEfectivo);

    if (nivelEfectivo !== r.nivel) {
      findings.push(
        keyedFinding(
          'IMP-NIVEL-DISCREPA',
          'aviso',
          r.numCta,
          'migration.chart.level_differs',
          {
            account: r.numCta,
            declared: r.nivel,
            actual: nivelEfectivo,
            place: parentCode === null ? 'root' : 'under',
            parent: parentCode ?? '',
          },
          r.fila
        )
      );
    }

    if (naturalezaDelTipo(accountType) !== r.natur) {
      findings.push(
        keyedFinding(
          'IMP-NATUR-CONTRA-TIPO',
          'aviso',
          r.numCta,
          'migration.chart.nature_against_type',
          { account: r.numCta, type: accountType, balance: normalBalance, nature: naturalezaDelTipo(accountType) },
          r.fila
        )
      );
    }
  }

  return {
    aCrear,
    yaExistian,
    omitidas,
    findings,
    puedeImportarse: findings.every((f) => f.severidad !== 'bloquea'),
    completa: defectiveOmissions(omitidas).length === 0,
  };
}

// ============================================================
// LA ENVOLTURA DE E/S
// ============================================================

export interface ImportSatChartOptions {
  entityId: string;
  /**
   * El texto del CtaCatalogo, tal como salió del sistema de origen.
   * MNE-001-954: as a Buffer, the file's bytes, which an import keeps with their sha256.
   */
  xml: string | Buffer;
  userId: string;
  /** Corre todo y NO escribe. */
  dryRun?: boolean;
  /**
   * Escribir aunque alguna fila se quede fuera. Por omisión NO: un catálogo a
   * medias hace irrastreable el cuadre de la balanza que viene detrás.
   */
  parcial?: boolean;
  /** Por qué se importa. Va a `audit_log.reason` de cada cuenta creada. */
  reason?: string | null;
}

export interface SatChartImportReport extends ChartImportPlan {
  entityId: string;
  /** El RFC de la entidad, que es el que el archivo tuvo que traer. */
  rfc: string;
  /** Ejercicio y mes que declara el archivo. */
  anio: string;
  mes: string;
  dryRun: boolean;
  /** Cuántos nodos `Ctas` traía el archivo, defectuosos incluidos. */
  filasLeidas: number;
  /** Los códigos que se escribieron de verdad. Vacío en dry-run. */
  creadas: readonly string[];
  /** Cuántas de las filas legibles traen un agrupador del c_CodAgrup. */
  conAgrupadorValido: number;
  /** Las que no, con el motivo. Es la lista que el encargo pide nombrar. */
  sinAgrupadorValido: readonly {
    fila: number;
    code: string;
    codAgrup: string;
    motivo: AgrupadorReading['verdict'];
  }[];
  /** false cuando se rehusó escribir; el motivo está en `findings`/`omitidas`. */
  escrito: boolean;
}

/**
 * Lee el archivo, planea y escribe.
 *
 * LANZA cuando la petición es imposible —la entidad no existe o no es de este
 * inquilino, no tiene RFC, el archivo no es un CtaCatalogo, o el RFC del
 * archivo es de otro contribuyente—. Eso no es un hallazgo del catálogo: es
 * el acto equivocado, y dejarlo pasar con un informe en amarillo sería
 * dejarle a alguien la contabilidad de un tercero dentro de su entidad.
 *
 * NO lanza por lo demás: devuelve el informe con `escrito: false` y todo
 * nombrado. Quien decide el código de salida es el CLI, que además tiene que
 * poder imprimir esto en JSON.
 */
export async function importSatChart(
  ctx: PolicyContext,
  opts: ImportSatChartOptions
): Promise<SatChartImportReport> {
  // La entidad y el inquilino, en el mismo SQL: el inquilino ACOTA, no
  // ordena. Un id de entidad de otro inquilino no devuelve fila y no hay
  // rama del código donde eso se confunda con «no existe».
  const entidad = await query<{ tax_id: string; tax_id_type: string; name: string; incorporation_country: string }>(
    `SELECT tax_id, tax_id_type, name, incorporation_country
       FROM legal_entities
      WHERE id = $1 AND tenant_id = $2`,
    [opts.entityId, ctx.tenantId]
  );
  const fila = entidad.rows[0];
  if (fila === undefined) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.migration.entity_not_found', params: { entity: opts.entityId } });
  }
  assertSatTaxpayer(fila, 'catalogo');
  const rfc = fila.tax_id.trim().toUpperCase();

  const source = sourceFileOf(opts.xml);
  const lectura = readCtaCatalogo(sourceText(opts.xml));

  if (lectura.header.rfc !== rfc) {
    throw new ValidationError({
      key: 'error.VALIDATION_ERROR.migration.chart_other_rfc',
      params: { fileRfc: lectura.header.rfc, name: fila.name, entityRfc: rfc },
    });
  }

  const existentes = await query<ExistingAccountRow>(
    `SELECT a.id, a.code, a.name, a.account_type, a.normal_balance, a.account_level,
            a.codigo_agrupador_sat, p.code AS parent_code
       FROM accounts a
       LEFT JOIN accounts p ON p.id = a.parent_id AND p.entity_id = a.entity_id
      WHERE a.entity_id = $1`,
    [opts.entityId]
  );

  const plan = planSatChartImport(lectura, existentes.rows);

  const legibles = lectura.rows.length;
  const sinAgrupadorValido = lectura.rows
    .map((r) => ({ r, lectura: readAgrupador(r.codAgrup) }))
    .filter((x) => x.lectura.verdict !== 'oficial' && x.lectura.verdict !== 'oficial_ambiguo')
    .map((x) => ({
      fila: x.r.fila,
      code: x.r.numCta,
      codAgrup: x.r.codAgrup,
      motivo: x.lectura.verdict,
    }));

  const base: SatChartImportReport = {
    ...plan,
    entityId: opts.entityId,
    rfc,
    anio: lectura.header.anio,
    mes: lectura.header.mes,
    dryRun: opts.dryRun === true,
    filasLeidas: lectura.rowsLeidas,
    creadas: [],
    conAgrupadorValido: legibles - sinAgrupadorValido.length,
    sinAgrupadorValido,
    escrito: false,
  };

  if (!plan.puedeImportarse) return base;
  if (!plan.completa && opts.parcial !== true) {
    const defective = defectiveOmissions(plan.omitidas);
    return {
      ...base,
      findings: [
        ...plan.findings,
        keyedFinding('IMP-INCOMPLETO', 'bloquea', undefined, 'migration.chart.incomplete', {
          count: defective.length,
          total: lectura.rows.length,
          reasons: [...new Set(defective.map((o) => o.motivo))].join(', '),
        }),
      ],
      puedeImportarse: false,
    };
  }
  if (opts.dryRun === true) return base;
  if (plan.aCrear.length === 0) return { ...base, escrito: true };

  const creadas = await withTransaction(async (client) => {
    const tenantId = await tenantDe(client, opts.entityId);
    const porCodigo = new Map(existentes.rows.map((e) => [e.code, e.id]));
    const escritas: string[] = [];
    // MNE-001-954: the file the accounts come from, kept once per entity,
    // under the tenant the entity query above bound it to.
    await archiveSourceFile(
      client, { tenantId: ctx.tenantId, entityId: opts.entityId }, 'chart_of_accounts', source, opts.userId
    );

    for (const c of plan.aCrear) {
      // El id del padre NUNCA se deja en null «por si acaso»: colgar de la
      // raíz una cuenta que el archivo declara hija cambia la jerarquía que
      // el SAT lee, y lo haría en silencio. Si faltara, revienta y la
      // transacción entera se deshace. No es alcanzable —el orden garantiza
      // que el padre pasó por aquí antes, y el guardián de abajo garantiza
      // que dejó su id—, y por eso mismo un `?? null` aquí sería una puerta
      // abierta a un fallo que nadie volvería a mirar.
      let parentId: string | null = null;
      if (c.parentCode !== null) {
        const idPadre = porCodigo.get(c.parentCode);
        if (idPadre === undefined) {
          throw new ValidationError({
            key: 'error.VALIDATION_ERROR.migration.chart_parent_unresolved',
            params: { parent: c.parentCode, account: c.code },
          });
        }
        parentId = idPadre;
      }
      const id = uuidv4();
      const res = await client.query<{ id: string }>(
        `INSERT INTO accounts (
           id, code, name, account_type, normal_balance, codigo_agrupador_sat,
           parent_id, entity_id, allow_manual_entries, is_header, created_by
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,true,false,$9)
         -- La idempotencia es de la BASE, no de la lectura previa: entre el
         -- SELECT de existentes y este INSERT cabe otra importación. El
         -- índice UNIQUE(code, entity_id) es lo único que no se puede
         -- adelantar nadie.
         ON CONFLICT (code, entity_id) DO NOTHING
         RETURNING id`,
        [
          id,
          c.code,
          c.name,
          c.accountType,
          c.normalBalance,
          // Se guarda TAL CUAL, incluso el que no está en el c_CodAgrup: es
          // el mapeo que el cliente tenía, y borrarlo por no reconocerlo
          // perdería el único dato con el que se le puede corregir. Cadena
          // vacía se guarda como NULL, que es lo que la columna significa.
          c.codAgrup === '' ? null : c.codAgrup,
          parentId,
          opts.entityId,
          opts.userId,
        ]
      );
      // Si otra transacción ganó la carrera, RETURNING viene vacío: se relee
      // para que los hijos encuentren a su padre igualmente.
      const idReal =
        res.rows[0]?.id ??
        (
          await client.query<{ id: string }>(
            'SELECT id FROM accounts WHERE code = $1 AND entity_id = $2',
            [c.code, opts.entityId]
          )
        ).rows[0]?.id;
      if (idReal === undefined) {
        // Ni se insertó ni existe: otra corrida la creó y la borró mientras
        // ésta escribía. Sus hijos se quedarían sin padre y acabarían en la
        // raíz, así que se deshace todo en vez de dejar un catálogo con la
        // jerarquía cambiada y nadie enterado.
        throw new ValidationError({ key: 'error.VALIDATION_ERROR.migration.chart_account_lost', params: { account: c.code } });
      }
      porCodigo.set(c.code, idReal);
      if (res.rows[0]?.id === undefined) continue;

      escritas.push(c.code);
      // G3: una cuenta es el destino del dinero, y crearla deja rastro. El
      // rastro va en la MISMA transacción que el hecho; con `query()` saldría
      // por otra conexión y un fallo entre ambos dejaría uno sin el otro.
      await registrarAuditoria(client, {
        tenantId,
        legalEntityId: opts.entityId,
        userId: opts.userId,
        action: 'create',
        entityType: 'account',
        entityId: idReal,
        oldValues: null,
        newValues: {
          code: c.code,
          name: c.name,
          account_type: c.accountType,
          normal_balance: c.normalBalance,
          codigo_agrupador_sat: c.codAgrup === '' ? null : c.codAgrup,
          parent_code: c.parentCode,
          origen: `xml-sat:CtaCatalogo:${base.anio}-${base.mes}`,
          // MNE-001-954: the key to the file's bytes in migration_source_files.
          source_sha256: source.sha256,
        },
        reason: opts.reason ?? null,
      });
    }
    return escritas;
  });

  return { ...base, creadas, escrito: true };
}

/** The findings and the omissions of a plan or a report, in the language of the surface. */
export function localizeChartImportReport<R extends Pick<ChartImportPlan, 'findings' | 'omitidas'>>(report: R, translate: Translate): R {
  const omitidas = report.omitidas.map((o) =>
    o.detailKey === undefined ? o : { ...o, detalle: rendered(o.detailKey, translate) }
  );
  return { ...report, omitidas, findings: localizeFindings(report.findings, translate) };
}

/**
 * El informe en texto. Quien migra necesita saber qué entró y qué no ANTES de
 * confiar en el sistema, y el que lo lee está mirando una terminal.
 *
 * `translate` is the surface's `t()` (#1373). The findings come already
 * rendered, by `localizeChartImportReport`.
 */
export function renderSatChartImportReport(r: SatChartImportReport, translate: Translate): string {
  const l: string[] = [];
  l.push(translate('migration.chart.report.title', { rfc: r.rfc, year: r.anio, month: r.mes }));
  const counts = { rows: r.filasLeidas, created: r.creadas.length, existing: r.yaExistian.length, leftOut: r.omitidas.length };
  l.push(`  ${translate('migration.chart.report.counts', counts)}`);
  l.push(
    `  ${translate('migration.chart.report.groups', { valid: r.conAgrupadorValido, invalid: r.sinAgrupadorValido.length })}`
  );
  if (!r.escrito) {
    l.push(`  ${translate('migration.report.nothing_written', { why: r.dryRun ? 'dry_run' : 'findings' })}`);
  }
  if (r.sinAgrupadorValido.length > 0) {
    l.push(`  ${translate('migration.chart.report.invalid_header', {})}`);
    for (const s of r.sinAgrupadorValido) {
      const state = s.codAgrup === '' ? 'empty' : 'stated';
      const params = { row: s.fila, account: s.code, state, group: s.codAgrup, verdict: s.motivo };
      l.push(`    ${translate('migration.chart.report.invalid_row', params)}`);
    }
  }
  if (r.omitidas.length > 0) {
    l.push(`  ${translate('migration.chart.report.left_out_header', {})}`);
    for (const o of r.omitidas) {
      const params = { row: o.fila, account: o.code, reason: o.motivo, detail: o.detalle };
      l.push(`    ${translate('migration.chart.report.left_out_row', params)}`);
    }
  }
  l.push(...findingLines(r.findings, translate, false));
  return l.join('\n');
}
