#!/usr/bin/env tsx
import dotenv from 'dotenv';
// Not `import 'dotenv/config'`: since dotenv 17 that form prints its banner to
// stdout, which here is the script's output.
dotenv.config({ quiet: true });
import { query, enterTenant, closeDatabase } from '../src/database/connection.js';
import { censusReceivedFxAtFaceValue, type FaceValueCensus } from '../src/services/ap/received-fx-face-value-census.js';
import { logOperatorError } from '../src/utils/safe-error-log.js';

// ============================================================
// Command-line wrapper over services/ap/received-fx-face-value-census
// (MNE-001-1015). The logic lives there so integration tests cover it; here
// there is only argument reading and presentation.
//
// It writes nothing, and has no flag that does. For each entity it lists the
// bills born of a received CFDI in another currency whose entry was posted at
// face value, before MNE-001-894, with none of the four FX columns: the
// currency, the CFDI's TipoCambio, each line as posted and at that rate, what
// a correction would move, and the totals by the month of each entry. A
// person decides the correction.
//
//   npm run census:received-fx-face-value -- --tenant <uuid> [--entity <uuid>] [--json]
// ============================================================

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function print(name: string, census: FaceValueCensus): void {
  console.log(`\n${name}\n${'─'.repeat(72)}`);
  if (census.findings.length === 0) {
    console.log('No bill of a received CFDI in another currency was posted at face value.');
    return;
  }
  const own = census.functionalCurrency;
  for (const x of census.findings) {
    console.log(
      `${x.month}  ${x.billNumber.padEnd(18)} entry ${x.entryNumber} of ${x.entryDate}  ${x.vendor ?? 'no vendor'}  CFDI ${x.cfdiUuid ?? '—'}`
    );
    console.log(
      `    ${x.currency} at ${x.rate ?? 'NO RATE: the CFDI states none (stored as 1)'}  status ${x.billStatus}, paid ${x.amountPaid}` +
        `  posted ${x.posted}  at the rate ${x.atRate ?? '—'} ${own}  a correction moves ${x.moves ?? '—'}` +
        (x.cent && x.cent !== '0.0000' ? `  (a cent of ${x.cent} left by rounding)` : '')
    );
    for (const l of x.lines) {
      console.log(`      ${l.accountCode.padEnd(10)} ${l.side.padEnd(6)} ${l.posted.padStart(16)} → ${(l.atRate ?? '—').padStart(16)}  ${l.accountName}`);
    }
  }
  console.log('\nBy the month of each entry');
  for (const m of census.byMonth) {
    console.log(
      `  ${m.month}  ${String(m.bills).padStart(4)} bill(s)  posted ${m.posted.padStart(16)}  moves ${m.moves.padStart(16)} ${own}` +
        (m.withoutRate > 0 ? `  · ${m.withoutRate} with no rate, not in the moves` : '')
    );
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

  const all: Array<FaceValueCensus & { entityId: string; entityName: string }> = [];
  for (const e of entities.rows) {
    all.push({ ...(await censusReceivedFxAtFaceValue({ tenantId, entityId: e.id })), entityName: e.name });
  }
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(all, null, 2));
    return;
  }
  console.log('Received CFDIs in another currency posted at face value: each line as posted and at the CFDI\'s rate');
  for (const c of all) print(c.entityName, c);
  console.log(
    `\n${'─'.repeat(72)}\nCensus only: nothing was written, and nothing here can write. Before MNE-001-894 a received ` +
      'CFDI in another currency was posted with its own figures as if they were the entity\'s currency. How a bill ' +
      'is corrected (a reversal and a converted entry, an adjusting entry, its payments) is a decision of the firm.'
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
