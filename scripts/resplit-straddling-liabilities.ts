#!/usr/bin/env tsx
import { enterTenant, closeDatabase } from '../src/database/connection.js';
import { resplitStraddlingLiabilities } from '../src/services/payroll/common/employer-liability-service.js';
import { getLanguage } from '../src/i18n/index.js';
import { findingText } from '../src/i18n/payroll-finding-text.js';
import { logOperatorError } from '../src/utils/safe-error-log.js';

// ============================================================
// Command-line wrapper over `resplitStraddlingLiabilities` (#231). The logic
// lives in the service so integration tests cover it; this only reads the
// arguments and prints.
//
// A pay run approved before the split booked a period that crosses a month
// whole in the month of its `period_end`. This re-accrues those runs with the
// same code an approval runs, so each month gets its share by contribution
// days. By default it writes NOTHING: it prints what --apply would change, each
// run after the ones before it, in a transaction that is undone at the end.
// Running it again after --apply finds nothing. A run already in the row of its
// month, paid or not, is not booked again, and one approved after that row was
// deposited, that no row holds, is booked once, also when its period is inside
// the month. What it cannot explain is named and left as it is, and every month
// that stays out of tie, with a run that explains it or none, makes it exit 1,
// from the first --apply: when it says there is nothing to do, the rows of each
// month add up to what its approved paychecks charged.
//
//   npm run backfill:straddling-liabilities -- --tenant <uuid>
//   npm run backfill:straddling-liabilities -- --tenant <uuid> --apply
// ============================================================

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<void> {
  const tenantId = arg('tenant');
  const apply = process.argv.includes('--apply');
  if (!tenantId) {
    console.error('Missing --tenant <uuid>: without a tenant there is nothing to scope.');
    process.exit(2);
  }
  enterTenant(tenantId);

  const results = await resplitStraddlingLiabilities(tenantId, { apply });
  if (results.length === 0) {
    console.log('The IMSS and INFONAVIT rows of each month add up to what its approved runs charged. Nothing to do.');
    return;
  }
  for (const r of results) {
    const of = r.payRunId === null ? `Entity ${r.entityId}` : `Pay run ${r.payRunId}`;
    console.log(`\n${of} · ${r.periodStart}..${r.periodEnd} · ${r.outcome}`);
    if (r.outcome === 'skipped_settled') {
      console.log(
        '  A whole-period IMSS/INFONAVIT row of this run is no longer pending: it is evidence of a ' +
          'payment and is not rewritten. Settle the split with a complementary filing.'
      );
      process.exitCode = 1;
      continue;
    }
    if (r.outcome === 'skipped_counted_twice') {
      console.log(
        '  The row of the month holds quotas that are booked by run too, and nothing was written. Answer ' +
          '`provision_cuotas_patronales` with mensual_al_cierre and run this again: each run stays once, in the row of the month.'
      );
      process.exitCode = 1;
    }
    if (r.outcome === 'skipped_unproven' || r.outcome === 'month_out_of_tie') process.exitCode = 1;
    for (const row of r.removed) console.log(`  - ${row}`);
    for (const row of r.added) console.log(`  + ${row}`);
    for (const f of r.findings) console.log(`  ⚠ ${f.codigo}: ${findingText(f, getLanguage())}`);
  }
  console.log(apply ? '\nApplied.' : '\nCensus only, nothing written. Re-run with --apply to write it.');
}

main()
  .catch((e) => {
    logOperatorError(e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDatabase();
  });
