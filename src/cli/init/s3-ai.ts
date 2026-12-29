import fs from 'node:fs';
import path from 'node:path';
import { createOpenAiClient } from '../../ai/providers/openai-client.js';
import Anthropic from '@anthropic-ai/sdk';
import {
  BUILTIN_PROFILES, legacyUserConfigPath, listProfiles, loadConfigFile, resolveProfile, userConfigPath, ventanaDe, writeConfigPatch,
} from '../../ai/providers/config.js';
import type { MnemosyneConfig } from '../../ai/providers/config.js';
import { checkModelProvider } from '../../ai/doctor-service.js';
import { credentialState, isLoopbackUrl, KEY_URLS } from '../../ai/providers/credential-state.js';
import { isTrialEndpoint, trialTermsLines } from '../../ai/providers/trial-endpoint.js';
import { t } from '../../i18n/index.js';
import type { CheckResult } from '../../ai/doctor-service.js';
import { takenFolderEnv, userEnvPath, writeEnvFile } from '../../config/env-file.js';
import { readEnvVar, upsertEnvVar } from './s0-infra.js';
import type { SectionContext, SectionStatus, SetupSection } from './section.js';

// ============================================================
// S3 · AI PROVIDER
// Three flavors: API key, local (detected), or subscription via
// credential helper / broker. It is tested live with TWO probes:
// chat and tool-calling — a provider that does not support tools
// is fine for conversation but not for the accounting work.
//
// Persist-after-proof: nothing is written to the config until
// the probe answers. On re-run, an already-persisted provider is
// re-probed (verify/repair) and left untouched when healthy.
// ============================================================

export type ProbeErrorCategory = 'auth' | 'connection' | 'other';

export interface ProbeResult {
  chat: boolean;
  tools: boolean;
  detail: string;
  /** Only meaningful when chat=false; lets the wizard suggest the right fix. */
  category?: ProbeErrorCategory;
}

/**
 * Maps a raw provider error onto the action the user must take:
 * auth → get/rotate the credential; connection → start/point the
 * service; other → read the message. HTTP statuses beat message
 * heuristics when the SDK exposes them (see defaultProbe).
 */
export function categorizeProbeError(detail: string): ProbeErrorCategory {
  if (
    /\b40[13]\b|unauthorized|forbidden|invalid[ _-]?(x-)?api[ _-]?key|invalid[ _-]?key|authentication|permission denied|credential/i.test(
      detail
    )
  ) {
    return 'auth';
  }
  if (
    /econnrefused|enotfound|etimedout|econnreset|eai_again|ehostunreach|fetch failed|network|timed? ?out|socket hang up|connection (error|refused)/i.test(
      detail
    )
  ) {
    return 'connection';
  }
  return 'other';
}

export interface IaDeps {
  cwd?: string;
  /** Home directory for ~/.mnemosyne/.env; default os.homedir(). */
  home?: string;
  /** Injectable: in tests no model is ever called. `model` is the one about to be saved. */
  probe?: (profileName: string, model?: string) => Promise<ProbeResult>;
  listOllamaModels?: () => Promise<string[]>;
}

export class IaSection implements SetupSection {
  readonly id = 'ia' as const;
  get title(): string {
    return t('init.ai.title');
  }
  readonly required = true;

  constructor(private readonly deps: IaDeps = {}) {}

  private get cwd(): string {
    return this.deps.cwd ?? process.cwd();
  }

  async status(): Promise<SectionStatus> {
    const c = checkModelProvider(this.cwd);
    return c.level === 'ok' ? 'ok' : c.level === 'warn' ? 'partial' : 'missing';
  }

  async verify(): Promise<CheckResult[]> {
    return [checkModelProvider(this.cwd)];
  }

  async configure(ctx: SectionContext): Promise<void> {
    const probeFn = this.deps.probe ?? defaultProbe;

    // ---- Verify/repair path: a provider persisted by a previous run is
    // re-probed, NOT reconfigured. Healthy → the config stays byte-identical
    // (re-running init must never reset working state). Unhealthy → fall
    // through to the selection flow to repair it. Explicit flags mean the
    // user wants a change, so they skip this path.
    const persisted = this.persistedDefault();
    if (persisted && !ctx.flags.provider && !ctx.flags.model) {
      const { profiles, origins } = listProfiles(this.cwd);
      const p = profiles[persisted];
      // A helper counts as ready: the probe below runs it, as the session does.
      const ready = !!p && credentialState(p, { cwd: this.cwd, home: this.deps.home, name: persisted, source: origins[persisted] }).ready;
      if (ready) {
        ctx.print(`  ${t('init.ai.verifying', { profile: persisted })}`);
        const probe = await probeFn(persisted);
        if (probe.chat) {
          ctx.print(`  ✔ ${t('init.ai.verified')}`);
          this.reportTools(ctx, probe);
          return;
        }
        this.reportFailure(ctx, persisted, probe);
        ctx.print(`  ${t('init.ai.repair')}`);
      }
    }

    // ---- Selection flow: choose → credential → model → PROBE → persist.
    let firstPass = true;
    // Bounded so a scripted/non-interactive session can never loop forever.
    for (let attempt = 0; attempt < 8; attempt++) {
      const { profiles, defaultName, origins } = listProfiles(this.cwd);

      // State of each profile: what is ready to use NOW (env may have
      // gained keys on a previous iteration). The same answer doctor and
      // `mnemosyne providers` give; it never runs a helper.
      const rows = Object.entries(profiles).map(([name, p]) => {
        const state = credentialState(p, { cwd: this.cwd, home: this.deps.home, name, source: origins[name] });
        return { name, profile: p, state, ready: state.ready, local: isLoopbackUrl(p.base_url) };
      });

      if (firstPass) {
        ctx.print(`  ${t('init.ai.available')}`);
        for (const r of rows) {
          const badge = r.ready ? '✔' : '○';
          ctx.print(`    ${badge} ${r.name.padEnd(14)} ${r.profile.model} · ${r.state.label}`);
        }
      }

      // Default suggestion: whatever already works without asking for anything.
      const flagProvider = firstPass ? ctx.flags.provider : undefined;
      const suggested =
        flagProvider ??
        rows.find((r) => r.ready && r.local)?.name ??
        rows.find((r) => r.ready)?.name ??
        defaultName;

      const chosen =
        flagProvider ??
        (await ctx.askText(`  ${t('init.ai.which_default', { suggested })} `, suggested)) ??
        suggested;
      firstPass = false;

      const row = rows.find((r) => r.name === chosen);
      if (!row) {
        ctx.print(`  ${t('init.ai.unknown', { profile: chosen })}`);
        return;
      }

      // NVIDIA's hosted trial records what it receives (MNE-001-448): its terms
      // come first, before a key, a probe or a write. Default No, which --yes keeps.
      if (isTrialEndpoint(row.profile.base_url)) {
        for (const line of trialTermsLines(chosen)) ctx.print(`  ${line}`);
        if (!(await ctx.confirm(`  ${t('providers.trial.accept_default', { profile: chosen })}`, false))) {
          ctx.print(`  ${t('providers.trial.not_saved', { profile: chosen })}`);
          return;
        }
      }

      // Credential, only when it is missing: a helper is not asked for a key.
      if (row.state.source.kind === 'missing') {
        const variable = row.state.source.variable;
        const where = row.state.source.where;
        if (where) ctx.print(`  ${t('init.ai.get_credential', { url: where })}`);
        const key = await ctx.askSecret(`  ${t('init.ai.key_prompt', { variable })} `);
        if (key) {
          const envPath = this.saveTypedKey(ctx, variable, key);
          process.env[variable] = key;
          ctx.print(`  ✔ ${t('init.ai.key_saved', { variable, path: envPath })}`);
        } else {
          ctx.print(`  ○ ${t('init.ai.no_credential', { profile: chosen })}`);
        }
      }

      // Model: if it is Ollama, offer the installed ones
      let model = ctx.flags.model;
      if (!model && row.local && (row.profile.base_url ?? '').includes('11434')) {
        const models = await (this.deps.listOllamaModels ?? defaultListOllama)();
        if (models.length > 0) {
          ctx.print(`  ${t('init.ai.ollama_models')}`);
          models.forEach((m, i) => ctx.print(`    ${i + 1}) ${m}`));
          const pick = await ctx.askText(`  ${t('init.ai.model_prompt')} `, '1');
          const idx = Math.min(Math.max(parseInt(pick ?? '1', 10) || 1, 1), models.length) - 1;
          model = models[idx];
        }
      }

      // Live probe BEFORE persisting: a default that cannot answer a
      // 1-token chat is worse than no default — it fails at first use.
      const probe = await probeFn(chosen, model);
      if (!probe.chat) {
        this.reportFailure(ctx, chosen, probe);
        if (!(await ctx.confirm(`  ${t('init.ai.try_another')}`, false))) {
          ctx.print(`  ${t('init.ai.nothing_persisted')}`);
          return;
        }
        continue;
      }

      ctx.print(`  ✔ ${t('init.ai.responds')}`);
      this.reportTools(ctx, probe);
      if (!(await this.writeConfig(ctx, chosen, model))) return;
      ctx.print(`  ✔ ${t('init.ai.default_saved', { profile: chosen })}${model ? ` · ${model}` : ''}`);
      const fromEnv = process.env.MNEMOSYNE_PROVIDER || process.env.MNEMOSINE_PROVIDER;
      if (fromEnv && fromEnv !== chosen) {
        ctx.print(`  ! ${t('init.ai.env_wins', { value: fromEnv })}`);
        ctx.print(`    ${t('init.ai.env_wins_empty', { profile: chosen })}`);
      }
      return;
    }
    ctx.print(`  ${t('init.ai.too_many')}`);
  }

  /**
   * The default_provider a previous run persisted in the config file that
   * wins here (the same file writeConfig writes), or null. listProfiles()
   * cannot be used here: it falls back to a built-in default even when nothing
   * was ever configured, which would make a fresh install look like a re-run.
   * An invalid file reads as null; listProfiles reports it right after.
   */
  private persistedDefault(): string | null {
    try {
      return loadConfigFile(this.cwd).config.default_provider ?? null;
    } catch {
      return null;
    }
  }

  /**
   * SECURITY: a key typed at the prompt is the person's own, so it goes to
   * ~/.mnemosyne/.env (0600, directory 0700) and never to the folder's ./.env,
   * which serves everyone who runs mnemosyne in that folder. The CLI loads
   * ./.env first and keeps its value even when empty, so an empty definition
   * there (as copied from .env.example) would hide the key: it is removed. A
   * non-empty one is left alone, and the person is told it wins there. A
   * ./.env that is not taken hides nothing, and is neither read nor written.
   */
  private saveTypedKey(ctx: SectionContext, variable: string, key: string): string {
    const target = userEnvPath(this.deps.home);
    const dir = path.dirname(target);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    ctx.print(`  ${t('init.ai.env_location', { path: target })}`);
    upsertEnvVar(target, variable, key, ctx.print, { home: this.deps.home });

    const local = path.join(this.cwd, '.env');
    const taken = takenFolderEnv(this.cwd, { home: this.deps.home }) !== null;
    const value = taken ? readEnvVar(local, variable) : null;
    if (value === '') {
      const isEmpty = (l: string): boolean => l.startsWith(`${variable}=`) && l.slice(variable.length + 1).trim() === '';
      const withoutEmpty = (content: string): string => content.split('\n').filter((l) => !isEmpty(l)).join('\n');
      writeEnvFile(local, withoutEmpty, { home: this.deps.home });
      ctx.print(`  ✔ ${t('init.ai.removed_empty', { variable, path: local })}`);
    } else if (value !== null) {
      ctx.print(`  ! ${t('init.ai.local_wins', { variable, path: local, cwd: this.cwd })}`);
    }
    return target;
  }

  private reportTools(ctx: SectionContext, probe: ProbeResult): void {
    if (probe.tools) {
      ctx.print(`  ✔ ${t('init.ai.tools_ok')}`);
    } else {
      ctx.print(`  ⚠ ${t('init.ai.tools_missing')}`);
      ctx.print(`     ${t('init.ai.tools_missing_fix')}`);
    }
  }

  /** Categorized failure: what broke AND what to do about it. */
  private reportFailure(ctx: SectionContext, name: string, probe: ProbeResult): void {
    ctx.print(`  ✘ ${t('init.ai.no_response', { detail: probe.detail })}`);
    const category = probe.category ?? categorizeProbeError(probe.detail);
    if (category === 'auth') {
      ctx.print(`     ${t('init.ai.cause.auth')}`);
      const { profiles } = listProfiles(this.cwd);
      const env = profiles[name]?.api_key_env;
      const where = env ? KEY_URLS[env] : undefined;
      if (where) ctx.print(`     ${t('init.ai.fresh_key', { url: where })}`);
    } else if (category === 'connection') {
      ctx.print(`     ${t('init.ai.cause.connection')}`);
      ctx.print(`     ${t('init.ai.cause.connection_more')}`);
    } else {
      ctx.print(`     ${t('init.ai.cause.other')}`);
    }
  }

  /**
   * Writes the default and the model to the config file that wins here, as
   * setLanguage does, with two differences. When no file exists it creates
   * ~/.mnemosyne/config.json, never a project file, because a project file
   * hides every user's own file in that folder. When the file that wins is a
   * project file it says who reads it and asks first (default No, which --yes
   * keeps); on No it writes the user file. A built-in gets `models.<name>`, so
   * it keeps its declared window and posture; a profile of the target file gets
   * its own `model` changed; nothing is ever copied from one file to another.
   * A user file still under the pre-rename name is the user's own file, not a
   * project one: the first save starts the new file as a copy of it (mode
   * included), so its options stay in effect, and leaves the original as is.
   * Routed through writeConfigPatch, so the strict-schema and no-secrets gates
   * apply. Returns false when nothing was written.
   */
  private async writeConfig(ctx: SectionContext, provider: string, model?: string): Promise<boolean> {
    // The reader (loadConfigFile) finds the user file through os.homedir(); so does this.
    const userFile = userConfigPath();
    const legacyFile = legacyUserConfigPath();
    const inherited = !fs.existsSync(userFile) && fs.existsSync(legacyFile) ? legacyFile : null;
    const { source } = loadConfigFile(this.cwd);
    let target = userFile;
    if (source !== null && source !== userFile && source !== inherited) {
      ctx.print(`  ! ${t('init.ai.project_readers', { cwd: this.cwd, path: source })}`);
      if (await ctx.confirm(`  ${t('init.ai.save_there', { path: userFile })}`, false)) {
        target = source;
      } else {
        ctx.print(`  ${t('init.ai.still_decides', { path: source, cwd: this.cwd })}`);
      }
    }

    const existing: MnemosyneConfig =
      target === source ? loadConfigFile(this.cwd).config : this.readUserConfig(inherited ?? userFile);
    const inTarget = Object.prototype.hasOwnProperty.call(existing.providers ?? {}, provider);
    if (!inTarget && !Object.prototype.hasOwnProperty.call(BUILTIN_PROFILES, provider)) {
      ctx.print(`  ✘ ${t('init.ai.not_copied', { profile: provider, source: String(source), target })}`);
      return false;
    }

    const patch: Record<string, unknown> = { default_provider: provider };
    if (model) patch[inTarget ? 'providers' : 'models'] = { [provider]: inTarget ? { model } : model };
    if (target === userFile) fs.mkdirSync(path.dirname(userFile), { recursive: true, mode: 0o700 });
    const seed = target === userFile ? inherited : null;
    if (seed) fs.copyFileSync(seed, userFile, fs.constants.COPYFILE_EXCL);
    try {
      writeConfigPatch(patch, this.cwd, target);
    } catch (err) {
      // A refused write must not leave a bare copy behind.
      if (seed) fs.rmSync(userFile, { force: true });
      throw err;
    }
    ctx.print(`  ✔ ${t('init.ai.saved_to', { path: target })}`);

    // Only built-ins declare a window, and they declare it for their own model.
    const declaredFor = BUILTIN_PROFILES[provider]?.model;
    const declared = ventanaDe(provider, this.cwd);
    if (model && declaredFor && model !== declaredFor && declared?.tokens !== undefined) {
      const declaredWindow = { profile: provider, tokens: declared.tokens, declared: declaredFor, model };
      ctx.print(`  ! ${t('init.ai.window', declaredWindow)}`);
      ctx.print(`    ${t('init.ai.window_fix')}`);
    }
    return true;
  }

  /** The user file's content, or {} when it does not exist yet. */
  private readUserConfig(file: string): MnemosyneConfig {
    if (!fs.existsSync(file)) return {};
    return JSON.parse(fs.readFileSync(file, 'utf-8')) as MnemosyneConfig;
  }
}

async function defaultListOllama(): Promise<string[]> {
  try {
    const res = await fetch('http://localhost:11434/api/tags', {
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as { models?: Array<{ name: string }> };
    return (data.models ?? []).map((m) => m.name);
  } catch {
    return [];
  }
}

/**
 * Real probe: a minimal chat and a call with a trivial tool. The second one
 * is the one that matters — a provider without function calling cannot query
 * the accounting, even if it chats perfectly.
 */
// 1 024 and not 64: a model that reasons before it answers can spend 64 tokens
// thinking and be reported as tool-less (inferred, not measured; MNE-001-442).
const PROBE_MAX_TOKENS = 1024;

export async function defaultProbe(profileName: string, model?: string): Promise<ProbeResult> {
  const PING_TOOL = {
    name: 'ping',
    description: 'Returns pong. Use it to confirm you can call tools.',
    input_schema: { type: 'object' as const, properties: {}, additionalProperties: false },
  };
  try {
    const profile = resolveProfile(profileName, model);

    if (profile.type === 'anthropic') {
      const client = profile.apiKey ? new Anthropic({ apiKey: profile.apiKey }) : new Anthropic();
      const res = await client.messages.create({
        model: profile.model, max_tokens: PROBE_MAX_TOKENS,
        tools: [PING_TOOL],
        messages: [{ role: 'user', content: 'Call the ping tool.' }],
      });
      return {
        chat: true,
        tools: res.content.some((b) => b.type === 'tool_use'),
        detail: `stop_reason=${res.stop_reason}`,
      };
    }

    if (profile.tools === false) {
      // Agent channel: it runs its own tools server-side, not ours.
      return { chat: true, tools: false, detail: 'profile declared tools:false' };
    }

    // The same client the session builds: environment OpenAI headers reach
    // only OpenAI's own hosts (openai-client.ts, MNE-001-445).
    const client = createOpenAiClient(profile);
    const limit =
      profile.max_tokens_param === 'max_completion_tokens'
        ? { max_completion_tokens: PROBE_MAX_TOKENS }
        : { max_tokens: PROBE_MAX_TOKENS };
    const res = await client.chat.completions.create({
      model: profile.model,
      ...limit,
      ...(profile.reasoning_effort ? { reasoning_effort: profile.reasoning_effort } : {}),
      messages: [{ role: 'user', content: 'Call the ping tool.' }],
      tools: [{
        type: 'function',
        function: { name: 'ping', description: PING_TOOL.description, parameters: PING_TOOL.input_schema },
      }],
    });
    const msg = res.choices[0]?.message;
    return {
      chat: true,
      tools: (msg?.tool_calls?.length ?? 0) > 0,
      detail: `finish_reason=${res.choices[0]?.finish_reason}`,
    };
  } catch (err) {
    // HTTP status (Anthropic & OpenAI SDK errors carry it) beats message
    // heuristics: a 401 is auth even if the body says something exotic.
    const status = (err as { status?: number }).status;
    const message = (err as Error).message;
    const category: ProbeErrorCategory =
      status === 401 || status === 403 ? 'auth' : categorizeProbeError(message);
    return { chat: false, tools: false, detail: message, category };
  }
}
