#!/usr/bin/env tsx
import dotenv from 'dotenv';
// Not `import 'dotenv/config'`: since dotenv 17 that form prints its banner to
// stdout, which here is the script's output.
dotenv.config({ quiet: true });
import { enterTenant, closeDatabase } from '../src/database/connection.js';
import { censusEntityFiscalIdentity, type FiscalIdentityFinding } from '../src/services/entity/fiscal-identity-census.js';
import { logOperatorError } from '../src/utils/safe-error-log.js';

// ============================================================
// Command-line wrapper over services/entity/fiscal-identity-census
// (MNE-001-1041). The logic lives there so integration tests cover it; here
// there is only argument reading and presentation.
//
// It writes nothing, and has no flag that does. It names the active entities
// of the tenant whose stored regime does not apply to their RFC's type of
// person (c_RegimenFiscal), or whose IMSS employer registration does not end
// in a numeric check digit: what `entity edit` refuses since MNE-001-1041.
//
//   npm run census:entity-fiscal-identity -- --tenant <uuid> [--json]
// ============================================================

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function describe(f: FiscalIdentityFinding): string {
  switch (f.code) {
    case 'regime_person_mismatch':
      return `regime ${f.regime} does not apply to a persona ${f.person === 'moral' ? 'moral' : 'física'}`;
    case 'regime_not_in_force':
      return `regime ${f.regime} is not in the c_RegimenFiscal sheet in force`;
    case 'imss_registration_shape':
      return `IMSS registration "${f.registration}" is not 11 letters and digits`;
    case 'imss_registration_check_digit':
      return `IMSS registration "${f.registration}" does not end in a numeric check digit`;
  }
}

async function main(): Promise<void> {
  const tenantId = arg('tenant');
  if (!tenantId) {
    console.error('Missing --tenant <uuid>. With no tenant there is nothing to scope.');
    process.exit(2);
  }
  enterTenant(tenantId);
  const rows = await censusEntityFiscalIdentity({ tenantId });
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(rows, null, 2));
    return;
  }
  console.log('Active entities whose stored regime or IMSS registration `entity edit` would refuse (MNE-001-1041)');
  if (rows.length === 0) console.log('None.');
  for (const r of rows) {
    console.log(`\n${r.name} (${r.taxId}) ${r.entityId}`);
    for (const f of r.findings) console.log(`    ${describe(f)}`);
  }
  console.log(
    '\nCensus only: nothing was written. The right regime is the one on the tax status certificate, and the ' +
      'registration the one on the IMSS card; capture them with `mnemosine entity edit`. The check digit is ' +
      'checked to be a digit, not computed: no official text reached says how.'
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
