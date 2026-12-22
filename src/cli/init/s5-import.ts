import fs from 'node:fs';
import path from 'node:path';
import { query } from '../../database/connection.js';
import { resolveEntity, type AgentContext } from '../../ai/context.js';
import { resolveReviewer, type Reviewer } from '../../ai/draft-service.js';
import {
  planOnboarding,
  executeOnboarding,
  type OnboardingPlan,
  type OnboardingResult,
} from '../../ai/onboarding-service.js';
import { ingestCfdiFiles, type DraftCapture, type IngestReport } from '../../ai/ingest-service.js';
import { conCorridaRegistrada } from '../../ai/ingest-runs.js';
import { SUPERFICIE_INGESTA } from '../../ai/tools/superficie.js';
import { clampTokenCount, estimateCostUsd } from '../../ai/usage-ledger.js';
import {
  createLlmSession,
  resolveProfile,
  type LlmSession,
  type ResolvedProfile,
  type SessionCallbacks,
} from '../../ai/providers/index.js';
import { resolveIngestThresholds } from '../../ai/providers/config.js';
import {
  hasExternalCredential,
  storeExternalCredential,
} from '../../services/integrations/accounting/entity-credentials.js';
import { zeroize } from '../../services/vault/index.js';
import type { CheckIdentity, CheckResult } from '../../ai/doctor-service.js';
import { t } from '../../i18n/index.js';
import { AppError } from '../../utils/errors.js';
import type { SectionContext, SectionStatus, SetupSection } from './section.js';

// ============================================================
// S5 · BRING YOUR ACCOUNTING IN
// The friendliest possible on-ramp: the system is most useful
// when it sees real books, so the wizard closes by offering to
// load them. Three doors, none of them scary:
//   1. Import from another accounting system by API (Contalink)
//      — plan → confirm → execute, on top of the EXISTING
//      onboarding service (thin orchestration only).
//   2. Ingest CFDI XML files from a folder — the EXISTING ingest
//      pipeline, auto-post OFF: everything lands as drafts.
//   3. Start fresh — the default. Never surprise-import.
// Everything lands as reviewable drafts; nothing posts without a
// human. The one secret asked here is the entity's own Contalink key
// (hidden echo, straight to the vault, #357); it never touches the
// config, the database or the output.
// ============================================================

/** First-run cap so an accidental point at a huge folder stays reviewable. */
export const XML_FIRST_RUN_CAP = 50;

/**
 * The two checks this section reports. The first measures whether anything at
 * all has reached the books; the second measures an opening balance sitting
 * unapproved, which is a different problem with a different remedy. See
 * `CheckIdentity` in doctor-service for why the id is not the label.
 */
export const ACCOUNTING_DATA: CheckIdentity = {
  id: 'books-have-entries',
  get name(): string {
    return t('doctor.check.books_have_entries');
  },
};
export const ONBOARDING_DRAFT: CheckIdentity = {
  id: 'opening-balance-unapproved',
  get name(): string {
    return t('doctor.check.opening_balance_unapproved');
  },
};

/** Commands the step names; never translated. */
const ONBOARD_HELP = 'mnemosine onboard --help';
const INGEST_FILES = 'mnemosine ingest <files…>';
const RERUN_IMPORT = 'mnemosine init --section import';

interface ImportCounts {
  entries: number;
  xmls: number;
  onboardingDrafts: number;
}

export interface ImportSectionDeps {
  resolveEntity?: typeof resolveEntity;
  resolveReviewer?: (tenantId: string, email?: string) => Promise<Reviewer>;
  planOnboarding?: (
    ctx: AgentContext, provider: string, startDate: string, cutoffDate: string
  ) => Promise<OnboardingPlan>;
  executeOnboarding?: (
    ctx: AgentContext, plan: OnboardingPlan, reviewer: Reviewer,
    opts?: { balanceAccountCode?: string; postNow?: boolean }
  ) => Promise<OnboardingResult>;
  ingest?: typeof ingestCfdiFiles;
  /** Resolves the provider profile the batch is classified with. */
  resolveProfile?: (provider?: string, model?: string) => ResolvedProfile;
  /**
   * Builds the LLM session the ingest pipeline classifies with.
   *
   * Takes the RESOLVED profile rather than resolving one of its own: the run
   * row of `ai_ingest_runs` opens with `provider` and `model` BEFORE the first
   * file, so the wizard has to know which profile it is about to use — and a
   * session built from a second, separately resolved profile would write a row
   * naming a model that never classified anything.
   */
  createSession?: (
    profile: ResolvedProfile,
    ctx: AgentContext,
    callbacks: SessionCallbacks
  ) => Promise<LlmSession>;
  /** Whether the entity has a usable key of its own for the provider (injectable for tests). */
  hasCredential?: (entity: AgentContext, provider: string) => Promise<boolean>;
  /** Registers the entity's key in the vault (injectable for tests). */
  storeCredential?: typeof storeExternalCredential;
  /** Lists *.xml files in a folder, absolute paths (injectable for tests). */
  listXmlFiles?: (dir: string) => string[];
}

function defaultListXmlFiles(dir: string): string[] {
  return fs
    .readdirSync(dir)
    .filter((f) => f.toLowerCase().endsWith('.xml'))
    .sort()
    .map((f) => path.join(dir, f));
}

/**
 * B3 · LA MISMA SUPERFICIE RECORTADA QUE `mnemosine ingest`, EN EL ALTA.
 *
 * Esta fábrica construía la sesión sin pasar lista, así que el alta recibía
 * las 25 herramientas —`external_pull`, `external_push` y
 * `external_diff_trial_balance` incluidas, contra el sistema del cliente y con
 * su credencial— por el mismo camino de clasificación por lotes que A7·3 ya
 * había recortado en la hoja de `ingest`. Aquello arregló la INSTANCIA; la
 * clase son los DOS caminos que clasifican carpetas enteras, y éste es el
 * segundo.
 *
 * No hay lista propia: es la MISMA `SUPERFICIE_INGESTA`. Dos listas para el
 * mismo trabajo divergirían, y la que se olvidara sería la que un día vuelva a
 * llevarse el brazo externo puesto.
 *
 * Se exporta para que el guardián pueda ejercerla: comprobar el NOMBRE de la
 * lista en el fuente es lo que dejó pasar un `.concat([...])` con la cola
 * hacia fuera dentro.
 */
export async function defaultCreateSession(
  profile: ResolvedProfile,
  ctx: AgentContext,
  callbacks: SessionCallbacks
): Promise<LlmSession> {
  // Batch classification pipeline: the grounding corrective turn is
  // harness-initiated and must not add drafts behind the wizard's back.
  return createLlmSession(profile, ctx, callbacks, {
    grounding: { enabled: false },
    herramientas: SUPERFICIE_INGESTA,
  });
}

export class ImportSection implements SetupSection {
  readonly id = 'importar' as const;
  get title(): string {
    return t('init.import.title');
  }
  /** Never blocks setup: starting fresh is a legitimate answer. */
  readonly required = false;

  private readonly deps: Required<ImportSectionDeps>;

  constructor(deps: ImportSectionDeps = {}) {
    this.deps = {
      resolveEntity: deps.resolveEntity ?? resolveEntity,
      resolveReviewer: deps.resolveReviewer ?? resolveReviewer,
      planOnboarding: deps.planOnboarding ?? planOnboarding,
      executeOnboarding: deps.executeOnboarding ?? executeOnboarding,
      ingest: deps.ingest ?? ingestCfdiFiles,
      resolveProfile: deps.resolveProfile ?? resolveProfile,
      createSession: deps.createSession ?? defaultCreateSession,
      hasCredential: deps.hasCredential ?? hasExternalCredential,
      storeCredential: deps.storeCredential ?? storeExternalCredential,
      listXmlFiles: deps.listXmlFiles ?? defaultListXmlFiles,
    };
  }

  /** One round trip: entries, ingested XMLs and unapproved onboarding drafts. */
  private async counts(entityId: string): Promise<ImportCounts> {
    const result = await query<{ entries: string; xmls: string; onboarding_drafts: string }>(
      `SELECT
         (SELECT COUNT(*) FROM journal_entries
            WHERE entity_id = $1 AND status != 'void')::text AS entries,
         (SELECT COUNT(*) FROM xml_documents WHERE entity_id = $1)::text AS xmls,
         (SELECT COUNT(*) FROM ai_drafts
            WHERE entity_id = $1 AND status = 'pending_review'
              AND payload->>'reference' LIKE 'onboarding:%')::text AS onboarding_drafts`,
      [entityId]
    );
    const row = result.rows[0];
    return {
      entries: parseInt(row.entries, 10),
      xmls: parseInt(row.xmls, 10),
      onboardingDrafts: parseInt(row.onboarding_drafts, 10),
    };
  }

  async status(): Promise<SectionStatus> {
    try {
      const entity = await this.deps.resolveEntity(undefined);
      const c = await this.counts(entity.entityId);
      // An unapproved onboarding draft means an import is mid-flight: the
      // opening balance exists but has not reached the books yet.
      if (c.onboardingDrafts > 0) return 'partial';
      if (c.entries > 0 || c.xmls > 0) return 'ok';
      return 'missing';
    } catch {
      return 'missing';
    }
  }

  async configure(ctx: SectionContext): Promise<void> {
    let entity: AgentContext;
    try {
      entity = await this.deps.resolveEntity(ctx.flags.entity);
    } catch {
      ctx.print(`  ${t('init.import.no_entity')}`);
      return;
    }

    // Explain BEFORE asking (house idiom): why, and what happens to the data.
    ctx.print('');
    ctx.print(`  ${t('init.import.why')}`);
    ctx.print(`  ${t('init.import.what')}`);
    ctx.print('');
    ctx.print(`  ${t('init.import.how')}`);
    ctx.print(`    1) ${t('init.import.door.api', { product: 'Contalink' })}`);
    ctx.print(`    2) ${t('init.import.door.xml')}`);
    ctx.print(`    3) ${t('init.import.door.fresh')}`);

    // --yes mode must not ask, and an import is never a surprise default.
    if (!ctx.rl || ctx.flags.yes) {
      ctx.print('');
      ctx.print(`  ${t('init.import.non_interactive', { command: ONBOARD_HELP })}`);
      return;
    }

    const raw = await ctx.askText(`  ${t('init.import.choice_prompt', { choices: '1/2/3', default: '3' })} `, '3');
    const choice = (raw ?? '3').trim() || '3';

    if (choice === '1') {
      await this.importByApi(ctx, entity);
    } else if (choice === '2') {
      await this.ingestFolder(ctx, entity);
    } else {
      ctx.print(`  ${t('init.import.fresh', { command: ONBOARD_HELP })}`);
    }
  }

  /** [1] Plan → confirm → execute over the existing onboarding service. */
  private async importByApi(ctx: SectionContext, entity: AgentContext): Promise<void> {
    const systemPrompt = `  ${t('init.import.system_prompt', { default: 'contalink' })} `;
    const provider = (await ctx.askText(systemPrompt, 'contalink')) ?? 'contalink';

    if (!(await this.deps.hasCredential(entity, provider))) {
      if (!(await this.registerKey(ctx, entity, provider))) return;
    }

    const cutoff = await ctx.askText(`  ${t('init.import.cutoff_prompt')} `);
    if (!cutoff || !/^\d{4}-\d{2}-\d{2}$/.test(cutoff.trim())) {
      ctx.print(`  ${t('init.import.cutoff_invalid')}`);
      ctx.print(`    ${RERUN_IMPORT}`);
      return;
    }
    const cutoffDate = cutoff.trim();
    const startDate = `${cutoffDate.slice(0, 4)}-01-01`;

    let plan: OnboardingPlan;
    try {
      ctx.print(`  ${t('init.import.reading')}`);
      plan = await this.deps.planOnboarding(entity, provider, startDate, cutoffDate);
    } catch (err) {
      // A refusal written by key (#1510: a control-account balance) reads in the wizard's language.
      const message = err instanceof AppError ? err.localized() : err instanceof Error ? err.message : String(err);
      ctx.print(`  ${t('init.import.plan_failed', { message })}`);
      ctx.print(`  ${t('init.import.plan_failed_more', { command: ONBOARD_HELP })}`);
      return;
    }

    ctx.print('');
    const { remoteAccounts: remote, existingAccounts: existing, accountsToCreate, totals } = plan;
    ctx.print(`  ${t('init.import.plan_accounts', { remote, existing, create: accountsToCreate.length })}`);
    const opening = { count: plan.openingLines.length, debits: totals.debits, credits: totals.credits };
    ctx.print(`  ${t('init.import.plan_opening', opening)}`);
    if (plan.openingLines.length === 0) {
      ctx.print(`  ${t('init.import.nothing')}`);
      return;
    }

    let balanceAccountCode: string | undefined;
    if (plan.needsBalancingAccount) {
      ctx.print(`  ${t('init.import.unbalanced', { imbalance: totals.imbalance })}`);
      const balancingPrompt = `  ${t('init.import.balancing_prompt', { default: '3200' })} `;
      balanceAccountCode = (await ctx.askText(balancingPrompt, '3200')) ?? '3200';
    }

    // Same consequence wording the onboard command uses; default is No.
    const go = await ctx.confirm(`  ${t('init.import.confirm', { count: accountsToCreate.length })}`, false);
    if (!go) {
      ctx.print(`  ${t('init.import.cancelled', { command: ONBOARD_HELP })}`);
      return;
    }

    try {
      const reviewer = await this.deps.resolveReviewer(entity.tenantId, ctx.flags.user);
      const result = await this.deps.executeOnboarding(entity, plan, reviewer, {
        balanceAccountCode,
        postNow: false,
      });
      ctx.print(`  ✔ ${t('init.import.accounts_created', { count: result.accountsCreated })}`);
      ctx.print(`  ✔ ${t('init.import.opening_draft', { draftId: result.draftId, reference: plan.reference })}`);
      ctx.print(`  ${t('init.import.review', { command: 'mnemosine review' })}`);
    } catch (err) {
      ctx.print(`  ${t('init.import.failed', { message: err instanceof Error ? err.message : String(err) })}`);
      ctx.print(`  ${t('init.import.retry_full', { command: ONBOARD_HELP })}`);
    }
  }

  /**
   * The entity has no usable key: ask for it here (hidden echo) and register
   * it for the entity's own RFC. The RFC is the registrant's attestation of
   * which Contalink company the key opens (ADR-0004: one writer per RFC), so
   * it is named before asking and confirmed after. True when a key is now
   * registered; false leaves the section incomplete with the way back.
   */
  private async registerKey(
    ctx: SectionContext,
    entity: AgentContext,
    provider: string
  ): Promise<boolean> {
    const resume = () => {
      ctx.print(`  ${t('init.import.key.resume', { command: RERUN_IMPORT })}`);
      return false;
    };
    ctx.print('');
    const rfc = entity.taxId;
    ctx.print(`  ${t('init.import.key.none', { entity: entity.entityName, provider })}`);
    ctx.print(`  ${t('init.import.key.same_rfc')}`);
    // The menu is a screen of the other system: its name is quoted, not translated.
    ctx.print(`  ${t('init.import.key.where', { provider, rfc, menu: 'API Configuration' })}`);
    const typed = await ctx.askSecret(`  ${t('init.import.key.prompt', { provider, rfc })} `);
    if (!typed?.trim()) return resume();
    const apiKey = Buffer.from(typed.trim(), 'utf8');
    try {
      const attested = await ctx.confirm(`  ${t('init.import.key.attest', { provider, rfc })}`, false);
      if (!attested) {
        ctx.print(`  ${t('init.import.key.not_attested')}`);
        return resume();
      }
      const reviewer = await this.deps.resolveReviewer(entity.tenantId, ctx.flags.user);
      await this.deps.storeCredential({
        tenantId: entity.tenantId,
        entityId: entity.entityId,
        provider,
        rfc: entity.taxId,
        apiKey,
        registeredBy: reviewer.email,
      });
    } catch (err) {
      ctx.print(`  ${t('init.import.key.failed', { message: err instanceof Error ? err.message : String(err) })}`);
      return resume();
    } finally {
      zeroize(apiKey);
    }
    ctx.print(`  ✔ ${t('init.import.key.registered', { provider, rfc })}`);
    return true;
  }

  /** [2] Folder of CFDIs through the existing ingest pipeline, auto-post OFF. */
  private async ingestFolder(ctx: SectionContext, entity: AgentContext): Promise<void> {
    const dir = await ctx.askText(`  ${t('init.import.xml.prompt')} `);
    if (!dir) {
      ctx.print(`  ${t('init.import.xml.no_folder', { command: INGEST_FILES })}`);
      return;
    }

    let files: string[];
    try {
      files = this.deps.listXmlFiles(dir.trim());
    } catch (err) {
      ctx.print(`  ${t('init.import.xml.unreadable', { message: err instanceof Error ? err.message : String(err) })}`);
      ctx.print(`  ${t('init.import.xml.anytime', { command: INGEST_FILES })}`);
      return;
    }
    if (files.length === 0) {
      ctx.print(`  ${t('init.import.xml.none', { command: INGEST_FILES })}`);
      return;
    }

    let batch = files;
    if (files.length > XML_FIRST_RUN_CAP) {
      batch = files.slice(0, XML_FIRST_RUN_CAP);
      const capped = { count: files.length, cap: XML_FIRST_RUN_CAP, command: INGEST_FILES };
      ctx.print(`  ${t('init.import.xml.capped', capped)}`);
    } else {
      ctx.print(`  ${t('init.import.xml.found', { count: files.length })}`);
    }

    try {
      const reviewer = await this.deps.resolveReviewer(entity.tenantId, ctx.flags.user);
      const capture: DraftCapture = { drafts: [] };
      // `capture.drafts` se REEMPLAZA en cada archivo (ingest-service lo pone a
      // [] antes de cada turno), así que su longitud al final es la del ÚLTIMO
      // archivo, no la de la corrida. Este contador sí cuenta la corrida
      // entera, y sólo se usa en el camino de la MUERTE: el camino feliz
      // cuenta sobre report.results, que es donde siempre se midió.
      const borradoresCapturados = { n: 0 };
      const consumo = { input: 0, output: 0, costo: 0, costoConocido: false };
      const callbacks: SessionCallbacks = {
        onDraftCreated: (info) => {
          capture.drafts.push(info);
          borradoresCapturados.n++;
        },
        // #318: the drafts of each file are born bound to its CFDI.
        draftOrigin: () => capture.origin,
        onUsage: (usage) => {
          // Mismas pinzas que recordUsage: un contador hostil o no-numérico se
          // fija ANTES de estimar el costo, o un NaN envenena el total de la
          // fila entera.
          const fijado = {
            ...usage,
            inputTokens: clampTokenCount(usage.inputTokens),
            outputTokens: clampTokenCount(usage.outputTokens),
            cacheReadInputTokens: clampTokenCount(usage.cacheReadInputTokens ?? 0),
            cacheCreationInputTokens: clampTokenCount(usage.cacheCreationInputTokens ?? 0),
          };
          consumo.input += fijado.inputTokens;
          consumo.output += fijado.outputTokens;
          const costo = estimateCostUsd(fijado);
          if (costo !== null) {
            consumo.costo += costo;
            consumo.costoConocido = true;
          }
        },
      };
      const profile = this.deps.resolveProfile(undefined, undefined);
      const session = await this.deps.createSession(profile, entity, callbacks);
      // Auto-post OFF regardless of config: the wizard never posts on its own.
      const thresholds = resolveIngestThresholds({ autoPost: false });

      // B3 · Y LA CORRIDA DEL ALTA TAMBIÉN DEJA FILA.
      //
      // Este archivo no nombraba `ai_ingest_runs` ni una vez: una carpeta
      // ingerida desde `mnemosine init` producía documentos, borradores y
      // asientos, y CERO filas de corrida — y si moría a media carpeta, ni eso.
      // A7·3 partió el registro en dos actos para la hoja de `ingest`; esto es
      // el mismo envoltorio, no una copia: abre antes del primer archivo,
      // cierra después, y cierra también por el camino de la excepción.
      const inicioCorrida = Date.now();
      const report: IngestReport = await conCorridaRegistrada({
        ctx: entity,
        apertura: {
          provider: profile.name,
          model: profile.model,
          // Lo que de verdad se va a procesar, no lo que había en la carpeta:
          // el tope de la primera corrida ya recortó, y una fila que dijera 60
          // sobre 50 archivos haría de «costo por comprobante» una división
          // chueca.
          filesTotal: batch.length,
          autoPostEnabled: thresholds.autoPost,
          createdBy: reviewer.email,
        },
        cuerpo: () =>
          this.deps.ingest({
            ctx: entity,
            reviewer,
            files: batch,
            thresholds,
            session,
            capture,
            onProgress: (msg) => ctx.print(`    ${msg}`),
          }),
        // Si la corrida reventó (`resultado` null) NO se inventan counts: se
        // omiten, las columnas conservan su DEFAULT 0 y el status 'failed' es
        // lo que dice que esos ceros son «no se llegó a contar».
        cierre: (resultado) => ({
          counts: resultado?.counts,
          sospechaCount: resultado
            ? resultado.results.filter((r) => (r.sospechas?.length ?? 0) > 0).length
            : 0,
          draftsCreated: resultado
            ? resultado.results.filter((r) => r.draftId).length
            : borradoresCapturados.n,
          inputTokens: consumo.input,
          outputTokens: consumo.output,
          estimatedCostUsd: consumo.costoConocido ? consumo.costo : null,
          durationMs: Date.now() - inicioCorrida,
        }),
        // El registro es best-effort —los CFDI clasificados son verdad aunque
        // la anotación falle— pero un registro fallido se VE, y en el asistente
        // el sitio donde el humano mira es esta misma columna de texto.
        onAviso: (mensaje) => ctx.print(`  ⚠ ${mensaje}`),
      });
      const c = report.counts;
      const done = { rules: c.rules, drafts: c.draft, blocked: c.blocked, duplicates: c.duplicate };
      ctx.print(`  ${t('init.import.xml.done', { ...done, errors: c.invalid + c.error })}`);
      ctx.print(`  ${t('init.import.review', { command: 'mnemosine review' })}`);
    } catch (err) {
      ctx.print(`  ${t('init.import.xml.failed', { message: err instanceof Error ? err.message : String(err) })}`);
      ctx.print(`  ${t('init.import.xml.retry', { command: INGEST_FILES })}`);
    }
  }

  async verify(): Promise<CheckResult[]> {
    const checks: CheckResult[] = [];
    try {
      const entity = await this.deps.resolveEntity(undefined);
      const c = await this.counts(entity.entityId);
      const hasData = c.entries > 0 || c.xmls > 0;
      checks.push({
        ...ACCOUNTING_DATA,
        level: hasData ? 'ok' : 'warn',
        detail: hasData
          ? t('init.import.check.data', { entries: c.entries, xmls: c.xmls })
          : t('init.import.check.no_data'),
        ...(hasData
          ? {}
          : { fix: t('init.import.check.no_data_fix', { onboard: 'mnemosine onboard', ingest: 'mnemosine ingest' }) }),
      });
      if (c.onboardingDrafts > 0) {
        checks.push({
          ...ONBOARDING_DRAFT,
          level: 'warn',
          detail: t('init.import.check.drafts', { count: c.onboardingDrafts }),
          fix: t('init.import.check.drafts_fix', { command: 'mnemosine review' }),
        });
      }
    } catch (err) {
      checks.push({
        ...ACCOUNTING_DATA,
        level: 'warn',
        detail: t('init.policies.check.could_not_read', { message: err instanceof Error ? err.message : String(err) }),
      });
    }
    return checks;
  }
}
