import { resolveEntity } from '../../ai/context.js';
import {
  seedPolicies,
  listPending,
  listPolicies,
  resolvePolicy,
  policyWording,
  type PolicyContext,
  type PolicyRow,
} from '../../services/policy/policy-service.js';
import { previewFor } from '../../services/policy/policy-preview.js';
import { panelTranslator, previewText } from '../../i18n/panel-text.js';
import { getLanguage, t } from '../../i18n/index.js';
import { reasonOf, textIn } from '../../utils/errors.js';
import { jurisdictionOf } from '../../services/jurisdiction/jurisdiction.js';
import { specWording } from '../../services/policy/policy-text-key.js';
import { getPolicySpec } from '../../services/policy/pending-catalog.js';
import type { CheckIdentity, CheckResult } from '../../ai/doctor-service.js';
import type { SectionContext, SectionStatus, SetupSection } from './section.js';
import { ambiguityQuestion, interpretPolicyAnswer, resolveAmbiguity } from '../policy-answer.js';

/**
 * ONE LANGUAGE FOR CHROME AND PANEL TEXT. The wizard's own labels ("Why I ask:",
 * "In your data:", ...) and the panel's question, options and preview all come
 * from the catalogue in the active language (MNE-001-479), so neither can be
 * painted in another language beside the other. The note handed to
 * `resolvePolicy` is the one English literal left: it is stored with the
 * answer, and what is stored stays as written.
 */
// ============================================================
// S4 · ACCOUNTING POLICIES
// The decisions the system cannot make on its own because they
// depend on the firm's judgment. Each one is presented with:
//   · why I need it (what I cannot decide alone)
//   · what I will do with the answer
//   · what it looks like in THIS company's own data
//   · what happens if it is skipped
//
// Nothing is mandatory: every policy has a declared default, so
// skipping leaves the system working and the decision visible in
// `mnemosine pending`.
// ============================================================

/**
 * The two checks this section reports. `POLICY_CATALOG` measures whether the
 * panel exists at all and how much of it is still on defaults; the second one
 * measures something narrower and worse — the handful of defaults that change
 * how an invoice reaches the books. Two questions, two ids, and neither of
 * them derived from its label: see `CheckIdentity` in doctor-service.
 */
export const POLICY_CATALOG: CheckIdentity = {
  id: 'policy-panel-seeded',
  get name(): string {
    return t('doctor.check.policy_panel_seeded');
  },
};
export const HIGH_IMPACT_POLICIES: CheckIdentity = {
  id: 'booking-policies-on-defaults',
  get name(): string {
    return t('doctor.check.booking_policies_on_defaults');
  },
};

/**
 * The scope the wizard reads and answers: the whole firm. For a company outside
 * Mexico, the firm's row of its jurisdiction (MNE-001-1276): the universal row
 * offers the universal options, and an answer among those may be one the
 * company's own jurisdiction does not have.
 */
function wizardScope(entity: { tenantId: string; country: string; accountingStandard: string }): PolicyContext {
  const { fiscal } = jurisdictionOf({ incorporation_country: entity.country, accounting_standard: entity.accountingStandard });
  return fiscal === 'MX' ? { tenantId: entity.tenantId } : { tenantId: entity.tenantId, jurisdiction: fiscal };
}

/** A policy the wizard chooses to raise now, with its context ready. */
interface PreparedQuestion {
  row: PolicyRow;
  preview: string[];
}

export class PoliciesSection implements SetupSection {
  readonly id = 'politicas' as const;
  get title(): string {
    return t('init.policies.title');
  }
  /** Never blocks setup: every policy has a working default. */
  readonly required = false;

  async status(): Promise<SectionStatus> {
    try {
      const ctx = await resolveEntity(undefined);
      const all = await listPolicies(wizardScope(ctx));
      if (all.length === 0) return 'missing';
      const pending = all.filter((p) => p.status === 'pending').length;
      if (pending === 0) return 'ok';
      return pending === all.length ? 'missing' : 'partial';
    } catch {
      return 'missing';
    }
  }

  async configure(ctx: SectionContext): Promise<void> {
    let entity;
    try {
      entity = await resolveEntity(ctx.flags.entity);
    } catch {
      ctx.print(`  ${t('init.policies.no_entity')}`);
      return;
    }

    await seedPolicies({ tenantId: entity.tenantId });
    const scope = wizardScope(entity);
    const pending = await listPending(scope);

    if (pending.length === 0) {
      ctx.print(`  ${t('init.policies.all_defined')}`);
      return;
    }

    ctx.print('');
    ctx.print(`  ${t('init.policies.intro_count', { count: pending.length })}`);
    ctx.print(`  ${t('init.policies.intro_firm')}`);
    ctx.print('');
    ctx.print(`  ${wrap(t('init.policies.intro_skip', { command: 'mnemosine pending' }), 68, '  ')}`);

    // --yes mode: it must not ask. Report what is left on defaults and move on.
    if (!ctx.rl || ctx.flags.yes) {
      ctx.print('');
      ctx.print(`  ${t('init.policies.non_interactive', { count: pending.length })}`);
      for (const p of pending) {
        ctx.print(`    · ${p.key} = ${p.default_value ?? t('init.policies.none')}`);
      }
      return;
    }

    // Prepare previews in parallel: each is a query and the wizard should
    // not stall between questions.
    const prepared: PreparedQuestion[] = await Promise.all(
      pending.map(async (row) => ({
        row,
        preview: await previewFor(row.key, {
          entityId: entity.entityId,
          tenantId: entity.tenantId,
          currency: entity.currency,
          text: previewText(),
          jurisdiction: row.asked_jurisdiction,
        }),
      }))
    );

    let answered = 0;
    for (let i = 0; i < prepared.length; i++) {
      const result = await this.askOne(ctx, prepared[i], i + 1, prepared.length, scope);
      if (result === 'quit') {
        ctx.print('');
        ctx.print(`  ${t('init.policies.stopping')}`);
        break;
      }
      if (result === 'answered') answered++;
    }

    const left = (await listPending(scope)).length;
    ctx.print('');
    const rest =
      left > 0 ? t('init.policies.still_open', { left, command: 'mnemosine pending' }) : t('init.policies.nothing_open');
    ctx.print(`  ${t('init.policies.defined', { answered, total: prepared.length })} ${rest}`);
  }

  /** Presents one decision and records the answer. */
  private async askOne(
    ctx: SectionContext,
    q: PreparedQuestion,
    index: number,
    total: number,
    scope: PolicyContext
  ): Promise<'answered' | 'skipped' | 'quit'> {
    const { row, preview } = q;

    // The wording lives in the CATALOG, not in the row: the database keeps
    // the STATE (pending/resolved/value), and a text copied at seed time
    // goes stale the moment the catalog is reworded. `policyWording` decides
    // where question, impact and options come from — the row's snapshot only
    // for a key the catalog no longer has — so this screen and `pending`
    // cannot disagree about it. `whyAsking`/`whatIDo`/`ifSkipped` are not
    // part of that wording and still come from the spec.
    const spec = getPolicySpec(row.key);
    const wording = policyWording(row, panelTranslator());
    const question = wording.question;
    const extra = spec ? specWording(spec, panelTranslator()) : undefined;
    const why = extra?.whyAsking ?? wording.impact;
    const what = extra?.whatIDo;
    // The same list is printed below and indexed by the typed number.
    const options = wording.options;

    ctx.print('');
    ctx.print(`  ── ${index}/${total} · ${question}`);

    // Explain BEFORE asking: the user should not have to guess why the
    // system wants this, nor what it will do with it.
    ctx.print('');
    ctx.print(labelled(t('init.policies.why_i_ask'), why));
    if (what) ctx.print(labelled(t('init.policies.what_i_do'), what));

    if (preview.length > 0) {
      ctx.print('');
      ctx.print(`     ${t('init.policies.in_your_data')}`);
      for (const line of preview) ctx.print(`       ${line}`);
    }

    ctx.print('');
    options.forEach((o, i) => {
      const isDefault = o.value === row.default_value;
      ctx.print(`     ${i + 1}) ${o.label}${isDefault ? `   ${t('init.policies.current_default')}` : ''}`);
    });
    ctx.print(`     ${t('init.policies.enter_keeps', { value: String(row.default_value) })}`);

    // `askLine` keeps Enter ('') apart from end of input (null); `askText`
    // folds an empty line into null, which here would read as «stop asking».
    // A harness that only provides `askText` feeds '' for Enter itself.
    const ask = ctx.askLine ?? ctx.askText;
    const raw = await ask('     > ');
    if (raw === null) return 'quit';
    const answer = raw.trim();

    if (answer === '') {
      if (extra?.ifSkipped) ctx.print(`     ${t('init.policies.left_open', { text: extra.ifSkipped })}`);
      return 'skipped';
    }
    if (answer.toLowerCase() === 'q') return 'quit';

    // Same interpretation as `pending define` (src/cli/policy-answer.ts): a
    // canonical integer is a position, anything else is what was typed, and
    // an integer that is also another option's value is asked, not guessed.
    let interpreted = interpretPolicyAnswer(answer, options);
    while (interpreted.kind === 'ambiguous') {
      ctx.print(`     ${ambiguityQuestion(interpreted)}`);
      const replyRaw = await ask('     p/v > ');
      if (replyRaw === null) return 'quit';
      const reply = resolveAmbiguity(replyRaw, interpreted);
      if (reply === null) return 'skipped';
      if (reply !== undefined) interpreted = { kind: 'chosen', value: reply };
    }
    const chosen = interpreted.value;

    try {
      await resolvePolicy(
        scope,
        row.key,
        chosen,
        ctx.flags.user ?? 'init',
        'Defined during setup'
      );
      ctx.print(`     ✔ ${row.key} = ${chosen}`);
      return 'answered';
    } catch (err) {
      ctx.print(`     ${t('init.policies.could_not_save', { message: textIn(reasonOf(err), getLanguage()) })}`);
      return 'skipped';
    }
  }

  async verify(): Promise<CheckResult[]> {
    const checks: CheckResult[] = [];
    try {
      const entity = await resolveEntity(undefined);
      const all = await listPolicies(wizardScope(entity));
      const pending = all.filter((p) => p.status === 'pending');

      checks.push({
        ...POLICY_CATALOG,
        level: all.length === 0 ? 'warn' : 'ok',
        detail:
          all.length === 0
            ? t('init.policies.check.not_seeded', { init: 'mnemosine init', pending: 'mnemosine pending' })
            : t('init.policies.check.summary', { count: all.length, pending: pending.length }),
      });

      // Policies that change what reaches the books deserve a nudge.
      const highImpact = pending.filter((p) =>
        ['ingest_auto_post', 'lleva_inventarios', 'umbral_capitalizacion_mxn'].includes(p.key)
      );
      if (highImpact.length > 0) {
        checks.push({
          ...HIGH_IMPACT_POLICIES,
          level: 'warn',
          detail: t('init.policies.check.high_impact', { keys: highImpact.map((p) => p.key).join(', ') }),
        });
      }
    } catch (err) {
      checks.push({
        ...POLICY_CATALOG,
        level: 'warn',
        detail: t('init.policies.check.could_not_read', { message: err instanceof Error ? err.message : String(err) }),
      });
    }
    return checks;
  }
}

/** «     Why I ask: <text>», wrapped under itself and within 84 columns whatever the label's length. */
function labelled(label: string, text: string): string {
  const indent = ' '.repeat(5 + label.length + 1);
  return `     ${label} ${wrap(text, 84 - indent.length, indent)}`;
}

/** Wraps long text keeping the wizard's indentation. */
function wrap(text: string, width: number, indent: string): string {
  const words = text.split(/\s+/);
  const lines: string[] = [];
  let current = '';
  for (const w of words) {
    if ((current + ' ' + w).trim().length > width) {
      lines.push(current.trim());
      current = w;
    } else {
      current += ' ' + w;
    }
  }
  if (current.trim()) lines.push(current.trim());
  return lines.join('\n' + indent);
}
