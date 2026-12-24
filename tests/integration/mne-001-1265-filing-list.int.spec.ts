import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Command } from 'commander';
import { randomUUID } from 'node:crypto';
import { query, closeDatabase } from '../../src/database/connection.js';
import * as connection from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import type { CliError } from '../../src/cli/kernel/cli-error.js';
import { registerFilingListCommand } from '../../src/cli/filing-list-command.js';
import { filedReturnInForce, recordFiledReturn, type FiledReturnFiling } from '../../src/services/fiscal/filed-returns.js';
import { crearInquilino, crearEntidadHermana, type Fixture } from './helpers/tenant-fixture.js';

// ============================================================
// MNE-001-1265 (#1331) · `filing list`: THE RETURNS FILED FOR A YEAR
//
// The IVA of January 2027 filed on 17 February with 12,000.00 payable under
// OP-SYN-2701, then amended on 3 March to 13,500.00 under OP-SYN-2702. The
// list keeps both: the amended one in force, and the original saying which
// return replaced it. A second client of the person filed its January ISR; a
// sibling they were not granted, and a client of another firm that their
// grants name, filed too, and give no row.
//
// Every acknowledgement is synthetic. The suite runs as superuser, so what
// keeps the foreign rows out is the condition inside the statement.
// ============================================================

vi.mock('../../src/database/connection.js', { spy: true });

let a: Fixture;
let b: Fixture;
let sibling: Fixture;
let foreign: Fixture;
let email: string;
const same = (x: string): string => x;
const plain = { dim: same, bold: same, cyan: same, red: same, green: same, yellow: same };

interface CliResult { exitCode?: number; out: string; err: string; error?: CliError }

async function cli(argv: string[], who = email): Promise<CliResult> {
  const r: CliResult = { out: '', err: '' };
  const write = process.stdout.write.bind(process.stdout);
  const writeErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((c: string | Uint8Array) => { r.out += String(c); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => { r.err += String(c); return true; }) as typeof process.stderr.write;
  try {
    const p = new Command('mnemosine');
    registerFilingListCommand(p, {
      palette: plain,
      shutdown: (c: number) => { r.exitCode = c; },
      reportError: (e: unknown) => { r.error = e as CliError; r.err += `${(e as Error).message}\n`; },
    });
    await p.parseAsync(['node', 'mnemosine', 'filing', 'list', ...argv, '-t', a.tenantId, '-u', who]);
  } finally {
    process.stdout.write = write;
    process.stderr.write = writeErr;
  }
  return r;
}

type Row = Record<string, string>;
const rowsOf = (r: CliResult): Row[] => {
  expect(r.exitCode, r.err).toBe(0);
  return (JSON.parse(r.out) as { rows: Row[] }).rows;
};

const file = (f: Fixture, filing: Partial<FiledReturnFiling> & { acknowledgementNumber: string }) =>
  recordFiledReturn(entityScope(f.tenantId, f.entityId), {
    obligation: 'iva_monthly', period: '2027-01', filedOn: '2027-02-17', ...filing,
  });

async function person(entities: string[]): Promise<string> {
  const address = `filings-${randomUUID().slice(0, 8)}@example.test`;
  await query(
    `INSERT INTO users (id, tenant_id, email, password_hash, roles, permissions, accessible_entities, is_active)
     VALUES ($1, $2, $3, 'x', '[]'::jsonb, '["reports:read"]'::jsonb, $4::jsonb, true)`,
    [randomUUID(), a.tenantId, address, JSON.stringify(entities)]
  );
  return address;
}

beforeAll(async () => {
  a = await crearInquilino('Filings A');
  b = await crearEntidadHermana(a, 'Filings B');
  sibling = await crearEntidadHermana(a, 'Filings sibling');
  foreign = await crearInquilino('Filings foreign');
  await file(a, { acknowledgementNumber: 'OP-SYN-2612', period: '2026-12', filedOn: '2027-01-18', amountPayable: '900.00' });
  await file(a, { acknowledgementNumber: 'OP-SYN-2701', amountPayable: '12000.00' });
  await file(a, {
    acknowledgementNumber: 'OP-SYN-2702', filedOn: '2027-03-03', amountPayable: '13500.00',
    amountPaid: '1500.00', paidOn: '2027-03-03', replacesAcknowledgement: 'OP-SYN-2701',
  });
  await file(a, { acknowledgementNumber: 'OP-SYN-ISR-2701', obligation: 'isr_provisional', amountPayable: '262.00' });
  await file(b, { acknowledgementNumber: 'OP-SYN-B-2701', obligation: 'isr_provisional', amountPayable: '400.00' });
  await file(sibling, { acknowledgementNumber: 'OP-SYN-S-2701', amountPayable: '1.00' });
  await file(foreign, { acknowledgementNumber: 'OP-SYN-F-2701', amountPayable: '2.00' });
  email = await person([a.entityId, b.entityId, foreign.entityId]);
}, 180_000);

afterAll(async () => { await closeDatabase(); });

const januaryIva = [
  {
    entity_id: '', entity: 'Filings A', form: 'iva', period: '2027-01', state: null, return_type: 'original', status: 'amended',
    filed_on: '2027-02-17', acuse: 'OP-SYN-2701', payable: '12000.00', in_favor: '0.00', paid: null, paid_on: null,
    replaces: null, replaced_by: 'OP-SYN-2702',
  },
  {
    entity_id: '', entity: 'Filings A', form: 'iva', period: '2027-01', state: null, return_type: 'amended', status: 'filed',
    filed_on: '2027-03-03', acuse: 'OP-SYN-2702', payable: '13500.00', in_favor: '0.00', paid: '1500.00', paid_on: '2027-03-03',
    replaces: 'OP-SYN-2701', replaced_by: null,
  },
];

describe('mnemosine filing list', () => {
  it('shows the return in force with its number and date, and the one it replaced', async () => {
    const rows = rowsOf(await cli(['--year', '2027', '--form', 'iva', '-e', a.entityId, '--json']));
    expect(rows).toEqual(januaryIva.map((x) => ({ ...x, entity_id: a.entityId })));
    // The same link the reader of every other command takes as in force.
    const inForce = await filedReturnInForce(entityScope(a.tenantId, a.entityId), 'iva_monthly', '2027-01');
    expect(rows.filter((x) => x.status === 'filed').map((x) => x.acuse)).toEqual([inForce!.acknowledgementNumber]);
  });

  it('lists the returns of the year only, and no row for a month nobody recorded', async () => {
    const rows = rowsOf(await cli(['--year', '2027', '-e', a.entityId, '--json']));
    expect(rows.map((x) => x.acuse)).toEqual(['OP-SYN-ISR-2701', 'OP-SYN-2701', 'OP-SYN-2702']);
    expect(rowsOf(await cli(['--year', '2026', '-e', a.entityId, '--json'])).map((x) => x.acuse)).toEqual(['OP-SYN-2612']);
    expect(rowsOf(await cli(['--year', '2025', '-e', a.entityId, '--json']))).toEqual([]);
  });

  it('--form and --status keep the returns they name', async () => {
    const isr = rowsOf(await cli(['--year', '2027', '--form', 'isr', '-e', a.entityId, '--json']));
    expect(isr.map((x) => x.acuse)).toEqual(['OP-SYN-ISR-2701']);
    const inForce = rowsOf(await cli(['--year', '2027', '--status', 'filed', '-e', a.entityId, '--json']));
    expect(inForce.map((x) => x.acuse)).toEqual(['OP-SYN-ISR-2701', 'OP-SYN-2702']);
  });

  it('--all-entities gives the clients of the person, and no other', async () => {
    const rows = rowsOf(await cli(['--year', '2027', '--all-entities', '--json']));
    expect(rows.map((x) => [x.entity, x.acuse])).toEqual([
      ['Filings A', 'OP-SYN-ISR-2701'], ['Filings A', 'OP-SYN-2701'], ['Filings A', 'OP-SYN-2702'], ['Filings B', 'OP-SYN-B-2701'],
    ]);
    const only = await cli(['--year', '2027', '--all-entities'], await person([b.entityId]));
    expect(only.exitCode).toBe(0);
    expect(only.out).toContain('OP-SYN-B-2701');
    expect(only.out + only.err).not.toMatch(/Filings (A|sibling|foreign)|OP-SYN-(27|ISR|S|F)/);
    const nobody = await cli(['--year', '2027', '--all-entities'], await person([]));
    expect([nobody.exitCode, nobody.out]).toEqual([0, '']);
    expect(nobody.err).toContain('no entity');
  });

  it('runs the same number of statements for two clients as for one', async () => {
    const statements = async (who: string): Promise<number> => {
      vi.mocked(connection.query).mockClear();
      expect((await cli(['--year', '2027', '--all-entities', '--json'], who)).exitCode).toBe(0);
      return vi.mocked(connection.query).mock.calls.length;
    };
    const one = await person([b.entityId]);
    expect(await statements(email)).toBe(await statements(one));
  });

  it.each([
    [['--year', '2027', '--form', 'annual'], 'filing.list.form_invalid'],
    [['--form', 'iva'], 'filing.list.year_invalid'],
    [['--year', '27'], 'filing.list.year_invalid'],
    [['--year', '2027', '--status', 'draft'], 'filing.list.status_invalid'],
    [['--year', '2027', '--all-entities', '-e', 'x'], 'fiscal_mx.sat.sync.one_scope'],
  ])('refuses %j by key before any query', async (argv, key) => {
    vi.mocked(connection.query).mockClear();
    const r = await cli(argv);
    expect(r.exitCode).toBe(2);
    expect(r.error?.key).toBe(key);
    expect(vi.mocked(connection.query).mock.calls).toEqual([]);
    if (key === 'filing.list.form_invalid') expect(r.err).toMatch(/iva, isr, withholdings, ieps, diot, e-accounting, isr-annual, imss, rcv, infonavit, isn/);
  });
});
