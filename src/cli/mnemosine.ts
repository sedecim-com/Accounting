#!/usr/bin/env node
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as readline from 'node:readline/promises';
import { stdin, stdout, stderr } from 'node:process';
import { Command, InvalidArgumentError, type CommanderError } from 'commander';
import { declararPendientes } from './kernel/riesgos-retrofit.js';
import { outputDelivered, toleratesAReaderThatLeaves } from './kernel/output.js';
import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { closeDatabase, currentTenant, initDatabase, query } from '../database/connection.js';
import { config } from '../config/index.js';
import { loginWithPkce, loginWithDeviceCode } from '../auth/login-flows.js';
import { saveToken, loadToken, clearToken, isFresh, credentialsPath } from '../auth/token-store.js';
import { drainAttestations } from '../services/accounting/posting.js';
import {
  resolveEntity,
  listEntities,
  fijarInquilinoDeLaSesion,
  estadoDelInquilino,
  type InquilinoDeLaSesion,
  type AgentContext,
} from '../ai/context.js';
import {
  createLlmSession,
  createLlmSessionWithFailover,
  RecipientChangedError,
  sameRecipient,
  resolveProfile,
  listProfiles,
  type LlmSession,
} from '../ai/providers/index.js';
import {
  setUserLocale,
  unsetUserLocale,
  configFilePaths,
  type IngestThresholds,
} from '../ai/providers/config.js';
import { acceptTrialTermsFor } from '../ai/providers/trial-endpoint.js';
import {
  DEFAULT_LOCALE,
  LOCALES,
  LOCALE_ENV_VAR,
  LOCALE_ENV_VAR_ALIAS,
  describeLocale,
  languageOfLocale,
  normalizeLocale,
  resolveLocale,
} from '../i18n/locale.js';
import { calendarDateIn, calendarDateTimeIn } from '../utils/calendar-date.js';
import { zoneFor } from '../services/policy/today.js';

// Two dials one letter apart, and this file touches both. The one imported here
// pins the language the CLI PRINTS in: it lives in memory and dies with the
// process. The other one — the person's saved language, which the CLI and the
// agent both read — is persisted to disk, and `mnemosine lang` writes it
// through `setUserLocale`. Renaming this one at the import keeps any call site
// from reading as the other.
import { LANGUAGES, setLanguage as pinPrintedLanguage, t } from '../i18n/index.js';
import { languageInEffectLine, languageName, otherLanguageOffer, rungPhrase, shownPath } from './lang-line.js';
import { sessionLanguage } from '../ai/session-language.js';
import { AppError } from '../utils/errors.js';
import { printable, printableJson, terminalLines, terminalText } from '../utils/printable-text.js';
import {
  createSession,
  latestSession,
  getSession,
  getSessionMessages,
  listSessions,
  recordTurn,
  type MessageRow,
  type SessionRow,
} from '../ai/session-store.js';
import { historyFromTranscript, recipientsOfTranscript, type SessionHistory } from '../ai/session-history.js';
import {
  ingestCfdiFiles,
  leftToCodeSummary,
  previewCfdiFiles,
  resolveIngestProfile,
  type DraftCapture,
} from '../ai/ingest-service.js';
import {
  SUPERFICIE_DESATENDIDA,
  SUPERFICIE_DESATENDIDA_SANDBOX,
  SUPERFICIE_INGESTA,
} from '../ai/tools/superficie.js';
import { resolverUmbralesConPanel } from '../ai/ingest-thresholds.js';
import {
  declareRisk,
  gateMutation,
  withContext,
  withOutput,
  withSelection,
  globalsOf,
  render,
  abortedByUser,
  usageError,
  notFound,
  exitCodeFor,
  batchExitCode,
  CliError,
  setErrorOutput,
  machineErrorOutput,
  writeErrorEnvelope,
  outputFlagsOf,
  commanderRefusal,
  ExitCode,
  installHelpChrome,
  describeCommand,
  describeLastOption,
  optionByKey,
  argumentByKey,
  renderKeyed,
  cachedEntityLocale,
  followEntityLanguage,
  type ExitCodeValue,
  type KeyedMessage,
} from './kernel/index.js';
import { esAfirmativa, esNegativa, confirmarConReintento, noEntendi, yesNoPrompt } from './kernel/confirmacion.js';
import { conLlave, hashDeCarga } from '../services/idempotency/idempotency-store.js';
import { registerSatCommands } from './sat-commands.js';
import { registerPendingCommands, renderAll } from './pending-command.js';
import { registerDoctorCommand } from './doctor-command.js';
import { registerAiCommand } from './ai-command.js';
import { registerLedgerCommand } from './ledger-command.js';
import { registerCfdiCommand } from './cfdi-command.js';
import { registerRepCommand } from './rep-command.js';
import { registerMemoryCommand } from './memory-command.js';
import { registerPromptSizeCommand } from './prompt-size-command.js';
import { registerInitCommand, runInitWizard, readSecretFromTty, type InitWizardResult } from './init-command.js';
import { palette, type Palette } from './palette.js';
import { parseKind, refuseIngestionFlags, runCensus, type IngestKind } from './ingest-census.js';
import { entityScope } from '../database/scope.js';
import { beginWarningScope } from '../utils/logger.js';
import { detectSetupState, type SetupState } from './first-run.js';
import { renderBanner, type BannerInfo } from './banner.js';
import { registerCloseCommand } from './close-command.js';
import { registerCompletionCommand } from './completion-command.js';
import { registerWebCommand } from './web-command.js';
import { registerCompactCommand } from './compact-command.js';
import { registerApprovalsCommand } from './approvals-command.js';
import { registerUsageCommand } from './usage-command.js';
import { registerStatusCommand } from './status-command.js';
import { approveProfileLines, credentialErrorHint, hostNote, providerLines, switchProvider } from './provider-readiness.js';
import { registerJobsCommand } from './jobs-command.js';
import { registerSkillsCommand } from './skills-command.js';
import { registerWebhooksCommand } from './webhooks-command.js';
import { registerEntityCommand } from './entity-command.js';
import { registerTenantCommand } from './tenant-command.js';
import { registerUserCommand } from './user-command.js';
import { noticeRlsBypassOnce } from './rls-bypass-notice.js';
import { registerAccountCommand } from './account-command.js';
import { draftCard, registerDraftCommand } from './draft-command.js';
import { registerEntryCommand } from './entry-command.js';
import { registerPeriodCommand, registerYearCommand } from './period-command.js';
import { registerVendorCommand } from './vendor-command.js';
import { registerBillCommand } from './bill-command.js';
import { registerCustomerCommand } from './customer-command.js';
import { registerInvoiceCommand } from './invoice-command.js';
import { registerPaymentCommands } from './payment-command.js';
import { registerVendorCreditCommand } from './vendor-credit-command.js';
import { registerReceiptCommand } from './receipt-command.js';
import { registerCreditNoteCommand } from './credit-note-command.js';
import { registerArCommand } from './ar-command.js';
import { registerApCommand } from './ap-command.js';
import { registerBankCommand } from './bank-command.js';
import { registerAssetCommand } from './asset-command.js';
import { registerInventoryCommand } from './inventory-command.js';
import { registerDepreciationCommand } from './depreciation-command.js';
import { registerBatchCommand } from './batch-command.js';
import { registerClosingCommand } from './closing-command.js';
import { registerFxCommand } from './fx-command.js';
import { registerPrepaidCommand } from './prepaid-command.js';
import { registerDeferredRevenueCommand } from './deferred-revenue-command.js';
import { registerPayrollCommand } from './payroll-command.js';
import { registerPayRunCommand } from './pay-run-command.js';
import { registerPayCalendarCommand } from './pay-schedule-command.js';
import { registerAnexo24MigrationCommands } from './anexo24-migration-command.js';
import { registerEAccountingCommand } from './e-accounting-command.js';
import { registerDiotCommand } from './diot-command.js';
import { registerFilingWorkpaperCommand } from './filing-workpaper-command.js';
import { registerFilingRecordCommand } from './filing-record-command.js';
import { registerFilingPostCommand } from './filing-post-command.js';
import { registerFilingBalanceCommand } from './filing-balance-command.js';
import { registerFilingListCommand } from './filing-list-command.js';
import { registerFilingPrepareCommand } from './filing-prepare-command.js';
import { registerObligationCommand } from './obligation-command.js';
import { registerPortfolioCommand } from './portfolio-command.js';
import { registerW2PrepareCommand } from './w2-prepare-command.js';
import { registerW2ReconcileCommand } from './w2-reconcile-command.js';
import { registerAnnualFigureCommand } from './annual-figure-command.js';
import { registerLegalParameterCommand } from './legal-parameter-command.js';
import { registerInpcCommand } from './inpc-command.js';
import { registerPtuCommand } from './ptu-command.js';
import { registerIsrCommand } from './isr-command.js';
import { registerIncomeTaxProvisionCommand } from './income-tax-provision-command.js';
import { registerAnnualIncomeTaxWorkpaperCommand } from './annual-income-tax-workpaper-command.js';
import { registerAnnualInventoryCommand } from './annual-inventory-command.js';
import { registerPayrollIsnCommands } from './payroll-isn-command.js';
import { registerGarnishmentCommand } from './garnishment-command.js';
import { registerEmployeeCommand } from './employee-command.js';
import { registerPayslipCommand } from './payslip-command.js';
import { registerImssCommand } from './imss-command.js';
import { registerCashFlowCommand } from './cashflow-command.js';
import { registerStatementCommand } from './statement-command.js';
import { registerTieOutCommand } from './tie-out-command.js';
import { registerAuditCommand } from './audit-command.js';
import { registerWebhookSweepCommand } from './webhook-sweep-command.js';
import { registerBackupCommand } from './backup-command.js';
import { registerVaultCommand } from './vault-command.js';
import { registerConfigCommand } from './config-command.js';
import { registerReportCommand } from './report-command.js';
import { recordUsage, estimateCostUsd, clampTokenCount } from '../ai/usage-ledger.js';
import { registrarEventoEnSegundoPlano } from '../ai/agent-events.js';
import { conCorridaRegistrada } from '../ai/ingest-runs.js';
import type { TurnUsage } from '../ai/providers/types.js';
import type { RunAgentTurn } from '../ai/jobs/runner.js';
import {
  listDrafts,
  approveDraft,
  rejectDraft,
  resolveReviewer,
  DraftValidationError,
  canonicalDraftHash,
  diffDraftPayloads,
  rejectionPrecedent,
  type DraftRow,
  type DraftPayload,
  type DraftCorrection,
  type NewVendorConsent,
} from '../ai/draft-service.js';
import { vendorToRegister } from '../services/xml-ingestion/pre-registration-service.js';
import { teachMemory } from '../ai/memory-service.js';
import {
  listQuestions,
  answerQuestion,
  dismissQuestion,
  type QuestionRow,
} from '../ai/question-service.js';
import {
  listExternalOps,
  executeExternalOp,
  canonicalOpHash,
  rejectExternalOp,
  recoverExecutingOp,
  type ExternalOpRow,
} from '../ai/external-service.js';
import { diffTrialBalance } from '../ai/external-service.js';
import { ExternalCredentialError } from '../services/integrations/accounting/entity-credentials.js';
import { planOnboarding, executeOnboarding } from '../ai/onboarding-service.js';
import type { AskUserFn } from '../ai/tools/index.js';
import type { ResolvedProfile, SessionCallbacks, TurnRecipient } from '../ai/providers/types.js';

// ============================================================
// MNEMOSINE CLI
//   mnemosine entities             — lists legal entities
//   mnemosine ask "question"       — single question (one-shot)
//   mnemosine chat                 — conversational REPL (default)
// Flags: -e/--entity <id|name>, -m/--model <model>
// ============================================================

// Color only on a real terminal; honor NO_COLOR. Piped output stays clean.
// (Shared implementation lives in palette.ts — same TTY/NO_COLOR gating.)
const c = palette(stdout);
const ce = palette(stderr);

/**
 * Única fuente de versión: package.json. Antes convivían dos números
 * (package.json decía 1.0.0 y aquí había un 0.1.0 a mano) y cada release
 * iba a tener que acordarse de tocar los dos. __dirname resuelve igual
 * desde src/cli (tsx) que desde dist/cli (compilado): ../../package.json.
 */
function versionDelPaquete(): string {
  try {
    const crudo = fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf-8');
    const version = (JSON.parse(crudo) as { version?: unknown }).version;
    if (typeof version === 'string' && version.length > 0) return version;
  } catch {
    // Sin package.json legible (instalación rota) el número de respaldo
    // delata el problema en vez de inventar una versión plausible.
  }
  return '0.0.0';
}
export const CLI_VERSION = versionDelPaquete();

// Usage rows are written fire-and-forget so a turn never blocks on
// accounting; the chain lets shutdown drain in-flight inserts (bounded)
// before the pool closes, so the last turn's row is not silently lost.
let usageChain: Promise<void> = Promise.resolve();
function recordUsageInBackground(ctx: AgentContext, sessionId: string | null, usage: TurnUsage): void {
  usageChain = usageChain.then(() => recordUsage(ctx, sessionId, usage)).then(
    () => undefined,
    () => undefined
  );
}

// Bounded shutdown: drain in-flight blockchain attestations (they'd be lost
// silently otherwise), then close the pool. pool.end() waits for checked-out
// clients, so a stuck query would make Ctrl+C appear dead — cap at 2s.
// Last, what was printed has to reach its reader (outputDelivered); only an
// interruption (130) does not wait for one that is not reading.
async function shutdown(code: number): Promise<never> {
  await Promise.race([
    usageChain,
    new Promise<void>((resolve) => {
      setTimeout(resolve, 1500).unref();
    }),
  ]);
  await drainAttestations(5000).catch(() => undefined);
  await Promise.race([
    closeDatabase().catch(() => undefined),
    new Promise<void>((resolve) => {
      setTimeout(resolve, 2000).unref();
    }),
  ]);
  if (code !== 130) await outputDelivered();
  process.exit(code);
}

/**
 * rl.question that settles on stdin EOF: with piped input, a question asked
 * after the input runs out would otherwise never resolve and hang the
 * process. Returns null when the interface closes.
 */
function ask(rl: readline.Interface, prompt: string): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false;
    const settle = (value: string | null) => {
      if (!settled) {
        settled = true;
        rl.removeListener('close', onClose);
        resolve(value);
      }
    };
    const onClose = () => settle(null);
    rl.once('close', onClose);
    rl.question(prompt).then(
      (answer) => settle(answer),
      () => settle(null)
    );
  });
}

/**
 * Interprets the answer to a rejection-reason prompt. A null (stdin EOF /
 * closed interface) is an ABORT — never a silent confirmation: pressing 'r'
 * then hitting Ctrl+D (or a truncated pipe) must leave the draft/op pending,
 * not record a rejection with a fabricated 'No reason'. An explicitly entered
 * empty line still defaults to 'No reason'.
 */
export function rejectionReasonFrom(
  raw: string | null
): { abort: true } | { abort: false; reason: string } {
  if (raw === null) return { abort: true };
  return { abort: false, reason: raw.trim() || 'No reason' };
}

export interface ProviderProvenance {
  name: string;
  model: string;
}

function isInterrupt(err: unknown): boolean {
  if (err instanceof Anthropic.APIUserAbortError) return true;
  if (err instanceof OpenAI.APIUserAbortError) return true;
  const code = (err as { code?: string } | null)?.code;
  return code === 'ABORT_ERR' || code === 'ERR_USE_AFTER_CLOSE';
}

/** What a model provider's failure says: its headline and, when there is one, the next step. */
function providerFailure(err: unknown): { message: string; remedy: string | null } | null {
  if (err instanceof Anthropic.AuthenticationError) {
    return { message: t('root.provider.anthropic_auth'), remedy: t('provider.credential.anthropic_rejected') };
  }
  if (err instanceof OpenAI.AuthenticationError) {
    return { message: t('root.provider.rejected'), remedy: t('root.provider.rejected_remedy') };
  }
  if (err instanceof OpenAI.APIConnectionError) {
    return { message: t('root.provider.unreachable'), remedy: t('root.provider.unreachable_remedy') };
  }
  if (err instanceof Anthropic.APIError || err instanceof OpenAI.APIError) {
    return { message: t('root.provider.api_error', { status: String(err.status), message: err.message }), remedy: null };
  }
  return null;
}

/** The text a person reads for a failure that is not a provider's (see the I7 and I9 notes in reportError). */
function errorText(err: unknown): string {
  return err instanceof CliError || err instanceof AppError
    ? err.localized()
    : err instanceof Error
      ? err.message
      : String(err);
}

/**
 * Reports a failure on stderr. `exitCode` is the code the process will exit
 * with; a leaf whose exit is not `exitCodeFor(err)` (`sat download`) passes its
 * own, because the machine envelope states it.
 */
export function reportError(err: unknown, exitCode: number = exitCodeFor(err)): void {
  const provider = providerFailure(err);
  // MNE-001-698 · A LEAF ASKED FOR JSON FAILS IN JSON: one envelope, by the
  // kernel's single renderer (kernel/error-envelope.ts). The prose below is
  // not reached; without --json it prints, byte for byte, what it printed.
  if (machineErrorOutput()) {
    writeErrorEnvelope(
      err,
      exitCode,
      provider ?? { remedy: err instanceof CliError ? null : remedioParaMensaje(errorText(err)) }
    );
    return;
  }
  if (provider) {
    console.error(ce.red(`\n${provider.message}`));
    if (provider.remedy) console.error(provider.remedy);
  } else {
    // I7 · UN `CliError` SE RINDE, NO SE IMPRIME.
    //
    // `CliError.message` está fijado en INGLÉS al construir, a propósito: es lo
    // que acaba en un `stack` y en un log, y un log que cambia de idioma según
    // quién corrió el binario no se puede buscar (ver `kernel/exit.ts`). Lo que
    // el humano lee es otra cosa, y sale de `localized()`, que rinde la clave
    // AHORA, en el idioma activo. Un `CliError` nacido de una cadena —cientos
    // de sitios de llamada siguen pasando una— devuelve esa cadena tal cual, así
    // que esta rama no cambia nada para ellos.
    //
    // I9 · An `AppError` follows the same contract (src/utils/errors.ts): its
    // `message` is English when it was written by key, and `localized()` renders
    // that key in the active language. One born from prose returns its message
    // unchanged, so for those this branch prints exactly what it printed before.
    const mensaje = terminalLines(errorText(err));
    console.error(ce.red(`\n${mensaje}`));
    // El redactor de remedios existía y solo lo veía el arranque desnudo
    // (renderBrokenFlow): cualquier otra hoja escupía «role postgres does
    // not exist» pelado. Aquí se cierra ese hueco: si el mensaje cae en una
    // categoría con remedio inequívoco, el comando que lo arregla sale en la
    // línea siguiente. Un CliError del kernel ya viene redactado con su
    // propio remedio — añadirle otro sería aconsejar dos veces.
    if (!(err instanceof CliError)) {
      const remedio = remedioParaMensaje(mensaje);
      if (remedio) console.error(`  → ${remedio}`);
    }
  }
}

/**
 * reportError, except that a missing credential reads as the readiness answer
 * every surface gives: the profile, its variable, where to get it, the
 * alternative and `mnemosine init --section ai` (MNE-001-444). `providerName`
 * is the profile the session runs on; undefined means the configured default.
 */
function reportSessionError(err: unknown, providerName: string | undefined): void {
  const hint = credentialErrorHint(err, providerName);
  if (!hint) return reportError(err);
  const [problem, ...next] = hint;
  console.error(ce.red(`\n${problem}`));
  for (const line of next) console.error(`  → ${line}`);
}

function makeCallbacks(askUser?: AskUserFn, onDraftCreated?: SessionCallbacks['onDraftCreated']): SessionCallbacks {
  return {
    onText: (delta: string) => stdout.write(delta),
    // Tool progress goes to stderr so piped stdout carries only the answer.
    onToolUse: (name: string, input: unknown) => {
      stderr.write(ce.dim(`\n  ⚙ ${name} ${JSON.stringify(input)}\n`));
    },
    askUser,
    onDraftCreated,
  };
}

/**
 * What a failover prints, and whether it leaves an ai_agent_events row
 * (MNE-001-447). A link with no credential here (`unconfigured`) is skipped
 * in one dim line, by key, and records nothing: `mnemosine ai stats` counts
 * provider failures, not configuration gaps, so no event kind or migration
 * is needed. Any other category prints in the caller's `tone` and records,
 * as before. Each caller keeps its own registrarEventoEnSegundoPlano call.
 */
export function failoverNotice(
  from: string,
  errorType: string,
  to: string,
  tone: 'dim' | 'red',
  colors: Pick<Palette, 'dim' | 'red'> = ce
): { line: string; record: boolean } {
  if (errorType === 'unconfigured') {
    return { line: `${colors.dim(`  · ${t('provider.failover.unconfigured', { from, to })}`)}\n`, record: false };
  }
  return { line: colors[tone](`  ⚠ provider ${from} failed (${errorType}); trying ${to}\n`), record: true };
}

/**
 * One-shot agent turn for scheduled jobs: fresh session on the default
 * profile, drafts captured for the run log, usage recorded sessionless.
 */
const makeRunAgentTurn = (ctx: AgentContext, opciones?: { externo?: boolean }): RunAgentTurn =>
  async ({ prompt, capture }) => {
    const callbacks = makeCallbacks(undefined, (info) => capture.drafts.push(info));
    callbacks.onUsage = (usage) => recordUsageInBackground(ctx, null, usage);
    const session = await createLlmSessionWithFailover(undefined, ctx, callbacks, {
      // Unattended run: no human watches a grounding corrective turn, and
      // its extra model call would feed the draft-capture hooks.
      grounding: { enabled: false },
      // Y con su superficie NOMBRADA: sin esto la sesión desatendida recibía
      // todas las herramientas por omisión — hoy inofensivo (ninguna puede
      // postear), pero una herramienta futura habría entrado a lo desatendido
      // sin que nadie lo decidiera. Ahora nace excluida hasta que alguien la
      // añada a tools/superficie.ts, que es una línea en un diff.
      //
      // Y la compuerta --live del kernel decide el brazo externo: sin ella la
      // corrida usa herramientas: SUPERFICIE_DESATENDIDA_SANDBOX (la misma
      // superficie sin las dos lecturas contra el sistema del cliente con su
      // credencial); con --live viaja SUPERFICIE_DESATENDIDA completa.
      herramientas: opciones?.externo ? SUPERFICIE_DESATENDIDA : SUPERFICIE_DESATENDIDA_SANDBOX,
      onFailover: (from, errorType, to) => {
        const notice = failoverNotice(from, errorType, to, 'dim');
        stderr.write(notice.line);
        if (notice.record) {
          registrarEventoEnSegundoPlano(ctx, {
            kind: 'failover', provider: from, detail: { categoria: errorType, siguiente: to },
          });
        }
      },
    });
    await session.runTurn(prompt);
  };

async function buildSession(
  entityArg: string | undefined,
  providerFlag: string | undefined,
  modelFlag: string | undefined,
  callbacks: SessionCallbacks = makeCallbacks(),
  earlierTurns?: (ctx: AgentContext) => Promise<ResumedChat | null>
): Promise<{ session: LlmSession; ctx: AgentContext }> {
  const ctx = await resolveEntity(entityArg);
  // NVIDIA's hosted trial records what it receives (MNE-001-448): chat and ask
  // open a session there only after its terms and a yes, asked here, before
  // chat's own prompt exists. Without a terminal it is refused.
  await acceptTrialTermsFor(providerFlag, {
    confirm: stdin.isTTY === true ? confirmAtTerminal : null,
    print: (line) => stderr.write(`${line}\n`),
  });
  // A resumed chat: the model is born knowing what was said (MNE-001-392).
  const resumed = await earlierTurns?.(ctx);
  // Failover walks the profile's configured chain only on eligible errors
  // (auth/429/5xx/timeout/billing); the winning provider is pinned for the
  // session and surfaced here so the operator always knows who answered.
  const session = await createLlmSessionWithFailover(providerFlag, ctx, callbacks, {
    model: modelFlag,
    historial: resumed?.historial,
    historyHeldBy: resumed?.heldBy,
    historySession: resumed?.session.id,
    onHistoryWithheld: (provider) => stderr.write(`${ce.yellow(`  · ${t('root.chat.turns_withheld', { provider })}`)}\n`),
    // A2: nudge y failover dejan evento (ai_agent_events) — la salud del
    // agente se mide, no se recuerda de leer stderr.
    grounding: {
      onNudge: () => registrarEventoEnSegundoPlano(ctx, { kind: 'nudge' }),
    },
    onFailover: (from, errorType, to) => {
      const notice = failoverNotice(from, errorType, to, 'red');
      stderr.write(notice.line);
      if (notice.record) {
        registrarEventoEnSegundoPlano(ctx, {
          kind: 'failover', provider: from, detail: { categoria: errorType, siguiente: to },
        });
      }
    },
  });
  return { session, ctx };
}

/**
 * Who the session that was just opened sends to: what it is held to, not a second
 * reading of the configuration (MNE-001-392). It is told with no credential yet
 * too: the first turn may be answered by a fallback, and the session has to be
 * recorded and the notice printed before it.
 */
function requestedRecipient(session: LlmSession, providerFlag?: string, modelFlag?: string): TurnRecipient {
  if (session.recipient) return session.recipient;
  const { profiles, defaultName } = listProfiles();
  const provider = providerFlag || defaultName;
  return { provider, model: modelFlag ?? profiles[provider].model };
}

/** A recipient as a person reads it: `claude · model · host`. */
const recipientLabel = ({ provider, model, host }: TurnRecipient): string =>
  [provider, model, host].filter(Boolean).join(' · ');

/**
 * What to tell before the earlier turns go to `running`, or null when every one
 * of them was already its own. What the turns do not say is told as unknown,
 * also when there is a name to show: the session's own columns name its last
 * provider only.
 */
export function resumedNotice(
  { heldBy, heldWith, session }: Pick<ResumedChat, 'heldBy' | 'heldWith'> & { session: ProviderProvenance },
  running: TurnRecipient
): string | null {
  if (sameRecipient(heldBy, running)) return null;
  const now = recipientLabel(running);
  const labels = (list: TurnRecipient[]): string => [...new Set(list.map(recipientLabel))]
    .map((label) => (label === now && running.address ? t('root.chat.another_address', { provider: label }) : label))
    .join(', ');
  const others = heldWith.filter((r) => r !== null && !sameRecipient(r, running)) as TurnRecipient[];
  if (running.address && heldWith.every((r) => r?.address)) {
    return t('root.chat.resumed_elsewhere', { before: labels(others), now });
  }
  const onRecord = heldWith.filter((r) => r !== null).map(recipientLabel);
  if (heldWith.includes(null)) onRecord.push(recipientLabel({ provider: session.name, model: session.model }));
  return t('root.chat.resumed_unknown', { before: [...new Set(onRecord)].join(', '), now });
}

/** What `--continue` or `--resume` found in the store, and what of it goes to the model. */
interface ResumedChat {
  session: SessionRow;
  when: string;
  transcript: MessageRow[];
  historial: SessionHistory | undefined;
  /** The one recipient of every turn, or null: there were several, or some turn does not say. */
  heldBy: TurnRecipient | null;
  /** Each one, for the notice; null stands for the turns that do not say. */
  heldWith: Array<TurnRecipient | null>;
}

/** The session the flags name, or null when there is none to go on with. A `--resume` id nobody has is not found. */
async function findResumedChat(
  ctx: AgentContext,
  opts: { continue?: boolean; resume?: string },
  terminalKey: string | null
): Promise<ResumedChat | null> {
  let session: SessionRow | null = null;
  if (opts.resume) {
    session = await getSession(ctx, opts.resume);
    if (!session) throw notFound({ key: 'root.chat.session_missing', params: { id: opts.resume } });
  } else if (opts.continue) {
    session = await latestSession(ctx, terminalKey ?? undefined);
  }
  if (!session) return null;
  const zone = await zoneFor(ctx);
  const when = session.last_active_at instanceof Date
    ? calendarDateTimeIn(zone, session.last_active_at)
    : String(session.last_active_at);
  const transcript = await getSessionMessages(session.id);
  const heldWith = recipientsOfTranscript(transcript);
  return {
    session, when, transcript,
    historial: historyFromTranscript(transcript, `${when} (${zone})`),
    heldBy: heldWith.length === 1 ? heldWith[0] : null,
    heldWith,
  };
}

/** One yes/no at the terminal on its own short-lived readline; default No. */
async function confirmAtTerminal(question: string): Promise<boolean> {
  const rl = readline.createInterface({ input: stdin, output: stderr });
  const answer = await ask(rl, c.cyan(yesNoPrompt(question)));
  rl.close();
  return esAfirmativa(answer);
}

/** Interactive ask_user channel for chat mode: renders the agent's question
 *  and returns the human answer (numeric choice maps to its option).
 *
 *  SERIALIZED: the tool runner executes parallel tool calls concurrently, and
 *  node readline silently drops a second question() while one is pending (the
 *  promise never resolves → deadlock). The promise chain queues concurrent
 *  ask_user calls so each question waits its turn at the terminal. */
export function makeAskUser(rl: () => readline.Interface | undefined): AskUserFn {
  let chain: Promise<unknown> = Promise.resolve();
  return (prompt) => {
    const run = async (): Promise<string | null> => {
      const iface = rl();
      if (!iface) return null;
      stdout.write('\n' + c.bold(t('root.ask.heading')) + `\n${terminalLines(prompt.question)}\n`);
      if (prompt.context) console.log(c.dim(terminalLines(prompt.context)));
      if (prompt.options?.length) {
        prompt.options.forEach((o, i) => console.log(`  ${i + 1}) ${terminalText(o)}`));
      }
      console.log(c.dim(`  ${t('root.ask.hint')}`));
      // EL MISMO CRITERIO QUE LA COLA, porque es la misma escritura: lo que
      // se teclee aquí lo graba recordAnsweredQuestion ya como precedente
      // firme. Un sí/no desnudo se repregunta en vez de convertirse en el
      // criterio; agotada la repregunta la duda queda PENDIENTE, que es lo
      // que ya significaba una respuesta en blanco en este prompt.
      for (let intento = 0; intento < 2; intento++) {
        const raw = await ask(iface, c.cyan(`${t('root.ask.prompt')} `));
        if (raw === null) return null;
        const answer = raw.trim();
        if (!answer) return null;
        const idx = Number(answer);
        if (prompt.options && Number.isInteger(idx) && idx >= 1 && idx <= prompt.options.length) {
          return prompt.options[idx - 1];
        }
        if (!consentimientoDesnudo(answer)) return answer;
        console.log(ce.dim(renderKeyed(criterioDesnudo(answer, prompt.options, false))));
      }
      console.log(ce.dim(t('root.ask.left_pending')));
      return null;
    };
    const p = chain.then(run, run);
    chain = p.then(
      () => undefined,
      () => undefined
    );
    return p;
  };
}

// ============================================================
// ENTRY EXPERIENCE — state-aware bare invocation
// Bare `mnemosine` lands on chat (isDefault). Instead of dying on a
// virgin or misconfigured machine, chat diagnoses via detectSetupState:
//   fresh  → inline rescue: offer to run the init wizard right here
//   broken → repair mode: name the problem + the exact command, change nothing
//   ready  → informative banner instead of the bare two header lines
// The happy path pays zero extra latency: diagnosis only runs when the
// normal startup fails.
// ============================================================

/**
 * Yes/no with an announced default. Accepts English and Spanish
 * affirmatives (y/yes/s/si/sí). Empty input takes the default; EOF (null)
 * is always "no" — never launch a wizard on a closed stdin.
 */
export function isAffirmative(raw: string | null, defaultYes = true): boolean {
  if (raw === null) return false;
  if (raw.trim() === '') return defaultYes;
  // La gramática del sí vive en el kernel: aquí sólo se decide el default.
  return esAfirmativa(raw);
}

/**
 * Categorized failure → action: every broken-state reason maps to the exact
 * command that repairs it. Database problems win — with the DB down, the
 * other diagnoses are unreliable.
 *
 * `enReporteDeError` marca qué categorías puede citar reportError ante un
 * error ARBITRARIO en cualquier hoja: la de base de datos sí (con la base
 * caída el remedio es siempre el mismo), pero «entidad» y «proveedor» no —
 * un «No active entity matches "Demmo"» es un dedazo, y mandarlo a
 * `init --section identity` sería aconsejar reconfigurar por un typo.
 */
const REMEDIOS: ReadonlyArray<{ patron: RegExp; readonly comando: string; enReporteDeError: boolean }> = [
  {
    // Además de las palabras del arranque (databas/tunnel/migrat…), las
    // firmas crudas de pg y de la red: es lo que un error de conexión trae
    // en el mensaje cuando ninguna capa lo ha redactado todavía.
    patron:
      /databas|\bdb\b|connect|conexi|econn|tunnel|postgres|migrat|ssl|etimedout|enotfound|timed out|terminat|role "?[^"\s]+"? does not exist|password authentication/,
    // The same sentence as the active entity's database remedy, read when it is printed.
    get comando() {
      return t('cli.entity.database_unreachable_remedy');
    },
    enReporteDeError: true,
  },
  // The stems after `entit` and `provider` read the reasons of detectSetupState in the other language (MNE-001-799).
  { patron: /entit|entidad|identity|rfc|tenant/, comando: 'mnemosine init --section identity', enReporteDeError: false },
  {
    patron: /provider|proveedor|api.?key|model|credential|anthropic|ollama|hermes/,
    comando: 'mnemosine init --section ai',
    enReporteDeError: false,
  },
];

export function repairCommandFor(reason: string): string {
  const r = reason.toLowerCase();
  return REMEDIOS.find(({ patron }) => patron.test(r))?.comando ?? 'mnemosine doctor';
}

/**
 * El remedio que reportError puede añadir bajo un mensaje cualquiera, o null
 * cuando no hay categoría segura. A diferencia de repairCommandFor no tiene
 * respaldo genérico: rematar cada error desconocido con «mnemosine doctor»
 * sería ruido, no ayuda.
 */
export function remedioParaMensaje(mensaje: string): string | null {
  const r = mensaje.toLowerCase();
  const categoria = REMEDIOS.find(({ patron }) => patron.test(r));
  return categoria && categoria.enReporteDeError ? categoria.comando : null;
}

/** Banner gating: rich chrome only on a real terminal, and it can always
 *  be turned off (--no-banner, MNEMOSINE_NO_BANNER=1). */
export function shouldShowBanner(
  opts: { banner?: boolean },
  env: Record<string, string | undefined>,
  isTTY: boolean
): boolean {
  if (!isTTY) return false;
  if (opts.banner === false) return false;
  if (env.MNEMOSINE_NO_BANNER === '1') return false;
  return true;
}

/**
 * One cheap aggregated query for the banner's pending counts. Never blocks
 * the prompt: capped at 1s and any failure just omits the counts.
 */
async function fetchPendingCounts(entityId: string): Promise<BannerInfo['pending']> {
  try {
    const counts = query<{ drafts: string; questions: string; ops: string }>(
      `SELECT
         (SELECT COUNT(*) FROM ai_drafts       WHERE entity_id = $1 AND status = 'pending_review') AS drafts,
         (SELECT COUNT(*) FROM ai_questions    WHERE entity_id = $1 AND status = 'pending')        AS questions,
         (SELECT COUNT(*) FROM ai_external_ops WHERE entity_id = $1 AND status = 'pending')        AS ops`,
      [entityId]
    );
    const res = await Promise.race([
      counts,
      new Promise<null>((resolve) => {
        setTimeout(() => resolve(null), 1000).unref();
      }),
    ]);
    if (!res) return undefined;
    const row = res.rows[0];
    return { drafts: Number(row.drafts), questions: Number(row.questions), ops: Number(row.ops) };
  } catch {
    return undefined;
  }
}

/**
 * Repair mode (broken state): nothing is changed, no wizard is launched.
 * Every reason prints with the exact command that fixes it. Chrome goes to
 * stderr — a broken startup must leave stdout clean.
 */
export function renderBrokenFlow(state: SetupState): void {
  if (stderr.isTTY) {
    for (const line of renderBanner({ version: CLI_VERSION }, Math.min(stderr.columns || 80, 80), ce)) {
      stderr.write(line + '\n');
    }
  }
  stderr.write(`${t('root.broken.heading')}\n`);
  if (state.reasons.length === 0) {
    stderr.write(`      → ${repairCommandFor('')}\n`);
  }
  for (const reason of state.reasons) {
    stderr.write(ce.dim(`  · ${reason}\n`));
    stderr.write(`      → ${repairCommandFor(reason)}\n`);
  }
}

/**
 * The first-run prompt, default yes (MNE-001-219): the question from the I8.2
 * block and the `[Y/n]` / `[S/n]` suffix from the kernel, in the user language.
 * Exported so the prompt is tested without a terminal.
 */
export function setupPrompt(): string {
  return yesNoPrompt(t('root.setup.run_now'), 'yes');
}

/**
 * The warning `ingest` gives when a flag or mnemosine.config.json asked for an
 * auto-post the firm's panel does not authorize (A7), in the user language
 * (MNE-001-219). Exported so it is tested without a database.
 */
export function autoPostIgnoredWarning(p: { yellow: (s: string) => string; dim: (s: string) => string }): string {
  return p.yellow(t('root.ingest.auto_post_ignored')) + p.dim(`\n  ${t('root.ingest.auto_post_turn_on')}`);
}

/**
 * MNE-001-1338: a cap or a confidence that a file or a flag asked for and that
 * does not govern, because it is looser than what was in force. Null when
 * everything counted.
 */
export function thresholdsNotCountedWarning(
  p: { yellow: (s: string) => string; dim: (s: string) => string },
  thresholds: Pick<IngestThresholds, 'notCounted'>
): string | null {
  if (!thresholds.notCounted?.length) return null;
  const lines = thresholds.notCounted.map(({ setting, source, asked, governs }) => {
    const flag = setting === 'maxAmount' ? '--max-amount' : '--min-confidence';
    return t(setting === 'maxAmount' ? 'root.ingest.cap_not_counted' : 'root.ingest.confidence_not_counted', {
      source: source === 'bandera' ? flag : 'mnemosine.config.json', asked, governs,
    });
  });
  return lines.map((line) => p.yellow(line)).join('\n') + p.dim(`\n  ${t('root.ingest.tightening_is_local')}`);
}

/**
 * The rescue's intro: a one-line welcome, the detected gaps, and the other
 * language offered in that language (MNE-001-470), so a person who cannot read
 * this one finds the way out before the first question. Exported so it is
 * tested without a terminal.
 */
export function freshRescueIntro(reasons: readonly string[], p: { dim: (s: string) => string } = c): string[] {
  return [
    t('root.rescue.welcome'),
    ...reasons.map((reason) => p.dim(`  · ${reason}`)),
    otherLanguageOffer(),
  ];
}

/**
 * First-run rescue (fresh state, TTY only): the intro above, and an inline
 * offer to run the wizard without leaving the command the user already typed.
 */
async function runFreshRescue(state: SetupState): Promise<InitWizardResult | 'declined'> {
  for (const line of renderBanner({ version: CLI_VERSION }, stdout.columns || 80, c)) {
    console.log(line);
  }
  for (const line of freshRescueIntro(state.reasons)) console.log(line);
  console.log('');
  const rl = readline.createInterface({ input: stdin, output: stdout });
  const answer = await ask(rl, c.cyan(setupPrompt()));
  rl.close();
  if (!isAffirmative(answer)) return 'declined';
  return runInitWizard({ rescue: true }, { palette: c });
}

const program = new Command();

// ============================================================
// EL CONTRATO DE SALIDA TAMBIÉN CUBRE LOS ERRORES DE COMMANDER
//
// Sin `exitOverride`, todo error de USO —subcomando inexistente, bandera
// mal escrita, argumento faltante— muere en el `process.exit(1)` que
// commander lleva dentro (`_exit`, command.js:534). Dos daños, y el
// segundo es el caro:
//   · el código es 1 donde exit.ts promete 2 (USAGE), así que un guion
//     no puede distinguir un dedazo del usuario de un fallo del sistema; y
//   · el proceso muere SIN pasar por shutdown(), o sea sin drenar las
//     atestaciones en vuelo ni cerrar el pool. Las trece filas de la tabla
//     de exit.ts existían y la puerta de salida se saltaba doce.
//
// `exitOverride` convierte cada `_exit` de commander en una excepción que
// el catch de la entrada recoge y pasa por shutdown().
//
// EL DETALLE QUE MUERDE: exitOverride TAMBIÉN dispara en `--help` y en
// `--version`, que son salidas de ÉXITO. Mandarlas a 2 rompería todo
// guion que pida ayuda antes de decidir, así que el traductor las mira
// por `err.code` —el identificador estable que commander adjunta— y
// nunca por el texto del mensaje.
//
// LA INSTALACIÓN VA AQUÍ, pegada al constructor y antes del primer
// `.command()`: commander copia `_exitCallback` en el momento de CREAR
// cada subcomando (copyInheritedSettings, command.js:105) y nunca
// después. Instalarlo al final del archivo dejaría el árbol entero sin
// cubrir y sólo la raíz traduciría — que es justo el caso que menos
// duele, porque la raíz ya tiene su propia compuerta más abajo.
// ============================================================

/** Los `err.code` de commander que NO son un error: la ayuda y la versión. */
const SALIDAS_DE_COMMANDER_QUE_SON_EXITO = new Set([
  'commander.help', // `mnemosine help`, `mnemosine help report`
  'commander.helpDisplayed', // -h / --help en cualquier nivel
  'commander.version', // -V / --version
]);

/**
 * El código del contrato (exit.ts) para una salida de commander.
 *
 * Todo lo que no es ayuda ni versión es un error de USO: bandera
 * desconocida, subcomando inexistente, argumento faltante, argumento
 * inválido, opción obligatoria sin valor, opciones en conflicto,
 * demasiados argumentos. Los ocho tienen el mismo remedio —el usuario
 * vuelve a teclear— y por eso comparten código.
 *
 * Queda un noveno `err.code`, `commander.executeSubCommandAsync`, que no
 * es una salida sino el cierre de un subcomando EJECUTABLE lanzado con
 * spawn. En este árbol no puede dispararse: no hay una sola hoja de esa
 * forma, y hay prueba que lo fija (si alguien añade la primera, la prueba
 * se pone roja y este comentario deja de ser una promesa).
 */
export function codigoDeSalidaDeCommander(err: {
  code?: string;
  exitCode?: number;
}): ExitCodeValue {
  if (SALIDAS_DE_COMMANDER_QUE_SON_EXITO.has(err.code ?? '')) {
    // `help({ error: true })` imprime la ayuda A RAÍZ de un fallo y sale
    // con código distinto de cero: eso sigue siendo un uso mal escrito.
    return err.exitCode === 0 ? ExitCode.OK : ExitCode.USAGE;
  }
  return ExitCode.USAGE;
}

/**
 * Lo que commander iba a hacer con process.exit, convertido en algo que
 * el cierre ordenado pueda atender. Lleva el código YA traducido porque
 * quien la recoge (el catch de la entrada) no debe volver a decidir.
 *
 * No es un CliError a propósito: un CliError significa «un comando falló
 * y hay que reportarlo», y aquí no hay nada que reportar — commander ya
 * escribió su línea en stderr antes de salir (`error()`, command.js:1953)
 * y --help/--version ya volcaron lo suyo en stdout. With --json that line is
 * the envelope, written by the `exitOverride` below.
 */
export class SalidaDeCommander extends Error {
  constructor(
    readonly codigo: ExitCodeValue,
    readonly origen: string
  ) {
    super(`commander exit (${origen})`);
    this.name = 'SalidaDeCommander';
  }
}

// CONTRACT (MNE-001-787): a line refused with --json, --format json or --format
// ndjson on it leaves mnemosine.error/1 as the last line of stderr. The root
// gate, in the entry block, writes the other half.
program.exitOverride((err: CommanderError) => {
  const code = codigoDeSalidaDeCommander(err);
  if (code !== ExitCode.OK && machineErrorOutput()) writeErrorEnvelope(new CliError(commanderRefusal(err), code), code);
  throw new SalidaDeCommander(code, err.code);
});

// ============================================================
// LOS EJEMPLOS DE LAS HOJAS QUE VIVEN EN ESTE ARCHIVO
//
// Mismo trato que en report-command.ts y compañía: prosa en el idioma
// del nodo —estas hojas están en inglés— y datos mexicanos de verdad,
// el mismo reparto que ya usan los ejemplos de las otras familias
// (Molinos del Bajio como entidad, Papeleria del Centro como proveedor,
// cuentas del catálogo que chart-seed.ts siembra).
//
// Ninguna bandera de aquí está inventada: tests/cli/ejemplos-de-ayuda
// resuelve cada línea contra el árbol embarcado y falla si una hoja
// enseña una bandera que no declara.
// ============================================================
const EJEMPLOS = {
  entities: `
Examples:
  # The active legal entities of this tenant (\`entity list\` supersedes this).
  mnemosine entities
`,
  providers: `
Examples:
  # Which model providers are configured, and whether their API key is present.
  mnemosine providers
`,
  ask: `
Examples:
  # One question, one answer, no interactive session.
  mnemosine ask "How much creditable VAT did I accrue in July"
  # Ask about one client, on a named provider.
  mnemosine ask "Balance of account 1111 at the July close" --entity "Molinos del Bajio" --provider anthropic
`,
  chat: `
Examples:
  # Open a session against the entity you last worked on.
  mnemosine chat
  # Pick up the transcript of this terminal's last session.
  mnemosine chat --continue
  # Resume one session by id (list them with \`mnemosine sessions\`).
  mnemosine chat --resume 6f1b0c2e-6d3a-4a8e-9a4c-2a3b4c5d6e7f
`,
  sessions: `
Examples:
  # The most recent chat sessions of the active entity.
  mnemosine sessions
  # The last five, for one client.
  mnemosine sessions --entity "Molinos del Bajio" --limit 5
`,
  drafts: `
Examples:
  # Every draft the AI created that nobody has looked at yet.
  mnemosine drafts --status pending_review
  # The rejected ones, for a named entity.
  mnemosine drafts --status rejected --entity "Molinos del Bajio SA de CV"
`,
  review: `
Examples:
  # Walk the pending drafts one by one; approving POSTS to the ledger.
  mnemosine review
  # See what would be posted without moving a balance.
  mnemosine review --dry-run
  # Attribute the review to a named reviewer and skip the prompt.
  mnemosine review --user contador@despacho.mx --yes
`,
  ingest: `
Examples:
  # Read a month of received CFDIs; everything lands as a draft to review.
  mnemosine ingest ./cfdi/julio/*.xml
  # See what it would classify, writing nothing and posting nothing.
  mnemosine ingest ./cfdi/julio/PCE180412TF4_A4471.xml --dry-run
  # Turn auto-posting OFF for this run, even if the firm's panel allows it.
  mnemosine ingest ./cfdi/julio/*.xml --no-auto-post --user contador@despacho.mx
  # Confirm the auto-posting the panel already authorized, with your own ceiling.
  mnemosine ingest ./cfdi/julio/*.xml --auto-post --min-confidence 0.97 --max-amount 8000
  # Reprocess the CFDI whose processing failed (model down, no key) instead of «duplicate».
  mnemosine ingest ./cfdi/julio/*.xml --retry
  # Load the SAT census of the month from the portal's metadata file.
  mnemosine ingest ./sat/julio-recibidos.txt --kind metadata
  # Load the census from a SAT package of XML, and ingest each CFDI in it.
  mnemosine ingest ./sat/julio-emitidos.zip --kind zip
`,
  onboard: `
Examples:
  # Plan the import from the client's current system, writing nothing.
  mnemosine onboard --provider contalink --cutoff 2026-06-30 --dry-run
  # Bring in the chart and the opening balances; they wait as a draft.
  mnemosine onboard --provider contalink --cutoff 2026-06-30 --entity "Molinos del Bajio"
  # Post the opening entry now, balancing the remainder to prior-year results.
  mnemosine onboard --provider contalink --cutoff 2026-06-30 --balance-account 3200 --post --yes
`,
  outboxList: `
Examples:
  # The operations queued for the client's external system.
  mnemosine outbox list
  # Everything that failed, as JSON to attach to a ticket.
  mnemosine outbox list --status failed --json
`,
  outboxRun: `
Examples:
  # Work the queue interactively; nothing reaches the client's system yet.
  mnemosine outbox run --dry-run
  # Execute two operations FOR REAL against the client's system.
  mnemosine outbox run 3f2a9c14-8b0e-4d55-9c31-77a0d2f4b8e6 8a1c5d90-2b47-4e6f-b0d3-91e2a7c4f5b6 --live --yes
`,
  questionList: `
Examples:
  # The questions the agent is waiting on.
  mnemosine question list
  # The ones already answered, as CSV for the file.
  mnemosine question list --status answered --format csv
`,
  questionAnswer: `
Examples:
  # Work the pending queue one question at a time.
  mnemosine question answer
  # Answer one by id; the answer is stored as a precedent.
  mnemosine question answer 5d2e7a10-93cf-4b62-8a71-0c4e6f8b2d19 "Va a gastos: mantenimiento menor, no capitaliza"
  # Pick option 2 of the ones the question offers.
  mnemosine question answer 5d2e7a10-93cf-4b62-8a71-0c4e6f8b2d19 2
`,
  login: `
Examples:
  # Sign in with a browser.
  mnemosine login
  # On a server reached over SSH, with no browser to open.
  mnemosine login --device
`,
  logout: `
Examples:
  # Delete the credential stored on this machine.
  mnemosine logout
`,
  whoami: `
Examples:
  # Which credential is active, and how long it is good for.
  mnemosine whoami
`,
};

// ============================================================
// I7 · EL IDIOMA SE FIJA AQUÍ, Y «AQUÍ» ES ANTES DE QUE EXISTA EL ÁRBOL
// (issue #149)
//
// Dos renglones, y el que importa es el orden en que están escritos.
//
// ── 1. EL LOCALE, RESUELTO UNA VEZ ──────────────────────────────────────
//
// `resolveLocale()` lee `--locale` A MANO de `process.argv` (readLocaleFlag,
// src/i18n/locale.ts) y baja por la precedencia hasta es-MX. Se le pregunta
// aquí, en el cuerpo del módulo, porque este archivo es el punto de entrada
// del binario y todo lo que se imprime cuelga de esta decisión.
//
// Fijarlo NO cambia qué idioma sale: sin fijarlo, `getLanguage()` deriva la
// misma respuesta del mismo `process.argv` en cada `t()`. Lo que cambia es el
// COSTE —cada derivación hace un `readFileSync` de dos rutas de configuración
// que casi nunca están, y una pantalla de ayuda pide cientos de cadenas— y la
// ESTABILIDAD: una pantalla entera se rinde con una sola lectura del entorno,
// no con cuatrocientas que podrían discrepar si algo tocara el entorno a mitad.
// Es el llamador que el docstring de `getLanguage()` (src/i18n/index.ts) dejó
// anunciado como I7.
//
// THE ENTITY'S RUNG COMES FROM A FILE HERE (#655). There is no connection yet
// to ask which entity is active, so this reads the language cached next to the
// pin in ~/.mnemosine/state.json (`cachedEntityLocale`): help follows the
// pinned or the only entity. A command that resolves its entity decides once
// more, with that entity (`followEntityLanguage`, in the entry block below).
//
// ── 2. EL CROMO, ANTES DE LA PRIMERA `.command()` ───────────────────────
//
// `Command.copyInheritedSettings` (commander/lib/command.js:100) copia
// `_helpConfiguration`, `_outputConfiguration`, `_helpOption` y `_helpCommand`
// del padre AL CREAR el hijo. La primera `.command()` de este archivo es
// `program.command('entities')`, bastante más abajo, y las familias —hoy 47
// llamadas `register…(program)`, que cuelgan 64 nodos de primer nivel— se
// registran al final del archivo; se citan por nombre y no por renglón porque
// los dos números se mueven con cada familia nueva. Un `installHelpChrome`
// puesto después no llegaría a ninguno de esos nodos y sólo la raíz saldría
// traducida.
// ============================================================
pinPrintedLanguage(languageOfLocale(resolveLocale({ entityLocale: cachedEntityLocale() })));
installHelpChrome(program);

program.name('mnemosine').version(CLI_VERSION);
// La descripción de la raíz, POR CLAVE. En el objeto de Commander queda su
// inglés —lo leen `scripts/ux-status.ts` y el generador de `cli-reference.md`—
// y lo que se traduce es el renderizado. Ver `src/cli/kernel/help.ts`.
describeCommand(program, 'help.root.description');
// `.version()` fabrica su `Option` por dentro y no la devuelve
// (command.js:2209): la última que entró en `program.options` es ésa.
describeLastOption(program, 'cli.chrome.version_description');
optionByKey(program, '-T, --tenant <uuid>', 'cli.flag.tenant_root');

// ── I6 · `--locale`, y por qué la declara LA RAÍZ ──────────────────────
//
// Es global por la misma razón que `-T, --tenant`: una hoja no puede
// imprimir en un idioma distinto del que pidió su padre. `FLAG_DICTIONARY`
// (src/cli/kernel/flags.ts) congeló la grafía antes de que existiera el
// resolutor, y dejó dicho que `npx tsx scripts/ux-status.ts --check` estaría
// en rojo —una bandera prometida que el binario no acepta— hasta que la raíz
// la declarara. Esto es esa declaración.
//
// Declararla aquí es lo que hace que commander la ACEPTE y la enseñe en
// `--help`; el valor NO se lee de commander sino de `process.argv`, dentro de
// `describeLocale`, porque a ese resolutor se le llama desde formateadores
// que no tienen el objeto Command a mano y desde antes de que commander
// despache. Sin validador propio a propósito: quien juzga una etiqueta de
// locale es `normalizeLocale`, en un solo sitio, y una bandera inservible
// avisa y cae al escalón siguiente igual que una variable de entorno
// inservible — dos caminos para el mismo dato no pueden tener dos veredictos.
//
// I7 · Los escalones viajan como PARÁMETROS y no escritos dentro de la frase:
// la lista de locales y los nombres de las variables viven en
// `src/i18n/locale.ts`, y una segunda copia dentro del catálogo —dos veces, una
// por idioma— se desincronizaría en silencio el día que se añada un locale.
optionByKey(program, '--locale <tag>', 'cli.flag.locale', {
  params: {
    locales: LOCALES.join('|'),
    envVar: LOCALE_ENV_VAR,
    envAlias: LOCALE_ENV_VAR_ALIAS,
    fallback: DEFAULT_LOCALE,
  },
});

// The tenant is set before any command runs, so that even entity resolution
// is scoped. Without this, `entities` would see every client's entities.
// Commands that only touch local files must not demand a database (or an
// SSH tunnel): `lang` reads/writes config JSON and nothing else.
const NO_DB_COMMANDS = new Set(['lang', 'idioma']);

// The same exemption, keyed by the full command path instead of the leaf name.
// `web start` runs the web gateway, which never queries the database, so a
// missing DATABASE_URL or a dead tunnel must not stop it. A bare 'start' in
// NO_DB_COMMANDS would silently exempt every other `<noun> start` too (the
// catalog already has `daemon start`), so leaves with a common verb go here.
// The two leaves of `vault key` (MNE-001-969) touch files of this machine only,
// and `config approve` decides whether the settings that name the database are taken.
const NO_DB_COMMAND_PATHS = new Set(['web start', 'vault key create', 'vault key rotate', 'backup decrypt', 'config approve']);

/** The canonical path of a command below the root: `web start`, `bank account list`. */
function commandPathOf(cmd: Command): string {
  const names: string[] = [];
  for (let node: Command | null = cmd; node?.parent; node = node.parent) names.unshift(node.name());
  return names.join(' ');
}

/** True when the preAction hook must not open the database for this command. */
export function skipsDatabase(actionCommand: Command): boolean {
  return NO_DB_COMMANDS.has(actionCommand.name()) || NO_DB_COMMAND_PATHS.has(commandPathOf(actionCommand));
}

/**
 * Hojas a las que NO se les comprueba que el inquilino exista.
 *
 * Dos familias, y las dos por la misma razón: comprobar les quita más de lo que
 * les da.
 *
 * · LAS QUE NO MIRAN DATOS ACOTADOS. `whoami`, `login`, `logout`, `completion`,
 *   `providers` no consultan nada bajo RLS; hacerlas morir con código 3 por un
 *   id tecleado en una bandera que no usan es un modo de fallo nuevo a cambio
 *   de nada.
 * · LAS QUE EXISTEN PARA ARREGLAR EL INQUILINO. `init` y `doctor` son los dos
 *   comandos a los que se acude cuando el .env apunta a un despacho que ya no
 *   está —un re-seed, una restauración—. Que la comprobación los tumbara antes
 *   de arrancar convertiría la reparación en una trampa cerrada: el único
 *   camino de salida bloqueado por el defecto que viene a diagnosticar.
 */
const SIN_COMPROBAR_INQUILINO = new Set([
  'init', 'iniciar', 'doctor', 'whoami', 'login', 'logout', 'completion', 'providers',
]);

// A failed initDatabase for CHAT is stashed instead of thrown: on a virgin
// machine the chat action routes to the first-run rescue, which needs the
// process alive to diagnose and offer the wizard. Every other command keeps
// today's fail-fast behavior.
let chatDbInitError: Error | null = null;

const UUID_DE_INQUILINO = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * El inquilino que el usuario pidió, teclee donde teclee.
 *
 * `optsWithGlobals` y no `thisCommand.opts()`: la forma LARGA `--tenant` se la
 * queda la raíz (su parseOptions recorre toda la línea y `_findOption` acierta
 * antes de despachar), y la CORTA `-t` se la queda la hoja (el corto de la
 * raíz es `-T`, que no coincide). Leer sólo una de las dos deja fuera la mitad
 * de las grafías que el diccionario publica.
 */
export function inquilinoPedido(actionCommand: Command): string | undefined {
  // UNA SOLA REGLA DE PRECEDENCIA. `optsWithGlobals` mezcla GLOBALES SOBRE
  // LOCALES —gana la raíz—, pero `bootstrapTenant` hace mandar el valor que
  // recibe la hoja. Fijadas las dos a la vez, el gancho rotularía y comprobaría
  // un inquilino y la consulta correría con otro: el aviso nombraría un
  // despacho distinto del que sale en las filas, que es la misma clase de
  // mentira que este tramo repara. Manda la HOJA, como en bootstrapTenant.
  const deLaRaiz = actionCommand.optsWithGlobals<{ tenant?: string }>().tenant;
  const deLaHoja = actionCommand.opts<{ tenant?: string }>().tenant;
  // Y si se teclearon las DOS grafías con valores distintos, no se elige por
  // dentro: se dice. Elegir en silencio entre dos órdenes contrarias del
  // operador es exactamente lo que hacía el defecto.
  if (deLaHoja && deLaRaiz && deLaHoja !== deLaRaiz) {
    throw usageError({ key: 'root.tenant.flags_disagree', params: { root: deLaRaiz, leaf: deLaHoja } });
  }
  return deLaHoja ?? deLaRaiz;
}

/**
 * El tercer escalón de la precedencia: mnemosine.config.json (proyecto > usuario).
 *
 * SE RESUELVE POR CLAVE, NO POR FICHERO. `loadConfigFile` devuelve el PRIMER
 * ARCHIVO QUE EXISTE, así que un config de proyecto que sólo fije `language`
 * ANULARÍA el `tenant` del config de usuario y el resultado sería quedarse sin
 * inquilino —cero filas, código 0, en silencio—. Sombrear por fichero no es
 * precedencia por clave, y lo que el catálogo publica es lo segundo.
 *
 * Y SE LEE SIN EFECTOS SECUNDARIOS. `loadConfigFile` pasa por
 * `quarantineInvalidConfig`, que ante un JSON malformado ESCRIBE una copia
 * `.rejected-<hash>` junto al original. Ese módulo falla cerrado a propósito,
 * pero llamarlo desde un gancho que corre en TODOS los comandos convertía un
 * config roto en un fichero nuevo en el árbol del usuario, escrito por un
 * comando que nunca tocaba la configuración, y sin decir nada. Aquí se lee el
 * archivo y punto: si está roto, este escalón simplemente no aporta inquilino,
 * y quien de verdad use la config seguirá encontrando su error donde debe.
 */
function inquilinoDeConfig(): string | undefined {
  for (const ruta of configFilePaths()) {
    try {
      const crudo = fs.readFileSync(ruta, 'utf-8');
      const tenant = (JSON.parse(crudo) as { tenant?: unknown }).tenant;
      if (typeof tenant === 'string' && tenant.trim() !== '') return tenant.trim();
    } catch {
      // No existe, no se puede leer o no es JSON: este archivo no aporta el
      // escalón. Se sigue con el siguiente.
    }
  }
  return undefined;
}

/**
 * Resuelve el inquilino de ESTA invocación y lo deja puesto, antes de la
 * primera consulta. Exportada para que se pueda probar sin abrir base: es la
 * mitad síncrona del gancho y es donde vive la precedencia.
 */
export function fijarInquilinoDeLaOrden(actionCommand: Command): InquilinoDeLaSesion {
  const inquilino = fijarInquilinoDeLaSesion(inquilinoPedido(actionCommand), inquilinoDeConfig());

  // UN UUID MAL TECLEADO NO PUEDE SALIR EN SILENCIO. set_config acepta
  // cualquier cadena, RLS no casa con nada y el resultado es un informe VACÍO
  // que se lee como «este despacho no tiene movimientos» (medido:
  // `entity list -t basura` devolvía `"rows": []` y código 0).
  if (inquilino.tenantId && !UUID_DE_INQUILINO.test(inquilino.tenantId)) {
    const source =
      inquilino.origen === 'bandera'
        ? '--tenant'
        : inquilino.origen === 'entorno'
          ? 'MNEMOSINE_TENANT'
          : { key: 'root.tenant.from_config' };
    throw usageError({
      key: 'root.tenant.not_uuid',
      params: { source, tenant: inquilino.tenantId },
      lines: [{ prefix: '  → ', key: 'root.tenant.not_uuid_remedy' }],
    });
  }
  return inquilino;
}

program.hook('preAction', async (thisCommand, actionCommand) => {
  // First, before anything here can throw: whether a failure of this leaf is
  // reported as prose or as the machine envelope (MNE-001-698).
  setErrorOutput(actionCommand.opts());
  const inquilino = fijarInquilinoDeLaOrden(actionCommand);

  // DE DÓNDE SALIÓ EL INQUILINO, dicho cuando importa. El caso peligroso es
  // exactamente el que este tramo repara: se pidió un despacho por bandera y
  // el entorno nombra otro. Antes ganaba el entorno y no se notaba; ahora gana
  // la bandera y se DICE, para que quien lea la cifra sepa de quién es.
  if (inquilino.entornoIgnorado) {
    stderr.write(
      ce.dim(`  ${t('root.tenant.flag_over_env', { tenant: inquilino.tenantId ?? '', ignored: inquilino.entornoIgnorado })}\n`)
    );
  } else if (actionCommand.optsWithGlobals<{ verbose?: boolean }>().verbose) {
    stderr.write(
      ce.dim(
        inquilino.tenantId
          ? `  ${t('root.tenant.in_use', { tenant: inquilino.tenantId, origin: String(inquilino.origen) })}\n`
          : `  ${t('root.tenant.no_context')}\n`
      )
    );
  }

  if (skipsDatabase(actionCommand)) return;
  // The tunnel must be up BEFORE the first query; since the pool is lazy,
  // bringing it up here is enough.
  try {
    const { tunneled, warning } = await initDatabase();
    if (tunneled) stderr.write(ce.dim(`  ${t('root.tunnel_established')}\n`));
    if (warning) stderr.write(ce.dim(`  ⚠ ${warning}\n`));
  } catch (err) {
    if (actionCommand.name() !== 'chat') throw err;
    chatDbInitError = err instanceof Error ? err : new Error(String(err));
  }

  // PEDIR UN DESPACHO QUE NO EXISTE FALLA, no devuelve un informe vacío.
  //
  // SE COMPRUEBA VENGA DE DONDE VENGA, y no sólo de la bandera. El caso
  // realista no es la errata al teclear: es un `.env` que sobrevive a un
  // re-seed o a una restauración y sigue apuntando a un id que ya no existe —y
  // `MNEMOSINE_TENANT` es justo el escalón que el README y `mnemosine init`
  // mandan usar—. Dejar mudo ese escalón es dejar mudo el camino que el
  // producto empuja. Cuesta una lectura por clave primaria sobre una tabla sin
  // RLS, y sólo en los comandos que ya iban a abrir base.
  if (inquilino.tenantId && !chatDbInitError && !SIN_COMPROBAR_INQUILINO.has(actionCommand.name())) {
    const estado = await estadoDelInquilino(inquilino.tenantId);
    // DURO PARA LO QUE SE TECLEÓ, RUIDOSO PARA LO QUE SE HEREDÓ.
    //
    // La bandera es donde vive la ERRATA: se escribió hace un segundo, nadie
    // más la usa, y seguir adelante publicaría un informe vacío por un dedazo.
    // Ahí se falla.
    //
    // `MNEMOSINE_TENANT` y la config son otra cosa: un .env que sobrevive a un
    // re-seed o a una restauración es una CONDICIÓN del despliegue, no un
    // desliz de esta invocación, y convertirla en muerte súbita deja al
    // operador sin poder correr nada —incluidas las lecturas con las que
    // averiguaría qué pasó—. Ahí se avisa, fuerte y por stderr, y se sigue: el
    // informe saldrá vacío, pero saldrá con la razón escrita al lado.
    const duro = inquilino.origen === 'bandera';
    if (estado === 'inexistente') {
      const missing = { key: 'root.tenant.missing', params: { tenant: inquilino.tenantId } } as const;
      if (duro) {
        throw notFound({ ...missing, lines: [{ prefix: '  → ', key: 'root.tenant.missing_remedy' }] });
      }
      const source = inquilino.origen === 'entorno' ? 'MNEMOSINE_TENANT' : 'mnemosine.config.json';
      console.error(ce.yellow(`${t(missing.key, missing.params)} (${t('root.tenant.inherited_from', { source })})`));
    } else if (estado === 'inactivo') {
      const inactive = { key: 'root.tenant.inactive', params: { tenant: inquilino.tenantId } } as const;
      if (duro) throw notFound(inactive);
      console.error(ce.yellow(t(inactive.key, inactive.params)));
    }
  }

  // #326: a write under a role that RLS does not filter says so, once per session.
  if (!chatDbInitError) {
    await noticeRlsBypassOnce(actionCommand, (line) => stderr.write(ce.yellow(line)));
  }
});

describeCommand(program.command('entities').alias('entidades'), 'help.entities.description')
  .addHelpText('after', EJEMPLOS.entities)
  .action(async () => {
    try {
      // R9 deprecation protocol: the old name keeps working and says so on
      // stderr, so stdout stays byte-clean for anything already piping this.
      stderr.write(c.dim(`${t('root.entities.renamed')}\n`));
      const entities = await listEntities();
      if (entities.length === 0) {
        console.log(t(currentTenant() ? 'root.entities.none_active' : 'root.entities.none_visible'));
      } else {
        for (const e of entities) {
          console.log(`${c.bold(e.name)}  ${c.dim(`(${e.tax_id}, ${e.incorporation_country}, ${e.functional_currency})`)}`);
          console.log(c.dim(`  id: ${e.id}`));
        }
      }
      await shutdown(0);
    } catch (err) {
      reportError(err);
      await shutdown(exitCodeFor(err));
    }
  });

const providersCommand = describeCommand(program.command('providers').alias('proveedores'), 'help.providers.description')
  .addHelpText('after', EJEMPLOS.providers)
  .action(async () => {
    try {
      // The readiness answer doctor, status and init give too; no helper runs.
      for (const line of providerLines(c)) console.log(line);
      await shutdown(0);
    } catch (err) {
      reportError(err);
      await shutdown(exitCodeFor(err));
    }
  });

// MNE-001-452 (#645): a shared project file's helper runs only once its person
// approves it here, as `direnv allow`. It never prints the command.
const providersApprove = describeCommand(
  providersCommand.command('approve').alias('aprobar'),
  'help.providers.approve.description'
);
argumentByKey(providersApprove, '<profile>', 'help.providers.approve.argument.profile');
declareRisk(providersApprove, {
  risk: 'escritura',
  agent: false,
  writes: "~/.mnemosine/project-approvals.json, the person's own (never the project file)",
});
providersApprove.addHelpText('after', () => `\n${t('help.providers.approve.footer')}\n`).action(async (name: string) => {
  try {
    for (const line of approveProfileLines(name, c)) console.log(line);
    await shutdown(0);
  } catch (err) {
    reportError(err);
    await shutdown(exitCodeFor(err));
  }
});

const askCommand = describeCommand(program.command('ask').alias('pregunta'), 'help.ask.description');
argumentByKey(askCommand, '<question...>', 'help.ask.argument.question');
optionByKey(askCommand, '-e, --entity <idOrName>', 'help.ask.option.entity');
optionByKey(askCommand, '-p, --provider <name>', 'help.ask.option.provider');
optionByKey(askCommand, '-m, --model <model>', 'help.ask.option.model');
askCommand
  .addHelpText('after', EJEMPLOS.ask)
  .action(async (questionParts: string[], opts: { entity?: string; provider?: string; model?: string }) => {
    try {
      const callbacks = makeCallbacks();
      const { session, ctx } = await buildSession(opts.entity, opts.provider, opts.model, callbacks);
      callbacks.onUsage = (usage) => recordUsageInBackground(ctx, null, usage);
      stderr.write(ce.dim(`[${ctx.entityName} · ${session.label}${hostNote(opts.provider)}]\n\n`));
      await session.runTurn(questionParts.join(' '));
      stdout.write('\n');
      await shutdown(0);
    } catch (err) {
      if (isInterrupt(err)) await shutdown(130);
      reportSessionError(err, opts.provider);
      await shutdown(exitCodeFor(err));
    }
  });

/** The two speakers of the chat transcript, padded to the longer one (`ai> ` in English). */
function speakers(): [string, string] {
  const [you, ai] = [t('root.chat.you'), t('root.chat.ai')];
  const width = Math.max(you.length, ai.length);
  return [you.padEnd(width), ai.padEnd(width)];
}

const chatCommand = describeCommand(program.command('chat', { isDefault: true }), 'help.chat.description');
optionByKey(chatCommand, '-e, --entity <idOrName>', 'help.chat.option.entity');
optionByKey(chatCommand, '-p, --provider <name>', 'help.chat.option.provider');
optionByKey(chatCommand, '-m, --model <model>', 'help.chat.option.model');
optionByKey(chatCommand, '--continue', 'help.chat.option.continue');
optionByKey(chatCommand, '--resume <id>', 'help.chat.option.resume');
optionByKey(chatCommand, '--no-banner', 'help.chat.option.no_banner');
chatCommand
  .addHelpText('after', EJEMPLOS.chat)
  .action(async (opts: {
    entity?: string; provider?: string; model?: string;
    continue?: boolean; resume?: string; banner?: boolean;
  }) => {
    let rl: readline.Interface | undefined;
    try {
      // Lazy rl getter: the session is built before readline is created, but
      // ask_user only runs mid-conversation, when rl already exists.
      const callbacks = makeCallbacks(makeAskUser(() => rl));

      // ─── Durable transcript wiring ───
      // Every completed turn is persisted via onTurnComplete. The transcript
      // is an audit convenience, not a gate: if the store is unavailable
      // (e.g. migration 018 not applied yet), chat keeps working without it.
      let sessionId: string | null = null;
      let recordChain: Promise<void> = Promise.resolve();
      const transcriptOff = (err: unknown) => {
        sessionId = null;
        stderr.write(ce.dim(`${t('root.chat.transcript_off', { reason: err instanceof Error ? err.message : String(err) })}\n`));
      };
      callbacks.onTurnComplete = (record) => {
        // Whoever held the whole session no longer does: another one just answered in it.
        if (!sameRecipient(heldBy, record.answeredBy)) heldBy = null;
        if (!sessionId) return;
        const sid = sessionId;
        // Serialized: seq is MAX+1 per insert, so turns must not interleave.
        recordChain = recordChain.then(() => recordTurn(sid, record)).catch(transcriptOff);
      };

      // Identifies THIS terminal so `--continue` prefers its conversation
      // when several terminals are open on the same entity.
      const terminalKey = process.env.TMUX_PANE || process.env.TERM_SESSION_ID || null;
      // The session to go on with is looked up once the entity is known and
      // before the model session exists, which is born with its turns. What
      // fails here is told below, where the transcript starts: it is not a
      // startup failure to diagnose.
      let heldBy: TurnRecipient | null = null;
      let found: { resumed: ResumedChat | null; failure?: { err: unknown } } = { resumed: null };
      const earlierTurns = async (ctx: AgentContext): Promise<ResumedChat | null> => {
        found = await findResumedChat(ctx, opts, terminalKey)
          .then((resumed) => ({ resumed }), (err: unknown) => ({ resumed: null, failure: { err } }));
        heldBy = found.resumed?.heldBy ?? null;
        return found.resumed;
      };
      // SECURITY: the resumed session stays apart from here on: after /new, or when it could not be
      // announced. It outlives the model session, which `/provider` replaces (MNE-001-392).
      let setApart = false;
      const startOver = (): void => {
        setApart = true;
        session.reset();
      };
      /**
       * The session `/provider` opens. Nothing of the resumed one was announced to
       * it: it finds those turns only if every one of them was already its own.
       */
      const openOn = async (profile: ResolvedProfile): Promise<LlmSession> => {
        const resumed = found.resumed?.session.id;
        if (!resumed) return createLlmSession(profile, ctx, callbacks);
        const opened: LlmSession = await createLlmSession(profile, ctx, callbacks, {
          withheldSession: () => (setApart || !sameRecipient(heldBy, opened.recipient) ? resumed : undefined),
        });
        return opened;
      };

      // ─── State-aware startup ───
      // Try the normal startup first: when it works, no diagnosis runs and
      // the happy path pays nothing. Only on failure (or a stashed
      // preAction DB error) does detectSetupState classify the machine.
      let seedMessage: string | undefined;
      let built: Awaited<ReturnType<typeof buildSession>>;
      try {
        if (chatDbInitError) throw chatDbInitError;
        built = await buildSession(opts.entity, opts.provider, opts.model, callbacks, earlierTurns);
      } catch (startupErr) {
        const state = await detectSetupState({ provider: opts.provider });
        // Ready but startup still failed → a genuine runtime/user error
        // (e.g. a bad --entity): keep today's error reporting.
        if (state.state === 'ready') throw startupErr;
        if (state.state === 'broken') {
          // Repair mode: name the problem, print the fix, change nothing.
          // FAILURE y no un código fino a propósito: `state.broken` agrupa
          // causas de máquina (no hay base, no hay credencial de modelo, las
          // migraciones no han corrido) que no comparten remedio ni familia.
          // Inventarles un 2 o un 5 sería mentir con más precisión.
          renderBrokenFlow(state);
          return shutdown(ExitCode.FAILURE);
        }
        // Fresh machine → inline rescue. A pipe cannot answer a wizard:
        // point at init and exit instead of hanging.
        if (!stdin.isTTY || !stdout.isTTY) {
          stderr.write(`${t('root.chat.not_configured')}\n`);
          // Misma razón: la máquina está sin configurar, que es un fallo
          // genérico del entorno y no un error de uso del que invoca.
          return shutdown(ExitCode.FAILURE);
        }
        const rescue = await runFreshRescue(state);
        if (rescue === 'declined' || !rescue.completed) {
          console.log(c.dim(t('root.chat.setup_anytime')));
          return shutdown(0);
        }
        if (!rescue.offerChat) return shutdown(0);
        seedMessage = rescue.seedMessage;
        // The wizard just proved the system live: retry the normal startup
        // (preAction's initDatabase may have failed before the wizard ran).
        chatDbInitError = null;
        await initDatabase();
        built = await buildSession(opts.entity, opts.provider, opts.model, callbacks, earlierTurns);
      }
      const ctx = built.ctx;
      let session = built.session;
      // The profile the session runs on, for the credential hint (MNE-001-444).
      let currentProvider = opts.provider;

      // Usage accounting is fire-and-forget: it must never block or fail a
      // turn. sessionId is read at call time so rows attach to the session
      // once the transcript is up (null rows are still valid ledger rows).
      callbacks.onUsage = (usage) => recordUsageInBackground(ctx, sessionId, usage);

      // Informative banner on a healthy interactive start; the compact
      // two-line header everywhere else (non-TTY, --no-banner, env opt-out).
      if (shouldShowBanner(opts, process.env, stdout.isTTY === true)) {
        const info: BannerInfo = {
          version: CLI_VERSION,
          entityName: ctx.entityName,
          taxId: ctx.taxId,
          providerLabel: `${session.label}${hostNote(opts.provider)}`,
          language: sessionLanguage(ctx),
          pending: await fetchPendingCounts(ctx.entityId),
        };
        for (const line of renderBanner(info, stdout.columns || 80, c)) console.log(line);
      } else {
        console.log(c.bold('\nmnemosine') + c.dim(` · ${ctx.entityName} (${ctx.taxId}) · ${ctx.currency} · ${session.label}${hostNote(opts.provider)}`));
      }
      console.log(c.dim(`${t('root.chat.commands')}\n`));

      try {
        const { resumed, failure } = found;
        if (failure) throw failure.err;
        if (opts.continue && !resumed) console.log(c.dim(`${t('root.chat.no_previous')}\n`));
        if (resumed) {
          const { session: row, when, transcript, historial } = resumed;
          // A conversation goes on with the person's words, not with a scripted first message.
          seedMessage = undefined;
          sessionId = row.id;
          console.log(c.dim(t('root.chat.resuming', { id: row.id })));
          console.log(c.dim(`  ${t('root.chat.last_active', { title: row.title ?? `${row.provider} · ${row.model}`, when })}`));
          // A reminder for the person: the model was given more than this, the
          // newest whole turns that fit its window (session-history.ts).
          const [you, ai] = speakers();
          const tail = transcript
            .filter((m) => m.role === 'user' || m.role === 'assistant')
            .slice(-6); // last 3 exchanges
          for (const m of tail) {
            const label = m.role === 'user' ? c.cyan(you) : c.bold(ai);
            const text = m.content.length > 200 ? m.content.slice(0, 200) + '…' : m.content;
            console.log(`${label} ${text}`);
          }
          if (tail.length > 0) {
            console.log(c.dim(`${t('root.chat.reminder')}\n`));
          }
          // SECURITY: said before anything is sent: the person may leave, or type
          // /new.
          const notice = historial && resumedNotice(
            { ...resumed, session: { name: row.provider, model: row.model } }, requestedRecipient(session, opts.provider, opts.model)
          );
          if (notice) console.log(c.yellow(`${notice}\n`));
        }
        if (!sessionId) {
          const profile = requestedRecipient(session, opts.provider, opts.model);
          sessionId = await createSession(ctx, {
            provider: profile.provider,
            model: profile.model,
            terminalKey,
          });
        }
      } catch (err) {
        // --resume with a bad id is a user error: fail loudly instead of
        // silently opening an unrecorded chat.
        if (opts.resume) throw err;
        // SECURITY: the notice above may not have been printed: nothing goes out unannounced.
        startOver();
        transcriptOff(err);
      }

      rl = readline.createInterface({ input: stdin, output: stdout });

      // readline owns the TTY in raw mode, so process-level SIGINT never
      // fires here: handle Ctrl+C via the interface itself and abort any
      // in-flight agent turn (up to 25 API iterations) before exiting.
      const ac = new AbortController();
      rl.on('SIGINT', () => {
        ac.abort();
        stdout.write(c.dim(`\n${t('root.chat.interrupted')}\n`));
        rl?.close();
        // Flush the transcript chain (read at flush time, so the latest
        // chained promise is awaited) before closing the pool — otherwise
        // the just-completed turn's rows are lost or half-written. Bounded
        // at 2s, mirroring the closeDatabase cap, so a hung DB cannot make
        // Ctrl+C appear dead.
        void Promise.race([
          recordChain.catch(() => undefined),
          new Promise<void>((resolve) => {
            setTimeout(resolve, 2000).unref();
          }),
        ]).then(() => shutdown(130));
      });

      // Scripted first message from the init wizard ("hatch"): announced,
      // rendered like a typed line, and recorded in the transcript like any
      // other turn — the conversation starts moving without a blank prompt.
      if (seedMessage) {
        console.log(c.dim(t('root.chat.seed', { message: seedMessage })));
        stdout.write(c.cyan(`${speakers()[0]} `) + seedMessage + '\n\n');
        try {
          await runChatTurn(session, seedMessage, ac.signal);
        } catch (err) {
          if (isInterrupt(err)) return;
          reportSessionError(err, currentProvider);
        }
        stdout.write('\n\n');
      }

      for (;;) {
        const answer = await ask(rl, c.cyan(`${speakers()[0]} `));
        if (answer === null) break; // stdin EOF or interface closed
        const line = answer.trim();
        if (!line) continue;

        if (line === '/exit' || line === '/quit' || line === '/salir') break;
        if (line === '/new' || line === '/nueva') {
          startOver();
          console.log(c.dim(`${t('root.chat.restarted')}\n`));
          continue;
        }
        if (
          line === '/provider' || line.startsWith('/provider ') ||
          line === '/proveedor' || line.startsWith('/proveedor ')
        ) {
          const target = line
            .slice(line.startsWith('/provider') ? '/provider'.length : '/proveedor'.length)
            .trim();
          if (!target) {
            const { profiles, defaultName } = listProfiles();
            console.log(c.dim(t('root.chat.current_provider', { label: session.label, profiles: Object.keys(profiles).join(', '), default: defaultName })));
            continue;
          }
          try {
            // Hot-swap: new session — history is not portable across
            // different provider formats. The startup --model is NOT
            // propagated: it was an override for the initial profile.
            // A profile with no credential is not switched to: the current
            // session stays, and the answer says what is missing (MNE-001-444).
            const swap = await switchProvider(target, {
              currentLabel: session.label,
              open: openOn,
            });
            if (!swap.switched) {
              console.log(c.yellow(swap.message) + '\n');
              continue;
            }
            session = swap.session;
            currentProvider = target;
            console.log(c.dim(`${t('provider.switch.done', { label: session.label, credential: swap.credential })}\n`));
          } catch (err) {
            reportError(err);
          }
          continue;
        }
        if (
          line === '/pending' || line.startsWith('/pending ') ||
          line === '/pendientes' || line.startsWith('/pendientes ')
        ) {
          // Same view as `mnemosine pending`, without leaving the chat.
          try {
            const verbose = line.includes('-v') || line.includes('--verbose');
            console.log('');
            for (const l of await renderAll(ctx, c, { verbose })) console.log(l);
          } catch (err) {
            reportError(err);
          }
          stdout.write('\n');
          continue;
        }
        if (line === '/compact') {
          // Live compaction of the model's in-flight view; the Postgres
          // transcript keeps every message either way.
          try {
            const result = await session.compact?.();
            console.log(c.dim(`${result
              ? t('root.chat.compacted', { dropped: result.droppedMessages, dropTokens: result.dropTokens, keepTokens: result.keepTokens })
              : t('root.chat.nothing_to_compact')}\n`));
          } catch (err) {
            reportError(err);
          }
          continue;
        }
        if (line === '/help' || line === '/ayuda') {
          const help = t('root.chat.help').split('\n');
          help.forEach((l, i) => console.log(c.dim(i === help.length - 1 ? `${l}\n` : l)));
          continue;
        }

        stdout.write('\n');
        try {
          await runChatTurn(session, line, ac.signal);
        } catch (err) {
          if (isInterrupt(err)) return;
          // SECURITY: not a failure to report but the notice again, for who it is now, and the prompt with it.
          if (err instanceof RecipientChangedError) {
            console.log(c.yellow(t('root.chat.recipient_changed', { now: recipientLabel(err.to) })));
          } else reportSessionError(err, currentProvider);
        }
        stdout.write('\n\n');
      }

      rl.close();
      // Flush the transcript writes of the last turn before closing the pool.
      await recordChain.catch(() => undefined);
      console.log(c.dim(t('root.chat.goodbye')));
      // Exit receipt: the conversation is resumable, say so on the way out.
      if (sessionId && stdout.isTTY) {
        console.log(c.dim(t('root.chat.resume_hint')));
      }
      await shutdown(0);
    } catch (err) {
      rl?.close();
      if (isInterrupt(err)) await shutdown(130);
      reportSessionError(err, opts.provider);
      await shutdown(exitCodeFor(err));
    }
  });

const sessionsCommand = describeCommand(program.command('sessions').alias('sesiones'), 'help.sessions.description');
optionByKey(sessionsCommand, '-e, --entity <idOrName>', 'help.sessions.option.entity');
optionByKey(sessionsCommand, '-n, --limit <n>', 'help.sessions.option.limit', {
  parser: (v: string) => {
    const n = parseInt(v, 10);
    if (!Number.isFinite(n)) throw new InvalidArgumentError('Expected a number.');
    return n;
  },
  defaultValue: 20,
});
sessionsCommand
  .addHelpText('after', EJEMPLOS.sessions)
  .action(async (opts: { entity?: string; limit?: number }) => {
    try {
      const ctx = await resolveEntity(opts.entity);
      const sessions = await listSessions(ctx, opts.limit);
      if (sessions.length === 0) {
        console.log(t('root.sessions.none'));
      } else {
        const zone = await zoneFor(ctx);
        for (const s of sessions) {
          const when = s.last_active_at instanceof Date
            ? calendarDateTimeIn(zone, s.last_active_at)
            : String(s.last_active_at);
          console.log(
            `${c.bold(s.title ?? t('root.sessions.untitled'))}  ` +
              c.dim(t('root.sessions.meta', { when, provider: s.provider, model: s.model, count: s.message_count }))
          );
          console.log(c.dim(`  id: ${s.id}`));
        }
      }
      await shutdown(0);
    } catch (err) {
      reportError(err);
      await shutdown(exitCodeFor(err));
    }
  });

function renderDraft(draft: DraftRow, index: number, total: number): void {
  console.log(c.bold(`\n─── ${t('root.review.card.heading', { index: index + 1, total })} ───`));
  console.log(draftCard(draft, c));
}

const draftsCommand = describeCommand(program.command('drafts').alias('borradores'), 'help.drafts.description');
optionByKey(draftsCommand, '-e, --entity <idOrName>', 'help.drafts.option.entity');
optionByKey(draftsCommand, '-s, --status <status>', 'help.drafts.option.status');
draftsCommand
  .addHelpText('after', EJEMPLOS.drafts)
  .action(async (opts: { entity?: string; status?: 'pending_review' | 'approved' | 'rejected' }) => {
    try {
      const ctx = await resolveEntity(opts.entity);
      const drafts = await listDrafts(ctx, opts.status);
      if (drafts.length === 0) {
        console.log(opts.status ? t('root.drafts.none_with_status', { status: opts.status }) : t('root.drafts.none'));
      } else {
        for (const d of printable(drafts)) {
          const tag = d.status === 'pending_review' ? '⏳' : d.status === 'approved' ? '✔' : '✘';
          console.log(
            `${tag} ${c.bold(d.payload.entry_date)}  ${d.payload.description}  ` +
              c.dim(t('root.drafts.meta', { lines: d.payload.lines.length, confidence: String(d.ai_confidence), status: d.status, id: d.id }))
          );
        }
      }
      await shutdown(0);
    } catch (err) {
      reportError(err);
      await shutdown(exitCodeFor(err));
    }
  });

// ============================================================
// LA GRAMÁTICA DEL MENÚ DE REVISIÓN
//
// El prompt ofrecía «[a]pprove / [r]eject / [s]kip / [q]uit» y CUALQUIER otra
// tecla saltaba el borrador sin imprimir nada. Dos defectos en el mismo sitio:
//
//  · «s» es lo que un contador que trabaja en español teclea creyendo que
//    dice «sí». Creía haber aprobado y había saltado — y la tecla más
//    ambigua del menú era justo la que se tragaba la respuesta en silencio.
//  · Una respuesta no reconocida DECIDÍA (saltaba) en vez de repreguntar,
//    que es lo contrario de lo que aprendió el kernel de confirmación: lo
//    que no se entiende se vuelve a preguntar, nunca se interpreta.
//
// Este menú no es una pregunta de sí/no, así que ninguna respuesta del
// vocabulario de confirmación se interpreta como tecla: se nombra la
// ambigüedad —en los dos idiomas, porque en uno «s» es sí y en el otro es
// saltar, y son resultados opuestos— y se enseñan las teclas. Pasar al
// siguiente es ENTER, que no colisiona con ningún idioma.
//
// El «¿es un sí?» sale del kernel (esAfirmativa), no de un predicado nuevo:
// aquí se usa para RECHAZAR la respuesta, no para consentir nada.
// ============================================================

/** Lo que el revisor pidió, o la razón por la que no se entendió. */
type ReviewChoice =
  | { kind: 'approve' | 'edit' | 'reject' | 'next' | 'quit' }
  | { kind: 'unclear'; message: string };

const REVIEW_KEYS: Array<{ kind: 'approve' | 'edit' | 'reject' | 'next' | 'quit'; words: string[] }> = [
  { kind: 'approve', words: ['a', 'approve', 'aprobar'] },
  { kind: 'edit', words: ['e', 'edit', 'editar', 'corregir'] },
  { kind: 'reject', words: ['r', 'reject', 'rechazar'] },
  { kind: 'next', words: ['skip', 'saltar', 'siguiente', 'next'] },
  { kind: 'quit', words: ['q', 'quit', 'exit', 'salir'] },
];

function reviewMenuChoice(raw: string): ReviewChoice {
  const dicho = raw.trim();
  const pressed = dicho
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  if (pressed === '') return { kind: 'next' }; // ENTER: pasa al siguiente, sin tocar nada
  for (const { kind, words } of REVIEW_KEYS) {
    if (words.includes(pressed)) return { kind };
  }
  if (esAfirmativa(pressed)) return { kind: 'unclear', message: t('root.review.menu_yes', { said: dicho }) };
  return { kind: 'unclear', message: t('root.review.menu_unclear', { said: dicho }) };
}

/**
 * Pregunta el menú y concede UNA repregunta a lo que no se entendió. El tope
 * es deliberado, igual que en confirmarConReintento: un prompt que insiste sin
 * límite contra una stdin que repite basura es un ciclo infinito en un cron.
 * Agotada la repregunta NO decide nada — devuelve el «no entendí» para que
 * quien llama lo DIGA y deje el borrador intacto. Null es EOF.
 */
async function askReviewMenu(
  preguntar: (prompt: string) => Promise<string | null>
): Promise<ReviewChoice | null> {
  let ultimo: ReviewChoice = { kind: 'unclear', message: '' };
  for (let intento = 0; intento < 2; intento++) {
    const raw = await preguntar(c.cyan(`\n${t('root.review.menu')} > `));
    if (raw === null) return null;
    const choice = reviewMenuChoice(raw);
    if (choice.kind !== 'unclear') return choice;
    console.log(ce.dim(choice.message));
    ultimo = choice;
  }
  return ultimo;
}

/** Palabras que abren la edición de la descripción del asiento. */
const DESC_WORDS = ['d', 'desc', 'description', 'descripcion'];

/** Cómo se lee una línea mientras se corrige. */
function editorLine(l: { account_code?: string; debit?: number; credit?: number }): string {
  // The side word padded to the longer of the two, plus one: `debit  ` and `credit ` in English.
  const [debit, credit] = [t('root.review.column.debit'), t('root.review.column.credit')];
  const width = Math.max(debit.length, credit.length) + 1;
  const side =
    typeof l.debit === 'number'
      ? `${debit.padEnd(width)}${l.debit.toFixed(2)}`
      : typeof l.credit === 'number'
        ? `${credit.padEnd(width)}${l.credit.toFixed(2)}`
        : t('root.review.editor.no_amount');
  return `${String(l.account_code ?? '??').padEnd(10)} ${side}`;
}

/**
 * CORREGIR ANTES DE APROBAR.
 *
 * Guiado, sin gramática que memorizar: se elige una línea (o «d» para la
 * descripción) y se contesta lo nuevo; en blanco se conserva lo que había.
 * Trabaja sobre una COPIA — el borrador de la cola no se toca, porque el
 * original es lo que el modelo propuso y de ahí sale el diff.
 *
 * EOF aborta la corrección entera: una stdin que se cierra a media edición no
 * puede acabar en una aprobación a medias.
 */
async function editDraftPayload(
  preguntar: (prompt: string) => Promise<string | null>,
  original: DraftPayload
): Promise<{ abort: true } | { abort: false; payload: DraftPayload }> {
  const edited: DraftPayload = {
    ...original,
    lines: (Array.isArray(original.lines) ? original.lines : []).map((l) => ({ ...l })),
  };
  let sinEntender = 0;
  for (;;) {
    console.log(c.dim(`  ${t('root.review.card.description')} ${terminalText(edited.description)}`));
    edited.lines.forEach((l, i) => console.log(c.dim(`  ${i + 1}) ${editorLine(l)}`)));

    const raw = await preguntar(
      c.cyan(`${t('root.review.editor.which_line', { count: edited.lines.length })} > `)
    );
    if (raw === null) return { abort: true };
    const resp = raw.trim().toLowerCase();
    if (resp === '') return { abort: false, payload: edited };

    if (DESC_WORDS.includes(resp)) {
      const nueva = await preguntar(c.cyan(`${t('root.review.editor.new_description', { current: terminalText(edited.description) })} > `));
      if (nueva === null) return { abort: true };
      if (nueva.trim() !== '') edited.description = nueva.trim();
      sinEntender = 0;
      continue;
    }

    const n = /^\d+$/.test(resp) ? parseInt(resp, 10) : NaN;
    if (!Number.isInteger(n) || n < 1 || n > edited.lines.length) {
      if (++sinEntender >= 2) {
        console.log(ce.dim(t('root.review.editor.gave_up')));
        return { abort: false, payload: edited };
      }
      console.log(ce.dim(t('root.review.editor.unclear', { said: raw.trim(), count: edited.lines.length })));
      continue;
    }
    sinEntender = 0;

    const line = edited.lines[n - 1];
    const code = await preguntar(
      c.cyan(`${t('root.review.editor.account', { n, current: line.account_code ?? '' })} > `)
    );
    if (code === null) return { abort: true };
    if (code.trim() !== '') line.account_code = code.trim();

    const esDebito = typeof line.debit === 'number';
    const actual = esDebito ? line.debit : line.credit;
    const monto = await preguntar(
      c.cyan(`${t('root.review.editor.amount', {
        n, side: t(esDebito ? 'root.review.column.debit' : 'root.review.column.credit'),
        current: typeof actual === 'number' ? actual.toFixed(2) : '—',
      })} > `)
    );
    if (monto === null) return { abort: true };
    if (monto.trim() !== '') {
      const v = Number(monto.trim());
      if (!Number.isFinite(v) || v <= 0) {
        // No se inventa un importe: se dice y se conserva el que había. El
        // cuadre lo vuelve a juzgar el motor al aprobar, no este prompt.
        console.log(ce.dim(t('root.review.editor.not_positive', { said: monto.trim(), n })));
      } else if (esDebito) {
        line.debit = v;
      } else {
        line.credit = v;
      }
    }
  }
}

/**
 * TRAS UN RECHAZO, OFRECER SEMBRAR EL PRECEDENTE.
 *
 * El motivo del rechazo ya se escribía en ai_drafts.review_notes, y esa
 * columna no la lee nadie que enseñe: el digest que entra al prompt de cada
 * sesión sale SÓLO de ai_questions. Catorce rechazos con motivo escrito no
 * llegaban a ningún sitio, y el contador rechazaba el mismo error catorce
 * veces y concluía, con razón, que el agente no aprende.
 *
 * Lo que esto NO hace es sembrar solo. Enseña el precedente que se sembraría,
 * pregunta, y sólo un sí explícito llama a teachMemory —la MISMA vía humana
 * que usa `mnemosine memory teach`, reutilizada, no duplicada— atribuido al
 * revisor que lo dijo. El default del [y/N] es no, y un EOF también lo es.
 */
async function offerToSeedPrecedent(
  preguntar: (prompt: string) => Promise<string | null>,
  ctx: AgentContext,
  reviewer: { email: string },
  draft: DraftRow,
  reason: string
): Promise<boolean> {
  const propuesta = rejectionPrecedent(draft, reason);
  console.log(c.dim(`  ${t('root.review.seed.offer')}`));
  console.log(c.dim(`    ${t('root.review.seed.when', { rule: terminalText(propuesta.rule) })}`));
  console.log(c.dim(`    ${t('root.review.seed.then', { criterion: propuesta.criterion })}`));
  const veredicto = await confirmarConReintento(preguntar, c.cyan(yesNoPrompt(`  ${t('root.review.seed.ask')}`)));
  if (!veredicto.si) {
    console.log(c.dim(`  ${t('root.review.seed.declined')}`));
    return false;
  }
  try {
    const id = await teachMemory(ctx, {
      rule: propuesta.rule,
      criterion: propuesta.criterion,
      taughtBy: reviewer.email,
    });
    console.log(`  ✔ ${t('root.review.seed.done', { email: reviewer.email })}`);
    console.log(c.dim(`    id: ${id}`));
    return true;
  } catch (err) {
    reportError(err);
    console.log(c.dim(`  ${t('root.review.seed.failed')}`));
    return false;
  }
}

const review = describeCommand(program.command('review').alias('revisar'), 'help.review.description');
optionByKey(review, '-e, --entity <idOrName>', 'help.review.option.entity');
optionByKey(review, '-u, --user <email>', 'help.review.option.user');
review.addHelpText('after', EJEMPLOS.review);
// Aprobar POSTEA al mayor: irreversible, declarado junto a su registro (S0.6;
// antes vivía en la tabla de retrofit). El kernel añade --dry-run, --yes e
// --idempotency-key y le niega el comando al agente.
declareRisk(review, {
  risk: 'irreversible',
  llave: { innecesaria: 'each approval is bound to the reviewed content (its hash), and the state of the draft refuses a repeat' },
  agent: false,
  writes:
    'journal_entries + journal_entry_lines POSTED when a draft is approved; ' +
    'bills + bill_lines + pre_registrations when the draft comes from a received CFDI (#318); ' +
    'vendors when the reviewer answers yes to registering the issuer (proveedor_desconocido_al_aprobar = preguntar); ' +
    'ai_questions when seeding a precedent the reviewer confirmed after a rejection',
});
review.action(async (opts: { entity?: string; user?: string; yes?: boolean; idempotencyKey?: string }) => {
    let rl: readline.Interface | undefined;
    try {
      const ctx = await resolveEntity(opts.entity);
      const { dryRun } = gateMutation(review, opts);
      const pending = await listDrafts(ctx, 'pending_review');

      if (pending.length === 0) {
        console.log(t('root.review.none_pending'));
        await shutdown(0);
      }

      if (dryRun) {
        // La marcha seca muestra la cola completa sin abrir el prompt: lo que
        // se vería, sin poder aprobar nada.
        pending.forEach((d, i) => renderDraft(d, i, pending.length));
        console.log(c.dim(`\n${t('root.review.dry_run', { count: pending.length })}`));
        await shutdown(0);
      }
      if (opts.idempotencyKey) {
        stderr.write(`  ${t('root.review.idempotency_ignored')}\n`);
      }

      const reviewer = await resolveReviewer(ctx.tenantId, opts.user);

      console.log(
        c.bold('\nmnemosine review') +
          c.dim(` · ${t('root.review.header', { entity: ctx.entityName, count: pending.length, email: reviewer.email })}`)
      );

      rl = readline.createInterface({ input: stdin, output: stdout });
      rl.on('SIGINT', () => {
        stdout.write(c.dim(`\n${t('root.chat.interrupted')}\n`));
        rl?.close();
        void shutdown(130);
      });

      const preguntar = (prompt: string): Promise<string | null> => ask(rl!, prompt);

      let approved = 0;
      let corrected = 0;
      let rejected = 0;
      let seeded = 0;
      for (let i = 0; i < pending.length; i++) {
        renderDraft(pending[i], i, pending.length);
        const choice = await askReviewMenu(preguntar);
        if (choice === null) break; // stdin EOF: stop cleanly instead of hanging
        if (choice.kind === 'quit') break;
        if (choice.kind === 'unclear') {
          // Antes esto no imprimía NADA: el borrador se saltaba en silencio.
          console.log(c.dim(t('root.review.unclear_next')));
          continue;
        }
        if (choice.kind === 'next') {
          console.log(c.dim(t('root.review.skipped')));
          continue;
        }

        // El hash de lo que el revisor VIO. Ata la aprobación —corregida o
        // no— a ese contenido exacto: si el payload cambia en medio, aborta.
        const baseHash = canonicalDraftHash(pending[i].payload, pending[i].origin);

        if (choice.kind === 'approve' || choice.kind === 'edit') {
          let correction: DraftCorrection | undefined;
          if (choice.kind === 'edit') {
            const edit = await editDraftPayload(preguntar, pending[i].payload);
            if (edit.abort) break; // EOF a media corrección: no se aprueba nada
            const diff = diffDraftPayloads(pending[i].payload, edit.payload);
            if (diff.length === 0) {
              console.log(c.dim(t('root.review.edit.unchanged')));
            } else {
              console.log(c.bold(`\n${t('root.review.edit.diff')}`));
              for (const d of diff) console.log(`  ${d}`);
              // El servicio recalcula approved_content_hash sobre ESTA
              // versión: la columna tiene que decir lo que el humano aprobó.
              correction = { payload: edit.payload, basedOnHash: baseHash };
            }
            // EL HUMANO DISPONE: corregir no aprueba. La aprobación se pide
            // aparte, con la gramática única de confirmación del kernel.
            const veredicto = await confirmarConReintento(
              preguntar,
              c.cyan(yesNoPrompt(t('root.review.edit.approve')))
            );
            if (!veredicto.si) {
              console.log(c.dim(t('root.review.edit.not_approved')));
              continue;
            }
          }
          const runApproval = (newVendor?: NewVendorConsent) =>
            approveDraft(ctx, pending[i].id, reviewer, undefined, baseHash, correction, newVendor);
          try {
            let posted: Awaited<ReturnType<typeof approveDraft>>;
            try {
              posted = await runApproval();
            } catch (err) {
              // #318 · proveedor_desconocido_al_aprobar = preguntar: the refused
              // approval may be retried with the reviewer's yes to THIS RFC,
              // and then vendor, bill and entry commit in one transaction.
              // Without a terminal nobody can answer, so it stays a refusal.
              const vendor = vendorToRegister(err);
              if (!vendor || !stdin.isTTY) throw err;
              const answer = await confirmarConReintento(
                preguntar, c.cyan(yesNoPrompt(t('review.vendor.register_prompt', { name: vendor.name, rfc: vendor.rfc })))
              );
              if (!answer.si) {
                console.log(c.dim(t('review.vendor.not_registered')));
                throw err; // «N» is exactly 'rechazar': the same refusal
              }
              posted = await runApproval({ taxId: vendor.rfc });
            }
            approved++;
            if (correction) corrected++;
            console.log(`✔ ${t('root.review.posted', { entry: c.bold(posted.entryNumber) })}`);
          } catch (err) {
            if (err instanceof DraftValidationError) {
              console.log(ce.red(t('root.review.invalid')));
              for (const e of err.errors) console.log(ce.red(`  - ${terminalLines(e)}`));
              console.log(c.dim(t('root.review.invalid_stays')));
            } else {
              reportError(err);
            }
          }
          continue;
        }

        const decision = rejectionReasonFrom(await preguntar(c.cyan(`${t('root.review.reject.reason')} `)));
        // EOF at the reason prompt aborts the rejection: leave the draft
        // pending and stop the queue cleanly, never confirm silently.
        if (decision.abort) break;
        try {
          await rejectDraft(ctx, pending[i].id, reviewer, decision.reason);
          rejected++;
          console.log(`✘ ${t('root.review.reject.done')}`);
        } catch (err) {
          // e.g. another session already reviewed it — keep the queue going
          reportError(err);
          console.log(c.dim(t('root.review.reject.failed')));
          continue;
        }
        // Un rechazo con motivo escrito y nadie que lo lea era el agente que
        // no aprende. Se OFRECE; siembra sólo si el humano lo confirma.
        if (await offerToSeedPrecedent(preguntar, ctx, reviewer, pending[i], decision.reason)) {
          seeded++;
        }
      }

      rl.close();
      console.log(c.dim(`\n${t('root.review.done', { approved, corrected, rejected, seeded })}`));
      await shutdown(0);
    } catch (err) {
      rl?.close();
      if (isInterrupt(err)) await shutdown(130);
      reportError(err);
      await shutdown(exitCodeFor(err));
    }
  });

const ingest = describeCommand(
  program.command('ingest').alias('ingesta'),
  'help.ingest.description'
).addHelpText('after', EJEMPLOS.ingest);
optionByKey(ingest, '-e, --entity <idOrName>', 'help.ingest.option.entity');
optionByKey(ingest, '-p, --provider <name>', 'help.ingest.option.provider');
optionByKey(ingest, '-m, --model <model>', 'help.ingest.option.model');
optionByKey(ingest, '-u, --user <email>', 'help.ingest.option.user');
// The positive flag first: Commander then gives autoPost no default, and the panel decides.
optionByKey(ingest, '--auto-post', 'help.ingest.option.auto_post');
optionByKey(ingest, '--no-auto-post', 'help.ingest.option.no_auto_post');
optionByKey(ingest, '--min-confidence <n>', 'help.ingest.option.min_confidence', { parser: parseFloat });
optionByKey(ingest, '--max-amount <n>', 'help.ingest.option.max_amount', { parser: parseFloat });
optionByKey(ingest, '--retry', 'help.ingest.option.retry');
// MNE-001-096 (#312): the SAT census enters through the same leaf.
argumentByKey(ingest, '<files...>', 'help.ingest.argument.files');
optionByKey(ingest, '--kind <kind>', 'help.ingest.option.kind', { defaultValue: 'xml', parser: parseKind });
// Irreversible por su camino más grave (el auto-posteo), declarado junto a su
// registro (S0.6). El plan de cierre proponía partirlo por bandera, pero S0.3
// lo dejó atrás: el auto-posteo no lo decide una bandera sino el panel del
// despacho. Desde A7 la relación entre capas es una ASIMETRÍA y no un orden:
// `--no-auto-post` apaga siempre (apagar es local), y `--auto-post` sólo
// confirma lo que el panel ya autorizó — encender rodearía la compuerta de
// evidencia, que es lo único que separa «medimos» de «posteamos».
declareRisk(ingest, {
  risk: 'irreversible',
  llave: { innecesaria: 'each CFDI deduplicates by its own UUID and hash' },
  agent: false,
  writes:
    'xml_documents, pre_registrations, bills; with auto-post, POSTED entries; ' +
    'with --kind zip|metadata, sat_cfdi_census and sat_census_loads',
});
ingest.action(async (files: string[], opts: {
    entity?: string; provider?: string; model?: string; user?: string;
    autoPost?: boolean; minConfidence?: number; maxAmount?: number;
    yes?: boolean; idempotencyKey?: string; retry?: boolean; kind: IngestKind;
  }) => {
    try {
      const kind = opts.kind;
      refuseIngestionFlags(kind, opts);
      const ctx = await resolveEntity(opts.entity);
      // El panel entra en la precedencia (bandera > archivo > política >
      // omisión): antes las dos claves de auto-posteo del panel no las leía
      // nadie y el json local gobernaba solo, sin bitácora — el despacho las
      // contestaba y no cambiaba nada.
      const thresholds = await resolverUmbralesConPanel(
        {
          autoPost: opts.autoPost,
          minConfidence: opts.minConfidence,
          maxAmount: opts.maxAmount,
        },
        ctx
      );
      // A7: lo que la capa local pidió y el panel no autoriza no desaparece en
      // silencio. Sin esto, un operador con `"auto_post": true` en su json
      // creería que su corrida auto-postea y no entendería por qué no pasa
      // nada — o peor, creería que el sistema le falla.
      if (thresholds.encendidoIgnorado) {
        console.error(autoPostIgnoredWarning(c));
      }
      const loosened = thresholdsNotCountedWarning(c, thresholds);
      if (loosened) console.error(loosened);
      const { dryRun } = gateMutation(ingest, opts);
      let censusInvalid = 0;
      let censusReviewer: Awaited<ReturnType<typeof resolveReviewer>> | undefined;
      if (kind !== 'xml') {
        // MNE-001-096: the census is loaded first; a ZIP's XML then goes on
        // through the regular ingestion below, as if passed one by one.
        if (!dryRun) censusReviewer = await resolveReviewer(ctx.tenantId, opts.user);
        const census = await runCensus({
          kind, files, scope: entityScope(ctx.tenantId, ctx.entityId), entityRfc: ctx.taxId, dryRun,
          loadedBy: censusReviewer?.userId ?? null,
        });
        if (kind === 'metadata' || census.xmlFiles.length === 0) {
          await shutdown(census.reading.invalid.length > 0 ? 1 : 0);
        }
        files = census.xmlFiles;
        censusInvalid = census.reading.invalid.length;
      }

      if (dryRun) {
        // La capa determinista, sin escribir NADA y sin llamar a nadie: ni
        // xml_documents, ni el validador del SAT, ni el modelo. Se dice lo
        // que no se calculó: las reglas del despacho, la clasificación IA y
        // el plan de asiento se deciden en la corrida real.
        const preview = await previewCfdiFiles({ files, thresholds, entityId: ctx.entityId });
        const icon: Record<string, string> = {
          would_process: '·', duplicate: '↩', invalid: '✘', error: '✘',
        };
        console.log(c.bold('\nmnemosine ingest --dry-run') + c.dim(` · ${ctx.entityName} · ${t('root.ingest.files', { count: files.length })}`));
        for (const r of preview) {
          console.log(
            `${icon[r.verdict] ?? '·'} ${r.file}  ${c.dim(
              `${r.verdict}${r.direction ? ` · ${r.direction}` : ''}${r.tipo ? ` · ${t('root.ingest.cfdi_type', { type: r.tipo })}` : ''}${r.total ? ` · ${r.total}` : ''}` +
                `${r.route ? ` · ${r.route}` : ''}${r.detail ? ` · ${r.detail}` : ''}`
            )}`
          );
        }
        console.log(c.dim(`\n${t('root.ingest.dry_run')}`));
        const broken = preview.filter((r) => r.verdict === 'invalid' || r.verdict === 'error').length;
        await shutdown(broken + censusInvalid > 0 ? 1 : 0);
      }
      if (opts.idempotencyKey) {
        stderr.write(`  ${t('root.ingest.idempotency_ignored')}\n`);
      }
      const reviewer = censusReviewer ?? await resolveReviewer(ctx.tenantId, opts.user);

      // No interactive channel: the AI's questions land in `mnemosine question answer`.
      const capture: DraftCapture = { drafts: [] };
      // `capture.drafts` se VACÍA en cada archivo (ingest-service lo reinicia
      // antes de cada turno), así que no sirve para saber cuántos borradores
      // lleva la corrida. Este contador sí: cuenta cada aviso de borrador
      // creado desde que empezó. Sólo se usa en el camino de la MUERTE — el
      // camino feliz sigue contando sobre report.results, que es la misma
      // verdad medida donde siempre se midió.
      const borradoresCapturados = { n: 0 };
      const callbacks = makeCallbacks(undefined, (info) => {
        capture.drafts.push(info);
        borradoresCapturados.n++;
      });
      // #318: the drafts of each file are born bound to its CFDI.
      callbacks.draftOrigin = () => capture.origin;
      // A2: la ingesta acumula su consumo para la fila de ai_ingest_runs —
      // y de paso cierra un hueco: este camino no registraba NADA en
      // ai_usage (el onUsage nunca se cableó aquí; ask/chat/jobs sí).
      const consumo = { input: 0, output: 0, costo: 0, costoConocido: false };
      callbacks.onUsage = (usage) => {
        recordUsageInBackground(ctx, null, usage);
        // Mismas pinzas que recordUsage: contadores hostiles o no-numéricos
        // se fijan ANTES de estimar el costo, o un NaN envenena el total.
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
      };
      // ING-2 (#319): a profile without a credential is «no model provider».
      // The run goes on with the deterministic layer (rules, the vendor's
      // default accounts) and leaves the rest in the inbox, instead of failing
      // each file with «Model failure».
      // A failing helper is not «no provider»: resolveIngestProfile throws it.
      const { profile, warning } = resolveIngestProfile(() => resolveProfile(opts.provider, opts.model));
      if (warning) {
        console.error(c.yellow(t('root.ingest.warning', { warning })) + c.dim(`\n  ${t('root.ingest.deterministic_only')}`));
      }
      // Batch pipeline with auto-post thresholds: the grounding corrective
      // turn is harness-initiated and must never be able to add drafts to
      // an unattended run — disabled here.
      const session = profile === null ? null : await createLlmSession(profile, ctx, callbacks, {
        grounding: { enabled: false },
        // A7·3 · y con su superficie NOMBRADA. Esta hoja construía su sesión
        // por su cuenta y no pasaba lista: recibía TODAS las herramientas
        // porque nadie se lo impidió. Hoy no es una fuga —ninguna postea—,
        // pero es propiedad por accidente en el ÚNICO camino que puede
        // postear al mayor sin humano cuando el panel autoriza el auto-posteo.
        // No es la desatendida: la ingesta clasifica comprobantes, no
        // concilia ni reporta, y su lista propia (tools/superficie.ts) deja
        // fuera el brazo externo entero y los estados financieros. Una
        // herramienta nueva nace excluida de la ingesta hasta que alguien la
        // añada a esa lista, y eso es una línea en un diff que se revisa.
        herramientas: SUPERFICIE_INGESTA,
      });

      console.log(
        c.bold('\nmnemosine ingest') +
          c.dim(
            ` · ${ctx.entityName} · ${t('root.ingest.files', { count: files.length })} · ${session ? `${session.label}${hostNote(opts.provider)}` : t('root.ingest.no_provider')} · ` +
              (thresholds.autoPost
                ? t('root.ingest.auto_post', { minConfidence: thresholds.minConfidence, maxAmount: thresholds.maxAmount })
                : t('root.ingest.no_auto_post'))
          )
      );

      const corridaInicio = Date.now();
      // A7·3: LA FILA SE ABRE ANTES DEL BUCLE Y SE CIERRA DESPUÉS — también
      // por el camino de la excepción. Antes se insertaba al final, con los
      // contadores ya finales: una corrida de 2 000 CFDI que moría en el
      // archivo 1 500 dejaba mil quinientos borradores en la base y CERO
      // filas de corrida, y a la mañana siguiente no había nada que dijera
      // qué corrida los produjo. Ahora la fila nace en 'running' y muere
      // diciendo cómo murió.
      //
      // El registro sigue siendo BEST-EFFORT: si la apertura falla, la
      // ingesta corre igual. Lo que ya no pasa es que el fallo se pierda —
      // sale en amarillo por la salida donde esta hoja avisa (no un stderr en
      // gris que nadie lee) y se repite junto al Summary, que es lo último
      // que el operador mira tras una corrida larga.
      const fila = { id: null as string | null };
      const avisosDeRegistro: string[] = [];
      const report = await conCorridaRegistrada({
        ctx,
        apertura: {
          provider: profile?.name ?? 'none',
          model: profile?.model ?? 'none',
          filesTotal: files.length,
          autoPostEnabled: thresholds.autoPost,
          createdBy: reviewer.email,
        },
        cuerpo: (corridaId) => {
          fila.id = corridaId;
          return ingestCfdiFiles({
            ctx, reviewer, files, thresholds, session, capture, retry: opts.retry === true,
            onProgress: (msg) => stderr.write(ce.dim(`\n── ${terminalText(msg)}\n`)),
          });
        },
        // Si la corrida reventó (`resultado` null) NO se inventan counts: se
        // omiten, las columnas conservan su DEFAULT 0 y el status 'failed' es
        // lo que dice que esos ceros son «no se llegó a contar». Lo que sí se
        // escribe es lo que este proceso midió de verdad: el consumo del
        // modelo y los borradores que alcanzó a crear.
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
          durationMs: Date.now() - corridaInicio,
        }),
        onAviso: (mensaje) => {
          avisosDeRegistro.push(mensaje);
          console.error(c.yellow(t('root.ingest.warning', { warning: mensaje })));
        },
      });

      // A2: cada CFDI sospechoso deja evento con sus campos marcados, ligado
      // a la fila de su corrida (null si la apertura no llegó a escribirse).
      for (const r of report.results) {
        if ((r.sospechas?.length ?? 0) > 0) {
          registrarEventoEnSegundoPlano(ctx, {
            kind: 'sospecha',
            provider: profile?.name ?? 'none',
            detail: { archivo: r.file, campos: r.sospechas, corrida: fila.id },
          });
        }
      }

      const icon: Record<string, string> = {
        rules: '⚙', auto_post: '✔', draft: '📝', blocked: '❓',
        duplicate: '↩', invalid: '✘', error: '✘',
      };
      console.log('');
      for (const r of printable(report.results)) {
        console.log(
          `${icon[r.status] ?? '·'} ${r.file}  ${c.dim(`${r.status}${r.entryNumber ? ` → ${r.entryNumber}` : ''}${r.detail ? ` · ${r.detail}` : ''}`)}`
        );
      }
      const cnt = report.counts;
      console.log(
        c.bold(`\n${t('root.ingest.summary_label')} `) +
          t('root.ingest.summary', {
            autoPosted: cnt.auto_post, rules: cnt.rules, drafts: cnt.draft,
            blocked: cnt.blocked, duplicates: cnt.duplicate, errors: cnt.invalid + cnt.error,
          })
      );
      if (cnt.draft > 0) console.log(c.dim(t('root.ingest.review_hint')));
      const leftToCode = leftToCodeSummary(report);
      if (leftToCode) console.log(leftToCode);
      if (cnt.blocked > report.toCode + report.toInbox) console.log(c.dim(t('root.ingest.questions_hint')));
      // El registro es best-effort y NO cambia el código de salida — los CFDI
      // clasificados son verdad aunque la anotación falle. Pero el operador se
      // entera aquí, donde mira, y no sólo cuando pasó hace veinte minutos.
      for (const aviso of avisosDeRegistro) {
        console.error(c.yellow(`⚠ ${aviso}`));
      }

      await shutdown(cnt.error + cnt.invalid + censusInvalid > 0 ? 1 : 0);
    } catch (err) {
      if (isInterrupt(err)) await shutdown(130);
      reportError(err);
      await shutdown(exitCodeFor(err));
    }
  });

// ONE STATEMENT, ON PURPOSE (MNE-001-469 · #653). E0.0
// `the-user-language-is-written-where-it-is-read` reads the top-level statement
// that registers `lang` and looks for `normalizeLocale` and `setUserLocale`
// inside it; split into `const lang = …; lang.action(…)`, the criterion would
// see a command that writes nothing. So the keyed argument and option wrap the
// command instead of following it.
optionByKey(
  argumentByKey(
    describeCommand(program.command('lang').alias('idioma'), 'help.lang.description'),
    '[language]',
    'help.lang.argument.language',
    { params: { choices: [...LANGUAGES, ...LOCALES].join(', ') } }
  ),
  '--unset',
  'help.lang.option.unset'
)
  .addHelpText('after', () => t('cli.lang.examples'))
  .action(async (language: string | undefined, options: { unset?: boolean }) => {
    try {
      // The language in effect, for the CLI and the agent, and the rung that
      // chose it: the first line of every answer `lang` gives.
      const inEffect = (): string => languageInEffectLine(describeLocale({ entityLocale: cachedEntityLocale() }), undefined, undefined, (text) => c.bold(text));
      if (options.unset) {
        // An OPTION and not a fifth spelling of the argument: E0.0 refuses a
        // raw argument compared with a string, and `lang unset` would be a
        // language nobody speaks. A language beside it is a contradiction.
        if (language !== undefined) {
          throw usageError({ key: 'cli.lang.unset_with_language', params: { language } });
        }
        const { file, removed } = unsetUserLocale();
        if (removed.length === 0) {
          console.log(t('cli.lang.unset.nothing', { file: shownPath(file) }));
        } else {
          console.log(`✔ ${t('cli.lang.unset.done', { keys: removed.join(', '), file: shownPath(file) })}`);
        }
        // Asked AFTER removing: what decides now is the next rung, the
        // folder's file, the entity's language or the default.
        console.log(inEffect());
      } else if (!language) {
        console.log(inEffect());
        // El nombre de la variable sale de la constante y no de una cadena
        // literal: I6 exige que `MNEMOSINE_LANG` se escriba en UN solo archivo
        // de `src/`, y una mención en un console.log cuenta para el grep tanto
        // como una lectura. Este comando es `lang`, y el alias es el nombre que
        // le corresponde.
        console.log(
          c.dim(
            t('cli.lang.change_hint', {
              choices: [...LANGUAGES, ...LOCALES].join('|'),
              variable: LOCALE_ENV_VAR_ALIAS,
            })
          )
        );
        console.log(c.dim(t('cli.lang.unset_hint')));
      } else {
        // ONE TABLE OF SPELLINGS, AND IT IS NOT HERE (I11 · issue #153).
        //
        // This branch used to be `language === 'en' || language === 'es'`, an
        // inline list that accepted two of the four spellings the resolver
        // understands: `mnemosine lang es-MX` was refused by the very command
        // whose job is to set the locale, while `--locale es-MX` worked.
        // `normalizeLocale` is the only validator of a locale in the tree and
        // the same one every other step of the precedence runs on; a second
        // list here would be a second answer to «is es-MX acceptable?», and two
        // answers to one question is how the two readers of MNEMOSINE_LANG
        // drifted before I6.
        const locale = normalizeLocale(language);
        if (locale === null) {
          throw usageError({ key: 'root.lang.unsupported', params: { language, options: LOCALES.join(', '), languages: LANGUAGES.join(', ') } });
        }
        // WRITTEN WHERE IT IS READ. `setUserLocale` puts `locale` in the user's
        // own file, which is the step of the precedence that beats the project
        // file; the old `setLanguage` wrote `language` into whichever config
        // was active, so a repository's `mnemosine.config.json` — or the user's
        // own `locale`, which outranks the legacy key everywhere — could leave
        // this command printing success over a change nobody would ever see.
        const { file, quarantined } = setUserLocale(locale);
        // Said in the language this run started in: the CLI resolved it before
        // anything was written, and the next command reads the new one.
        console.log(
          `✔ ${t('cli.lang.set', { language: c.bold(languageName({ locale })), locale, file: shownPath(file) })}`
        );
        // Said out loud, because the rest of that file is gone. The copy is
        // kept so nothing is lost, but a person who had providers or a tenant
        // configured has to know they are not there any more.
        if (quarantined !== null) {
          console.log(c.dim(t('cli.lang.quarantined', { file: shownPath(file), copy: shownPath(quarantined) })));
        }
        console.log(c.dim(t('cli.lang.takes_effect')));
        // THE WARNING ASKS THE RESOLVER, NOT THE ENVIRONMENT (I6).
        //
        // The environment variable used to be read by hand here — the second
        // reader of the dial — and reading it by hand made it lie twice: it
        // announced precedence for a value `resolveLanguage` was DISCARDING as
        // unusable, and it said nothing when the winner was `MNEMOSINE_LOCALE`,
        // the canonical name of the same dial.
        //
        // It resolves again AFTER writing, which is the only question worth
        // asking: «with the file saved, does anything still beat it?». Since
        // I11 the answer can only be the flag or the environment — no config
        // file outranks the one just written — so the «I wrote it and nothing
        // happened» case this change exists to kill cannot come back silently.
        const winner = describeLocale({ entityLocale: cachedEntityLocale() });
        if (winner.locale !== locale && winner.label !== null) {
          // This invocation's own flag does not «take precedence» over anything
          // in the future: it dies with the process. Warning about it would
          // send the user to switch off something that no longer exists.
          const advice =
            winner.kind === 'env'
              ? t('cli.lang.shadowed_env', { variable: winner.label, value: winner.raw ?? '' })
              : winner.kind === 'flag'
                ? null
                : t('cli.lang.shadowed', { rung: rungPhrase(winner) });
          if (advice !== null) console.log(c.dim(`  ⚠ ${advice}`));
        }
      }
      await shutdown(0);
    } catch (err) {
      reportError(err);
      await shutdown(exitCodeFor(err));
    }
  });

const onboard = describeCommand(program.command('onboard').alias('alta'), 'help.onboard.description');
optionByKey(onboard, '-p, --provider <name>', 'help.onboard.option.provider', { mandatory: true });
optionByKey(onboard, '--cutoff <YYYY-MM-DD>', 'help.onboard.option.cutoff', { mandatory: true });
optionByKey(onboard, '--from <YYYY-MM-DD>', 'help.onboard.option.from');
optionByKey(onboard, '-e, --entity <idOrName>', 'help.onboard.option.entity');
optionByKey(onboard, '-u, --user <email>', 'help.onboard.option.user');
optionByKey(onboard, '--balance-account <code>', 'help.onboard.option.balance_account');
optionByKey(onboard, '--post', 'help.onboard.option.post');
optionByKey(onboard, '--dry-run', 'help.onboard.option.dry_run');
onboard.addHelpText('after', EJEMPLOS.onboard);
// Irreversible por su camino más grave (--post postea el asiento de apertura),
// declarado junto a su registro (S0.6). Su --dry-run existía desde antes del
// kernel y ya era honesta (sólo el plan); el kernel añade --yes e
// --idempotency-key y le niega el comando al agente.
declareRisk(onboard, {
  risk: 'irreversible',
  llave: { scope: 'onboard' },
  agent: false,
  writes: 'accounts, opening balances; with --post, the POSTED opening entry',
});
onboard.action(async (opts: {
    provider: string; cutoff: string; from?: string; entity?: string; user?: string;
    balanceAccount?: string; post?: boolean; dryRun?: boolean; yes?: boolean; idempotencyKey?: string;
  }) => {
    let rl: readline.Interface | undefined;
    try {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(opts.cutoff)) throw usageError({ key: 'root.onboard.cutoff_format' });
      const startDate = opts.from ?? `${opts.cutoff.slice(0, 4)}-01-01`;
      const ctx = await resolveEntity(opts.entity);
      const { dryRun } = gateMutation(onboard, opts);
      const reviewer = await resolveReviewer(ctx.tenantId, opts.user);

      console.log(c.bold('\nmnemosine onboard') + c.dim(` · ${t('root.onboard.header', { entity: ctx.entityName, provider: opts.provider, cutoff: opts.cutoff })}`));
      stderr.write(ce.dim(`${t('root.onboard.reading')}\n`));
      const plan = await planOnboarding(ctx, opts.provider, startDate, opts.cutoff);

      // ─── Plan ───
      console.log(`\n${t('init.import.plan_accounts', { remote: c.bold(String(plan.remoteAccounts)), existing: plan.existingAccounts, create: c.bold(String(plan.accountsToCreate.length)) })}`);
      for (const a of plan.accountsToCreate.slice(0, 40)) {
        console.log(`  + ${a.code.padEnd(12)} ${a.name.slice(0, 45).padEnd(45)} ${c.dim(`${a.account_type}/${a.normal_balance}${a.confident ? '' : `  ⚠ ${t('root.onboard.low_confidence')}`}`)}`);
      }
      if (plan.accountsToCreate.length > 40) console.log(c.dim(`  ${t('root.onboard.more', { count: plan.accountsToCreate.length - 40 })}`));
      console.log(`\n${t('init.import.plan_opening', { count: plan.openingLines.length, debits: c.bold(plan.totals.debits), credits: c.bold(plan.totals.credits) })}`);
      if (plan.needsBalancingAccount) {
        console.log(ce.dim(`⚠ ${t('root.onboard.unbalanced', { imbalance: plan.totals.imbalance })}`));
      }

      if (dryRun) {
        console.log(c.dim(`\n${t('root.onboard.dry_run')}`));
        await shutdown(0);
      }
      if (plan.openingLines.length === 0) {
        console.log(`\n${t('init.import.nothing')}`);
        await shutdown(0);
      }

      // ─── Confirmation (--yes skips it; without a terminal, refuse) ───
      const pregunta = { key: opts.post ? 'root.onboard.confirm_post' : 'init.import.confirm', params: { count: plan.accountsToCreate.length } } as const;
      if (!opts.yes) {
        if (!stdin.isTTY) throw abortedByUser({ key: 'root.onboard.no_terminal', params: { question: pregunta } });
        rl = readline.createInterface({ input: stdin, output: stdout });
        rl.on('SIGINT', () => { stdout.write(c.dim(`\n${t('root.chat.interrupted')}\n`)); rl?.close(); void shutdown(130); });
        const rlOnboard = rl;
        const veredicto = await confirmarConReintento(
          (q) => ask(rlOnboard, q),
          c.cyan(`\n${yesNoPrompt(t(pregunta.key, pregunta.params))}> `)
        );
        if (!veredicto.si) {
          const cancelled = t('root.onboard.cancelled');
          console.log(c.dim(veredicto.incomprendida !== undefined ? `${noEntendi(veredicto.incomprendida)} — ${cancelled}` : cancelled));
          rl.close();
          await shutdown(0);
        }
      }

      // ─── Execution (idempotency key stored on success since 039) ───
      const acto = await conLlave(
        { tenantId: ctx.tenantId, entityId: ctx.entityId },
        {
          scope: 'onboard',
          clave: opts.idempotencyKey,
          payloadHash: hashDeCarga(ctx.entityId, opts.provider, opts.cutoff, startDate, opts.post ? 'post' : 'draft'),
        },
        async () => {
          const r = await executeOnboarding(ctx, plan, reviewer, {
            balanceAccountCode: opts.balanceAccount,
            postNow: opts.post,
          });
          return { accountsCreated: r.accountsCreated, entryNumber: r.entryNumber ?? null, draftId: r.draftId ?? null };
        }
      );
      const result = acto.resultado;
      if (acto.repetido) {
        stderr.write(`↩ ${t('root.onboard.idempotency_hit', { key: opts.idempotencyKey ?? '', count: result.accountsCreated, entry: String(result.entryNumber ?? result.draftId) })}\n`);
        rl?.close();
        await shutdown(0);
      }
      console.log(`\n✔ ${t('init.import.accounts_created', { count: result.accountsCreated })}`);
      if (result.entryNumber) {
        console.log(`✔ ${t('root.onboard.posted', { entry: c.bold(result.entryNumber), reference: plan.reference })}`);
        // ─── Verification: the loop closes with the diff ───
        stderr.write(ce.dim(`${t('root.onboard.verifying')}\n`));
        const diff = await diffTrialBalance(ctx, opts.provider, startDate, opts.cutoff, plan.entryDate);
        if (diff.differences.length === 0 && diff.only_remote.length === 0) {
          console.log(`✔ ${t('root.onboard.verified', { count: diff.matched_equal, provider: opts.provider })}`);
        } else {
          console.log(ce.dim(`⚠ ${t('root.onboard.differences', { differences: diff.differences.length, remoteOnly: diff.only_remote.length })}`));
        }
      } else {
        console.log(`✔ ${t('root.onboard.draft', { draftId: c.dim(result.draftId ?? '') })}`);
      }
      rl?.close();
      await shutdown(0);
    } catch (err) {
      rl?.close();
      if (isInterrupt(err)) await shutdown(130);
      reportError(err);
      await shutdown(exitCodeFor(err));
    }
  });

function renderExternalOp(op: ExternalOpRow, index: number, total: number): void {
  console.log(c.bold(`\n─── ${t('root.outbox.card.title', { index: index + 1, total })} ───`));
  console.log(`${c.dim(t('root.outbox.card.target'))} ${op.provider}   ${c.dim(t('root.outbox.card.operation'))} ${op.operation}`);
  console.log(`${c.dim(t('root.outbox.card.reasoning'))} ${c.dim(terminalLines(op.ai_reasoning))}`);
  console.log(`${c.dim(t('root.outbox.card.payload'))}`);
  console.log(printableJson(JSON.stringify(op.payload, null, 2)).split('\n').map((l) => '  ' + l).join('\n'));
  console.log(c.dim(`id: ${op.id}`));
}

// ============================================================
// outbox — partido en `outbox list` (lectura) y `outbox run` (externo), S0.6.
// El comando de una sola hoja hacía cosas distintas según -l: listaba o
// EJECUTABA contra el sistema del cliente con su credencial. Cada camino es
// ahora su propia hoja con su propia declaración; el padre queda como shim de
// deprecación que avisa y reenvía. La ejecución real exige --live (no existe
// un sandbox de Contalink: el efecto externo es opt-in, como manda el kernel).
// ============================================================

const ESTADOS_OUTBOX = ['pending', 'executing', 'executed', 'failed', 'rejected'] as const;

async function listarOutboxImpl(opts: {
  entity?: string; status?: string[]; limit?: number; offset?: number; all?: boolean;
  format?: string; json?: boolean; output?: string; fields?: string | boolean; quiet?: boolean;
}): Promise<void> {
  const ctx = await resolveEntity(opts.entity);
  const pedidos = (opts.status?.length ? opts.status : ['pending']) as Array<ExternalOpRow['status']>;
  for (const s of pedidos) {
    if (!(ESTADOS_OUTBOX as readonly string[]).includes(s)) {
      throw usageError({ key: 'root.outbox.unknown_status', params: { status: s, statuses: ESTADOS_OUTBOX.join(', ') } });
    }
  }
  const todas: ExternalOpRow[] = [];
  for (const s of pedidos) todas.push(...(await listExternalOps(ctx, s)));
  const inicio = opts.offset ?? 0;
  const tope = opts.all ? undefined : opts.limit ?? 50;
  const visibles = todas.slice(inicio, tope === undefined ? undefined : inicio + tope);
  render(
    visibles.map((op) => ({
      id: op.id,
      status: op.status,
      provider: op.provider,
      operation: op.operation,
      created: op.created_at instanceof Date ? op.created_at.toISOString() : String(op.created_at),
      reasoning: (op.ai_reasoning ?? '').slice(0, 60),
    })),
    { ...opts, total: todas.length, idField: 'id' }
  );
}

async function correrOutboxImpl(
  cmd: Command,
  ids: string[],
  opts: {
    entity?: string; user?: string; yes?: boolean;
    dryRun?: boolean; live?: boolean; idempotencyKey?: string;
  }
): Promise<void> {
  let rl: readline.Interface | undefined;
  try {
    const ctx = await resolveEntity(opts.entity);
    const { dryRun, live } = gateMutation(cmd, opts);
    if (opts.idempotencyKey) {
      stderr.write(`  ${t('root.outbox.idempotency_ignored')}\n`);
    }
    const pending = await listExternalOps(ctx, 'pending');

    // 'executing' rows older than 10 minutes are stranded: a previous run
    // died between the atomic claim and the terminal status update, and
    // the external write may or may not have landed. Surface them for
    // manual resolution — they are otherwise invisible and unexecutable.
    // reviewed_at is set by the claim UPDATE, so it is the staleness clock
    // (ExternalOpRow does not carry it, hence the id-only staleness query).
    const executing = await listExternalOps(ctx, 'executing');
    let stale: ExternalOpRow[] = [];
    if (executing.length > 0) {
      const staleIds = await query<{ id: string }>(
        `SELECT id FROM ai_external_ops
         WHERE entity_id = $1 AND status = 'executing'
           AND reviewed_at < NOW() - INTERVAL '10 minutes'`,
        [ctx.entityId]
      );
      const idSet = new Set(staleIds.rows.map((r) => r.id));
      stale = executing.filter((op) => idSet.has(op.id));
    }
    const warnStale = (op: ExternalOpRow): void => {
      console.log(ce.red(t('root.outbox.stale', { provider: op.provider })));
    };

    // Con ids explícitos NO se sale por cola vacía: un guion que pidió
    // ejecutar estas operaciones debe oír «no están», no un 0 silencioso.
    if (ids.length === 0 && pending.length === 0 && stale.length === 0) {
      console.log(t('root.outbox.none_pending'));
      await shutdown(0);
    }

    // ─── Scripted mode: explicit ids ───
    if (ids.length > 0) {
      const porId = new Map(pending.map((op) => [op.id, op]));
      const faltan = ids.filter((id) => !porId.has(id));
      if (faltan.length > 0) {
        throw notFound({ key: 'root.outbox.not_pending', params: { ids: faltan.join(', ') } });
      }
      const targets = ids.map((id) => porId.get(id)!);
      if (dryRun) {
        targets.forEach((op, i) => renderExternalOp(op, i, targets.length));
        console.log(c.dim(`\n${t('root.outbox.dry_run_ids', { count: targets.length })}`));
        await shutdown(0);
      }
      if (!live) {
        throw usageError({ key: 'root.outbox.live_required' });
      }
      const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
      let executed = 0;
      // The verdict of each failure, not just how many there were. This is
      // the leaf a cron calls, and «8 retry» vs «9 never blind-retry» is the
      // only thing it can act on: it cannot read our stderr.
      //
      // UNA SOLA FUENTE PARA EL CONTEO Y PARA EL CÓDIGO. Aquí hubo un `failed`
      // aparte, y dos contadores paralelos hay que sincronizarlos a mano: el
      // día que alguien añada una rama de fallo que incremente uno y olvide el
      // otro, `batchExitCode([])` devuelve OK y el comando sale 0 con el lote
      // entero fallado. Antes del tramo eso era imposible porque el número y
      // el código salían de la MISMA variable; se conserva esa propiedad.
      const veredictos: ExitCodeValue[] = [];
      for (let i = 0; i < targets.length; i++) {
        renderExternalOp(targets[i], i, targets.length);
        if (!opts.yes) {
          if (!stdin.isTTY) {
            throw abortedByUser({ key: 'root.outbox.no_terminal', params: { question: { key: 'root.outbox.confirm' } } });
          }
          rl = readline.createInterface({ input: stdin, output: stdout });
          const rlOutbox = rl;
          const veredicto = await confirmarConReintento(
            (q) => ask(rlOutbox, q),
            c.cyan(`\n${yesNoPrompt(t('root.outbox.confirm'))}> `)
          );
          rl.close();
          rl = undefined;
          if (!veredicto.si) {
            const skipped = t('root.outbox.skipped');
            console.log(c.dim(veredicto.incomprendida !== undefined ? `${noEntendi(veredicto.incomprendida)} — ${skipped}` : skipped));
            continue;
          }
        }
        try {
          const { result } = await executeExternalOp(
            ctx, targets[i].id, reviewer.email,
            canonicalOpHash(targets[i].provider, targets[i].operation, targets[i].payload)
          );
          executed++;
          console.log(`✔ ${t('root.outbox.executed', { response: c.dim(JSON.stringify(result).slice(0, 200)) })}`);
        } catch (err) {
          veredictos.push(exitCodeFor(err));
          reportError(err);
          console.log(c.dim(t(err instanceof ExternalCredentialError ? 'root.outbox.credential_failed' : 'root.outbox.left_as_is.scripted')));
        }
      }
      console.log(c.dim(`\n${t('root.outbox.done.scripted', { executed, failed: veredictos.length })}`));
      await shutdown(batchExitCode(veredictos));
    }

    // ─── Interactive queue ───
    if (dryRun) {
      pending.forEach((op, i) => renderExternalOp(op, i, pending.length));
      stale.forEach((op, i) => {
        renderExternalOp(op, i, stale.length);
        warnStale(op);
      });
      console.log(c.dim(`\n${t('root.outbox.dry_run_queue')}`));
      await shutdown(0);
    }

    const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
    console.log(
      c.bold('\nmnemosine outbox run') +
        c.dim(` · ${t('root.outbox.header', { entity: ctx.entityName, count: pending.length, email: reviewer.email })}`)
    );
    console.log(ce.dim(t('root.outbox.warning')));
    if (!live) console.log(ce.dim(t('root.outbox.live_disabled')));

    rl = readline.createInterface({ input: stdin, output: stdout });
    rl.on('SIGINT', () => {
      stdout.write(c.dim(`\n${t('root.chat.interrupted')}\n`));
      rl?.close();
      void shutdown(130);
    });

    // Resolve stranded operations first: the human checks the external
    // system and tells us whether the interrupted write actually landed.
    for (let i = 0; i < stale.length; i++) {
      renderExternalOp(stale[i], i, stale.length);
      warnStale(stale[i]);
      const raw = await ask(rl, c.cyan(`\n${t('root.outbox.stale_menu')} > `));
      if (raw === null) break;
      const answer = raw.trim().toLowerCase();
      try {
        if (answer === 'f') {
          await recoverExecutingOp(ctx, stale[i].id, reviewer.email, 'failed');
          console.log(`✘ ${t('root.outbox.marked_failed')}`);
        } else if (answer === 'p') {
          await recoverExecutingOp(ctx, stale[i].id, reviewer.email, 'pending');
          console.log(`↩ ${t('root.outbox.returned')}`);
        }
        // 's' or anything else: skip
      } catch (err) {
        reportError(err);
        console.log(c.dim(t('root.outbox.left_as_is.stale')));
      }
    }

    let executed = 0;
    let rejected = 0;
    // Same reason as the scripted path: a queue that failed every execution
    // still exited 0, so `outbox run --live && next-step` chained on a lie.
    const veredictos: ExitCodeValue[] = [];
    for (let i = 0; i < pending.length; i++) {
      renderExternalOp(pending[i], i, pending.length);
      const raw = await ask(rl, c.cyan(`\n${t('root.outbox.menu')} > `));
      if (raw === null) break;
      const answer = raw.trim().toLowerCase();
      if (answer === 'q') break;

      try {
        if (answer === 'e') {
          if (!live) {
            console.log(ce.dim(t('root.outbox.not_live')));
            continue;
          }
          const { result } = await executeExternalOp(
            ctx, pending[i].id, reviewer.email,
            canonicalOpHash(pending[i].provider, pending[i].operation, pending[i].payload)
          );
          executed++;
          console.log(`✔ ${t('root.outbox.executed', { response: c.dim(JSON.stringify(result).slice(0, 200)) })}`);
        } else if (answer === 'r') {
          const decision = rejectionReasonFrom(await ask(rl, c.cyan(`${t('root.review.reject.reason')} `)));
          // EOF at the reason prompt aborts: leave the op pending, stop cleanly.
          if (decision.abort) break;
          await rejectExternalOp(ctx, pending[i].id, reviewer.email, decision.reason);
          rejected++;
          console.log(`✘ ${t('root.outbox.rejected')}`);
        }
        // 's' or anything else: skip
      } catch (err) {
        veredictos.push(exitCodeFor(err));
        reportError(err);
        console.log(c.dim(t('root.outbox.left_as_is.queue')));
      }
    }

    rl.close();
    const failed = veredictos.length;
    console.log(c.dim(`\n${failed > 0 ? t('root.outbox.done.queue_failed', { executed, rejected, failed }) : t('root.outbox.done.queue', { executed, rejected })}`));
    await shutdown(batchExitCode(veredictos));
  } catch (err) {
    rl?.close();
    if (isInterrupt(err)) await shutdown(130);
    reportError(err);
    await shutdown(exitCodeFor(err));
  }
}

const outbox = describeCommand(program.command('outbox').aliases(['envio', 'envios']), 'help.outbox.description');
optionByKey(outbox, '-e, --entity <idOrName>', 'help.outbox.option.entity');
optionByKey(outbox, '-u, --user <email>', 'help.outbox.option.user');
optionByKey(outbox, '-l, --list', 'help.outbox.option.list');

const outboxList = describeCommand(
  outbox.command('list').alias('listar'),
  'help.outbox.list.description'
)
  .addHelpText('after', EJEMPLOS.outboxList);
withOutput(withSelection(withContext(outboxList)));
declareRisk(outboxList, { risk: 'lectura', agent: true });
outboxList.action(async (_opts: unknown, cmdArg: Command) => {
  // globalsOf: el padre también declara -e/-u, y Commander entrega la opción
  // repetida al PADRE — leerla sólo del subcomando la perdería (flags.ts).
  const opts = globalsOf<Parameters<typeof listarOutboxImpl>[0]>(cmdArg);
  try {
    await listarOutboxImpl(opts);
    await shutdown(0);
  } catch (err) {
    reportError(err);
    await shutdown(exitCodeFor(err));
  }
});

const outboxRun = describeCommand(outbox.command('run').alias('ejecutar'), 'help.outbox.run.description');
argumentByKey(outboxRun, '[id...]', 'help.outbox.run.argument.id');
optionByKey(outboxRun, '-e, --entity <idOrName>', 'help.outbox.run.option.entity');
optionByKey(outboxRun, '-u, --user <email>', 'help.outbox.run.option.user');
outboxRun.addHelpText('after', EJEMPLOS.outboxRun);
declareRisk(outboxRun, {
  risk: 'externo',
  llave: { innecesaria: 'each operation is claimed atomically and stays bound to its row' },
  agent: false,
  writes: "ai_external_ops; and EXECUTES each operation against the client's accounting system with its credential",
});
outboxRun.action((ids: string[], _opts: unknown, cmdArg: Command) =>
  // globalsOf: -e/-u repetidas viven en el padre (ver outbox list).
  correrOutboxImpl(outboxRun, ids, globalsOf<Parameters<typeof correrOutboxImpl>[2]>(cmdArg))
);

// Shim de deprecación: el atajo de una sola hoja sigue funcionando, avisa, y
// reenvía a las hojas nuevas. Sin --live en el padre, la cola interactiva no
// puede ejecutar nada — el acto grave vive sólo detrás de `outbox run --live`.
outbox.action(async (opts: { entity?: string; user?: string; list?: boolean }) => {
  stderr.write(ce.dim(splitNotice('mnemosine outbox', 'outbox list', 'outbox run')));
  if (opts.list) {
    try {
      await listarOutboxImpl(opts);
      await shutdown(0);
    } catch (err) {
      reportError(err);
      await shutdown(exitCodeFor(err));
    }
  }
  await correrOutboxImpl(outboxRun, [], opts);
});

/** The notice of an old one-leaf name that still works, on stderr. */
function splitNotice(old: string, first: string, second: string): string {
  return `  ⚠ ${t('root.deprecated_split', { old, first, second })}\n`;
}

function renderQuestion(q: QuestionRow, index: number, total: number, zone: string): void {
  console.log(c.bold(`\n─── ${t('root.question.card.title', { index: index + 1, total })} ───`) + c.dim(`  (${q.created_at instanceof Date ? calendarDateIn(zone, q.created_at) : q.created_at})`));
  console.log(terminalLines(q.question));
  if (q.context) console.log(c.dim(terminalLines(q.context)));
  if (q.options?.length) q.options.forEach((o, i) => console.log(`  ${i + 1}) ${terminalText(o)}`));
  console.log(c.dim(`id: ${q.id}`));
}

// ============================================================
// question — partido en `question list` (lectura) y `question answer`
// (escritura), S0.6. El comando de una sola hoja hacía cosas distintas según
// -l; y el sustantivo pasa a singular como comete el catálogo (R2), con
// `questions`/`dudas` vivos como aliases de compatibilidad.
// ============================================================

export async function listarQuestionsImpl(opts: {
  entity?: string; status?: string[]; limit?: number; offset?: number; all?: boolean;
  format?: string; json?: boolean; output?: string; fields?: string | boolean; quiet?: boolean;
}): Promise<void> {
  const ctx = await resolveEntity(opts.entity);
  const ESTADOS = ['pending', 'answered', 'dismissed'] as const;
  const pedidos = (opts.status?.length ? opts.status : ['pending']) as Array<QuestionRow['status']>;
  for (const s of pedidos) {
    if (!(ESTADOS as readonly string[]).includes(s)) {
      throw usageError({ key: 'root.outbox.unknown_status', params: { status: s, statuses: ESTADOS.join(', ') } });
    }
  }
  const zone = await zoneFor(ctx);
  const todas: QuestionRow[] = [];
  for (const s of pedidos) todas.push(...(await listQuestions(ctx, s)));
  const inicio = opts.offset ?? 0;
  const tope = opts.all ? undefined : opts.limit ?? 50;
  const visibles = todas.slice(inicio, tope === undefined ? undefined : inicio + tope);
  render(
    visibles.map((q) => ({
      id: q.id,
      status: q.status,
      created: q.created_at instanceof Date ? calendarDateIn(zone, q.created_at) : String(q.created_at),
      question: q.question.slice(0, 70),
      options: q.options?.length ? String(q.options.length) : '',
      topic: q.topic ?? '',
    })),
    { ...opts, total: todas.length, idField: 'id' }
  );
}

// ============================================================
// LA GRAMÁTICA DE LA COLA DE PREGUNTAS
//
// El prompt ofrecía «[answer / option number / s=skip / d=dismiss / q=quit]»
// y todo lo que no fuera una de esas teclas se tomaba como LA RESPUESTA. Dos
// consecuencias en el mismo sitio:
//
//  · «s» era saltar, que es justo lo que teclea en español quien cree decir
//    «sí» — el mismo defecto que `review` corrigió un comando más allá.
//  · Cualquier OTRA palabra de consentimiento —«si», «sí», «y», «yes»— no era
//    tecla, así que se INSERTABA como respuesta. Y una respuesta aquí no es
//    una respuesta cualquiera: answerQuestion la graba con is_precedent=true
//    y buildMemoryDigest la imprime en el prompt de TODAS las sesiones
//    siguientes. El contador que tecleaba «si» creyendo que consentía
//    plantaba un precedente FIRME cuyo criterio era la palabra «si».
//
// POR QUÉ ESTE BUCLE NO PUEDE COPIAR AL DE `review`. Allí toda respuesta es
// una TECLA de menú y lo no reconocido se repregunta entero. Aquí el TEXTO
// LIBRE ES la respuesta legítima —es el canal por el que el despacho enseña
// su criterio—, así que repreguntarlo todo rompería el comando. La frontera
// no es «tecla vs. resto», sino «está contestando la PREGUNTA» vs. «cree
// estar contestando al MENÚ», y una respuesta que coincide con una palabra
// de consentimiento cae justo encima de esa frontera.
//
// SE RESUELVE ASÍ, y la asimetría entre las dos reglas es deliberada:
//
//  1. Un sí/no DESNUDO nunca se acepta como respuesta, ni siquiera repetido.
//     No es sólo que sea ambiguo con el menú: es que como criterio está
//     VACÍO. El digest imprime `topic ?? question: answer`, y con topic —que
//     el modelo casi siempre pone— la línea que le queda al agente es
//     «clasificacion:Telmex: si». Un precedente firme no puede nacer de una
//     ambigüedad, y menos de una que no dice nada. La salida se enseña en la
//     misma repregunta: el número de una opción (elegirla SÍ es inequívoco,
//     aunque la opción se llame «Sí, se deduce»), o el criterio en palabras.
//     Si la pregunta era de sí/no, el sí con su porqué —«sí, se deduce al
//     100%»— es exactamente lo que el agente necesita leer en seis semanas.
//  2. Un número fuera del rango de opciones —«5» donde hay tres— sí tiene
//     contenido: puede ser un dedazo del índice o una cuenta («5201», que
//     hasta hoy entraba tal cual). Se repregunta UNA vez nombrando el rango
//     y se acepta literal si se repite. Repetirlo después de leer el aviso
//     es una confirmación informada, no un silencio que se toma por permiso;
//     y no abre puerta al sí desnudo, porque la regla 1 se evalúa antes y no
//     tiene excepción por insistencia.
//  3. Pasar de largo es ENTER, que no colisiona con ningún idioma. «s» deja
//     de ser tecla: cae en la regla 1 y se repregunta.
//
// Agotada la repregunta NO se decide nada: la pregunta queda pendiente. El
// «¿es un sí?» sale del kernel (esAfirmativa/esNegativa) y no de un predicado
// nuevo; aquí se usa para RECHAZAR una respuesta, jamás para consentir.
// ============================================================

/** Minúsculas y sin marcas diacríticas: «SÍ» y «si» son la misma palabra. */
const normalizaTecla = (s: string): string =>
  s.trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

/**
 * ¿Es un sí/no a secas? Ni sirve de criterio ni se distingue de un intento de
 * contestar al menú. Sale del kernel para que la gramática del «sí» siga
 * siendo UNA sola en todo el CLI.
 */
function consentimientoDesnudo(texto: string): boolean {
  return esAfirmativa(texto) || esNegativa(texto);
}

/** Lo que se le dice a quien contesta «si» donde la respuesta se vuelve memoria firme. */
function criterioDesnudo(
  dicho: string,
  options: string[] | null | undefined,
  enMenu: boolean
): KeyedMessage {
  const exits = options?.length
    ? { key: 'root.question.exits.options', params: { count: options.length } }
    : { key: 'root.question.exits.words' };
  return { key: enMenu ? 'root.question.bare_in_menu' : 'root.question.bare', params: { said: dicho, exits } };
}

/** Lo que el contador quiso decir en el prompt de la cola de preguntas. */
type QuestionReply =
  | { kind: 'answer'; answer: string }
  | { kind: 'skip' | 'dismiss' | 'quit' }
  | { kind: 'unclear'; message: KeyedMessage };

const QUESTION_KEYS: Array<{ kind: 'skip' | 'dismiss' | 'quit'; words: string[] }> = [
  { kind: 'skip', words: ['skip', 'saltar', 'siguiente', 'next'] },
  { kind: 'dismiss', words: ['d', 'dismiss', 'descartar'] },
  { kind: 'quit', words: ['q', 'quit', 'exit', 'salir'] },
];

/**
 * Interpreta UNA línea del prompt. `insistido` es true sólo cuando se repite
 * al pie de la letra lo que ya se avisó; abre la regla 2 y nunca la 1.
 */
function questionReply(
  raw: string,
  options: string[] | null | undefined,
  opts: { insistido?: boolean } = {}
): QuestionReply {
  const dicho = raw.trim();
  const t = normalizaTecla(dicho);
  if (t === '') return { kind: 'skip' };
  for (const { kind, words } of QUESTION_KEYS) {
    if (words.includes(t)) return { kind };
  }
  if (consentimientoDesnudo(t)) {
    return { kind: 'unclear', message: criterioDesnudo(dicho, options, true) };
  }
  const idx = Number(t);
  if (options?.length && Number.isInteger(idx)) {
    if (idx >= 1 && idx <= options.length) return { kind: 'answer', answer: options[idx - 1] };
    if (!opts.insistido) {
      return {
        kind: 'unclear',
        message: { key: 'root.question.no_such_option', params: { said: dicho, count: options.length } },
      };
    }
  }
  return { kind: 'answer', answer: dicho };
}

/**
 * Pregunta y concede UNA repregunta a lo que no se pudo leer. El tope es
 * deliberado, igual que en confirmarConReintento: un prompt que insiste sin
 * límite contra una stdin que repite basura es un ciclo infinito en un cron.
 * Agotada la repregunta NO decide: devuelve el «no entendí» para que quien
 * llama lo diga y deje la pregunta pendiente. Null es EOF.
 */
async function askQuestionReply(
  preguntar: (prompt: string) => Promise<string | null>,
  options: string[] | null | undefined
): Promise<QuestionReply | null> {
  let anterior: string | null = null;
  let ultimo: QuestionReply | null = null;
  for (let intento = 0; intento < 2; intento++) {
    const raw = await preguntar(c.cyan(`\n${t('root.question.menu')} > `));
    if (raw === null) return null;
    const dicho = raw.trim();
    const reply = questionReply(dicho, options, {
      insistido: anterior !== null && normalizaTecla(anterior) === normalizaTecla(dicho),
    });
    if (reply.kind !== 'unclear') return reply;
    console.log(ce.dim(renderKeyed(reply.message)));
    anterior = dicho;
    ultimo = reply;
  }
  return ultimo;
}

async function colaDeQuestionsImpl(opts: { entity?: string; user?: string }): Promise<void> {
  let rl: readline.Interface | undefined;
  try {
    const ctx = await resolveEntity(opts.entity);
    const pending = await listQuestions(ctx, 'pending');

    if (pending.length === 0) {
      console.log(t('root.question.none_pending'));
      await shutdown(0);
    }

    const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
    console.log(
      c.bold('\nmnemosine question answer') +
        c.dim(` · ${t('root.question.header', { entity: ctx.entityName, count: pending.length, email: reviewer.email })}`)
    );

    const zone = await zoneFor(ctx);
    rl = readline.createInterface({ input: stdin, output: stdout });
    rl.on('SIGINT', () => {
      stdout.write(c.dim(`\n${t('root.chat.interrupted')}\n`));
      rl?.close();
      void shutdown(130);
    });

    const preguntar = (prompt: string): Promise<string | null> => ask(rl!, prompt);

    let answered = 0;
    let dismissed = 0;
    for (let i = 0; i < pending.length; i++) {
      const q = pending[i];
      renderQuestion(q, i, pending.length, zone);
      const reply = await askQuestionReply(preguntar, q.options);
      if (reply === null) break; // stdin EOF: stop cleanly instead of hanging
      if (reply.kind === 'quit') break;
      if (reply.kind === 'skip') {
        console.log(c.dim(t('root.question.skipped')));
        continue;
      }
      if (reply.kind === 'unclear') {
        // Aquí estaba el defecto: esto ENTRABA como respuesta y sembraba un
        // precedente firme con la palabra que nadie supo leer.
        console.log(c.dim(t('root.question.nothing_recorded')));
        continue;
      }

      try {
        // En positivo, no por descarte: es lo único que estrecha el tipo
        // hasta la rama que trae texto, y así el compilador vigila que sólo
        // se grabe como respuesta lo que el intérprete llamó respuesta.
        if (reply.kind === 'answer') {
          await answerQuestion(ctx, q.id, reply.answer, reviewer.email);
          answered++;
          console.log(`✔ ${t('root.question.recorded', { answer: c.bold(reply.answer) })}`);
        } else {
          await dismissQuestion(ctx, q.id, reviewer.email);
          dismissed++;
          console.log(c.dim(t('root.question.dismissed')));
        }
      } catch (err) {
        // e.g. another session already resolved it — continue with the queue
        reportError(err);
      }
    }

    rl.close();
    console.log(c.dim(`\n${t('root.question.done', { answered, dismissed })}`));
    await shutdown(0);
  } catch (err) {
    rl?.close();
    if (isInterrupt(err)) await shutdown(130);
    reportError(err);
    await shutdown(exitCodeFor(err));
  }
}

const question = describeCommand(
  program.command('question').aliases(['duda', 'questions', 'dudas']),
  'help.question.description'
);
optionByKey(question, '-e, --entity <idOrName>', 'help.question.option.entity');
optionByKey(question, '-u, --user <email>', 'help.question.option.user');
optionByKey(question, '-l, --list', 'help.question.option.list');

const questionList = describeCommand(
  question.command('list').alias('listar'),
  'help.question.list.description'
)
  .addHelpText('after', EJEMPLOS.questionList);
withOutput(withSelection(withContext(questionList)));
declareRisk(questionList, { risk: 'lectura', agent: true });
questionList.action(async (_opts: unknown, cmdArg: Command) => {
  // globalsOf: -e/-u repetidas viven en el padre (ver outbox list).
  const opts = globalsOf<Parameters<typeof listarQuestionsImpl>[0]>(cmdArg);
  try {
    await listarQuestionsImpl(opts);
    await shutdown(0);
  } catch (err) {
    reportError(err);
    await shutdown(exitCodeFor(err));
  }
});

const questionAnswer = describeCommand(
  question.command('answer').alias('responder'),
  'help.question.answer.description'
).addHelpText('after', EJEMPLOS.questionAnswer);
argumentByKey(questionAnswer, '[id]', 'help.question.answer.argument.id');
argumentByKey(questionAnswer, '[answer...]', 'help.question.answer.argument.answer');
optionByKey(questionAnswer, '-e, --entity <idOrName>', 'help.question.answer.option.entity');
optionByKey(questionAnswer, '-u, --user <email>', 'help.question.answer.option.user');
declareRisk(questionAnswer, {
  risk: 'escritura',
  agent: false,
  writes: 'ai_questions and the precedents its answer seeds',
});
questionAnswer.action(async (id: string | undefined, answerParts: string[], _opts: unknown, cmdArg: Command) => {
  // globalsOf: -e/-u repetidas viven en el padre (ver outbox list).
  const opts = globalsOf<{ entity?: string; user?: string }>(cmdArg);
  if (!id) return colaDeQuestionsImpl(opts);
  try {
    if (answerParts.length === 0) {
      throw usageError({ key: 'root.question.answer_missing' });
    }
    const ctx = await resolveEntity(opts.entity);
    const q = (await listQuestions(ctx, 'pending')).find((row) => row.id === id);
    if (!q) {
      throw notFound({ key: 'root.question.not_found', params: { id } });
    }
    const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
    const line = answerParts.join(' ').trim();
    // Por argumento no hay menú que confundir, pero la OTRA mitad de la regla
    // sigue en pie: lo que entre aquí se graba con is_precedent=true. Un sí/no
    // desnudo —y un blanco, que hasta hoy pasaba como respuesta vacía— no es
    // un criterio, y no hay repregunta posible en un comando no interactivo:
    // se rechaza enseñando cómo se dice. Elegir una opción por su número es
    // inequívoco aunque la opción se llame «Sí»: eso no pasa por el filtro.
    const opciones = q.options ?? [];
    const idx = Number(line);
    const esOpcion = Number.isInteger(idx) && idx >= 1 && idx <= opciones.length;
    if (line === '') {
      throw usageError({ key: 'root.question.answer_missing' });
    }
    if (!esOpcion && consentimientoDesnudo(line)) {
      throw usageError(criterioDesnudo(line, q.options, false));
    }
    const answer = esOpcion ? opciones[idx - 1] : line;
    await answerQuestion(ctx, q.id, answer, reviewer.email);
    console.log(`✔ ${t('root.question.recorded', { answer: c.bold(answer) })}`);
    await shutdown(0);
  } catch (err) {
    reportError(err);
    await shutdown(exitCodeFor(err));
  }
});

// Shim de deprecación: `mnemosine questions [-l]` sigue funcionando, avisa y
// reenvía a las hojas nuevas.
question.action(async (opts: { entity?: string; user?: string; list?: boolean }) => {
  stderr.write(ce.dim(splitNotice('mnemosine questions', 'question list', 'question answer')));
  if (opts.list) {
    try {
      await listarQuestionsImpl(opts);
      await shutdown(0);
    } catch (err) {
      reportError(err);
      await shutdown(exitCodeFor(err));
    }
  }
  await colaDeQuestionsImpl(opts);
});

registerSatCommands(program, {
  color: c,
  colorErr: ce,
  shutdown,
  reportError,
  ask,
});

registerPendingCommands(program, {
  color: c,
  colorErr: ce,
  shutdown,
  reportError,
  ask,
});

const loginCommand = describeCommand(program.command('login').alias('entrar'), 'help.login.description');
optionByKey(loginCommand, '--device', 'help.login.option.device');
loginCommand
  .addHelpText('after', EJEMPLOS.login)
  .action(async (opts: { device?: boolean }) => {
    try {
      if (!config.auth.enabled) {
        console.error(ce.red(t('root.login.not_configured')));
        console.error(t('root.login.set_variables'));
        // Entorno sin configurar, igual que los dos de arriba: FAILURE.
        await shutdown(ExitCode.FAILURE);
      }
      const cfg = {
        issuer: config.auth.issuer,
        clientId: config.auth.clientId,
        audience: config.auth.audience,
      };
      const presenter = {
        showUrl: (url: string, note?: string) => {
          // The flow (src/auth/login-flows.ts) sends one note, in English: that it waits for the browser. The words
          // the user reads are the CLI's.
          if (note) console.log(c.dim(t('root.login.authorize_in_browser')));
          console.log('\n' + url + '\n');
        },
        showCode: (code: string, url: string) => {
          console.log(c.dim(`\n${t('root.login.open_address')}`));
          console.log('  ' + url);
          console.log(c.dim(t('root.login.type_code')) + '  ' + c.bold(code) + '\n');
        },
      };

      const token = opts.device
        ? await loginWithDeviceCode(cfg, presenter)
        : await loginWithPkce(cfg, presenter);

      const where = await saveToken(token);
      console.log(
        `✔ ${t('root.login.done', { where: where === 'keychain' ? t('root.login.keychain') : credentialsPath })}`
      );
      console.log(c.dim(t('root.login.expires', { minutes: Math.round((token.expiresAt - Date.now()) / 60000) })));
      await shutdown(0);
    } catch (err) {
      reportError(err);
      await shutdown(exitCodeFor(err));
    }
  });

describeCommand(program.command('logout').alias('salir'), 'help.logout.description')
  .addHelpText('after', EJEMPLOS.logout)
  .action(async () => {
    await clearToken();
    console.log(t('root.logout.done'));
    await shutdown(0);
  });

describeCommand(program.command('whoami').alias('quien'), 'help.whoami.description')
  .addHelpText('after', EJEMPLOS.whoami)
  .action(async () => {
    const token = await loadToken();
    if (!token) {
      console.log(t('root.whoami.none'));
    } else {
      const mins = Math.round((token.expiresAt - Date.now()) / 60000);
      console.log(t('root.whoami.provider', { issuer: token.issuer }));
      console.log(
        isFresh(token)
          ? t(token.refreshToken ? 'root.whoami.valid_renewable' : 'root.whoami.valid', { minutes: mins })
          : `${c.dim(t('root.whoami.expired'))} ${t(token.refreshToken ? 'root.whoami.will_renew' : 'root.whoami.sign_in_again')}`
      );
    }
    await shutdown(0);
  });

// Covers non-readline modes (ask, entities); in chat the rl 'SIGINT'
// listener handles Ctrl+C because raw mode swallows the signal.
process.on('SIGINT', () => {
  stdout.write(c.dim(`\n${t('root.chat.interrupted')}\n`));
  void shutdown(130);
});

registerDoctorCommand(program, { palette: c, shutdown, reportError });
registerMemoryCommand(program, { palette: c, shutdown, reportError });
registerPromptSizeCommand(program, { palette: c, shutdown, reportError });
registerCompactCommand(program, { palette: c, shutdown, reportError });
registerApprovalsCommand(program, { palette: c, shutdown, reportError });
registerEntityCommand(program, { palette: c, shutdown, reportError });
registerTenantCommand(program, { palette: c, shutdown, reportError });
// The prompt goes to stderr: `user create --json | jq` keeps a clean stdout.
registerUserCommand(program, { palette: c, shutdown, reportError, readSecret: (p) => readSecretFromTty(p, stderr) });
registerPaymentCommands(program, { palette: c, shutdown, reportError });
registerVendorCreditCommand(program, { palette: c, shutdown, reportError });
registerAccountCommand(program, { palette: c, shutdown, reportError });
registerAnexo24MigrationCommands(program, { palette: c, shutdown, reportError });
registerEntryCommand(program, { palette: c, shutdown, reportError });
registerDraftCommand(program, { palette: c, shutdown, reportError });
registerPeriodCommand(program, { palette: c, shutdown, reportError });
registerYearCommand(program, { palette: c, shutdown, reportError });
registerVendorCommand(program, { palette: c, shutdown, reportError, readSecret: (p) => readSecretFromTty(p, stderr) });
registerBillCommand(program, { palette: c, shutdown, reportError });
registerCustomerCommand(program, { palette: c, shutdown, reportError });
registerInvoiceCommand(program, { palette: c, shutdown, reportError });
registerReceiptCommand(program, { palette: c, shutdown, reportError });
registerCreditNoteCommand(program, { palette: c, shutdown, reportError });
registerArCommand(program, { palette: c, shutdown, reportError });
registerApCommand(program, { palette: c, shutdown, reportError });
registerBankCommand(program, { palette: c, shutdown, reportError });
registerAssetCommand(program, { palette: c, shutdown, reportError });
// MNE-001-1204 (#1464, part 3): the item master of the inventory cost engine.
registerInventoryCommand(program, { palette: c, shutdown, reportError });
registerDepreciationCommand(program, { palette: c, shutdown, reportError });
registerBatchCommand(program, { palette: c, shutdown, reportError });
registerClosingCommand(program, { palette: c, shutdown, reportError });
registerFxCommand(program, { palette: c, shutdown, reportError });
registerPrepaidCommand(program, { palette: c, shutdown, reportError });
// MNE-001-299: the revenue side of the same register (NIF D-1).
registerDeferredRevenueCommand(program, { palette: c, shutdown, reportError });
// D1. La puerta del devengo de prestaciones. El motor de la NIF D-3 estaba
// construido, probado y sin una sola forma de invocarlo —capacidad huérfana—,
// así que en producción el pasivo de aguinaldo no se reconocía ningún mes. La
// familia es `payroll`·`nomina` y su hoja `accrue`·`devengar` por dictamen del
// registro de comandos (§39: `provision` es de fiscal-us), no por gusto.
registerPayrollCommand(program, { palette: c, shutdown, reportError });
// MNE-001-068: the run of a pay period (create, calculate, approve) over the
// same services the REST routes call.
registerPayRunCommand(program, { palette: c, shutdown, reportError });
// MNE-001-403 (#587) and MNE-001-404 (#613): the pay schedule and its
// periods, which the run above needs.
registerPayCalendarCommand(program, { palette: c, shutdown, reportError });
registerEAccountingCommand(program, { palette: c, shutdown, reportError });
registerDiotCommand(program, { palette: c, shutdown, reportError });
registerFilingWorkpaperCommand(program, { palette: c, shutdown, reportError });
// MNE-001-577 (#308): the record of a monthly IVA return a person already filed;
// MNE-001-629: and of the amended return that replaces it (`filing correct`).
registerFilingRecordCommand(program, { palette: c, shutdown, reportError });
// MNE-001-915 (#308): the month's IVA determination, proposed as a draft for review.
registerFilingPostCommand(program, { palette: c, shutdown, reportError });
// MNE-001-630 (#1405): that a balance in favour was asked back or offset.
registerFilingBalanceCommand(program, { palette: c, shutdown, reportError });
// MNE-001-1265 (#1331): the returns recorded for a year, with their amendments, of one client or of all.
registerFilingListCommand(program, { palette: c, shutdown, reportError });
// #1321: the monthly returns to the SAT of one month, and whether each was filed in time and for what the books say.
registerObligationCommand(program, { palette: c, shutdown, reportError });
// MNE-001-1264 (#1348): one row per client the person was granted.
registerPortfolioCommand(program, { palette: c, shutdown, reportError });
// MNE-001-980 (#1084): the US Form 941 of a quarter, line by line, kept as one filing until it is filed.
registerFilingPrepareCommand(program, { palette: c, shutdown, reportError });
// MNE-001-982 (#1084): one worker's W-2 of a year, box by box, the SSN masked.
registerW2PrepareCommand(program, { palette: c, shutdown, reportError });
// MNE-001-982 part 2: the W-3 of a year against its four Forms 941, line by line.
registerW2ReconcileCommand(program, { palette: c, shutdown, reportError });
// MNE-001-457 (#622): the profit coefficient of a filed annual return, which
// the ISR of the workpaper above cannot settle without.
registerAnnualFigureCommand(program, { palette: c, shutdown, reportError });
// MNE-001-298 (#111): the PTU of the year, proposed at close as a draft from
// the three figures of LISR art. 9 the accountant captures with their source.
registerPtuCommand(program, { palette: c, shutdown, reportError });
// MNE-001-934 (#1402): the annual ISR of each worker (LISR art. 97), read from the
// paychecks of the year, with who is left out and why.
registerIsrCommand(program, { palette: c, shutdown, reportError });
// MNE-001-300 (#111): the year's current income tax, proposed at close as a
// draft for review from the fiscal result the accountant captures.
registerIncomeTaxProvisionCommand(program, { palette: c, shutdown, reportError });
// MNE-001-850 (#1422): the annual ISR workpaper, from the accounting result to
// the fiscal result, with the items the accountant captures with their source.
registerAnnualIncomeTaxWorkpaperCommand(program, { palette: c, shutdown, reportError });
// MNE-001-884 (#1464): the inventory counted at year end, proposed as a draft
// that takes the inventory account to it against cost of sales.
registerAnnualInventoryCommand(program, { palette: c, shutdown, reportError });
// MNE-001-328 (#123): the figures of the law with their validity and source, and
// the import that loads them with their official source and refuses an overlap.
registerLegalParameterCommand(program, { palette: c, shutdown, reportError });
// MNE-001-306 (#308): the INPC series of table 065, loaded from a file the user
// supplies with its base and source, listed, and checked for missing months.
registerInpcCommand(program, { palette: c, shutdown, reportError });
// F08a. Registra DOS familias: `isn` (las tasas estatales y su cálculo) y
// `tax-deposit` (el pasivo patronal, que lleva IMSS e INFONAVIT además del
// ISN — colgarlo de `isn` habría sido mentira).
registerPayrollIsnCommands(program, { palette: c, shutdown, reportError });
// F08. `garnishments` was the last payroll output table with no writer in
// `src/`: the payslip, the deduction lines and the whole CCPA cascade read it
// and no path could put a row in it, so filing a court order meant hand SQL
// following a column comment that until migration 075 returned zero.
registerGarnishmentCommand(program, { palette: c, shutdown, reportError });
// MNE-001-066 (#306): the payroll roll at the terminal, over the same
// employee service as the API.
registerEmployeeCommand(program, { palette: c, shutdown, reportError });
// MNE-001-070 (#306): the paycheck and the month's quota sheet, over the same
// services as GET /paychecks/:id and POST /sua.
registerPayslipCommand(program, { palette: c, shutdown, reportError });
registerImssCommand(program, { palette: c, shutdown, reportError });
registerCashFlowCommand(program, { palette: c, shutdown, reportError });
registerStatementCommand(program, { palette: c, shutdown, reportError });
registerTieOutCommand(program, { palette: c, shutdown, reportError });
registerAuditCommand(program, { palette: c, shutdown, reportError });
// G4b · el barrido de entregas SALIENTES. Cuelga de `subscription`·`suscripcion`,
// que es la familia de SALIDA del catálogo — `webhooks`·`ganchos` es la de
// ENTRADA (tokens cuyas entregas se registran) y son tablas distintas: el
// mismo sustantivo para las dos cosas habría sido el defecto de nombre que
// esta casa lleva un mes cazando en otras formas.
const subscription = describeCommand(
  program.command('subscription').alias('suscripcion'),
  'help.subscription.description'
);
registerWebhookSweepCommand(subscription, { palette: c, shutdown, reportError });
registerBackupCommand(program, { palette: c, shutdown, reportError });
// MNE-001-969: the key file of the vault on the firm's own machine.
registerVaultCommand(program, { palette: c, shutdown, reportError });
registerConfigCommand(program, { palette: c, shutdown, reportError });
registerReportCommand(program, { palette: c, shutdown, reportError });
registerLedgerCommand(program, { palette: c, shutdown, reportError });
registerCfdiCommand(program, { palette: c, shutdown, reportError });
registerRepCommand(program, { palette: c, shutdown, reportError });
registerAiCommand(program, { palette: c, shutdown, reportError });
registerUsageCommand(program, { palette: c, shutdown, reportError });
registerStatusCommand(program, { palette: c, shutdown, reportError });
registerJobsCommand(program, { palette: c, shutdown, reportError, makeRunAgentTurn });
registerSkillsCommand(program, { palette: c, shutdown, reportError });
registerWebhooksCommand(program, { palette: c, shutdown, reportError });
registerInitCommand(program, { palette: c, shutdown, reportError });
registerCloseCommand(program, { palette: c, shutdown, reportError });
// W0 · the web gateway's operator entry. It loads src/gateway only when the
// leaf runs, and skips the database through NO_DB_COMMAND_PATHS.
registerWebCommand(program, { palette: c, shutdown, reportError });
// Va el ÚLTIMO a propósito: su guion se genera del árbol vivo en tiempo de
// acción, así que el orden de registro no lo condiciona, pero registrarlo al
// final deja escrito que completa todo lo de arriba y no un árbol a medias.
registerCompletionCommand(program, { palette: c, shutdown, reportError });
// Lectura pura: recorre el árbol EN MEMORIA y escribe un guion en stdout, sin
// abrir la base ni tocar nada de fuera. Toda hoja declara —a lo que no declara
// no se le aplica ninguna compuerta y el auditor no puede decir nada de ello—
// y una hoja NUEVA declara junto a su registro, no en la tabla de retrofit.
//
// DEUDA ANOTADA: el sitio de la casa es junto al `.command('completion')`,
// dentro de completion-command.ts. Está aquí porque registerCompletionCommand
// no devuelve el comando y ese archivo lo escribe otra mano; migrarla es mover
// la declaración y borrar la búsqueda.
const completionCmd = (program.commands as Command[]).find((cmd) => cmd.name() === 'completion');
// Local by nature: the script is for the shell of the machine that asks for it.
if (completionCmd) declareRisk(completionCmd, { risk: 'lectura', agent: true, remote: 'local-only' });

// Las declaraciones de riesgo que faltaban, sobre el árbol ya completo.
//
// Va aquí y no antes porque necesita el programa entero montado: 49 de las 106
// hojas no declaraban nada, y a lo que no declara no se le aplica ninguna
// compuerta. Respeta lo que ya declaró junto a su comando.
declararPendientes(program);

// ============================================================
// LA RAÍZ NO SE TRAGA EL TECLEO
// chat es isDefault, así que commander le entrega CUALQUIER token
// desconocido de la raíz: `mnemosine balanza` moría con «too many
// arguments for chat» aunque balanza sea un alias real un nivel
// abajo, y el sugeridor de commander (que sí corre en los
// subniveles: `entity lst` → Did you mean list?) nunca veía la
// raíz. Esta compuerta decide ANTES de parsear:
//   · token registrado en la raíz          → pasa intacto
//   · registrado salvo por los acentos     → se reescribe al
//     canónico («póliza» ejecuta poliza: un contador teclea la
//     palabra como se escribe, no como la registró el programador)
//   · desconocido                          → comando desconocido +
//     la sugerencia más cercana (raíz y un nivel abajo, para que
//     balanza apunte a `report balanza`) y USAGE (2), nunca chat
// ============================================================

/**
 * NFD separa la letra de su marca y sin marcas «póliza» y «poliza» son la
 * misma palabra. Cubre también el otro sentido: una terminal que emite NFD
 * (macOS) produce bytes distintos para el mismo tecleo compuesto.
 */
export function normalizarToken(token: string): string {
  return token.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

/** Levenshtein corta (sin transposición): basta para dedazos de comando. */
export function distanciaDeEdicion(a: string, b: string): number {
  const previa: number[] = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diagonal = previa[0];
    previa[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const costo = a[i - 1] === b[j - 1] ? 0 : 1;
      const sustituir = diagonal + costo;
      diagonal = previa[j];
      previa[j] = Math.min(previa[j] + 1, previa[j - 1] + 1, sustituir);
    }
  }
  return previa[b.length];
}

export interface ComandoRegistrado {
  /** El nombre o alias tal como se teclea. */
  clave: string;
  /** Cómo invocarlo desde la raíz (para un subcomando: `padre hijo`). */
  invocacion: string;
}

/**
 * La raíz y un nivel abajo. El segundo nivel entra solo como material de
 * SUGERENCIA: los alias en español viven ahí (`report balanza`) y son
 * exactamente lo que un contador teclea suelto en la raíz.
 */
export function comandosRegistrados(programa: Command): ComandoRegistrado[] {
  const lista: ComandoRegistrado[] = [];
  for (const cmd of programa.commands) {
    for (const clave of [cmd.name(), ...cmd.aliases()]) {
      lista.push({ clave, invocacion: clave });
    }
    for (const sub of cmd.commands) {
      for (const clave of [sub.name(), ...sub.aliases()]) {
        lista.push({ clave, invocacion: `${cmd.name()} ${clave}` });
      }
    }
  }
  return lista;
}

export type VeredictoDeRaiz =
  | { tipo: 'pasa' }
  | { tipo: 'canonico'; nombre: string }
  | { tipo: 'desconocido'; sugerencia: string | null };

export function veredictoDeRaiz(
  token: string | undefined,
  comandos: ComandoRegistrado[]
): VeredictoDeRaiz {
  // Sin token o con flag, los flujos legales de chat no cambian: el desnudo
  // sigue cayendo en chat y las opciones globales las juzga commander.
  // `help` es el comando implícito de commander y no figura en .commands.
  if (!token || token.startsWith('-') || token === 'help') return { tipo: 'pasa' };
  const raices = comandos.filter((c) => c.clave === c.invocacion);
  if (raices.some((c) => c.clave === token)) return { tipo: 'pasa' };
  const normal = normalizarToken(token);
  const porAcentos = raices.find((c) => normalizarToken(c.clave) === normal);
  if (porAcentos) return { tipo: 'canonico', nombre: porAcentos.clave };

  // Umbral de commander (suggestSimilar): a lo más 3 ediciones y similitud
  // mayor a 0.4; empates al orden alfabético para que la salida sea estable.
  //
  // CUANDO HAY EMPATE, SE OFRECEN LAS DOS. El desempate alfabético hacía la
  // salida estable pero elegía por el usuario, y desde F07b hay palabras que
  // viven en dos familias: «balanza» es la de comprobación (`report`) y
  // también la del Anexo 24 (`e-accounting`). Quien la teclea suele querer la
  // primera, pero «suele» no es saber, y adivinar mal a alguien que ya está
  // perdido lo manda más lejos. Se listan las candidatas empatadas, en orden
  // alfabético para que la salida siga siendo estable.
  let mejorDistancia = Infinity;
  let empatadas: string[] = [];
  for (const candidato of comandos) {
    if (candidato.clave.length <= 1) continue;
    const claveNormal = normalizarToken(candidato.clave);
    const distancia = distanciaDeEdicion(normal, claveNormal);
    const largo = Math.max(normal.length, claveNormal.length);
    if (distancia > 3 || (largo - distancia) / largo <= 0.4) continue;
    if (distancia < mejorDistancia) {
      mejorDistancia = distancia;
      empatadas = [candidato.invocacion];
    } else if (distancia === mejorDistancia && !empatadas.includes(candidato.invocacion)) {
      empatadas.push(candidato.invocacion);
    }
  }
  empatadas.sort();
  const sugerencia =
    empatadas.length === 0 ? null : empatadas.length === 1 ? empatadas[0] : empatadas.join(' o ');
  return { tipo: 'desconocido', sugerencia };
}

// Exported for scripts/generate-cli-reference.ts, which walks the command
// tree to emit the agent-facing CLI reference without spawning the binary.
export { program };

/**
 * Process-level setup the entry block runs before parsing. A one-shot
 * command is one unit of work: a warning about the same document says
 * nothing new the second time (#327). The chat REPL opens a fresh scope on
 * every turn (runChatTurn), so a warning that recurs in a later turn is
 * printed again.
 */
export function prepareCliProcess(): void {
  beginWarningScope();
}

/** One chat turn is one unit of work for the warning dedupe (#327). */
export function runChatTurn(
  session: Pick<LlmSession, 'runTurn'>,
  text: string,
  signal?: AbortSignal
): Promise<string> {
  beginWarningScope();
  return session.runTurn(text, signal);
}

// Parse only when executed as the entrypoint (tsx / node dist are CJS, where
// require.main identifies it). Importing this module — the entry-flow spec
// pulls the exported pure helpers — must not launch the CLI.
if (typeof require !== 'undefined' && typeof module !== 'undefined' && require.main === module) {
  void (async () => {
    prepareCliProcess();
    toleratesAReaderThatLeaves();
    followEntityLanguage((entityLocale) =>
      // Startup already warned about an unusable value above the entity.
      pinPrintedLanguage(languageOfLocale(resolveLocale({ entityLocale, onWarning: () => undefined })))
    );
    const argv = [...process.argv];
    const veredicto = veredictoDeRaiz(argv[2], comandosRegistrados(program));
    if (veredicto.tipo === 'canonico') argv[2] = veredicto.nombre;
    // Before anything can refuse the line: the hook that records the parsed
    // options does not run for a line that is refused (MNE-001-787).
    setErrorOutput(outputFlagsOf(argv.slice(2), program, veredicto.tipo !== 'desconocido'));
    if (veredicto.tipo === 'desconocido') {
      // Antes de abrir base o túnel alguno: un tecleo desconocido termina aquí
      // con el contrato de USAGE, en vez de viajar hasta chat y morir con un
      // «too many arguments for chat» que no nombra el problema.
      // Las mismas dos claves que traducen lo que escribe Commander cuando el
      // tecleo SÍ llega hasta él (`localizeCommanderError`, kernel/help.ts):
      // esta compuerta ataja antes, y las dos puertas tienen que decir lo mismo
      // en el mismo idioma o el usuario ve dos binarios distintos.
      const unknown = { key: 'cli.error.unknown_command', params: { name: argv[2] ?? '' } } as const;
      const suggestion = veredicto.sugerencia
        ? ({ key: 'cli.error.did_you_mean', params: { suggestion: veredicto.sugerencia } } as const)
        : null;
      if (machineErrorOutput()) {
        const lines = suggestion ? [{ ...suggestion, prefix: '→ ' }] : [];
        writeErrorEnvelope(usageError({ ...unknown, lines }), ExitCode.USAGE);
      } else {
        stderr.write(ce.red(`${t(unknown.key, unknown.params)}\n`));
        if (suggestion) stderr.write(`${t(suggestion.key, suggestion.params)}\n`);
      }
      // Por shutdown como todo el resto. Aquí todavía no hay base abierta y
      // el cierre no tiene nada que drenar, pero la salida del proceso tiene
      // UNA puerta: dejar una excepción a la vista es cómo vuelve el bicho.
      await shutdown(ExitCode.USAGE);
      return;
    }
    try {
      await program.parseAsync(argv);
    } catch (err) {
      if (err instanceof SalidaDeCommander) {
        // Ya está todo escrito: `error()` vuelca su línea en stderr ANTES de
        // salir, y --help/--version imprimieron lo suyo. reportError aquí
        // duplicaría el mensaje y encima le colgaría un remedio inventado.
        await shutdown(err.codigo);
        return;
      }
      reportError(err);
      // exitCodeFor y no un 1 fijo: un CliError que se escapa de su acción
      // trae su código puesto, y perderlo justo en la puerta es el mismo
      // daño que arriba, sólo que un piso más abajo.
      await shutdown(exitCodeFor(err));
    }
  })();
}
