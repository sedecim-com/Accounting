import { z } from 'zod/v4';
import { betaZodTool } from '@anthropic-ai/sdk/helpers/beta/zod';
import Decimal from 'decimal.js';
import { envolverDatosDeTerceros } from '../untrusted.js';
import { toCalendarDate } from '../../utils/calendar-date.js';
import {
  centsWithoutSchedule,
  deferredRevenueGap,
  listDeferredRevenueSchedules,
  scheduleCommandFor,
} from '../../services/accruals/deferred-revenue-queries.js';
import type { AgentContext } from '../context.js';
import type { ToolObserver } from './observer.js';

// ============================================================
// DEFERRED REVENUE, READ BY THE AGENT (MNE-001-852, #1320)
//
// The agent reads the schedules and the gap and PROPOSES: for an entry with no
// schedule it hands the person the command to run, and an entry it would
// correct goes through draft_journal_entry, like any other. It neither
// registers a schedule nor recognizes a month: both are a person's commands,
// and criterion agent-tools-propose-never-execute (e5-1.ts) forbids this
// folder the writer and the module that posts.
//
// The descriptions were typed from a customer's contract or came with its
// CFDI, so the whole answer travels fenced. The gap goes first: the size cap
// cuts from the end, and a long list of schedules must not hide it.
// ============================================================

/** What the agent gets to see: cents, as report-tools.ts. */
const cents = (amount: string): string => new Decimal(amount).toFixed(2);

export function buildDeferredRevenueTools(ctx: AgentContext, observe?: ToolObserver) {
  const deferredRevenue = betaZodTool({
    name: 'get_deferred_revenue',
    description:
      'Revenue collected in advance (contract liability 2158, NIF D-1): its recognition schedules with their status ' +
      '(active, fully_amortized, cancelled) and the gap, which is the credit on the liability that no schedule will ' +
      'take to revenue, entry by entry. Each entry of the gap carries the command a PERSON runs to give it its ' +
      'schedule: relay it with the service dates of the contract, and ask for them if you do not have them. Read-only: ' +
      'you cannot register a schedule or recognize a month; propose a correcting entry with draft_journal_entry.',
    inputSchema: z.object({
      status: z.enum(['active', 'fully_amortized', 'cancelled']).optional().describe('Only the schedules in this status; omit for all'),
    }),
    run: async (input) => {
      observe?.('get_deferred_revenue', input);
      const [schedules, gap] = await Promise.all([
        listDeferredRevenueSchedules(ctx.entityId),
        deferredRevenueGap(ctx.entityId),
      ]);
      return envolverDatosDeTerceros({
        currency: ctx.currency,
        // Null: no account is mapped to the role of the contract liability, so there is no balance to read.
        gap: gap && {
          ledger_balance: cents(gap.ledger),
          left_to_recognize: cents(gap.scheduled),
          without_schedule: centsWithoutSchedule(gap.gap),
          entries_add_up_to: centsWithoutSchedule(gap.listed),
          entries: gap.entries.map((e) => ({
            journal_entry_id: e.journal_entry_id,
            entry_number: e.entry_number,
            entry_date: toCalendarDate(e.entry_date),
            description: e.description,
            credited: cents(e.credited),
            already_scheduled: cents(e.scheduled),
            without_schedule: centsWithoutSchedule(e.unscheduled),
            command_for_a_person: scheduleCommandFor(e, gap.gap),
          })),
        },
        schedules: schedules
          .filter((s) => input.status === undefined || s.status === input.status)
          .map((s) => ({
            id: s.id,
            description: s.description,
            reference: s.reference,
            status: s.status,
            total: cents(s.total_amount),
            recognized: cents(s.recognized),
            liability_left: cents(s.liability_left),
            coverage_start: toCalendarDate(s.coverage_start_date),
            coverage_end: toCalendarDate(s.coverage_end_date),
            convention: s.amortization_convention,
            source_journal_entry_id: s.source_journal_entry_id,
          })),
      });
    },
  });
  return [deferredRevenue];
}
