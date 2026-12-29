import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { Command } from 'commander';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { registerRepCommand } from '../../src/cli/rep-command.js';
import { resetDeclarations } from '../../src/cli/kernel/risk.js';

/**
 * MNE-001-1331 (#1529) · `rep missing list` IS COMPLETE, OR SAYS IT IS NOT.
 *
 * 250 collected PPD invoices whose REP nobody issued, on five days of 50, and
 * written in an order that is not the one of the list. The leaf runs in-process
 * against Postgres. RMF 2026 rule 2.7.1.32 gives each of those REPs a deadline.
 */

let f: Fixture;
/** The 250 payment numbers in the order of the list: by day, then by number. */
const EXPECTED = Array.from({ length: 250 }, (_, i) => `REP-${String(i + 1).padStart(3, '0')}`);
/** Three of the first page whose method nothing states: no other page holds one. */
const UNKNOWN = ['REP-002', 'REP-003', 'REP-004'];

const pass = (s: string) => s;
const plain = { dim: pass, bold: pass, cyan: pass, red: pass, green: pass, yellow: pass };

interface Ran { exitCode?: number; out: string; err: string; refusal?: { code?: string; message: string } }

/** Runs `rep missing list --direction issued <argv>` as the binary would. */
async function list(...argv: string[]): Promise<Ran> {
  const ran: Ran = { out: '', err: '' };
  const stdout = process.stdout.write.bind(process.stdout);
  const stderr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((c: string | Uint8Array) => { ran.out += String(c); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => { ran.err += String(c); return true; }) as typeof process.stderr.write;
  try {
    resetDeclarations();
    const program = new Command('mnemosine').exitOverride();
    registerRepCommand(program, {
      palette: plain,
      shutdown: (c: number) => { ran.exitCode = c; },
      reportError: (e: unknown) => { ran.err += `${(e as Error).message}\n`; },
    });
    await program.parseAsync(['node', 'mnemosine', 'rep', 'missing', 'list', '--direction', 'issued', ...argv, '-e', f.entityId, '-t', f.tenantId]);
  } catch (e) {
    ran.refusal = e as { code?: string; message: string };
  } finally {
    process.stdout.write = stdout;
    process.stderr.write = stderr;
  }
  return ran;
}

/** What `--quiet` prints: the payment numbers, one per line. */
const numbers = (r: Ran): string[] => r.out.split('\n').filter((l) => l !== '');

/** Customer, stamped invoices and their collections: `numbers[i]` is paid on the day `days[i]`. */
async function collected(
  w: Fixture,
  rows: Array<{ number: string; day: string; terms: string | null; rep?: boolean }>
): Promise<void> {
  const customerId = uuidv4();
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, currency_code, created_by)
     VALUES ($1, $2, 'C-1331', 'Synthetic PPD Customer SA', 'MXN', $3)`,
    [customerId, w.entityId, w.userId]
  );
  const invoices = rows.map(() => uuidv4());
  const payments = rows.map(() => uuidv4());
  await query(
    `INSERT INTO invoices (id, entity_id, invoice_number, customer_id, subtotal, tax_amount, total_amount, amount_due,
       currency_code, invoice_date, due_date, status, terms, cfdi_uuid, cfdi_status, created_by)
     SELECT x.id, $1, 'INV-' || x.number, $2, 1000, 160, 1160, 1160, 'MXN', '2026-07-01', '2026-09-30', 'sent', x.terms,
            upper(gen_random_uuid()::text), 'stamped', $3
       FROM unnest($4::uuid[], $5::text[], $6::text[]) AS x(id, number, terms)`,
    [w.entityId, customerId, w.userId, invoices, rows.map((r) => r.number), rows.map((r) => r.terms)]
  );
  await query(
    `INSERT INTO customer_payments (id, entity_id, payment_number, customer_id, payment_amount, payment_method,
       payment_date, status, cfdi_uuid, created_by)
     SELECT x.id, $1, x.number, $2, 1160, 'spei', x.day, 'completed', x.rep, $3
       FROM unnest($4::uuid[], $5::text[], $6::date[], $7::text[]) AS x(id, number, day, rep)`,
    [w.entityId, customerId, w.userId, payments, rows.map((r) => r.number), rows.map((r) => r.day),
      rows.map((r) => (r.rep ? uuidv4().toUpperCase() : null))]
  );
  await query(
    `INSERT INTO payment_allocations (id, payment_id, invoice_id, amount_applied)
     SELECT gen_random_uuid(), x.payment, x.invoice, 1160 FROM unnest($1::uuid[], $2::uuid[]) AS x(payment, invoice)`,
    [payments, invoices]
  );
}

beforeAll(async () => {
  const neighbour = await crearInquilino('MNE-001-1331 another firm');
  await collected(neighbour, [{ number: 'NEIGHBOUR-1', day: '2026-08-03', terms: 'PPD' }]);

  f = await crearInquilino('MNE-001-1331 complete list');
  const missing = EXPECTED.map((number, i) => ({
    number,
    day: `2026-08-0${Math.floor(i / 50) + 1}`,
    terms: UNKNOWN.includes(number) ? null : 'PPD',
  }));
  // 7 has no factor in common with 250: every payment once, in no order a page could lean on.
  const shuffled = missing.map((_, i) => missing[(i * 7 + 3) % missing.length]);
  await collected(f, [
    ...shuffled,
    { number: 'WITH-REP', day: '2026-08-01', terms: 'PPD', rep: true },
    { number: 'PUE', day: '2026-08-01', terms: 'PUE' },
  ]);
}, 180_000);

afterAll(async () => {
  await closeDatabase();
});

describe('rep missing list, 250 collections without their REP', () => {
  it('--all gives the 250, in order, and no note about a cut', async () => {
    const r = await list('--all', '--quiet');
    expect(r.exitCode, r.err).toBe(0);
    expect(numbers(r)).toEqual(EXPECTED);
    expect(r.err).not.toContain('Showing');
  });

  it('with no flag gives the first 50 and says «50 of 250»', async () => {
    const r = await list('--quiet');
    expect(numbers(r)).toEqual(EXPECTED.slice(0, 50));
    expect(r.err).toContain('Showing 50 of 250 rows.');
    expect(r.err).toContain('250 collections without an issued REP');
  });

  it('--offset 200 gives the last 50, and the note on unknown methods still counts the whole list', async () => {
    const r = await list('--offset', '200', '--quiet');
    expect(numbers(r)).toEqual(EXPECTED.slice(200));
    expect(r.err).toContain('3 with an unknown payment method');
  });

  it('pages of 60, cut inside a day, give each payment once', async () => {
    const pages: string[][] = [];
    for (let offset = 0; offset < 300; offset += 60) {
      pages.push(numbers(await list('--limit', '60', '--offset', String(offset), '--quiet')));
    }
    expect(pages.map((p) => p.length)).toEqual([60, 60, 60, 60, 10]);
    expect(pages.flat()).toEqual(EXPECTED);
  });

  it('--json carries the total of the entity, and each row keeps its fields', async () => {
    const page = JSON.parse((await list('--json')).out) as Record<string, unknown> & { rows: Record<string, unknown>[] };
    expect({ ...page, rows: page.rows.map((x) => x.payment_number) }).toEqual({
      schema: 1, count: 50, total: 250, truncated: true, rows: EXPECTED.slice(0, 50),
    });
    expect(page.rows[0]).toEqual({
      payment_number: 'REP-001', payment_date: '2026-08-01', contraparte: 'Synthetic PPD Customer SA',
      amount: '1160.0000', metodo: 'PPD', edad_dias: expect.any(Number) as number,
    });
    const whole = JSON.parse((await list('--json', '--all')).out) as Record<string, unknown> & { rows: Record<string, unknown>[] };
    expect({ ...whole, rows: whole.rows.map((x) => x.payment_number) }).toEqual({
      schema: 1, count: 250, total: 250, truncated: false, rows: EXPECTED,
    });
  });

  it('the binary gives --all whole to a reader that starts late, in --json and in --quiet', async () => {
    // 2,000 payments are several times what a pipe holds: the end of the process used to drop what it had not taken.
    const large = await crearInquilino('MNE-001-1331 a list longer than a pipe');
    const numbers = Array.from({ length: 2000 }, (_, i) => `LONG-PAYMENT-NUMBER-OF-THE-LIST-${String(i + 1).padStart(5, '0')}`);
    await collected(large, numbers.map((number) => ({ number, day: '2026-08-03', terms: 'PPD' })));
    const root = path.join(__dirname, '..', '..');
    const late = (flag: string) => {
      const r = spawnSync('bash', [
        '-c', '"$0" "$@" | (sleep 10; cat); exit ${PIPESTATUS[0]}', path.join(root, 'node_modules', '.bin', 'tsx'),
        path.join(root, 'src', 'cli', 'mnemosine.ts'), 'rep', 'missing', 'list', '--direction', 'issued', '--all', flag,
        '-e', large.entityId, '-t', large.tenantId,
      ], { cwd: root, encoding: 'utf-8', timeout: 170_000, maxBuffer: 1 << 24, env: { ...process.env, NO_COLOR: '1', MNEMOSINE_LOCALE: 'en-US' } });
      expect(r.status, r.stderr).toBe(0);
      return r.stdout;
    };
    const quiet = late('--quiet');
    expect(quiet.length).toBeGreaterThan(65_536);
    expect(quiet.split('\n').filter((l) => l !== '')).toEqual(numbers);
    const page = JSON.parse(late('--json')) as { count: number; total: number; truncated: boolean; rows: Record<string, unknown>[] };
    expect({ ...page, rows: page.rows.map((x) => x.payment_number) }).toEqual({ schema: 1, count: 2000, total: 2000, truncated: false, rows: numbers });
  }, 400_000);

  it('--status is an option that does not exist', async () => {
    const r = await list('--status', 'open');
    expect(r.refusal?.code).toBe('commander.unknownOption');
    expect(r.out).toBe('');
  });
});
