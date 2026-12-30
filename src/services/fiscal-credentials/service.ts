import { query, withTransaction } from '../../database/connection.js';
import { entityScope } from '../../database/scope.js';
import { textIn } from '../../utils/errors.js';
import { getPolicy, getPolicyNumber } from '../policy/policy-service.js';
import { registrarAuditoria } from '../audit/audit-log.js';
import { getVault, zeroize, type SecretContext } from '../vault/index.js';
import { endGrants, liveGrant, type UnattendedOperation } from './unattended-grants.js';
import {
  parseCertificate,
  verifyKeyPair,
  serializeMaterial,
  deserializeMaterial,
  CertificateParseError,
  type EfirmaMaterial,
} from './certificate.js';

// ============================================================
// FISCAL CREDENTIAL SERVICE
// Single access point to the e.firma material. `withCredential` is
// the ONLY function that decrypts, and it always writes to the
// access log: there is no path to use the credential without a trace.
// ============================================================

// NOTE: CONSENT_VERSION is stored on every fiscal_credentials row as the
// version the taxpayer accepted. Changing CONSENT_TEXT means raising it; rows
// accepted under an earlier version keep theirs (they are revoked, never
// rewritten). 2026-08-1 promised «nothing else, we will not sign»; 2026-09-1
// follows the owner's scope decision MNE-001-140 (#312, #313): download and,
// only under sellar_con_custodia, sealing of the Anexo 24 files. 2026-12-1
// gives the command of the audit under the product's one name (MNE-001-1459).
export const CONSENT_VERSION = '2026-12-1';

export const CONSENT_TEXT = `
You are about to hand over your SAT e.firma (FIEL): certificate, private key, and password.

WHAT WE WILL DO WITH IT
  · Authenticate with the SAT to download your issued and received CFDI and
    their metadata, including the SAT's report of which ones were cancelled.
  · Seal the Anexo 24 electronic accounting files (chart of accounts and trial
    balance) with your e.firma, ONLY if your firm sets the policy
    efirma_sellado_contabilidad_electronica = sellar_con_custodia. Under any
    other value the files are delivered unsealed and you seal them yourself.
  · Nothing beyond these two uses.

WHAT STAYS MANUAL
  · Submitting the Anexo 24 files, and filing any tax return or declaration,
    is done by a person in the SAT portal. We do not file on your behalf.

HOW WE STORE IT
  · Encrypted in a dedicated custody service (not in our database).
  · Every use is logged with date, purpose, and origin; you can audit it
    at any time with "mnemosyne sat cred audit".
  · You can revoke it whenever you want; deletion is cryptographic and immediate.

WHAT YOU SHOULD KNOW (IMPORTANT)
  · The e.firma has the same legal validity as your handwritten signature, and
    the responsibility before the SAT is yours and cannot be delegated.
  · Whoever holds it could sign tax returns or generate digital seals.
  · The SAT does not offer a narrower-scope credential for this service: bulk
    download requires the e.firma (the CSD is rejected).
  · If you prefer not to hand it over, you can download from the SAT and seal
    the Anexo 24 files on your own infrastructure, then upload the results.
`.trim();

export interface StoreCredentialInput {
  tenantId: string;
  entityId: string;
  material: EfirmaMaterial;
  consentBy: string;
  /** The user of `consentBy`, for the audit log. Without it a repeated consent leaves no entry there. */
  consentByUserId?: string;
  /** Left out: what the row of this certificate already says, or `true` on a new one. */
  unattendedAccess?: boolean;
  /** Left out: what the row of this certificate already says, or 24 on a new one. */
  maxDailyAccess?: number;
}

export interface CredentialRow {
  id: string;
  tenant_id: string;
  entity_id: string;
  credential_type: 'efirma' | 'csd';
  rfc: string;
  cert_serial: string;
  valid_from: Date;
  valid_to: Date;
  vault_backend: string;
  vault_ref: string;
  vault_version: string | null;
  status: 'active' | 'expired' | 'revoked' | 'invalid';
  unattended_access: boolean;
  max_daily_access: number;
  last_used_at: Date | null;
}

const CREDENTIAL_COLUMNS = `id, tenant_id, entity_id, credential_type, rfc, cert_serial,
  valid_from, valid_to, vault_backend, vault_ref, vault_version, status,
  unattended_access, max_daily_access, last_used_at`;

export class CredentialError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CredentialError';
  }
}

/** Denial by policy (not a technical failure): recorded in the log. */
export class CredentialAccessDenied extends CredentialError {
  constructor(message: string, readonly reason: string) {
    super(message);
    this.name = 'CredentialAccessDenied';
  }
}

function vaultContext(row: Pick<CredentialRow, 'tenant_id' | 'entity_id' | 'credential_type'>): SecretContext {
  return { tenantId: row.tenant_id, entityId: row.entity_id, kind: row.credential_type };
}

// ============================================================
// REGISTRATION
// ============================================================

/**
 * Validates the material locally BEFORE transmitting it, stores it in
 * the vault, and records the metadata. Rejects a CSD upfront: the SAT
 * bulk download service only accepts an e.firma.
 */
export async function storeCredential(input: StoreCredentialInput): Promise<CredentialRow> {
  const info = parseCertificate(input.material.cer);

  if (info.type === 'csd') {
    throw new CredentialError(
      `The certificate is a CSD (digital seal), not an e.firma. The SAT bulk download ` +
        `service only accepts an e.firma (FIEL) — a CSD would be rejected.`
    );
  }
  if (!verifyKeyPair(input.material.cer, input.material.key, input.material.password)) {
    throw new CredentialError(
      'The private key does not match the certificate, or the password is incorrect.'
    );
  }
  const now = new Date();
  if (info.validTo <= now) {
    throw new CredentialError(
      `The certificate expired on ${info.validTo.toISOString().split('T')[0]}. Renew it with the SAT.`
    );
  }
  if (info.validFrom > now) {
    throw new CredentialError(
      `The certificate is not yet valid (it starts on ${info.validFrom.toISOString().split('T')[0]}).`
    );
  }

  // The certificate's RFC must be the entity's: prevents uploading the
  // wrong e.firma to the wrong entity.
  const entity = await query<{ tax_id: string; name: string }>(
    'SELECT tax_id, name FROM legal_entities WHERE id = $1 AND tenant_id = $2',
    [input.entityId, input.tenantId]
  );
  if (entity.rows.length === 0) {
    throw new CredentialError('The entity does not exist in this tenant');
  }
  if (entity.rows[0].tax_id.toUpperCase() !== info.rfc.toUpperCase()) {
    throw new CredentialError(
      `The certificate's RFC (${info.rfc}) does not match the entity's ` +
        `"${entity.rows[0].name}" (${entity.rows[0].tax_id}).`
    );
  }

  const vault = getVault();
  const ctx: SecretContext = {
    tenantId: input.tenantId,
    entityId: input.entityId,
    kind: 'efirma',
  };

  const blob = serializeMaterial(input.material);
  let ref;
  try {
    ref = await vault.put(ctx, blob);
  } finally {
    zeroize(blob);
  }

  return withTransaction(async (client) => {
    // Revoke the previous one: the partial index allows a single active credential.
    await client.query(
      `UPDATE fiscal_credentials SET status = 'revoked', updated_at = NOW()
       WHERE entity_id = $1 AND credential_type = 'efirma' AND status = 'active'`,
      [input.entityId]
    );
    // SECURITY: the row of the same certificate keeps every limit not stated
    // this time, so that storing it again never loosens one by omission.
    const earlier = await client.query<Pick<CredentialRow, 'unattended_access' | 'max_daily_access'>>(
      `SELECT unattended_access, max_daily_access FROM fiscal_credentials
       WHERE entity_id = $1 AND tenant_id = $2 AND credential_type = 'efirma' AND cert_serial = $3
       FOR UPDATE`,
      [input.entityId, input.tenantId, info.serial]
    );
    const before = earlier.rows[0];
    const inserted = await client.query<CredentialRow>(
      `INSERT INTO fiscal_credentials (
         tenant_id, entity_id, credential_type, rfc, cert_serial, cert_subject,
         valid_from, valid_to, vault_backend, vault_ref, vault_version,
         consent_at, consent_by, consent_version, unattended_access, max_daily_access
       ) VALUES ($1,$2,'efirma',$3,$4,$5,$6,$7,$8,$9,$10,NOW(),$11,$12,$13,$14)
       ON CONFLICT (entity_id, credential_type, cert_serial) DO UPDATE SET
         status = 'active', vault_backend = EXCLUDED.vault_backend, vault_ref = EXCLUDED.vault_ref,
         vault_version = EXCLUDED.vault_version, unattended_access = EXCLUDED.unattended_access,
         max_daily_access = EXCLUDED.max_daily_access, updated_at = NOW()
       RETURNING ${CREDENTIAL_COLUMNS}`,
      [
        input.tenantId, input.entityId, info.rfc, info.serial, info.subject,
        info.validFrom, info.validTo, ref.backend, ref.ref, ref.version ?? null,
        input.consentBy, CONSENT_VERSION,
        input.unattendedAccess ?? before?.unattended_access ?? true,
        input.maxDailyAccess ?? before?.max_daily_access ?? 24,
      ]
    );
    // The row keeps its first consent (efirma-consent-states-actual-uses); the
    // one typed now, and the limits it came with, stay in the audit log.
    if (before && input.consentByUserId) {
      const { id, unattended_access, max_daily_access } = inserted.rows[0];
      await registrarAuditoria(client, {
        tenantId: input.tenantId,
        legalEntityId: input.entityId,
        userId: input.consentByUserId,
        action: 'update',
        entityType: 'fiscal_credentials',
        entityId: id,
        oldValues: { ...before },
        newValues: { unattended_access, max_daily_access, consent_by: input.consentBy, consent_version: CONSENT_VERSION },
        reason: 'the e.firma was stored again, with a new consent',
      });
    }
    // SECURITY: whoever approved unattended use approved the credential that was
    // here before. The same certificate stored again keeps its row (ON CONFLICT
    // above), so without this its old approval would come back to life.
    await endGrants(client, entityScope(input.tenantId, input.entityId), {
      by: input.consentBy, reason: 'the e.firma was stored again',
    });
    return inserted.rows[0];
  });
}

// ============================================================
// USE — the only decryption path
// ============================================================

export interface AccessOptions {
  /** 'seal_anexo24': sealing the Anexo 24 catalog or trial balance (EFIRMA-4, #442). */
  purpose: 'sat_auth' | 'seal_anexo24' | 'validation' | 'healthcheck' | 'export';
  actor: string;
  /** true = no human present (scheduler). Subject to policy, and to a person's live approval of `operation`. */
  unattended: boolean;
  /** What an unattended run does with the credential. An unattended access that does not name it is denied. */
  operation?: UnattendedOperation;
  requestId?: string;
}

/**
 * Decrypts the material, runs `fn`, and zeroizes. ALWAYS writes to the
 * access log: success, denial, or error. There is no way to use the
 * credential without leaving a trace.
 */
export async function withCredential<T>(
  entityId: string,
  tenantId: string,
  opts: AccessOptions,
  fn: (material: EfirmaMaterial, row: CredentialRow) => Promise<T>
): Promise<T> {
  const found = await query<CredentialRow>(
    `SELECT ${CREDENTIAL_COLUMNS} FROM fiscal_credentials
     WHERE entity_id = $1 AND tenant_id = $2 AND credential_type = 'efirma' AND status = 'active'`,
    [entityId, tenantId]
  );
  const row = found.rows[0];
  if (!row) {
    throw new CredentialError(
      'There is no active e.firma for this entity. Upload it with: mnemosyne sat cred add'
    );
  }

  /** The approval an unattended access runs under, once it is known. */
  let grantId: string | undefined;
  const deny = async (reason: string, message: string): Promise<never> => {
    await logAccess(row, opts, 'denied', { deniedReason: reason, grantId });
    throw new CredentialAccessDenied(message, reason);
  };

  if (new Date(row.valid_to) <= new Date()) {
    await query(`UPDATE fiscal_credentials SET status = 'expired', updated_at = NOW() WHERE id = $1`, [row.id]);
    return deny('expired', `The e.firma expired on ${new Date(row.valid_to).toISOString().split('T')[0]}.`);
  }
  if (opts.unattended && !row.unattended_access) {
    return deny(
      'unattended_disabled',
      'This credential does not allow unattended use; an operator must be present.'
    );
  }
  // SECURITY (#441): with nobody present, the credential opens only to
  // authenticate with the SAT, for the operation a person approved for this
  // very credential. Checked before the vault, and logged like any denial.
  if (opts.unattended) {
    const live = opts.purpose === 'sat_auth' && opts.operation
      ? await liveGrant(entityScope(row.tenant_id, row.entity_id), opts.operation)
      : null;
    if (live?.credentialId !== row.id) {
      return deny(
        'unattended_not_approved',
        'Nobody approved the unattended use of this e.firma, or that approval ended. An owner or an administrator has to approve it.'
      );
    }
    grantId = live.id;
  }

  // Daily rate limit: an anomalous access pattern is the primary
  // compromise signal when encryption at rest is done right.
  //
  // F02 · E1.3: el techo y la reacción salen del PANEL. El techo efectivo
  // es el MÁS ESTRICTO entre la credencial y efirma_max_accesos_diarios
  // (Math.min, la única dirección en que se combinan techos en esta casa).
  // Al tocarlo, efirma_accion_anomalia decide. Solo el literal 'alertar'
  // deja continuar, y el aviso queda como fila 'denied' informativa en la
  // bitácora (el acceso real registrará su propio 'success' después).
  // Cualquier otro valor —'bloquear', 'bloquear_fuera_horario' mientras la
  // ventana horaria no exista, o un valor desconocido— NIEGA: el lado
  // seguro de una credencial es el candado.
  //
  // With nobody present there is nobody to read the alert, so an unattended
  // access at the cap is denied whatever that policy says (owner's answer 5
  // on #441).
  //
  // The cap counts every use that got past these gates ('success' and
  // 'error'): an 'error' row can still mean the key was decrypted and a
  // signature left the process (the SAT refused it), so a caller that retries
  // on failure must not decrypt without limit. Only 'denied' is left out.
  const used = await query<{ n: string }>(
    `SELECT count(*)::text n FROM fiscal_credential_access_log
     WHERE credential_id = $1 AND outcome IN ('success', 'error') AND accessed_at > NOW() - INTERVAL '24 hours'`,
    [row.id]
  );
  const ctxPanel = { tenantId: row.tenant_id, entityId: row.entity_id };
  const techoPanel = await getPolicyNumber(ctxPanel, 'efirma_max_accesos_diarios');
  const techo = Number.isFinite(techoPanel) && techoPanel > 0
    ? Math.min(row.max_daily_access, techoPanel)
    : row.max_daily_access;
  if (parseInt(used.rows[0].n, 10) >= techo) {
    const accion = await getPolicy(ctxPanel, 'efirma_accion_anomalia');
    if (accion.value === 'alertar' && !opts.unattended) {
      await logAccess(row, opts, 'denied', {
        deniedReason: textIn({ key: 'fiscal_credentials.limit_alert', params: { limit: techo } }, 'en'),
      });
    } else {
      return deny(
        'rate_limit',
        `The limit of ${techo} accesses in 24 h was reached for this credential` +
          (techo < row.max_daily_access ? ` ${textIn({ key: 'fiscal_credentials.firm_limit' }, 'en')}` : '') +
          '.'
      );
    }
  }

  const vault = getVault();
  let blob: Buffer | undefined;
  let material: EfirmaMaterial | undefined;
  try {
    blob = await vault.get(vaultContext(row), {
      ref: row.vault_ref,
      backend: row.vault_backend,
      version: row.vault_version ?? undefined,
    });
    material = deserializeMaterial(blob);
    const result = await fn(material, row);
    await logAccess(row, opts, 'success', { grantId });
    await query(`UPDATE fiscal_credentials SET last_used_at = NOW() WHERE id = $1`, [row.id]);
    return result;
  } catch (err) {
    if (!(err instanceof CredentialAccessDenied)) {
      await logAccess(row, opts, 'error', { grantId, error: err instanceof Error ? err.message : String(err) });
    }
    throw err;
  } finally {
    // The material leaves memory as soon as it is no longer in use.
    zeroize(blob, material?.cer, material?.key);
    if (material) material.password = '';
  }
}

async function logAccess(
  row: CredentialRow,
  opts: AccessOptions,
  outcome: 'success' | 'denied' | 'error',
  extra: { deniedReason?: string; grantId?: string; error?: string } = {}
): Promise<void> {
  await query(
    `INSERT INTO fiscal_credential_access_log (
       credential_id, tenant_id, entity_id, purpose, actor, unattended,
       request_id, source_host, outcome, denied_reason, unattended_grant_id, error
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [
      row.id, row.tenant_id, row.entity_id, opts.purpose, opts.actor, opts.unattended,
      opts.requestId ?? null, process.env.HOSTNAME ?? null,
      outcome, extra.deniedReason ?? null, extra.grantId ?? null, extra.error ?? null,
    ]
  );
}

// ============================================================
// QUERY AND REVOCATION
// ============================================================

export async function getCredentialStatus(entityId: string, tenantId: string) {
  const r = await query<CredentialRow & { cert_subject: string }>(
    `SELECT ${CREDENTIAL_COLUMNS}, cert_subject FROM fiscal_credentials
     WHERE entity_id = $1 AND tenant_id = $2
     ORDER BY status = 'active' DESC, created_at DESC`,
    [entityId, tenantId]
  );
  return r.rows.map((row) => ({
    ...row,
    days_to_expiry: Math.floor((new Date(row.valid_to).getTime() - Date.now()) / 86_400_000),
  }));
}

/** Cryptographic deletion: without the material in the vault, the row is inert. */
export async function revokeCredential(
  entityId: string,
  tenantId: string,
  revokedBy: string,
  auditoria?: { userId: string; reason?: string }
): Promise<void> {
  const found = await query<CredentialRow>(
    `SELECT ${CREDENTIAL_COLUMNS} FROM fiscal_credentials
     WHERE entity_id = $1 AND tenant_id = $2 AND status = 'active'`,
    [entityId, tenantId]
  );
  const row = found.rows[0];
  if (!row) throw new CredentialError('There is no active credential to revoke');

  await getVault().destroy(vaultContext(row), {
    ref: row.vault_ref,
    backend: row.vault_backend,
  });
  await withTransaction(async (client) => {
    await client.query(
      `UPDATE fiscal_credentials SET status = 'revoked', updated_at = NOW() WHERE id = $1`,
      [row.id]
    );
    await endGrants(client, entityScope(tenantId, entityId), { by: revokedBy, reason: 'the e.firma was revoked' });
    // La razón del --reason aterriza aquí: sin este renglón, la bandera que
    // el kernel exige a un verbo que deshace prometería un rastro que no
    // existe. `action: 'update'` porque el vocabulario CHECK de audit_log no
    // tiene 'revoke'; lo que pasó queda en new_values.
    if (auditoria) {
      await registrarAuditoria(client, {
        tenantId,
        legalEntityId: entityId,
        userId: auditoria.userId,
        action: 'update',
        entityType: 'fiscal_credentials',
        entityId: row.id,
        oldValues: { status: 'active' },
        newValues: { status: 'revoked', vault_material: 'destroyed' },
        reason: auditoria.reason,
      });
    }
  });
  await logAccess(row, { purpose: 'export', actor: revokedBy, unattended: false }, 'success');
}

export async function getAccessLog(entityId: string, tenantId: string, limit = 50) {
  const r = await query(
    `SELECT purpose, actor, unattended, outcome, denied_reason, error, accessed_at, unattended_grant_id
     FROM fiscal_credential_access_log
     WHERE entity_id = $1 AND tenant_id = $2
     ORDER BY accessed_at DESC LIMIT ${Math.min(500, Math.max(1, limit))}`,
    [entityId, tenantId]
  );
  return r.rows;
}

export { CertificateParseError };
