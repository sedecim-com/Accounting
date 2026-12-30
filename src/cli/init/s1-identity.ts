import { query, enterTenant, currentTenant, withTenant } from '../../database/connection.js';
import { checkEntities } from '../../ai/doctor-service.js';
import { ensureEntityAccounting } from '../../services/accounting/entity-accounting.js';
import { createEntity as createEntityService, normalizeTaxId } from '../../services/entity/entity-service.js';
import { parseIncorporationDate, rfcPersonType } from '../../services/entity/fiscal-identity.js';
import {
  currentFiscalYearNumber, ensureFiscalYear, entityFiscalYearBoundsOrRefuse, fiscalYearNumberOn,
} from '../../services/accounting/fiscal-calendar-service.js';
import { fiscalYearStartMonth } from '../../services/jurisdiction/jurisdiction.js';
import type { CheckIdentity, CheckResult } from '../../ai/doctor-service.js';
import { t } from '../../i18n/index.js';
import { AppError } from '../../utils/errors.js';
import { followCreatedEntity } from '../kernel/entity-context.js';
import { resolveEnvTarget, upsertEnvVar } from './s0-infra.js';
import type { SectionContext, SectionStatus, SetupSection } from './section.js';

// ============================================================
// S1 · IDENTITY: tenant, organization, legal entity and fiscal year
// Sets MNEMOSINE_TENANT in .env so that RLS scopes from
// startup, not after the first query.
// ============================================================

const CATALOGS = {
  MX: { currency: 'MXN', standard: 'mx_nif', taxIdType: 'rfc', entityType: 'sa' },
  USA: { currency: 'USD', standard: 'us_gaap', taxIdType: 'ein', entityType: 'corporation' },
} as const;

type Country = keyof typeof CATALOGS;

/**
 * The check this section adds to the one it borrows from doctor. The label
 * says "fiscal year" because that is what the wizard just created; the id says
 * what is actually measured, which is whether any period is open to post into.
 * See `CheckIdentity` in doctor-service for why the two are not the same word.
 */
export const FISCAL_YEAR: CheckIdentity = {
  id: 'open-fiscal-periods',
  get name(): string {
    return t('doctor.check.open_fiscal_periods');
  },
};

export interface IdentidadDeps {
  cwd?: string;
  /** Home directory for ~/.mnemosine/.env; default os.homedir(). */
  home?: string;
}

export class IdentidadSection implements SetupSection {
  readonly id = 'identidad' as const;
  get title(): string {
    return t('init.identity.title');
  }
  readonly required = true;

  constructor(private readonly deps: IdentidadDeps = {}) {}

  async status(): Promise<SectionStatus> {
    const r = await query<{ entities: string; periods: string }>(
      `SELECT (SELECT count(*)::text FROM legal_entities WHERE is_active) AS entities,
              (SELECT count(*)::text FROM fiscal_periods) AS periods`
    );
    const entities = parseInt(r.rows[0].entities, 10);
    if (entities === 0) return 'missing';
    // An entity without fiscal periods cannot post anything: it is half done.
    return parseInt(r.rows[0].periods, 10) === 0 ? 'partial' : 'ok';
  }

  async verify(): Promise<CheckResult[]> {
    const checks: CheckResult[] = [await checkEntities()];
    const p = await query<{ n: string }>(
      `SELECT count(*)::text n FROM fiscal_periods WHERE status IN ('open','future')`
    );
    const open = parseInt(p.rows[0].n, 10);
    checks.push(
      open === 0
        ? {
            ...FISCAL_YEAR,
            level: 'fail',
            detail: t('init.identity.check.no_open_periods'),
            fix: 'mnemosine init --section identity',
          }
        : { ...FISCAL_YEAR, level: 'ok', detail: t('init.identity.check.periods_available', { count: open }) }
    );
    return checks;
  }

  async configure(ctx: SectionContext): Promise<void> {
    // Acotado al inquilino fijado, si lo hay. Sin el filtro, una instalación
    // con varios despachos listaba las entidades de todos y adoptaba el
    // inquilino de la PRIMERA POR NOMBRE, que no tiene por qué ser la del
    // usuario que está corriendo el asistente.
    // El inquilino EFECTIVO, no el del entorno (#90): el gancho ya resolvió la
    // precedencia, y filtrar este SELECT por el .env enseñaba las sociedades de
    // otro despacho cuando se había pedido `--tenant`.
    const fijado = currentTenant() ?? process.env.MNEMOSINE_TENANT ?? null;
    const existing = await query<{ id: string; name: string; tax_id: string; tenant_id: string }>(
      `SELECT id, name, tax_id, tenant_id FROM legal_entities
        WHERE is_active AND ($1::uuid IS NULL OR tenant_id = $1::uuid)
        ORDER BY name`,
      [fijado]
    );

    if (existing.rows.length > 0) {
      ctx.print(`  ${t('init.identity.existing', { count: existing.rows.length })}`);
      for (const e of existing.rows) ctx.print(`    · ${e.name} (${e.tax_id})`);
      const add = await ctx.confirm(`  ${t('init.identity.add_another')}`, false);
      if (!add) {
        // Pin the tenant of the first one so RLS stays active, once its year is
        // there: a year that is refused leaves the .env and this process as they were.
        await withTenant(existing.rows[0].tenant_id, () => this.ensureFiscalYear(existing.rows[0].id, ctx));
        await this.persistTenant(existing.rows[0].tenant_id, ctx);
        await this.ensureContabilidad(existing.rows[0].id, existing.rows[0].tenant_id, ctx);
        return;
      }
    }

    const name = ctx.flags.entity ?? (await ctx.askText(`  ${t('init.identity.name_prompt')} `));
    if (!name) {
      ctx.print(`  ${t('init.identity.no_name')}`);
      return;
    }
    const countryPrompt = `  ${t('init.identity.country_prompt', { choices: 'MX/USA', default: 'MX' })} `;
    const countryRaw = (ctx.flags.country ?? (await ctx.askText(countryPrompt)) ?? 'MX').toUpperCase();
    const country: Country = countryRaw === 'USA' ? 'USA' : 'MX';
    const cat = CATALOGS[country];
    const taxLabel = country === 'MX' ? 'RFC' : 'EIN';
    const typedTaxId = ctx.flags.rfc ?? (await ctx.askText(`  ${taxLabel}: `));
    if (!typedTaxId) {
      ctx.print(`  ${t('init.identity.no_tax_id', { label: taxLabel })}`);
      return;
    }
    // As the entity will keep it: with a hyphen or a space it says no person type.
    const taxId = normalizeTaxId(typedTaxId, country);
    const currency = ctx.flags.currency ?? cat.currency;
    const incorporatedOn = await this.askIncorporation(taxId, country, ctx);
    if (incorporatedOn === null) {
      ctx.print(`  ${t('init.identity.input_ended')}`);
      return;
    }

    const created = await this.createEntity({ name, taxId, country, currency, cat, incorporatedOn });
    await this.persistTenant(created.tenantId, ctx);
    await followCreatedEntity(created.entityId, this.deps.home);
    ctx.print(`  ✔ ${t('init.identity.created', { name, taxId, country, currency })}`);
    await this.ensureFiscalYear(created.entityId, ctx);
    await this.ensureContabilidad(created.entityId, created.tenantId, ctx);
  }

  /**
   * The day a company was incorporated (MNE-001-348), asked before its first
   * year is created: the year starts on it. An empty answer, no terminal and
   * --yes all mean «before this fiscal year», a whole year. Input that ends
   * answers nothing, least of all a date just refused: null, and the caller
   * stops. A Mexican natural
   * person is not asked: only companies are incorporated. A day after the
   * current fiscal year, the one this section creates, is asked again: here
   * nothing is written yet, and `ensureFiscalYear` would refuse it once the
   * entity and its tenant were.
   */
  private async askIncorporation(taxId: string, country: Country, ctx: SectionContext): Promise<string | null | undefined> {
    if (rfcPersonType(taxId) === 'fisica') return undefined;
    const startMonth = fiscalYearStartMonth(country === 'USA' ? 'US' : 'MX');
    const year = fiscalYearNumberOn(new Date(), startMonth);
    // Only `askLine` tells Enter from the end of the input (section.ts).
    const canEnd = ctx.askLine && ctx.rl !== null && ctx.flags.yes !== true;
    const ask = canEnd ? ctx.askLine! : ctx.askText;
    for (;;) {
      const typed = await ask(`  ${t('init.identity.incorporated_prompt')} `);
      if (typed === null && canEnd) return null;
      if (!typed) return undefined;
      try {
        const day = parseIncorporationDate(typed, taxId);
        entityFiscalYearBoundsOrRefuse(year, startMonth, day);
        return day;
      } catch (err) {
        if (!(err instanceof AppError)) throw err;
        ctx.print(`  ${err.localized()}`);
        if (err.code === 'FISCAL_YEAR_BEFORE_INCORPORATION') {
          ctx.print(`  ${t('init.identity.incorporated_later', {
            create: 'mnemosine entity create --incorporated-on', year: 'mnemosine year create',
          })}`);
        }
      }
    }
  }

  /** Pins the tenant in .env and in the process: RLS scopes from startup. */
  private async persistTenant(tenantId: string, ctx: SectionContext): Promise<void> {
    const options = { home: this.deps.home };
    const envPath = await resolveEnvTarget(ctx, this.deps.cwd ?? process.cwd(), options);
    upsertEnvVar(envPath, 'MNEMOSINE_TENANT', tenantId, ctx.print, options);
    process.env.MNEMOSINE_TENANT = tenantId;
    enterTenant(tenantId);
    ctx.print(`  ✔ ${t('init.identity.tenant_pinned', { path: envPath })}`);
  }

  /**
   * El alta delega en services/entity/entity-service.
   *
   * El asistente tenía su propio camino y con él dos defectos que el
   * servicio no comete:
   *
   *  · Elegía el inquilino con `ORDER BY created_at ASC LIMIT 1`, o sea que
   *    en una instalación con varios metía la empresa nueva en el MÁS VIEJO
   *    —los libros de otro despacho— sin decir nada. El servicio se niega y
   *    los lista para que alguien elija.
   *  · Atribuía la creación a la propia entidad. El servicio resuelve un
   *    usuario de sistema real, que es lo que `created_by` necesita para
   *    significar algo.
   */
  private async createEntity(input: {
    name: string; taxId: string; country: Country; currency: string;
    cat: typeof CATALOGS[Country]; incorporatedOn?: string;
  }): Promise<{ tenantId: string; entityId: string }> {
    const r = await createEntityService({
      name: input.name,
      taxId: input.taxId,
      country: input.country,
      currency: input.currency,
      incorporatedOn: input.incorporatedOn,
      // Si el asistente ya fijó inquilino —o venía de .env— se respeta; si no,
      // el servicio decide, y con varios exige elegir en vez de adivinar.
      // Y la sociedad se CREA bajo el inquilino efectivo: crearla bajo el del
      // .env mientras se pidió otro es escribir en el despacho equivocado.
      tenantId: currentTenant() ?? process.env.MNEMOSINE_TENANT ?? undefined,
    });
    return { tenantId: r.tenantId, entityId: r.entityId };
  }

  /**
   * Chart of accounts + account_roles. Without this an entity cannot post a
   * single invoice: postInvoiceEntry and friends resolve their accounts
   * through account_roles, and nothing used to populate that table — the
   * error message even claimed `mnemosine init` did.
   *
   * 'auto': a brand-new entity gets the full base chart; one that arrived
   * through onboarding keeps its own and only gets its roles mapped.
   */
  private async ensureContabilidad(
    entityId: string,
    tenantId: string,
    ctx: SectionContext
  ): Promise<void> {
    // El asistente no tiene usuario en sesión: las secciones posteriores son
    // las que crean usuarios. Se atribuye a la propia entidad, igual que hace
    // el resto del alta, y queda trazado en created_by.
    const r = await ensureEntityAccounting(entityId, tenantId, entityId, { estrategia: 'auto' });
    if (r.cuentasBaseCreadas.length > 0) {
      ctx.print(`  ✔ ${t('init.identity.chart_seeded', { count: r.cuentasBaseCreadas.length })}`);
    } else if (r.teniaCatalogo) {
      ctx.print(`  ✔ ${t('init.identity.chart_kept')}`);
    }
    if (r.accountsCreated.length > 0) {
      ctx.print(`  ✔ ${t('init.identity.control_accounts', { count: r.accountsCreated.length })}`);
    }
    if (r.rolesMapped > 0) {
      ctx.print(`  ✔ ${t('init.identity.roles_mapped', { count: r.rolesMapped })}`);
    }
    if (r.unmapped.length > 0) {
      ctx.print(`  ⚠ ${t('init.identity.roles_unmapped', { count: r.unmapped.length })}`);
      for (const u of r.unmapped.slice(0, 6)) {
        ctx.print(`      ${t('init.identity.expected_code', { role: u.role, code: u.code })}`);
      }
      ctx.print(`      ${t('init.identity.map_with', { command: 'mnemosine doctor' })}`);
    }
  }

  /**
   * Current fiscal year with its monthly periods: without this nothing posts.
   * «Current» is the entity's: a year starting in July is named by the year
   * it ends in, so in December 2026 it is 2027 (MNE-001-330).
   * The calendar itself now lives in services/accounting/fiscal-calendar-service.ts,
   * so `mnemosine year create` builds exactly the same one for any other year
   * instead of the wizard being the only way to get a calendar.
   */
  private async ensureFiscalYear(entityId: string, ctx: SectionContext): Promise<void> {
    const year = await currentFiscalYearNumber(entityId);
    const result = await ensureFiscalYear(entityId, year);
    if (result.created) {
      ctx.print(`  ✔ ${t('init.identity.year_created', { year, ...result.calendar })}`);
    } else if (result.periods === 0) {
      // The year row exists but carries no periods, so nothing can be posted.
      // ensureFiscalYear will not fill it in (the INSERT would collide on
      // UNIQUE(entity_id, year_number)); saying "already has periods" here
      // would tick a checkbox for a calendar that does not exist.
      ctx.print(`  ! ${t('init.identity.year_empty', { year, command: 'mnemosine year create' })}`);
    } else {
      ctx.print(`  ✔ ${t('init.identity.year_has', { year, count: result.periods })}`);
    }
  }
}
