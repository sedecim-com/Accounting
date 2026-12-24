import type { Command } from 'commander';
import { bootstrapTenant, noSuchEntity } from '../ai/context.js';
import { resolveReviewer } from '../ai/draft-service.js';
import { query } from '../database/connection.js';
import type { ActorType } from '../services/audit/audit-log.js';
import { personGrants, portfolioCallerOf } from '../services/portfolio/portfolio-service.js';
import { ForbiddenError } from '../utils/errors.js';
import type { Palette } from './palette.js';
import {
  argumentByKey,
  declareRisk,
  describeCommand,
  describeOption,
  optionByKey,
  render,
  withContext,
  withOutput,
  resolveActiveEntity,
  exitCodeFor,
  usageError,
  notFound,
  blockedByState,
  type Row,
} from './kernel/index.js';
import { isRealCalendarDate } from '../utils/calendar-date.js';
import { t, type TranslationKey } from '../i18n/index.js';

// ============================================================
// mnemosine audit · auditoria
//
// LA HOJA DE LECTURA DEL RASTRO.
//
// `audit_log` existe desde la migración 001 y hasta hoy no había forma de
// leerla sin abrir psql. Es la tabla sobre la que descansa la frase que este
// producto vende —se puede probar quién hizo qué—, y la prueba vivía a un
// `psql -c "SELECT * FROM audit_log"` de distancia, que es exactamente donde
// no puede vivir: quien tiene esa consola tiene también permiso de escritura
// sobre los libros, así que el auditor externo, que es quien pregunta, no
// podía preguntar.
//
// La fila del catálogo (docs/cli-command-catalog.md, `mnemosine audit list`)
// se respeta LITERAL en sus banderas: `--since`, `--until`, `--actor`,
// `--action`, `--object`, `-u/--user`, `--entity-type`, `--json`,
// `-n/--limit`. Ninguna se inventa y ninguna de las listadas falta.
//
//
// CUATRO DECISIONES QUE NO SON DE ESTILO.
//
// 1. WHAT THE TRAIL DOES NOT KNOW IS SAID, AND NEVER READ AS «NOTHING»
//    (#1517 · MNE-001-1339). Since migration 438 a row says what kind of actor
//    did it: `--actor agent` is what a policy or the threshold posted with
//    nobody there, `human` what a person did, `system` the tasks of the
//    system. A row of before says none, is shown as not known and is left out
//    of the three, so with `--actor` a note counts the ones that the other
//    filters would have shown. `agent:<session>` is still refused with BLOCKED
//    (5): the trail does not keep the session, and zero rows would read as if
//    that session did nothing.
//
// 2. UN VALOR FUERA DEL VOCABULARIO ES ERROR DE USO, NO CERO FILAS.
//    `--action pots` (por `post`) devolvería vacío en silencio y quien lo
//    escribiera concluiría que nadie contabilizó nada. El vocabulario lo fija
//    un CHECK de la 001; aquí se compara contra él antes de consultar.
//
// 3. A TRAIL IS READ BY LEGAL ENTITY, AND ONLY BY WHO IS GRANTED IT
//    (#1517 · MNE-001-1340). Since migration 324 a row says the entity of its
//    fact in `legal_entity_id` (its `entity_id` is the object touched), and
//    `audit list` answers for one: the one of `-e/--entity`, or the active one.
//    A row may name none: a fact of the whole firm, or one written before 324.
//    Those are never mixed in: a note counts them and `--firm-wide` lists them.
//
//    The boundary is `users.accessible_entities`, the one of the API. In a firm
//    with several entities the reader is the person of the session, or of
//    `--as` where there is no identity provider (`-u/--user` is the filter: see
//    the leaf), and an entity or a row outside their grants answers exactly
//    like one that does not exist. A row that names no entity may be about any
//    of them, so only who is granted all of them reads it. A firm with one
//    entity has no such boundary, and nobody is asked who they are.
//
// 4. EL LISTADO NO SIRVE LOS VALORES, SÓLO SUS NOMBRES. `old_values` y
//    `new_values` son JSONB de tamaño arbitrario y meterlos en una celda de
//    tabla produce una pantalla ilegible que además puede arrastrar datos que
//    nadie pidió a un `--format csv`. El listado dice QUÉ CAMPOS cambiaron;
//    `audit show <id>` sirve el antes y el después completos, que es un acto
//    deliberado sobre una fila concreta.
// ============================================================

export interface AuditCommandDeps {
  palette: Palette;
  shutdown: (code: number) => Promise<void> | void;
  reportError: (err: unknown) => void;
  home?: string;
}

interface CommonOpts {
  entity?: string;
  tenant?: string;
  user?: string;
  /** Who reads, where no session says it. `user` is whose rows. */
  as?: string;
  format?: string;
  json?: boolean;
  fields?: string | boolean;
  quiet?: boolean;
  output?: string;
}

interface ListOpts extends CommonOpts {
  since?: string;
  until?: string;
  actor?: string;
  action?: string;
  object?: string | boolean;
  entityType?: string;
  limit?: number;
  offset?: number;
  firmWide?: boolean;
}

/** What one invocation may read of the trail. */
interface Reach {
  tenantId: string;
  /** The entity asked for, or the active one. */
  entityId: string;
  /** The entities the reader is granted; null when that is every one of the firm. */
  granted: string[] | null;
}

/**
 * El vocabulario de `audit_log.action`, copiado del CHECK de la 001 a través
 * del tipo que ya lo declara en `services/audit/audit-log.ts`. Se importa el
 * significado, no la cadena: el día que el CHECK crezca, este arreglo tiene
 * que crecer con él y el criterio E0.2 del plan compara los dos.
 */
const ACCIONES = [
  'create', 'update', 'delete', 'post', 'void', 'approve', 'close', 'reopen',
] as const;

/**
 * FAMILIAS DE OBJETO, para `--object`.
 *
 * El catálogo usa `--object bank` en la sección de bancos y `--entity-type`
 * en la fila de `audit list`: son dos preguntas distintas y por eso hay dos
 * banderas. `--entity-type` es el valor EXACTO de la columna —lo que uno pone
 * cuando ya sabe qué busca—; `--object` es la familia, que es lo que uno pone
 * cuando lo que sabe es «algo del banco».
 *
 * La tabla se deriva de los `entityType` que los servicios escriben HOY, no
 * de un diseño: los valores son heterogéneos —unos en plural porque nombran
 * la tabla, otros en singular porque nombran el agregado, y el middleware
 * REST además mete segmentos de ruta— y una familia que prometa más de lo
 * que la columna contiene devolvería menos filas de las que hay, en silencio.
 * Por eso `--entity-type` nunca desaparece: es la salida cuando la familia
 * no alcanza.
 *
 * `--object` sin valor imprime las familias, igual que `--fields` sin valor
 * imprime las columnas.
 */
const FAMILIAS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  ledger: ['journal_entries', 'journal_entry_import_batches', 'account', 'account_role'],
  period: ['fiscal_period'],
  bank: ['bank_accounts', 'bank_statements', 'reconciliation_sessions',
    'reconciliation_matches', 'reconciliation_match_groups'],
  ar: ['customers', 'invoices', 'credit_notes', 'customer_payments'],
  ap: ['vendor', 'vendors', 'bills', 'vendor_payments'],
  asset: ['fixed_assets'],
  fiscal: ['fiscal_credentials'],
});

/** `--actor`, in the vocabulary of `audit_log.actor_type`. */
const ACTORS: Readonly<Record<string, readonly ActorType[]>> = Object.freeze({
  human: ['person'],
  agent: ['policy', 'threshold'],
  system: ['system'],
});

const FECHA_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Una bandera mal escrita es error de USO (2), no una validación fallida del
 * dominio (4). La comprobación de ida y vuelta rechaza los días que no
 * existen: JS acepta `2026-02-31` y lo corre al 3 de marzo, de modo que un
 * `--until 2026-02-31` recortaría el rastro dos días más allá de lo pedido.
 */
function exigirFecha(flag: string, valor: string): string {
  if (!FECHA_RE.test(valor) || !isRealCalendarDate(valor)) {
    throw usageError({ key: 'bank.parse.date_invalid', params: { flag, value: valor } });
  }
  return valor;
}

/**
 * Reescribe el texto de ayuda de `-u/--user` para esta familia. Ver el
 * comentario en la hoja `list`: la bandera es del diccionario y conserva su
 * grafía y su forma corta; lo que cambia es qué significa en un comando que
 * no escribe nada, y eso tiene que decirlo el `--help`, no sólo el código.
 */
function describirFiltroDeUsuario(cmd: Command, key: TranslationKey): void {
  const opt = cmd.options.find((o) => o.long === '--user');
  if (opt) describeOption(opt, key);
}

/**
 * The actor of a row whose user no longer exists (MNE-001-224). The ROW stores
 * the English catalogue, because --json and csv are read by scripts and must
 * not change with the locale; the table renders it in the user's language
 * through this label and the kernel's `labelled` hook.
 */
const userRemoved = (): string => t('platform.audit.list.user_removed', {}, 'en');

/** The table's label of a stored actor: the removed-user key in the user's language; an email passes through. */
export function actorLabel(value: string): string {
  return value === userRemoved() ? t('platform.audit.list.user_removed') : value;
}

/** The table's label of a kind of actor; a row of before migration 438 has none. */
export function actorTypeLabel(value: string): string {
  return t('platform.audit.actor_type', { type: value || 'none' });
}

/** Los nombres de campo que cambiaron, sin sus valores. Ver decisión 4. */
function camposTocados(viejo: unknown, nuevo: unknown): string {
  const nombres = new Set<string>();
  for (const v of [viejo, nuevo]) {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      for (const k of Object.keys(v)) nombres.add(k);
    }
  }
  return [...nombres].sort().join(', ');
}

/**
 * EJEMPLOS DE AYUDA. Invocaciones copiables, no plantillas: cada una parsea
 * contra el commander embarcado (lo comprueba tests/cli/ejemplos-de-ayuda.spec.ts)
 * y sus valores salen del vocabulario que el propio marcador deletrea —las
 * acciones de ACCIONES, las familias de FAMILIAS—.
 */
const EJEMPLOS = {
  list: `
Examples:
  # Who touched the ledger last week, newest first.
  mnemosine audit list --object ledger --since 2026-07-01 --until 2026-07-31
  # Only what the agent posted, which is the question a reviewer asks first.
  mnemosine audit list --actor agent --action post --limit 20
  # Every entity of the firm, and the rows that name none.
  mnemosine audit list --firm-wide --since 2026-07-01
`,
  show: `
Examples:
  # One entry in full: the value before, the value after and the reason.
  mnemosine audit show 3f2504e0-4f89-11d3-9a0c-0305e82c3301
  # The same row as JSON, to diff it against another environment.
  mnemosine audit show 3f2504e0-4f89-11d3-9a0c-0305e82c3301 --json
`,
};

export function registerAuditCommand(program: Command, deps: AuditCommandDeps): void {
  const audit = describeCommand(program.command('audit').alias('auditoria'), 'help.audit.description');

  /**
   * El manejador DEVUELVE su código y `run` lo cierra UNA sola vez. La forma
   * heredada —`shutdown(4)` dentro del manejador y otro `shutdown(0)` al
   * volver— sólo funciona porque el `shutdown` real llama a `process.exit`;
   * contra un doble de prueba el segundo gana y el código observado es 0.
   */
  const run = async (fn: () => Promise<number | void>): Promise<void> => {
    try {
      const code = await fn();
      await deps.shutdown(code ?? 0);
    } catch (err) {
      deps.reportError(err);
      await deps.shutdown(exitCodeFor(err));
    }
  };

  /** Decision 3 of the header. */
  const reachOf = async (opts: CommonOpts): Promise<Reach> => {
    bootstrapTenant(opts.tenant);
    const { ctx } = await resolveActiveEntity(
      { entity: opts.entity },
      { home: deps.home, warn: (m) => process.stderr.write(deps.palette.yellow(`${m}\n`)) }
    );
    const { tenantId, entityId } = ctx;
    const firm = await query<{ id: string }>('SELECT id FROM legal_entities WHERE tenant_id = $1', [tenantId]);
    if (firm.rows.length <= 1) return { tenantId, entityId, granted: null };

    const { userId, email } = await resolveReviewer(tenantId, opts.as, '--as');
    const { entities } = await personGrants(tenantId, userId);
    const { entityIds } = portfolioCallerOf({ user: { tenant_id: tenantId, entities } });
    if (entityIds.length === 0) {
      throw new ForbiddenError({ key: 'error.FORBIDDEN.audit_no_grants', params: { email } });
    }
    if (!entityIds.includes(entityId)) throw noSuchEntity(opts.entity ?? entityId);
    return { tenantId, entityId, granted: firm.rows.every((e) => entityIds.includes(e.id)) ? null : entityIds };
  };

  /**
   * El correo de `-u/--user` a su id.
   *
   * Se resuelve ANTES de consultar y se NIEGA si no existe. Un `WHERE
   * user_id = (SELECT id … WHERE email = $1)` con un correo mal escrito
   * devuelve cero filas y se lee como «esa persona no tocó nada»: la
   * diferencia entre «no hizo nada» y «no existe» es la respuesta entera.
   */
  const usuarioDe = async (tenantId: string, email: string): Promise<string> => {
    const r = await query<{ id: string }>(
      'SELECT id FROM users WHERE tenant_id = $1 AND lower(email) = lower($2) LIMIT 1',
      [tenantId, email]
    );
    if (r.rows.length === 0) {
      throw notFound({ key: 'platform.audit.user_not_found', params: { email } });
    }
    return r.rows[0].id;
  };

  // ---- audit list ---------------------------------------------------
  const list = describeCommand(audit.command('list').alias('listar'), 'help.audit.list.description');
  withOutput(withContext(list));
  // `-u/--user` cambia de SENTIDO en esta hoja, y hay que decirlo donde se
  // lee. En todo el resto del binario significa «actuando como», porque
  // alimenta a `resolveReviewer` para atribuir una escritura. Aquí no se
  // escribe nada: no hay a quién atribuir, así que la única lectura posible
  // es «de quién son las filas». La grafía y la forma corta siguen siendo las
  // del diccionario del núcleo —que es lo que el diccionario gobierna— y sólo
  // se reescribe el texto de ayuda: un lector que vea «acting user» en el
  // comando de «quién hizo esto» va a creer que está firmando su consulta.
  describirFiltroDeUsuario(list, 'help.audit.list.option.user');
  // `--since`/`--until` sueltas y no con `withTime()`: el grupo entero
  // arrastra `--period`, `--as-of` y `--date-basis`, y una bitácora no
  // tiene base de fecha que elegir —tiene UNA marca de tiempo—. Declarar
  // cinco banderas para rechazar tres es peor superficie que declarar dos.
  optionByKey(list, '--as <email>', 'help.audit.option.as');
  optionByKey(list, '--firm-wide', 'help.audit.list.option.firm_wide');
  optionByKey(list, '--since <date>', 'help.audit.list.option.since');
  optionByKey(list, '--until <date>', 'help.audit.list.option.until');
  optionByKey(list, '--actor <who>', 'help.audit.list.option.actor');
  optionByKey(list, '--action <name>', 'help.audit.list.option.action', { params: { actions: ACCIONES.join(', ') } });
  optionByKey(list, '--object [family]', 'help.audit.list.option.object', {
    params: { families: Object.keys(FAMILIAS).join(', ') },
  });
  optionByKey(list, '--entity-type <name>', 'help.audit.list.option.entity_type');
  // `-n/--limit` y `--offset` a mano en vez de `withSelection()`: el grupo
  // trae además `-s/--status` y `-a/--all`, y una fila de bitácora no tiene
  // ciclo de vida ni archivo. Las grafías, las formas cortas y el texto son
  // los del diccionario del núcleo (`cli.flag.limit`, `cli.flag.offset`).
  optionByKey(list, '-n, --limit <n>', 'cli.flag.limit', {
    parser: (v: string) => {
      const n = Number(v);
      if (!Number.isSafeInteger(n) || n <= 0) throw usageError({ key: 'platform.audit.list.limit_invalid', params: { value: v } });
      return n;
    },
  });
  optionByKey(list, '--offset <n>', 'cli.flag.offset', {
    parser: (v: string) => {
      const n = Number(v);
      if (!Number.isSafeInteger(n) || n < 0) {
        throw usageError({ key: 'cli.flag.error_not_whole_number', params: { name: '--offset', value: v } });
      }
      return n;
    },
  });
  declareRisk(list, { risk: 'lectura', agent: true });
  list.addHelpText('after', EJEMPLOS.list);
  list.action((opts: ListOpts) =>
    run(async () => {
      // `--object` sin valor: descubrimiento de las familias, sin base de
      // datos ni inquilino de por medio. Mismo gesto que `--fields` a secas.
      if (opts.object === true) {
        for (const [familia, tipos] of Object.entries(FAMILIAS)) {
          process.stdout.write(`${familia.padEnd(8)} ${tipos.join(', ')}\n`);
        }
        return;
      }

      if (opts.action && !(ACCIONES as readonly string[]).includes(opts.action)) {
        throw usageError({
          key: 'platform.audit.list.action_unknown',
          params: { action: opts.action, actions: ACCIONES.join(', ') },
        });
      }

      // Decision 1 of the header.
      if (opts.actor?.startsWith('agent:')) {
        throw blockedByState({ key: 'platform.audit.list.actor_session_unsupported', params: { actor: opts.actor } });
      }
      if (opts.actor && !Object.hasOwn(ACTORS, opts.actor)) {
        throw usageError({ key: 'platform.audit.list.actor_invalid', params: { actor: opts.actor } });
      }

      let tipos: string[] | null = null;
      if (typeof opts.object === 'string') {
        const familia = FAMILIAS[opts.object];
        if (!familia) {
          throw usageError({
            key: 'platform.audit.list.object_unknown',
            params: { object: opts.object, families: Object.keys(FAMILIAS).join(', ') },
          });
        }
        tipos = [...familia];
      }
      if (opts.entityType) {
        // Las dos banderas juntas se INTERSECAN, no se suman: pedir la
        // familia `bank` y el tipo `invoices` es una contradicción, y
        // devolver la unión contestaría a una pregunta que nadie hizo.
        tipos = tipos ? tipos.filter((t) => t === opts.entityType) : [opts.entityType];
        if (tipos.length === 0) {
          throw usageError({
            key: 'platform.audit.list.object_type_disjoint',
            params: { object: String(opts.object), type: opts.entityType },
          });
        }
      }

      const { tenantId, entityId, granted } = await reachOf(opts);
      if (opts.firmWide && granted) {
        throw new ForbiddenError({ key: 'error.FORBIDDEN.audit_firm_wide' });
      }

      const cond: string[] = ['a.tenant_id = $1'];
      const params: unknown[] = [tenantId];
      let i = 2;
      if (opts.since) {
        cond.push(`a.timestamp >= $${i++}::date`);
        params.push(exigirFecha('--since', opts.since));
      }
      if (opts.until) {
        // `< until + 1 día` y no `<= until`: `timestamp` es un instante, así
        // que `<= '2026-03-31'` corta a la medianoche y se come el día
        // entero que el usuario pidió incluir.
        cond.push(`a.timestamp < ($${i++}::date + INTERVAL '1 day')`);
        params.push(exigirFecha('--until', opts.until));
      }
      if (opts.action) {
        cond.push(`a.action = $${i++}`);
        params.push(opts.action);
      }
      if (tipos) {
        cond.push(`a.entity_type = ANY($${i++}::text[])`);
        params.push(tipos);
      }
      if (opts.user) {
        cond.push(`a.user_id = $${i++}`);
        params.push(await usuarioDe(tenantId, opts.user));
      }

      // The scope and the kind of actor go last, so that one read counts the
      // rows and, under the same filters, the ones that name no entity and the
      // ones whose kind of actor is not known.
      const scope = opts.firmWide ? 'TRUE' : `a.legal_entity_id = $${i++}`;
      if (!opts.firmWide) params.push(entityId);
      const byActor = opts.actor ? `a.actor_type = ANY($${i++}::text[])` : 'TRUE';
      if (opts.actor) params.push(ACTORS[opts.actor]);
      const total = await query<{ n: string; unplaced: string; actor_not_known: string }>(
        `SELECT count(*) FILTER (WHERE ${scope} AND ${byActor})::text AS n,
                count(*) FILTER (WHERE a.legal_entity_id IS NULL AND ${byActor})::text AS unplaced,
                count(*) FILTER (WHERE ${scope} AND a.actor_type IS NULL)::text AS actor_not_known
           FROM audit_log a WHERE ${cond.join(' AND ')}`,
        params
      );

      const limite = opts.limit ?? 50;
      const result = await query<{
        id: string;
        timestamp: Date;
        actor: string | null;
        actor_type: ActorType | null;
        actor_label: string | null;
        action: string;
        entity_type: string;
        entity_id: string;
        old_values: unknown;
        new_values: unknown;
        reason: string | null;
        legal_entity: string | null;
      }>(
        `SELECT a.id, a.timestamp, u.email AS actor, a.actor_type, a.actor_label, a.action, a.entity_type, a.entity_id,
                a.old_values, a.new_values, a.reason, e.name AS legal_entity
           FROM audit_log a
           LEFT JOIN users u ON u.id = a.user_id
           LEFT JOIN legal_entities e ON e.id = a.legal_entity_id AND e.tenant_id = a.tenant_id
          WHERE ${cond.join(' AND ')} AND ${scope} AND ${byActor}
          ORDER BY a.timestamp DESC, a.id DESC
          LIMIT $${i++} OFFSET $${i}`,
        [...params, limite, opts.offset ?? 0]
      );

      const rows: Row[] = result.rows.map((r) => ({
        id: r.id,
        // Instante, no fecha contable: se serializa aquí con toISOString(),
        // que es lo que output.ts pide para las marcas de bitácora.
        timestamp: r.timestamp instanceof Date ? r.timestamp.toISOString() : String(r.timestamp),
        // Un `user_id` sin fila en `users` no es imposible: `audit_log` es de
        // sólo agregar (033) y sobrevive al alta de quien escribió la fila.
        // Se dice «desconocido» explícitamente en vez de dejar el hueco: una
        // celda vacía en una bitácora se lee como un dato que no se guardó.
        actor: r.actor ?? userRemoved(),
        actor_type: r.actor_type,
        actor_label: r.actor_label,
        action: r.action,
        object: r.entity_type,
        object_id: r.entity_id,
        fields: camposTocados(r.old_values, r.new_values),
        reason: r.reason ?? '',
        entity: r.legal_entity ?? '',
      }));

      render(rows, {
        ...opts,
        idField: 'id',
        total: parseInt(total.rows[0].n, 10),
        labelled: { actor: actorLabel, actor_type: actorTypeLabel },
      });

      if (result.rows.length === 0) {
        process.stderr.write(deps.palette.dim(`${t('platform.audit.list.no_rows')}\n`));
      }
      const actorNotKnown = Number(total.rows[0].actor_not_known);
      if (opts.actor && !opts.quiet && actorNotKnown > 0) {
        process.stderr.write(deps.palette.dim(`${t('platform.audit.list.actor_not_known', { count: actorNotKnown })}\n`));
      }
      const unplaced = Number(total.rows[0].unplaced);
      if (!opts.firmWide && !opts.quiet && unplaced > 0) {
        const note = t('platform.audit.list.unplaced', { count: unplaced, readable: granted ? 'no' : 'yes' });
        process.stderr.write(deps.palette.dim(`${note}\n`));
      }
    })
  );

  // ---- audit show ---------------------------------------------------
  //
  // Una fila entera, con `old_values` y `new_values` desplegados. Es lo que
  // el listado no puede hacer sin volverse ilegible, y es la pregunta que
  // sigue SIEMPRE a la primera: no «quién tocó esto», sino «desde qué valor».
  const show = describeCommand(audit.command('show').alias('ver'), 'help.audit.show.description');
  argumentByKey(show, '<id>', 'help.audit.show.argument.id');
  withOutput(withContext(show));
  describirFiltroDeUsuario(show, 'help.audit.show.option.user');
  optionByKey(show, '--as <email>', 'help.audit.option.as');
  declareRisk(show, { risk: 'lectura', agent: true });
  show.addHelpText('after', EJEMPLOS.show);
  show.action((id: string, opts: CommonOpts) =>
    run(async () => {
      const { tenantId, granted } = await reachOf(opts);
      const r = await query<{
        id: string;
        timestamp: Date;
        actor: string | null;
        actor_type: ActorType | null;
        actor_label: string | null;
        action: string;
        entity_type: string;
        entity_id: string;
        old_values: Record<string, unknown> | null;
        new_values: Record<string, unknown> | null;
        reason: string | null;
        request_id: string | null;
        ip_address: string | null;
      }>(
        `SELECT a.id, a.timestamp, u.email AS actor, a.actor_type, a.actor_label, a.action, a.entity_type, a.entity_id,
                a.old_values, a.new_values, a.reason, a.request_id, a.ip_address::text
           FROM audit_log a
           LEFT JOIN users u ON u.id = a.user_id
          WHERE a.id = $1 AND a.tenant_id = $2
            AND ($3::uuid[] IS NULL OR a.legal_entity_id = ANY($3::uuid[]))`,
        [id, tenantId, granted]
      );
      // La frontera va DENTRO del SQL (`a.tenant_id = $2` y las entidades de
      // $3), no en un `if` sobre la fila leída: una comprobación después de
      // traerla ya la trajo.
      if (r.rows.length === 0) throw notFound('Audit entry', id);
      const a = r.rows[0];

      // Una fila por CAMPO, no una fila por entrada: es lo que hace que
      // `--fields`, `--format csv` y la lectura humana digan lo mismo, y lo
      // que permite ver de un golpe qué se movió y desde dónde.
      const campos = camposTocados(a.old_values, a.new_values);
      const filas: Row[] = (campos ? campos.split(', ') : []).map((campo) => ({
        field: campo,
        before: a.old_values?.[campo] ?? null,
        after: a.new_values?.[campo] ?? null,
      }));

      if (opts.json || opts.output || (opts.format && opts.format !== 'table')) {
        render(
          [{
            id: a.id,
            timestamp: a.timestamp instanceof Date ? a.timestamp.toISOString() : String(a.timestamp),
            actor: a.actor,
            actor_type: a.actor_type,
            actor_label: a.actor_label,
            action: a.action,
            object: a.entity_type,
            object_id: a.entity_id,
            reason: a.reason,
            request_id: a.request_id,
            ip_address: a.ip_address,
            changes: filas,
          }],
          { ...opts, idField: 'id' }
        );
        return;
      }

      // The four labels share one column, as wide as the longest of them in
      // the active language plus one space.
      const labels = [t('platform.audit.show.when'), t('platform.audit.show.who'), t('platform.audit.show.by'), t('platform.audit.show.why')];
      const width = Math.max(...labels.map((l) => l.length)) + 1;
      const [when, who, by, why] = labels.map((l) => deps.palette.dim(l.padEnd(width)));
      process.stdout.write(
        `${deps.palette.bold(a.action)} ${a.entity_type} ${a.entity_id}\n` +
          `  ${when}${a.timestamp instanceof Date ? a.timestamp.toISOString() : String(a.timestamp)}\n` +
          `  ${who}${a.actor ?? t('platform.audit.show.user_unknown')}\n` +
          `  ${by}${[actorTypeLabel(a.actor_type ?? ''), a.actor_label].filter(Boolean).join(' ')}\n` +
          `  ${why}${a.reason ?? deps.palette.yellow(t('platform.audit.show.no_reason'))}\n`
      );
      if (filas.length === 0) {
        process.stdout.write(deps.palette.dim(`  ${t('platform.audit.show.no_values')}\n`));
        return;
      }
      render(filas, { ...opts, idField: 'field' });
    })
  );
}
