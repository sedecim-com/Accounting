#!/usr/bin/env tsx
import dotenv from 'dotenv';
// Not `import 'dotenv/config'`: since dotenv 17 that form prints its banner to
// stdout, which here is the script's output.
dotenv.config({ quiet: true });
import { query, enterTenant, closeDatabase } from '../src/database/connection.js';
import { censusMacrsAssets, type MacrsCensus } from '../src/services/assets/macrs-census.js';
import { logOperatorError } from '../src/utils/safe-error-log.js';

// ============================================================
// Command-line wrapper over services/assets/macrs-census (MNE-001-989). The
// logic lives there so integration tests cover it; here there is only
// argument reading and presentation.
//
// It writes nothing, and has no flag that does. For each entity it lists the
// assets registered with a MACRS method: their class (or that none is
// written), and per tax year what their live rows posted against what IRS
// Pub. 946 Table A-1 gives for the same months. A person decides the
// correction.
//
//   npm run census:macrs -- --tenant <uuid> [--entity <uuid>] [--json]
// ============================================================

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function print(name: string, census: MacrsCensus): void {
  console.log(`\n${name}\n${'─'.repeat(72)}`);
  if (census.assets.length === 0) {
    console.log('No asset of this entity depreciates by MACRS.');
    return;
  }
  for (const a of census.assets) {
    console.log(
      `${a.assetNumber.padEnd(16)} ${a.assetName}  ${a.status}  cost ${a.cost}  in service ${a.inService}  ` +
        `class ${a.macrsClass ?? 'NOT WRITTEN: the run refuses it until one is (asset edit --macrs-class)'}`
    );
    if (a.years.length === 0) console.log('    nothing posted');
    for (const y of a.years) {
      console.log(
        `    tax year ${y.taxYear}  posted ${y.posted.padStart(14)}  by the table ${(y.byTable ?? 'no class').padStart(14)}` +
          `  difference ${(y.difference ?? '—').padStart(14)}`
      );
    }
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

  const all: Array<MacrsCensus & { entityName: string }> = [];
  for (const e of entities.rows) all.push({ ...(await censusMacrsAssets(e.id)), entityName: e.name });
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(all, null, 2));
    return;
  }
  console.log('Assets depreciated by MACRS: what each tax year posted against IRS Pub. 946, Table A-1 (half-year convention)');
  for (const c of all) print(c.entityName, c);
  console.log(
    `\n${'─'.repeat(72)}\nCensus only: nothing was written, and nothing here can write. Before MNE-001-989 the first ` +
      'percentage was spread over six months from the month placed in service, and an asset with no class ran as ' +
      '5-year. How a difference is corrected (reversals, an adjusting entry, the return) is a decision of the firm.'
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
