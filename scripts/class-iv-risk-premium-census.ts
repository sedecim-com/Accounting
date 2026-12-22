#!/usr/bin/env tsx
import dotenv from 'dotenv';
// Not `import 'dotenv/config'`: since dotenv 17 that form prints its banner to
// stdout, which here is the script's output.
dotenv.config({ quiet: true });
import { query, enterTenant, closeDatabase } from '../src/database/connection.js';
import {
  SEEDED_CLASS_IV_PREMIUM,
  censusClassFourRiskPremium,
  type ClassFourPremiumCensus,
} from '../src/services/payroll/mx/risk-premium-census.js';
import { logOperatorError } from '../src/utils/safe-error-log.js';

// ============================================================
// Command-line wrapper over services/payroll/mx/risk-premium-census
// (MNE-001-926). The logic lives there so integration tests cover it; here
// there is only argument reading and presentation.
//
// It writes nothing, and has no flag that does. For each entity it lists, per
// approved or paid pay run, the receipts of employees in work-risk class IV
// that were calculated with the mean premium migration 009 seeded (4.6325 %)
// where LSS art. 73 says 4.65325 %: the contribution base of each and the
// premium left unpaid. A person runs it, and decides how that is paid.
//
//   npm run census:class-iv-risk-premium -- --tenant <uuid> [--entity <uuid>] [--json]
// ============================================================

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const amount = (a: string | null): string => (a ?? 'not stated').padStart(12);

function print(name: string, census: ClassFourPremiumCensus): void {
  console.log(`\n${name}\n${'─'.repeat(72)}`);
  if (census.runs.length === 0) {
    console.log('No approved or paid run has a receipt of a class IV employee calculated with the seeded premium.');
    return;
  }
  for (const run of census.runs) {
    console.log(
      `${run.periodStart} to ${run.periodEnd}  paid ${run.payDate}  ${run.status.padEnd(8)} run ${run.runId}` +
        `  premium in force ${run.premiumInForce ?? 'none'}`
    );
    for (const x of run.receipts) {
      console.log(`    ${x.employeeNumber.padEnd(16)} base ${x.base.padStart(14)}  unpaid ${amount(x.unpaid)}  ${x.paycheckId}`);
    }
    console.log(`    ${'run total'.padEnd(16)} base ${run.base.padStart(14)}  unpaid ${amount(run.unpaid)}`);
  }
  console.log(`\n  Entity total: base ${census.base}, premium left unpaid ${census.unpaid ?? 'not stated'}`);
}

async function main(): Promise<void> {
  const tenantId = arg('tenant');
  if (!tenantId) {
    console.error('Missing --tenant <uuid>. With no tenant there is nothing to scope.');
    process.exit(2);
  }
  enterTenant(tenantId);

  const only = arg('entity') ?? null;
  const entities = await query<{ id: string; name: string }>(
    `SELECT id, name FROM legal_entities
      WHERE tenant_id = $1 AND ($2::uuid IS NULL OR id = $2::uuid)
      ORDER BY created_at, id`,
    [tenantId, only]
  );
  if (entities.rows.length === 0) {
    console.error(only ? `Entity ${only} is not of this tenant.` : 'The tenant has no entity.');
    process.exit(2);
  }

  const all: Array<ClassFourPremiumCensus & { entityName: string }> = [];
  for (const e of entities.rows) {
    all.push({ ...(await censusClassFourRiskPremium({ tenantId, entityId: e.id })), entityName: e.name });
  }
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(all, null, 2));
    return;
  }
  console.log(`Receipts of class IV employees calculated with the seeded mean risk premium, ${SEEDED_CLASS_IV_PREMIUM} (LSS art. 73)`);
  const correctedAt = all[0].correctedAt;
  console.log(
    correctedAt === null
      ? 'The correction is NOT applied to this database: run `npm run migrate`. Until then every class IV receipt ' +
          'is calculated with the seeded premium, and no difference can be stated.'
      : `The correction was applied on ${correctedAt}: receipts written before it are listed.`
  );
  for (const c of all) print(c.entityName, c);
  console.log(
    `\n${'─'.repeat(72)}\nCensus only: nothing was written, and nothing here can write. The class is the one each ` +
      'employee carries today; a paycheck does not store the class it was calculated with. How the premium left ' +
      'unpaid reaches the IMSS (a complementary determination, its surcharges) is a decision of the firm.'
  );
}

main()
  .catch((e) => {
    logOperatorError(e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDatabase();
  });
