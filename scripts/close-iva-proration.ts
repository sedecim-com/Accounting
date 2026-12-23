#!/usr/bin/env tsx
import dotenv from 'dotenv';
// Not `import 'dotenv/config'`: since dotenv 17 that form prints its banner to stdout.
dotenv.config({ quiet: true });
import { enterTenant, closeDatabase } from '../src/database/connection.js';
import { AppError } from '../src/utils/errors.js';
import {
  draftIvaProrationClose,
  planIvaProrationClose,
  type IvaProrationClosePlan,
} from '../src/services/fiscal/iva-proration-close.js';
import { logOperatorError } from '../src/utils/safe-error-log.js';

// ============================================================
// Command-line wrapper over services/fiscal/iva-proration-close (decision
// review #1516). The logic lives there so integration tests cover it.
//
// With --month it shows the close draft that would move the month's
// non-creditable VAT out of iva_acreditable to its expenses, and writes
// nothing. With --draft and a reason it writes that ONE draft for
// `mnemosine review`. It never posts: a person reviews and posts it there.
//
//   npm run close:iva-proration -- --tenant <uuid> --entity <uuid> --month 2026-05
//   npm run close:iva-proration -- --tenant <uuid> --entity <uuid> --month 2026-05 --draft --reason "<why>"
// ============================================================

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function printPlan(plan: IvaProrationClosePlan): void {
  const p = plan.proration;
  console.log(`IVA paid ${p.paid} · credited ${p.creditable} (proportion ${p.factor}) · not creditable ${plan.notCreditable}`);
  console.log(`Close draft · dated ${plan.payload.entry_date}`);
  for (const l of plan.payload.lines) {
    const side = l.debit !== undefined ? `DR ${l.debit.toFixed(2).padStart(14)}` : `CR ${(l.credit ?? 0).toFixed(2).padStart(14)}`;
    console.log(`  ${l.account_code.padEnd(8)} ${side}  ${l.description ?? ''}`);
  }
  console.log(`Not carried by a bill line (bank fees, received notes), stays in iva_acreditable: ${plan.notAllocated}`);
}

async function main(): Promise<void> {
  const tenantId = arg('tenant');
  const entityId = arg('entity');
  const month = arg('month');
  if (!tenantId || !entityId || !month) {
    console.error('Missing --tenant <uuid>, --entity <uuid> or --month YYYY-MM: a close draft is of one entity and month.');
    process.exit(2);
  }
  enterTenant(tenantId);
  const scope = { tenantId, entityId };
  if (!process.argv.includes('--draft')) {
    printPlan(await planIvaProrationClose(scope, month));
    console.log(`\n${'─'.repeat(72)}\nDry run: nothing was written. To write this draft for mnemosine review: --draft --reason "<why>".`);
    return;
  }
  const { draftId, plan } = await draftIvaProrationClose(scope, { month, reason: arg('reason') ?? '' });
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
