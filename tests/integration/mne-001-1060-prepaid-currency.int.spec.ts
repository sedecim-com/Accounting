import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Command } from 'commander';
import { closeDatabase, enterTenant, query } from '../../src/database/connection.js';
import { crearInquilino, crearEntidadHermana, type Fixture } from './helpers/tenant-fixture.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { createJournalEntry } from '../../src/services/accounting/posting.js';
import { JournalEntryType } from '../../src/types/index.js';
import { registerPrepaidCommand } from '../../src/cli/prepaid-command.js';

// ============================================================
// MNE-001-1060 (#1354), against Postgres: a Mexican company and its Delaware
// sister run the same `prepaid` commands. The sister's say USD and its refusal
// cites no NIF; the Mexican ones say MXN and cite NIF A-4, as before.
//
// Both answered the threshold with 1,000.00 of their own currency, so 600.00
// is refused; both have 12,000.00 on 1160 and give a schedule to 9,000.00 of
// it, so 3,000.00 is left without one.
// ============================================================

let mx: Fixture;
let us: Fixture;

const plain = {
  dim: (s: string) => s, bold: (s: string) => s, cyan: (s: string) => s,
  red: (s: string) => s, green: (s: string) => s, yellow: (s: string) => s,
};

/** Everything the leaf says: stdout, stderr and its refusal, in English. */
async function said(fx: Fixture, ...argv: string[]): Promise<string> {
  const text: string[] = [];
  const stdoutWrite = process.stdout.write.bind(process.stdout);
  const stderrWrite = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((c: string | Uint8Array) => { text.push(String(c)); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => { text.push(String(c)); return true; }) as typeof process.stderr.write;
  try {
    const p = new Command('mnemosine').exitOverride();
    registerPrepaidCommand(p, {
      palette: plain,
      shutdown: () => undefined,
      reportError: (e: unknown) => { text.push(`${(e as Error).message}\n`); },
    });
    await p.parseAsync(['prepaid', ...argv, '-e', fx.entityId, '-t', fx.tenantId], { from: 'user' });
  } finally {
    process.stdout.write = stdoutWrite;
    process.stderr.write = stderrWrite;
  }
  return text.join('');
}

/** `create` attributes the schedule to one person, and the tenant has a user per company. */
const create = async (fx: Fixture, amount: string, ...more: string[]) => {
  const { email } = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [fx.userId])).rows[0];
  return said(fx, 'create', 'Synthetic license', '--amount', amount, '--start', '2026-01-01', '--end', '2026-12-31', '--origin', 'manual', '--user', email, ...more);
};

beforeAll(async () => {
  mx = await crearInquilino('MNE-001-1060 prepaid currency');
  us = await crearEntidadHermana(mx, 'MNE-001-1060 Delaware sister');
  await query(
    `UPDATE legal_entities SET incorporation_country = 'US', accounting_standard = 'us_gaap', functional_currency = 'USD'
      WHERE id = $1 AND tenant_id = $2`,
    [us.entityId, us.tenantId]
  );
  for (const fx of [mx, us]) {
    await seedPolicies({ tenantId: fx.tenantId, entityId: fx.entityId });
    await resolvePolicy({ tenantId: fx.tenantId, entityId: fx.entityId }, 'umbral_anticipado_mxn', '1000', 'it');
    enterTenant(fx.tenantId);
    await createJournalEntry(
      fx.entityId, new Date('2026-01-01T00:00:00'), JournalEntryType.STANDARD, 'MNE-001-1060',
      [
        { account_id: fx.roles.gasto_anticipado, debit_amount: '12000.00', credit_amount: null, description: 'x' },
        { account_id: fx.roles.banco, debit_amount: null, credit_amount: '12000.00', description: 'x' },
      ],
      fx.userId,
      { autoPost: true }
    );
  }
}, 240_000);

afterAll(async () => {
  await closeDatabase();
});

describe.each([
  ['a US entity in dollars', () => us, 'USD', ''],
  ['a Mexican entity', () => mx, 'MXN', ' (NIF A-4)'],
] as const)('%s', (_name, entity, currency, norm) => {
  const clean = (text: string) => {
    if (currency === 'USD') expect(text).not.toMatch(/\bMXN\b|NIF/);
    return text;
  };

  it('prepaid create refuses 600.00, naming the threshold in its currency and the norm it has', async () => {
    const text = clean(await create(entity(), '600.00'));
    expect(text).toContain(`below the threshold of 1000.00 ${currency}`);
    expect(text).toContain(`by materiality${norm} this expense`);
  });

  it('the dry run says the same of the threshold, and the schedule in its currency', async () => {
    const text = clean(await create(entity(), '600.00', '--dry-run'));
    expect(text).toContain(`600.00 is below the threshold of 1000.00 ${currency}`);
    expect(text).toContain(`stop for materiality${norm}.`);
    expect(text).toContain(`for 600.00 ${currency}`);
  });

  it('list warns of the 3,000.00 with no schedule, and show sums up the schedule, in its currency', async () => {
    clean(await create(entity(), '9000.00'));
    expect(clean(await said(entity(), 'list', '--all'))).toContain(`3000.00 ${currency}`);
    expect(clean(await said(entity(), 'show', 'Synthetic license'))).toContain(`9000.00 ${currency}`);
  });
});
