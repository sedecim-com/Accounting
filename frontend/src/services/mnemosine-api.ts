export interface ApiConfig {
  mode: 'demo' | 'live';
  baseUrl: string;
  token: string;
  entityId: string;
  language: 'es-MX' | 'en-US';
  useGatewayCookie: boolean;
}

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
  if (!config.useGatewayCookie && config.token.trim()) {
    headers.Authorization = `Bearer ${config.token.trim()}`;
  }
  return headers;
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
  const cleanBase = config.baseUrl.replace(/\/$/, '');
  const qs = queryParams
    ? new URLSearchParams(Object.entries(queryParams).filter(([, v]) => v !== '')).toString()
    : '';
  const url = `${cleanBase}${path}${qs ? `?${qs}` : ''}`;

  if (config.mode === 'demo') {
    await new Promise((r) => setTimeout(r, 150));
    return {
      ok: true,
      status: method === 'POST' ? 201 : 200,
      durationMs: Math.round(performance.now() - started),
      url,
      method,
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
          message: `Respuesta simulada en Modo Demo Sandbox para ${method} ${path}`,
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

  try {
    const hasBody = body !== undefined && method !== 'GET' && method !== 'HEAD';
    const response = await fetch(url, {
      method,
      headers: buildHeaders(config, {
        hasBody,
        idempotencyKey: extra?.idempotencyKey,
        dryRun: extra?.dryRun,
        includeEntityHeader: extra?.includeEntityHeader,
      }),
      credentials: config.useGatewayCookie ? 'include' : 'omit',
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
      const errObj = parsed as { error?: { message?: string; code?: string }; message?: string } | null;
      errorDetail = errObj?.error?.message || errObj?.message || `HTTP ${response.status}`;
    }
    return {
      ok: response.ok,
      status: response.status,
      durationMs: Math.round(performance.now() - started),
      url,
      method,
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
      method,
      headers: {},
      data: null,
      error: err instanceof Error ? err.message : 'Error de conexión con Mnemosine API',
    };
  }
}

export async function pingMnemosineProbe(
  baseUrl: string,
  probePath: '/health' | '/live' | '/ready' = '/health',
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
