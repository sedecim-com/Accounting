#!/usr/bin/env tsx
import dotenv from 'dotenv';
// Not `import 'dotenv/config'`: since dotenv 17 that form prints its banner to
// stdout, which here is the script's output.
dotenv.config({ quiet: true });
import { enterTenant, closeDatabase } from '../src/database/connection.js';
import { AppError } from '../src/utils/errors.js';
import {
  draftBenefitCorrection,
  planBenefitCorrection,
  type BenefitCorrectionPlan,
} from '../src/services/payroll/common/benefit-payment-correction.js';
import { logOperatorError } from '../src/utils/safe-error-log.js';

// ============================================================
// Command-line wrapper over services/payroll/common/benefit-payment-correction
// (MNE-001-878, part 4). The logic lives there so integration tests cover it;
// here there is only argument reading and presentation.
//
// By default it writes nothing: it shows the draft it would write for what
// `npm run census:benefit-payments` names. With --draft and a reason it
// writes that ONE draft for `mnemosine review`. It never posts an entry: a
// person reviews the draft and posts it there. A person runs it, never the
// agent.
//
//   npm run correct:benefit-payments -- --tenant <uuid> --entity <uuid>
//   npm run correct:benefit-payments -- --tenant <uuid> --entity <uuid> --draft --reason "<why>"
// ============================================================

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function print(plan: BenefitCorrectionPlan): void {
  console.log(`Correction of benefits paid to wages while provisioned · fiscal year ${plan.fiscalYear ?? '—'} · dated ${plan.payload.entry_date} (${plan.period})`);
  for (const l of plan.payload.lines) {
    const side = l.debit !== undefined ? `DR ${l.debit.toFixed(2).padStart(14)}` : `CR ${(l.credit ?? 0).toFixed(2).padStart(14)}`;
    console.log(`  ${l.account_code.padEnd(8)} ${side}  ${l.description ?? ''}`);
  }
  console.log(`\nIt corrects ${plan.corrects.length} payment(s), ${plan.total} in all:`);
  for (const x of plan.corrects) {
    console.log(`  ${x.month}  ${x.entryNumber.padEnd(18)} ${x.benefit.padEnd(17)} ${x.expensedWhileHeld.padStart(12)}`);
  }
  if (plan.waiting.length > 0) {
    console.log(`\nOf a later fiscal year, drafted by the next request once this draft is settled (one draft per year):`);
    for (const x of plan.waiting) {
      console.log(`  ${x.month}  ${x.entryNumber.padEnd(18)} ${x.benefit.padEnd(17)} ${x.expensedWhileHeld.padStart(12)}`);
    }
  }
  if (plan.leftOut.length > 0) {
    console.log(`\nLeft out, of a closed fiscal year (their correction goes against the results of prior years):`);
    for (const x of plan.leftOut) {
      console.log(`  ${x.month}  ${x.entryNumber.padEnd(18)} ${x.benefit.padEnd(17)} ${x.expensedWhileHeld.padStart(12)}`);
    }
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

  if (!process.argv.includes('--draft')) {
    print(await planBenefitCorrection(scope));
    console.log(`\n${'─'.repeat(72)}\nDry run: nothing was written. To write this draft for mnemosine review: --draft --reason "<why>".`);
    return;
  }
  const { draftId, plan } = await draftBenefitCorrection(scope, { reason: arg('reason') ?? '' });
  print(plan);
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
