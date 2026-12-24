import * as readline from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import type { Command } from 'commander';
import { resolveEntity, type AgentContext } from '../ai/context.js';
import { resolveReviewer, type Reviewer } from '../ai/draft-service.js';
import { hasPermission } from '../auth/roles.js';
import { query } from '../database/connection.js';
import { getPendingBoard, type PendingBoard } from '../ai/pending-service.js';
import {
  seedPolicies,
  listPolicies,
  listPending,
  resolvePolicy,
  dismissPolicy,
  reopenPolicy,
  explainPolicy,
  policyWording,
  type PolicyContext,
  type PolicyExplanation,
  type PolicyLink,
  type PolicyRow,
} from '../services/policy/policy-service.js';
import { JURISDICTIONS, jurisdictionOf } from '../services/jurisdiction/jurisdiction.js';
import { listPolicyHistory, type PolicyHistoryRow } from '../services/policy/policy-history.js';
import { getPolicySpec, policyAppliesIn } from '../services/policy/pending-catalog.js';
import { previewFor } from '../services/policy/policy-preview.js';
import { whyUnreadable } from '../services/policy/answer-check.js';
import { changePolicyHint, isUnknownPolicyValue } from '../services/policy/policy-hint.js';
import { panelTranslator, previewText } from '../i18n/panel-text.js';
import { specWording } from '../services/policy/policy-text-key.js';
import { getLanguage, t } from '../i18n/index.js';
import {
  argumentByKey, declareRisk, describeCommand, exitCodeFor, notFound, optionByKey, render, usageError, withOutput,
  type RenderOptions, type Row,
} from './kernel/index.js';
import { calendarDateIn } from '../utils/calendar-date.js';
import { ForbiddenError, textIn } from '../utils/errors.js';
import { zoneFor } from '../services/policy/today.js';
import { ambiguityQuestion, interpretPolicyAnswer, resolveAmbiguity } from './policy-answer.js';

// ============================================================
// `mnemosine pending` COMMAND
// A single question: "what do I need to do?". It joins two
// distinct things:
//   1. WORK: what awaits action (drafts, questions, notices),
//      each with the command that resolves it.
//   2. DEFINITIONS: policy decisions the system cannot make on
//      its own. While open, we operate with the declared
//      default and they stay visible here.
// ============================================================

export interface PendingCommandDeps {
  color: { dim: (s: string) => string; bold: (s: string) => string; cyan: (s: string) => string };
  colorErr: { dim: (s: string) => string; red: (s: string) => string };
  shutdown: (code: number) => Promise<never>;
  reportError: (err: unknown) => void;
  ask: (rl: readline.Interface, prompt: string) => Promise<string | null>;
}

type Palette = PendingCommandDeps['color'];

/**
 * Reads an option from the subcommand or, failing that, from its parent.
 * Commander v15 assigns an option declared on BOTH levels to the parent,
 * so a subcommand's own `opts` arrives empty — regardless of where the
 * user typed the flag. Reading both levels makes
 * `pending --entity X definir k v` and `pending definir k v --entity X`
 * behave the same.
 */
function optOf<T>(
  opts: Record<string, unknown>,
  command: unknown,
  key: string
): T | undefined {
  if (opts[key] !== undefined) return opts[key] as T;
  const parent = (command as { parent?: { opts?: () => Record<string, unknown> } })?.parent;
  return parent?.opts?.()[key] as T | undefined;
}


/**
 * The panel scope of every `pending` verb: the entity `--entity` resolved,
 * never the bare tenant (T6 · #93).
 *
 * `define` used to preview against the entity and resolve against the
 * tenant, so the accountant was shown one company's evidence and the gate
 * opened on all of them; `dismiss` and `reopen` touched every entity's row.
 * One function, so the preview, the listing and the write cannot drift
 * apart again.
 */
function panelScope(ctx: AgentContext): { tenantId: string; entityId: string } {
  return { tenantId: ctx.tenantId, entityId: ctx.entityId };
}

/**
 * The scope a `pending` verb acts on (MNE-001-324): `panelScope` without
 * `--jurisdiction`; with it, the tenant row of that jurisdiction, which every
 * entity of it without an answer of its own reads.
 *
 * The entity in context must be of that jurisdiction: it is the one the
 * preview is shown on and the one that anchors the tenant, so a write for
 * the United States is never previewed on a Mexican company.
 */
function writeScope(ctx: AgentContext, given: string | undefined): PolicyContext {
  if (given === undefined) return panelScope(ctx);
  const code = given.trim().toUpperCase();
  if (!Object.hasOwn(JURISDICTIONS, code)) {
    throw usageError({ key: 'pending.jurisdiction.invalid', params: { value: given } });
  }
  const fiscal = jurisdictionOf({ incorporation_country: ctx.country, accounting_standard: ctx.accountingStandard }).fiscal;
  if (fiscal !== code) {
    throw usageError({ key: 'pending.jurisdiction.other_entity', params: { code, entity: ctx.entityName, fiscal } });
  }
  return { tenantId: ctx.tenantId, jurisdiction: fiscal };
}

/**
 * A key that does not apply in the scope's jurisdiction is not this scope's
 * question (MNE-001-325): `define`, `dismiss` and `reopen` refuse it before
 * writing anything, so a Delaware company never stores an answer about REP
 * receipts. The jurisdiction is the tenant scope's, else the entity's.
 */
function assertApplies(ctx: AgentContext, scope: PolicyContext, key: string): void {
  const code = doesNotApplyIn(ctx, scope, key);
  if (code) throw usageError({ key: 'pending.jurisdiction.not_applicable', params: { key, code } });
}

/** The jurisdiction of the scope when the key does not apply there; else NULL. */
function doesNotApplyIn(ctx: AgentContext, scope: PolicyContext, key: string): string | null {
  const spec = getPolicySpec(key);
  const code =
    scope.jurisdiction ??
    jurisdictionOf({ incorporation_country: ctx.country, accounting_standard: ctx.accountingStandard }).fiscal;
  return spec && !policyAppliesIn(spec, code) ? code : null;
}

/**
 * Whether `reopen` may act on a key that does not apply in the scope: only on
 * an answer it inherits and nobody can read, which a reader that still asks for
 * the key stops at (MNE-001-1276).
 */
async function assertReopens(ctx: AgentContext, scope: PolicyContext, key: string): Promise<void> {
  if (doesNotApplyIn(ctx, scope, key) && (await explainPolicy(scope, key)).unreadable) return;
  assertApplies(ctx, scope, key);
}

/**
 * Who answers the panel (ADR-0006, MNE-001-1276): an active user whose
 * permissions carry `settings:manage`. The entities a login may open are not
 * looked at here: `init` and `user create` leave that list empty.
 */
async function panelAdministrator(ctx: AgentContext, email: string | undefined, key: string): Promise<Reviewer> {
  const reviewer = await resolveReviewer(ctx.tenantId, email);
  const { rows } = await query<{ permissions: unknown }>(
    'SELECT permissions FROM users WHERE id = $1 AND tenant_id = $2 AND is_active = true',
    [reviewer.userId, ctx.tenantId]
  );
  const granted = Array.isArray(rows[0]?.permissions) ? (rows[0].permissions as string[]) : [];
  if (!hasPermission(granted, 'settings:manage')) {
    throw new ForbiddenError({ key: 'error.FORBIDDEN.policy_answer_not_admin', params: { user: reviewer.email, policy: key } });
  }
  return reviewer;
}

/** The answers in force of a scope that no reader takes, with why and how to answer again; nothing when all read. */
export function renderUnreadable(rows: PolicyRow[], c: Palette): string[] {
  const found = rows.flatMap((row) => {
    const why = whyUnreadable(row);
    return why ? [{ key: row.key, why: why.localized() }] : [];
  });
  if (found.length === 0) return [];
  const out = ['', c.bold(t('pending.policies.unreadable_heading', { count: found.length }))];
  for (const { key, why } of found) {
    out.push(`⚠ ${c.bold(key)}`, ...wrapLines('   ', '   ', why));
    out.push(c.dim(`   ${t('pending.policies.unreadable_fix', { fix: textIn(changePolicyHint(key), getLanguage()) })}`));
  }
  return out;
}

/** The line that says a write landed on the tenant row of a jurisdiction. */
function scopeLine(scope: PolicyContext, c: Palette): string[] {
  return scope.jurisdiction ? [c.dim(t('pending.jurisdiction.scope', { code: scope.jurisdiction }))] : [];
}

// ─── Work board ───

/**
 * Renders the pending work. It distinguishes "there is work" from
 * "warnings only": a credential about to expire is not a task to resolve
 * today, and mixing them makes the counter ignore both.
 */
export function renderBoard(board: PendingBoard, entityName: string, c: Palette): string[] {
  const out: string[] = [];
  if (board.items.length === 0) {
    out.push(c.bold(`${entityName}: `) + t('pending.board.empty'));
    return out;
  }

  const header =
    board.totalWork > 0
      ? t('pending.board.work', { count: board.totalWork })
      : t('pending.board.warnings_only');
  out.push(c.bold(`${entityName}: `) + header);

  for (const item of board.items) {
    const icon = item.warning ? '⚠' : '·';
    out.push(`${icon} ${item.summary}${item.command ? c.dim(`  →  ${item.command}`) : ''}`);
    for (const ex of item.examples ?? []) {
      out.push(c.dim(`    · ${ex}`));
    }
  }
  return out;
}

// ─── Definitions agenda ───

const CATEGORY_ICON: Record<string, string> = {
  contable: '📊', fiscal: '⚖', seguridad: '🔒', operativa: '⚙', comercial: '💼',
};

const WRAP_WIDTH = 72;

/**
 * Wraps `text` to WRAP_WIDTH columns: `head` opens the first line, `hang`
 * carries every continuation. Returns RAW strings — the caller paints them,
 * because not every wrapped line on these screens is dim (the question is
 * not) and a wrapper that also chose the color could only serve one of them.
 *
 * This is the core `field` used to be. It was extracted the day the same
 * screen turned out to print THREE long things unwrapped, not one.
 */
function wrapLines(head: string, hang: string, text: string): string[] {
  const lines: string[] = [];
  let current = '';
  for (const word of text.split(/\s+/).filter(Boolean)) {
    if (current && `${current} ${word}`.length > WRAP_WIDTH) {
      lines.push(current);
      current = word;
    } else {
      current = current ? `${current} ${word}` : word;
    }
  }
  if (current) lines.push(current);
  return lines.map((l, i) => (i === 0 ? head : hang) + l);
}

/**
 * A labelled paragraph, wrapped with a hanging indent under its label.
 *
 * The catalog's prose runs to whole paragraphs — `whyAsking` for
 * `catalogo_entidad_no_mexicana` is four hundred characters — and a
 * four-hundred-character line reflowed by the terminal restarts at column
 * zero, which loses the indentation that says "this belongs to that key".
 * The wizard already wraps for the same reason (`wrap` in
 * `cli/init/s4-policies.ts`); this is the second copy, and it applies to
 * EVERY long field on BOTH screens that show a decision — the `pending -v`
 * listing and the `pending define <key>` prompt.
 *
 * That last clause used to be a lie this comment told. It claimed `impact`
 * was covered while the `define` prompt printed it raw, and "every long
 * field" while the QUESTION and the OPTION LABELS — the two lines the
 * accountant actually reads to decide — were never wrapped at all.
 * Measured against the catalog, none of the three is a corner case:
 *   · impact:   21 of 21 over WRAP_WIDTH, longest 406
 *   · question: 13 of 21 over WRAP_WIDTH, longest 98
 *   · options:  19 of 55 over the usable width, longest 97
 *
 * One declared exception, and it is not laziness: the `preview` lines
 * arrive from `policy-preview.ts` ALREADY laid out — bullets and aligned
 * amounts — and re-flowing them would destroy the alignment that makes
 * them readable. They are composed short for exactly that reason.
 */
function field(label: string, text: string, c: Palette, indent = '   '): string[] {
  const head = `${indent}${label}: `;
  return wrapLines(head, ' '.repeat(head.length), text).map((l) => c.dim(l));
}

/**
 * The explanatory layer of ONE decision: why the system is asking, what it
 * will do with the answer, what skipping actually costs, and what the
 * question looks like against this company's OWN data.
 *
 * The catalog has carried those three fields (`whyAsking`, `whatIDo`,
 * `ifSkipped`) and `previewFor` has existed all along, and both were spent
 * in a single place — `init`, on day one, when `xml_documents` is empty and
 * every preview degrades to silence by design. They belong wherever someone
 * is actually deciding, which is `pending -v` and the `pending define`
 * prompt; hence one function used by both instead of a second copy that
 * drifts.
 *
 * `preview` arrives already resolved: see `renderPolicies`.
 */
export function renderExplanation(
  key: string,
  c: Palette,
  preview: string[] = [],
  indent = '   '
): string[] {
  const spec = getPolicySpec(key);
  const wording = spec ? specWording(spec, panelTranslator()) : undefined;
  const out: string[] = [];
  if (wording?.whyAsking) out.push(...field(t('pending.policies.label.why'), wording.whyAsking, c, indent));
  if (wording?.whatIDo) out.push(...field(t('pending.policies.label.what'), wording.whatIDo, c, indent));
  if (wording?.ifSkipped) out.push(...field(t('pending.policies.label.if_skipped'), wording.ifSkipped, c, indent));
  // Silence, not a placeholder: with no history there is nothing useful to
  // say, and `policy-preview.ts` returns [] rather than invent an example.
  if (preview.length > 0) {
    out.push(c.dim(`${indent}${t('pending.policies.label.in_your_data')}`));
    for (const line of preview) out.push(c.dim(`${indent}  ${line}`));
  }
  return out;
}

/**
 * Renders the policy decisions still to be defined.
 *
 * `previews` arrives ALREADY RESOLVED rather than being fetched here, and
 * the function stays synchronous. Each preview is a database query; making
 * this formatter async would bury a round-trip inside a pure string
 * builder, force every caller to await it, and serialize what `renderAll`
 * can fire in parallel. Keeping it out also means the explanatory layer is
 * testable without a database.
 *
 * A key absent from `previews`, or present with no lines, prints NOTHING —
 * no header, no placeholder. That is `policy-preview.ts`'s own rule: with
 * no history there is nothing useful to say, and an invented example is
 * worse than silence.
 */
export function renderPolicies(
  rows: PolicyRow[],
  c: Palette,
  opts: { verbose?: boolean; previews?: Record<string, string[]> } = {}
): string[] {
  if (rows.length === 0) return [c.dim(t('pending.policies.none'))];
  const out: string[] = [];
  for (const p of rows) {
    const icon = CATEGORY_ICON[p.category] ?? '·';
    const using = p.default_value
      ? c.dim(t('pending.policies.operating_with', { value: p.default_value }))
      : c.dim(t('pending.policies.no_default'));
    out.push(`${icon} ${c.bold(p.key)}${using}`);
    // The wording lives in the CATALOG, not in the row: the database keeps
    // the STATE, and a text copied at seed time goes stale the moment the
    // catalog is reworded. `policyWording` is the one place that decides
    // (catalog for a live key, the row's snapshot only for an orphan), so
    // nothing below reads the row's seeded text columns. Same rule as the
    // wizard.
    const wording = policyWording(p, panelTranslator());
    // The header line above is deliberately NOT wrapped: key plus default
    // value reaches 60 characters on the longest policy in the catalog.
    out.push(...wrapLines('   ', '   ', wording.question));
    if (opts.verbose) {
      out.push(...field(t('pending.policies.label.impact'), wording.impact, c));
      out.push(...renderExplanation(p.key, c, opts.previews?.[p.key] ?? []));
      if (wording.defaultRationale) {
        out.push(...field(t('pending.policies.label.why_default'), wording.defaultRationale, c));
      }
      // Continuations hang at a FIXED indent, not under the value: values
      // run to 22 characters, and hanging under them would push the line
      // back out of the column we just defended.
      for (const o of wording.options) {
        out.push(...wrapLines('     · ', '       ', `${o.value} — ${o.label}`).map((l) => c.dim(l)));
      }
    }
  }
  return out;
}

/** Full view: work + definitions. Shared with the chat. */
export async function renderAll(
  ctx: AgentContext,
  c: Palette,
  opts: { verbose?: boolean } = {},
  /** The panel scope listed (MNE-001-325): the entity's, or with `--jurisdiction` that tenant answer. */
  scope: PolicyContext = panelScope(ctx)
): Promise<string[]> {
  const out: string[] = [];
  const [board] = await Promise.all([getPendingBoard(ctx), seedPolicies({ tenantId: ctx.tenantId })]);
  const policies = await listPending(scope);

  out.push(...renderBoard(board, ctx.entityName, c));
  out.push(...renderUnreadable(await listPolicies(scope), c));

  if (policies.length > 0) {
    // Only verbose asks for previews: each one is a query against this
    // entity's own history, and the short listing shows none of them.
    let previews: Record<string, string[]> | undefined;
    if (opts.verbose) {
      const resolved = await Promise.all(
        policies.map(
          async (p) =>
            [
              p.key,
              await previewFor(p.key, {
                entityId: ctx.entityId,
                tenantId: ctx.tenantId,
                currency: ctx.currency,
                text: previewText(),
                jurisdiction: p.asked_jurisdiction,
              }),
            ] as const
        )
      );
      previews = Object.fromEntries(resolved);
    }

    out.push('');
    out.push(
      c.bold(t('pending.policies.heading', { count: policies.length })) +
        c.dim(t('pending.policies.heading_note'))
    );
    out.push(...scopeLine(scope, c));
    out.push(...renderPolicies(policies, c, { ...opts, previews }));
    out.push(c.dim(`  ${t('pending.policies.define_hint')}`));
  }
  return out;
}

export function registerPendingCommands(program: Command, deps: PendingCommandDeps): void {
  // `colorErr` stays in the deps shape (mnemosine passes it to every
  // registrar) but has no reader here any more: the one stderr line it
  // painted is now a CliError, and `reportError` owns that ink.
  const { color: c, shutdown, reportError, ask } = deps;

  const cmd = describeCommand(program.command('pending').alias('pendientes'), 'help.pending.description');
  optionByKey(cmd, '-e, --entity <idOrName>', 'help.pending.option.entity');
  optionByKey(cmd, '-v, --verbose', 'help.pending.option.verbose');
  optionByKey(cmd, '-a, --all', 'help.pending.option.all');
  optionByKey(cmd, '--jurisdiction <code>', 'help.pending.option.jurisdiction');
  cmd
    .action(async (opts: { entity?: string; verbose?: boolean; all?: boolean; jurisdiction?: string }, command: unknown) => {
      try {
        const ctx = await resolveEntity(opts.entity);
        const scope = writeScope(ctx, optOf<string>(opts, command, 'jurisdiction'));
        console.log('');
        for (const line of await renderAll(ctx, c, { verbose: opts.verbose }, scope)) {
          console.log(line);
        }

        if (opts.all) {
          const closed = (await listPolicies(scope)).filter(
            (r) => r.status !== 'pending'
          );
          if (closed.length > 0) {
            console.log(c.bold(`\n${t('pending.policies.already_defined')}`));
            // A zone nobody can read is on the list above; these dates take the panel's default.
            const zone = await zoneFor(ctx).catch((err: unknown) => {
              if (isUnknownPolicyValue(err)) return zoneFor(null);
              throw err;
            });
            for (const p of closed) {
              const icon = p.status === 'resolved' ? '✔' : '✘';
              const date = p.resolved_at ? calendarDateIn(zone, new Date(p.resolved_at)) : '';
              console.log(
                `${icon} ${c.bold(p.key)} = ${p.resolved_value ?? t('pending.policies.dismissed_value')}` +
                  c.dim(` · ${p.resolved_by ?? ''} · ${date}`)
              );
              if (p.resolution_notes) console.log(c.dim(`   ${p.resolution_notes}`));
            }
          }
        }
        console.log('');
        await shutdown(0);
      } catch (err) {
        reportError(err);
        await shutdown(exitCodeFor(err));
      }
    });

  const define = describeCommand(cmd.command('define').aliases(['definir']), 'help.pending.define.description');
  argumentByKey(define, '<key>', 'help.pending.define.argument.key');
  argumentByKey(define, '[value]', 'help.pending.define.argument.value');
  optionByKey(define, '-e, --entity <idOrName>', 'help.pending.define.option.entity');
  optionByKey(define, '-u, --user <email>', 'help.pending.define.option.user');
  optionByKey(define, '-n, --note <text>', 'help.pending.define.option.note');
  optionByKey(define, '--jurisdiction <code>', 'help.pending.define.option.jurisdiction');
  define.addHelpText('after', () => `\n${t('help.pending.define.footer')}\n`);
  define
    .action(async (key: string, value: string | undefined, opts: { entity?: string; user?: string; note?: string; jurisdiction?: string }, command: unknown) => {
      let rl: readline.Interface | undefined;
      try {
        const ctx = await resolveEntity(optOf<string>(opts, command, 'entity'));
        const scope = writeScope(ctx, optOf<string>(opts, command, 'jurisdiction'));
        assertApplies(ctx, scope, key);
        const reviewer = await panelAdministrator(ctx, optOf<string>(opts, command, 'user'), key);
        await seedPolicies({ tenantId: ctx.tenantId });

        const pending = await listPending(scope);
        const p = pending.find((x) => x.key === key);
        if (!p) {
          // A key that does not exist is NOT_FOUND (3) by the exit-code
          // contract, and the remedy travels inside the message because
          // `reportError` prints a CliError already redacted. Throwing also
          // narrows `p` for the rest of the block, which is what the `p!`
          // assertions below were paying for.
          throw notFound(t('pending.define.not_found', { key }));
        }

        let chosen = value;
        if (!chosen) {
          const wording = policyWording(p, panelTranslator());
          // ONE list for both halves of the prompt: the numbered lines printed
          // below and the number-to-value lookup after the answer. Printing
          // the catalog's list and indexing the row's would save a value the
          // accountant never saw next to the number they typed.
          const options = wording.options;
          console.log('');
          for (const l of wrapLines('', '', wording.question)) console.log(c.bold(l));
          for (const l of field(t('pending.policies.label.impact'), wording.impact, c, '')) console.log(l);
          // The moment of the decision deserves the same explanation the
          // listing gives — and the preview against this entity's own data,
          // which is the whole reason `previewFor` exists. Built from the
          // same `panelScope` the write below uses.
          const preview = await previewFor(key, { ...panelScope(ctx), currency: ctx.currency, text: previewText(), jurisdiction: p.asked_jurisdiction });
          for (const l of renderExplanation(key, c, preview, '')) console.log(l);
          options.forEach((o, i) => {
            const head = `  ${i + 1}) `;
            for (const l of wrapLines(head, ' '.repeat(head.length), `${o.value} — ${o.label}`)) {
              console.log(l);
            }
          });
          console.log(c.dim(`  ${t('pending.define.input_hint')}`));
          rl = readline.createInterface({ input: stdin, output: stdout });
          const raw = await ask(rl, c.cyan('value> '));
          const answer = (raw ?? '').trim();
          if (!answer) {
            rl.close();
            console.log(c.dim(t('pending.define.cancelled')));
            await shutdown(0);
            return;
          }
          // A position only when the answer is a canonical integer, and a
          // question — not a guess — when it is also another option's value.
          // See src/cli/policy-answer.ts for the four keys where guessing
          // saved a value nobody typed.
          let interpreted = interpretPolicyAnswer(answer, options);
          while (interpreted.kind === 'ambiguous') {
            console.log(c.dim(ambiguityQuestion(interpreted)));
            const reply = resolveAmbiguity((await ask(rl, c.cyan('p/v> '))) ?? '', interpreted);
            if (reply === null) {
              rl.close();
              console.log(c.dim(t('pending.define.cancelled')));
              await shutdown(0);
              return;
            }
            if (reply !== undefined) interpreted = { kind: 'chosen', value: reply };
          }
          rl.close();
          chosen = interpreted.value;
        }

        const followUp = await resolvePolicy(scope, key, chosen, reviewer.email, optOf<string>(opts, command, 'note'));
        const remaining = (await listPending(scope)).length;
        console.log(t('pending.define.done', { key: c.bold(key), value: chosen }));
        for (const line of scopeLine(scope, c)) console.log(line);
        for (const line of followUp) console.log(`  ${line}`);
        console.log(c.dim(t('pending.define.remaining', { count: remaining })));
        await shutdown(0);
      } catch (err) {
        rl?.close();
        reportError(err);
        await shutdown(exitCodeFor(err));
      }
    });

  const dismiss = describeCommand(cmd.command('dismiss').aliases(['descartar']).argument('<key>'), 'help.pending.dismiss.description');
  optionByKey(dismiss, '-e, --entity <idOrName>', 'help.pending.dismiss.option.entity');
  optionByKey(dismiss, '-u, --user <email>', 'help.pending.dismiss.option.user');
  optionByKey(dismiss, '-n, --note <text>', 'help.pending.dismiss.option.note');
  optionByKey(dismiss, '--jurisdiction <code>', 'help.pending.dismiss.option.jurisdiction');
  dismiss.addHelpText('after', () => `\n${t('help.pending.dismiss.footer')}\n`);
  dismiss
    .action(async (key: string, opts: { entity?: string; user?: string; note?: string; jurisdiction?: string }, command: unknown) => {
      try {
        const ctx = await resolveEntity(optOf<string>(opts, command, 'entity'));
        const scope = writeScope(ctx, optOf<string>(opts, command, 'jurisdiction'));
        assertApplies(ctx, scope, key);
        const reviewer = await panelAdministrator(ctx, optOf<string>(opts, command, 'user'), key);
        await dismissPolicy(scope, key, reviewer.email, optOf<string>(opts, command, 'note'));
        console.log(t('pending.dismiss.done', { key }));
        for (const line of scopeLine(scope, c)) console.log(line);
        await shutdown(0);
      } catch (err) {
        reportError(err);
        await shutdown(exitCodeFor(err));
      }
    });

  const reopen = describeCommand(cmd.command('reopen').aliases(['reabrir']).argument('<key>'), 'help.pending.reopen.description');
  optionByKey(reopen, '-e, --entity <idOrName>', 'help.pending.reopen.option.entity');
  optionByKey(reopen, '-u, --user <email>', 'help.pending.reopen.option.user');
  optionByKey(reopen, '--jurisdiction <code>', 'help.pending.reopen.option.jurisdiction');
  reopen.addHelpText('after', () => `\n${t('help.pending.reopen.footer')}\n`);
  reopen
    .action(async (key: string, opts: { entity?: string; user?: string; jurisdiction?: string; reason?: string }, command: unknown) => {
      try {
        const ctx = await resolveEntity(optOf<string>(opts, command, 'entity'));
        const scope = writeScope(ctx, optOf<string>(opts, command, 'jurisdiction'));
        await assertReopens(ctx, scope, key);
        const reviewer = await panelAdministrator(ctx, optOf<string>(opts, command, 'user'), key);
        await reopenPolicy(scope, key, reviewer.email, opts.reason);
        console.log(t('pending.reopen.done', { key }));
        for (const line of scopeLine(scope, c)) console.log(line);
        await shutdown(0);
      } catch (err) {
        reportError(err);
        await shutdown(exitCodeFor(err));
      }
    });

  // MNE-001-1342: one decision, or every answer it has had. A read: it seeds nothing.
  const show = describeCommand(cmd.command('show').alias('ver'), 'help.pending.show.description');
  argumentByKey(show, '<key>', 'help.pending.show.argument.key');
  optionByKey(show, '-e, --entity <idOrName>', 'help.pending.show.option.entity');
  optionByKey(show, '--jurisdiction <code>', 'help.pending.show.option.jurisdiction');
  optionByKey(show, '--history', 'help.pending.show.option.history');
  withOutput(show);
  declareRisk(show, { risk: 'lectura', agent: true, remote: 'server', fileOutputs: ['output'] });
  show.addHelpText('after', () => `\n${t('help.pending.show.footer')}\n`);
  show
    .action(async (key: string, opts: RenderOptions & Record<string, unknown>, command: unknown) => {
      try {
        const ctx = await resolveEntity(optOf<string>(opts, command, 'entity'));
        const scope = writeScope(ctx, optOf<string>(opts, command, 'jurisdiction'));
        // A key that left the catalog still shows its history: an entry of its time may rest on it.
        const history = await listPolicyHistory(scope, key);
        if (!getPolicySpec(key) && history.length === 0) throw notFound(t('pending.explain.not_found', { key }));
        const now = await explainPolicy(scope, key);
        // Without the flag, the row that governs: the last one of the most specific link that holds a row.
        const governs = now.links.find((l) => l.state !== 'absent' && l.state !== 'out_of_scope')?.link;
        const rows = opts.history ? history : history.filter((h) => h.scope === governs).slice(-1);
        if (isMachine(opts)) render(historyRows(key, rows), { ...opts, idField: 'effective_from' });
        else for (const line of renderHistory(now, ctx.entityName, rows, await zoneFor(ctx), c)) console.log(line);
        await shutdown(0);
      } catch (err) {
        reportError(err);
        await shutdown(exitCodeFor(err));
      }
    });

  // MNE-001-325: where the value of a key comes from. A read: it seeds nothing.
  const explain = describeCommand(cmd.command('explain').alias('explicar'), 'help.pending.explain.description');
  argumentByKey(explain, '<key>', 'help.pending.explain.argument.key');
  optionByKey(explain, '-e, --entity <idOrName>', 'help.pending.explain.option.entity');
  optionByKey(explain, '--jurisdiction <code>', 'help.pending.explain.option.jurisdiction');
  withOutput(explain);
  declareRisk(explain, { risk: 'lectura', agent: true });
  explain.addHelpText('after', () => `\n${t('help.pending.explain.footer')}\n`);
  explain
    .action(async (key: string, opts: RenderOptions & Record<string, unknown>, command: unknown) => {
      try {
        const ctx = await resolveEntity(optOf<string>(opts, command, 'entity'));
        const scope = writeScope(ctx, optOf<string>(opts, command, 'jurisdiction'));
        if (!getPolicySpec(key)) throw notFound(t('pending.explain.not_found', { key }));
        const e = await explainPolicy(scope, key);
        if (isMachine(opts)) render(cascadeRows(e), { ...opts, idField: 'link' });
        else for (const line of renderCascade(e, ctx.entityName, c)) console.log(line);
        await shutdown(0);
      } catch (err) {
        reportError(err);
        await shutdown(exitCodeFor(err));
      }
    });
}

/** The screen for a person; any other shape (--json, --format, -o, --fields, -q) is rows, under the output contract. */
const isMachine = (o: RenderOptions): boolean =>
  Boolean(o.json || (o.format ?? 'table') !== 'table' || o.output || o.fields || o.quiet);

/** The history as rows: what `pending show --json` and every non-table format print. */
export function historyRows(key: string, rows: readonly PolicyHistoryRow[]): Row[] {
  return rows.map((h) => ({
    effective_from: h.effectiveFrom.toISOString(),
    event: h.event,
    value: h.value,
    decided_by: h.decidedBy,
    reason: h.reason,
    scope: h.scope,
    carried_over: h.carriedOver,
    key,
  }));
}

/**
 * `pending show`: the value in use and, under it, each answer with the day it
 * governs from, who gave it and why (MNE-001-1342). Pure: the caller prints it.
 */
export function renderHistory(e: PolicyExplanation, entityName: string, rows: readonly PolicyHistoryRow[], zone: string, c: Palette): string[] {
  const code = e.jurisdiction;
  const out = [c.bold(t('pending.explain.heading', { key: e.key, scope: scopeText(e, entityName) }))];
  out.push(t('pending.show.value', { value: e.effective.value }));
  if (rows.length === 0) out.push(c.dim(t('pending.show.never_answered')));
  for (const h of rows) {
    out.push(
      t(`pending.show.row.${h.event}`, {
        date: calendarDateIn(zone, h.effectiveFrom), value: h.value ?? '', known: h.value === null ? 'no' : 'yes',
        by: h.decidedBy ?? t('pending.show.by_unknown'),
      }) + c.dim(` · ${linkLabel(h.scope, code)}`)
    );
    if (h.reason) out.push(...wrapLines('   ', '   ', h.reason).map((l) => c.dim(l)));
    if (h.carriedOver) out.push(c.dim(`   ${t('pending.show.carried_over')}`));
  }
  return out;
}

/** The five links as rows: what `--json` and every non-table format print. */
export function cascadeRows(e: PolicyExplanation): Row[] {
  return e.links.map((l, i) => ({
    n: i + 1,
    link: l.link,
    state: l.state,
    value: l.value ?? '',
    answers: l.link === e.effective.link,
    unreadable: l.link === e.effective.link && e.unreadable !== null,
    shadowed: e.shadowed?.by === l.link,
    key: e.key,
    jurisdiction: e.jurisdiction ?? '',
    applies: e.applies,
  }));
}

const LINK_ORDER: readonly PolicyLink[] = [
  'entity', 'tenant_jurisdiction', 'tenant', 'jurisdiction_default', 'universal_default',
];

/** The name of a link, with the jurisdiction it was read for. */
function linkLabel(link: PolicyLink, code: string | null): string {
  return t(`pending.explain.link.${link}`, { code: code ?? '—' });
}

/** The scope a key was read in: one entity, or the tenant answer of a jurisdiction. */
const scopeText = (e: PolicyExplanation, entityName: string): string => e.links[0].state === 'out_of_scope'
  ? t('pending.explain.scope.jurisdiction', { code: e.jurisdiction ?? '—' })
  : t('pending.explain.scope.entity', { entity: entityName, code: e.jurisdiction ?? '—' });

/**
 * `pending explain`: the five links of one key, the one that answered marked
 * with an arrow, and why it was that one (MNE-001-325). Pure: the caller
 * prints it.
 */
export function renderCascade(e: PolicyExplanation, entityName: string, c: Palette): string[] {
  const code = e.jurisdiction;
  const out = [c.bold(t('pending.explain.heading', { key: e.key, scope: scopeText(e, entityName) }))];
  const labels = LINK_ORDER.map((l, i) => `${i + 1}. ${linkLabel(l, code)}`);
  const width = Math.max(...labels.map((l) => l.length));
  e.links.forEach((l, i) => {
    const state = t(`pending.explain.state.${l.state}`, { value: l.value ?? '' });
    const line = `${labels[i].padEnd(width)}  ${state}`;
    out.push(l.link === e.effective.link ? `→ ${line}` : c.dim(`  ${line}`));
  });
  out.push('');
  out.push(t('pending.explain.value', { value: e.effective.value, n: LINK_ORDER.indexOf(e.effective.link) + 1 }));
  out.push(c.dim(t(`pending.explain.why.${e.effective.link}`, { code: code ?? '—' })));
  if (e.unreadable) {
    out.push(...wrapLines('', '', t('pending.explain.unreadable', { why: e.unreadable.localized() })));
    out.push(t('pending.policies.unreadable_fix', { fix: textIn(changePolicyHint(e.key), getLanguage()) }));
  }
  if (e.shadowed) {
    out.push(
      c.dim(
        t('pending.explain.shadowed', { by: linkLabel(e.shadowed.by, code), answer: linkLabel(e.shadowed.answer, code) })
      )
    );
  }
  if (!e.applies) out.push(c.dim(t('pending.explain.not_applicable', { code: code ?? '—' })));
  return out;
}

/** Singular alias: another module of the project imports this name. */
export const registerPendingCommand = registerPendingCommands;
