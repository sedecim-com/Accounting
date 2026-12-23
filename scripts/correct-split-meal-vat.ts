#!/usr/bin/env tsx
import dotenv from 'dotenv';
// Not `import 'dotenv/config'`: since dotenv 17 that form prints its banner to
// stdout, which here is the script's output.
dotenv.config({ quiet: true });
import { enterTenant, closeDatabase } from '../src/database/connection.js';
import { AppError } from '../src/utils/errors.js';
import {
  censusSplitMealOvercredit,
  draftSplitMealCorrection,
  planSplitMealCorrection,
  type SplitMealCensus,
  type SplitMealCorrectionPlan,
} from '../src/services/accounting/split-meal-overcredit.js';
import { logOperatorError } from '../src/utils/safe-error-log.js';

// ============================================================
// Command-line wrapper over services/accounting/split-meal-overcredit
// (MNE-001-1054). The logic lives there so integration tests cover it; here
// there is only argument reading and presentation.
//
// Without --month it lists the census and writes nothing. With --month it
// shows the draft it would write, dated the last day of that month. With
// --draft and a reason it writes that ONE draft for `mnemosine review`. It
// never posts an entry: a person reviews the draft and posts it there. A
// person runs it, never the agent.
//
//   npm run correct:split-meal-vat -- --tenant <uuid> --entity <uuid>
//   npm run correct:split-meal-vat -- --tenant <uuid> --entity <uuid> --month 2026-11
//   npm run correct:split-meal-vat -- --tenant <uuid> --entity <uuid> --month 2026-11 --draft --reason "<why>"
// ============================================================

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function printCensus(census: SplitMealCensus): void {
  console.log('Split meals whose payments before MNE-001-1031 credited their VAT twice');
  for (const x of census.findings) {
    console.log(`\n  ${x.billNumber}  parked ${x.parked}  released ${x.released}  should ${x.should}  excess ${x.excess}`);
    for (const p of x.payments) {
      console.log(`    ${(p.creditDate ?? 'held').padEnd(10)} ${p.paymentNumber.padEnd(18)} applied ${p.applied.padStart(12)}  stored ${(p.stored ?? '—').padStart(10)}  should ${p.should.padStart(10)}  excess ${(p.excess ?? '—').padStart(10)}`);
    }
    for (const r of x.reasons) console.log(`    not corrected here (${r.code}): ${r.detail}`);
  }
  console.log(`\nExcess ${census.excess}; corrected ${census.corrected}${census.correctionEntries.length ? ` (${census.correctionEntries.join(', ')})` : ''}; open ${census.open}`);
  for (const m of census.byMonth) console.log(`  ${m.month}  ${m.excess}`);
}

function printPlan(plan: SplitMealCorrectionPlan): void {
  console.log(`\nCorrecting draft · dated ${plan.payload.entry_date}`);
  for (const l of plan.payload.lines) {
    const side = l.debit !== undefined ? `DR ${l.debit.toFixed(2).padStart(14)}` : `CR ${(l.credit ?? 0).toFixed(2).padStart(14)}`;
    console.log(`  ${l.account_code.padEnd(8)} ${side}  ${l.description ?? ''}`);
  }
}

async function main(): Promise<void> {
  const tenantId = arg('tenant');
  const entityId = arg('entity');
  if (!tenantId || !entityId) {
    console.error('Missing --tenant <uuid> or --entity <uuid>: a correction is of one entity.');
    process.exit(2);
  }
  enterTenant(tenantId);
  const scope = { tenantId, entityId };
  const month = arg('month');

  if (!month) {
    printCensus(await censusSplitMealOvercredit(scope));
    console.log(`\n${'─'.repeat(72)}\nNothing was written. To see the draft: --month YYYY-MM, the month it is dated in.`);
    return;
  }
  if (!process.argv.includes('--draft')) {
    const plan = await planSplitMealCorrection(scope, month);
    printCensus(plan.census);
    printPlan(plan);
    console.log(`\n${'─'.repeat(72)}\nDry run: nothing was written. To write this draft for mnemosine review: --draft --reason "<why>".`);
    return;
  }
  const { draftId, plan } = await draftSplitMealCorrection(scope, { month, reason: arg('reason') ?? '' });
  printPlan(plan);
  console.log(`\n${'─'.repeat(72)}\nDraft ${draftId} awaits mnemosine review. Nothing was posted: a person reviews it and posts it there.`);
}

main()
  .catch((e) => {
    // A refusal is an answer, not a crash: its text, and exit 5 as the CLI's conflicts.
    if (e instanceof AppError) {
      console.error(e.localized());
      process.exitCode = 5;
      return;
    }
    logOperatorError(e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDatabase();
  });
