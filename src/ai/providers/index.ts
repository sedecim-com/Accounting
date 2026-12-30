import type { AgentContext } from '../context.js';
import { buildSystemBlocks } from '../system-prompt.js';
import { MnemosineAgent } from '../agent.js';
import { OpenAiCompatSession } from './openai-compat.js';
import { createOpenAiClient } from './openai-client.js';
import { createAnthropicClient } from './anthropic-client.js';
import { RecipientChangedError, resolveRecipient, sameRecipient, watchRequests, type Recipient } from './recipient.js';
import type { LlmSession, ResolvedProfile, SessionCallbacks, TurnRecipient } from './types.js';
import type { CompactionConfig, CompactionResult } from '../compaction.js';
import type { GroundingOptions } from '../grounding.js';
import type { SessionHistory } from '../session-history.js';
import {
  listProfiles,
  resolveCompactionConfig,
  resolveFailoverChain,
  resolveProfile,
} from './config.js';
import { assertWithinBudget, BudgetGuard, type BudgetStatus } from '../budget.js';
import { estimateCostUsd } from '../usage-ledger.js';
import {
  AllProvidersFailedError,
  CooldownRegistry,
  runWithFailover,
  type ProviderErrorCategory,
} from './failover.js';
import { assertTrialEndpointAllowed, isTrialEndpoint, type TrialEndpointAllowance } from './trial-endpoint.js';

export { resolveProfile, listProfiles, BUILTIN_PROFILES, configFilePaths, resolveCompactionConfig, resolveFailoverChain } from './config.js';
export { classifyProviderError, runWithFailover, CooldownRegistry } from './failover.js';
export { redactDetail } from './probe.js';
export { RecipientChangedError, recipientOf, sameRecipient } from './recipient.js';
export type { LlmSession, ResolvedProfile, ProviderProfile, SessionCallbacks, TurnRecipient } from './types.js';

// ============================================================
// SESSION FACTORY
// anthropic → MnemosineAgent (native BetaToolRunner: adaptive
//   thinking, prompt caching, thinking-block replay).
// openai-compatible → OpenAiCompatSession (manual loop over
//   Chat Completions: Hermes/Nous, Hermes Agent, Ollama, etc.).
// ============================================================

export interface CreateLlmSessionOptions {
  /**
   * History compaction. When absent it is resolved from the config file
   * (resolveCompactionConfig): auto-compaction is ON BY DEFAULT at ~150k
   * estimated tokens; `compaction.threshold_tokens: 0` in the config file
   * disables it.
   */
  compaction?: CompactionConfig;
  /**
   * Grounding backstop (see grounding.ts). Enabled by default; UNATTENDED
   * pipelines (ingest, scheduled jobs, init import) must pass
   * `{ enabled: false }` — there is no human watching the corrective turn,
   * and its extra model call would feed auto-post style hooks.
   */
  grounding?: GroundingOptions;
  /**
   * Lista blanca de herramientas por nombre (tools/superficie.ts). La
   * corrida DESATENDIDA la pasa siempre: sin ella, la sesión recibe la
   * superficie completa, que es lo correcto en la interactiva y una
   * propiedad por accidente en la desatendida.
   */
  herramientas?: readonly string[];
  /** A3 · presupuesto: directorio del mnemosine.config.json (default cwd). */
  cwd?: string;
  /** A3: aviso al 80% del presupuesto — el chat lo imprime; los jobs a stderr. */
  onBudgetWarning?: (status: BudgetStatus) => void;
  /**
   * NVIDIA's hosted trial (trial-endpoint.ts): only the eval passes this, and
   * only over its synthetic golden set. Every other unattended session on that
   * host is refused, and an attended one needs the terms accepted.
   */
  trialEndpoint?: TrialEndpointAllowance;
  /**
   * SECURITY: called with the session's credential and with every token a
   * renewing helper prints, each before it is used, so the eval's redactor
   * knows it (MNE-001-446). The failover wrapper forwards it by exclusion.
   */
  onCredential?: (token: string) => void;
  /**
   * CONTRACT: the earlier turns of the chat this session goes on with, which
   * the provider receives (model-providers, catalog-info.yaml; MNE-001-392).
   * Absent = the model starts with nothing said. Only `chat --continue` and
   * `--resume` pass it; each runner keeps what fits the window of its profile.
   */
  historial?: SessionHistory;
  /**
   * SECURITY: the session being resumed, while its turns do not go to this
   * provider. `session_search` leaves it out, or the model would ask for what
   * the first request did not carry. Asked at each search: `/new` withholds it.
   * Only a chat that goes on with a session passes it.
   */
  withheldSession?: () => string | undefined;
  /**
   * SECURITY: the recipient that was announced for the earlier turns. They leave
   * only in requests to it; the one object follows what the session finds, so
   * whoever passes it announces it again. Absent, this session tells its own.
   */
  recipient?: Recipient;
}

export async function createLlmSession(
  profile: ResolvedProfile,
  ctx: AgentContext,
  callbacks: SessionCallbacks = {},
  opts: CreateLlmSessionOptions = {}
): Promise<LlmSession> {
  // A3 · PRESUPUESTO (E5.1-e): el único punto donde nace toda sesión, así
  // que jobs, ingesta, chat e init lo heredan sin código propio. Sin
  // sección budget en el archivo, cero consultas (opt-in). La ruta
  // DESATENDIDA se autoidentifica con grounding deshabilitado — ahí el
  // default es BLOCK: «solo avisa» significa que no hay tope.
  const unattended = opts.grounding?.enabled === false;
  const { guard } = await assertWithinBudget(ctx, opts.cwd, { unattended });
  if (guard.status.state === 'warn') opts.onBudgetWarning?.(guard.status);
  // SECURITY: NVIDIA's hosted trial records what it receives (MNE-001-448).
  // Refused here, before any client exists, however the profile was chosen.
  assertTrialEndpointAllowed(profile, { unattended, allowance: opts.trialEndpoint });
  const budgeted: SessionCallbacks = {
    ...callbacks,
    onUsage: (u) => {
      guard.addSpend(estimateCostUsd(u) ?? 0);
      callbacks.onUsage?.(u);
    },
    // Said here for both runners: a chat whose first turn walks a failover
    // chain cannot know from outside which profile answered (MNE-001-392).
    onTurnComplete: (record) => callbacks.onTurnComplete?.({ ...record, answeredBy: to.who }),
  };

  const systemBlocks = await buildSystemBlocks(ctx);
  // LA COSTURA DE LA COMPACTACIÓN POR VENTANA (A5·3). Aquí se resuelve la
  // sección GLOBAL del archivo, con su marca `umbralDerivable`, y son los dos
  // runners los que la afinan contra la ventana de SU perfil
  // (compactacionParaPerfil). Esta línea es todo el enlace: pasar por aquí un
  // umbral ya fijado —o la misma sección con la marca apagada— convierte la
  // pieza entera en un no-op en producción sin que nada más lo note. Anclada de
  // lado a lado en tests/ai/providers/ventana-de-contexto.spec.ts: la sesión que
  // construye ESTA función, para el perfil de ventana pequeña, tiene que
  // compactar donde manda la ventana y no donde manda el respaldo global.
  //
  // `opts.cwd` y no process.cwd(): el presupuesto ya lee su configuración de ese
  // directorio (assertWithinBudget, arriba), y la sección `compaction` y la
  // ventana del perfil tienen que salir del MISMO archivo. Con dos directorios
  // distintos, un trabajo lanzado sobre otra carpeta leería el tope de gasto de
  // un mnemosine.config.json y el umbral de compactación de otro.
  const compaction = opts.compaction ?? resolveCompactionConfig(opts.cwd);

  if (profile.apiKey) opts.onCredential?.(profile.apiKey);
  // One recipient for the whole session: told, kept with each turn and held to.
  const to = opts.recipient ?? (await resolveRecipient(profile));
  let restarted = false;
  let changed: RecipientChangedError | undefined;
  const onRequest = (actual: Recipient, request: RequestInit): void => {
    const announced = to.binding === actual.binding;
    Object.assign(to, actual);
    const carriesTurns = opts.historial !== undefined && !restarted;
    const mayFindThem = opts.withheldSession !== undefined && opts.withheldSession() === undefined;
    if (!carriesTurns && !mayFindThem) return;
    // SECURITY: `fetch` would send the body again wherever a 307 or a 308 points.
    request.redirect = 'manual';
    if (carriesTurns && !announced) throw (changed = new RecipientChangedError(to.who));
  };
  let runner: LlmSession;
  if (profile.type === 'anthropic') {
    // SECURITY: built in anthropic-client.ts, which `mnemosine status` probes
    // with too: the profile's key or the SDK's own sources, nothing else.
    const client = createAnthropicClient(profile);
    watchRequests(client, profile, onRequest);
    runner = new MnemosineAgent(client, ctx, systemBlocks, budgeted, profile.model, profile.name, {
      compaction,
      cwd: opts.cwd,
      historial: opts.historial,
      withheldSession: opts.withheldSession,
      grounding: opts.grounding,
      herramientas: opts.herramientas,
    });
  } else {
    // SECURITY / CONTRACT: built in openai-client.ts, which keeps the
    // environment's OpenAI headers (organization, project, custom lines)
    // for OpenAI's own hosts; anywhere else only the profile's key and
    // headers go (MNE-001-445).
    const client = createOpenAiClient(profile, { onCredential: opts.onCredential });
    watchRequests(client, profile, onRequest);
    const systemText = systemBlocks.map((b) => b.text).join('\n\n');
    runner = new OpenAiCompatSession(client, profile, ctx, systemText, budgeted, {
      compaction,
      cwd: opts.cwd,
      historial: opts.historial,
      withheldSession: opts.withheldSession,
      grounding: opts.grounding,
      herramientas: opts.herramientas,
    });
  }
  /** The SDKs wrap what a request throws in an error of theirs; the change is told as it is. */
  const orChanged = async <T>(run: () => Promise<T>): Promise<T> => {
    changed = undefined;
    try {
      return await run();
    } catch (err) {
      throw changed ?? err;
    }
  };
  const session: LlmSession = {
    label: runner.label,
    get recipient() {
      return to.who;
    },
    runTurn: (userInput, signal) => orChanged(() => runner.runTurn(userInput, signal)),
    reset: () => {
      restarted = true;
      runner.reset();
    },
    compact: (signal) => orChanged(async () => (runner.compact ? runner.compact(signal) : null)),
  };
  return withBudgetGuard(session, guard);
}

/** Decorador: check() al ENTRAR a cada turno — un cruce a mitad de sesión corta sin volver a la base. */
function withBudgetGuard(session: LlmSession, guard: BudgetGuard): LlmSession {
  return {
    get label() {
      return session.label;
    },
    get recipient() {
      return session.recipient;
    },
    async runTurn(userInput: string, signal?: AbortSignal): Promise<string> {
      guard.check();
      return session.runTurn(userInput, signal);
    },
    reset(): void {
      session.reset();
    },
    async compact(signal?: AbortSignal): Promise<CompactionResult | null> {
      return session.compact ? session.compact(signal) : null;
    },
  };
}

// ============================================================
// FAILOVER-AWARE SESSION FACTORY (#29)
// Walks the profile's failover chain when SESSION-LEVEL setup or
// the FIRST turn's connection fails with a failover-eligible
// error type (auth / rate_limit / server / timeout / billing —
// see providers/failover.ts). Once a session has completed one
// turn it stays SINGLE-PROVIDER: turn-level mid-session failover
// is future work and is deliberately not faked here — a live
// conversation's history is not portable across wire formats.
// ============================================================

export interface FailoverSessionOptions extends CreateLlmSessionOptions {
  /** --model override; applied to the REQUESTED profile only, never to fallbacks. */
  model?: string;
  /**
   * SECURITY: the one recipient of every turn of `historial`, when there was one
   * and it is known. A fallback receives them only if it is that one, by its
   * address and not just by its name (MNE-001-392). A fallback is chosen by an
   * error, after the question is typed: nobody can be asked first, so any other
   * one starts without the earlier turns. The requested profile receives them as
   * `chat` announced it, from the `recipient` of this session: if it is another by
   * the time it is asked, the turn fails with RecipientChangedError and nothing is sent.
   */
  historyHeldBy?: TurnRecipient | null;
  /** The session those turns are of: whoever does not receive them cannot search it either, and after `/new` nobody can. */
  historySession?: string;
  /** Warning hook: `provider` is about to be asked, and the earlier turns do not go to it. */
  onHistoryWithheld?: (provider: string) => void;
  /** Warning hook: "provider X failed (rate_limit), trying Y". */
  onFailover?: (from: string, errorType: string, to: string) => void;
  /** Config lookup directory (defaults to process.cwd()). */
  cwd?: string;
  /** Test seams: session construction + cooldown registry injection. */
  sessionFactory?: (
    profile: ResolvedProfile,
    ctx: AgentContext,
    callbacks: SessionCallbacks,
    opts: CreateLlmSessionOptions
  ) => Promise<LlmSession>;
  cooldowns?: CooldownRegistry;
}

/**
 * Creates an LlmSession that resolves its provider lazily on the FIRST
 * turn: the failover chain of `profileName` (or the configured default) is
 * walked with runWithFailover — session construction plus the first
 * runTurn are one attempt — and the first profile that completes the turn
 * becomes THE session's provider for its whole life. Non-eligible errors
 * (refusal / overflow / aborted / unknown) re-throw immediately and are
 * never shopped to another provider (fail closed on anything the model
 * could have influenced).
 */
export async function createLlmSessionWithFailover(
  profileName: string | undefined,
  ctx: AgentContext,
  callbacks: SessionCallbacks = {},
  opts: FailoverSessionOptions = {}
): Promise<LlmSession> {
  const cwd = opts.cwd ?? process.cwd();
  const name = profileName || listProfiles(cwd).defaultName;
  const chain = resolveFailoverChain(name, cwd);
  // A fallback is chosen by an error, not by a person who read NVIDIA's trial
  // terms: the walk never moves into the hosted endpoint (MNE-001-448).
  const walk = chain.filter((p, i) => i === 0 || !isTrialEndpoint(p.base_url));
  const notTried = chain.filter((p) => !walk.includes(p)).map((p) => p.name);
  const make = opts.sessionFactory ?? createLlmSession;
  // SE REENVÍA POR EXCLUSIÓN, NO POR ENUMERACIÓN, y la diferencia era una fuga.
  //
  // Este objeto listaba cuatro campos a mano y `herramientas` no estaba entre
  // ellos. Medido ejecutando buildTools: la corrida desatendida pasa
  // SUPERFICIE_DESATENDIDA_SANDBOX —23 herramientas— y al constructor llegaba
  // `undefined`, así que recibía las 25. Las dos de más son `external_pull` y
  // `external_diff_trial_balance`: LECTURAS CONTRA EL SISTEMA DEL CLIENTE CON
  // SU CREDENCIAL. Es decir, `jobs run-due` SIN `--live` tenía el brazo
  // externo de todos modos, y la compuerta que S0.3 construyó quedaba
  // derrotada por un literal de cuatro campos.
  //
  // Enumerar es el defecto, no el campo: el que se olvidó fue el quinto y el
  // sexto se habría olvidado igual. Se quitan las opciones PROPIAS del
  // failover y se reenvía el resto, así que un campo nuevo de
  // CreateLlmSessionOptions viaja por construcción y uno nuevo del failover
  // obliga a tocar esta línea, que es visible en el diff.
  let restarted = false;
  const {
    model: _model, onFailover: _onFailover, sessionFactory: _factory, cooldowns: _cooldowns,
    historyHeldBy: _heldBy, historySession: _session, onHistoryWithheld: _onWithheld, ...heredadas
  } = opts;
  const sessionOpts: CreateLlmSessionOptions = heredadas;

  // No fallbacks configured → plain single-provider session, created eagerly
  // (same behavior as createLlmSession, credential errors surface now).
  if (chain.length === 1) {
    const only = resolveProfile(name, opts.model, cwd);
    if (!opts.historySession) return make(only, ctx, callbacks, sessionOpts);
    const session = await make(only, ctx, callbacks, {
      ...sessionOpts, withheldSession: () => (restarted ? opts.historySession : undefined),
    });
    return {
      get label() {
        return session.label;
      },
      get recipient() {
        return session.recipient;
      },
      runTurn: (userInput, signal) => session.runTurn(userInput, signal),
      reset(): void {
        restarted = true;
        session.reset();
      },
      async compact(signal?: AbortSignal): Promise<CompactionResult | null> {
        return session.compact ? session.compact(signal) : null;
      },
    };
  }

  const onFailoverEvent = (event: { provider: string; errorType: ProviderErrorCategory; nextProvider?: string }) => {
    if (event.nextProvider) opts.onFailover?.(event.provider, event.errorType, event.nextProvider);
  };

  // The requested one, told once: what the notice says is what its requests are held to.
  const announced = await resolveRecipient({ ...chain[0], model: opts.model ?? chain[0].model });
  let live: LlmSession | null = null;
  // Reflect the --model override in the label from the START: the banner and
  // the `[entity · label]` header are printed before the first turn runs, and
  // the override applies only to the head profile (never to fallbacks), so the
  // pre-turn label must show the requested model, not the profile's default.
  let liveLabel = `${name} · ${opts.model ?? chain[0].model}`;

  const firstTurn = async (userInput: string, signal?: AbortSignal): Promise<string> => {
    const { result } = await runWithFailover<{ session: LlmSession; text: string }>(
      walk,
      async (candidate) => {
        // Setup (credential resolution + construction) and the first turn's
        // connection are ONE attempt: either can trip the walk.
        const resolved = resolveProfile(
          candidate.name,
          candidate.name === name ? opts.model : undefined,
          cwd
        );
        const requested = candidate.name === name;
        const recipient = requested ? announced : await resolveRecipient(resolved);
        const ask = async (mayRead: boolean): Promise<{ session: LlmSession; text: string }> => {
          // Said before the request goes out, and also when the requested profile
          // is cooling down and is not asked at all.
          if (sessionOpts.historial && !mayRead) opts.onHistoryWithheld?.(candidate.name);
          // Its own copy of the history: a candidate that fails halfway must not
          // leave the next one a conversation it already changed.
          const session = await make(resolved, ctx, callbacks, {
            ...sessionOpts,
            recipient,
            historial: mayRead ? structuredClone(sessionOpts.historial) : undefined,
            ...(opts.historySession && {
              withheldSession: () => (restarted || !mayRead ? opts.historySession : undefined),
            }),
          });
          return { session, text: await session.runTurn(userInput, signal) };
        };
        if (requested) return ask(true);
        const held = sameRecipient(opts.historyHeldBy, recipient.who);
        return ask(held).catch((err: unknown) => {
          // It is not who it was taken for, and nobody announces a fallback: it goes on without them.
          if (held && err instanceof RecipientChangedError) return ask(false);
          throw err;
        });
      },
      { onFailover: onFailoverEvent, cooldowns: opts.cooldowns, signal }
    ).catch((err: unknown) => {
      if (!(err instanceof AllProvidersFailedError) || notTried.length === 0) throw err;
      throw new AllProvidersFailedError(
        `${err.message}; not tried: ${notTried.join(', ')} (NVIDIA's hosted trial, never a fallback)`,
        err.failures
      );
    });
    live = result.session;
    liveLabel = result.session.label;
    return result.text;
  };

  return {
    get label() {
      return liveLabel;
    },
    get recipient() {
      return live ? live.recipient : announced.who;
    },
    async runTurn(userInput: string, signal?: AbortSignal): Promise<string> {
      // Single-provider once live: later turns never re-walk the chain.
      if (live) return live.runTurn(userInput, signal);
      return firstTurn(userInput, signal);
    },
    reset(): void {
      // Before the first turn there is no session to empty: the history a
      // resumed chat still waits to send goes too, or /new would not be new.
      restarted = true;
      sessionOpts.historial = undefined;
      live?.reset();
    },
    async compact(signal?: AbortSignal): Promise<CompactionResult | null> {
      return live?.compact ? live.compact(signal) : null;
    },
  };
}
