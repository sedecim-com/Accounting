export const API_CONFIG_STORAGE_KEY = 'mnemosine_api_config_v1';
export const GATEWAY_CSRF_HEADER = 'X-Mnemosine-Request';

export interface ApiConfig {
  mode: 'demo' | 'live';
  baseUrl: string;
  /** SECURITY: Ephemeral in-memory only; never persisted to localStorage or sessionStorage. */
  token: string;
  entityId: string;
  language: 'es-MX' | 'en-US';
  useGatewayCookie: boolean;
}

export type PersistedApiConfig = Omit<ApiConfig, 'token'>;

export interface ApiRequestOptions {
  body?: unknown;
  queryParams?: Record<string, string>;
  idempotencyKey?: string;
  dryRun?: boolean;
  includeEntityHeader?: boolean;
}

export interface ApiExecutionResult {
  ok: boolean;
  status: number;
  durationMs: number;
  url: string;
  method: string;
  headers: Record<string, string>;
  data: unknown;
  simulated?: boolean;
  error?: string;
}

/**
 * A 401 or a 403 as it is shown: its status, the route of the catalog and the reason of the server, without what the
 * request carried. The console no longer holds what those ids name, so the address does not repeat them, and a reason
 * that quotes one is not shown (MNE-001-1440).
 */
export const refusalOf = (result: ApiExecutionResult, address: string, sent: readonly string[]): ApiExecutionResult => {
  const reason = String(result.error ?? '').toLowerCase();
  const quoted = sent
    .map((value) => value.trim().toLowerCase())
    .flatMap((value) => [value, encodeURIComponent(value).toLowerCase(), encodeURIComponent(value).toLowerCase().replaceAll('%20', '+')])
    .some((value) => value !== '' && reason.includes(value));
  return { ...result, url: address, data: null, error: quoted || !reason ? `HTTP ${result.status}` : result.error };
};

const READ_METHODS = new Set(['GET', 'HEAD']);

/**
 * Whose session a request carries: its host, read as `fetch` reads the address, so an empty base and the
 * console's own address written out are the same one. Without the port or the scheme, because the cookie of
 * the session (`__Host-…`, src/gateway/cookies.ts) goes to its host on any port: the page of a development
 * server and the gateway behind it share it.
 */
const serverOf = (url: string): string => {
  try {
    return new URL(url, globalThis.location?.href).hostname || url;
  } catch {
    return url;
  }
};
const originUrl = (baseUrl: string): string => `${baseUrl.replace(/\/$/, '')}/`;

/** The host whose session a base address uses. */
export const sessionHostOf = (baseUrl: string): string => serverOf(originUrl(baseUrl));

/** What a token says only of its own issue: a renewed one of the same person differs in nothing else. */
const OF_ITS_ISSUE = new Set(['iat', 'exp', 'nbf', 'jti', 'auth_time', 'sid', 'event_id', 'origin_jti']);

/**
 * Whose token it is, and with which access: all it states but its own issue. It is not verified here, the API
 * does that; it only tells a renewed session of the same person (same subject, organisation, entities and
 * permissions) from any other. A token that names nobody, or cannot be read, stands for itself.
 */
export const personOf = (token: string): string => {
  const given = token.trim();
  try {
    const payload = given.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const claims = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(payload), (c) => c.charCodeAt(0)))) as Record<string, unknown>;
    if (!(claims.sub ?? claims.user_id)) return given;
    return JSON.stringify(Object.keys(claims).filter((claim) => !OF_ITS_ISSUE.has(claim)).sort().map((claim) => [claim, claims[claim]]));
  } catch {
    return given;
  }
};

/** The servers that this page asked to close their session and that have not answered yet. */
const closing = new Map<string, Promise<ApiExecutionResult>>();

/**
 * SECURITY: the other tabs of this browser send the same cookie, so while one of them closes the session none may ask
 * with it (MNE-001-1440). Each closing keeps a mark of its own in the storage they share: its host and a random id in
 * the key, and the moment as its value, nothing else. As each one has its own, the end of one does not free another.
 *
 * The page that closes renews the moment for as long as the server takes. A mark that nobody renews is of a page that
 * died, and stops counting. A browser runs the timers of a hidden page once a minute at least, and the gateway gives
 * up on its provider in seconds, so that life is longer than either.
 */
const CLOSING_MARK = 'console_closing_v1';
const CLOSING_RENEWED_MS = 5_000;
const CLOSING_LIFE_MS = 150_000;

const isAlive = (moment: string | null): boolean => moment !== null && Math.abs(Date.now() - Number(moment)) < CLOSING_LIFE_MS;

/** Marks that server as closing for the other tabs, and gives how to end it. With no storage only this page knows. */
const markClosing = (server: string): (() => void) => {
  const mark = `${CLOSING_MARK} ${server} ${generateIdempotencyKey()}`;
  const renew = () => {
    try {
      localStorage.setItem(mark, String(Date.now()));
    } catch {
      // full, refused or absent
    }
  };
  try {
    // What the pages that died left behind.
    for (const key of Object.keys(localStorage)) if (key.startsWith(`${CLOSING_MARK} `) && !isAlive(localStorage.getItem(key))) localStorage.removeItem(key);
  } catch {
    // refused or absent
  }
  renew();
  const timer = setInterval(renew, CLOSING_RENEWED_MS);
  return () => {
    clearInterval(timer);
    try {
      localStorage.removeItem(mark);
    } catch {
      // refused or absent
    }
  };
};

/** Read from the storage each time: a notice between tabs may come after the request has left. */
const isMarkedClosing = (server: string): boolean => {
  try {
    return Object.keys(localStorage).some((key) => key.startsWith(`${CLOSING_MARK} ${server} `) && isAlive(localStorage.getItem(key)));
  } catch {
    return false;
  }
};

/** What another tab closes is the session of the cookie: a token is of the page that holds it. */
const isClosing = (server: string, withCookie: boolean): boolean => closing.has(server) || (withCookie && isMarkedClosing(server));

/** Until the server answers, the session that is being closed would still be served: nobody asks with it, in any tab. */
export const sessionIsClosing = (config: Pick<ApiConfig, 'baseUrl' | 'useGatewayCookie'>): boolean =>
  isClosing(sessionHostOf(config.baseUrl), config.useGatewayCookie);

/** What the console answers to a request made while its session is being closed. */
export const SESSION_IS_CLOSING =
  'La sesión de este servidor se está cerrando: no se consulta nada con ella. Espera a que termine e inténtalo otra vez.';

/** What the console answers to anything but a read of real data. */
export const READ_ONLY_CONSOLE =
  'La consola sólo consulta (GET/HEAD): con datos reales no guarda, no contabiliza y no timbra. Hazlo en la terminal con mnemosine.';

/**
 * SECURITY: Strips bearer credentials before persisting non-secret UI preferences.
 */
export function serializeApiConfigForStorage(config: ApiConfig): PersistedApiConfig {
  return {
    mode: config.mode === 'live' ? 'live' : 'demo',
    baseUrl: config.baseUrl,
    entityId: config.entityId,
    language: config.language === 'en-US' ? 'en-US' : 'es-MX',
    useGatewayCookie: Boolean(config.useGatewayCookie),
  };
}

/**
 * SECURITY: Loads non-secret UI preferences and scrubs any legacy `token`
 * entry that might remain in `localStorage` from earlier builds.
 */
export function loadApiConfigFromStorage(
  storage: Pick<Storage, 'getItem' | 'setItem'> | undefined,
  defaults: ApiConfig,
): ApiConfig {
  if (!storage) return { ...defaults, token: '' };
  try {
    const raw = storage.getItem(API_CONFIG_STORAGE_KEY);
    if (!raw) return { ...defaults, token: '' };
    const parsed = JSON.parse(raw) as Partial<ApiConfig> & { token?: unknown };
    const hydrated: ApiConfig = {
      mode: parsed.mode === 'live' ? 'live' : 'demo',
      baseUrl: typeof parsed.baseUrl === 'string' ? parsed.baseUrl : defaults.baseUrl,
      token: '',
      entityId: typeof parsed.entityId === 'string' ? parsed.entityId : defaults.entityId,
      language: parsed.language === 'en-US' ? 'en-US' : 'es-MX',
      useGatewayCookie:
        typeof parsed.useGatewayCookie === 'boolean' ? parsed.useGatewayCookie : defaults.useGatewayCookie,
    };
    if ('token' in parsed && parsed.token) {
      storage.setItem(API_CONFIG_STORAGE_KEY, JSON.stringify(serializeApiConfigForStorage(hydrated)));
    }
    return hydrated;
  } catch {
    return { ...defaults, token: '' };
  }
}

export function generateIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function getGatewayLoginUrl(baseUrl: string): string {
  const cleanBase = baseUrl.replace(/\/$/, '');
  return `${cleanBase}/auth/login`;
}

export function buildHeaders(
  config: ApiConfig,
  opts: { hasBody?: boolean; idempotencyKey?: string; dryRun?: boolean; includeEntityHeader?: boolean } = {},
): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Accept-Language': config.language,
  };
  if (opts.hasBody) headers['Content-Type'] = 'application/json';
  if (opts.includeEntityHeader !== false && config.entityId) {
    headers['X-Entity-Id'] = config.entityId;
  }
  if (opts.idempotencyKey) {
    headers['Idempotency-Key'] = opts.idempotencyKey;
  }
  if (opts.dryRun) {
    headers['X-Dry-Run'] = 'true';
  }
  if (config.useGatewayCookie) {
    // CONTRACT: src/gateway/request-guards.ts requires X-Mnemosine-Request: 1 on all /v1 and /auth/logout calls.
    headers[GATEWAY_CSRF_HEADER] = '1';
  } else if (config.token.trim()) {
    headers.Authorization = `Bearer ${config.token.trim()}`;
  }
  return headers;
}

/** How long the rest of an answer is waited for once its status has said all that matters. */
const BODY_WAIT_MS = 3000;

/**
 * The body of an answer, or null when it breaks off: what came of it is not shown, and the status that arrived before
 * it still holds (MNE-001-1440). Where the status decides, as in a refusal, a body that never ends is not waited for.
 */
async function bodyOf(response: Response, statusDecides = response.status === 401 || response.status === 403): Promise<string | null> {
  const whole = response.text().catch(() => null);
  if (!statusDecides) return whole;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((give) => {
    timer = setTimeout(() => give(null), BODY_WAIT_MS);
  });
  return Promise.race([whole, late]).finally(() => clearTimeout(timer));
}

const brokenOff = (status: number): string => `HTTP ${status}: la respuesta no llegó completa.`;

export function logoutGatewaySession(baseUrl: string): Promise<ApiExecutionResult> {
  const server = sessionHostOf(baseUrl);
  const underWay = closing.get(server);
  if (underWay) return underWay;
  const unmark = markClosing(server);
  const closed = askToCloseSession(baseUrl).finally(() => {
    closing.delete(server);
    unmark();
  });
  closing.set(server, closed);
  return closed;
}

async function askToCloseSession(baseUrl: string): Promise<ApiExecutionResult> {
  const started = performance.now();
  const cleanBase = baseUrl.replace(/\/$/, '');
  const url = `${cleanBase}/auth/logout`;
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        [GATEWAY_CSRF_HEADER]: '1',
      },
      credentials: cleanBase ? 'include' : 'same-origin',
    });
    const text = await bodyOf(response, true);
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = text;
    }
    return {
      ok: response.ok,
      status: response.status,
      durationMs: Math.round(performance.now() - started),
      url,
      method: 'POST',
      headers: {},
      data: parsed,
      error: response.ok ? undefined : `HTTP ${response.status}`,
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      durationMs: Math.round(performance.now() - started),
      url,
      method: 'POST',
      headers: {},
      data: null,
      error: err instanceof Error ? err.message : 'Error cerrando sesión en el Gateway',
    };
  }
}

export async function executeMnemosineRequest(
  config: ApiConfig,
  method: string,
  path: string,
  body?: unknown,
  queryParams?: Record<string, string>,
  extra?: { idempotencyKey?: string; dryRun?: boolean; includeEntityHeader?: boolean },
): Promise<ApiExecutionResult> {
  const started = performance.now();
  const normalizedMethod = method.toUpperCase();
  const cleanBase = config.baseUrl.replace(/\/$/, '');
  const qs = queryParams
    ? new URLSearchParams(Object.entries(queryParams).filter(([, v]) => v !== '')).toString()
    : '';
  const url = `${cleanBase}${path}${qs ? `?${qs}` : ''}`;

  if (config.mode === 'demo') {
    await new Promise((r) => setTimeout(r, 150));
    return {
      ok: true,
      status: normalizedMethod === 'POST' ? 201 : 200,
      durationMs: Math.round(performance.now() - started),
      url,
      method: normalizedMethod,
      simulated: true,
      headers: {
        'content-type': 'application/json',
        'content-language': config.language,
        'x-mnemosine-mode': 'demo-sandbox',
        ...(extra?.idempotencyKey ? { 'idempotency-key': extra.idempotencyKey } : {}),
        ...(extra?.dryRun ? { 'x-dry-run': 'true' } : {}),
      },
      data: {
        data: {
          simulated: true,
          dry_run: Boolean(extra?.dryRun),
          message: `Respuesta simulada en Modo Demo Sandbox para ${normalizedMethod} ${path}`,
          entity_id: config.entityId,
          received_body: body ?? null,
        },
        meta: {
          request_id: `demo-${Date.now()}`,
          timestamp: new Date().toISOString(),
          version: 'v1',
          language: config.language,
        },
      },
    };
  }

  // SECURITY: the console only reads real data, with either session (docs/SCOPE.md: nothing is posted,
  // sealed or closed from the browser; MNE-001-1440). The gateway refuses writes by its own rule too.
  if (!READ_METHODS.has(normalizedMethod)) {
    return {
      ok: false,
      status: 405,
      durationMs: Math.round(performance.now() - started),
      url,
      method: normalizedMethod,
      headers: {},
      data: null,
      error: READ_ONLY_CONSOLE,
    };
  }

  // Asked of the address the request goes to, whatever the base says.
  const whileClosing = (): ApiExecutionResult => ({
    ok: false,
    status: 0,
    durationMs: Math.round(performance.now() - started),
    url,
    method: normalizedMethod,
    headers: {},
    data: null,
    error: SESSION_IS_CLOSING,
  });
  if (isClosing(serverOf(url), config.useGatewayCookie)) return whileClosing();

  try {
    const hasBody = body !== undefined && normalizedMethod !== 'GET' && normalizedMethod !== 'HEAD';
    const response = await fetch(url, {
      method: normalizedMethod,
      headers: buildHeaders(config, {
        hasBody,
        idempotencyKey: extra?.idempotencyKey,
        dryRun: extra?.dryRun,
        includeEntityHeader: extra?.includeEntityHeader,
      }),
      credentials: config.useGatewayCookie ? (cleanBase ? 'include' : 'same-origin') : 'omit',
      // No copy of real data stays in the cache of the browser, where the next person would find it.
      cache: 'no-store',
      body: hasBody ? JSON.stringify(body) : undefined,
    });
    const respHeaders: Record<string, string> = {};
    response.headers.forEach((v, k) => {
      respHeaders[k] = v;
    });
    let parsed: unknown;
    const text = await bodyOf(response);
    // What was on its way when the session began to be closed is not given either, though its notice has not come yet.
    if (response.ok && config.useGatewayCookie && isClosing(serverOf(url), true)) return whileClosing();
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = text;
    }
    let errorDetail: string | undefined;
    if (text === null) {
      errorDetail = brokenOff(response.status);
    } else if (!response.ok) {
      const errObj = parsed as {
        error?: { message?: string; code?: string } | string;
        errors?: Array<{ message?: string; code?: string }>;
        message?: string;
      } | null;
      const firstErr = errObj?.errors?.[0];
      errorDetail =
        (typeof errObj?.error === 'object' ? errObj.error?.message || errObj.error?.code : errObj?.error) ||
        firstErr?.message ||
        firstErr?.code ||
        errObj?.message ||
        `HTTP ${response.status}`;
    }
    return {
      ok: response.ok && text !== null,
      status: response.status,
      durationMs: Math.round(performance.now() - started),
      url,
      method: normalizedMethod,
      headers: respHeaders,
      data: parsed,
      error: errorDetail,
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      durationMs: Math.round(performance.now() - started),
      url,
      method: normalizedMethod,
      headers: {},
      data: null,
      error: err instanceof Error ? err.message : 'Error de conexión con Mnemosine API',
    };
  }
}

export async function pingMnemosineProbe(
  baseUrl: string,
  probePath: '/healthz' | '/health' | '/live' | '/ready' = '/healthz',
): Promise<{ ok: boolean; status: number; detail: string; durationMs: number }> {
  const started = performance.now();
  try {
    const cleanBase = baseUrl.replace(/\/$/, '');
    const res = await fetch(`${cleanBase}${probePath}`);
    const text = await bodyOf(res);
    return {
      ok: res.ok && text !== null,
      status: res.status,
      detail: text === null ? brokenOff(res.status) : text.slice(0, 200) || `HTTP ${res.status}`,
      durationMs: Math.round(performance.now() - started),
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      detail: err instanceof Error ? err.message : 'No disponible',
      durationMs: Math.round(performance.now() - started),
    };
  }
}
