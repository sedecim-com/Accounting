import type pg from 'pg';
import { query } from '../../database/connection.js';
import { ValidationError } from '../../utils/errors.js';
import { concordanciaSombra } from '../../ai/shadow-verdicts.js';
import { FLOOR_SOMBRA_DIAS, FLOOR_SOMBRA_ACUERDO, FLOOR_SOMBRA_VEREDICTOS } from '../../ai/floor.js';
import {
  POLICY_CATALOG,
  TIME_ZONE_POLICY_KEY,
  getPolicySpec,
  isPolicyShown,
  isRetiredPolicy,
  policyAppliesIn,
  specIn,
  type PolicyOption,
  type PolicySpec,
} from './pending-catalog.js';
import { assertTimeZone } from '../../utils/calendar-date.js';
import { parseVacationDaysSchedule } from '../payroll/mx/finiquito-math.js';
import { JURISDICTIONS, sqlFiscalJurisdiction, type JurisdictionCode } from '../jurisdiction/jurisdiction.js';
import { legalParameterAt } from '../jurisdiction/legal-parameters.js';
import Decimal from 'decimal.js';
import { specWording, type PanelTranslate } from './policy-text-key.js';

// ============================================================
// POLICY SERVICE
// Reads and resolves policy decisions. The important piece:
// `getPolicy` returns the resolved value or the declared default,
// so consuming code NEVER blocks — and `listPending` keeps what
// remains undefined visible.
// ============================================================

export interface PolicyRow {
  id: string;
  key: string;
  category: string;
  question: string;
  impact: string;
  options: Array<{ value: string; label: string }>;
  default_value: string | null;
  default_rationale: string | null;
  status: 'pending' | 'resolved' | 'dismissed';
  resolved_value: string | null;
  resolved_by: string | null;
  resolved_at: Date | null;
  resolution_notes: string | null;
  priority: number;
  entity_id: string | null;
  /**
   * A qué jurisdicción aplica esta respuesta. NULL = universal (J0.2, 075).
   *
   * Todas las filas anteriores a la 080 son NULL, y no se les inventa un país:
   * se contestaron sin pensar en ninguno.
   */
  jurisdiction: string | null;
  /**
   * The jurisdiction the row was read for (MNE-001-324): the context's, or
   * the fiscal one of the context's entity. The readers select it beside the
   * row; `policyWording` words the row for it.
   */
  asked_jurisdiction?: string | null;
}

/** The panel keys `closing fx revalue` reads: the owner's transition rule on #305 guards them (MNE-001-112). */
export const FX_REVALUATION_POLICY_KEYS: ReadonlySet<string> = new Set(['closing_exchange_rate_source', 'fx_revaluation_reversal']);

const COLUMNS = `id, key, category, question, impact, options, default_value, default_rationale,
  status, resolved_value, resolved_by, resolved_at, resolution_notes, priority, entity_id,
  jurisdiction`;

export interface PolicyContext {
  tenantId: string;
  entityId?: string;
  /**
   * LA JURISDICCIÓN DE LA PREGUNTA (J0.2). Opcional, y su ausencia significa
   * algo: «contéstame sólo con lo universal».
   *
   * Sale de `jurisdictionOf(entidad).fiscal` — es la autoridad la que hace que
   * la pregunta sea otra. Un despacho con una sociedad mexicana y otra de
   * Delaware contestaba UNA vez a «¿el resultado del ejercicio va directo a
   * acumulados?» y esa respuesta gobernaba a las dos, aunque una tenga
   * asamblea que esperar (LGSM 19-20) y la otra no.
   *
   * MNE-001-324: nobody has to pass it. With an `entityId` and without this
   * field, the readers derive it from the entity inside their own query
   * (`askedJurisdictionSql`). A value given here is believed over the entity's.
   *
   * For the writers it names the scope only without an `entityId`: then they
   * act on the tenant row of this jurisdiction instead of the universal one.
   */
  jurisdiction?: JurisdictionCode;
}

/**
 * Seeds the catalog for a tenant. Idempotent: it does not touch existing
 * ones, so an already-resolved decision is not revived when new ones are
 * added to the catalog.
 *
 * MNE-001-325: only the keys that apply in one of the seed's jurisdictions
 * (`policyAppliesIn`): the given one; else the fiscal one of the given
 * entity; else those of the tenant's entities, every one of them, active or
 * not; MX when there is none (in doubt, Mexican). A tenant whose only
 * company is in Delaware is not seeded the REP, DIOT or IMSS keys; a Mexican
 * entity added later brings them on the next seed.
 *
 * One statement for the whole catalog: the catalog travels as one JSON
 * parameter, each key with the jurisdictions it does not apply in, and the
 * jurisdictions are read from `legal_entities` inside the same INSERT.
 */
export async function seedPolicies(ctx: PolicyContext): Promise<{ inserted: number }> {
  const catalog = POLICY_CATALOG.map((spec) => ({
    key: spec.key,
    category: spec.category,
    question: spec.question,
    impact: spec.impact,
    options: spec.options,
    default_value: spec.defaultValue,
    default_rationale: spec.defaultRationale,
    priority: spec.priority,
    not_in: (Object.keys(JURISDICTIONS) as JurisdictionCode[]).filter((j) => !policyAppliesIn(spec, j)),
  }));
  const r = await query(
    `WITH asked AS (
       SELECT $4::text AS code WHERE $4::text IS NOT NULL
       UNION
       SELECT ${sqlFiscalJurisdiction('ent')} FROM legal_entities ent
        WHERE $4::text IS NULL AND ent.tenant_id = $1 AND ($2::uuid IS NULL OR ent.id = $2::uuid)
     ), seeded AS (
       SELECT code FROM asked
       UNION ALL
       SELECT 'MX' WHERE NOT EXISTS (SELECT 1 FROM asked)
     )
     INSERT INTO policy_decisions (
       tenant_id, entity_id, key, category, question, impact, options,
       default_value, default_rationale, priority, source
     )
     SELECT $1, $2::uuid, c.key, c.category, c.question, c.impact, c.options,
            c.default_value, c.default_rationale, c.priority, 'seed'
       FROM jsonb_to_recordset($3::jsonb) AS c(
              key text, category text, question text, impact text, options jsonb,
              default_value text, default_rationale text, priority int, not_in text[])
      WHERE EXISTS (SELECT 1 FROM seeded WHERE seeded.code <> ALL (c.not_in))
     -- No target: uniqueness lives in three indexes, 080's and the two
     -- partial ones of 350 (tenant scope and entity scope, each with the
     -- jurisdiction), and ON CONFLICT DO NOTHING covers all three without
     -- naming one. The seed writes the universal row (jurisdiction NULL).
     ON CONFLICT DO NOTHING`,
    [ctx.tenantId, ctx.entityId ?? null, JSON.stringify(catalog), ctx.jurisdiction ?? null]
  );
  return { inserted: r.rowCount ?? 0 };
}

/**
 * The panel AS ONE SCOPE SEES IT (T6 · #93): one row per key, the entity's
 * own row when it has one and the tenant's otherwise — the same precedence
 * `getPolicy` reads with, so what the listing calls pending is what the
 * books are running on.
 *
 * Without an entity the scope is the tenant's, and only tenant rows are
 * listed: an entity's answer is not the tenant's answer, and listing every
 * entity's row side by side is how `pending` used to show one key twice.
 */
export async function listPolicies(
  ctx: PolicyContext,
  status?: PolicyRow['status']
): Promise<PolicyRow[]> {
  const params: unknown[] = [ctx.tenantId, ctx.entityId ?? null, ctx.jurisdiction ?? null];
  let filter = '';
  if (status) {
    params.push(status);
    filter = `WHERE status = $${params.length}`;
  }
  const r = await query<PolicyRow>(
    // MNE-001-324: the same rows `getPolicy` would pick, key by key. A row of
    // another jurisdiction is not this scope's, and a pending row shows the
    // default its books run on, which a jurisdiction may declare.
    `SELECT * FROM (
       SELECT DISTINCT ON (key) ${COLUMNS}, a.asked_jurisdiction
         FROM policy_decisions, (SELECT ${askedJurisdictionSql('$1', '$2', '$3')} AS asked_jurisdiction) a
        WHERE tenant_id = $1 AND (entity_id IS NULL OR entity_id = $2::uuid)
          AND (jurisdiction IS NULL OR jurisdiction = a.asked_jurisdiction)
        ORDER BY key, entity_id IS NULL ASC, jurisdiction IS NULL ASC
     ) scoped
     ${filter}
     ORDER BY status = 'pending' DESC, priority ASC, key ASC`,
    params
  );
  // MNE-001-325: a key that does not apply in the jurisdiction the panel is
  // read for is not this scope's question, even when an older seed left its
  // row. A tenant read (no jurisdiction) lists every key.
  return r.rows
    .filter((row) => isPolicyShown(row.key, row.asked_jurisdiction as JurisdictionCode | null))
    .map((row) => ({
      ...row,
      default_value: defaultIn(row.key, row.default_value, row.asked_jurisdiction),
    }));
}

/**
 * THE JURISDICTION A PANEL READ IS FOR, AS SQL (MNE-001-324).
 *
 * The one the caller gave, or else the fiscal jurisdiction of the entity of
 * the context, read from `legal_entities` by primary key INSIDE the query
 * that reads the panel: a policy read stays one round trip. NULL when there
 * is neither (a tenant read), when the entity does not exist, or when it is
 * another tenant's: then only universal rows and universal defaults answer.
 *
 * The three arguments are the placeholders (`$1`…) of the tenant, the entity
 * and the given jurisdiction in the caller's query.
 */
export function askedJurisdictionSql(tenant: string, entity: string, given: string): string {
  return `COALESCE(${given}::text, (SELECT ${sqlFiscalJurisdiction('ent')} FROM legal_entities ent
            WHERE ent.id = ${entity}::uuid AND ent.tenant_id = ${tenant}))`;
}

/**
 * The default a key runs on for one jurisdiction: the one the catalog
 * declares for it, else the seeded copy on the row, else the universal one.
 */
export function defaultIn(
  key: string,
  seeded: string | null | undefined,
  jurisdiction: string | null | undefined
): string | null {
  const spec = getPolicySpec(key);
  const declared = jurisdiction ? spec?.jurisdictions?.[jurisdiction as JurisdictionCode]?.defaultValue : undefined;
  return declared ?? seeded ?? spec?.defaultValue ?? null;
}

/**
 * GIVES A SCOPE ITS OWN ROW FOR ONE KEY, the first time a write acts on it
 * there (T6 · #93; MNE-001-324).
 *
 * The panel is seeded at tenant scope, and a tenant row governs every
 * entity. Writing on it from `--entity A` changed B; so a write in a narrower
 * scope first copies the row that scope reads, its STATE included, into a
 * row of its own, and then acts on that. Copying the state is what keeps
 * this invisible until the write itself: before the action, the scope reads
 * exactly what it read before.
 *
 *  · An entity copies the row it reads (`getPolicy`): its jurisdiction's
 *    tenant row when there is one, else the universal one. The jurisdiction
 *    is the one `getPolicy` asks with, derived in the same statement. The
 *    copy is the entity's own universal row (jurisdiction NULL).
 *  · A tenant x jurisdiction scope copies the universal tenant row.
 *  · The universal tenant scope is the seeded row itself: nothing to copy,
 *    and no round trip.
 *
 * Only the key being acted on is copied. Seeding a full entity panel would
 * put a pending row in front of every tenant answer, and `getPolicy` would
 * serve the default where the firm had already decided.
 */
async function ownRow(ctx: PolicyContext, key: string): Promise<void> {
  if (ctx.entityId) {
    await query(
      `INSERT INTO policy_decisions (
         tenant_id, entity_id, key, category, question, impact, options,
         default_value, default_rationale, priority, source,
         status, resolved_value, resolved_by, resolved_at, resolution_notes
       )
       SELECT tenant_id, $3::uuid, key, category, question, impact, options,
              default_value, default_rationale, priority, 'entity-scope',
              status, resolved_value, resolved_by, resolved_at, resolution_notes
         FROM policy_decisions
        WHERE tenant_id = $1 AND key = $2 AND entity_id IS NULL
          AND (jurisdiction IS NULL OR jurisdiction = ${askedJurisdictionSql('$1', '$3', '$4')})
        ORDER BY jurisdiction IS NULL ASC LIMIT 1
       ON CONFLICT DO NOTHING`,
      [ctx.tenantId, key, ctx.entityId, ctx.jurisdiction ?? null]
    );
  } else if (ctx.jurisdiction) {
    await query(
      `INSERT INTO policy_decisions (
         tenant_id, entity_id, jurisdiction, key, category, question, impact, options,
         default_value, default_rationale, priority, source,
         status, resolved_value, resolved_by, resolved_at, resolution_notes
       )
       SELECT tenant_id, NULL, $3, key, category, question, impact, options,
              default_value, default_rationale, priority, 'jurisdiction-scope',
              status, resolved_value, resolved_by, resolved_at, resolution_notes
         FROM policy_decisions
        WHERE tenant_id = $1 AND key = $2 AND entity_id IS NULL AND jurisdiction IS NULL
       ON CONFLICT DO NOTHING`,
      [ctx.tenantId, key, ctx.jurisdiction]
    );
  }
}

export const listPending = (ctx: PolicyContext) => listPolicies(ctx, 'pending');

/**
 * THE ROW KEEPS STATE; THE WORDING COMES FROM THE CATALOG (I10 · #152).
 *
 * `seedPolicies` copies `question`, `impact`, `options` and
 * `default_rationale` into every row, and it does so with `ON CONFLICT DO
 * NOTHING`: once a tenant is seeded, those columns are never refreshed. Every
 * screen that painted them from the row therefore painted the catalog AS IT
 * WAS the day that tenant was created — so rewording a question, fixing a
 * false promise in an `impact` (T21, #128) or translating the panel reached
 * new tenants and nobody else.
 *
 * This is the one place allowed to decide where the wording comes from. For a
 * key the catalog still has, it is the catalog. For a key the catalog no
 * longer has — an orphan row from a retired policy — the row's copy is the
 * only text there is, and it is used as a snapshot rather than dropped.
 *
 * Only WORDING moves here. `default_value` is also copied at seed time, but it
 * is behaviour: changing where it comes from would change what an existing
 * tenant's books do, and that is not a wording fix.
 */
export interface PolicyWording {
  question: string;
  impact: string;
  options: PolicyOption[];
  defaultRationale: string | null;
  /** `catalog` for a live key; `snapshot` only for a key the catalog no longer has. */
  source: 'catalog' | 'snapshot';
}

/** The seeded text columns of a row: all the wording a row can offer. */
export type SeededWording = Pick<
  PolicyRow,
  'key' | 'question' | 'impact' | 'options' | 'default_rationale' | 'asked_jurisdiction'
>;

export function policyWording(row: SeededWording, translate?: PanelTranslate): PolicyWording {
  const universal = getPolicySpec(row.key);
  if (universal === undefined) return seedSnapshotWording(row);
  // MNE-001-324: a row read for a jurisdiction is worded for it. The readers
  // put `asked_jurisdiction` on the row in their own query, so no screen has
  // to pass it.
  const jurisdiction = row.asked_jurisdiction as JurisdictionCode | null | undefined;
  const spec = specIn(universal, jurisdiction);
  // By key, in the language `translate` is bound to (the edge passes it).
  // Without one the spec's own English prose answers, which is the source the
  // `en` catalog was extracted from. The options are a fresh list, so a caller
  // that reorders or trims it must not reach into the catalog.
  const wording = translate
    ? specWording(universal, translate, jurisdiction)
    : {
        question: spec.question,
        impact: spec.impact,
        defaultRationale: spec.defaultRationale,
        options: spec.options.map(({ value, label }) => ({ value, label })),
      };
  return {
    question: wording.question,
    impact: wording.impact,
    options: wording.options,
    defaultRationale: wording.defaultRationale,
    source: 'catalog',
  };
}

/**
 * The options of a policy, with the same precedence as `policyWording`, for a
 * reader that needs only their VALUES.
 *
 * `detectPolicyContradictions` (src/ai/memory-service.ts) checks whether a
 * precedent names an option other than the resolved one. It used to take that
 * vocabulary from the row, i.e. from the catalog as it was on the tenant's seed
 * day: `ingest_auto_post` gained its `shadow` option later, so the same
 * precedent was a contradiction for a tenant seeded afterwards and silent for
 * one seeded before. Going through here makes the answer independent of when
 * the tenant was created, and keeps the row's copy for a retired key.
 */
export function policyOptions(key: string, seeded: PolicyOption[] | null | undefined): PolicyOption[] {
  return policyWording({ key, question: '', impact: '', options: seeded ?? [], default_rationale: null })
    .options;
}

/**
 * THE ONLY READER OF THE SEEDED TEXT COLUMNS.
 *
 * Kept as a named function, not inlined, so the plan criterion can say "no
 * reader outside this function" and a grep can check it.
 */
function seedSnapshotWording(row: SeededWording): PolicyWording {
  return {
    question: row.question,
    impact: row.impact,
    options: row.options ?? [],
    defaultRationale: row.default_rationale,
    source: 'snapshot',
  };
}

export interface EffectivePolicy {
  key: string;
  value: string;
  /** true = the user defined it; false = the default is being used. */
  defined: boolean;
  question: string;
  rationale: string | null;
  /**
   * De qué jurisdicción era la fila que contestó; NULL = universal, y también
   * cuando contestó el catálogo porque no había fila.
   *
   * Se propaga y no se calla porque el llamador tiene que poder distinguir
   * «me contestó la respuesta de MI jurisdicción» de «me contestó la
   * universal»: son la misma cifra con distinta autoridad detrás, y es lo que
   * `pending explain` (J0.3) va a imprimir.
   *
   * MNE-001-324: 'MX' or 'US' also when no answer decided and the catalog
   * declares a default for that jurisdiction.
   */
  jurisdiction: string | null;
  /** Which of the five links decided the value. */
  link: PolicyLink;
  /**
   * What the row still says, answered or reopened since, when it is no option of today: one the panel retired or,
   * where the norm closed the list (`isAnswer`), any other text. Absent otherwise.
   */
  retiredAnswer?: string;
  /**
   * MNE-001-325: for a key denominated in the legal currency, the currency the
   * value is read in, the asked jurisdiction's (MXN without one). Absent on
   * every other key.
   */
  currency?: 'MXN' | 'USD';
}

/**
 * THE FIVE LINKS OF A POLICY, from the particular to the general
 * (MNE-001-324, docs/jurisdicciones.md §3.3). The first three are answers of
 * the firm, on a row; the last two are defaults, in the catalog.
 */
export type PolicyLink = 'entity' | 'tenant_jurisdiction' | 'tenant' | 'jurisdiction_default' | 'universal_default';

/** One row for the read, always: the asked jurisdiction, and the chosen panel row or NULLs. */
type ResolutionRow = { [K in keyof PolicyRow]: PolicyRow[K] | null } & { asked_jurisdiction: string | null };

/**
 * Effective value of a policy. The most specific row of the scope is chosen
 * (entity > tenant × jurisdiction > tenant); if the firm answered it, that is
 * the value. Otherwise a default answers:
 *   jurisdiction default (catalog) > DB default > catalog default.
 * One query, whatever the link.
 * Never throws for lack of definition: the system keeps operating and
 * the decision remains visible in `/pendientes`.
 */
export async function getPolicy(
  ctx: PolicyContext,
  key: string,
  /**
   * Cliente del llamador, para leer DENTRO de su transacción.
   *
   * Sin esto, `query` toma una segunda conexión del pool, y el primer lector
   * de una política resultó ser la siembra de una entidad —que ya tiene una
   * conexión abierta y en transacción—. Dos conexiones simultáneas por alta no
   * es un detalle de estilo: con el pool pequeño, la segunda espera a que la
   * primera termine, y la primera espera a la segunda.
   */
  client?: pg.PoolClient
): Promise<EffectivePolicy> {
  return (await readPolicy(ctx, key, client)).effective;
}

/**
 * The option an answer stands for today: a retired option is read as the one
 * that replaced it (`PolicySpec.retiredOptions`, decision review #1514), any
 * other value as it is.
 */
export function currentOption(spec: PolicySpec | undefined, value: string): string {
  return spec?.retiredOptions?.find((r) => r.retired === value)?.readAs ?? value;
}

/**
 * The value a new answer is filed as: the current option of a retired one, or
 * the refusal that option carries, which cites the norm that took it away.
 * CONTRACT: `pending define` refuses such an option with VALIDATION_ERROR
 * (MNE-001-1307: withheld_vat_credit_month = payment_month).
 */
export function filedOption(spec: PolicySpec | undefined, value: string): string {
  const refusal = spec?.retiredOptions?.find((r) => r.retired === value.trim())?.refusal;
  if (refusal) throw new ValidationError({ key: refusal, params: { policy: spec.key, value } }, 'value');
  return currentOption(spec, value);
}

/** The options of a key whose list the norm closed: it took one away (`refusal`). Null for every other key. */
function closedOptions(spec: PolicySpec | undefined): string[] | null {
  return spec?.retiredOptions?.some((r) => r.refusal) ? spec.options.map((o) => o.value) : null;
}

/**
 * Whether a value is an answer of the key. Any text is one in general: the panel files it with a note, and its reader
 * decides. Not where the norm took an option away: that refusal would be worth nothing if the same option with a
 * space behind it, or any other text, were filed and read as the firm's answer (MNE-001-1307).
 */
export function isAnswer(spec: PolicySpec | undefined, value: string): boolean {
  return closedOptions(spec)?.includes(value) ?? true;
}

/** What a row holds when it is no option of today, retired or never one (`isAnswer`); null when it is, or holds nothing. */
export function staleAnswer(spec: PolicySpec | undefined, held: string | null | undefined): string | null {
  if (held === null || held === undefined) return null;
  return currentOption(spec, held) !== held || !isAnswer(spec, held) ? held : null;
}

/** The currency an amount key is read in for a jurisdiction; nothing for any other key (MNE-001-325). */
function currencyIn(spec: PolicySpec | undefined, asked: string | null): Pick<EffectivePolicy, 'currency'> {
  if (spec?.denomination !== 'legal_currency') return {};
  return { currency: JURISDICTIONS[(asked ?? 'MX') as JurisdictionCode]?.legalCurrency ?? 'MXN' };
}

/** `getPolicy`, with the jurisdiction the read was for beside it. */
async function readPolicy(
  ctx: PolicyContext,
  key: string,
  client?: pg.PoolClient
): Promise<{ effective: EffectivePolicy; asked: string | null }> {
  const ejecutar = client
    ? <T extends pg.QueryResultRow>(sql: string, params: unknown[]) => client.query<T>(sql, params)
    : query;
  const r = await ejecutar<ResolutionRow>(
    // El alcance por entidad se ACOTA, no sólo se ordena.
    //
    // Antes era `WHERE tenant_id AND key ORDER BY entity_id IS NULL ASC`, y
    // ese orden hace ganar a cualquier fila con entity_id no nulo — sea de la
    // entidad que sea. Con dos entidades del mismo inquilino, una de ellas
    // recibía la política de la otra. No se notaba porque hasta hoy todo se
    // sembraba a nivel de inquilino (entity_id NULL) y ninguna política tenía
    // lector; al aparecer el primero, el defecto deja de ser teórico.
    //
    // La fila de la entidad gana sobre la del inquilino, que es lo que el
    // orden pretendía decir.
    //
    // ── ── ──
    //
    // J0.2 · LA JURISDICCIÓN SE ACOTA IGUAL QUE LA ENTIDAD, Y SE ORDENA
    // DESPUÉS DE ELLA.
    //
    // El WHERE deja pasar la fila universal (jurisdiction NULL) y la de la
    // jurisdicción preguntada, nada más. Sin jurisdicción en el contexto, $4
    // es NULL y `jurisdiction = NULL` no es cierto en SQL: quedan sólo las
    // universales, que es exactamente lo que hoy hay en la tabla —la 080 deja
    // la columna en NULL para toda fila anterior—. Por eso este añadido no
    // mueve ninguna respuesta existente.
    //
    // Y el ORDER BY mantiene la precedencia que ya funcionaba: la ENTIDAD
    // gana primero, y sólo dentro del mismo alcance decide la jurisdicción.
    // Al revés, una respuesta de inquilino marcada 'MX' le ganaría a la
    // respuesta específica de la entidad, que es la regresión que este tramo
    // tiene prohibido introducir.
    //
    // ── ── ──
    //
    // MNE-001-324 · THE JURISDICTION IS DERIVED HERE, IN THE SAME QUERY.
    //
    // No caller passed `ctx.jurisdiction`, so the link above never fired. The
    // outer SELECT now yields exactly one row: the asked jurisdiction (the
    // given one, else the entity's), with the chosen panel row beside it or
    // NULLs when the scope has none. The inner query is the one above with
    // `$4` replaced by that value.
    `SELECT a.asked_jurisdiction, p.*
       FROM (SELECT ${askedJurisdictionSql('$1', '$3', '$4')} AS asked_jurisdiction) a
       LEFT JOIN LATERAL (
         SELECT ${COLUMNS} FROM policy_decisions
          WHERE tenant_id = $1 AND key = $2
            AND (entity_id IS NULL OR entity_id = $3::uuid)
            AND (jurisdiction IS NULL OR jurisdiction = a.asked_jurisdiction)
          ORDER BY entity_id IS NULL ASC, jurisdiction IS NULL ASC
          LIMIT 1
       ) p ON true`,
    [ctx.tenantId, key, ctx.entityId ?? null, ctx.jurisdiction ?? null]
  );
  const { asked_jurisdiction: asked = null, ...found } = r.rows[0] ?? {};
  // The lateral yields NULL in every column when the scope has no row.
  const row = Object.values(found).some((v) => v !== null && v !== undefined)
    ? ({ ...found, asked_jurisdiction: asked } as PolicyRow)
    : undefined;
  const spec = getPolicySpec(key);

  if (row?.status === 'resolved' && row.resolved_value !== null && isAnswer(spec, currentOption(spec, row.resolved_value))) {
    // A retired option is read as the one that replaced it (decision review #1514).
    const stored = row.resolved_value;
    row.resolved_value = currentOption(spec, stored);
    validarDominio(spec, row.resolved_value);
    return { asked, effective: {
      key, value: row.resolved_value, defined: true,
      ...(row.resolved_value === stored ? {} : { retiredAnswer: stored }),
      question: policyWording(row).question,
      // The reviewer's note is STATE — what someone wrote when resolving — so
      // it stays on the row.
      rationale: row.resolution_notes,
      jurisdiction: row.jurisdiction,
      link: row.entity_id !== null ? 'entity' : row.jurisdiction !== null ? 'tenant_jurisdiction' : 'tenant',
      ...currencyIn(spec, asked),
    } };
  }
  // Nobody answered. A default the catalog declares for the jurisdiction wins
  // over the row's `default_value`, which is the universal default as it was
  // on the tenant's seed day; with no such declaration the fallback is the
  // one it always was, so a key without an override reads as before.
  const ofJurisdiction = asked ? spec?.jurisdictions?.[asked as JurisdictionCode]?.defaultValue : undefined;
  const fallback = defaultIn(key, row?.default_value, asked);
  if (fallback === null) {
    throw new Error(`Policy "${key}" does not exist in the catalog or in the database`);
  }
  // El respaldo también: `default_value` puede venir de un catálogo viejo y
  // `seedPolicies` no revisita la fila (ON CONFLICT DO NOTHING).
  validarDominio(spec, fallback);
  const wording = policyWording(
    row ?? { key, question: key, impact: '', options: [], default_rationale: null, asked_jurisdiction: asked }
  );
  // The row may hold what is no answer: the option the norm took away, reopened (`reopenPolicy`), or a text that never was one.
  const last = staleAnswer(spec, row?.resolved_value);
  return { asked, effective: {
    key, value: fallback, defined: false,
    ...(last !== null ? { retiredAnswer: last } : {}),
    question: wording.question,
    rationale: wording.defaultRationale,
    // The authority behind the value: the jurisdiction whose default
    // answered, else the row's (NULL for a universal row and for the catalog).
    jurisdiction: ofJurisdiction !== undefined ? asked : (row?.jurisdiction ?? null),
    link: ofJurisdiction !== undefined ? 'jurisdiction_default' : 'universal_default',
    ...currencyIn(spec, asked),
  } };
}

/** What one link of the cascade holds for a key, in one scope (MNE-001-325). */
export interface PolicyLinkState {
  link: PolicyLink;
  /**
   * A row link: `absent`, or the row's `pending`, `dismissed` or `resolved`.
   * A default link: `declared`, or `none` when the jurisdiction declares no
   * default. Either: `out_of_scope` when the scope has no such link (no
   * entity, or no jurisdiction).
   */
  state: 'out_of_scope' | 'absent' | PolicyRow['status'] | 'declared' | 'none';
  /** The answer of a resolved row, or the value of a declared default. */
  value: string | null;
}

/** `pending explain <key>`: where the value of a key comes from, in one scope. */
export interface PolicyExplanation {
  key: string;
  /** The jurisdiction the key was read for: the given one, else the entity's; NULL for a tenant read. */
  jurisdiction: string | null;
  /** false = the key is not seeded, listed or asked in that jurisdiction (`policyAppliesIn`). */
  applies: boolean;
  /** What `getPolicy` returns: the value, and the link that decided it. */
  effective: EffectivePolicy;
  /** The five links, from the particular to the general. */
  links: PolicyLinkState[];
  /**
   * The row that comes first holds no answer, and an answer below it does
   * not count: `getPolicy` reads the most specific row only, and a pending
   * or dismissed row falls to the defaults (T6 · #93: an entity's copy keeps
   * the state it copied).
   */
  shadowed: { by: PolicyLink; answer: PolicyLink } | null;
}

/**
 * THE CASCADE OF ONE KEY, LINK BY LINK (MNE-001-325, docs/jurisdicciones.md
 * §3.3). What decides is `getPolicy` itself, not a second reading of the
 * rules: this only lays out what each link holds beside it. Two queries, in
 * parallel: `getPolicy`'s and one for the rows of the scope.
 */
export async function explainPolicy(ctx: PolicyContext, key: string): Promise<PolicyExplanation> {
  type Found = { asked_jurisdiction: string | null } & Partial<
    Pick<PolicyRow, 'entity_id' | 'jurisdiction' | 'status' | 'resolved_value' | 'default_value'>
  >;
  const [effective, r] = await Promise.all([
    getPolicy(ctx, key),
    query<Found>(
      `SELECT a.asked_jurisdiction, p.entity_id, p.jurisdiction, p.status, p.resolved_value, p.default_value
         FROM (SELECT ${askedJurisdictionSql('$1', '$3', '$4')} AS asked_jurisdiction) a
         LEFT JOIN policy_decisions p
           ON p.tenant_id = $1 AND p.key = $2
          AND (p.entity_id IS NULL OR p.entity_id = $3::uuid)
          AND (p.jurisdiction IS NULL OR p.jurisdiction = a.asked_jurisdiction)
        ORDER BY p.entity_id IS NULL ASC, p.jurisdiction IS NULL ASC`,
      [ctx.tenantId, key, ctx.entityId ?? null, ctx.jurisdiction ?? null]
    ),
  ]);
  const asked = (r.rows[0]?.asked_jurisdiction ?? null) as JurisdictionCode | null;
  const spec = getPolicySpec(key);
  // The rows come most specific first, as `getPolicy` orders them; the first
  // of each link is the one that link would answer with.
  const rows = r.rows.filter((x) => x.status);
  const linkOf = (x: Found): PolicyLink =>
    x.entity_id ? 'entity' : x.jurisdiction ? 'tenant_jurisdiction' : 'tenant';
  const rowLink = (link: PolicyLink, inScope: boolean): PolicyLinkState => {
    const row = rows.find((x) => linkOf(x) === link);
    if (!inScope) return { link, state: 'out_of_scope', value: null };
    if (!row?.status) return { link, state: 'absent', value: null };
    return { link, state: row.status, value: row.status === 'resolved' ? (row.resolved_value ?? null) : null };
  };
  const declared = asked ? spec?.jurisdictions?.[asked]?.defaultValue : undefined;
  const links: PolicyLinkState[] = [
    rowLink('entity', !!ctx.entityId),
    rowLink('tenant_jurisdiction', asked !== null),
    rowLink('tenant', true),
    asked === null
      ? { link: 'jurisdiction_default', state: 'out_of_scope', value: null }
      : { link: 'jurisdiction_default', state: declared ? 'declared' : 'none', value: declared ?? null },
    {
      link: 'universal_default',
      state: 'declared',
      value: rows[0]?.default_value ?? spec?.defaultValue ?? null,
    },
  ];
  const first = rows[0];
  const below = rows.find((x) => x !== first && x.status === 'resolved' && x.resolved_value !== null);
  return {
    key,
    jurisdiction: asked,
    applies: spec ? policyAppliesIn(spec, asked) : true,
    effective,
    links,
    shadowed: first && first.status !== 'resolved' && below ? { by: linkOf(first), answer: linkOf(below) } : null,
  };
}

/**
 * LA COTA DE FORMA, EN LA ESCRITURA Y EN LA LECTURA (T6 · #93).
 *
 * Las dos, y no una, por tres razones medidas:
 *
 *  · La guarda de escritura sólo ve respuestas NUEVAS. `resolvePolicy` toca
 *    filas en `pending`; las que ya están resueltas con un valor imposible
 *    siguen ahí, y el ×100 vuelve por ellas.
 *  · Hay valores que nunca cruzan `resolvePolicy`: el `default_value` sembrado
 *    desde un catálogo viejo, que `seedPolicies` no revisita (`ON CONFLICT DO
 *    NOTHING`) y que `getPolicy` sirve por delante del catálogo; y las pruebas
 *    de integración que escriben `policy_decisions` por SQL crudo.
 *  · Y sólo la de escritura detiene la errata EN EL TECLADO, antes de quedar
 *    archivada bajo el sello «tu despacho decidió esto». Sin ella,
 *    `pending define dias_aguinaldo 5` sigue imprimiendo «✔» y el fallo
 *    aparece dos semanas después, el día que alguien causa baja.
 *
 * NO ciega al panel: `listPolicies` y la herramienta del agente leen por SQL
 * crudo, no por aquí, así que una fila fuera de dominio se sigue VIENDO. Lo
 * único que se le niega es convertirse en un importe.
 *
 * Y no valida vocabularios, sólo números. Hay conducta en el árbol que depende
 * de poder escribir un valor fuera del catálogo a propósito —una prueba de
 * provisiones escribe uno inválido y exige que reviente el MOTOR, no la
 * escritura—, y un lector de la DIOT acepta un código que el catálogo no
 * ofrece. El valor libre era deliberado; lo que no puede ser libre es la
 * UNIDAD de un número del que sale dinero.
 */
export function validarDominio(spec: PolicySpec | undefined, valor: string): void {
  const d = spec?.dominio;
  if (!d || !spec) return;
  const k = spec.key;
  const crudo = valor.trim();
  const notANumber = (): ValidationError =>
    new ValidationError(
      { key: 'error.VALIDATION_ERROR.policy.not_a_number', params: { policy: k, unit: d.unidad, value: valor } },
      'value'
    );
  let n: Decimal;
  try {
    n = new Decimal(crudo);
  } catch {
    throw notANumber();
  }
  if (!n.isFinite()) {
    throw notANumber();
  }
  if (d.decimales !== undefined && n.decimalPlaces() > d.decimales) {
    throw new ValidationError(
      {
        key: 'error.VALIDATION_ERROR.policy.too_many_decimals',
        params: { policy: k, allowed: String(d.decimales), value: valor, given: String(n.decimalPlaces()) },
      },
      'value'
    );
  }
  if (d.min !== undefined && n.lessThan(d.min)) {
    throw new ValidationError(
      { key: 'error.VALIDATION_ERROR.policy.below_min', params: { policy: k, min: d.min, value: valor } },
      'value'
    );
  }
  if (d.max !== undefined && n.greaterThan(d.max)) {
    throw new ValidationError(
      {
        key: 'error.VALIDATION_ERROR.policy.above_max',
        params: { policy: k, max: d.max, value: valor, explained: d.porQueElTope ? 'yes' : 'no' },
        lists: { why: { join: '', items: d.porQueElTope ? [d.porQueElTope] : [] } },
      },
      'value'
    );
  }
}

/**
 * EL PISO DE LA LEY, CON LA FECHA DEL HECHO (T6 · #93).
 *
 * Va aquí y no dentro de `getPolicy` por una razón que no es de estilo: el
 * piso TIENE VIGENCIA, y `getPolicy` no sabe de qué fecha es el hecho. Un
 * recálculo de una baja de 2019 contra el mínimo de hoy es otra cifra, y
 * contestar esa pregunta es justamente para lo que existe `legal_parameters`.
 * Por eso el llamador pasa la fecha, y por eso esto ENVUELVE el valor en vez
 * de adosarse: el número no puede llegar a la aritmética sin pasar por aquí.
 *
 * El techo es nuestro y vive en el catálogo (`PolicyDomain.max`); el piso es
 * de la ley y vive en la tabla de la ley. No se mezclan.
 */
export async function exigirPisoLegal(key: string, valor: string, enFecha: string): Promise<string> {
  const spec = getPolicySpec(key);
  const piso = spec?.pisoLegal;
  if (!piso) return valor;

  const enLey = await legalParameterAt(piso.jurisdiccion, piso.key, enFecha);
  if (enLey.value === null) return valor; // derogada: la ley terminó y no hay sustituta.

  const declarado = new Decimal(valor.trim());
  const minimo = new Decimal(enLey.value);
  if (declarado.lessThan(minimo)) {
    throw new ValidationError(
      {
        key: 'error.VALIDATION_ERROR.policy.below_legal_floor',
        params: { policy: key, value: valor, floor: enLey.value, date: enFecha, note: (enLey.sourceNote ?? '').trim() },
      },
      'value'
    );
  }
  return valor;
}

/** Numeric shortcut for policies that are amounts or quantities. */
export async function getPolicyNumber(ctx: PolicyContext, key: string): Promise<number> {
  return (await getPolicyAmount(ctx, key)).amount;
}

/**
 * MNE-001-325: `getPolicyNumber` with the currency the amount is read in, the
 * legal currency of the entity's fiscal jurisdiction (MXN for a key that is
 * not denominated). Still one query.
 */
export async function getPolicyAmount(
  ctx: PolicyContext,
  key: string
): Promise<{ amount: number; currency: 'MXN' | 'USD' }> {
  const { effective: p, asked } = await readPolicy(ctx, key);
  return { amount: numberOrDefault(p.value, key, asked), currency: p.currency ?? 'MXN' };
}

function numberOrDefault(value: string | null | undefined, key: string, asked: string | null): number {
  // `Number('')`, `Number('  ')` y `Number(null)` valen 0, y `Number.isFinite(0)`
  // es true: sin este recorte, un valor en blanco se leía como CERO en vez de
  // caer al default declarado. La escritura ya no admite blancos, pero una
  // fila anterior a esa guarda sigue en la base, así que el cinturón se queda.
  const crudo = (value ?? '').trim();
  const n = crudo === '' ? Number.NaN : Number(crudo);
  if (!Number.isFinite(n)) {
    // MNE-001-325: the default of the jurisdiction the read was for.
    return Number(defaultIn(key, null, asked) ?? 0);
  }
  return n;
}

// THE WRITERS NAME ONE SCOPE, AND THE READERS READ IT (MNE-001-324).
//
// J0.2 left an asymmetry declared here: `getPolicy` read the jurisdiction as
// part of a decision's identity and the writers did not, so the day a
// country answer existed `getPolicy` would read it and `resolvePolicy` would
// write over the universal row. Migration 350 lets that answer exist, and
// the three writers below now act on exactly one scope:
//
//   · with an entity: that entity's own rows (the jurisdiction is not part
//     of an entity's scope: an entity has one, and its row is already the
//     most specific link);
//   · with a jurisdiction and no entity: the tenant row of that jurisdiction;
//   · with neither: the universal tenant row, and no row of a jurisdiction.
//
// `AND (entity_id IS NOT NULL OR jurisdiction IS NOT DISTINCT FROM $n)` says
// the last two: an entity write is bounded by `entity_id` already, and a
// tenant write takes the jurisdiction it names, NULL for the universal row.
export async function resolvePolicy(
  ctx: PolicyContext,
  key: string,
  value: string,
  resolvedBy: string,
  notes?: string
): Promise<string[]> {
  if (isRetiredPolicy(key)) {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.policy.retired', params: { policy: key } }, 'key');
  }
  const spec = getPolicySpec(key);
  // A retired option is filed as the one that replaced it (decision review #1514), or refused with its norm.
  value = filedOption(spec, value);

  // UNA RESPUESTA EN BLANCO NO ES UNA RESPUESTA, y hasta hoy sí lo era.
  //
  // La ruta interactiva de `pending define` recorta y cancela con vacío; la
  // ruta por ARGUMENTO (`pending define <key> "   "`) no hacía ninguna de las
  // dos, y aquí tampoco se miraba. La fila entraba como `resolved` con
  // resolved_value en blanco, y a partir de ahí el sistema la presentaba al
  // agente bajo el sello «tu despacho decidió esto, síguelo».
  //
  // El daño no era cosmético: `getPolicyNumber` hacía Number('   \n  ') === 0
  // y Number.isFinite(0) es true, así que el respaldo al default declarado
  // NUNCA se disparaba y el umbral de capitalización del motor quedaba en
  // CERO — «capitalízalo todo», en silencio, sobre cada compra del cliente.
  // Se corta en el sitio donde entra, que es el único que cubre a los dos
  // llamadores (pending define y el asistente del alta).
  if (value.trim() === '') {
    throw new ValidationError({ key: 'error.VALIDATION_ERROR.policy.blank', params: { policy: key } }, 'value');
  }

  // Y una respuesta fuera de dominio tampoco es una respuesta. Va AQUÍ,
  // pegada a la del blanco y antes de todo lo demás, porque las dos dicen lo
  // mismo: el valor no puede convertirse en un importe. Ésta es la mitad que
  // detiene la errata en el teclado; la de `getPolicy` es la que cubre lo que
  // ya está escrito.
  validarDominio(spec, value);
  // CONTRACT (MNE-001-1307): where the norm closed the list, a text that is not an option is refused, not filed with a note.
  if (!isAnswer(spec, value)) {
    throw new ValidationError({
      key: 'error.VALIDATION_ERROR.policy.not_an_option',
      params: { policy: key, value, options: (closedOptions(spec) ?? []).join(' | ') },
    }, 'value');
  }
  // The zone is refused here too (#242), so a misspelt one never gets filed
  // as the firm's answer; `todayFor` refuses it again on read.
  if (key === TIME_ZONE_POLICY_KEY) assertTimeZone(value);
  // MNE-001-1204 (#1464): LIFO is refused by key, citing NIF C-4 and IAS 2 (or
  // naming release 1.2 on US GAAP books), and a formula the engine does not
  // cost by is not filed. Here for the reason of the evidence gate below: two
  // callers. Loaded lazily because that module reads the panel through this one.
  if (key === 'inventory_cost_formula') {
    const { assertInventoryCostFormula, booksOfScope } = await import('../inventory/cost-formula.js');
    assertInventoryCostFormula(value, await booksOfScope(ctx));
  }
  // A vacation schedule carries its days after a colon, and a firm table row
  // below LFT art. 76 is refused before it is filed (decision review #1509).
  const vacationSchedule = key === 'vacation_days_schedule';
  if (vacationSchedule) parseVacationDaysSchedule(value);

  // A4 · LA COMPUERTA DE LA EVIDENCIA: encender el auto-posteo exige el
  // historial de sombra que el piso manda (días, acuerdo y veredictos
  // decididos por un humano). Va AQUÍ y no en el CLI porque resolvePolicy
  // tiene dos llamadores (pending define y el wizard de init): un guard solo
  // en uno dejaría al otro como puerta trasera. reopen→resolve vuelve a
  // pasar por aquí, así que el ciclo shadow→on también queda cubierto.
  //
  // T6 · #93: the evidence is an ENTITY's, so switching on is too. A tenant
  // row governs every entity, and there is no evidence that belongs to the
  // tenant: measuring it as the sum of its entities is how the history of the
  // busy company switched on one created yesterday.
  if (key === 'ingest_auto_post' && value === 'on') {
    if (!ctx.entityId) {
      throw new ValidationError(
        "Auto-posting is switched on per entity: the shadow evidence belongs to one company, and a " +
          "tenant-wide 'on' would lend it to all of them. Use: mnemosine pending define " +
          'ingest_auto_post on --entity <entity>',
        'value'
      );
    }
    const c = await concordanciaSombra({ tenantId: ctx.tenantId, entityId: ctx.entityId });
    const acuerdo = c.tasa_acuerdo === null ? 0 : Number(c.tasa_acuerdo);
    if (
      c.dias_con_veredictos < FLOOR_SOMBRA_DIAS ||
      c.decididos < FLOOR_SOMBRA_VEREDICTOS ||
      acuerdo < FLOOR_SOMBRA_ACUERDO
    ) {
      throw new ValidationError({
        key: 'error.VALIDATION_ERROR.policy.shadow_evidence',
        params: {
          days: String(FLOOR_SOMBRA_DIAS),
          daysSeen: String(c.dias_con_veredictos),
          verdicts: String(FLOOR_SOMBRA_VEREDICTOS),
          verdictsSeen: String(c.decididos),
          agreement: String(FLOOR_SOMBRA_ACUERDO),
          agreementSeen: c.tasa_acuerdo ?? '—',
        },
      });
    }
  }

  // MNE-001-112 · #305: a key the closing revaluation reads does not change
  // under a live revaluation. Here, for the reason of the evidence gate: two
  // callers. Answering with the value already in force is not a change.
  // Loaded lazily because that module reads the panel through this one.
  if (FX_REVALUATION_POLICY_KEYS.has(key) && (await getPolicy(ctx, key)).value !== value) {
    const { assertNoLiveRevaluation } = await import('../accounting/fx-revaluation.js');
    await assertNoLiveRevaluation(ctx, key);
  }

  // A free-form value is accepted (catalogs don't cover everything), but a
  // note is added when it is not among the options so it doesn't go unnoticed.
  const known = vacationSchedule || (spec?.options.some((o) => o.value === value) ?? true);
  const finalNotes = known ? notes ?? null : `${notes ?? ''} [value outside the catalog]`.trim();

  // A7 · LA DECISIÓN SE ESCRIBE EN EL MISMO ALCANCE QUE SE MIDIÓ.
  //
  // El UPDATE no acotaba por entidad: resolvía CUALQUIER fila pendiente del
  // inquilino con esa clave. Con la compuerta de evidencia justo encima
  // —que sí mide por entidad— eso producía el defecto que el plan nombra en
  // su pilar 6: siete días de sombra en UNA entidad encendían el auto-posteo
  // de todas las demás, porque la fila que acababa en 'resolved' podía ser la
  // del inquilino (entity_id NULL, que gobierna a todos) o la de otra
  // entidad. La evidencia y la decisión tienen que ser el mismo alcance, o la
  // evidencia no autoriza lo que se enciende.
  //
  // IS NOT DISTINCT FROM: `entity_id = NULL` nunca casa en SQL, y el alcance
  // de inquilino es exactamente entity_id NULL.
  await ownRow(ctx, key);
  const r = await query(
    `UPDATE policy_decisions
     SET status = 'resolved', resolved_value = $1, resolved_by = $2,
         resolved_at = NOW(), resolution_notes = $3, updated_at = NOW()
     WHERE tenant_id = $4 AND key = $5 AND status = 'pending'
       AND entity_id IS NOT DISTINCT FROM $6::uuid
       AND (entity_id IS NOT NULL OR jurisdiction IS NOT DISTINCT FROM $7)`,
    [value, resolvedBy, finalNotes, ctx.tenantId, key, ctx.entityId ?? null, ctx.jurisdiction ?? null]
  );
  if (r.rowCount === 0) {
    throw new Error(
      `There is no pending decision with key "${key}" in ${scopeName(ctx)}. ` +
        'A decision is resolved in the SAME scope its evidence was measured.'
    );
  }

  // MNE-001-147 (#309): under withholding_accounts_existing = "repoint",
  // setting either withholding key repoints the entities it governs. Here and
  // not in the CLI for the reason of the evidence gate above: two callers.
  // Loaded lazily because that module reads the panel through this one.
  if (key === 'withholding_accounts_layout' || key === 'withholding_accounts_existing') {
    const { followWithholdingPolicy } = await import('../accounting/withholding-accounts.js');
    return followWithholdingPolicy(ctx, resolvedBy);
  }
  return [];
}

export async function dismissPolicy(
  ctx: PolicyContext,
  key: string,
  dismissedBy: string,
  notes?: string
): Promise<void> {
  // Same scope rule as `resolvePolicy`: with an entity, only its own row.
  await ownRow(ctx, key);
  const r = await query(
    `UPDATE policy_decisions
     SET status = 'dismissed', resolved_by = $1, resolved_at = NOW(),
         resolution_notes = $2, updated_at = NOW()
     WHERE tenant_id = $3 AND key = $4 AND status = 'pending'
       AND entity_id IS NOT DISTINCT FROM $5::uuid
       AND (entity_id IS NOT NULL OR jurisdiction IS NOT DISTINCT FROM $6)`,
    [dismissedBy, notes ?? null, ctx.tenantId, key, ctx.entityId ?? null, ctx.jurisdiction ?? null]
  );
  if (r.rowCount === 0) {
    throw new Error(`There is no pending decision with key "${key}" in ${scopeName(ctx)}`);
  }
}

/**
 * Reopens an already-resolved decision (the policy changed).
 *
 * With an entity, only that entity's row reopens — including an answer it
 * had only inherited from the tenant: the copy is reopened and the tenant
 * row keeps governing the others.
 *
 * An answer the norm took away (`retiredOptions` with a `refusal`), or a text
 * that never was an option of that key, stays on the row, pending: what was
 * posted under it does not change because the question opens again, and its
 * reader needs to know it until a person answers (MNE-001-1307).
 */
export async function reopenPolicy(ctx: PolicyContext, key: string): Promise<void> {
  await ownRow(ctx, key);
  // Reopening drops the firm's answer back to the default, which is a change
  // too (MNE-001-112): the same transition rule as `resolvePolicy`.
  if (FX_REVALUATION_POLICY_KEYS.has(key)) {
    const { assertNoLiveRevaluation } = await import('../accounting/fx-revaluation.js');
    await assertNoLiveRevaluation(ctx, key);
  }
  const r = await query(
    `UPDATE policy_decisions
     SET status = 'pending', resolved_by = NULL,
         resolved_value = CASE WHEN resolved_value <> ALL($5::text[]) THEN resolved_value END,
         resolved_at = NULL, updated_at = NOW()
     WHERE tenant_id = $1 AND key = $2 AND status != 'pending'
       AND entity_id IS NOT DISTINCT FROM $3::uuid
       AND (entity_id IS NOT NULL OR jurisdiction IS NOT DISTINCT FROM $4)`,
    // Null for a key whose list is open: the comparison is then null, and nothing is kept.
    [ctx.tenantId, key, ctx.entityId ?? null, ctx.jurisdiction ?? null, closedOptions(getPolicySpec(key))]
  );
  if (r.rowCount === 0) {
    throw new Error(`Decision "${key}" is already pending or does not exist in ${scopeName(ctx)}`);
  }
}

function scopeName(ctx: PolicyContext): string {
  if (ctx.entityId) return `this entity (${ctx.entityId})`;
  return ctx.jurisdiction
    ? `the tenant scope of jurisdiction ${ctx.jurisdiction}`
    : 'the universal tenant scope (entity_id and jurisdiction NULL)';
}

export { POLICY_CATALOG, getPolicySpec } from './pending-catalog.js';
export type { PolicySpec } from './pending-catalog.js';
