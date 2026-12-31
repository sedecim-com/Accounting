import * as fs from 'node:fs';
import type { Command } from 'commander';
import { bootstrapTenant, listEntities, resolveArchivedEntity } from '../ai/context.js';
import { withTransaction } from '../database/connection.js';
import {
  createEntity,
  archiveEntity,
  restoreEntity,
  getEntityTaxProfile,
  updateEntityTaxProfile,
  setEntityLanguage,
  readEntityLanguage,
  entityLanguageRefusal,
  COUNTRY_PROFILES,
  type Country,
} from '../services/entity/entity-service.js';
import { rfcPersonType } from '../services/entity/fiscal-identity.js';
import { setEntityIncorporationDate } from '../services/entity/incorporation-date.js';
import { resolveReviewer } from '../ai/draft-service.js';
import {
  minimumWageZoneOf,
  parseMinimumWageZone,
  setEntityMinimumWageZone,
} from '../services/payroll/mx/minimum-wage-zone.js';
import { MINIMUM_WAGE_ZONES } from '../database/enums.js';
import { declareBorderRegion, parseBorderRegionDeclaration } from '../services/jurisdiction/border-region.js';
import { entityLocaleOf } from '../services/jurisdiction/jurisdiction.js';
import { registerEntityRiskPremium } from './entity-risk-premium-command.js';
import type { Palette } from './palette.js';
import {
  declareRisk,
  gateMutation,
  render,
  withContext,
  withOutput,
  withSelection,
  useEntity,
  resolveActiveEntity,
  clearActiveEntity,
  cachedEntityLocale,
  refreshEntityLanguage,
  followCreatedEntity,
  readState,
  statePath,
  notFound,
  usageError,
  globalsOf,
  exitCodeFor,
  optionByKey,
  argumentByKey,
  describeCommand,
} from './kernel/index.js';
import { t, type TranslationKey } from '../i18n/index.js';
import { describeLocale, type Locale } from '../i18n/locale.js';
import { languageName } from './lang-line.js';

const ZONE_PARAMS = { params: { zones: MINIMUM_WAGE_ZONES.join(' | ') } };

/** An unsupported --language is a usage error, said before anything is read or written. */
function assertLanguageFlag(raw: string | undefined): void {
  if (raw !== undefined && readEntityLanguage(raw) === undefined) throw usageError(entityLanguageRefusal(raw));
}

// ============================================================
// mnemosine entity
// The context mechanism a firm cannot work without: one bookkeeper,
// many client companies. `entity use` pins the company so every
// later command stops needing --entity, which is both the most
// typed flag and therefore the most mistyped one.
//
// `entity show` with no argument answers the question that matters
// before any write — "which books am I about to touch, and why
// that one?" — by naming the source of the choice, not just the
// name. A pinned entity that silently differs from the one the
// user has in mind is how a posting lands in the wrong company.
//
// SECURITY: the CURP of an entity that is a natural person (#1340) comes from
// a file and never from the command line, as an employee's: a flag would leave
// it in shell history and in `ps` output. It is shown and audited by its last
// three characters, with no flag that prints it whole.
//
// Supersedes the flat `entities` command, which stays as a
// deprecated alias per the naming rulebook (R9): old names keep
// working and say so on stderr.
// ============================================================

const EXAMPLES = {
  list: `
Examples:
  # Every active company of the firm; the pinned one carries a *.
  mnemosine entity list
`,
  show: `
Examples:
  # The entity commands would use right now, and why that one.
  mnemosine entity show
  # One company by RFC, with its tax regime and fiscal postal code.
  mnemosine entity show GAL150623QK8 --json
`,
  use: `
Examples:
  # Pin a company so later commands stop needing --entity.
  mnemosine entity use GAL150623QK8
`,
  create: `
Examples:
  # A Mexican company with its c_RegimenFiscal and fiscal postal code.
  mnemosine entity create "Grupo Alameda SA de CV" --tax-id GAL150623QK8 --tax-regime 601 --tax-postal-code 01000
  # A US company: the EIN, and the functional currency follows the country.
  mnemosine entity create "Alameda Holdings Inc" --tax-id 12-3456789 --country USA
  # A US company whose fiscal year runs July to June (year create 2027: July 2026 to June 2027).
  mnemosine entity create "Alameda Holdings Inc" --tax-id 12-3456789 --country USA --fiscal-year-start 7
  # A company incorporated on 15 May: year create 2026 starts that day (LGSM art. 8o.-A).
  mnemosine entity create "Grupo Alameda SA de CV" --tax-id GAL260515QK8 --incorporated-on 2026-05-15
  # A US company whose firm reads Spanish; without --language it is its jurisdiction's, English.
  mnemosine entity create "Alameda Holdings Inc" --tax-id 12-3456789 --country USA --language es-MX
  # A natural person: the CURP from a file, {"curp": "…"}, so it never reaches shell history.
  mnemosine entity create "Xochilt Casas Chávez" --tax-id CACX7605101P8 --tax-regime 612 --tax-postal-code 36257 --file curp.json
`,
  edit: `
Examples:
  # Declare the regime of an entity created without it.
  mnemosine entity edit GAL150623QK8 --tax-regime 626 --reason "Tax status certificate 2026"
  # Correct the fiscal postal code only.
  mnemosine entity edit GAL150623QK8 --tax-postal-code 64000
  # The IMSS employer registration the payroll CFDI states.
  mnemosine entity edit GAL150623QK8 --imss-registration Y5412345109
  # The language the company gives its users; auto goes back to its jurisdiction's.
  mnemosine entity edit GAL150623QK8 --language en-US --reason "Foreign parent company"
  # The CURP of an employer that is a natural person, from a file: {"curp": "…"}.
  mnemosine entity edit CACX7605101P8 --file curp.json
`,
  archive: `
Examples:
  # Archive a company the firm no longer keeps; its ledger stays.
  mnemosine entity archive GAL150623QK8 --reason "Engagement ended"
`,
  unset: `
Examples:
  # Go back to naming the company on every command.
  mnemosine entity unset
`,
};

export interface EntityCommandDeps {
  palette: Palette;
  shutdown: (code: number) => Promise<void> | void;
  reportError: (err: unknown) => void;
  /** Overridable for tests; defaults to the real home directory. */
  home?: string;
}

interface ListOpts {
  tenant?: string;
  entity?: string;
  user?: string;
  format?: string;
  json?: boolean;
  fields?: string | boolean;
  quiet?: boolean;
  output?: string;
  limit?: number;
  all?: boolean;
}

/** The CURP of `--file`, checked before anything touches the database: a JSON object with "curp" and nothing else. */
export function readEntityIdentifiers(raw: string): { curp: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }
  const curp = parsed !== null && typeof parsed === 'object' && Object.keys(parsed).join() === 'curp'
    ? (parsed as { curp: unknown }).curp
    : undefined;
  if (typeof curp !== 'string') throw usageError({ key: 'platform.entity.file_not_curp' });
  return { curp };
}

export function registerEntityCommand(program: Command, deps: EntityCommandDeps): void {
  const entity = describeCommand(program.command('entity').alias('entidad'), 'help.entity.description');

  const run = async (fn: () => Promise<void>): Promise<void> => {
    try {
      await fn();
      await deps.shutdown(0);
    } catch (err) {
      deps.reportError(err);
      await deps.shutdown(exitCodeFor(err));
    }
  };

  /** The language the NEXT command starts in: this run's --locale dies with it. */
  const laterLocale = (): Locale =>
    describeLocale({ argv: [], home: deps.home, entityLocale: cachedEntityLocale(deps.home), onWarning: () => undefined }).locale;

  // ---- entity list -------------------------------------------------
  const list = describeCommand(entity.command('list').alias('listar'), 'help.entity.list.description');
  withOutput(withSelection(withContext(list)));
  declareRisk(list, { risk: 'lectura', agent: true });
  list.addHelpText('after', EXAMPLES.list);
  list.action((opts: ListOpts) =>
    run(async () => {
      bootstrapTenant(opts.tenant);
      const all = await listEntities();
      const active = readState(deps.home).entityId;
      const limit = opts.all ? all.length : (opts.limit ?? all.length);
      const rows = all.slice(0, limit).map((e) => ({
        id: e.id,
        name: e.name,
        tax_id: e.tax_id,
        country: e.incorporation_country,
        currency: e.functional_currency,
        standard: e.accounting_standard,
        active: e.id === active ? '*' : '',
        language: entityLocaleOf(e).tag,
      }));
      render(rows, { ...opts, total: all.length, idField: 'id' });
    })
  );

  // ---- entity show -------------------------------------------------
  const show = describeCommand(entity.command('show').alias('ver'), 'help.entity.show.description');
  argumentByKey(show, '[idOrName]', 'help.entity.show.argument.id_or_name');
  withOutput(withContext(show));
  declareRisk(show, { risk: 'lectura', agent: true });
  show.addHelpText('after', EXAMPLES.show);
  show.action((idOrName: string | undefined, opts: ListOpts & { entity?: string }) =>
    run(async () => {
      bootstrapTenant(opts.tenant);
      const { ctx, source } = await resolveActiveEntity(
        { entity: idOrName ?? opts.entity },
        { home: deps.home, warn: (m) => process.stderr.write(deps.palette.yellow(`${m}\n`)) }
      );
      // Stored in English, so json and csv answer the same bytes in every language;
      // the human table reads them back in the reader's (the kernel's `labelled` hook).
      const sourceKey: TranslationKey = `platform.entity.source.${source}`;
      const fiscal = await getEntityTaxProfile(ctx.entityId, ctx.tenantId);
      const zone = await minimumWageZoneOf({ tenantId: ctx.tenantId, entityId: ctx.entityId });
      const undeclared = t('platform.entity.zone_undeclared', { zone: zone.zone }, 'en');
      const language = entityLocaleOf(ctx);
      render(
        [
          {
            id: ctx.entityId,
            name: ctx.entityName,
            tax_id: ctx.taxId,
            country: ctx.country,
            currency: ctx.currency,
            standard: ctx.accountingStandard,
            tax_regime: fiscal.tax_regime,
            tax_regime_name: fiscal.tax_regime_name,
            tax_postal_code: fiscal.tax_postal_code,
            curp: fiscal.curp,
            minimum_wage_zone: zone.declaredBy ? zone.zone : undeclared,
            selected_because: t(sourceKey, {}, 'en'),
            // Last, so a csv read by position keeps its columns.
            language: language.tag,
            language_source: language.source,
            incorporated_on: fiscal.incorporated_on,
          },
        ],
        { ...opts, idField: 'id', labelled: {
          minimum_wage_zone: (v) => (v === undeclared ? t('platform.entity.zone_undeclared', { zone: zone.zone }) : v),
          selected_because: () => t(sourceKey),
          language_source: () => t(`platform.entity.language_source.${language.source}`),
        } }
      );
    })
  );

  // ---- entity use --------------------------------------------------
  const use = describeCommand(entity.command('use').alias('usar'), 'help.entity.use.description');
  argumentByKey(use, '<idOrName>', 'help.entity.use.argument.id_or_name');
  withContext(use);
  // Writes a local cursor, never the ledger — but not the agent's to change:
  // silently redirecting the operator's next command is exactly the kind of
  // side effect a human must own.
  declareRisk(use, { risk: 'escritura', agent: false, writes: 'active entity pointer (~/.mnemosine/state.json)' });
  use.addHelpText('after', EXAMPLES.use);
  use.action((idOrName: string, opts: { tenant?: string }) =>
    run(async () => {
      bootstrapTenant(opts.tenant);
      const before = laterLocale();
      const { ctx, file } = await useEntity(idOrName, deps.home);
      const after = laterLocale();
      process.stdout.write(
        `${deps.palette.green('✔')} ${t('platform.entity.use.active', { name: deps.palette.bold(ctx.entityName) })} ` +
          `${deps.palette.dim(`(${ctx.taxId}, ${ctx.country}, ${ctx.currency})`)}\n`
      );
      process.stderr.write(deps.palette.dim(`  ${t('platform.entity.use.stored_in', { file })}\n`));
      if (after !== before) {
        const said = t('platform.entity.use.language_changes', { language: languageName({ locale: after }), locale: after, keep: before });
        process.stderr.write(deps.palette.dim(`  ${said}\n`));
      }
    })
  );

  // ---- entity create -----------------------------------------------
  //
  // Until now the ONLY way to create a company was the interactive wizard,
  // which held it as a private method. Every other capability in the product
  // is downstream of an entity existing, so this is the root of the tree.
  const create = describeCommand(entity.command('create').alias('crear'), 'help.entity.create.description');
  argumentByKey(create, '<name>', 'help.entity.create.argument.name');
  withContext(create);
  optionByKey(create, '--tax-id <id>', 'help.entity.create.option.tax_id', { mandatory: true });
  optionByKey(create, '--country <code>', 'help.entity.create.option.country', { defaultValue: 'MX' });
  optionByKey(create, '--currency <code>', 'help.entity.create.option.currency');
  optionByKey(create, '--chart <strategy>', 'help.entity.create.option.chart', { defaultValue: 'auto' });
  optionByKey(create, '--tax-regime <code>', 'help.entity.create.option.tax_regime');
  optionByKey(create, '--tax-postal-code <cp>', 'help.entity.create.option.tax_postal_code');
  optionByKey(create, '--file <path>', 'help.entity.option.file');
  optionByKey(create, '--minimum-wage-zone <zone>', 'help.entity.option.minimum_wage_zone', ZONE_PARAMS);
  optionByKey(create, '--fiscal-year-start <month>', 'help.entity.create.option.fiscal_year_start');
  optionByKey(create, '--incorporated-on <date>', 'help.entity.option.incorporated_on');
  optionByKey(create, '--language <tag>', 'help.entity.create.option.language');
  optionByKey(create, '--json', 'help.entity.create.option.json');
  // Creates rows but touches no ledger, and it is not the agent's to do:
  // bringing a company into existence is a decision with legal consequences.
  declareRisk(create, { risk: 'escritura', agent: false, writes: 'legal_entities, organizations, accounts, asset_categories' });
  create.addHelpText('after', EXAMPLES.create);
  create.action(
    (
      name: string,
      _opts: ListOpts,
      command: Command
    ) =>
      run(async () => {
        // optsWithGlobals, not opts: the root program declares --tenant, so
        // Commander keeps the user's value there and this command's own
        // opts.tenant is undefined. See globalsOf() in the kernel.
        const opts = globalsOf<ListOpts & {
          taxId: string; country?: string; currency?: string; chart?: string;
          taxRegime?: string; taxPostalCode?: string; minimumWageZone?: string; fiscalYearStart?: string; incorporatedOn?: string; language?: string; file?: string;
        }>(command);
        bootstrapTenant(opts.tenant);
        assertLanguageFlag(opts.language);
        const country = (opts.country ?? 'MX').toUpperCase();
        if (!(country in COUNTRY_PROFILES)) {
          throw usageError({ key: 'platform.entity.create.country_unknown', params: { country: String(opts.country), supported: Object.keys(COUNTRY_PROFILES).join(', ') } });
        }
        const chart = opts.chart ?? 'auto';
        if (!['auto', 'siempre', 'nunca'].includes(chart)) {
          throw usageError({ key: 'platform.entity.create.chart_unknown', params: { chart } });
        }
        // Whether the month is allowed is the service's (CFF art. 11 for MX); here only whether it is one.
        const rawMonth = opts.fiscalYearStart?.trim();
        if (rawMonth !== undefined && !/^\d{1,2}$/.test(rawMonth)) {
          throw usageError({ key: 'error.FISCAL_YEAR_START_INVALID', params: { month: rawMonth } });
        }
        const fiscalYearStartMonth = rawMonth === undefined ? undefined : Number(rawMonth);
        const identifiers = opts.file === undefined ? undefined : readEntityIdentifiers(fs.readFileSync(opts.file, 'utf8'));

        // Attribution: a real user when one is reachable, and the tenant's
        // system account otherwise — never the entity's own id, which is what
        // the wizard used to write into created_by.
        let createdBy: string | undefined;
        if (opts.tenant) {
          try {
            createdBy = (await resolveReviewer(opts.tenant, opts.user)).userId;
          } catch {
            createdBy = undefined;
          }
        }

        const result = await createEntity({
          name,
          taxId: opts.taxId,
          country: country as Country,
          currency: opts.currency,
          tenantId: opts.tenant,
          createdBy,
          estrategia: chart as 'auto' | 'siempre' | 'nunca',
          taxRegime: opts.taxRegime,
          taxPostalCode: opts.taxPostalCode,
          curp: identifiers?.curp,
          minimumWageZone: opts.minimumWageZone,
          fiscalYearStartMonth,
          incorporatedOn: opts.incorporatedOn,
          language: opts.language,
        });

        await followCreatedEntity(result.entityId, deps.home);

        // Warnings go to stderr in both modes: a --json consumer still gets
        // clean stdout, and the operator still sees what is missing.
        for (const w of result.warnings) {
          process.stderr.write(deps.palette.yellow(`  ! ${w}\n`));
        }
        // Asked of a natural person only, and not required: an entity with no payroll never states it (#1340).
        if (result.curp === null && rfcPersonType(result.taxId) === 'fisica') {
          process.stderr.write(deps.palette.yellow(`  ! ${t('platform.entity.create.curp_missing', { taxId: result.taxId })}\n`));
        }
        if (opts.json) {
          render([result as unknown as Record<string, unknown>], { json: true });
          return;
        }
        const p = deps.palette;
        const labels: TranslationKey[] = ['platform.label.entity', 'platform.label.tenant', 'platform.label.chart', 'platform.label.assets'];
        const width = Math.max(...labels.map((k) => t(k).length)) + 2;
        const label = (k: TranslationKey) => t(k).padEnd(width);
        const { accounting } = result;
        process.stdout.write(
          `${p.green('✔')} ${p.bold(result.name)} ${p.dim(`(${result.taxId}, ${result.country}, ${result.currency})`)}\n`
        );
        process.stderr.write(p.dim(`  ${label('platform.label.entity')}${result.entityId}\n`));
        process.stderr.write(p.dim(`  ${label('platform.label.tenant')}${result.tenantId}\n`));
        process.stderr.write(p.dim(`  ${label('platform.label.chart')}${t('platform.entity.create.chart', {
          seeded: accounting.cuentasBaseCreadas.length, roles: accounting.accountsCreated.length, buckets: accounting.nomina.bucketsMapped.length,
        })}\n`));
        if (accounting.assetClasses) {
          const key = accounting.assetClasses.law === 'MACRS' ? 'platform.entity.create.assets_macrs' : 'platform.entity.create.assets';
          process.stderr.write(p.dim(`  ${label('platform.label.assets')}${t(key, { count: accounting.assetClasses.creadas.length })}\n`));
        }
        for (const u of accounting.nomina.bucketsUnmappable) {
          process.stderr.write(p.yellow(`  ! ${t('platform.entity.create.bucket_unmappable', { bucket: u.bucket, code: u.code })}\n`));
        }
        if (result.attributedToSystem) {
          process.stderr.write(p.dim(`  ${t('platform.entity.create.system_attributed')}\n`));
        }
        process.stderr.write(p.dim(`  ${t('platform.entity.create.pin_hint', { taxId: result.taxId })}\n`));
      })
  );

  // ---- entity edit -------------------------------------------------
  //
  // The fiscal profile (#321), the wage zone, the border region, the day it was
  // incorporated (MNE-001-348) and the language (#651), each validated like `entity create` validates it and
  // written by its own service. Name, RFC and standard stay out until their own slice decides what a posted ledger allows.
  const edit = describeCommand(entity.command('edit').alias('editar'), 'help.entity.edit.description');
  argumentByKey(edit, '<idOrName>', 'help.entity.edit.argument.id_or_name');
  withContext(edit);
  optionByKey(edit, '--tax-regime <code>', 'help.entity.edit.option.tax_regime');
  optionByKey(edit, '--tax-postal-code <cp>', 'help.entity.edit.option.tax_postal_code');
  optionByKey(edit, '--imss-registration <number>', 'help.entity.edit.option.imss_registration');
  optionByKey(edit, '--file <path>', 'help.entity.option.file');
  optionByKey(edit, '--minimum-wage-zone <zone>', 'help.entity.option.minimum_wage_zone', ZONE_PARAMS);
  optionByKey(edit, '--border-region <region>', 'help.entity.edit.option.border_region');
  optionByKey(edit, '--border-region-from <date>', 'help.entity.edit.option.border_region_from');
  optionByKey(edit, '--border-region-evidence <text>', 'help.entity.edit.option.border_region_evidence');
  optionByKey(edit, '--incorporated-on <date>', 'help.entity.option.incorporated_on');
  optionByKey(edit, '--language <tag>', 'help.entity.edit.option.language');
  optionByKey(edit, '--reason <text>', 'help.entity.edit.option.reason');
  optionByKey(edit, '--json', 'help.entity.edit.option.json');
  declareRisk(edit, { risk: 'escritura', agent: false, writes: 'legal_entities.tax_regime/tax_postal_code/imss_registro_patronal/curp/minimum_wage_zone/border_region/incorporated_on/language' });
  edit.addHelpText('after', EXAMPLES.edit);
  edit.action((idOrName: string, _opts: ListOpts, command: Command) =>
    run(async () => {
      const opts = globalsOf<ListOpts & {
        taxRegime?: string; taxPostalCode?: string; imssRegistration?: string; minimumWageZone?: string; reason?: string; json?: boolean;
        borderRegion?: string; borderRegionFrom?: string; borderRegionEvidence?: string;
        language?: string; file?: string; incorporatedOn?: string;
      }>(command);
      bootstrapTenant(opts.tenant);
      assertLanguageFlag(opts.language);
      if (opts.minimumWageZone !== undefined) parseMinimumWageZone(opts.minimumWageZone);
      const border = opts.borderRegion === undefined
        ? undefined
        : { region: opts.borderRegion, from: opts.borderRegionFrom, evidence: opts.borderRegionEvidence };
      if (border) parseBorderRegionDeclaration(border);
      const identifiers = opts.file === undefined ? undefined : readEntityIdentifiers(fs.readFileSync(opts.file, 'utf8'));
      const { ctx } = await resolveActiveEntity({ entity: idOrName }, { home: deps.home });
      const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
      const audit = { userId: reviewer.userId, tenantId: ctx.tenantId, reason: opts.reason };
      // The zone, the border region, the incorporation date and the language
      // have their own writers, and the fiscal profile one more, called only
      // when one of its flags is given (or to say that nothing was). All of
      // them write in one transaction: a refusal of any leaves the entity and
      // its trail as they were.
      const noProfile = (opts.minimumWageZone !== undefined || border !== undefined || opts.language !== undefined ||
        opts.incorporatedOn !== undefined) && opts.taxRegime === undefined &&
        opts.taxPostalCode === undefined && opts.imssRegistration === undefined && identifiers === undefined;
      const { profile, zone, region, incorporation, language } = await withTransaction(async (client) => ({
        profile: noProfile
          ? undefined
          : await updateEntityTaxProfile(
            ctx.entityId,
            ctx.tenantId,
            { taxRegime: opts.taxRegime, taxPostalCode: opts.taxPostalCode, imssRegistration: opts.imssRegistration, curp: identifiers?.curp },
            audit,
            client
          ),
        zone: opts.minimumWageZone === undefined
          ? undefined
          : await setEntityMinimumWageZone(ctx.entityId, ctx.tenantId, opts.minimumWageZone, audit, client),
        region: border === undefined ? undefined : await declareBorderRegion(ctx.entityId, ctx.tenantId, border, audit, client),
        incorporation: opts.incorporatedOn === undefined
          ? undefined
          : await setEntityIncorporationDate(ctx.entityId, ctx.tenantId, opts.incorporatedOn, audit, client),
        language: opts.language === undefined
          ? undefined
          : await setEntityLanguage(ctx.entityId, ctx.tenantId, opts.language, audit, client),
      }));
      if (language) refreshEntityLanguage({ ...ctx, language: language.language }, false, deps.home);
      if (opts.json) {
        const spoken = language && { language: language.language, language_source: language.language_source };
        const incorporated = incorporation && { incorporated_on: incorporation.incorporated_on };
        render([{ id: ctx.entityId, ...profile, ...zone, ...region, ...incorporated, ...spoken }], { json: true });
        return;
      }
      const p = deps.palette;
      if (profile) {
        process.stdout.write(
          `${p.green('✔')} ${t('platform.entity.edit.profile_updated', { name: p.bold(ctx.entityName) })} ` +
            p.dim(`${t('platform.entity.edit.profile_detail', { regime: profile.tax_regime ?? '—', postalCode: profile.tax_postal_code ?? '—' })}\n`)
        );
      }
      if (profile?.imss_registro_patronal) {
        process.stdout.write(`${p.green('✔')} ${t('platform.entity.edit.imss_registration_updated', { name: p.bold(ctx.entityName), registration: profile.imss_registro_patronal })}\n`);
      }
      if (profile?.curp) {
        process.stdout.write(`${p.green('✔')} ${t('platform.entity.edit.curp_updated', { name: p.bold(ctx.entityName), curp: profile.curp })}\n`);
      }
      if (zone) {
        process.stdout.write(`${p.green('✔')} ${t('platform.entity.edit.zone_updated', { name: p.bold(ctx.entityName), zone: zone.minimum_wage_zone })}\n`);
      }
      if (region) {
        process.stdout.write(`${p.green('✔')} ${t('platform.entity.edit.border_region_updated', { name: p.bold(ctx.entityName), region: region.border_region, from: region.border_region_from })}\n`);
      }
      if (incorporation) {
        const key = incorporation.changed ? 'platform.entity.edit.incorporation_updated' : 'platform.entity.edit.incorporation_unchanged';
        process.stdout.write(`${p.green('✔')} ${t(key, { name: p.bold(ctx.entityName), date: incorporation.incorporated_on })}\n`);
      }
      if (language) {
        const key = language.changed ? 'platform.entity.edit.language_updated' : 'platform.entity.edit.language_unchanged';
        const source = t(`platform.entity.language_source.${language.language_source}`);
        process.stdout.write(`${p.green('✔')} ${t(key, { name: p.bold(ctx.entityName), language: language.language, source })}\n`);
      }
    })
  );

  // ---- entity risk-premium add | list (MNE-001-927) -----------------
  registerEntityRiskPremium(entity, { run, palette: deps.palette, home: deps.home });

  // ---- entity archive ----------------------------------------------
  const archive = describeCommand(entity.command('archive').alias('archivar'), 'help.entity.archive.description');
  argumentByKey(archive, '<idOrName>', 'help.entity.archive.argument.id_or_name');
  withContext(archive);
  // --reason is NOT declared here: declareRisk owns it for undo verbs, and
  // declaring it twice is a Commander error at startup. That collision is
  // the kernel doing its job — the safety flags have exactly one owner.
  declareRisk(archive, { risk: 'escritura', agent: false, writes: 'legal_entities.is_active' });
  archive.addHelpText('after', EXAMPLES.archive);
  archive.action((idOrName: string, opts: ListOpts & { reason?: string }) =>
    run(async () => {
      bootstrapTenant(opts.tenant);
      const { ctx } = await resolveActiveEntity({ entity: idOrName }, { home: deps.home });
      const { reason } = gateMutation(archive, opts as Record<string, unknown>);
      const { userId } = await resolveReviewer(ctx.tenantId, opts.user);
      const { name } = await archiveEntity(ctx.entityId, ctx.tenantId, { userId, tenantId: ctx.tenantId, reason });
      const state = readState(deps.home);
      if (state.entityId === undefined && state.entityLanguage?.entityId === ctx.entityId) clearActiveEntity(deps.home);
      if (state.entityId === ctx.entityId) {
        clearActiveEntity(deps.home);
        process.stderr.write(deps.palette.dim(`  ${t('platform.entity.archive.pin_cleared')}\n`));
      }
      process.stdout.write(`${deps.palette.green('✔')} ${t('platform.archived', { name })}\n`);
    })
  );

  // ---- entity restore ----------------------------------------------
  const restore = describeCommand(entity.command('restore').alias('restaurar'), 'help.entity.restore.description');
  argumentByKey(restore, '<idOrName>', 'help.entity.restore.argument.id_or_name');
  withContext(restore);
  optionByKey(restore, '--reason <text>', 'help.entity.restore.option.reason');
  declareRisk(restore, { risk: 'escritura', agent: false, writes: 'legal_entities.is_active', remote: 'server' });
  restore.addHelpText('after', () => `\n${t('help.entity.restore.footer')}\n`);
  restore.action((idOrName: string, opts: ListOpts & { reason?: string }) =>
    run(async () => {
      bootstrapTenant(opts.tenant);
      const ctx = await resolveArchivedEntity(idOrName);
      const { reason } = gateMutation(restore, opts as Record<string, unknown>);
      const { userId } = await resolveReviewer(ctx.tenantId, opts.user);
      const { name } = await restoreEntity(ctx.entityId, ctx.tenantId, { userId, tenantId: ctx.tenantId, reason });
      process.stdout.write(`${deps.palette.green('✔')} ${t('platform.entity.restore.done', { name })}\n`);
    })
  );

  // ---- entity unset ------------------------------------------------
  const unset = describeCommand(entity.command('unset').alias('limpiar'), 'help.entity.unset.description');
  declareRisk(unset, { risk: 'escritura', agent: false, writes: 'active entity pointer' });
  unset.addHelpText('after', EXAMPLES.unset);
  unset.action(() =>
    run(async () => {
      const had = readState(deps.home).entityName;
      clearActiveEntity(deps.home);
      process.stdout.write(
        had
          ? `${deps.palette.green('✔')} ${t('platform.entity.unset.done', { name: had })} ${deps.palette.dim(statePath(deps.home))}\n`
          : `${deps.palette.dim(t('platform.entity.unset.none'))}\n`
      );
    })
  );
}

/** Thrown when a command needs an entity and none can be determined. */
export const noEntitySelected = () =>
  notFound({ key: 'platform.entity.none_selected' });
