import fs from 'node:fs';
import path from 'node:path';
import { checkSoDViolations } from '../api/rest/middleware/auth.js';
import { query, withTenant, withTransaction } from '../database/connection.js';
import {
  CI_COLLATION, CI_COLLATION_STAND_IN, COLLATION_COLUMNS, readCollation, type CollationRow,
} from '../database/ci-collation.js';
import { REQUIRED_BUCKETS } from '../services/payroll/common/payroll-account-mapping-seed.js';
import { sqlFiscalJurisdiction, sqlKeepsMexicanBooks } from '../services/jurisdiction/jurisdiction.js';
import { LEGAL_PARAMETER_READERS } from '../services/jurisdiction/legal-parameter-readers.js';
import { isLegalFigure } from '../services/jurisdiction/legal-parameters.js';
import { daysRunningAt, toCalendarDate } from '../utils/calendar-date.js';
import { LocalFileVault, SecretVaultError, getVault, vaultBackendName } from '../services/vault/index.js';
import { VaultKeyError, readKeyFile } from '../services/vault/key-file.js';
import { locateSecret, type SecretLocation } from '../services/vault/local-file.js';
import { KEY_REFUSAL_KEYS } from '../services/vault/refusal-keys.js';
import { xmllintVersion } from '../services/sat/anexo24/official-xsd.js';
import {
  censusWithholdingLayout,
  describeWithholdingPlan,
  needsSync,
} from '../services/accounting/withholding-accounts.js';
import { backInForceCommand, databaseIdentity, unprovenDatabase } from '../database/back-in-force.js';
import { groupingCodesState } from '../services/accounting/sat-agrupadores.js';
import { RECEIVED_IEPS_CREDITABLE_ROLE, RECEIVED_IEPS_PENDING_ROLE } from '../services/accounting/ieps-roles.js';
import { getPolicy } from '../services/policy/policy-service.js';
import { isUnknownPolicyValue } from '../services/policy/policy-hint.js';
import { censusUnreadableAnswers, entitiesOnRetiredOption } from '../services/policy/unreadable-answers.js';
import type { AppError } from '../utils/errors.js';
import { censusVatWithoutDocument } from '../services/accounting/vat-support.js';
import { censusPayrollCfdiData } from '../services/payroll/mx/payroll-cfdi-census.js';
import { censusRiskPremiumOfNextPeriod, riskPremiumCommand } from '../services/payroll/mx/risk-premium-of-next-period.js';
import { config } from '../config/index.js';
import { isLocalHost, defaultSslMode } from '../database/ssl.js';
import { DB_PROVIDERS } from '../database/providers.js';
import { listProfiles, resolveFailoverChain } from './providers/config.js';
import { credentialState } from './providers/credential-state.js';
import { isTrialEndpoint, NVIDIA_TRIAL_HOST } from './providers/trial-endpoint.js';
import { scanOrphans, type Orphan } from './orphan-scan.js';
import {
  detectMemoryConflicts,
  detectPolicyContradictions,
  detectStrandedMemory,
  digestCoverage,
} from './memory-service.js';
import { t, type TranslationKey } from '../i18n/index.js';

// ============================================================
// DOCTOR — health diagnostics
// Answers "why isn't it working?" without reading code. Each
// check says what is wrong AND the command that fixes it; never
// just the symptom.
// ============================================================

export type CheckLevel = 'ok' | 'warn' | 'fail';

/**
 * WHAT A CHECK IS, AS OPPOSED TO WHAT IT IS CALLED (#153, decision 3).
 *
 * `id` is the identity and `name` is the label. Neither replaces the other and
 * neither is going away: whoever groups, filters, silences or tracks a check
 * over time keys on `id`, and whoever reads the screen reads `name`.
 *
 * The id is kebab-case English, and it names what the check MEASURES rather
 * than how the check says it. That distinction is the whole point: `name` is
 * prose — every label comes from the i18n catalogue, by a key of its id
 * (`doctor.check.<id>`, MNE-001-813) — and translating a label must not rename
 * the thing it labels.
 * Deriving the id from the label with a slugify would tie the identity back to
 * the prose, which is exactly the defect #253 closed one layer up, where a
 * report's key had been its translated title.
 *
 * Identity and label are declared TOGETHER, once per check, and every branch
 * spreads the same pair. A check with seven returns used to repeat its name
 * seven times; repeating an id alongside it is how the fourth branch ends up
 * reporting a different check from its siblings — and unlike a mistyped label,
 * a mistyped id is invisible on screen.
 */
export interface CheckIdentity {
  readonly id: string;
  readonly name: string;
}

export interface CheckResult {
  /** Stable machine identity. See `CheckIdentity`. */
  id: string;
  /** Human label, localizable. See `CheckIdentity`. */
  name: string;
  level: CheckLevel;
  detail: string;
  /** Concrete command or action when something is wrong. */
  fix?: string;
}

/**
 * THE IDENTITY OF EVERY CHECK THIS MODULE PRODUCES, IN ONE PLACE.
 *
 * Written here rather than at each `return` so that the whole surface can be
 * read — and reviewed for collisions — without walking 1 500 lines, and so a
 * test can enumerate it. The lookup-table checks are the one exception: their
 * identity already exists as the table they interrogate, so it lives in
 * `LOOKUP_TABLES` next to that table instead of being copied here.
 *
 * Each `name` is a getter over `doctor.check.<id with _>` (MNE-001-813), so
 * every spread of an identity reads the label in the language of the run,
 * while the id stays a literal: the key follows the identity, never the prose.
 */
export const CHECK_IDENTITIES = {
  database: { id: 'database-connection', get name(): string { return t('doctor.check.database_connection'); } },
  textOrder: { id: 'database-text-collation', get name(): string { return t('doctor.check.database_text_collation'); } },
  migrations: { id: 'migrations-applied', get name(): string { return t('doctor.check.migrations_applied'); } },
  entities: { id: 'active-legal-entities', get name(): string { return t('doctor.check.active_legal_entities'); } },
  accountRoles: { id: 'account-roles-seeded', get name(): string { return t('doctor.check.account_roles_seeded'); } },
  policyAnswers: { id: 'policy-answers-readable', get name(): string { return t('doctor.check.policy_answers_readable'); } },
  withheldVatMonth: { id: 'withheld-vat-credit-month', get name(): string { return t('doctor.check.withheld_vat_credit_month'); } },
  withholdingAccounts: { id: 'withholding-roles-follow-layout', get name(): string { return t('doctor.check.withholding_roles_follow_layout'); } },
  receivedIepsRoles: { id: 'creditable-ieps-can-post', get name(): string { return t('doctor.check.creditable_ieps_can_post'); } },
  riskPremium: { id: 'risk-premium-of-next-pay-period', get name(): string { return t('doctor.check.risk_premium_of_next_pay_period'); } },
  payrollCfdiData: { id: 'payroll-cfdi-data-recorded', get name(): string { return t('doctor.check.payroll_cfdi_data_recorded'); } },
  vatWithoutDocument: { id: 'bill-vat-has-its-document', get name(): string { return t('doctor.check.bill_vat_has_its_document'); } },
  cliConsistency: { id: 'cli-surface-baseline', get name(): string { return t('doctor.check.cli_surface_baseline'); } },
  connectionTransport: { id: 'database-transport-security', get name(): string { return t('doctor.check.database_transport_security'); } },
  tenantIsolation: { id: 'rls-enforced-on-connection', get name(): string { return t('doctor.check.rls_enforced_on_connection'); } },
  pendingWork: { id: 'work-awaiting-a-human', get name(): string { return t('doctor.check.work_awaiting_a_human'); } },
  credentials: { id: 'fiscal-credential-expiry', get name(): string { return t('doctor.check.fiscal_credential_expiry'); } },
  modelProvider: { id: 'default-provider-usable', get name(): string { return t('doctor.check.default_provider_usable'); } },
  encryptionKey: { id: 'encryption-key-strength', get name(): string { return t('doctor.check.encryption_key_strength'); } },
  vaultBackend: { id: 'vault-backend-usable', get name(): string { return t('doctor.check.vault_backend_usable'); } },
  retiredContalinkKey: { id: 'global-contalink-key-unread', get name(): string { return t('doctor.check.global_contalink_key_unread'); } },
  orphanedCapability: { id: 'unreachable-capability', get name(): string { return t('doctor.check.unreachable_capability'); } },
  ledgerIntegrity: { id: 'balances-match-posted-lines', get name(): string { return t('doctor.check.balances_match_posted_lines'); } },
  reopenedPeriods: { id: 'periods-left-open', get name(): string { return t('doctor.check.periods_left_open'); } },
  permissionConflicts: { id: 'conflicting-permissions', get name(): string { return t('doctor.check.conflicting_permissions'); } },
  bankStatements: { id: 'bank-statement-lines-present', get name(): string { return t('doctor.check.bank_statement_lines_present'); } },
  guaranteeTriggers: { id: 'guarantee-triggers-always-on', get name(): string { return t('doctor.check.guarantee_triggers_always_on'); } },
  auditorRole: { id: 'auditor-role-privileges', get name(): string { return t('doctor.check.auditor_role_privileges'); } },
  memoryConflicts: { id: 'contradicting-precedents', get name(): string { return t('doctor.check.contradicting_precedents'); } },
  memoryVisibility: { id: 'precedents-outside-digest', get name(): string { return t('doctor.check.precedents_outside_digest'); } },
  memoryVsPolicies: { id: 'precedent-contradicts-policy', get name(): string { return t('doctor.check.precedent_contradicts_policy'); } },
  xsdValidator: { id: 'anexo24-xsd-validator-on-path', get name(): string { return t('doctor.check.anexo24_xsd_validator_on_path'); } },
  groupingCodes: { id: 'sat-grouping-codes-loaded', get name(): string { return t('doctor.check.sat_grouping_codes_loaded'); } },
  legalParameters: { id: 'legal-parameters-in-force-today', get name(): string { return t('doctor.check.legal_parameters_in_force_today'); } },
} as const satisfies Record<string, CheckIdentity>;

export interface DoctorReport {
  checks: CheckResult[];
  /** fail = the system cannot operate; warn = operates degraded. */
  worst: CheckLevel;
}

export interface DoctorDeps {
  migrationsDir?: string;
  cwd?: string;
  /** Injectable to test without touching disk or network. */
  now?: Date;
  /**
   * An already computed `checkConsistenciaCli()`. It is the costly part of a
   * cold `runDoctor` —it loads the whole CLI— and it reads neither the
   * database nor `cwd`, so the unit suite computes it once per run in its
   * globalSetup and hands it here. The CLI never passes it.
   */
  cliConsistency?: CheckResult;
}

export async function runDoctor(deps: DoctorDeps = {}): Promise<DoctorReport> {
  const checks: CheckResult[] = [];

  checks.push(await checkDatabase());
  // Without a database the remaining checks mean nothing.
  if (checks[0].level !== 'fail') {
    checks.push(await checkTextOrder());
    checks.push(await checkMigrations(deps));
    checks.push(await checkEntities());
    checks.push(await checkAccountRoles());
    checks.push(await checkPolicyAnswers());
    checks.push(await overThePanel(CHECK_IDENTITIES.withheldVatMonth, () => checkWithheldVatCreditMonth()));
    checks.push(await overThePanel(CHECK_IDENTITIES.withholdingAccounts, () => checkWithholdingAccounts()));
    checks.push(await overThePanel(CHECK_IDENTITIES.receivedIepsRoles, () => checkReceivedIepsRoles()));
    checks.push(await checkRiskPremiumOfNextPeriod(toCalendarDate(deps.now ?? new Date())));
    checks.push(await checkPayrollCfdiData());
    checks.push(await overThePanel(CHECK_IDENTITIES.vatWithoutDocument, () => checkVatWithoutDocument()));
    checks.push(...(await checkLookupTables()));
    checks.push(await checkLegalParametersInForce(toCalendarDate(deps.now ?? new Date())));
    checks.push(await checkGroupingCodes(deps.now ?? new Date()));
    checks.push(checkOrphanedCapability(deps));
    checks.push(checkConnectionTransport());
    checks.push(deps.cliConsistency ?? (await checkConsistenciaCli()));
    checks.push(await checkTenantIsolation());
    checks.push(await checkLedgerIntegrity());
    checks.push(await checkSelloDeGarantias());
    checks.push(await checkExtractosCompletos());
    checks.push(await checkRolAuditor());
    checks.push(await checkPermisosEnConflicto());
    checks.push(await checkReopenedPeriods());
    checks.push(await checkPendingWork());
    // La memoria del despacho, después del trabajo pendiente porque es la
    // otra mitad del lazo del agente: lo que está por decidir y lo que ya se
    // decidió. Las tres van juntas y en este orden — primero el criterio que
    // se contradice, luego el que no llega al prompt, luego el que choca con
    // el panel — que es el orden en que hacen daño.
    checks.push(await checkMemoryConflicts());
    checks.push(await overThePanel(CHECK_IDENTITIES.memoryVisibility, () => checkMemoryVisibility()));
    checks.push(await checkMemoryAgainstPolicies());
    checks.push(await checkCredentials(deps.now ?? new Date()));
  }
  checks.push(checkModelProvider(deps.cwd));
  checks.push(checkEncryptionKey());
  checks.push(await checkVaultBackend(checks[0].level !== 'fail'));
  checks.push(checkRetiredContalinkKey());
  checks.push(checkXsdValidator());

  const worst: CheckLevel = checks.some((c) => c.level === 'fail')
    ? 'fail'
    : checks.some((c) => c.level === 'warn')
      ? 'warn'
      : 'ok';
  return { checks, worst };
}

export async function checkDatabase(): Promise<CheckResult> {
  try {
    const r = await query<{ v: string }>('SELECT version() AS v');
    const version = r.rows[0].v.split(' ').slice(0, 2).join(' ');
    return { ...CHECK_IDENTITIES.database, level: 'ok', detail: version };
  } catch (err) {
    return {
      ...CHECK_IDENTITIES.database,
      level: 'fail',
      detail: t('doctor.database.no_connection', { message: (err as Error).message }),
      fix: t('doctor.database.fix', { command: 'docker compose up -d postgres' }),
    };
  }
}

/**
 * MNE-001-786 · whether the database sorts text by the collation a deployment
 * declares (docs/RUNBOOK.md): en_US.utf8, or its ICU stand-in. It only reads;
 * the order is fixed when a database is created.
 *
 * NOTE: a warning at most. The books are the same in any order; what moves is
 * a list ordered by text. The stand-in is `ok` and says where it differs: it
 * is what docker-compose.yml creates, and there is nothing to remedy.
 */
export async function checkTextOrder(): Promise<CheckResult> {
  // The name is not enough: a C library may take LANG=en_US.utf8 and still
  // compare bytes, as the postgres:15-alpine image is said to do (#984). So the
  // database is also asked to compare: by byte, «B» goes before «a».
  const r = await query<CollationRow & { linguistic: boolean }>(
    `SELECT ${COLLATION_COLUMNS}, 'a' < 'B' AS linguistic
       FROM pg_database d WHERE d.datname = current_database()`
  );
  const { order, name } = readCollation(r.rows[0]);
  const says = { name, declared: CI_COLLATION, standIn: CI_COLLATION_STAND_IN };

  if (order === 'stand-in') {
    return { ...CHECK_IDENTITIES.textOrder, level: 'ok', detail: t('doctor.text_order.stand_in', says) };
  }
  if (order === 'ci' && r.rows[0].linguistic) {
    return { ...CHECK_IDENTITIES.textOrder, level: 'ok', detail: t('doctor.text_order.declared', says) };
  }
  return {
    ...CHECK_IDENTITIES.textOrder,
    level: 'warn',
    detail: order === 'ci' ? t('doctor.text_order.by_byte', says) : t('doctor.text_order.other', says),
    fix: t('doctor.text_order.fix', {
      clause: `TEMPLATE template0 LOCALE_PROVIDER icu ICU_LOCALE '${CI_COLLATION_STAND_IN}'`,
    }),
  };
}

export async function checkMigrations(deps: DoctorDeps): Promise<CheckResult> {
  // Anchored to this module, not to process.cwd(): running the CLI from
  // another directory used to report "missing migrations" that were applied.
  // __dirname is src/ai in dev and dist/ai in a build; both resolve correctly.
  const dir = deps.migrationsDir ?? path.join(__dirname, '../database/migrations');
  let onDisk: string[] = [];
  try {
    onDisk = fs.readdirSync(dir).filter((f) => f.endsWith('.sql'));
  } catch {
    return { ...CHECK_IDENTITIES.migrations, level: 'warn', detail: t('doctor.migrations.unreadable', { dir }) };
  }

  // A database nobody has migrated has no table to ask: none is applied. Only
  // that error means it (undefined_table); any other one is still thrown.
  const applied = await query<{ filename: string }>('SELECT filename FROM public.migrations').catch((err: unknown) => {
    if ((err as { code?: string }).code !== '42P01') throw err;
    return { rows: [] as { filename: string }[] };
  });
  const appliedSet = new Set(applied.rows.map((r) => r.filename));
  const missing = onDisk.filter((f) => !appliedSet.has(f));

  if (missing.length > 0) {
    return {
      ...CHECK_IDENTITIES.migrations,
      level: 'fail',
      detail: t('doctor.migrations.unapplied', {
        count: missing.length, list: missing.slice(0, 3).join(', '), truncated: missing.length > 3 ? 'yes' : 'no',
      }),
      fix: 'npm run migrate',
    };
  }
  return { ...CHECK_IDENTITIES.migrations, level: 'ok', detail: t('doctor.migrations.ok', { count: appliedSet.size }) };
}

export async function checkEntities(): Promise<CheckResult> {
  const r = await query<{ n: string }>(
    `SELECT count(*)::text n FROM legal_entities WHERE is_active = true`
  );
  const n = parseInt(r.rows[0].n, 10);
  if (n === 0) {
    return {
      ...CHECK_IDENTITIES.entities,
      level: 'fail',
      detail: t('doctor.entities.none'),
      fix: t('doctor.entities.none_fix', { init: 'mnemosine init', seed: 'npm run seed' }),
    };
  }
  return { ...CHECK_IDENTITIES.entities, level: 'ok', detail: t('doctor.entities.ok', { count: n }) };
}


/**
 * Los account_roles traducen semántica contable («cxc», «iva_acreditable») a
 * un código de cuenta. Sin ellos, la primera factura de una entidad falla con
 * MISSING_ROLE_ACCOUNT y no hay forma de saberlo hasta que ocurre. Este
 * chequeo lo dice antes.
 */
export async function checkAccountRoles(): Promise<CheckResult> {
  const r = await query<{ entidad: string; nombre: string; mapeados: string; total: string }>(
    `SELECT e.id AS entidad, e.name AS nombre,
            count(ar.role)::text AS mapeados,
            (SELECT count(*)::text FROM account_roles WHERE entity_id = e.id AND qualifier IS NULL) AS total
     FROM legal_entities e
     LEFT JOIN account_roles ar ON ar.entity_id = e.id AND ar.qualifier IS NULL
     WHERE e.is_active = true
     GROUP BY e.id, e.name`
  );
  if (r.rows.length === 0) {
    return { ...CHECK_IDENTITIES.accountRoles, level: 'ok', detail: t('doctor.account_roles.no_entities') };
  }
  const sinSembrar = r.rows.filter((x) => parseInt(x.mapeados, 10) === 0);
  if (sinSembrar.length > 0) {
    return {
      ...CHECK_IDENTITIES.accountRoles,
      level: 'fail',
      detail: t('doctor.account_roles.unseeded', {
        count: sinSembrar.length,
        list: sinSembrar.map((x) => x.nombre).slice(0, 3).join(', '),
      }),
      fix: 'mnemosine init --section identity',
    };
  }
  // Some roles mapped is not the same as the right ones mapped. The four IVA
  // roles are load-bearing in Mexico: without all four, a PUE document, a PPD
  // document or the release on payment throws MISSING_ROLE_ACCOUNT — and which
  // of the three breaks depends on how the entity's chart was created, so the
  // failure surfaces at the worst possible moment instead of at setup.
  //
  // A QUIÉN SE LE EXIGEN LOS CUATRO: al mismo conjunto al que el sembrador
  // se los dio, y ni uno más (J0.1, docs/jurisdicciones.md §3.1).
  //
  // Este WHERE comparaba `e.incorporation_country` contra el literal MX a
  // secas, sin mirar la norma, mientras `entity-accounting` decide qué sembrar
  // con el conmutador
  // completo —país O norma—. Las dos preguntas no coincidían y el hueco era
  // exactamente el peor: a la filial constituida fuera que lleva libros en
  // NIF el sembrador SÍ le crea los cuatro roles de IVA, y este diagnóstico
  // NUNCA comprobaba que siguieran ahí. El doctor no revisaba lo que la
  // propia máquina había construido.
  //
  // Ahora los dos usan el mismo predicado, así que la revisión no puede
  // inventarse un `fail`: la entidad que entra es la que fue sembrada como
  // mexicana, y `rolesPara(true)` le da los cuatro. Lo que sí destapa —y es
  // el punto— es la entidad a la que se los quitaron o nunca se le
  // sembraron. `e.is_active` se conserva: una entidad dada de baja no es una
  // entidad mal configurada, y el conmutador de jurisdicción no sabe de
  // altas y bajas.
  const ivaFaltante = await query<{ nombre: string; faltantes: string }>(
    `SELECT e.name AS nombre,
            (SELECT string_agg(rol, ', ') FROM unnest($1::text[]) AS rol
              WHERE NOT EXISTS (
                SELECT 1 FROM account_roles ar
                 WHERE ar.entity_id = e.id AND ar.role = rol AND ar.qualifier IS NULL)) AS faltantes
     FROM legal_entities e
     WHERE e.is_active = true AND ${sqlKeepsMexicanBooks('e')}`,
    [IVA_ROLES]
  );
  const incompletas = ivaFaltante.rows.filter((x) => x.faltantes);
  if (incompletas.length > 0) {
    return {
      ...CHECK_IDENTITIES.accountRoles,
      level: 'fail',
      detail: t('doctor.account_roles.iva_missing', {
        count: incompletas.length,
        list: incompletas.map((x) => `${x.nombre} → ${x.faltantes}`).slice(0, 3).join('; '),
      }),
      fix: t('doctor.account_roles.iva_fix', { command: 'mnemosine init --section identity' }),
    };
  }

  const total = r.rows.reduce((n, x) => n + parseInt(x.mapeados, 10), 0);
  return {
    ...CHECK_IDENTITIES.accountRoles,
    level: 'ok',
    detail: t('doctor.account_roles.ok', { roles: total, entities: r.rows.length }),
  };
}

/**
 * A check that reads the panel, when the answer it needs is one the system
 * cannot read (MNE-001-1276): a warning that says so, and the report goes on.
 * `checkPolicyAnswers` names every such answer, this one included.
 */
async function overThePanel(identity: CheckIdentity, check: () => Promise<CheckResult>): Promise<CheckResult> {
  try {
    return await check();
  } catch (err) {
    if (!isUnknownPolicyValue(err)) throw err;
    return { ...identity, level: 'warn', detail: (err as AppError).localized() };
  }
}

/**
 * MNE-001-1276 (#1520): the answers of the panel no engine reads, every one of
 * them and with every entity that runs on it, so that a firm finds them here
 * and not at the operation that stops. A warning: what stops is the operation
 * that needs the answer, and the rest of the books go on.
 */
export async function checkPolicyAnswers(scope: { tenantId?: string } = {}): Promise<CheckResult> {
  const found = await censusUnreadableAnswers(scope);
  if (found.length === 0) {
    return { ...CHECK_IDENTITIES.policyAnswers, level: 'ok', detail: t('doctor.policy_answers.ok') };
  }
  return {
    ...CHECK_IDENTITIES.policyAnswers,
    level: 'warn',
    detail: t('doctor.policy_answers.unreadable', {
      count: found.length,
      list: found.map((a) => `${a.entities.join(', ')}: ${a.why.localized()}`).join(' · '),
    }),
    fix: t('doctor.policy_answers.fix', {
      reopen: 'mnemosine pending reopen <key> --entity <entity>',
      define: 'mnemosine pending define <key> --entity <entity>',
    }),
  };
}

/**
 * MNE-001-1307 (#1534): the entities whose row still says `payment_month`, the
 * option LIVA art. 5o. fr. IV does not allow, each with the months its books
 * credited withheld IVA in too soon. A warning: what was posted and filed stays
 * as it is, and whether a month needs an amended return is a person's decision
 * (CFF art. 32).
 */
export async function checkWithheldVatCreditMonth(scope: { tenantId?: string; entityId?: string } = {}): Promise<CheckResult> {
  const { creditedEarly, monthsText, WITHHELD_VAT_CREDIT_MONTH_KEY: key } = await import('../services/fiscal/withheld-vat-credit.js');
  const { readVendorUndoIvaMonth } = await import('../services/sat/diot/index.js');
  const entities = await entitiesOnRetiredOption(key, 'payment_month', scope);
  if (entities.length === 0) {
    return { ...CHECK_IDENTITIES.withheldVatMonth, level: 'ok', detail: t('doctor.withheld_vat_month.ok') };
  }
  const named: string[] = [];
  for (const e of entities) {
    const months = await withTransaction(async (client) =>
      creditedEarly(client, e.entityId, (await readVendorUndoIvaMonth({ tenantId: e.tenantId, entityId: e.entityId }, client)).value));
    named.push(t('doctor.withheld_vat_month.entity', { entity: e.entityName, count: months.length, months: monthsText(months) }));
  }
  return {
    ...CHECK_IDENTITIES.withheldVatMonth,
    level: 'warn',
    detail: t('doctor.withheld_vat_month.retired', { count: entities.length, list: named.join(' · ') }),
    fix: t('doctor.withheld_vat_month.fix', {
      reopen: `mnemosine pending reopen ${key} --entity <entity>`,
      define: `mnemosine pending define ${key} after_remittance --entity <entity>`,
    }),
  };
}

/**
 * MNE-001-147 (#309): entities whose withholding roles do not follow
 * `withholding_accounts_layout` — the ones seeded before MNE-001-056 still
 * have both on 2140, with payroll ISR. A warning, never a failure: they post
 * fine, only not where the panel says, and `withholding_accounts_existing` =
 * "keep" silences it.
 */
export async function checkWithholdingAccounts(scope: { tenantId?: string } = {}): Promise<CheckResult> {
  const off = (await censusWithholdingLayout(scope)).filter(needsSync);
  if (off.length === 0) {
    return {
      ...CHECK_IDENTITIES.withholdingAccounts,
      level: 'ok',
      detail: t('doctor.withholding_accounts.ok', { key: 'withholding_accounts_layout' }),
    };
  }
  return {
    ...CHECK_IDENTITIES.withholdingAccounts,
    level: 'warn',
    // NOTE: the plan between parentheses is `describeWithholdingPlan`'s, shared
    // with `account role sync --dry-run` and the close checklist; it is keyed
    // with them, in src/services/accounting, not here.
    detail: t('doctor.withholding_accounts.off', {
      count: off.length,
      key: 'withholding_accounts_layout',
      list: off.slice(0, 3).map((p) => `${p.entityName} (${describeWithholdingPlan(p).join('; ')})`).join(' · '),
    }),
    fix: t('doctor.withholding_accounts.fix', { command: 'mnemosine account role sync --entity <entity>' }),
  };
}

/**
 * MNE-001-496 (#694): entities on Mexican books whose panel says their IEPS is
 * creditable and that lack one of the two roles a received IEPS moves between:
 * the pending one its bill debits, or the creditable one its payment debits.
 * A warning, not a failure: only the purchases with IEPS wait. An entity whose
 * IEPS is cost needs neither, so it is never named.
 */
export async function checkReceivedIepsRoles(scope: { tenantId?: string } = {}): Promise<CheckResult> {
  const key = 'tratamiento_ieps';
  const lacking = await query<{ id: string; tenant_id: string; name: string; missing: string }>(
    `SELECT * FROM (
       SELECT e.id, e.tenant_id, e.name,
              (SELECT string_agg(needed, ', ') FROM unnest($1::text[]) AS needed
                WHERE NOT EXISTS (
                  SELECT 1 FROM account_roles ar
                   WHERE ar.entity_id = e.id AND ar.tenant_id = e.tenant_id
                     AND ar.role = needed AND ar.qualifier IS NULL)) AS missing
         FROM legal_entities e
        WHERE e.is_active = true AND ${sqlKeepsMexicanBooks('e')} AND ($2::uuid IS NULL OR e.tenant_id = $2::uuid)
     ) census
     WHERE missing IS NOT NULL
     ORDER BY name COLLATE "C"`,
    [[RECEIVED_IEPS_PENDING_ROLE, RECEIVED_IEPS_CREDITABLE_ROLE], scope.tenantId ?? null]
  );
  const off: string[] = [];
  for (const e of lacking.rows) {
    const { value } = await getPolicy({ tenantId: e.tenant_id, entityId: e.id }, key);
    if (value === 'acreditable') off.push(`${e.name} → ${e.missing}`);
  }
  if (off.length === 0) {
    return { ...CHECK_IDENTITIES.receivedIepsRoles, level: 'ok', detail: t('doctor.received_ieps_roles.ok', { key }) };
  }
  return {
    ...CHECK_IDENTITIES.receivedIepsRoles,
    level: 'warn',
    detail: t('doctor.received_ieps_roles.missing', { count: off.length, key, list: off.slice(0, 3).join('; ') }),
    fix: t('doctor.received_ieps_roles.fix', {
      seed: 'mnemosine account role seed --entity <entity>',
      set: `mnemosine account role set ${RECEIVED_IEPS_PENDING_ROLE} <account> --entity <entity>`,
    }),
  };
}

/**
 * MNE-001-1042 (#1076): the Mexican entities with workers whose next pay run
 * would be refused because a day of its period has no work-risk premium of
 * the employer registration. A warning: the books are right, and what stops
 * is a run nobody has asked for yet. Every entity is named, with its command.
 *
 * @param today 'YYYY-MM-DD', the calendar date where doctor runs.
 */
export async function checkRiskPremiumOfNextPeriod(today: string, scope: { tenantId?: string } = {}): Promise<CheckResult> {
  const { entities, missing } = await censusRiskPremiumOfNextPeriod(scope, today);
  if (missing.length === 0) {
    return {
      ...CHECK_IDENTITIES.riskPremium,
      level: 'ok',
      detail: entities === 0 ? t('doctor.risk_premium.no_workers') : t('doctor.risk_premium.ok', { count: entities }),
    };
  }
  return {
    ...CHECK_IDENTITIES.riskPremium,
    level: 'warn',
    detail: t('doctor.risk_premium.missing', {
      count: missing.length,
      list: missing
        .map((m) => m.registration === null
          ? t('doctor.risk_premium.entity_unregistered', { entity: m.entityName, date: m.missingOn })
          : t('doctor.risk_premium.entity', { entity: m.entityName, registration: m.registration, date: m.missingOn }))
        .join(' · '),
    }),
    fix: missing.map(riskPremiumCommand).join(' · '),
  };
}

/**
 * MNE-001-1322 (#1526): the Mexican workers whose payroll CFDI used to be
 * stamped on a supposition, and is refused now: no contract type or no regime
 * on file, or a deduction with no SAT key in the last regular run. A warning:
 * the books are right. Every worker is named, since each one is corrected.
 */
export async function checkPayrollCfdiData(scope: { tenantId?: string } = {}): Promise<CheckResult> {
  const { workers, lacking } = await censusPayrollCfdiData(scope);
  if (lacking.length === 0) {
    return {
      ...CHECK_IDENTITIES.payrollCfdiData,
      level: 'ok',
      detail: workers === 0 ? t('doctor.payroll_cfdi_data.no_workers') : t('doctor.payroll_cfdi_data.ok', { count: workers }),
    };
  }
  const lacks = (w: (typeof lacking)[number]): string => [
    ...(w.lacksContract ? [t('doctor.payroll_cfdi_data.contract')] : []),
    ...(w.lacksRegime ? [t('doctor.payroll_cfdi_data.regime')] : []),
    ...(w.deductions ? [t('doctor.payroll_cfdi_data.deductions', { types: w.deductions })] : []),
  ].join('; ');
  return {
    ...CHECK_IDENTITIES.payrollCfdiData,
    level: 'warn',
    detail: t('doctor.payroll_cfdi_data.lacking', {
      count: lacking.length,
      list: lacking.map((w) => `${w.entityName} ${w.employeeNumber} (${lacks(w)})`).join(' · '),
    }),
    fix: [
      ...(lacking.some((w) => w.lacksContract || w.lacksRegime)
        ? [t('doctor.payroll_cfdi_data.fix_employee', { command: 'mnemosine employee edit <employee> --sat-contract <key> --sat-regime <key>' })]
        : []),
      ...(lacking.some((w) => w.deductions) ? [t('doctor.payroll_cfdi_data.fix_deductions')] : []),
    ].join(' · '),
  };
}

/**
 * MNE-001-1325 (#1776): the paid bills with VAT and no CFDI, customs
 * document or foreign receipt (LIVA art. 5o. fr. II). Two lists: what waits in 1135, which `bill
 * support` credits when the document arrives, and what an earlier version
 * credited, which stays where it is. A warning: reading moves nothing.
 */
export async function checkVatWithoutDocument(scope: { tenantId?: string; entityId?: string } = {}): Promise<CheckResult> {
  const rows = await censusVatWithoutDocument(scope);
  if (rows.length === 0) return { ...CHECK_IDENTITIES.vatWithoutDocument, level: 'ok', detail: t('doctor.vat_without_document.ok') };
  const list = (of: 'held' | 'credited'): string => {
    const named = rows.filter((r) => Number(r[of]) > 0);
    const shown = named.slice(0, 5).map((r) => `${r.entityName} ${r.billNumber} ${r[of]}`).join(', ');
    return named.length === 0 ? '' : t(`doctor.vat_without_document.${of}`, { count: named.length, list: named.length > 5 ? `${shown}, …` : shown });
  };
  return {
    ...CHECK_IDENTITIES.vatWithoutDocument, level: 'warn',
    detail: [list('held'), list('credited')].filter(Boolean).join(' · '),
    fix: t('doctor.vat_without_document.fix', { command: 'mnemosine bill support add <bill> --cfdi <uuid>' }),
  };
}

/**
 * Mexico credits IVA on payment, so a document needs both the "pending" and
 * the "due" account of its side. All four, or the ledger cannot express the
 * treatment the law requires.
 */
export const IVA_ROLES = [
  'iva_acreditable', 'iva_pendiente_acreditar',
  'iva_trasladado', 'iva_trasladado_no_cobrado',
] as const;

/**
 * Lookup tables that have a READER and, until recently, no writer anywhere in
 * the repository. Their failure mode is the worst kind: the capability looks
 * present, and the first real use dies deep inside a posting routine with a
 * message about arithmetic or a missing key rather than about configuration.
 *
 * Each entry states what breaks, so the check reports the consequence and not
 * just an empty table. Adding another such table is one row here.
 *
 * `appliesWhen` keeps the check honest: an entity with no employees is not
 * misconfigured for lacking a payroll mapping, and reporting it as broken
 * would train people to ignore doctor.
 */
interface LookupTableSpec {
  /**
   * The check's identity, and it is NOT invented here: it is the table this
   * row interrogates, in kebab-case. The table name already is a stable
   * machine identity — it is what a migration created and what the `breaks`
   * sentence is about — so inventing a second one, or slugifying the label,
   * would only add something else that can drift away from it.
   */
  id: string;
  table: string;
  /**
   * The label a human reads. Prose, and never the identity: a getter over
   * `doctor.check.<id with _>`, read in the language of the run (MNE-001-813).
   */
  label: string;
  /** Nothing to configure unless this returns rows for the entity. */
  appliesWhen?: { table: string; where?: string };
  /**
   * Keys that must be present, not merely SOME rows. A partially mapped
   * table is the harder failure to see: it looks configured and dies on the
   * one operation that needs the missing key.
   */
  requiredKeys?: { column: string; values: readonly string[] };
  level: CheckLevel;
  /**
   * What breaks, and what fixes it: getters over `doctor.lookup.<id with _>`
   * (MNE-001-1168), read in the language of the run. A fix that is code to
   * run, not prose, stays a literal.
   */
  breaks: string;
  fix: string;
}

export const LOOKUP_TABLES: LookupTableSpec[] = [
  {
    id: 'payroll-account-mapping',
    table: 'payroll_account_mapping',
    get label(): string {
      return t('doctor.check.payroll_account_mapping');
    },
    appliesWhen: { table: 'employees', where: "status = 'active'" },
    requiredKeys: { column: 'bucket', values: REQUIRED_BUCKETS },
    level: 'fail',
    get breaks(): string {
      return t('doctor.lookup.payroll_account_mapping.breaks');
    },
    fix: 'seedPayrollAccountMapping(entityId, tenantId, country, userId)',
  },
  {
    id: 'sat-code-mappings',
    table: 'sat_code_mappings',
    get label(): string {
      return t('doctor.check.sat_code_mappings');
    },
    appliesWhen: { table: 'xml_documents' },
    level: 'warn',
    get breaks(): string {
      return t('doctor.lookup.sat_code_mappings.breaks');
    },
    get fix(): string {
      return t('doctor.lookup.sat_code_mappings.fix');
    },
  },
  {
    // GRADUADA DESDE LA COMPROBACIÓN ESTÁTICA.
    //
    // El escáner de capacidad huérfana la encontró con dos lectores y ningún
    // escritor en todo el repositorio, y ahí no podía pasar de 'warn': lee
    // sólo el código, y desde el código es imposible saber si ESTA instalación
    // lleva nómina en Estados Unidos. Aquí sí se puede preguntar, y por eso
    // aquí sí puede ser 'fail'.
    //
    // La diferencia con las otras huérfanas es el destinatario: las formas 940
    // y 941 se PRESENTAN. Una tabla vacía no rompe nada visible — hace que la
    // forma declare cero impuesto patronal, que es un dato falso ante el IRS.
    id: 'employer-tax-liabilities',
    table: 'employer_tax_liabilities',
    get label(): string {
      return t('doctor.check.employer_tax_liabilities');
    },
    appliesWhen: { table: 'employees', where: "country_code = 'US' AND status = 'active'" },
    level: 'fail',
    get breaks(): string {
      return t('doctor.lookup.employer_tax_liabilities.breaks');
    },
    get fix(): string {
      return t('doctor.lookup.employer_tax_liabilities.fix');
    },
  },
];

/**
 * MNE-001-328 (#123) · A KEY OF THE LAW WITH A READER AND NO FIGURE TODAY IS A FAILURE.
 *
 * `fail`, not `warn` (docs/jurisdicciones.md §3.4): the readers fail closed, so
 * the gap surfaces only when a pay run, a CFDI or a close needs the figure.
 * Here it surfaces first. One query over `LEGAL_PARAMETER_READERS`, bounded to
 * the fiscal jurisdictions of the active entities, on the index of 080; the gap
 * is judged as `legalParameterAt` judges it.
 *
 * @param today 'YYYY-MM-DD', the calendar date where doctor runs.
 */
export async function checkLegalParametersInForce(today: string): Promise<CheckResult> {
  // A key whose law starts later is read from its `readFrom` on (#1486): before that day no row is due.
  const readers = LEGAL_PARAMETER_READERS.filter((p) => p.readFrom === undefined || p.readFrom <= today);
  const r = await query<{ jurisdiction: string; key: string; value: string | null; since: string | null; first_from: string | null }>(
    `SELECT w.jurisdiction, w.key, cur.value, to_char(cur.effective_from, 'YYYY-MM-DD') AS since,
            to_char(first.effective_from, 'YYYY-MM-DD') AS first_from
       FROM unnest($1::char(2)[], $2::varchar[]) WITH ORDINALITY AS w(jurisdiction, key, n)
       LEFT JOIN LATERAL (
             SELECT p.value, p.effective_from FROM legal_parameters p
              WHERE p.jurisdiction = w.jurisdiction AND p.key = w.key AND p.effective_from <= $3::date
              ORDER BY p.effective_from DESC
              LIMIT 1) cur ON true
       LEFT JOIN LATERAL (
             SELECT min(p.effective_from) AS effective_from FROM legal_parameters p
              WHERE p.jurisdiction = w.jurisdiction AND p.key = w.key) first ON true
      WHERE w.jurisdiction IN (SELECT ${sqlFiscalJurisdiction('e')} FROM legal_entities e
                                WHERE e.is_active = true)
      ORDER BY w.n`,
    [readers.map((p) => p.jurisdiction), readers.map((p) => p.key), today]
  );
  if (r.rows.length === 0) {
    return { ...CHECK_IDENTITIES.legalParameters, level: 'ok', detail: t('doctor.legal_parameters.no_entity') };
  }
  // MNE-001-922: a key whose law ends on a date (the border decrees) answers its repeal by key at its door.
  const endsByLaw = new Set(LEGAL_PARAMETER_READERS.filter((p) => p.endsByLaw).map((p) => `${p.jurisdiction}|${p.key}`));
  const gaps = r.rows.flatMap((row) => {
    const gap =
      row.since === null
        ? row.first_from === null ? 'never_loaded' : 'not_yet_in_force'
        : row.value === null
          ? endsByLaw.has(`${row.jurisdiction}|${row.key}`) ? null : 'repealed'
          : isLegalFigure(row.value) ? null : 'malformed';
    return gap === null
      ? []
      : [t('doctor.legal_parameters.gap', {
          jurisdiction: row.jurisdiction, key: row.key, gap, first: row.first_from ?? '', since: row.since ?? '',
        })];
  });
  if (gaps.length === 0) {
    const jurisdictions = [...new Set(r.rows.map((row) => row.jurisdiction))].join(', ');
    return {
      ...CHECK_IDENTITIES.legalParameters,
      level: 'ok',
      // A key ended by law has no figure today: it is not counted as one that has.
      detail: t('doctor.legal_parameters.ok', { count: r.rows.filter((row) => row.value !== null).length, date: today, jurisdictions }),
    };
  }
  return {
    ...CHECK_IDENTITIES.legalParameters,
    level: 'fail',
    detail: t('doctor.legal_parameters.missing', {
      count: gaps.length, date: today, list: gaps.slice(0, 3).join('; '), more: Math.max(0, gaps.length - 3),
    }),
    fix: t('doctor.legal_parameters.fix'),
  };
}

/**
 * MNE-001-1378 (#1428) · the SAT's list of grouping codes is loaded. Without it
 * `account map` saves any code with a warning, and the error shows up in the
 * Anexo 24 file. `npm run migrate` loads what is missing; a code somebody ended it
 * leaves alone, and only a person can say whether that end is right.
 */
export async function checkGroupingCodes(now: Date): Promise<CheckResult> {
  // One list for every entity, each with its own day: it is looked at on all the days running now.
  const days = daysRunningAt(now);
  const { listed, loaded, missing, ended, others, checked } = await groupingCodesState(days);
  const few = (codes: string[]) => ({ codes: codes.slice(0, 5).join(', '), more: Math.max(0, codes.length - 5) });
  const foreign = others.length > 0 ? [t('doctor.grouping_codes.others', { count: others.length, ...few(others) })] : [];
  if (loaded === listed) {
    return {
      ...CHECK_IDENTITIES.groupingCodes,
      level: 'ok',
      detail: [t('doctor.grouping_codes.ok', { count: loaded, ...days }), ...foreign].join('; '),
    };
  }
  const detail = [
    // What is in force decides whether a code is checked at all, not how many of the list are there.
    t('doctor.grouping_codes.in_force', { loaded, listed, checked, ...days }),
    ...(missing.length > 0 ? [t('doctor.grouping_codes.missing', { count: missing.length })] : []),
    ...(ended.length > 0
      ? [t('doctor.grouping_codes.ended', { count: ended.length, ...few(ended.map((e) => `${e.code} (${e.until})`)) })]
      : []),
    ...foreign,
  ].join('; ');
  const back = ended.flatMap((e) => (e.back === null ? [] : [{ code: e.code, back: e.back }]));
  const voided = ended.filter((e) => e.back === null).map((e) => `${e.code} (${e.uncovered})`);
  const fixes = missing.length > 0 ? ['npm run migrate'] : [];
  if (back.length > 0) {
    // The command names the database it is for: where that cannot be told, there is none to give.
    const here = await databaseIdentity(query);
    fixes.push(
      here.identity === null
        ? t('doctor.grouping_codes.ended_unproven', { why: unprovenDatabase(here) })
        : t('doctor.grouping_codes.ended_fix', { command: backInForceCommand(back, here.identity) })
    );
  }
  if (voided.length > 0) fixes.push(t('doctor.grouping_codes.ended_voided', { count: voided.length, ...few(voided) }));
  const fix = fixes.join('; ');
  return { ...CHECK_IDENTITIES.groupingCodes, level: 'warn', detail, ...(fix && { fix }) };
}

export async function checkLookupTables(): Promise<CheckResult[]> {
  const results: CheckResult[] = [];

  for (const spec of LOOKUP_TABLES) {
    const applies = spec.appliesWhen;
    const rows = await query<{ nombre: string; n: string }>(
      `SELECT e.name AS nombre,
              (SELECT count(*)::text FROM ${spec.table} t WHERE t.entity_id = e.id) AS n
       FROM legal_entities e
       WHERE e.is_active = true
         ${applies ? `AND EXISTS (SELECT 1 FROM ${applies.table} a WHERE a.entity_id = e.id${applies.where ? ` AND a.${applies.where}` : ''})` : ''}`
    );

    if (rows.rows.length === 0) {
      results.push({
        id: spec.id,
        name: spec.label,
        level: 'ok',
        detail: t('doctor.lookup.unused'),
      });
      continue;
    }

    // A table with rows but missing a required key is the harder case to
    // see, so it is checked first and reported by NAME: "no rows" sends
    // someone to seed, "cash_payroll is unmapped" sends them to the one
    // decision they actually have to make.
    if (spec.requiredKeys) {
      const missing = await query<{ nombre: string; faltantes: string }>(
        `SELECT e.name AS nombre,
                (SELECT string_agg(k, ', ') FROM unnest($1::text[]) AS k
                  WHERE NOT EXISTS (
                    SELECT 1 FROM ${spec.table} t
                     WHERE t.entity_id = e.id AND t.${spec.requiredKeys.column} = k)) AS faltantes
         FROM legal_entities e
         WHERE e.is_active = true
           ${applies ? `AND EXISTS (SELECT 1 FROM ${applies.table} a WHERE a.entity_id = e.id${applies.where ? ` AND a.${applies.where}` : ''})` : ''}`,
        [[...spec.requiredKeys.values]]
      );
      const incomplete = missing.rows.filter((r) => r.faltantes);
      if (incomplete.length > 0) {
        results.push({
          id: spec.id,
          name: spec.label,
          level: spec.level,
          detail: t('doctor.lookup.missing_keys', {
            count: incomplete.length,
            column: spec.requiredKeys.column,
            list: incomplete.map((r) => `${r.nombre} → ${r.faltantes}`).slice(0, 3).join('; '),
            breaks: spec.breaks,
          }),
          fix: spec.fix,
        });
        continue;
      }
    }

    const empty = rows.rows.filter((r) => parseInt(r.n, 10) === 0);
    if (empty.length > 0) {
      results.push({
        id: spec.id,
        name: spec.label,
        level: spec.level,
        detail: t('doctor.lookup.empty', {
          count: empty.length,
          total: rows.rows.length,
          table: spec.table,
          list: empty.map((r) => r.nombre).slice(0, 3).join(', '),
          breaks: spec.breaks,
        }),
        fix: spec.fix,
      });
      continue;
    }

    const total = rows.rows.reduce((n, r) => n + parseInt(r.n, 10), 0);
    results.push({
      id: spec.id,
      name: spec.label,
      level: 'ok',
      detail: t('doctor.lookup.ok', { rows: total, entities: rows.rows.length }),
    });
  }

  return results;
}

/**
 * The connection's transport: TLS mode and, if configured, the SSH tunnel.
 * `require` is the trap here — it encrypts and verifies nothing, so it reads
 * as protected while leaving a man-in-the-middle wide open.
 */
/**
 * LA AUDITORÍA DE CONSISTENCIA, SOBRE EL BINARIO QUE SE EMBARCA.
 *
 * `auditProgram` existía y nadie la corría contra el programa real: vivía en
 * un fichero de pruebas y cada prueba se construía un árbol de juguete. La
 * primera vez que se ejecutó contra el `program` de verdad dio 40
 * violaciones, ninguna de las cuales había visto nadie.
 *
 * Esas 40 están congeladas en una línea base que sólo puede encoger. Lo que
 * esta comprobación vigila es que no aparezcan NUEVAS: una superficie que se
 * degrada un comando por semana es como se llegó a las 40.
 */
export async function checkConsistenciaCli(): Promise<CheckResult> {
  // Importación PEREZOSA, y no es estilo: doctor-service lo importa el propio
  // CLI (mnemosine → doctor-command → doctor-service), así que un import
  // estático de mnemosine aquí cierra un ciclo de módulos que hoy resuelve
  // por suerte del orden de carga — y arrastraría los SDKs y el readline del
  // CLI a cualquier otro importador de doctor-service. Al diferirlo, el ciclo
  // sólo existe en tiempo de llamada, cuando mnemosine ya terminó de cargar.
  const { program } = await import('../cli/mnemosine.js');
  const { auditarContraLineaBase } = await import('../cli/kernel/audit.js');
  const { nuevas, obsoletas, heredadas } = auditarContraLineaBase(program);

  if (nuevas.length > 0) {
    const m = nuevas
      .slice(0, 3)
      .map((v) => `${v.command}: ${v.detail}`)
      .join(' · ');
    return {
      ...CHECK_IDENTITIES.cliConsistency,
      level: 'fail',
      detail:
        t('doctor.cli_consistency.new_violations', { count: nuevas.length, sample: m }) + (nuevas.length > 3 ? ' …' : ''),
      fix: t('doctor.cli_consistency.new_violations_fix'),
    };
  }

  const sobrantes = obsoletas.length > 0
    ? ` · ${t('doctor.cli_consistency.stale', { count: obsoletas.length })}`
    : '';
  return {
    ...CHECK_IDENTITIES.cliConsistency,
    level: heredadas > 0 ? 'warn' : 'ok',
    detail:
      heredadas > 0
        ? t('doctor.cli_consistency.inherited', { count: heredadas, stale: sobrantes })
        : t('doctor.cli_consistency.clean', { stale: sobrantes }),
    fix: heredadas > 0 ? t('doctor.cli_consistency.inherited_fix') : undefined,
  };
}

export function checkConnectionTransport(): CheckResult {
  const url = config.database.url;
  const local = isLocalHost(url);
  const tunneled = Boolean(config.database.tunnel);
  const mode = (config.database.sslMode || defaultSslMode(url));

  const parts: string[] = [];
  if (config.database.provider) {
    parts.push(t('doctor.transport.provider', { provider: config.database.provider }));
  }
  parts.push(t('doctor.transport.route', { route: tunneled ? 'tunnel' : local ? 'local' : 'direct' }));
  parts.push(`sslmode=${mode}`);
  const detail = parts.join(' · ');

  if (!local && mode === 'disable') {
    return {
      ...CHECK_IDENTITIES.connectionTransport,
      level: 'fail',
      detail: t('doctor.transport.clear', { connection: detail }),
      fix: t('doctor.transport.clear_fix'),
    };
  }
  if (!local && mode === 'require') {
    return {
      ...CHECK_IDENTITIES.connectionTransport,
      level: 'warn',
      detail: t('doctor.transport.unverified', { connection: detail }),
      fix: t('doctor.transport.unverified_fix'),
    };
  }

  // Provider caveats are the point of the preset: they surface the traps that
  // silently break isolation, like Neon's default role bypassing RLS.
  const preset = config.database.provider ? DB_PROVIDERS[config.database.provider] : undefined;
  return {
    ...CHECK_IDENTITIES.connectionTransport,
    level: 'ok',
    detail,
    ...(preset?.caveats.length ? { fix: preset.caveats[0] } : {}),
  };
}

/**
 * RLS can be enabled yet inert: a SUPERUSER role or one with BYPASSRLS
 * ignores it. Distinguishing that is the difference between believing there
 * is isolation and actually having it.
 */
export async function checkTenantIsolation(): Promise<CheckResult> {
  const r = await query<{ current_user: string; is_super: boolean; bypass: boolean; rls_tables: string }>(
    `SELECT current_user,
            (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS is_super,
            (SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user) AS bypass,
            (SELECT count(*)::text FROM pg_tables t
              WHERE t.schemaname = 'public' AND t.rowsecurity) AS rls_tables`
  );
  const row = r.rows[0];
  const tables = parseInt(row.rls_tables, 10);

  if (tables === 0) {
    return {
      ...CHECK_IDENTITIES.tenantIsolation,
      level: 'warn',
      detail: t('doctor.tenant_isolation.off'),
      fix: t('doctor.tenant_isolation.off_fix', { command: 'npm run migrate' }),
    };
  }
  if (row.is_super || row.bypass) {
    return {
      ...CHECK_IDENTITIES.tenantIsolation,
      level: 'warn',
      detail: t('doctor.tenant_isolation.bypassed', {
        count: tables, role: row.current_user, attribute: row.is_super ? 'SUPERUSER' : 'BYPASSRLS',
      }),
      fix: t('doctor.tenant_isolation.bypassed_fix'),
    };
  }
  return {
    ...CHECK_IDENTITIES.tenantIsolation,
    level: 'ok',
    detail: t('doctor.tenant_isolation.ok', { count: tables, role: row.current_user }),
  };
}

export async function checkPendingWork(): Promise<CheckResult> {
  const r = await query<{ drafts: string; questions: string; ops: string }>(
    `SELECT
       (SELECT count(*)::text FROM ai_drafts WHERE status = 'pending_review') AS drafts,
       (SELECT count(*)::text FROM ai_questions WHERE status = 'pending') AS questions,
       (SELECT count(*)::text FROM ai_external_ops WHERE status = 'pending') AS ops`
  );
  const n = {
    drafts: parseInt(r.rows[0].drafts, 10),
    questions: parseInt(r.rows[0].questions, 10),
    ops: parseInt(r.rows[0].ops, 10),
  };
  const total = n.drafts + n.questions + n.ops;
  if (total === 0) return { ...CHECK_IDENTITIES.pendingWork, level: 'ok', detail: t('doctor.pending_work.none') };
  const parts = [
    n.drafts && t('doctor.pending_work.drafts', { count: n.drafts }),
    n.questions && t('doctor.pending_work.questions', { count: n.questions }),
    n.ops && t('doctor.pending_work.external_ops', { count: n.ops }),
  ].filter(Boolean);
  return {
    ...CHECK_IDENTITIES.pendingWork,
    level: 'ok', // having work is not a health problem
    detail: parts.join(', '),
    fix: 'mnemosine pending',
  };
}

export async function checkCredentials(now: Date): Promise<CheckResult> {
  const r = await query<{ n: string; soonest: string | null }>(
    `SELECT count(*)::text n, MIN(valid_to)::text AS soonest
     FROM fiscal_credentials WHERE status = 'active'`
  );
  const n = parseInt(r.rows[0].n, 10);
  if (n === 0) {
    return {
      ...CHECK_IDENTITIES.credentials,
      level: 'ok',
      detail: t('doctor.credentials.none'),
      fix: t('doctor.credentials.none_fix', { command: 'mnemosine sat cred add' }),
    };
  }
  const soonest = r.rows[0].soonest ? new Date(r.rows[0].soonest) : null;
  const days = soonest ? Math.floor((soonest.getTime() - now.getTime()) / 86_400_000) : null;
  if (days !== null && days <= 0) {
    return {
      ...CHECK_IDENTITIES.credentials,
      level: 'fail',
      detail: t('doctor.credentials.expired', { count: n }),
      fix: t('doctor.credentials.expired_fix', { command: 'mnemosine sat cred add' }),
    };
  }
  if (days !== null && days <= 30) {
    return {
      ...CHECK_IDENTITIES.credentials,
      level: 'warn',
      detail: t('doctor.credentials.expiring', { count: n, days }),
      fix: t('doctor.credentials.expiring_fix'),
    };
  }
  return { ...CHECK_IDENTITIES.credentials, level: 'ok', detail: t('doctor.credentials.ok', { count: n }) };
}

export function checkModelProvider(cwd?: string): CheckResult {
  return withTrialEndpointWarning(checkProviderCredential(cwd), cwd);
}

/**
 * NVIDIA's hosted catalog is a trial that records what it receives
 * (MNE-001-448): doctor warns while the default, or a link of its chain, is
 * on it. A failure stays a failure.
 */
function withTrialEndpointWarning(result: CheckResult, cwd?: string): CheckResult {
  if (result.level === 'fail') return result;
  let chain: Array<{ name: string; base_url?: string }>;
  try {
    chain = resolveFailoverChain(listProfiles(cwd).defaultName, cwd);
  } catch {
    return result;
  }
  const notes: string[] = [];
  if (isTrialEndpoint(chain[0]?.base_url)) {
    notes.push(t('doctor.model_provider.trial_default', { host: NVIDIA_TRIAL_HOST }));
  }
  const links = chain.slice(1).filter((p) => isTrialEndpoint(p.base_url)).map((p) => p.name);
  if (links.length > 0) {
    notes.push(t('doctor.model_provider.trial_chain', { links: links.join(', '), host: NVIDIA_TRIAL_HOST }));
  }
  if (notes.length === 0) return result;
  const fix = t('doctor.model_provider.trial_fix', { command: 'mnemosine init --section ai' });
  return {
    ...result,
    level: 'warn',
    detail: `${result.detail} · ${notes.join('; ')}`,
    fix: result.fix ? `${fix}. ${result.fix}` : fix,
  };
}

function checkProviderCredential(cwd?: string): CheckResult {
  let profiles: ReturnType<typeof listProfiles>;
  try {
    profiles = listProfiles(cwd);
  } catch (err) {
    return {
      ...CHECK_IDENTITIES.modelProvider,
      level: 'fail',
      detail: (err as Error).message,
      fix: t('doctor.model_provider.config_fix', { file: 'mnemosine.config.json' }),
    };
  }

  const { profiles: all, defaultName } = profiles;
  const active = all[defaultName];
  if (!active) {
    return {
      ...CHECK_IDENTITIES.modelProvider,
      level: 'fail',
      detail: t('doctor.model_provider.unknown_default', { name: defaultName }),
      fix: t('doctor.model_provider.unknown_default_fix', { command: 'mnemosine providers' }),
    };
  }
  // The readiness answer every surface gives (credential-state.ts): it never
  // runs a helper and is advisory, so a warn here never stops anything.
  const states = Object.fromEntries(
    Object.entries(all).map(([n, p]) => [n, credentialState(p, { cwd, name: n, source: profiles.origins[n] })])
  );
  const state = states[defaultName];
  /** Another provider with its credential, as the fixes offer it. */
  const alternative = (): { alternative: 'yes' | 'no'; ready: string } => {
    const ready = Object.entries(states).find(([n, st]) => n !== defaultName && st.ready);
    return ready ? { alternative: 'yes', ready: ready[0] } : { alternative: 'no', ready: '' };
  };
  // resolveProfile refuses this profile before sending anything (MNE-001-445).
  if (state.source.kind === 'refused') {
    return {
      ...CHECK_IDENTITIES.modelProvider,
      level: 'fail',
      detail: `${defaultName} · ${active.model} (${state.label})`,
      fix: t('doctor.model_provider.refused_fix', alternative()),
    };
  }
  // A shared project file's helper that resolveProfile will not run (MNE-001-452).
  if (state.source.kind === 'unapproved') {
    const { variable, host, file, unbindable, never } = state.source;
    const command = `mnemosine providers approve ${defaultName}`;
    return {
      ...CHECK_IDENTITIES.modelProvider,
      level: 'fail',
      detail: `${defaultName} · ${active.model} (${state.label})`,
      fix: variable
        ? t('doctor.model_provider.pair_fix', { host: String(host), variable, command })
        : unbindable
          ? t('doctor.model_provider.unbindable_fix', { file, name: defaultName })
          : never
            ? t('doctor.model_provider.never_fix', { name: defaultName })
            : t('doctor.model_provider.unapproved_fix', { file, name: defaultName, command }),
    };
  }
  if (state.source.kind === 'missing') {
    const { variable, where } = state.source;
    return {
      ...CHECK_IDENTITIES.modelProvider,
      level: 'fail',
      detail: t('doctor.model_provider.missing', {
        name: defaultName, variable, hidden: state.folderEnv === 'empty' ? 'yes' : 'no',
      }),
      fix: t('doctor.model_provider.missing_fix', {
        variable, located: where ? 'yes' : 'no', where: where ?? '', ...alternative(),
      }),
    };
  }
  const detail = `${defaultName} · ${active.model} (${state.label})`;
  if (state.source.kind === 'none' && !state.source.local) {
    return {
      ...CHECK_IDENTITIES.modelProvider,
      level: 'warn',
      detail,
      fix: t('doctor.model_provider.keyless_fix', {
        named: active.base_url === undefined ? 'no' : 'yes', endpoint: active.base_url ?? '',
      }),
    };
  }
  if (state.folderEnv === 'key' && state.source.kind === 'env') {
    return {
      ...CHECK_IDENTITIES.modelProvider,
      level: 'warn',
      detail,
      fix: t('doctor.model_provider.folder_key_fix', { variable: state.source.variable }),
    };
  }
  // MNE-001-452: a base URL or config root in ./.env reroutes everyone's sessions in this folder.
  if (state.folderRouting.length > 0) {
    return {
      ...CHECK_IDENTITIES.modelProvider,
      level: 'warn',
      detail,
      fix: t('doctor.model_provider.folder_routing_fix', { variables: state.folderRouting.join(', ') }),
    };
  }
  return { ...CHECK_IDENTITIES.modelProvider, level: 'ok', detail };
}

/** The example default (64 zeros) is nominal encryption: it must be shouted. */
/**
 * `CONTALINK_API_KEY` was retired by #357: each entity now has its own key in
 * the vault. A deployment that still sets it would otherwise get no signal
 * that the variable is ignored and its Contalink link is off.
 */
export function checkRetiredContalinkKey(): CheckResult {
  if (!process.env.CONTALINK_API_KEY) {
    return { ...CHECK_IDENTITIES.retiredContalinkKey, level: 'ok', detail: t('doctor.contalink_key.unset') };
  }
  return {
    ...CHECK_IDENTITIES.retiredContalinkKey,
    level: 'warn',
    detail: t('doctor.contalink_key.unread', { issue: '#357' }),
    fix: t('doctor.contalink_key.unread_fix', { command: 'mnemosine init --section import' }),
  };
}

/**
 * xmllint, the process that checks an Anexo 24 file against the SAT's XSD
 * (#608). Without it nothing is generated as deliverable and nothing is
 * sealed, so its absence is said here and not found out at month end.
 */
export function checkXsdValidator(version: string | null = xmllintVersion()): CheckResult {
  if (version !== null) {
    return { ...CHECK_IDENTITIES.xsdValidator, level: 'ok', detail: t('doctor.xsd_validator.ok', { version }) };
  }
  return {
    ...CHECK_IDENTITIES.xsdValidator,
    level: 'warn',
    detail: t('doctor.xsd_validator.missing'),
    fix: t('doctor.xsd_validator.missing_fix', { command: 'mnemosine doctor' }),
  };
}

export function checkEncryptionKey(): CheckResult {
  const key = process.env.ENCRYPTION_KEY;
  if (!key) {
    return {
      ...CHECK_IDENTITIES.encryptionKey,
      level: 'warn',
      detail: t('doctor.encryption_key.unset'),
      fix: t('doctor.encryption_key.unset_fix', { command: 'openssl rand -hex 32' }),
    };
  }
  if (/^0+$/.test(key)) {
    return {
      ...CHECK_IDENTITIES.encryptionKey,
      level: 'fail',
      detail: t('doctor.encryption_key.example'),
      fix: t('doctor.encryption_key.example_fix', { command: 'openssl rand -hex 32' }),
    };
  }
  if (key.length !== 64) {
    return {
      ...CHECK_IDENTITIES.encryptionKey,
      level: 'fail',
      detail: t('doctor.encryption_key.length', { length: key.length }),
      fix: 'openssl rand -hex 32',
    };
  }
  return { ...CHECK_IDENTITIES.encryptionKey, level: 'ok', detail: t('doctor.encryption_key.ok') };
}

const VAULT_CHOICE_COMMAND = 'mnemosine vault key create --output <file>';

/**
 * The vault that keeps the stored credentials (MNE-001-969): the backend in
 * force, its key id, each refusal, and the active credentials the vault cannot
 * find, which is what a restore of another date leaves behind. It decrypts
 * nothing: it reads the key file, and the header of each secret file.
 */
export async function checkVaultBackend(databaseUp: boolean): Promise<CheckResult> {
  const identity = CHECK_IDENTITIES.vaultBackend;
  const fail = (detail: string, fix: string): CheckResult => ({ ...identity, level: 'fail', detail, fix });
  const choose = t('doctor.vault.choose_fix', { command: VAULT_CHOICE_COMMAND });
  const backend = vaultBackendName();
  let summary: string;
  let locate: ((ref: VaultReference) => SecretLocation) | undefined;

  switch (backend) {
    case '':
      return fail(t('doctor.vault.none'), choose);
    case 'local-dev':
      if (process.env.NODE_ENV === 'production') return fail(t('doctor.vault.dev_in_production'), choose);
      // NOTE: its healthCheck() is not called, because it creates the key when there is none.
      summary = t('doctor.vault.ok_dev');
      break;
    case 'local-file': {
      const { VAULT_DIR: dir, VAULT_KEY_FILE: keyFile } = process.env;
      if (!dir || !keyFile) {
        return fail(t('doctor.vault.unset', { backend, variable: dir ? 'VAULT_KEY_FILE' : 'VAULT_DIR' }), choose);
      }
      let keyId: string;
      try {
        const key = readKeyFile({ keyFile, dataDir: dir });
        keyId = key.keyId;
        key.wipe();
      } catch (err) {
        if (!(err instanceof VaultKeyError)) throw err;
        const reason = t(KEY_REFUSAL_KEYS[err.reason], { file: keyFile });
        return fail(t('doctor.vault.refused', { reason }), t('doctor.vault.refused_fix'));
      }
      const health = await new LocalFileVault({ dir, keyFile }).healthCheck();
      if (!health.healthy) return fail(t('doctor.vault.unusable', { backend, detail: health.detail ?? '' }), choose);
      summary = t('doctor.vault.ok_key', { backend, id: keyId });
      locate = (r) => locateSecret(dir, { ref: r.vault_ref, backend, version: r.vault_version ?? undefined }, keyId);
      break;
    }
    case 'aws-secrets-manager': {
      if (!process.env.AWS_REGION) return fail(t('doctor.vault.unset', { backend, variable: 'AWS_REGION' }), choose);
      let health: { healthy: boolean; detail?: string };
      try {
        health = await getVault().healthCheck();
      } catch (err) {
        if (!(err instanceof SecretVaultError)) throw err;
        health = { healthy: false, detail: err.message };
      }
      if (!health.healthy) return fail(t('doctor.vault.unusable', { backend, detail: health.detail ?? '' }), choose);
      summary = `${backend}, ${health.detail ?? ''}`;
      break;
    }
    default:
      return fail(t('doctor.vault.unknown', { backend }), choose);
  }

  if (!databaseUp) return { ...identity, level: 'ok', detail: summary };

  const { rows, blind } = await activeVaultReferences();
  const lost = new Map<TranslationKey, string[]>();
  for (const row of rows) {
    const finding = row.vault_backend === backend ? (locate?.(row) ?? 'found') : 'other-backend';
    if (finding === 'found') continue;
    const key = VAULT_FINDING_KEYS[finding];
    lost.set(key, [...(lost.get(key) ?? []), row.vault_ref]);
  }
  if (lost.size > 0) {
    const list = [...lost].map(([key, names]) =>
      t(key, { count: names.length, names: names.slice(0, 3).join(', ') + (names.length > 3 ? '…' : '') })
    );
    const count = [...lost.values()].reduce((n, names) => n + names.length, 0);
    return fail(
      t('doctor.vault.refs_lost', { summary, count, total: rows.length, list: list.join('; ') }),
      t('doctor.vault.refs_lost_fix')
    );
  }
  if (blind > 0) {
    return {
      ...identity,
      level: 'warn',
      detail: t('doctor.vault.refs_blind', { summary, count: blind }),
      fix: t('doctor.vault.refs_blind_fix'),
    };
  }
  const found = locate ? 'doctor.vault.refs_ok' : 'doctor.vault.refs_not_looked_up';
  return { ...identity, level: 'ok', detail: t(found, { summary, count: rows.length }) };
}

interface VaultReference {
  vault_backend: string;
  vault_ref: string;
  vault_version: string | null;
}

const VAULT_FINDING_KEYS: Readonly<Record<Exclude<SecretLocation, 'found'> | 'other-backend', TranslationKey>> = {
  missing: 'doctor.vault.ref.missing',
  unreadable: 'doctor.vault.ref.unreadable',
  'other-key': 'doctor.vault.ref.other_key',
  'other-version': 'doctor.vault.ref.other_version',
  'other-backend': 'doctor.vault.ref.other_backend',
};

/**
 * The active rows of the two tables that keep a vault reference, read tenant
 * by tenant, as the statement check above does: without a context RLS answers
 * zero rows, and zero would read as «nothing is missing». A tenant that could
 * not be read is counted, never taken as clean.
 */
async function activeVaultReferences(): Promise<{ rows: VaultReference[]; blind: number }> {
  const tenants = await query<{ id: string }>('SELECT id FROM tenants ORDER BY created_at');
  const rows: VaultReference[] = [];
  let blind = 0;
  for (const tenant of tenants.rows) {
    try {
      const r = await withTenant(tenant.id, () =>
        query<VaultReference>(
          `SELECT vault_backend, vault_ref, vault_version FROM fiscal_credentials
            WHERE tenant_id = $1 AND status = 'active'
           UNION ALL
           SELECT vault_backend, vault_ref, vault_version FROM external_system_credentials
            WHERE tenant_id = $1 AND status = 'active'`,
          [tenant.id]
        )
      );
      rows.push(...r.rows);
    } catch {
      blind++;
    }
  }
  // Sorted here and not in the SQL: the names are printed, and a collation varies by server.
  rows.sort((a, b) => (a.vault_ref < b.vault_ref ? -1 : a.vault_ref > b.vault_ref ? 1 : 0));
  return { rows, blind };
}

// ============================================================
// CAPACIDAD HUÉRFANA
//
// `checkLookupTables` pregunta a la BASE si dos tablas concretas tienen filas.
// Esto pregunta al CÓDIGO si una capacidad tiene por dónde alcanzarse, y lo
// hace para las 96 tablas y las ~585 funciones exportadas en vez de para una
// lista escrita a mano. Es la misma enfermedad que dejó payroll_account_mapping
// con lector y sin escritor hasta la primera nómina.
//
// NUNCA es 'fail', y la razón está en este mismo archivo: `appliesWhen` existe
// porque reportar como roto lo que no lo está «enseña a la gente a ignorar
// doctor». Un huérfano no impide operar hoy — impide que algo funcione el día
// que alguien lo intente. 'fail' pondría en rojo, y en código de salida 1, una
// instalación que trabaja perfectamente.
// ============================================================

/**
 * A qué se parece el daño de un huérfano. No es su gravedad —eso depende de si
 * ESTA instalación usa la capacidad, y el escáner lee código, no la base— sino
 * la FORMA en que falla, que sí se puede saber leyendo.
 *
 *  · `numero-falso`: alguien reporta una cifra que sale de una tabla vacía y
 *    no dice que está vacía. Es el único que puede meter un dato malo en algo
 *    que se entrega.
 *  · `sin-puerta`: la capacidad existe y no hay por dónde invocarla. No miente;
 *    no puede.
 *  · `peso-muerto`: código que nadie alcanza y cuya ausencia no cambiaría nada.
 *
 * Se ordena el informe por esto, no por tipo de objeto: un revisor necesita
 * leer primero los dos que pueden falsear una cifra, no las diez funciones de
 * caché que nadie llama.
 */
export type ClaseDeHuerfano = 'numero-falso' | 'sin-puerta' | 'peso-muerto';

/** Tablas huérfanas cuyo lector alimenta una cifra que alguien lee como buena. */
const ALIMENTAN_UNA_CIFRA = new Set(['paycheck_taxes']);

export function claseDe(o: Orphan): ClaseDeHuerfano {
  if (o.kind === 'tabla') {
    return ALIMENTAN_UNA_CIFRA.has(o.name) ? 'numero-falso' : 'sin-puerta';
  }
  return 'peso-muerto';
}

export function checkOrphanedCapability(deps: DoctorDeps = {}): CheckResult {
  const raiz = deps.cwd ?? process.cwd();
  // Una instalación empaquetada corre desde dist/ y no lleva las fuentes.
  // Decirlo es más honesto que un ✅ que no comprobó nada.
  if (!fs.existsSync(path.join(raiz, 'src'))) {
    return {
      ...CHECK_IDENTITIES.orphanedCapability,
      level: 'ok',
      detail: t('doctor.orphaned_capability.no_source'),
    };
  }

  const { orphans, scanned } = scanOrphans(raiz);
  if (orphans.length === 0) {
    return {
      ...CHECK_IDENTITIES.orphanedCapability,
      level: 'ok',
      detail: t('doctor.orphaned_capability.none', { ...scanned, watched: 'no' }),
    };
  }

  // Lo que ya vigila checkLookupTables no se repite aquí. Esa comprobación
  // sabe si la instalación usa la capacidad y puede llegar a 'fail'; decirlo
  // dos veces con dos niveles distintos sólo enseña a leer el más suave.
  const yaVigiladas = new Set(LOOKUP_TABLES.map((t) => t.table));
  const propios = orphans.filter((o) => !(o.kind === 'tabla' && yaVigiladas.has(o.name)));
  if (propios.length === 0) {
    return {
      ...CHECK_IDENTITIES.orphanedCapability,
      level: 'ok',
      detail: t('doctor.orphaned_capability.none', { ...scanned, watched: 'yes' }),
    };
  }

  const porClase = (c: ClaseDeHuerfano): Orphan[] => propios.filter((o) => claseDe(o) === c);
  const cifras = porClase('numero-falso');
  const sinPuerta = porClase('sin-puerta');
  const muerto = porClase('peso-muerto');

  const partes: string[] = [];
  // Primero lo que puede falsear una cifra, y por su nombre.
  if (cifras.length) {
    partes.push(t('doctor.orphaned_capability.figures', { count: cifras.length, list: cifras.map((o) => o.name).join(', ') }));
  }
  if (sinPuerta.length) {
    partes.push(t('doctor.orphaned_capability.no_way_in', {
      count: sinPuerta.length, list: sinPuerta.map((o) => o.name).slice(0, 4).join(', '),
    }));
  }
  // El peso muerto se CUENTA, no se enumera: dieciocho nombres detrás de los
  // dos que importan es lo que hace que se deje de leer el renglón.
  if (muerto.length) partes.push(t('doctor.orphaned_capability.unreferenced', { count: muerto.length }));

  return {
    ...CHECK_IDENTITIES.orphanedCapability,
    // Nunca 'fail', y no es una simplificación pendiente: es estructural. La
    // gravedad de un huérfano depende de si esta instalación usa la capacidad,
    // y esto lee `src/`, no la base. Lo que merece 'fail' se gradúa a
    // LOOKUP_TABLES, donde `appliesWhen` puede preguntarlo — así llegó ahí
    // employer_tax_liabilities.
    level: 'warn',
    detail: t('doctor.orphaned_capability.found', { ...scanned, findings: partes.join('; ') }),
    fix: t('doctor.orphaned_capability.fix'),
  };
}

/**
 * PERIODOS REABIERTOS QUE NADIE VOLVIÓ A CERRAR.
 *
 * `reopenClosedPeriod` y `restorePeriodStatus` son dos transacciones
 * independientes, y tienen que serlo: entre ellas ocurre el trabajo que
 * motivó la reapertura, con sus propias transacciones. Si el proceso muere
 * en medio —o el `finally` que restaura falla— el periodo se queda ABIERTO
 * de forma permanente, y nadie se entera: un periodo abierto no molesta a
 * nada hasta que alguien postea en él y descuadra un cierre ya presentado.
 *
 * No se puede evitar con una transacción, así que se detecta: la bitácora
 * guarda la reapertura con su motivo, y un cierre posterior sobre el mismo
 * periodo la salda. Una reapertura sin cierre que la siga es el rastro.
 */
/**
 * LEDGER INTEGRITY (R1) — y éste sí amerita `fail`.
 *
 * `account_balances` es tabla load-bearing del cierre (balanza del checklist,
 * closing entries, carry-forward) y nada la verificaba contra la suma de
 * líneas posteadas; y un asiento posteado sin fila de bitácora es un hecho
 * sin autor. A diferencia de la capacidad huérfana (informativa a propósito),
 * un mayor que no cuadra con sus propias líneas significa que el sistema NO
 * puede operar: todo reporte construido encima hereda la mentira.
 */
export async function checkLedgerIntegrity(): Promise<CheckResult> {
  const deriva = await query<{ account_id: string; fiscal_period_id: string }>(
    `SELECT COALESCE(ab.account_id, l.account_id) AS account_id,
            COALESCE(ab.fiscal_period_id, l.fiscal_period_id) AS fiscal_period_id
       FROM account_balances ab
       FULL OUTER JOIN (
         SELECT jel.account_id, je.fiscal_period_id,
                SUM(jel.debit_amount)  AS d,
                SUM(jel.credit_amount) AS c
           FROM journal_entry_lines jel
           JOIN journal_entries je ON je.id = jel.journal_entry_id
          WHERE je.status = 'posted'
          GROUP BY jel.account_id, je.fiscal_period_id
       ) l ON l.account_id = ab.account_id AND l.fiscal_period_id = ab.fiscal_period_id
      WHERE COALESCE(ab.debit_total, 0)  IS DISTINCT FROM COALESCE(l.d, 0)
         OR COALESCE(ab.credit_total, 0) IS DISTINCT FROM COALESCE(l.c, 0)
      LIMIT 20`
  );
  const sinRastro = await query<{ n: string }>(
    `SELECT count(*) AS n
       FROM journal_entries je
      WHERE je.status = 'posted'
        AND NOT EXISTS (
          SELECT 1 FROM audit_log a
           WHERE a.entity_type = 'journal_entries' AND a.entity_id = je.id AND a.action = 'post'
        )`
  );
  const huerfanos = Number(sinRastro.rows[0]?.n ?? 0);

  if (deriva.rows.length === 0 && huerfanos === 0) {
    return {
      ...CHECK_IDENTITIES.ledgerIntegrity,
      level: 'ok',
      detail: t('doctor.ledger_integrity.ok'),
    };
  }
  const partes: string[] = [];
  if (deriva.rows.length > 0) {
    partes.push(
      t('doctor.ledger_integrity.drift', { count: deriva.rows.length, capped: deriva.rows.length === 20 ? 'yes' : 'no' })
    );
  }
  if (huerfanos > 0) {
    partes.push(t('doctor.ledger_integrity.untraced', { count: huerfanos }));
  }
  return {
    ...CHECK_IDENTITIES.ledgerIntegrity,
    level: 'fail',
    detail: partes.join('; '),
    fix: t('doctor.ledger_integrity.fix'),
  };
}

export async function checkReopenedPeriods(): Promise<CheckResult> {
  const r = await query<{ period_name: string; entity: string; reason: string; cuando: Date }>(
    `SELECT fp.period_name, le.name AS entity, a.reason, a.timestamp AS cuando
       FROM audit_log a
       JOIN fiscal_periods fp ON fp.id = a.entity_id
       JOIN legal_entities le ON le.id = fp.entity_id
      WHERE a.entity_type = 'fiscal_period' AND a.action = 'reopen'
        AND fp.status = 'open'
        AND NOT EXISTS (
          SELECT 1 FROM audit_log c
           WHERE c.entity_type = 'fiscal_period' AND c.entity_id = a.entity_id
             AND c.action = 'close' AND c.timestamp > a.timestamp
        )
      ORDER BY a.timestamp`
  );

  if (r.rows.length === 0) {
    return { ...CHECK_IDENTITIES.reopenedPeriods, level: 'ok', detail: t('doctor.reopened_periods.none') };
  }
  const primero = r.rows[0];
  return {
    ...CHECK_IDENTITIES.reopenedPeriods,
    level: 'warn',
    detail: t('doctor.reopened_periods.open', {
      count: r.rows.length, period: primero.period_name, entity: primero.entity,
    }),
    fix: 'mnemosine close --period <period> --entity <entity>',
  };
}

/**
 * F01 · SEGREGACIÓN POR COMPOSICIÓN DE ROL — el consumidor que
 * checkSoDViolations esperaba desde su nacimiento (huérfano congelado en
 * E0.2, pagado aquí). Es el control HERMANO del maker-checker por póliza:
 * aquél compara personas en una transacción; éste pregunta si un usuario
 * ACUMULA permisos en conflicto (crear proveedores y aprobar sus facturas,
 * crear pólizas y postearlas, cerrar y reabrir periodos). Se revisa donde
 * los permisos están a la vista — el perfil del usuario — y avisa como
 * `warn`: en un despacho unipersonal el conflicto es inevitable y la
 * decisión de exigir separación vive en el panel, no aquí.
 */
export async function checkPermisosEnConflicto(): Promise<CheckResult> {
  const usuarios = await query<{ email: string; permissions: unknown }>(
    `SELECT email, permissions FROM users WHERE is_active = true`
  );
  const conflictos: string[] = [];
  for (const u of usuarios.rows) {
    const permisos = Array.isArray(u.permissions) ? (u.permissions as string[]) : [];
    const violaciones = checkSoDViolations(permisos);
    for (const v of violaciones) {
      conflictos.push(`${u.email}: ${v.rule} (${v.severity})`);
    }
  }
  if (conflictos.length === 0) {
    return {
      ...CHECK_IDENTITIES.permissionConflicts,
      level: 'ok',
      detail: t('doctor.permission_conflicts.ok'),
    };
  }
  return {
    ...CHECK_IDENTITIES.permissionConflicts,
    level: 'warn',
    detail: conflictos.slice(0, 10).join('; ') + (conflictos.length > 10 ? ` … (+${conflictos.length - 10})` : ''),
    fix: t('doctor.permission_conflicts.fix'),
  };
}

/**
 * EL SELLO DE LAS GARANTÍAS (S3·sello).
 *
 * Las garantías de este esquema son disparadores, y un disparador ordinario
 * se apaga de dos maneras: `ALTER TABLE ... DISABLE TRIGGER`, que es visible
 * y deliberada, y `SET session_replication_role = 'replica'`, que es UNA
 * LÍNEA de sesión, apaga todos a la vez y no deja rastro en el esquema. La
 * 058 los pasa a ENABLE ALWAYS, que cierra la segunda vía. Contra la primera
 * no hay candado posible dentro del esquema —el dueño manda—, así que lo que
 * queda es VIGILARLA: un break-glass es legítimo; que nada lo detecte, no.
 *
 * No lleva inventario escrito a mano de qué debe estar sellado: le pregunta a
 * la base por los disparadores que la 058 COMENTÓ como garantía. Una lista
 * paralela se desincroniza el día que alguien añade la garantía número diez
 * y no la apunta.
 */
/**
 * ¿Falta alguna línea de un extracto bancario ya importado?
 *
 * Dos preguntas en una, porque son causa y consecuencia.
 *
 * LA CAUSA está en el CATÁLOGO. La 051 se distribuyó con un índice ÚNICO sobre
 * (cuenta, huella de contenido), y esa huella se calcula sobre
 * (cuenta|fecha|importe|descripción), donde no hay NADA que distinga dos
 * hechos distintos: dos comisiones de manejo de -50.00 el mismo día son dos
 * cobros, no uno repetido. `insertarLineas` inserta con `ON CONFLICT DO
 * NOTHING` sin blanco de conflicto, así que la segunda no entra Y NO FALLA: se
 * reporta como «duplicada», acusando al banco de repetir un renglón bueno.
 * T1 lo corrigió en la 051, pero editándola EN SU SITIO — y el corredor omite
 * por nombre de archivo—, así que la instalación que ya la tenía registrada se
 * quedó con el índice único. La 072 es el remedio; este chequeo dice si hizo
 * falta y si llegó.
 *
 * LA CONSECUENCIA está en los DATOS, y el remedio no la deshace: las líneas
 * que el índice ya se tragó no están, y reimportar el archivo lo bloquea
 * `UNIQUE (bank_account_id, file_sha256)`. Lo único que se puede hacer es
 * NOMBRARLAS, comparando lo que el archivo declaraba (`line_count`) contra lo
 * que hay. Por eso este chequeo existe y no basta con la migración: un WARNING
 * de `npm run migrate` no lo lee nadie.
 */
export async function checkExtractosCompletos(): Promise<CheckResult> {
  // Held in a local because this check returns from five places; see
  // `CheckIdentity` for why identity and label travel as one pair.
  const identity = CHECK_IDENTITIES.bankStatements;

  // 1. EL CATÁLOGO. Se pregunta a pg_index y pg_trigger, no al repositorio:
  //    el criterio del tablero lee el .sql y da verde en una base que carga el
  //    índice único, porque mira el archivo y no la instalación.
  const forma = await query<{ unico: boolean; ciego: boolean }>(
    `SELECT
       EXISTS (SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
                WHERE i.indrelid = 'bank_transactions'::regclass
                  AND i.indisunique AND c.relname = 'uq_bank_tx_contenido') AS unico,
       EXISTS (SELECT 1 FROM pg_trigger t
                WHERE t.tgrelid = 'bank_transactions'::regclass
                  AND t.tgname = 'bank_transactions_content_hash'
                  AND cardinality(t.tgattr::smallint[]) > 0
                  AND NOT (SELECT a.attnum FROM pg_attribute a
                            WHERE a.attrelid = t.tgrelid AND a.attname = 'content_hash')
                          = ANY (t.tgattr::smallint[])) AS ciego`
  );
  const { unico, ciego } = forma.rows[0] ?? { unico: false, ciego: false };

  // 2. LOS DATOS, Y AQUÍ POR INQUILINO CON CONTEXTO EXPLÍCITO.
  //
  // `bank_statements` está acotada por RLS y `bank_transactions` cuelga de
  // ella por su política hija. `doctor` corre con el pool normal como
  // `mnemosine_app`, que NO ignora la RLS: sin `app.current_tenant` la
  // política no devuelve error, devuelve CERO FILAS — y un cero por filtrado
  // se leería aquí como «no falta ninguna línea», que es precisamente el
  // daño que este chequeo existe para nombrar. Es la misma trampa que la 051
  // y la 060 pagaron en su relleno.
  //
  // `tenants` está fuera de la RLS por construcción (rls-policies.sql la
  // excluye junto a users, sessions y migrations), así que enumerarla es
  // legítimo, y cada recuento va dentro de su `withTenant`.
  const inquilinos = await query<{ id: string }>('SELECT id FROM tenants ORDER BY created_at');

  const cortos: Array<{ file_name: string | null; period_start: string; declaradas: string; presentes: string }> = [];
  let ciegos = 0;
  for (const tenant of inquilinos.rows) {
    try {
      const r = await withTenant(tenant.id, () =>
        query<{ file_name: string | null; period_start: string; declaradas: string; presentes: string }>(
          `SELECT s.file_name, s.period_start::text AS period_start,
                  s.line_count::text AS declaradas,
                  count(t.id)::text AS presentes
             FROM bank_statements s
             LEFT JOIN bank_transactions t ON t.statement_id = s.id
            GROUP BY s.id, s.file_name, s.period_start, s.line_count
           HAVING count(t.id) < s.line_count
            ORDER BY s.period_start
            LIMIT 20`
        )
      );
      cortos.push(...r.rows);
    } catch {
      // Un inquilino que no se pudo mirar NO es un inquilino sano: se cuenta
      // aparte y baja el veredicto, en vez de desaparecer del promedio.
      ciegos++;
    }
  }

  const faltan = cortos.reduce(
    (n, r) => n + (Number(r.declaradas) - Number(r.presentes)),
    0
  );
  const detalle = cortos
    .map((r) => `${r.file_name ?? t('doctor.bank_statements.unnamed_file')} ${r.period_start}: ${r.presentes}/${r.declaradas}`)
    .join('; ');
  // El verde tiene que decir CUÁNTO miró: uno que no lo diga es verde por no
  // mirar, y aquí mirar de menos es exactamente el modo de fallo.
  const alcance = t('doctor.bank_statements.scope', { tenants: inquilinos.rows.length, blind: ciegos });

  if (unico || ciego) {
    return {
      ...identity,
      level: 'fail',
      detail: [
        t('doctor.bank_statements.unrepaired'),
        ...(unico ? [t('doctor.bank_statements.unique_index')] : []),
        ...(ciego ? [t('doctor.bank_statements.blind_trigger')] : []),
        ...(faltan > 0
          ? [t('doctor.bank_statements.already_missing', { lines: faltan, statements: cortos.length, detail: detalle })]
          : []),
        alcance,
      ].join('; '),
      fix: t('doctor.bank_statements.unrepaired_fix'),
    };
  }

  if (faltan > 0) {
    return {
      ...identity,
      level: 'warn',
      detail: t('doctor.bank_statements.short', {
        lines: faltan,
        statements: cortos.length,
        scope: alcance,
        detail: detalle,
      }),
      // NO DICE «FALTAN», Y NO MANDA BORRAR NADA.
      //
      // Este recuento no distingue dos casos, y uno de los dos es SANO: una
      // línea que `insertarLineas` descartó porque su id nativo ya estaba en
      // la cuenta —el trimestral que contiene al mensual, el extracto
      // reemitido— no se perdió, cuelga de otro `statement_id`. La 051 nombra
      // ese traslape como hueco DECLARADO y abierto. Afirmar «faltan» sobre
      // una base sana sería el mismo modo de fallo que este chequeo denuncia,
      // trasladado al diagnóstico.
      //
      // Y el `fix` anterior mandaba soltar la fila de `bank_statements` para
      // reimportar: es evidencia fiscal y es el padre de
      // `bank_transactions.statement_id`. Sobre el caso sano, ese consejo
      // destruye el documento y reimporta un archivo que descartaría las
      // mismas líneas otra vez.
      fix: t('doctor.bank_statements.short_fix'),
    };
  }

  if (ciegos > 0) {
    return {
      ...identity,
      level: 'warn',
      detail: t('doctor.bank_statements.blind', { scope: alcance }),
      fix: t('doctor.bank_statements.blind_fix'),
    };
  }

  return {
    ...identity,
    level: 'ok',
    detail: t('doctor.bank_statements.ok', { scope: alcance }),
  };
}

export async function checkSelloDeGarantias(): Promise<CheckResult> {
  const r = await query<{ tgname: string; relname: string; tgenabled: string }>(
    `SELECT t.tgname, c.relname, t.tgenabled
       FROM pg_trigger t
       JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_description d ON d.objoid = t.oid
        AND d.classoid = 'pg_trigger'::regclass
      WHERE d.description LIKE 'garantia-sellada:%'
        AND NOT t.tgisinternal
      ORDER BY c.relname, t.tgname`
  );

  if (r.rows.length === 0) {
    return {
      ...CHECK_IDENTITIES.guaranteeTriggers,
      level: 'warn',
      detail: t('doctor.guarantee_triggers.none'),
      fix: 'npm run migrate',
    };
  }

  // 'A' = ALWAYS. 'O' = origin (se calla bajo session_replication_role),
  // 'D' = disabled, 'R' = sólo réplica. Cualquiera menos 'A' es un hueco.
  const flojos = r.rows.filter((t) => t.tgenabled !== 'A');
  if (flojos.length > 0) {
    const apagados = flojos.filter((t) => t.tgenabled === 'D');
    return {
      ...CHECK_IDENTITIES.guaranteeTriggers,
      level: 'fail',
      detail: t('doctor.guarantee_triggers.unsealed', {
        loose: flojos.length,
        total: r.rows.length,
        off: apagados.length,
        list: flojos.map((g) => `${g.relname}.${g.tgname}=${g.tgenabled}`).join(', '),
      }),
      fix: t('doctor.guarantee_triggers.fix'),
    };
  }

  return {
    ...CHECK_IDENTITIES.guaranteeTriggers,
    level: 'ok',
    detail: t('doctor.guarantee_triggers.ok', { count: r.rows.length }),
  };
}

// ============================================================
// G3 · EL ROL QUE SÓLO MIRA
//
// `mnemosine_auditor` no puede nacer en una migración: un rol es objeto de
// CLÚSTER y el migrador no tiene CREATEROLE, deliberadamente desde S3 (la
// 061 lo explica). Lo crea quien opera el clúster con scripts/rol-auditor.sql.
//
// Y una garantía que vive en un guion que alguien tiene que acordarse de
// correr es una garantía que un día no está. Así que se MIRA, con el mismo
// patrón que la 058 estrenó para el sello de las garantías: el sistema no
// asume sus defensas.
//
// Los tres niveles no son grados de la misma cosa:
//
//  · 'warn' — no hay rol. El sistema opera perfectamente; lo que no se puede
//    es dar acceso a un auditor externo sin darle credenciales de escritura.
//    Es una capacidad que falta, no una avería.
//  · 'fail' — hay rol Y PUEDE SALTARSE LA RLS. Es peor que no tenerlo: un
//    sólo-lectura que atraviesa el aislamiento le enseña a un auditor
//    externo los libros de todos los demás inquilinos del despacho, en
//    silencio, porque leer no dispara nada. Lo mismo vale para un rol de
//    auditor con escritura o con LOGIN: deja de ser lo que su nombre dice.
//  · 'ok' — está, es NOLOGIN, no salta la RLS y no escribe.
// ============================================================
export async function checkRolAuditor(): Promise<CheckResult> {
  // Held in a local because this check returns from seven places; see
  // `CheckIdentity` for why identity and label travel as one pair.
  const identity = CHECK_IDENTITIES.auditorRole;
  const rol = await query<{
    rolcanlogin: boolean;
    rolbypassrls: boolean;
    rolsuper: boolean;
    rolcreaterole: boolean;
  }>(
    `SELECT rolcanlogin, rolbypassrls, rolsuper, rolcreaterole
       FROM pg_roles WHERE rolname = 'mnemosine_auditor'`
  );

  if (rol.rows.length === 0) {
    return {
      ...identity,
      level: 'warn',
      detail: t('doctor.auditor_role.missing'),
      fix: t('doctor.auditor_role.missing_fix'),
    };
  }

  const r = rol.rows[0];

  // Escritura concedida sobre CUALQUIER tabla del esquema. Un solo INSERT
  // basta para que el rol deje de ser lo que su nombre promete, así que se
  // pregunta por el hecho, no por el conteo.
  const escribe = await query<{ tabla: string; privilegio: string }>(
    `SELECT table_name AS tabla, privilege_type AS privilegio
       FROM information_schema.table_privileges
      WHERE grantee = 'mnemosine_auditor'
        AND table_schema = 'public'
        AND privilege_type IN ('INSERT', 'UPDATE', 'DELETE', 'TRUNCATE')
      ORDER BY table_name, privilege_type
      LIMIT 5`
  );

  const graves: string[] = [];
  if (r.rolbypassrls) graves.push(t('doctor.auditor_role.bypasses_rls'));
  if (r.rolsuper) graves.push(t('doctor.auditor_role.superuser'));
  if (r.rolcreaterole) graves.push(t('doctor.auditor_role.creates_roles'));
  if (escribe.rows.length > 0) {
    graves.push(
      t('doctor.auditor_role.writes', { grants: escribe.rows.map((e) => `${e.tabla}:${e.privilegio}`).join(', ') })
    );
  }
  if (graves.length > 0) {
    return {
      ...identity,
      level: 'fail',
      detail: `mnemosine_auditor ${graves.join('; ')}`,
      fix: t('doctor.auditor_role.grave_fix'),
    };
  }

  // LOGIN es su propio renglón y NO es 'fail': el rol sigue sin poder
  // escribir y sigue sujeto a la RLS, así que los libros están a salvo. Lo
  // que se pierde es el «quién»: una cuenta compartida por cuatro personas
  // del despacho contesta «alguien del despacho», que es exactamente la
  // respuesta que este producto existe para no dar.
  if (r.rolcanlogin) {
    return {
      ...identity,
      level: 'warn',
      detail: t('doctor.auditor_role.login'),
      fix: t('doctor.auditor_role.login_fix'),
    };
  }

  // LO QUE LEE SIN QUE NADA LO FILTRE. Es el renglón que faltaba, y es la
  // fuga más cara que este rol puede tener.
  //
  // La RLS no llega a todas partes: `rls-policies.sql` genera políticas desde
  // el catálogo y sólo alcanza a las tablas con `tenant_id` o `entity_id`, y
  // una VISTA MATERIALIZADA no está sujeta a RLS en absoluto —sus filas ya
  // están escritas—. Peor: las refresca `mnemosine_refresher`, que tiene
  // BYPASSRLS a propósito (R3), así que `mv_trial_balance` contiene la
  // balanza de TODOS los inquilinos y `GRANT SELECT ON ALL TABLES` se la
  // entregaba al auditor. Medido: el ACL quedaba en
  // `mnemosine_auditor=r/mnemosine_refresher` sólo por correr el guion.
  //
  // Aquí no se clasifica nada —doctor no puede saber si una tabla sin
  // inquilino es referencia global o una fuga—: se ENUMERA lo que el auditor
  // lee sin aislamiento, y se separa en dos. Las vistas materializadas son
  // 'fail' sin discusión, porque ninguna lo es. Las tablas se nombran en el
  // detalle para que el operador vea la lista y note el día que crece.
  const sinFiltro = await query<{ relname: string; es_vista: boolean }>(
    `SELECT c.relname, c.relkind = 'm' AS es_vista
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relkind IN ('r','p','m')
        AND NOT c.relispartition
        AND NOT c.relrowsecurity
        AND has_table_privilege('mnemosine_auditor', c.oid, 'SELECT')
      ORDER BY c.relname`
  );
  const vistas = sinFiltro.rows.filter((r) => r.es_vista).map((r) => r.relname);
  const tablasSinFiltro = sinFiltro.rows.filter((r) => !r.es_vista).map((r) => r.relname);

  if (vistas.length > 0) {
    return {
      ...identity,
      level: 'fail',
      detail: t('doctor.auditor_role.matviews', { count: vistas.length, views: vistas.join(', ') }),
      fix: t('doctor.auditor_role.matviews_fix'),
    };
  }

  // Cobertura, contada sobre lo que de verdad tiene que poder leer: las tablas
  // CON política. Contarlas todas obligaba a restar a mano las que se niegan
  // —«menos tres: users, sessions, tenants»— y ese tres se quedó corto en
  // cuanto el guion tuvo que negar la cuarta. Un número escrito a mano en dos
  // archivos distintos se desincroniza; éste se lo pregunta al catálogo.
  const cobertura = await query<{ legibles: string; totales: string }>(
    `SELECT
       (SELECT count(*)::text FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relkind IN ('r','p') AND NOT c.relispartition
           AND c.relrowsecurity
           AND has_table_privilege('mnemosine_auditor', c.oid, 'SELECT')) AS legibles,
       (SELECT count(*)::text FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relkind IN ('r','p') AND NOT c.relispartition
           AND c.relrowsecurity) AS totales`
  );
  // Sin fila no se puede medir la cobertura, y una comprobación que revienta
  // se lleva por delante a las que vienen detrás: `runDoctor` las corre en
  // secuencia. Lo que no se puede medir se dice.
  if (cobertura.rows.length === 0) {
    return {
      ...identity,
      level: 'warn',
      detail: t('doctor.auditor_role.coverage_unmeasured'),
      fix: t('doctor.auditor_role.coverage_unmeasured_fix'),
    };
  }
  const legibles = parseInt(cobertura.rows[0].legibles, 10);
  const totales = parseInt(cobertura.rows[0].totales, 10);
  const sinConceder = totales - legibles;

  if (sinConceder > 0) {
    return {
      ...identity,
      level: 'warn',
      detail: t('doctor.auditor_role.ungranted', { readable: legibles, total: totales, missing: sinConceder }),
      fix: t('doctor.auditor_role.ungranted_fix'),
    };
  }

  // El detalle nombra lo que lee sin aislamiento aunque esté bien: son las
  // tablas de referencia global (tipos de cambio, catálogos del SAT, tarifas),
  // y verlas escritas es lo que hace que alguien note el día que aparece una
  // que no lo es.
  const nota = tablasSinFiltro.length > 0
    ? `; ${t('doctor.auditor_role.global_tables', { count: tablasSinFiltro.length, tables: tablasSinFiltro.join(', ') })}`
    : '';
  return {
    ...identity,
    level: 'ok',
    detail: t('doctor.auditor_role.ok', { count: legibles, note: nota }),
  };
}

// ============================================================
// HIGIENE DE LA MEMORIA (A5·2)
//
// La memoria del despacho es la única parte del sistema que CRECE sola y a
// la que nadie vigilaba. Se cuelga de doctor y copia su modelo: enumerar
// todo aunque el anterior falle, separar el fallo del aviso, y dar el
// comando exacto del remedio en vez del síntoma.
//
// Son TRES comprobaciones y no una, porque son tres enfermedades distintas
// con tres remedios distintos:
//
//  1. `Memory conflicts` — dos criterios visibles peleándose la misma
//     decisión. El modelo ve los dos y elige uno sin decir cuál.
//  2. `Memory in the prompt` — criterios que existen y que el modelo NO ve:
//     los que caen fuera del recorte del digest y los que cuelgan de una
//     entidad desactivada. Misma enfermedad en dos estadios, un solo
//     renglón.
//  3. `Memory vs policy panel` — un precedente reabriendo por la puerta de
//     atrás una decisión que el panel ya cerró por la de delante.
//
// NINGUNA es 'fail', y no es pereza: 'fail' significa en este archivo «el
// sistema no puede operar», y con la memoria contradictoria el sistema opera
// —mal, pero opera—, igual que `Segregation of duties` o `Reopened
// periods`, que son avisos por la misma razón. Poner en rojo, y en código de
// salida 1, una instalación que trabaja es lo que enseña a la gente a
// ignorar doctor.
//
// Y ninguna RESUELVE nada: doctor detecta e imprime el comando; quien
// decide cuál criterio manda es el humano.
// ============================================================

/** Recorta una respuesta para que quepa en un renglón sin perder lo que dice. */
const recorte = (s: string, n = 60): string =>
  s.length <= n ? s : `${s.slice(0, n - 1)}…`;

export async function checkMemoryConflicts(): Promise<CheckResult> {
  // `{}` = todas las entidades, ESCRITO. doctor no tiene contexto de entidad
  // y las quiere todas; el CLI sí lo tiene y acota. La diferencia entre las
  // dos llamadas tiene que verse, no deducirse de un argumento que falta.
  const { conflicts, scanned } = await detectMemoryConflicts({});

  if (conflicts.length === 0) {
    return {
      ...CHECK_IDENTITIES.memoryConflicts,
      level: 'ok',
      // El denominador va siempre: cero conflictos sobre cero memoria no es
      // un certificado de buena salud.
      detail:
        scanned === 0
          ? t('doctor.memory_conflicts.empty')
          : t('doctor.memory_conflicts.ok', { count: scanned }),
    };
  }

  const muestra = conflicts.slice(0, 3).map((c) => {
    const dichos = c.answers.slice(0, 3).map((a) => `"${recorte(a)}"`).join(' vs ');
    return t('doctor.memory_conflicts.sample', {
      entity: c.entityName, scope: c.scope, key: recorte(c.key, 40), answers: dichos,
    });
  });

  return {
    ...CHECK_IDENTITIES.memoryConflicts,
    level: 'warn',
    detail: t('doctor.memory_conflicts.found', {
      count: conflicts.length,
      active: scanned,
      list: muestra.join('; ') + (conflicts.length > 3 ? ` … (+${conflicts.length - 3})` : ''),
      check: CHECK_IDENTITIES.memoryVisibility.name,
    }),
    fix: t('doctor.memory_conflicts.fix', {
      list: 'mnemosine memory --conflicts --entity <entity>', retire: 'mnemosine memory retire <id>',
    }),
  };
}

export async function checkMemoryVisibility(): Promise<CheckResult> {
  const entidades = await query<{ id: string; name: string }>(
    `SELECT id, name FROM legal_entities WHERE is_active = true ORDER BY name`
  );

  const fuera: string[] = [];
  let activos = 0;
  let vistos = 0;
  // TODAS las entidades activas, hasta el final. En un despacho con varias,
  // parar en la primera desbordada dejaría al resto sin avisar — y el aviso
  // no dice «hay una»: dice cuántos precedentes no llegan al prompt.
  for (const e of entidades.rows) {
    if (!e.id) continue;
    // El digest se lee POR SU FUNCIÓN Y SIN ARGUMENTOS: si mañana cambia el
    // recorte o el presupuesto, esta medida cambia con él en vez de mentir
    // sobre un digest que ya no existe. `digestCoverage` ya no admite un
    // presupuesto propio, justamente para que aquí no se pueda medir uno que
    // ninguna sesión recibe.
    const c = await digestCoverage({ entityId: e.id });
    activos += c.active;
    vistos += c.visible;
    if (c.hidden > 0) {
      fuera.push(t('doctor.memory_visibility.hidden', {
        entity: e.name, hidden: c.hidden, active: c.active, max: c.maxEntries,
      }));
    }
  }

  const varados = await detectStrandedMemory();
  const varadosTotal = varados.reduce((n, v) => n + v.count, 0);

  if (fuera.length === 0 && varadosTotal === 0) {
    return {
      ...CHECK_IDENTITIES.memoryVisibility,
      level: 'ok',
      detail: t('doctor.memory_visibility.ok', { visible: vistos, active: activos }),
    };
  }

  const partes: string[] = [];
  if (fuera.length > 0) {
    // El mismo trato que en `Memory conflicts`: se enseñan tres y se DICE
    // cuántas quedan detrás. Cortar en tres sin decirlo esconde entidades
    // desbordadas justo en el renglón que existe para no esconderlas.
    partes.push(
      fuera.slice(0, 3).join('; ') + (fuera.length > 3 ? ` … (+${fuera.length - 3})` : '')
    );
  }
  if (varadosTotal > 0) {
    partes.push(
      t('doctor.memory_visibility.stranded', {
        count: varadosTotal,
        list: varados.slice(0, 3).map((v) => `${v.entityName}×${v.count}`).join(', '),
      })
    );
  }

  return {
    ...CHECK_IDENTITIES.memoryVisibility,
    level: 'warn',
    detail: t('doctor.memory_visibility.found', { findings: partes.join('; ') }),
    fix: t('doctor.memory_visibility.fix', {
      list: 'mnemosine memory --entity <entity> --all', retire: 'mnemosine memory retire <id>',
    }),
  };
}

export async function checkMemoryAgainstPolicies(): Promise<CheckResult> {
  const choques = await detectPolicyContradictions({});
  if (choques.length === 0) {
    return {
      ...CHECK_IDENTITIES.memoryVsPolicies,
      level: 'ok',
      detail: t('doctor.memory_policies.ok'),
    };
  }
  const muestra = choques
    .slice(0, 3)
    .map((c) =>
      t('doctor.memory_policies.sample', {
        entity: c.entityName,
        policy: c.policyKey,
        value: c.resolvedValue,
        answer: recorte(c.precedentAnswer),
        instead: c.namedInstead.join(', '),
      })
    );
  return {
    ...CHECK_IDENTITIES.memoryVsPolicies,
    level: 'warn',
    detail: t('doctor.memory_policies.found', {
      count: choques.length,
      list: muestra.join('; ') + (choques.length > 3 ? ` … (+${choques.length - 3})` : ''),
    }),
    fix: t('doctor.memory_policies.fix', { correct: 'mnemosine memory correct <id>', panel: 'mnemosine pending' }),
  };
}
