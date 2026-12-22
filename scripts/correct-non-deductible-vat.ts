#!/usr/bin/env tsx
import dotenv from 'dotenv';
// Not `import 'dotenv/config'`: since dotenv 17 that form prints its banner to
// stdout, which here is the script's output.
dotenv.config({ quiet: true });
import { enterTenant, closeDatabase } from '../src/database/connection.js';
import { AppError } from '../src/utils/errors.js';
import {
  censusNonDeductibleVat,
  draftNonDeductibleVatCorrection,
  planNonDeductibleVatCorrection,
  type NonDeductibleVatCensus,
  type NonDeductibleVatPlan,
} from '../src/services/accounting/non-deductible-vat-correction.js';
import { logOperatorError } from '../src/utils/safe-error-log.js';

// ============================================================
// Command-line wrapper over services/accounting/non-deductible-vat-correction
// (MNE-001-907). The logic lives there so integration tests cover it; here
// there is only argument reading and presentation.
//
// Alone it lists the census and writes nothing. With --plan it shows the
// draft each bill would get and the bills that cannot be dated. With --draft
// and a reason, and only when the panel key non_deductible_vat_correction says
// draft_correction, it writes one draft per bill for `mnemosine review`. It
// never posts an entry. A person runs it, never the agent.
//
//   npm run correct:non-deductible-vat -- --tenant <uuid> --entity <uuid>
//   npm run correct:non-deductible-vat -- --tenant <uuid> --entity <uuid> --plan
//   npm run correct:non-deductible-vat -- --tenant <uuid> --entity <uuid> --draft --reason "<why>"
// ============================================================

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function printCensus(census: NonDeductibleVatCensus): void {
  console.log('Bills reclassified as non-deductible whose VAT a payment left credited in 1130 (LIVA art. 5o. fr. I)');
  for (const x of census.findings) {
    console.log(`\n  ${x.billNumber}  reclassified by ${x.reclassEntries}: moved ${x.moved} out of 1135, payments released ${x.released}`);
    console.log(`    in 1130 ${x.inCreditable}  corrected ${x.corrected}  open ${x.open}`);
    for (const m of x.byMonth) console.log(`    credited ${m.month}  ${m.amount.padStart(12)}  ${m.filed ? 'its IVA return is filed: a complementary return is the accountant\'s call' : 'no return recorded'}`);
    if (x.pendingDraft) console.log(`    correction awaiting mnemosine review: draft ${x.pendingDraft}`);
    for (const r of x.reasons) console.log(`    not corrected here (${r.code}): ${r.detail}`);
  }
  if (census.findings.length === 0) console.log('\n  None.');
}

function printPlan(plan: NonDeductibleVatPlan): void {
  console.log(`\nPanel key non_deductible_vat_correction: ${plan.policy}`);
  for (const c of plan.corrections) {
    if (c.payload) {
      console.log(`\n  ${c.billNumber}  draft dated ${c.date}`);
      for (const l of c.payload.lines) {
        const side = l.debit !== undefined ? `DR ${l.debit.toFixed(2).padStart(14)}` : `CR ${(l.credit ?? 0).toFixed(2).padStart(14)}`;
        console.log(`    ${l.account_code.padEnd(8)} ${side}  ${l.description ?? ''}`);
      }
    } else if (c.blocked) {
      const b = c.blocked;
      console.log(`\n  ${c.billNumber}  ${c.amount} not dated: ${b.code === 'month_filed' ? `the IVA return of ${b.day.slice(0, 7)} is filed` : `period ${b.period} is ${b.status}`} and cfdi_periodo_cerrado says ${b.policy}. Answer it periodo_actual to date it today, or open the period of ${b.day}.`);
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

  if (process.argv.includes('--draft')) {
    const { drafts, plan } = await draftNonDeductibleVatCorrection(scope, { reason: arg('reason') ?? '' });
    printPlan(plan);
    console.log(`\n${'─'.repeat(72)}\n${drafts.length} draft(s) await mnemosine review: ${drafts.map((d) => `${d.billNumber} ${d.draftId}`).join(', ')}. Nothing was posted: a person reviews each and posts it there.`);
    return;
  }
  if (process.argv.includes('--plan')) {
    const plan = await planNonDeductibleVatCorrection(scope);
    printCensus(plan.census);
    printPlan(plan);
    console.log(`\n${'─'.repeat(72)}\nDry run: nothing was written. To write these drafts for mnemosine review: --draft --reason "<why>".`);
    return;
  }
  printCensus(await censusNonDeductibleVat(scope));
  console.log(`\n${'─'.repeat(72)}\nNothing was written. To see the drafts: --plan.`);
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
