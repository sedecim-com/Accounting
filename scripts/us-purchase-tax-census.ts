#!/usr/bin/env tsx
import dotenv from 'dotenv';
// Not `import 'dotenv/config'`: since dotenv 17 that form prints its banner to
// stdout, which here is the script's output.
dotenv.config({ quiet: true });
import { query, enterTenant, closeDatabase } from '../src/database/connection.js';
import { censusPurchaseTaxHeld, type PurchaseTaxCensus } from '../src/services/accounting/purchase-tax-cost.js';
import { logOperatorError } from '../src/utils/safe-error-log.js';

// ============================================================
// Command-line wrapper over services/accounting/purchase-tax-cost
// (MNE-001-988). The logic lives there so integration tests cover it; here
// there is only argument reading and presentation.
//
// It writes nothing, and has no flag that does. For each entity of the United
// States it lists the sales tax that bills approved before MNE-001-988 left on
// 1136 (or on the account the creditable-VAT roles map to), which nothing
// ever credits, and prints ONE draft that moves it into the cost of each
// bill's lines. A person reviews the draft and decides whether to post it.
//
//   npm run census:us-purchase-tax -- --tenant <uuid> [--entity <uuid>] [--json]
// ============================================================

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function print(name: string, census: PurchaseTaxCensus): void {
  console.log(`\n${name}\n${'─'.repeat(72)}`);
  if (census.bills.length === 0) {
    console.log('No live bill left sales tax on a creditable account.');
    return;
  }
  for (const b of census.bills) console.log(`  ${b.billDate}  ${b.billNumber.padEnd(20)} ${b.account}  ${b.held.padStart(14)}`);
  for (const b of census.balances) {
    console.log(`  Balance of ${b.account}: ${b.balance}, of which bills ${b.fromBills}.`);
  }
  console.log('\n  Draft reclassification (not posted):');
  for (const l of census.draft) {
    console.log(`    ${l.account} ${l.name.padEnd(40)} ${(l.debit ?? '').padStart(14)} ${(l.credit ?? '').padStart(14)}`);
  }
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

  const all: Array<PurchaseTaxCensus & { entityName: string }> = [];
  for (const e of entities.rows) {
    const census = await censusPurchaseTaxHeld({ tenantId, entityId: e.id });
    if (census.applies) all.push({ ...census, entityName: e.name });
  }
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(all, null, 2));
    return;
  }
  console.log('Sales tax paid on purchases and left on a creditable account (IRS Pub. 334, «Sales tax»: it is cost)');
  if (all.length === 0) console.log('\nNo entity of the United States in this scope.');
  for (const c of all) print(c.entityName, c);
  console.log(
    `\n${'─'.repeat(72)}\nCensus only: nothing was written, and nothing here can write. The draft splits each bill's ` +
      'tax over its lines by their amounts, as `bill approve` does now. Whether to post it, and on which date, is ' +
      "a decision of the firm; a share that belongs to an asset also changes that asset's depreciable cost."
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
