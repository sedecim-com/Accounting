import { query } from '../database/connection.js';
import { getPeriodCloseStatus, pendingAiDraftsInPeriod } from '../services/accounting/period-close.js';
import type { PeriodCloseChecklistItem } from '../services/accounting/period-close.js';
import type { Language } from '../i18n/index.js';
import type { AgentContext } from './context.js';

// ============================================================
// MONTH-END CLOSE ASSISTANT
// The accounting engine already knows HOW to close a period
// (period-close.ts: checklist, blocking issues, soft/hard).
// What was missing is the layer that answers "which period do I
// close now, and what is missing for it" — plus the AI queues:
// drafts waiting for review and questions blocking classification.
// The drafts dated in the period are a blocker of the engine itself
// since decision review #1500, so REST refuses them as the CLI does.
// ============================================================

export interface ClosablePeriod {
  id: string;
  period_name: string;
  period_number: number;
  start_date: string;
  end_date: string;
  status: string;
  year_number: number;
  /** true = its end date already passed: it is due to be closed. */
  overdue: boolean;
}

/** AI-side blockers: the engine does not see drafts or questions. */
export interface AiBlockers {
  pendingDrafts: number;
  pendingQuestions: number;
  pendingExternalOps: number;
}

export interface CloseReadiness {
  period: ClosablePeriod;
  canClose: boolean;
  blockingIssues: string[];
  warnings: string[];
  /** Las casillas del motor, con su `codigo` estable y su severidad. */
  checklist: PeriodCloseChecklistItem[];
  ai: AiBlockers;
}

/**
 * Periods that are candidates to close: open, ordered oldest first.
 * A period cannot be closed while an earlier one is still open, so the
 * order is also the order in which they must be worked.
 */
export async function listClosablePeriods(ctx: AgentContext): Promise<ClosablePeriod[]> {
  const r = await query<ClosablePeriod>(
    `SELECT fp.id, fp.period_name, fp.period_number,
            fp.start_date::text, fp.end_date::text, fp.status,
            fy.year_number,
            (fp.end_date < CURRENT_DATE) AS overdue
     FROM fiscal_periods fp
     JOIN fiscal_years fy ON fy.id = fp.fiscal_year_id
     WHERE fp.entity_id = $1 AND fp.status IN ('open', 'soft_close')
     ORDER BY fp.start_date ASC, fp.period_number ASC`,
    [ctx.entityId]
  );
  return r.rows;
}

/** The oldest open period: the one that must be closed first. */
export async function nextPeriodToClose(ctx: AgentContext): Promise<ClosablePeriod | null> {
  const periods = await listClosablePeriods(ctx);
  return periods.find((p) => p.overdue) ?? periods[0] ?? null;
}

/**
 * Work sitting in the AI queues. Closing a period with drafts pending would
 * silently leave those entries out of the closed period; the engine blocks
 * on them, and this count is the same reader's, for display.
 */
export async function getAiBlockers(ctx: AgentContext, period: ClosablePeriod): Promise<AiBlockers> {
  // The drafts come from the engine's own reader (decision review #1500),
  // so this count and the blocker every close applies cannot disagree.
  const [drafts, r] = await Promise.all([
    pendingAiDraftsInPeriod(ctx.entityId, period.start_date, period.end_date),
    query<{ questions: string; ops: string }>(
      `SELECT
         (SELECT count(*)::text FROM ai_questions
           WHERE entity_id = $1 AND status = 'pending') AS questions,
         (SELECT count(*)::text FROM ai_external_ops
           WHERE entity_id = $1 AND status = 'pending') AS ops`,
      [ctx.entityId]
    ),
  ]);
  return {
    pendingDrafts: drafts.count,
    pendingQuestions: parseInt(r.rows[0].questions, 10),
    pendingExternalOps: parseInt(r.rows[0].ops, 10),
  };
}

/**
 * Full readiness: the engine's checklist plus the AI blockers, for a reader of
 * `language` (a surface passes its own; a run that stores it passes none). Drafts
 * dated inside the period BLOCK the close (they belong in it): the engine
 * already carries that blocker (decision review #1500), so it is not added
 * again here. Questions and queued writes only warn (they may be unrelated
 * to this period).
 */
export async function getCloseReadiness(
  ctx: AgentContext,
  period: ClosablePeriod,
  language?: Language
): Promise<CloseReadiness> {
  const [engine, ai] = await Promise.all([
    getPeriodCloseStatus(period.id, ctx.entityId, undefined, language),
    getAiBlockers(ctx, period),
  ]);

  const blockingIssues = [...engine.blocking_issues];
  const warnings = [...engine.warnings];

  if (ai.pendingQuestions > 0) {
    warnings.push(
      `${ai.pendingQuestions} unanswered question(s) may be blocking classifications (mnemosine question answer)`
    );
  }
  if (ai.pendingExternalOps > 0) {
    warnings.push(
      `${ai.pendingExternalOps} write(s) queued to external systems have not been executed (mnemosine outbox)`
    );
  }

  return {
    period,
    canClose: blockingIssues.length === 0,
    blockingIssues,
    warnings,
    checklist: engine.checklist,
    ai,
  };
}
