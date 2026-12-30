import type pg from 'pg';
import * as crypto from 'node:crypto';
import { withTransaction, query } from '../../database/connection.js';
import { ensureEntityAccounting, type ResultadoContabilidad } from '../accounting/entity-accounting.js';
import { ValidationError, ConflictError, NotFoundError, type KeyedText } from '../../utils/errors.js';
import { SAT_CATALOGS } from '../xml-ingestion/sat-catalogs.js';
import { registrarAuditoria } from '../audit/audit-log.js';
import { parseMinimumWageZone } from '../payroll/mx/minimum-wage-zone.js';
import { entityLocaleOf, fiscalYearStartMonth, jurisdictionOf, type EntityLanguage } from '../jurisdiction/jurisdiction.js';
import { LOCALES, normalizeLocale, type Locale } from '../../utils/locale-tags.js';
import { EMPLOYEE_FISCAL_PATTERNS, maskedIdentifier } from '../payroll/common/employee-service.js';
import { imssRegistrationProblem, parseIncorporationDate, regimeInForce, regimePersonMismatch, regimesFor, rfcPersonType } from './fiscal-identity.js';

// ============================================================
// ENTITY CREATION — the root of the dependency graph
//
// Creating a company used to be a PRIVATE METHOD of the setup wizard
// (src/cli/init/s1-identity.ts). Nothing else in the system could make one:
// no command, no REST route, no importer. Every other capability in the
// product is downstream of an entity existing, so a private constructor put
// the whole catalog behind an interactive prompt.
//
// Two defects travelled with it and are fixed here:
//
//   TENANT SELECTION. The wizard took `ORDER BY created_at ASC LIMIT 1` —
//   the oldest tenant in the installation. In a firm running two practices,
//   every new company silently joined the first one, which is the worst
//   possible outcome for a system whose entire isolation story is RLS. This
//   service takes the tenant EXPLICITLY, and auto-selects only when there is
//   exactly one. With several, it refuses and names them.
//
//   ATTRIBUTION. `created_by` is NOT NULL with no foreign key to users, so
//   the wizard passed the entity's own id — which does not error, and quietly
//   poisons the column every audit and approval feature will read. Creation
//   now attributes to a real user, and when there is none (bootstrap, before
//   any human exists) it attributes to an explicit per-tenant system account
//   instead of to something that is not a user at all.
// ============================================================

export type Country = 'MX' | 'USA';

interface CountryProfile {
  currency: string;
  standard: string;
  taxIdType: string;
  entityType: string;
  taxIdLabel: string;
  /** Shape only. Neither authority publishes a checksum we can verify offline. */
  taxIdPattern: RegExp;
  /**
   * Lo que se GUARDA en legal_entities.incorporation_country, que es CHAR(2).
   *
   * La clave de este catálogo es 'USA' y se insertaba tal cual, así que crear
   * una entidad estadounidense moría con «value too long for type
   * character(2)». Nadie lo había visto porque ninguna prueba, ninguna semilla
   * y ningún dato de ejemplo crea una: el carril de EE. UU. entero —incluido
   * su catálogo de nómina— nunca se había ejecutado.
   *
   * Se guarda el alfa-2 de ISO 3166, que es lo que una columna CHAR(2) pide.
   */
  iso2: string;
}

export const COUNTRY_PROFILES: Record<Country, CountryProfile> = {
  MX: {
    currency: 'MXN',
    standard: 'mx_nif',
    taxIdType: 'rfc',
    entityType: 'sa',
    taxIdLabel: 'RFC',
    // 12 for a moral person, 13 for a physical one. Ñ and & are legal.
    taxIdPattern: /^[A-ZÑ&]{3,4}\d{6}[A-Z0-9]{3}$/,
    iso2: 'MX',
  },
  USA: {
    currency: 'USD',
    standard: 'us_gaap',
    taxIdType: 'ein',
    entityType: 'corporation',
    taxIdLabel: 'EIN',
    taxIdPattern: /^\d{2}-?\d{7}$/,
    iso2: 'US',
  },
};

/** The email the bootstrap system account uses, per tenant. */
export const SYSTEM_USER_EMAIL = 'system@mnemosine.local';

export interface CreateEntityInput {
  name: string;
  taxId: string;
  country: Country;
  /** Defaults to the country's functional currency. */
  currency?: string;
  /** Explicit tenant. Omitted only when the installation has exactly one. */
  tenantId?: string;
  /** The user this creation is attributed to. Omitted only during bootstrap. */
  createdBy?: string;
  /** Passed through to the chart/roles/payroll seeding. */
  estrategia?: 'auto' | 'siempre' | 'nunca';
  /** c_RegimenFiscal code. Optional: a Mexican entity without it only warns. */
  taxRegime?: string;
  /** Postal code of the fiscal address (5 digits). */
  taxPostalCode?: string;
  /** The entity's own CURP, only of a natural person (#1340). */
  curp?: string;
  /** general | northern_border. Omitted: the column default (general), undeclared. */
  minimumWageZone?: string;
  /** 1..12, judged by the country's law (MNE-001-330). Omitted: January. */
  fiscalYearStartMonth?: number;
  /** es-MX | en-US (or es, en), or `auto`. Omitted or `auto`: its jurisdiction's (#651). */
  language?: string;
  /** YYYY-MM-DD, of a company: its first fiscal year starts that day (MNE-001-348). Omitted: not stated, whole years. */
  incorporatedOn?: string;
}

export interface CreateEntityResult {
  entityId: string;
  tenantId: string;
  organizationId: string;
  name: string;
  taxId: string;
  country: Country;
  currency: string;
  accountingStandard: string;
  createdBy: string;
  /** True when attribution fell back to the tenant's system account. */
  attributedToSystem: boolean;
  accounting: ResultadoContabilidad;
  taxRegime: string | null;
  taxPostalCode: string | null;
  /** SECURITY: masked to its last three characters; null when it was not given. */
  curp: string | null;
  /** The first month of its fiscal year, as written in `legal_entities.fiscal_year_start_month`. */
  fiscalYearStartMonth: number;
  /** The day it was incorporated; null when it was not stated. */
  incorporatedOn: string | null;
  /** The language in effect and who decided it (`entityLocaleOf`). */
  language: Locale;
  languageSource: EntityLanguage['source'];
  /** What the entity was created without and will be asked for later. */
  warnings: string[];
}

// ============================================================
// THE ENTITY'S FISCAL PROFILE (#321 · MNE-001-017)
//
// Regime and fiscal postal code, with the shape migration 049 gave customers
// and the same validation `customer tax set` applies: the catalog in
// sat-catalogs.ts, checked here before writing, never by a CHECK in the table.
// ============================================================

export interface EntityTaxProfilePatch {
  taxRegime?: string;
  taxPostalCode?: string;
  /** The IMSS employer registration, the payroll CFDI's RegistroPatronal (#92, MNE-001-278). */
  imssRegistration?: string;
  /** The CURP of an entity that is a natural person, which the payroll CFDI states of its issuer (#1340). */
  curp?: string;
}

export interface EntityTaxProfile {
  tax_regime: string | null;
  tax_regime_name: string | null;
  tax_postal_code: string | null;
}

/** The columns `validateEntityTaxProfile` writes. */
type EntityTaxProfileColumns = {
  tax_regime?: string;
  tax_postal_code?: string;
  imss_registro_patronal?: string;
  curp?: string;
};

const REGIMES = SAT_CATALOGS.REGIMEN_FISCAL as Record<string, string>;

/**
 * Refuses a regime c_RegimenFiscal does not give to the RFC's type of person
 * (#1340, MNE-001-1041; the table and its source: fiscal-identity.ts).
 */
export function assertRegimeFitsRfc(regime: string, taxId: string | null | undefined): void {
  const person = regimePersonMismatch(regime, taxId);
  if (person === null) return;
  throw new ValidationError(
    {
      key: 'error.VALIDATION_ERROR.entity.tax_regime_person_mismatch',
      params: { regime, rfc: String(taxId).trim().toUpperCase(), person, length: person === 'moral' ? 12 : 13, allowed: regimesFor(person).join(', ') },
    },
    'tax_regime'
  );
}

/** Only a natural person has a CURP: the SAT refuses one in the payroll CFDI of a legal person (NOM5, #1340). */
export function assertCurpFitsRfc(taxId: string | null | undefined): void {
  if (rfcPersonType(taxId) === 'fisica') return;
  throw new ValidationError(
    { key: 'error.VALIDATION_ERROR.entity.curp_not_natural_person', params: { taxId: (taxId ?? '').trim() || '-' } },
    'curp'
  );
}

/**
 * The columns to write, validated. An omitted field is left out, not cleared.
 * With the RFC, the regime and the CURP are also judged against its type of person.
 */
export function validateEntityTaxProfile(patch: EntityTaxProfilePatch, taxId?: string | null): EntityTaxProfileColumns {
  const out: EntityTaxProfileColumns = {};
  if (patch.taxRegime !== undefined) {
    const regime = patch.taxRegime.trim();
    if (!REGIMES[regime]) {
      throw new ValidationError(
        `The tax regime '${patch.taxRegime}' is not in c_RegimenFiscal: use a catalog code (601, 612, 626…).`
      );
    }
    // A code catCFDI.xsd still enumerates but the SAT sheet in force does not
    // list is refused at capture (#1340, owner's decision of 21 Dec 2026).
    // SAT_CATALOGS stays whole: it labels stored rows and customers' regimes.
    if (!regimeInForce(regime)) {
      throw new ValidationError(
        { key: 'error.VALIDATION_ERROR.entity.tax_regime_not_in_force', params: { regime, name: REGIMES[regime] } },
        'tax_regime'
      );
    }
    assertRegimeFitsRfc(regime, taxId);
    out.tax_regime = regime;
  }
  if (patch.taxPostalCode !== undefined) {
    const cp = patch.taxPostalCode.trim();
    if (!/^\d{5}$/.test(cp)) {
      throw new ValidationError(`The postal code '${patch.taxPostalCode}' is not 5 digits.`);
    }
    out.tax_postal_code = cp;
  }
  if (patch.imssRegistration !== undefined) {
    // NOTE: an IMSS registration is 11 characters, the width the IDSE batch
    // writes it in (imss-idse-adapter.ts); its printed form carries hyphens.
    // Its eleventh is the check digit, computed as IMSS's SUA validator does
    // (fiscal-identity.ts, MNE-001-1041). The refusal never names the digit
    // it should be: a typo is not to be "fixed" into another number.
    const registration = patch.imssRegistration.toUpperCase().replace(/[\s-]/g, '');
    const problem = imssRegistrationProblem(registration);
    if (problem !== null) {
      const key = problem === 'shape'
        ? 'error.VALIDATION_ERROR.entity.imss_registration_invalid'
        : 'error.VALIDATION_ERROR.entity.imss_registration_check_digit';
      throw new ValidationError({ key, params: { value: patch.imssRegistration } }, 'imss_registro_patronal');
    }
    out.imss_registro_patronal = registration;
  }
  if (patch.curp !== undefined) {
    const curp = patch.curp.trim().toUpperCase();
    // SECURITY: the refusal does not repeat the value: it is personal data and a log keeps it.
    if (!EMPLOYEE_FISCAL_PATTERNS.curp.test(curp)) {
      throw new ValidationError({ key: 'error.VALIDATION_ERROR.entity.curp_invalid' }, 'curp');
    }
    if (taxId !== undefined) assertCurpFitsRfc(taxId);
    out.curp = curp;
  }
  return out;
}

const maskedCurp = (curp: string | null | undefined): string | null => (curp ? maskedIdentifier(curp) : null);

function profileOf(row: { tax_regime: string | null; tax_postal_code: string | null }): EntityTaxProfile {
  return {
    tax_regime: row.tax_regime,
    tax_regime_name: row.tax_regime ? (REGIMES[row.tax_regime] ?? null) : null,
    tax_postal_code: row.tax_postal_code,
  };
}

/**
 * Reads the fiscal profile, scoped to the tenant: outside it is a 404.
 * SECURITY: the CURP comes masked to its last three characters, as an
 * employee's does; the whole one never leaves the service.
 */
export async function getEntityTaxProfile(
  entityId: string,
  tenantId: string
): Promise<EntityTaxProfile & { curp: string | null; incorporated_on: string | null }> {
  const r = await query<{ tax_regime: string | null; tax_postal_code: string | null; curp: string | null; incorporated_on: string | null }>(
    'SELECT tax_regime, tax_postal_code, curp, incorporated_on::text AS incorporated_on FROM legal_entities WHERE id = $1 AND tenant_id = $2',
    [entityId, tenantId]
  );
  if (r.rows.length === 0) throw new NotFoundError('Legal entity', entityId);
  return { ...profileOf(r.rows[0]), curp: maskedCurp(r.rows[0].curp), incorporated_on: r.rows[0].incorporated_on };
}

/**
 * Sets the regime, the postal code, the employer registration or the CURP of
 * an active entity, validated before the transaction opens, with the tenant in
 * the UPDATE and the change audited, the CURP masked. The regime and the CURP
 * against the RFC need the stored RFC, so those checks run on the locked row,
 * before the UPDATE (MNE-001-1041, #1340). With `client`, inside the caller's
 * transaction: `entity edit` writes all it was given in one, or nothing.
 */
export async function updateEntityTaxProfile(
  entityId: string,
  tenantId: string,
  patch: EntityTaxProfilePatch,
  audit: { userId: string; tenantId: string; reason?: string },
  client?: pg.PoolClient
): Promise<EntityTaxProfile & { imss_registro_patronal?: string; curp?: string | null }> {
  const changes = validateEntityTaxProfile(patch);
  const columns = Object.keys(changes) as Array<keyof typeof changes>;
  if (columns.length === 0) {
    throw new ValidationError({ key: 'platform.entity.edit.nothing_to_set' });
  }

  const write = async (client: pg.PoolClient): Promise<EntityTaxProfile & { imss_registro_patronal?: string; curp?: string | null }> => {
    const before = await client.query<{ tax_id: string | null; tax_regime: string | null; tax_postal_code: string | null; curp: string | null }>(
      `SELECT tax_id, tax_regime, tax_postal_code, curp FROM legal_entities
        WHERE id = $1 AND tenant_id = $2 AND is_active = true FOR UPDATE`,
      [entityId, tenantId]
    );
    if (before.rows.length === 0) throw new NotFoundError('Active legal entity', entityId);
    const { tax_id: taxId, curp: oldCurp, ...old } = before.rows[0];
    if (changes.tax_regime !== undefined) assertRegimeFitsRfc(changes.tax_regime, taxId);
    if (changes.curp !== undefined) assertCurpFitsRfc(taxId);

    const sets = columns.map((c, i) => `${c} = $${i + 3}`).join(', ');
    const updated = await client.query(
      `UPDATE legal_entities SET ${sets}, updated_at = NOW()
        WHERE id = $1 AND tenant_id = $2 AND is_active = true`,
      [entityId, tenantId, ...columns.map((c) => changes[c])]
    );
    if (updated.rowCount !== 1) {
      throw new ConflictError(`Legal entity ${entityId} changed while its fiscal profile was being set.`);
    }

    await registrarAuditoria(client, {
      tenantId: audit.tenantId,
      legalEntityId: entityId,
      userId: audit.userId,
      action: 'update',
      entityType: 'legal_entities',
      entityId,
      // SECURITY: the CURP goes to the trail masked, and only when it is what changed.
      oldValues: changes.curp === undefined ? { ...old } : { ...old, curp: maskedCurp(oldCurp) },
      newValues: changes.curp === undefined ? changes : { ...changes, curp: maskedCurp(changes.curp) },
      reason: audit.reason,
    });

    const registration = changes.imss_registro_patronal;
    return {
      ...profileOf({ ...old, ...changes }),
      ...(registration ? { imss_registro_patronal: registration } : {}),
      ...(changes.curp ? { curp: maskedCurp(changes.curp) } : {}),
    };
  };
  return client ? write(client) : withTransaction(write);
}

// ============================================================
// THE ENTITY'S LANGUAGE (#651 · MNE-001-467)
//
// The one writer of `legal_entities.language`. Who reads it asks
// `entityLocaleOf` (jurisdiction.ts), never the column.
// ============================================================

/** The word that gives the choice back to the jurisdiction: the column goes to NULL. */
export const ENTITY_LANGUAGE_AUTO = 'auto';

/** What to store for a typed language: the canonical tag, null for `auto`, undefined when it is not one of ours. */
export function readEntityLanguage(raw: string): Locale | null | undefined {
  if (raw.trim().toLowerCase() === ENTITY_LANGUAGE_AUTO) return null;
  return normalizeLocale(raw) ?? undefined;
}

/** The refusal of an unsupported language, shared by the service and the terminal, which exits with the usage code. */
export function entityLanguageRefusal(raw: string): KeyedText {
  return {
    key: 'error.VALIDATION_ERROR.entity.language_unsupported',
    params: { value: raw, supported: [...LOCALES, ENTITY_LANGUAGE_AUTO].join(', ') },
  };
}

function parseEntityLanguage(raw: string): Locale | null {
  const language = readEntityLanguage(raw);
  if (language === undefined) throw new ValidationError(entityLanguageRefusal(raw), 'language');
  return language;
}

export interface EntityLanguageUpdate {
  language: Locale;
  language_source: EntityLanguage['source'];
  /** False when the column already held the value: nothing was written or audited. */
  changed: boolean;
}

/**
 * Sets the language of an active entity, or gives it back to its jurisdiction
 * with `auto`: judged before the transaction opens, scoped to the tenant and
 * audited with the stored values, NULL included. With `client`, inside the
 * caller's transaction.
 */
export async function setEntityLanguage(
  entityId: string,
  tenantId: string,
  value: string,
  audit: { userId: string; tenantId: string; reason?: string },
  client?: pg.PoolClient
): Promise<EntityLanguageUpdate> {
  const language = parseEntityLanguage(value);
  const write = async (client: pg.PoolClient): Promise<EntityLanguageUpdate> => {
    const before = await client.query<{ language: string | null; incorporation_country: string }>(
      `SELECT language, incorporation_country FROM legal_entities
        WHERE id = $1 AND tenant_id = $2 AND is_active = true FOR UPDATE`,
      [entityId, tenantId]
    );
    if (before.rows.length === 0) throw new NotFoundError('Active legal entity', entityId);
    const old = before.rows[0];
    const effective = entityLocaleOf({ ...old, language });
    const result = { language: effective.tag, language_source: effective.source };
    if (old.language === language) return { ...result, changed: false };

    const updated = await client.query(
      `UPDATE legal_entities SET language = $3, updated_at = NOW()
        WHERE id = $1 AND tenant_id = $2 AND is_active = true`,
      [entityId, tenantId, language]
    );
    if (updated.rowCount !== 1) {
      throw new ConflictError(`Legal entity ${entityId} changed while its language was being set.`);
    }
    await registrarAuditoria(client, {
      tenantId: audit.tenantId,
      legalEntityId: entityId,
      userId: audit.userId,
      action: 'update',
      entityType: 'legal_entities',
      entityId,
      oldValues: { language: old.language },
      newValues: { language },
      reason: audit.reason,
    });
    return { ...result, changed: true };
  };
  return client ? write(client) : withTransaction(write);
}

export function normalizeTaxId(taxId: string, country: Country): string {
  const profile = COUNTRY_PROFILES[country];
  const normalized = taxId.trim().toUpperCase().replace(/[\s-]/g, '');
  if (!profile.taxIdPattern.test(normalized)) {
    throw new ValidationError(
      `"${taxId}" is not a valid ${profile.taxIdLabel} for ${country}. ` +
        (country === 'MX'
          ? 'An RFC is 3 letters (moral) or 4 (physical), 6 digits of date, and 3 of homoclave.'
          : 'An EIN is nine digits, optionally written as NN-NNNNNNN.')
    );
  }
  return normalized;
}

/**
 * Resolves which tenant the entity belongs to. Explicit wins; with exactly one
 * tenant in the installation that one is used; with several it refuses rather
 * than guessing, because guessing here merges two firms' books under one RLS
 * scope and nothing downstream can detect that it happened.
 */
export async function resolveTenantForCreation(
  client: pg.PoolClient,
  tenantId: string | undefined,
  entityName: string
): Promise<{ tenantId: string; created: boolean }> {
  if (tenantId) {
    const found = await client.query<{ id: string }>(
      'SELECT id FROM public.tenants WHERE id = $1',
      [tenantId]
    );
    if (found.rows.length === 0) throw new NotFoundError('Tenant', tenantId);
    return { tenantId, created: false };
  }

  const all = await client.query<{ id: string; name: string }>(
    'SELECT id, name FROM public.tenants ORDER BY created_at ASC'
  );
  if (all.rows.length === 1) return { tenantId: all.rows[0].id, created: false };
  if (all.rows.length > 1) {
    throw new ValidationError(
      'This installation has more than one tenant, so the firm must be named explicitly ' +
        'with --tenant. Choosing for you would put this company in another firm\'s books:\n' +
        all.rows.map((t) => `  - ${t.name} → ${t.id}`).join('\n')
    );
  }

  const slug = entityName.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40) || 'principal';
  const created = await client.query<{ id: string }>(
    `INSERT INTO public.tenants (name, subdomain, schema_name, plan)
     VALUES ($1, $2, 'public', 'professional') RETURNING id`,
    [entityName, slug]
  );
  return { tenantId: created.rows[0].id, created: true };
}

/**
 * The account bootstrap writes are attributed to when no human exists yet.
 * Explicit and inspectable: a row created by setup says so, instead of
 * pointing at an id that is not a user.
 */
export async function ensureSystemUser(
  client: pg.PoolClient,
  tenantId: string
): Promise<string> {
  const existing = await client.query<{ id: string }>(
    'SELECT id FROM public.users WHERE tenant_id = $1 AND email = $2',
    [tenantId, SYSTEM_USER_EMAIL]
  );
  if (existing.rows.length > 0) return existing.rows[0].id;

  // Not a login: the hash is random and no flow accepts this address. It
  // exists to give attribution a real referent.
  const created = await client.query<{ id: string }>(
    `INSERT INTO public.users (tenant_id, email, password_hash, first_name, last_name, is_active, roles)
     VALUES ($1, $2, $3, 'Mnemosine', 'Setup', false, '["system"]'::jsonb)
     RETURNING id`,
    [tenantId, SYSTEM_USER_EMAIL, crypto.randomBytes(32).toString('hex')]
  );
  return created.rows[0].id;
}

/**
 * Creates a legal entity and everything it needs to post its first document:
 * tenant, organization, the entity itself, then the chart of accounts, the
 * account roles and the payroll GL mapping — all in ONE transaction, so an
 * entity is never left half-configured.
 */
export async function createEntity(
  input: CreateEntityInput,
  options: { client?: pg.PoolClient } = {}
): Promise<CreateEntityResult> {
  const name = input.name.trim();
  if (!name) throw new ValidationError('The legal entity needs a name.');

  const profile = COUNTRY_PROFILES[input.country];
  if (!profile) {
    throw new ValidationError(
      `Unsupported country "${input.country}". Supported: ${Object.keys(COUNTRY_PROFILES).join(', ')}.`
    );
  }
  const taxId = normalizeTaxId(input.taxId, input.country);
  const currency = input.currency ?? profile.currency;
  const fiscal = validateEntityTaxProfile(input, taxId);
  const taxRegime = fiscal.tax_regime ?? null;
  const taxPostalCode = fiscal.tax_postal_code ?? null;
  const minimumWageZone = input.minimumWageZone === undefined ? null : parseMinimumWageZone(input.minimumWageZone);
  const language = input.language === undefined ? null : parseEntityLanguage(input.language);
  const incorporatedOn = input.incorporatedOn === undefined ? null : parseIncorporationDate(input.incorporatedOn, taxId);
  const effectiveLanguage = entityLocaleOf({ incorporation_country: profile.iso2, language });
  // The calendar asks the same rule (ensureFiscalYear): a Mexican entity in July is refused here, before any write.
  const fiscalYearStart = fiscalYearStartMonth(
    jurisdictionOf({ incorporation_country: profile.iso2, accounting_standard: profile.standard }).fiscal,
    input.fiscalYearStartMonth
  );

  // NOTE: a Mexican entity without a regime is created anyway. Every entity
  // that exists today lacks it, and refusing the new ones would not fix those.
  const warnings: string[] = [];
  if (input.country === 'MX' && (!taxRegime || !taxPostalCode)) {
    const missing = [!taxRegime && 'tax regime', !taxPostalCode && 'fiscal postal code'].filter(Boolean);
    warnings.push(
      `Created without ${missing.join(' and ')}: withholdings, provisional ISR and the payroll CFDI ` +
        `read them. Set them with: mnemosine entity edit ${taxId} --tax-regime <code> --tax-postal-code <cp>`
    );
  }

  const run = async (client: pg.PoolClient): Promise<CreateEntityResult> => {
    const { tenantId } = await resolveTenantForCreation(client, input.tenantId, name);
    // SECURITY: everything below belongs to that tenant, so under mnemosine_app it
    // is written in its context, local to this transaction, as createTenant does
    // (MNE-001-1223). Only when none is set: a caller already scoped to another
    // tenant keeps its scope, and the policies refuse it.
    await client.query(
      `SELECT set_config('app.current_tenant', $1, true)
        WHERE COALESCE(current_setting('app.current_tenant', true), '') = ''`,
      [tenantId]
    );

    const duplicate = await client.query<{ id: string; name: string }>(
      'SELECT id, name FROM legal_entities WHERE tenant_id = $1 AND tax_id = $2',
      [tenantId, taxId]
    );
    if (duplicate.rows.length > 0) {
      throw new ConflictError(
        `${profile.taxIdLabel} ${taxId} already belongs to "${duplicate.rows[0].name}" in this tenant.`
      );
    }

    const attributedToSystem = !input.createdBy;
    const createdBy = input.createdBy ?? (await ensureSystemUser(client, tenantId));

    const org = await client.query<{ id: string }>(
      `INSERT INTO organizations (tenant_id, name, type)
       VALUES ($1, $2, 'operating') RETURNING id`,
      [tenantId, name]
    );

    const entity = await client.query<{ id: string }>(
      `INSERT INTO legal_entities (
         organization_id, tenant_id, name, entity_type, tax_id, tax_id_type,
         incorporation_country, functional_currency, accounting_standard,
         minimum_wage_zone, minimum_wage_zone_declared_at,
         fiscal_year_start_month, tax_regime, tax_postal_code, curp, language, incorporated_on
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,
         COALESCE($10::text, 'general'), CASE WHEN $10::text IS NULL THEN NULL ELSE NOW() END,
         $11,$12,$13,$14,$15,$16) RETURNING id`,
      [
        org.rows[0].id, tenantId, name, profile.entityType, taxId,
        profile.taxIdType, profile.iso2, currency, profile.standard,
        minimumWageZone, fiscalYearStart, taxRegime, taxPostalCode, fiscal.curp ?? null, language, incorporatedOn,
      ]
    );
    const entityId = entity.rows[0].id;

    const accounting = await ensureEntityAccounting(entityId, tenantId, createdBy, {
      client,
      estrategia: input.estrategia ?? 'auto',
    });

    return {
      entityId,
      tenantId,
      organizationId: org.rows[0].id,
      name,
      taxId,
      country: input.country,
      currency,
      accountingStandard: profile.standard,
      createdBy,
      attributedToSystem,
      accounting,
      taxRegime,
      taxPostalCode,
      curp: maskedCurp(fiscal.curp),
      fiscalYearStartMonth: fiscalYearStart,
      incorporatedOn,
      language: effectiveLanguage.tag,
      languageSource: effectiveLanguage.source,
      warnings,
    };
  };

  return options.client ? run(options.client) : withTransaction(run);
}

type EntityAudit = { userId: string; tenantId: string; reason?: string };

/** Archives an entity. Nothing is ever deleted: its ledger has to survive. */
export async function archiveEntity(entityId: string, tenantId: string, audit: EntityAudit): Promise<{ name: string }> {
  return setEntityActive(entityId, tenantId, false, audit);
}

/** Puts an archived entity back in service. */
export async function restoreEntity(entityId: string, tenantId: string, audit: EntityAudit): Promise<{ name: string }> {
  return setEntityActive(entityId, tenantId, true, audit);
}

/**
 * The one writer of `legal_entities.is_active`. The UPDATE carries the tenant
 * and the state it starts from, and the audit row goes in its transaction
 * (MNE-001-639). Outside the tenant is a 404; already there is a 409.
 */
async function setEntityActive(
  entityId: string,
  tenantId: string,
  active: boolean,
  audit: EntityAudit
): Promise<{ name: string }> {
  return withTransaction(async (client) => {
    const updated = await client.query<{ name: string }>(
      `UPDATE legal_entities SET is_active = $3, updated_at = NOW()
        WHERE id = $1 AND tenant_id = $2 AND is_active = NOT $3::boolean RETURNING name`,
      [entityId, tenantId, active]
    );
    if (updated.rowCount !== 1) {
      const there = await client.query<{ name: string }>(
        'SELECT name FROM legal_entities WHERE id = $1 AND tenant_id = $2',
        [entityId, tenantId]
      );
      if (there.rows.length === 0) throw new NotFoundError('Legal entity', entityId);
      throw new ConflictError({
        key: active ? 'entity.restore.already_active' : 'entity.archive.already_archived',
        params: { name: there.rows[0].name },
      });
    }

    await registrarAuditoria(client, {
      tenantId: audit.tenantId,
      legalEntityId: entityId,
      userId: audit.userId,
      action: 'update',
      entityType: 'legal_entities',
      entityId,
      oldValues: { is_active: !active },
      newValues: { is_active: active },
      reason: audit.reason,
    });
    return updated.rows[0];
  });
}
