import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Command } from 'commander';
import { resolveEntity, listEntities, type AgentContext } from '../../ai/context.js';
import { normalizeLocale, type EntityLocale } from '../../i18n/locale.js';
import { entityLocaleOf, entityRungOf } from '../../services/jurisdiction/jurisdiction.js';
import { ExitCode } from './exit.js';
import { CliError } from './cli-error.js';
import { asInternal, isInternal } from './error-envelope.js';

// ============================================================
// ACTIVE ENTITY CONTEXT
// A firm runs many client companies. Without a current-entity
// mechanism every single command needs --entity, which is both
// the biggest ergonomic cost in the CLI and a real hazard: the
// flag most often typed is the flag most often typed wrong.
//
// Precedence, one rule for the whole CLI:
//   1. --entity <id|name>        explicit beats everything
//   2. MNEMOSINE_ENTITY          for CI and scripts
//   3. the stored active entity  set by `entity use`
//   4. the only entity there is  convenience for single-tenant setups
//
// The store is USER state, not project configuration: it lives in
// ~/.mnemosine/state.json and never in mnemosine.config.json,
// which is project-scoped and may be committed. Which company a
// bookkeeper is looking at right now is not a fact about the repo.
//
// Un pin que ya no resuelve no borra la selección ni sigue de
// largo: falla UNA vez, con el remedio de su causa (conexión →
// doctor; entidad → entity use), y conserva el pin intacto.
//
// THE ENTITY'S LANGUAGE, CACHED NEXT TO THE PIN (#655). Help is printed
// before there is a database to ask, so the language of the entity in
// context is remembered here: of the pinned one, or of the only one when
// nothing is pinned. It is a cursor too: refreshed when a command resolves
// that entity, dropped when it no longer resolves, ignored when unreadable.
// ============================================================

/** The language of one entity, as last read from the database. */
interface CachedEntityLanguage {
  entityId: string;
  entityName: string;
  tag: string;
}

interface CliState {
  entityId?: string;
  entityName?: string;
  entityLanguage?: CachedEntityLanguage;
}

function readCachedLanguage(raw: unknown): CachedEntityLanguage | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const { entityId, entityName, tag } = raw as Partial<Record<keyof CachedEntityLanguage, unknown>>;
  if (typeof entityId !== 'string' || typeof entityName !== 'string' || typeof tag !== 'string') return undefined;
  return normalizeLocale(tag) === null ? undefined : { entityId, entityName, tag };
}

export function statePath(home = os.homedir()): string {
  return path.join(home, '.mnemosine', 'state.json');
}

export function readState(home = os.homedir()): CliState {
  const file = statePath(home);
  try {
    if (!fs.existsSync(file)) return {};
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf-8'));
    if (!parsed || typeof parsed !== 'object') return {};
    const { entityId, entityName, entityLanguage } = parsed as CliState;
    return {
      entityId: typeof entityId === 'string' ? entityId : undefined,
      entityName: typeof entityName === 'string' ? entityName : undefined,
      entityLanguage: readCachedLanguage(entityLanguage),
    };
  } catch {
    // A corrupt state file is a cursor, not data: ignore it rather than
    // blocking every command until the user finds and deletes it.
    return {};
  }
}

export function writeState(patch: CliState, home = os.homedir()): string {
  const file = statePath(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const next = { ...readState(home), ...patch };
  fs.writeFileSync(file, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  return file;
}

export function clearActiveEntity(home = os.homedir()): void {
  const state = readState(home);
  delete state.entityId;
  delete state.entityName;
  delete state.entityLanguage;
  const file = statePath(home);
  if (fs.existsSync(file)) {
    fs.writeFileSync(file, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  }
}

/**
 * Rung 4 of the CLI's language without a database: the pinned entity's, or the
 * only entity's when none is pinned. `null` when nothing is cached, or when what
 * is cached belongs to an entity other than the pinned one.
 */
export function cachedEntityLocale(home = os.homedir()): EntityLocale | null {
  const { entityId, entityLanguage: cached } = readState(home);
  if (!cached || (entityId !== undefined && entityId !== cached.entityId)) return null;
  return { tag: cached.tag, label: cached.entityName };
}

type SpokenEntity = Pick<AgentContext, 'entityId' | 'entityName' | 'country' | 'language'>;

function languageToCache(entity: SpokenEntity): CachedEntityLanguage {
  return { entityId: entity.entityId, entityName: entity.entityName, tag: entityLocaleOf(entity).tag };
}

/**
 * Remember the entity's language when it is the one later commands start from:
 * the pinned entity or, with none pinned, the only one (`only`) or the one
 * already cached. Writes nothing when nothing changed, and never fails the
 * command: a home that cannot be written costs one help screen in the wrong
 * language.
 */
export function refreshEntityLanguage(entity: SpokenEntity, only = false, home = os.homedir()): void {
  const { entityId: pinned, entityLanguage: cached } = readState(home);
  const startsFrom = pinned ?? (only ? entity.entityId : cached?.entityId);
  if (startsFrom !== entity.entityId) return;
  const next = languageToCache(entity);
  if (cached?.entityId === next.entityId && cached.entityName === next.entityName && cached.tag === next.tag) return;
  writeCachedLanguage(next, home);
}

function writeCachedLanguage(entityLanguage: CachedEntityLanguage | undefined, home: string): void {
  try {
    writeState({ entityLanguage }, home);
  } catch {
    // See `refreshEntityLanguage`: a cursor is not worth failing a command.
  }
}

/** Forget the cached language and keep the pin: its entity no longer resolves. */
function dropEntityLanguage(home: string): void {
  if (readState(home).entityLanguage) writeCachedLanguage(undefined, home);
}

/**
 * How this process decides its language again once it knows its entity. Only the
 * binary sets it (`mnemosine.ts`, under `require.main`): a test or a script that
 * imports a command neither changes its language nor writes the person's state.
 */
let decideAgain: ((entity: EntityLocale) => void) | null = null;
let decided = false;

export function followEntityLanguage(decide: ((entity: EntityLocale) => void) | null): void {
  decideAgain = decide;
  decided = false;
}

/** The entity just resolved speaks, once per process, before the command prints its own lines. */
function followResolved(resolution: EntityResolution, home: string): EntityResolution {
  if (decideAgain === null) return resolution;
  refreshEntityLanguage(resolution.ctx, resolution.source === 'only', home);
  if (!decided) {
    decided = true;
    decideAgain(entityRungOf(resolution.ctx));
  }
  return resolution;
}

/**
 * After `entity create` and `init`: with nothing pinned, the new entity is what
 * the next run starts from if it is the only one; if it is not, no entity is.
 * The entity is already created, so a failure here is not the command's.
 */
export async function followCreatedEntity(entityId: string, home = os.homedir()): Promise<void> {
  if (decideAgain === null || readState(home).entityId !== undefined) return;
  try {
    const active = await listEntities();
    const [only] = active;
    if (active.length !== 1 || only.id !== entityId) return dropEntityLanguage(home);
    refreshEntityLanguage(
      { entityId, entityName: only.name, country: only.incorporation_country, language: only.language },
      true,
      home
    );
  } catch {
    dropEntityLanguage(home);
  }
}

export interface EntityResolution {
  ctx: AgentContext;
  /** Where the choice came from, so a command can say so when it matters. */
  source: 'flag' | 'env' | 'stored' | 'only';
}

// Códigos de red de Node y clases de pg que significan «no hay base», no «no
// hay entidad»: 08* (fallo de conexión), 57P0* (el servidor se fue), 28*
// (autenticación: el «role postgres does not exist» del primer día) y 3D000
// (la base nombrada no existe).
const CODIGOS_DE_CONEXION = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'ETIMEDOUT', 'EHOSTUNREACH', 'EPIPE', 'EAI_AGAIN',
  '08000', '08001', '08003', '08004', '08006', '08P01',
  '57P01', '57P02', '57P03',
  '28000', '28P01',
  '3D000',
]);

/**
 * Con la base caída y con la entidad archivada este módulo veía el mismo
 * catch, y el remedio correcto es opuesto: `entity use` NECESITA la base, así
 * que sugerirlo ante una conexión caída manda al usuario a otro fallo igual.
 * Clasifica por el código del error (pg y la capa de red los traen) y, como
 * red de seguridad, por las firmas de texto que esos errores acarrean.
 */
export function esFalloDeConexion(err: unknown): boolean {
  const codigo = (err as { code?: unknown } | null)?.code;
  if (typeof codigo === 'string' && CODIGOS_DE_CONEXION.has(codigo)) return true;
  const mensaje = err instanceof Error ? err.message : String(err);
  return /conexi|connect|econn|timed?\s?out|terminat|tunnel|\bssl\b|socket|password authentication|role "?[^"\s]+"? does not exist|database .* does not exist|starting up|shutting down/i.test(
    mensaje
  );
}

/**
 * Resolves the entity a command should operate on, under the single
 * precedence rule. In the binary, the language of the command's own lines is
 * decided again here, with that entity as rung 4 (#655). `warn` sigue aceptándose por compatibilidad con todas las
 * hojas que lo pasan, pero hoy no emite nada: el fallo del pin dejó de ser un
 * aviso-y-sigue (que duplicaba el error) y ahora lanza una sola vez con el
 * remedio de su causa.
 */
export async function resolveActiveEntity(
  opts: { entity?: string } = {},
  deps: { home?: string; warn?: (message: string) => void } = {}
): Promise<EntityResolution> {
  const home = deps.home ?? os.homedir();

  if (opts.entity) return followResolved({ ctx: await resolveEntity(opts.entity), source: 'flag' }, home);

  const fromEnv = process.env.MNEMOSINE_ENTITY?.trim();
  if (fromEnv) return followResolved({ ctx: await resolveEntity(fromEnv), source: 'env' }, home);

  const stored = readState(home).entityId;
  if (stored) {
    try {
      return followResolved({ ctx: await resolveEntity(stored), source: 'stored' }, home);
    } catch (err) {
      // NEVER clear the pin here. This catch fires for "the entity was
      // archived", but it fires just as readily on a dropped connection or on
      // a query that ran before the tenant context was entered — and one
      // mistimed command must not destroy the bookkeeper's selection. A stale
      // pin is an annoyance the user can fix in one command; a silently
      // deleted one is state they cannot get back.
      //
      // Y aquí se TERMINA: antes esta rama avisaba y seguía a resolveEntity(),
      // que con la base caída fallaba con el MISMO error — el usuario lo leía
      // dos veces y encima con el remedio de la otra causa. Cada causa lanza
      // una vez, con su remedio, y el pin queda intacto.
      const detalle = err instanceof Error ? err.message : String(err);
      if (esFalloDeConexion(err)) {
        // I7 · Tres renglones y tres claves. La sangría del remedio —«  → »—
        // se queda AQUÍ y no entra al catálogo: es maquetación, y meterla en la
        // cadena traducida obligaría a traducir el margen. Ver `KeyedLine` en
        // `kernel/exit.ts`.
        throw causedBy(err, new CliError(
          {
            key: 'cli.entity.database_unreachable',
            params: { entity: stored, detail: detalle },
            lines: [
              { key: 'cli.entity.database_unreachable_remedy', prefix: '  → ' },
              { key: 'cli.entity.pin_was_kept' },
            ],
          },
          ExitCode.FAILURE
        ));
      }
      // The pin stays, but its language is not trusted past a failed resolution.
      if (decideAgain !== null) dropEntityLanguage(home);
      throw causedBy(err, new CliError(
        {
          key: 'cli.entity.pinned_unresolved',
          params: { entity: stored, detail: detalle },
          lines: [
            { key: 'cli.entity.pinned_unresolved_remedy', prefix: '  → ' },
            { key: 'cli.entity.pin_was_kept' },
          ],
        },
        ExitCode.NOT_FOUND
      ));
    }
  }

  // Falls back to resolveEntity's own single-entity rule, whose errors
  // already list the candidates when there is more than one.
  try {
    return followResolved({ ctx: await resolveEntity(), source: 'only' }, home);
  } catch (err) {
    if (decideAgain !== null && !esFalloDeConexion(err)) dropEntityLanguage(home);
    throw err;
  }
}

/**
 * The entity of a root leaf that was only text before it took the output
 * options: `drafts`, `sessions`, `compact` and `prompt-size` (MNE-001-699).
 *
 * CONTRACT: with an output option it is the one every other list reads, under
 * the single precedence rule, so that `drafts --json` and `draft list --all
 * --json` answer about the same company. With none the leaf keeps its text of
 * before, and the rule of before: `--entity`, or the only entity there is.
 *
 * A failure of the database while the pinned one is looked up is not a stale
 * selection: it leaves as it does with no entity pinned, and as it left before
 * these leaves read the pin, with no text of the driver in the JSON envelope.
 */
export async function entityOfOutput(opts: { entity?: string }, cmd: Command): Promise<AgentContext> {
  if (!typedOutputOption(cmd)) return resolveEntity(opts.entity);
  try {
    return (await resolveActiveEntity(opts)).ctx;
  } catch (err) {
    const cause = err instanceof CliError ? err.cause : undefined;
    // CONTRACT: whatever the driver says, with a code or with text alone, the envelope tells an internal error.
    throw cause !== undefined && (isInternal(cause) || esFalloDeConexion(cause)) ? asInternal(cause) : err;
  }
}

/** The refusal that is told, with the error it was made from: a caller may have to tell the two apart. */
const causedBy = (cause: unknown, refusal: CliError): CliError => Object.assign(refusal, { cause });

const OUTPUT_OPTIONS = ['format', 'json', 'output', 'fields', 'quiet'];

/**
 * Whether the person asked for a form of output. Not the opposite of
 * `legible`: `--format table` typed prints the text, and says which company as
 * much as `--json` does.
 */
export function typedOutputOption(cmd: Command): boolean {
  return OUTPUT_OPTIONS.some((name) => !['default', undefined].includes(cmd.getOptionValueSource(name)));
}

/** `entity use <id|name>`: pin the entity for subsequent commands. */
export async function useEntity(
  idOrName: string,
  home = os.homedir()
): Promise<{ ctx: AgentContext; file: string }> {
  const ctx = await resolveEntity(idOrName);
  const file = writeState(
    { entityId: ctx.entityId, entityName: ctx.entityName, entityLanguage: languageToCache(ctx) },
    home
  );
  return { ctx, file };
}

/**
 * Guard for commands that must not guess. Unlike resolveActiveEntity it
 * refuses the "only entity" fallback, so a destructive command in a
 * multi-entity firm always names its target explicitly.
 */
export async function requireExplicitEntity(
  opts: { entity?: string } = {},
  deps: { home?: string; warn?: (message: string) => void } = {}
): Promise<AgentContext> {
  const resolution = await resolveActiveEntity(opts, deps);
  if (resolution.source === 'only') {
    const all = await listEntities();
    if (all.length > 1) {
      throw new CliError({ key: 'cli.entity.must_be_named' }, ExitCode.USAGE);
    }
  }
  return resolution.ctx;
}
