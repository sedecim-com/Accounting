export const API_CONFIG_STORAGE_KEY = 'mnemosyne_api_config_v1';
export const GATEWAY_CSRF_HEADER = 'X-Mnemosyne-Request';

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

const GATEWAY_PROXIED_METHODS = new Set(['GET', 'HEAD']);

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
  const current = readAndScrubApiConfig(storage, API_CONFIG_STORAGE_KEY, defaults);
  // Always scrub the old key, even when its preferences are not the ones in use.
  const legacy = readAndScrubApiConfig(storage, 'mnemosine_api_config_v1', defaults);
  return current ?? legacy ?? { ...defaults, token: '' };
}

function readAndScrubApiConfig(
  storage: Pick<Storage, 'getItem' | 'setItem'>,
  key: string,
  defaults: ApiConfig,
): ApiConfig | undefined {
  try {
    const raw = storage.getItem(key);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as Partial<ApiConfig> & { token?: unknown };
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const hydrated: ApiConfig = {
      mode: parsed.mode === 'live' ? 'live' : 'demo',
      baseUrl: typeof parsed.baseUrl === 'string' ? parsed.baseUrl : defaults.baseUrl,
      token: '',
      entityId: typeof parsed.entityId === 'string' ? parsed.entityId : defaults.entityId,
      language: parsed.language === 'en-US' ? 'en-US' : 'es-MX',
      useGatewayCookie:
        typeof parsed.useGatewayCookie === 'boolean' ? parsed.useGatewayCookie : defaults.useGatewayCookie,
    };
    if ('token' in parsed) {
      try {
        storage.setItem(key, JSON.stringify(serializeApiConfigForStorage(hydrated)));
      } catch {
        // Best effort when the browser denies writes: never hydrate the token.
      }
    }
    return hydrated;
  } catch {
    return undefined;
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
    // CONTRACT: src/gateway/request-guards.ts requires X-Mnemosyne-Request: 1 on all /v1 and /auth/logout calls.
    headers[GATEWAY_CSRF_HEADER] = '1';
  } else if (config.token.trim()) {
    headers.Authorization = `Bearer ${config.token.trim()}`;
  }
  return headers;
}

export async function logoutGatewaySession(baseUrl: string): Promise<ApiExecutionResult> {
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
    const text = await response.text();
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

export async function executeMnemosyneRequest(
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
        'x-mnemosyne-mode': 'demo-sandbox',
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

  // SECURITY: src/gateway/routes.ts intentionally restricts browser cookie sessions to GET/HEAD
  // so an HttpOnly session never acts as ambient authority for ledger or SAT writes.
  if (config.useGatewayCookie && !GATEWAY_PROXIED_METHODS.has(normalizedMethod)) {
    return {
      ok: false,
      status: 405,
      durationMs: Math.round(performance.now() - started),
      url,
      method: normalizedMethod,
      headers: {},
      data: null,
      error:
        'El Web Gateway (cookie HttpOnly) solo autoriza lecturas GET/HEAD (src/gateway/routes.ts). Ejecuta escrituras vía CLI o sesión Bearer directa en desarrollo.',
    };
  }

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
      body: hasBody ? JSON.stringify(body) : undefined,
    });
    const respHeaders: Record<string, string> = {};
    response.headers.forEach((v, k) => {
      respHeaders[k] = v;
    });
    let parsed: unknown;
    const text = await response.text();
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = text;
    }
    let errorDetail: string | undefined;
    if (!response.ok) {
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
      ok: response.ok,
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
      error: err instanceof Error ? err.message : 'Error de conexión con Mnemosyne API',
    };
  }
}

export async function pingMnemosyneProbe(
  baseUrl: string,
  probePath: '/healthz' | '/health' | '/live' | '/ready' = '/healthz',
): Promise<{ ok: boolean; status: number; detail: string; durationMs: number }> {
  const started = performance.now();
  try {
    const cleanBase = baseUrl.replace(/\/$/, '');
    const res = await fetch(`${cleanBase}${probePath}`);
    const text = await res.text();
    return {
      ok: res.ok,
      status: res.status,
      detail: text.slice(0, 200) || `HTTP ${res.status}`,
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
