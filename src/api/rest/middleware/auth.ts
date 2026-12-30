import { Request, Response, NextFunction, RequestHandler } from 'express';
import jwt from 'jsonwebtoken';
import { config } from '../../../config/index.js';
import {
  UnauthorizedError,
  ForbiddenError,
  ValidationError,
  ExternalServiceError,
} from '../../../utils/errors.js';
import {
  accessTokenCheck,
  isAsymmetric,
  isTokenRejection,
  verifyIdpToken,
  type VerifiedIdentity,
} from '../../../auth/oidc.js';
import { canonicalEntityId, distinctEntityIds } from '../../../utils/entity-id.js';
import { logContext } from '../../../utils/logger.js';
import {
  activeUserEntities,
  resolveIdentity,
  AccountDeactivatedError,
  NoAccessError,
  NoEmailError,
} from '../../../auth/provisioning.js';
import type { JwtPayload } from '../../../types/index.js';
import { t, type Language } from '../../../i18n/index.js';
import { ROLES as CATALOGO_DE_ROLES, hasPermission, type Permission } from '../../../auth/roles.js';

// Extend Express Request
declare global {
  namespace Express {
    interface Request {
      user?: JwtPayload;
      tenantId?: string;
      entityId?: string;
      /** The entities of the token as it spells them: `user.entities` has them canonical. */
      entitiesAsSpelled?: readonly unknown[];
    }
  }
}

/**
 * DUAL verification: keeps accepting our own token (HS256, signed with
 * our secret) and also validates tokens from an OIDC provider (RS256/ES256
 * against its JWKS). The decision comes from the header's algorithm, not
 * from configuration: that lets the local development path and the IdP coexist.
 */
export const authenticate: RequestHandler = (req, res, next) => {
  void authenticateAsync(req, res).then(
    () => next(),
    (err) => next(err)
  );
};

async function authenticateAsync(req: Request, _res: Response): Promise<void> {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) {
    throw new UnauthorizedError('Missing or invalid authorization header');
  }
  const token = authHeader.substring(7);

  const external = isAsymmetric(token);
  const payload = external ? await verifyExternal(token) : await verifyLocal(token);
  req.entitiesAsSpelled = payload.entities;
  // Only this request reads them so: the token and the list of its user keep theirs.
  payload.entities = distinctEntityIds(payload.entities);
  // The default of a local token is the first entity it names, also when its
  // user can no longer reach it: the request is refused, never moved to another.
  const fallback = payload.entities[0];
  if (!external) payload.entities = await reachableEntities(payload);

  req.user = payload;
  req.tenantId = payload.tenant_id;
  req.entityId = resolverEntidadActiva(payload, req.headers['x-entity-id'], defaultEntity(req, payload, fallback));
}

/**
 * The entity of a request without a header: the first one of its token. When its
 * user can no longer reach that one, the entity the request itself names, in
 * `?entity_id=` or in its body, and never the next one of the token
 * (MNE-001-1403). `requireEntityAccess` checks the same sources later and only
 * where a route mounts it, so two different ones are refused here as there.
 */
function defaultEntity(req: Request, payload: JwtPayload, fallback: string | undefined): string | undefined {
  if (fallback === undefined || payload.entities.includes(fallback)) return fallback;
  const header = req.headers['x-entity-id'];
  if (Array.isArray(header) || header?.trim()) return fallback;
  const named = [...namedInBody(req), ...namedIn('query', req.query?.entity_id)];
  const different = new Set(named.map((n) => n.value));
  if (different.size > 1) throw new SeveralEntitiesNamed(different.size, named);
  return named[0]?.value ?? fallback;
}

/**
 * LA CABECERA ELIGE ENTRE LAS ENTIDADES DEL TOKEN; NO LAS AMPLÍA.
 *
 * Esto era `(req.headers['x-entity-id'] as string) || payload.entities[0]`, sin
 * contrastar la cabecera contra nada. Y `req.entityId` es el alcance con el que
 * trabaja media API: `entityId: req.entityId!` en invoices, `entity_id ||
 * req.entityId` en bills, customers, vendors, journal-entries y fiscal-periods.
 *
 * Lo que eso significaba: el alcance de la petición lo escribía el cliente. El
 * primer tramo de TEN-1 acotó `issueInvoice`/`voidInvoice` con `entityId`
 * obligatorio, y las dos rutas que los llaman —POST /v1/invoices/:id/send y
 * /:id/void— no llevan `requireEntityAccess`. Así que el filtro `AND entity_id
 * = $2` que se añadió al SQL recibía el valor de la cabecera: bastaba mandar
 * `x-entity-id: <entidad ajena>` para que el SELECT ... FOR UPDATE acotado
 * encontrara la factura ajena y la anulara, contraasentando su ingreso en el
 * mayor de la víctima. El arreglo era correcto y sorteable a la vez.
 *
 * `requireEntityAccess` no lo tapaba ni donde está montado: mira el PRIMERO de
 * (req.entityId, params.entity_id, body.entity_id), y req.entityId siempre
 * tiene valor — de modo que en una ruta cuyo id de entidad viaja en el cuerpo
 * valida la cabecera y nunca el cuerpo.
 *
 * Se arregla AQUÍ, en authenticate, y no en un middleware que cada ruta deba
 * recordar montar: es el mismo criterio que puso la frontera en la capa de
 * datos. Un valor que sale de authenticate ya es de fiar, o no sale.
 *
 * 403 y no 404: no hay lectura de base ni oráculo de existencia. La cabecera se
 * contrasta contra una lista que el propio llamador ya tiene en su token, así
 * que la respuesta no le dice nada que no supiera.
 */
function resolverEntidadActiva(
  payload: JwtPayload,
  cabecera: string | string[] | undefined,
  fallback: string | undefined
): string | undefined {
  // Repetida (`x-entity-id: a, x-entity-id: b`) Express la entrega como array.
  // No se elige una: una petición actúa sobre UNA entidad, y adivinar cuál
  // quiso decir el cliente es exactamente la clase de decisión que no debe
  // tomar la capa de autenticación.
  if (Array.isArray(cabecera)) {
    throw new ForbiddenError({ key: 'error.FORBIDDEN.entity_header_repeated' });
  }

  // Sin cabecera, o vacía: la entidad por omisión del token.
  const pedida = canonicalEntityId(cabecera?.trim() || fallback);
  if (pedida !== undefined && !payload.entities.includes(pedida)) {
    // El mensaje no distingue entre «esa entidad no existe» y «existe y no es
    // tuya»: no hace falta, porque no se ha leído nada para saberlo.
    // CONTRACT: the text of this 403 (MNE-001-1403).
    throw new ForbiddenError({ key: 'error.FORBIDDEN.entity_not_accessible', params: { entity: pedida } });
  }
  return pedida;
}

/** How far ahead of this clock the `iat` of a local token may be, in seconds. */
const LOCAL_TOKEN_CLOCK_SKEW = 60;

/**
 * CONTRACT: a token signed with this installation's JWT_SECRET. It says when it was
 * issued and when it expires, it is no older than JWT_ACCESS_EXPIRATION (the
 * life this installation already declares for an access token), and its user
 * exists in its tenant and is active now (reachableEntities).
 */
async function verifyLocal(token: string): Promise<JwtPayload> {
  if (!config.auth.localTokens) {
    throw new UnauthorizedError({ key: 'error.UNAUTHORIZED.local_tokens_off' });
  }

  let payload: JwtPayload;
  try {
    // Algoritmo FIJADO (S1): sin la lista, jwt.verify acepta el algoritmo
    // que el token declare — la puerta clásica de alg-confusion. La retirada
    // completa de esta rama sigue en la mesa (plan de cierre); mientras viva,
    // no negocia.
    payload = jwt.verify(token, config.jwt.secret, {
      algorithms: ['HS256'],
      // Requires iat as well as bounding it.
      maxAge: config.jwt.accessExpiration,
    }) as JwtPayload;
  } catch {
    throw new UnauthorizedError('Invalid or expired token');
  }
  // jsonwebtoken checks exp only when it is there, and an iat ahead of the
  // clock would postpone the age limit.
  if (typeof payload.exp !== 'number' || payload.iat > Date.now() / 1000 + LOCAL_TOKEN_CLOCK_SKEW) {
    throw new UnauthorizedError('Invalid or expired token');
  }

  return { ...payload, entities: Array.isArray(payload.entities) ? payload.entities : [] };
}

/**
 * CONTRACT (MNE-001-1403): a local token reaches the entities it names that its
 * user can reach now, so `user access remove` holds from the next API request
 * on. With none, it is a 403 that says which of the two is missing.
 */
async function reachableEntities(payload: JwtPayload): Promise<string[]> {
  const named = payload.entities;
  // A token that names no tenant has no user to look up. tenantContext, mounted
  // right after, refuses it before any statement reaches the database.
  if (!payload.tenant_id) return named;

  // A database error propagates: it is no verdict on the token (see below).
  const granted = await activeUserEntities(payload.user_id, payload.tenant_id);
  if (granted === null) {
    throw new UnauthorizedError({ key: 'error.UNAUTHORIZED.local_user_not_active' });
  }
  if (granted.length === 0) throw new NoAccessError(payload.email ?? payload.user_id);
  if (named.length === 0) throw new ForbiddenError({ key: 'error.FORBIDDEN.token_names_no_entity' });

  const now = new Set(granted.map((id) => canonicalEntityId(id)));
  const reachable = named.filter((id) => now.has(String(canonicalEntityId(id))));
  if (reachable.length === 0) {
    throw new ForbiddenError({ key: 'error.FORBIDDEN.entity_not_accessible', params: { entity: named.join(', ') } });
  }
  return reachable;
}

// ============================================================
// 401 IS A VERDICT ON THE TOKEN, NEVER ON THE INFRASTRUCTURE.
//
// This used to turn EVERY failure of verifyExternal into 401: a discovery
// document that did not load, a JWKS that timed out, a Postgres that refused
// the identity lookup. A client reads 401 as "this credential is dead", and
// the web gateway acts on it: it destroys the browser session
// (src/gateway/proxy.ts). So a short IdP or database outage signed out every
// web user who loaded a screen while it lasted.
//
// Now the three kinds answer apart:
//   · the token was judged and refused (isTokenRejection in src/auth/oidc.ts,
//     which the web gateway's refresh reads too, a deactivated account, a
//     first login without email): 401;
//   · the token could not be judged, because the IdP's discovery or keys
//     could not be read: ExternalServiceError, 502, retryable;
//   · anything else, a database error included, propagates: 500.
// ============================================================

async function verifyExternal(token: string): Promise<JwtPayload> {
  if (!config.auth.enabled) {
    throw new UnauthorizedError('The token comes from an external provider and OIDC is not configured');
  }

  let identity: VerifiedIdentity;
  try {
    identity = await verifyIdpToken(token, { issuer: config.auth.issuer, ...accessTokenCheck(config.auth) });
  } catch (err) {
    if (isTokenRejection(err)) throw new UnauthorizedError(`External token rejected: ${err.message}`);
    // Discovery or the JWKS could not be read (unreachable, timed out, an
    // HTTP error, a body that is not what it promised): the token was never
    // judged, and the same request may pass in a minute.
    throw new ExternalServiceError(
      'OIDC',
      `the token could not be verified: ${err instanceof Error ? err.message : 'the identity provider failed'}`
    );
  }

  try {
    return await resolveIdentity(identity, {
      provider: config.auth.provider,
      defaultTenantId: config.auth.tenantId,
      trustedEmailIssuer: config.auth.trustedEmailIssuer,
    });
  } catch (err) {
    if (err instanceof AccountDeactivatedError || err instanceof NoEmailError) {
      throw new UnauthorizedError(`External token rejected: ${err.message}`);
    }
    // NoAccessError is a 403 as it is. Anything else is the database, most
    // likely: not a verdict on the token, a 500.
    throw err;
  }
}

/**
 * LA COMPROBACIÓN DE PERMISOS, SIN EXPRESS.
 *
 * `requirePermission` era la única forma de hacer esta pregunta y sólo se
 * podía hacer desde un middleware. GraphQL no tiene middlewares por campo: por
 * eso sus cinco mutaciones —crear, postear y anular asientos, cerrar periodos
 * en blando y en duro— llegaban al motor comprobando únicamente PERTENENCIA de
 * entidad, y un `viewer` (accounts:read, journal_entries:read, invoices:read,
 * bills:read, reports:read) podía postear al mayor y cerrar el ejercicio.
 *
 * Se extrae el núcleo en vez de copiarlo en la otra puerta: dos
 * implementaciones de «¿tiene permiso?» divergen —una aprende el comodín, la
 * otra no— y la que diverge es siempre la que no se mira. El middleware de
 * abajo es ahora una envoltura de tres renglones sobre esto, así que REST y
 * GraphQL contestan por el mismo código y con el mismo error.
 *
 * La semántica no cambia: el comodín pasa; sin él, TODOS los permisos pedidos
 * tienen que estar; si falta alguno, ForbiddenError con required/missing/current.
 */
export function assertPermissions(
  user: { permissions: string[] } | undefined,
  permissions: readonly string[]
): void {
  if (!user) {
    throw new UnauthorizedError();
  }

  // Wildcard admin
  if (user.permissions.includes('*')) {
    return;
  }

  const missing = permissions.filter((p) => !user.permissions.includes(p));
  if (missing.length > 0) {
    throw new ForbiddenError('Insufficient permissions', {
      required: permissions,
      missing,
      current: user.permissions,
    });
  }
}

// ============================================================
// EL PERMISO VIAJA EN EL MANEJADOR.
//
// Misma técnica que la clase de riesgo (../risk.ts) y que el esquema de
// cuerpo (./async-handler.ts), y por la misma razón: quien quiera saber
// qué permiso exige una ruta no debería tener que leer 17 archivos ni
// mantener una tabla al lado. El permiso está donde se aplica, y el censo
// de la pila real lo encuentra ahí o no existe.
//
// La marca no cambia el comportamiento: `assertPermissions` decide igual
// que antes. Sólo deja de ser opaca desde fuera.
// ============================================================
const MARCA_PERMISO = Symbol('permiso-de-ruta');

type GuardaDePermiso = ((req: Request, res: Response, next: NextFunction) => void) & {
  [MARCA_PERMISO]?: readonly string[];
};

/**
 * Los permisos que exige un manejador, si es una guarda de permiso.
 *
 * Se exigen TODOS (`assertPermissions` rechaza en cuanto falta uno), con
 * la única excepción del comodín `*`. Quien publique esto tiene que
 * decirlo así: es una conjunción, no una lista de alternativas.
 */
export function permisosDeManejador(h: unknown): readonly string[] | undefined {
  return typeof h === 'function' ? (h as GuardaDePermiso)[MARCA_PERMISO] : undefined;
}

export function requirePermission(...permissions: string[]) {
  const guarda: GuardaDePermiso = (req: Request, _res: Response, next: NextFunction): void => {
    assertPermissions(req.user, permissions);
    next();
  };
  guarda[MARCA_PERMISO] = Object.freeze([...permissions]);
  return guarda;
}

/** Where a request named an entity, as `requireEntityAccess` reads them. */
type EntitySource = 'header' | 'route' | 'body' | 'query';
interface NamedEntity {
  readonly source: EntitySource;
  readonly value: string;
}

/** The entities one source names: a query string can carry several. */
function namedIn(source: EntitySource, value: unknown): NamedEntity[] {
  return (Array.isArray(value) ? value : [value])
    .filter((v): v is string => typeof v === 'string' && v.length > 0)
    .map((v) => ({ source, value: canonicalEntityId(v) }));
}

/**
 * The entity a body names: a text, and nothing else. A list or a number there has never picked
 * the entity of an act, and not every route has a schema that refuses it. Whoever picks the
 * default, whoever guards the route and whoever compares a repeated request ask here, so the
 * entity the act is recorded under is the one it was done on.
 */
function namedInBody(req: Request): NamedEntity[] {
  const value = (req.body as { entity_id?: unknown } | undefined)?.entity_id;
  return typeof value === 'string' ? namedIn('body', value) : [];
}

/**
 * Whether the path, the query string or the body names an entity. The header is not asked:
 * it is not in the payload a record of `Idempotency-Key` compares.
 */
export function payloadNamesEntity(req: Request): boolean {
  return [...namedIn('route', req.params.entity_id), ...namedIn('query', req.query.entity_id), ...namedInBody(req)].length > 0;
}

/** The entity of a body, written as the schemas and the handlers after it read an id. Any other value stays as it came. */
export function canonicalBodyEntity(req: Request): void {
  const body = req.body as { entity_id?: unknown } | undefined;
  if (typeof body?.entity_id === 'string') req.body = { ...body, entity_id: canonicalEntityId(body.entity_id) };
}

/**
 * CONTRACT (MNE-001-1403): the one entity a request names is what its handler
 * reads too. The routes take `?entity_id=` and the body again, as they came: the
 * same id sent twice reached the database as a list, and one in braces or with
 * no hyphens did not pass the schema of the body.
 */
function leaveOneEntity(req: Request, entityId: string): void {
  if (namedIn('query', req.query.entity_id).length > 0) {
    // An own property: the getter of Express 5 parses the URL again on every read (`validateQuery`).
    Object.defineProperty(req, 'query', {
      value: { ...req.query, entity_id: entityId }, writable: true, enumerable: true, configurable: true,
    });
  }
  canonicalBodyEntity(req);
}

/**
 * The entity a request works on, once its guard has let it in: the session and every line of its
 * log name it from here on. The context was filled before the route was known (correlation.ts),
 * with the entity of the session, and `http_request` is written from it when the request ends.
 * Every guard that lets in an entity the request names goes through here (MNE-001-1403).
 */
export function workOnEntity(req: Request, entityId: string): void {
  req.entityId = canonicalEntityId(entityId);
  const logged = logContext.getStore();
  if (logged) logged.entity_id = req.entityId;
}

/** The sources a request named, each in `language`, joined with '; ' in every language. */
function namedList(named: readonly NamedEntity[], language: Language | undefined): string {
  return named
    .map((n) => t('error.VALIDATION_ERROR.entity.named_source', { source: n.source, value: n.value }, language))
    .join('; ');
}

/**
 * A request that names two different entities (MNE-001-729, #151). A param is
 * a flat string, so the list of sources is kept and rendered again in the
 * reader's language, as `RequestValidationError` does with its issues.
 */
class SeveralEntitiesNamed extends ValidationError {
  constructor(
    private readonly count: number,
    private readonly named: readonly NamedEntity[]
  ) {
    super(
      { key: 'error.VALIDATION_ERROR.entity.several_named', params: { count, named: namedList(named, 'en') } },
      'entity_id'
    );
  }

  override localized(language?: Language): string {
    return t('error.VALIDATION_ERROR.entity.several_named', { count: this.count, named: namedList(this.named, language) }, language);
  }
}

export function requireEntityAccess(req: Request, _res: Response, next: NextFunction): void {
  if (!req.user) {
    throw new UnauthorizedError();
  }

  // SE VALIDAN TODOS LOS QUE LA PETICIÓN TRAE, NO EL PRIMERO.
  //
  // Esto era una cadena de `||`, y por eso no servía: `authenticate` puebla
  // SIEMPRE `req.entityId`, y un usuario sin entidades accesibles ni
  // siquiera puede iniciar sesión. El primer término nunca es falsy, así que
  // la cadena jamás llegaba a los otros tres: la guarda comprobaba una
  // fuente mientras el manejador leía su `?entity_id=`. Tres de las cuatro
  // eran inalcanzables.
  //
  // La cabecera ya la valida `resolverEntidadActiva` en el origen; esto es
  // la otra mitad, para las fuentes que no pasan por ahí.
  //
  // Con varias fuentes no hay forma de saber aquí cuál va a usar el
  // manejador —cada ruta lee la suya— así que la única regla correcta es
  // que TODAS tienen que ser suyas. Una petición que menciona una entidad
  // ajena se rechaza aunque el manejador fuera a ignorarla.
  //
  // Se distingue lo que la petición NOMBRA de lo que se puso por omisión.
  // `authenticate` deja `req.entityId = cabecera || payload.entities[0]`, así
  // que ese campo no dice si el cliente pidió algo: mezclarlo con lo nombrado
  // haría que un `?entity_id=B` legítimo, sin cabecera, chocara contra la
  // entidad que el token trae de relleno.
  const nombradas: NamedEntity[] = [
    ...namedIn('header', req.headers?.['x-entity-id']),
    ...namedIn('route', req.params.entity_id),
    ...namedInBody(req),
    ...namedIn('query', req.query.entity_id),
  ];

  const distintas = [...new Set(nombradas.map((n) => n.value))];

  // DOS ENTIDADES DISTINTAS EN UNA PETICIÓN SE RECHAZAN, AUNQUE LAS DOS SEAN
  // SUYAS.
  //
  // Comprobar que ambas pertenecen al usuario cierra el hueco de acceso y deja
  // otro abierto, que en un sistema contable es el que importa: cada ruta lee
  // la fuente que le da la gana —unas la cabecera, otras `?entity_id=`— y el
  // contexto de la bitácora se arma SIEMPRE con `req.entityId`
  // (middleware/correlation.ts). Con cabecera A y query B, el trabajo ocurre
  // sobre B y todo lo registrado dice A. No es una fuga: es una atribución
  // falsa, y no se puede reparar después porque el rastro ya se escribió así.
  //
  // Aquí no hay forma de saber cuál de las dos iba a usar el manejador. La
  // única respuesta correcta es no adivinar.
  if (distintas.length > 1) {
    throw new SeveralEntitiesNamed(distintas.length, nombradas);
  }

  // Una sola entidad nombrada MANDA sobre la de relleno, y con ella se
  // registra la petición. Sin esto, `?entity_id=B` sin cabecera se trabaja
  // sobre B y se registra sobre la primera entidad del token — la misma
  // atribución falsa que el rechazo de arriba evita en el otro caso.
  if (distintas.length === 1) {
    req.entityId = distintas[0];
    leaveOneEntity(req, distintas[0]);
  }

  for (const entityId of new Set([...distintas, req.entityId].filter((v): v is string => !!v))) {
    assertEntityAccess(req.user, entityId);
  }
  if (distintas.length === 1) workOnEntity(req, distintas[0]);
  next();
}

/**
 * Entity-membership check for handlers that address a resource by id: the
 * middleware above only sees entity_id when the REQUEST carries it, so
 * routes like /:id/post must fetch the resource's entity and call this.
 * RLS isolates the TENANT; entity membership is enforced here.
 */
export function assertEntityAccess(
  user: { entities: string[]; permissions: string[] },
  entityId: string
): void {
  // UN COMODÍN DE PERMISOS AUTORIZA VERBOS, NO FILAS.
  //
  // Antes esto era `... && !user.permissions.includes('*')`, y el rol owner
  // es exactamente ['*'] (ROLES.owner, abajo). O sea: para cualquier owner
  // esta función era un no-op y aceptaba el id de CUALQUIER entidad, de
  // cualquier inquilino. Lo único que quedaba en medio era RLS, que es
  // inerte con un rol de conexión que la ignora.
  //
  // Permiso y pertenencia son dos ejes distintos: `journal_entries:post`
  // dice QUÉ puedes hacer, accessible_entities dice SOBRE QUÉ. Quitar el
  // comodín no deja a nadie fuera: un usuario sin entidades accesibles ni
  // siquiera puede iniciar sesión (auth/provisioning.ts).
  if (!user.entities.some((id) => canonicalEntityId(id) === canonicalEntityId(entityId))) {
    // CONTRACT: the text of this 403 (MNE-001-1403).
    throw new ForbiddenError({ key: 'error.FORBIDDEN.entity_not_accessible', params: { entity: entityId } });
  }
}

// El catálogo vive en src/auth/roles.ts, que es el único. Aquí había una de
// las dos copias que existían, con nombres de rol distintos de los del
// asistente de alta.
export const ROLES: Record<string, readonly string[]> = Object.freeze(
  Object.fromEntries(
    Object.entries(CATALOGO_DE_ROLES).map(([nombre, spec]) => [nombre, spec.permissions])
  )
);

// ============================================================
// SEGREGACIÓN POR COMPOSICIÓN DE ROL — LA REGLA QUE NO PODÍA DISPARARSE.
//
// Dos defectos, y los dos hacían que la severidad ALTA no se encendiera
// JAMÁS. Una regla de segregación que no puede dispararse es peor que no
// tenerla: ocupa el sitio donde iría una que sí, y el informe sale limpio.
//
//   1. Nombraba permisos INEXISTENTES. La regla alta pedía `vendors:create`
//      y `vendors:update`, y en el catálogo (src/auth/roles.ts) no hay ni ha
//      habido un solo permiso `vendors:*`: el alta y la edición de proveedor
//      las guarda `bills:create` (routes/vendors.ts:93 y :109). Ningún
//      usuario podía tener el primer grupo, así que la conjunción era falsa
//      para todos. Ahora el tipo es `Permission` y no `string`: un permiso
//      que no exista en el catálogo ya no compila, que es la única forma de
//      que esto no vuelva a pudrirse en silencio.
//
//   2. El comodín no casaba. `owner` es `['*']` (ROLES.owner) y el detector
//      hacía `permissions.includes(p)` contra literales: `'*'` no es igual a
//      `'bills:approve'`, así que el ÚNICO rol que puede hacerlo todo salía
//      sin una sola violación. Se pregunta con `hasPermission`, que es la
//      misma función con la que el perímetro decide si te deja pasar: si un
//      permiso te abre la puerta, cuenta para el conflicto.
//
// El conflicto ALTO es el clásico de compras: quien da de alta al proveedor
// —y con él su CLABE— no debe ser quien aprueba las facturas que se le pagan,
// porque juntas las dos facultades bastan para desviar dinero sin cómplice.
// ============================================================
interface SoDRule {
  name: string;
  conflicting_permissions: [Permission[], Permission[]];
  severity: 'high' | 'medium' | 'low';
}

const SOD_RULES: SoDRule[] = [
  {
    // `bills:create` es el permiso que guarda POST/PATCH /v1/vendors: quien
    // lo tiene da de alta al proveedor y sus datos bancarios.
    name: 'Vendor Setup vs Payment Approval',
    conflicting_permissions: [
      ['bills:create'],
      ['bills:approve'],
    ],
    severity: 'high',
  },
  {
    name: 'Entry Creation vs Posting',
    conflicting_permissions: [
      ['journal_entries:create'],
      ['journal_entries:post'],
    ],
    severity: 'medium',
  },
  {
    name: 'Period Close vs Reopen',
    conflicting_permissions: [
      ['periods:close'],
      ['periods:reopen'],
    ],
    severity: 'low',
  },
];

export function checkSoDViolations(permissions: string[]): Array<{ rule: string; severity: string }> {
  const violations: Array<{ rule: string; severity: string }> = [];

  for (const rule of SOD_RULES) {
    // `hasPermission` y no `includes`: el comodín del owner autoriza verbos,
    // y lo que autoriza, acumula.
    const hasGroup1 = rule.conflicting_permissions[0].some((p) => hasPermission(permissions, p));
    const hasGroup2 = rule.conflicting_permissions[1].some((p) => hasPermission(permissions, p));

    if (hasGroup1 && hasGroup2) {
      violations.push({ rule: rule.name, severity: rule.severity });
    }
  }

  return violations;
}
