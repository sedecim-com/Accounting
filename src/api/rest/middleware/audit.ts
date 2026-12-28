import { createHash } from 'node:crypto';
import { Request, Response, NextFunction } from 'express';
import { v4 as uuidv4 } from 'uuid';
import { query } from '../../../database/connection.js';
import { safeErrorLog } from '../../../utils/safe-error-log.js';

// ============================================================
// LA BITÁCORA NO GUARDA EN CLARO LO QUE LAS TABLAS CIFRAN (S1).
//
// Este middleware escribía `JSON.stringify(req.body)` entero en
// audit_log.new_values. Un alta de empleado dejaba `ssn` y `bank_account` en
// claro; un proveedor, su CLABE — mientras el servicio los cifraba en su
// tabla. It is the worst table for that leak: 033 made it append-only even
// for the schema owner, so a copy only leaves it through a migration that
// records itself, as 325 did for the S3 keys (#370).
//
// La lista es deliberadamente más ancha que lo que hoy se cifra: redactar de
// más cuesta un dato menos en el rastro; redactar de menos deja un secreto
// eterno. Un criterio del plan (E0.3) vigila que el stringify crudo no
// vuelva.
//
// SECURITY: A NAME IS MATCHED BY WHAT IT SAYS, NOT BY HOW IT IS SPELLED.
//
// A field used to be redacted only when its lowercased name was exactly one
// on the list. The integration adapters read camelCase names, so a successful
// `PUT /v1/admin/integrations/:provider` wrote Stripe's `secretKey`,
// Conekta's `privateKey`, Edicom's `clientSecret` and the `webhookSecret` of
// both payment adapters to audit_log in clear. Now a name is compared without
// case, accents or separators, and it is redacted when
//   - it CONTAINS a stem that means a secret by itself: `clientSecret` falls
//     under `secret`, `accessKeyId` under `access_key`;
//   - it ENDS in `key` or `bank_account`: `signingkey` is redacted, and
//     `bank_account_id`, the account a bill points at, is not;
//   - one of its WORDS is a stem too short to trust inside another word:
//     `ssn_encrypted` and `keyFile` are redacted, and `business_name` is not,
//     although it holds "ssn"; nor is the SAT certificate number an invoice
//     sends, whose field name holds "cer".
//
// Redacted on purpose although not secret: `publishableKey`, `publicKey` and
// `apiKeyEnv`, the name of a variable. Carving them out of `key` and
// `api_key` is the kind of exception a real secret slips through, and the
// trail loses nothing it needs. Kept on purpose: `environment`, `region`,
// `bucket`, `username` and `clientId`. None is a credential by itself, and
// they tell an auditor which account and which environment were attached.
// tests/api/middleware/audit-redaction-credentials.spec.ts pins both lists
// for every adapter the registry exposes.
//
// The rule reads names, not values: a secret sent under a name with no stem
// still reaches the table. Rows written before this change stay as they are,
// except the S3 keys migration 325 purged (#370): 033 leaves any purge to a
// migration that records itself.
// ============================================================

/**
 * A field name in the two forms the stems are compared with: `joined` has no
 * case, accents or separators, so `secret_access_key`, `secretAccessKey` and
 * `SECRET-ACCESS-KEY` are one name; `words` splits it at separators and at
 * camelCase humps, so `keyFile` is `key` and `file`.
 */
function nameForms(name: string): { joined: string; words: string[] } {
  const words = name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  return { joined: words.join(''), words };
}

// Stems are written the way a field would be and pass through nameForms(),
// so an underscore in one can never make it unmatchable.
const INSIDE = [
  'secret', 'password', 'passwd', 'passphrase', 'contrasena', 'token',
  'api_key', 'private_key', 'access_key',
  'clabe', 'curp', 'account_number', 'routing_number', 'card_number', 'infonavit_credit_number',
].map((stem) => nameForms(stem).joined);

const AT_END = ['key', 'bank_account'].map((stem) => nameForms(stem).joined);

const WHOLE_WORD = ['key', 'cer', 'ssn', 'nss', 'cvv'];

// Under /payroll an RFC is a worker's, masked like the CURP and the NSS; a customer's or a vendor's stays
// readable, because the trail needs to say who the party was (MNE-001-1257).
const PAYROLL_WORD = 'rfc';

function isSensitive(name: string, payroll: boolean): boolean {
  const { joined, words } = nameForms(name);
  return (
    (payroll && words.includes(PAYROLL_WORD)) ||
    INSIDE.some((stem) => joined.includes(stem)) ||
    AT_END.some((stem) => joined.endsWith(stem)) ||
    words.some((word) => WHOLE_WORD.includes(word))
  );
}

// CONTRACT (MNE-001-1392): what the row keeps of an uploaded document is its hash, the one
// `xml_documents.xml_hash` holds, and its size in bytes.
const DOCUMENT = ['xml_content', 'xml_contents'].map((name) => nameForms(name).joined);

function hashAndSize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(hashAndSize);
  if (typeof value !== 'string') return value;
  return { sha256: createHash('sha256').update(value).digest('hex'), bytes: Buffer.byteLength(value) };
}

/** Copia el cuerpo con los campos sensibles sustituidos, a cualquier profundidad. */
export function redactarSensibles(valor: unknown, { payroll = false } = {}): unknown {
  if (Array.isArray(valor)) return valor.map((v) => redactarSensibles(v, { payroll }));
  if (valor === null || typeof valor !== 'object') return valor;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(valor as Record<string, unknown>)) {
    const kept = DOCUMENT.includes(nameForms(k).joined) ? hashAndSize(v) : v;
    out[k] = isSensitive(k, payroll) ? '[REDACTADO]' : redactarSensibles(kept, { payroll });
  }
  return out;
}

export function auditLogMiddleware(req: Request, res: Response, next: NextFunction): void {
  const originalJson = res.json.bind(res);
  const requestId = uuidv4();
  req.headers['x-request-id'] = requestId;
  // Read now: while a route answers, its router has cut the mount from `req.path`, and
  // `POST /customers` reads as `/`, which names no entity and left no row.
  const path = req.path;

  const originalSend = res.send.bind(res);
  let recorded = false;
  const record = (body?: unknown): void => {
    // `res.json` answers through `res.send`: one row per request.
    if (recorded) return;
    recorded = true;
    // Only log mutations
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && res.statusCode < 300) {
      const entityType = extractEntityType(path);
      const entityId = extractEntityId(path, body as Record<string, unknown>);

      if (entityType && req.user) {
        query(
          `INSERT INTO audit_log (id, user_id, tenant_id, action, entity_type, entity_id,
           new_values, ip_address, user_agent, request_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [
            uuidv4(),
            req.user.user_id,
            req.user.tenant_id,
            methodToAction(req.method),
            entityType,
            entityId || uuidv4(),
            JSON.stringify(redactarSensibles(req.body, { payroll: isPayroll(req) })),
            req.ip,
            req.get('user-agent'),
            requestId,
          ]
        ).catch((err) => console.error('Audit log error:', { request_id: requestId, ...safeErrorLog(err) }));
      }
    }
  };

  res.json = function (body: unknown) {
    record(body);
    return originalJson(body);
  };
  // A 204 has no body and never reaches `res.json`.
  res.send = function (body?: unknown) {
    record();
    return originalSend(body);
  };

  next();
}

/** Read from the whole URL: inside a router `req.path` has lost the mount, `/payroll` included. */
function isPayroll(req: Request): boolean {
  return mountOf(req.originalUrl.split('?')[0])[0] === 'payroll';
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Mounts that hold several resources: the row names the resource, `employees` and not `payroll`. */
const GROUPS = new Set(['payroll', 'xml', 'ai', 'admin']);

/** The mount and what follows it, without the version prefix. */
const mountOf = (path: string): string[] => path.split('/').filter((s) => s && s !== 'v1');

function extractEntityType(path: string): string | null {
  const [mount, resource] = mountOf(path);
  if (!mount) return null;
  return GROUPS.has(mount) && resource && !UUID.test(resource) ? resource : mount;
}

function extractEntityId(path: string, body?: Record<string, unknown>): string | null {
  const segments = path.split('/').filter(Boolean);
  const idSegment = segments.find((s) => UUID.test(s));
  if (idSegment) return idSegment;

  // Try response body
  if (body && typeof body === 'object') {
    const data = (body).data as Record<string, unknown>;
    // The column is a UUID: an id of another shape would lose the row.
    return typeof data?.id === 'string' && UUID.test(data.id) ? data.id : null;
  }

  return null;
}

function methodToAction(method: string): string {
  switch (method) {
    case 'POST': return 'create';
    case 'PUT':
    case 'PATCH': return 'update';
    case 'DELETE': return 'delete';
    default: return 'update';
  }
}
