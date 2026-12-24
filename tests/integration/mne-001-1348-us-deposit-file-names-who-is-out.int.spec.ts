import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { Router } from 'express';
import { query, closeDatabase } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { toCalendarDate } from '../../src/utils/calendar-date.js';
import { encrypt } from '../../src/utils/encryption.js';
import { setLanguage } from '../../src/i18n/index.js';
import { generateNachaFile } from '../../src/services/payroll/usa/nacha-generator.js';
import { registerPayRunCommand } from '../../src/cli/pay-run-command.js';
import payrollRouter from '../../src/api/rest/routes/payroll.js';
import { negotiateLocale } from '../../src/api/rest/middleware/locale.js';
import { crearEntidadHermana, crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { levantar, pedir, sesionDe, type Servidor } from './helpers/servidor.js';

// A disk that fills up, and a descriptor that fails on close, for the tests that turn them on.
const disk = vi.hoisted(() => ({ full: false, closeFails: false }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  const failing = (code: string): never => { throw Object.assign(new Error(`${code}: simulated`), { code }); };
  return {
    ...fs,
    writeFileSync: (...a: Parameters<typeof fs.writeFileSync>) =>
      disk.full && typeof a[0] === 'number' ? failing('ENOSPC') : fs.writeFileSync(...a),
    closeSync: (fd: number) => {
      fs.closeSync(fd);
      if (disk.closeFails) { disk.closeFails = false; failing('EIO'); }
    },
  };
});

// ============================================================
// MNE-001-1348 (#1533) · THE US DEPOSIT FILE NAMES WHO IS NOT IN IT
//
// Against a migrated Postgres, through the service, the route and the terminal.
// A run of three people of 1,000.00 each, one of them without an account: the
// file carries two for 2,000.00, and the third is named with the paycheck, the
// amount and the reason in the answer, on the screen and in the audit log.
// ============================================================

const COMPANY = {
  immediate_destination: '021000021', immediate_origin: '1234567890', company_name: 'SAMPLE CO',
  company_identification: '1234567890', odfi_routing: '02100002',
};
const ACCOUNTS = ['111122223333', '444455556666'];
const bank = (account: string) => encrypt(JSON.stringify({ routing: '011000015', account, account_type: 'checking' }));

let f: Fixture;
let sibling: Fixture;
let email: string;
let srv: Servidor;
let schedule: string;
let folder: string;
let companyFile: string;
let month = 0;

interface Person { bank: string | null; net?: string; country?: 'US' | 'MX'; entity?: string }
interface Run { id: string; paychecks: string[]; numbers: string[] }

/** An approved run over a period of its own; `net` is what the run says it pays, by default the sum. */
async function approvedRun(people: Person[], net?: string): Promise<Run> {
  month += 1;
  const mm = String(((month - 1) % 12) + 1).padStart(2, '0');
  const [year, period, id] = [2026 + Math.floor((month - 1) / 12), randomUUID(), randomUUID()];
  await query(
    `INSERT INTO pay_periods (id, tenant_id, pay_schedule_id, period_start, period_end, pay_date, tax_year)
     VALUES ($1,$2,$3,$4,$5,$5,$6)`,
    [period, f.tenantId, schedule, `${year}-${mm}-01`, `${year}-${mm}-28`, year]
  );
  const total = net ?? people.reduce((sum, p) => sum + Number(p.net ?? '1000.00'), 0).toFixed(2);
  await query(
    `INSERT INTO pay_runs (id, tenant_id, pay_period_id, status, tax_year_used, total_net_pay)
     VALUES ($1,$2,$3,'approved',2026,$4)`,
    [id, f.tenantId, period, total]
  );
  const run: Run = { id, paychecks: [], numbers: [] };
  for (const [i, p] of people.entries()) {
    const [employee, paycheck, number] = [randomUUID(), randomUUID(), `W${month}-${i + 1}`];
    await query(
      `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name, hire_date,
         country_code, rfc, curp, nss, ssn_encrypted, annual_salary, status, bank_account_encrypted)
       VALUES ($1,$2,$3,$4,'Sample',$5,'2020-01-01',$6::text,
         CASE WHEN $6::text = 'MX' THEN 'XAXX010101000' END, CASE WHEN $6::text = 'MX' THEN 'XAXX010101HDFXXX01' END,
         CASE WHEN $6::text = 'MX' THEN '12345678901' END, CASE WHEN $6::text = 'US' THEN 'x' END,
         24000,'active',$7)`,
      [employee, f.tenantId, p.entity ?? f.entityId, number, `Worker ${i + 1}`, p.country ?? 'US', p.bank]
    );
    await query(
      `INSERT INTO paychecks (id, tenant_id, pay_run_id, employee_id, gross_earnings, net_pay)
       VALUES ($1,$2,$3,$4,$5,$5)`,
      [paycheck, f.tenantId, id, employee, p.net ?? '1000.00']
    );
    run.paychecks.push(paycheck);
    run.numbers.push(number);
  }
  return run;
}

const twoOfThree = () => approvedRun([{ bank: bank(ACCOUNTS[0]) }, { bank: bank(ACCOUNTS[1]) }, { bank: null }]);

const scope = () => entityScope(f.tenantId, f.entityId);
const generate = (runId: string) =>
  generateNachaFile(scope(), runId, { ...COMPANY, effective_entry_date: '' }, { userId: f.userId });

type Replaces = { batchId: string; reason: string };
const again = (runId: string, replaces?: Replaces) =>
  generateNachaFile(scope(), runId, COMPANY, { userId: f.userId, replaces });
const statusOf = async (batchId: string) =>
  (await query<{ status: string }>('SELECT status FROM direct_deposit_batches WHERE id = $1', [batchId])).rows[0].status;
const setStatus = (batchId: string, status: string) =>
  query('UPDATE direct_deposit_batches SET status = $2 WHERE id = $1', [batchId, status]);
const setAccount = (paycheck: string, value: string | null) =>
  query('UPDATE employees SET bank_account_encrypted = $2 WHERE id = (SELECT employee_id FROM paychecks WHERE id = $1)', [paycheck, value]);
const today = () => toCalendarDate(new Date());

const batches = async (runId: string) =>
  (await query<{ id: string; total: string; entries: number }>(
    'SELECT id, total_amount::text AS total, entry_count AS entries FROM direct_deposit_batches WHERE pay_run_id = $1',
    [runId]
  )).rows;
const links = async (runId: string) =>
  new Map((await query<{ id: string; batch: string | null; method: string | null }>(
    'SELECT id, direct_deposit_batch_id AS batch, payment_method AS method FROM paychecks WHERE pay_run_id = $1', [runId]
  )).rows.map((r) => [r.id, r]));
const audited = async (runId: string) =>
  (await query<{ user_id: string; entity: string; values: Record<string, unknown> }>(
    `SELECT user_id, legal_entity_id AS entity, new_values AS values FROM audit_log
      WHERE entity_type = 'direct_deposit_batches' AND new_values->>'pay_run_id' = $1`,
    [runId]
  )).rows;
/** Nothing was left behind by a refusal or a rehearsal. */
async function untouched(run: Run): Promise<void> {
  expect(await batches(run.id)).toEqual([]);
  expect([...(await links(run.id)).values()].map((l) => l.batch)).toEqual(run.paychecks.map(() => null));
  expect(await audited(run.id)).toEqual([]);
}

const plain = Object.fromEntries(['dim', 'bold', 'cyan', 'red', 'green', 'yellow'].map((k) => [k, (x: string) => x]));
interface CliResult { exitCode?: number; out: string; err: string; error: string }
async function cli(argv: string[], opts: { entity?: string; user?: string; confirm?: boolean } = {}): Promise<CliResult> {
  const r: CliResult = { out: '', err: '', error: '' };
  const [out, err] = [process.stdout.write.bind(process.stdout), process.stderr.write.bind(process.stderr)];
  process.stdout.write = ((c: string | Uint8Array) => { r.out += String(c); return true; }) as typeof process.stdout.write;
  process.stderr.write = ((c: string | Uint8Array) => { r.err += String(c); return true; }) as typeof process.stderr.write;
  try {
    const p = new Command('mnemosine').exitOverride();
    registerPayRunCommand(p, {
      palette: plain as never,
      shutdown: (c: number) => { r.exitCode ??= c; },
      reportError: (e: unknown) => {
        const said = e as { localized?: () => string; message: string };
        r.error = said.localized?.() ?? said.message;
      },
      confirm: async () => opts.confirm ?? true,
    });
    await p.parseAsync([
      'node', 'mnemosine', 'pay-run', 'deposit', 'generate', ...argv,
      '-e', opts.entity ?? f.entityId, '-t', f.tenantId, '-u', opts.user ?? email,
    ]);
  } catch (e) {
    r.error = (e as Error).message;
  } finally {
    process.stdout.write = out;
    process.stderr.write = err;
  }
  return r;
}
const target = () => join(folder, `${randomUUID()}.ach`);
const everythingSaid = (r: CliResult) => r.out + r.err + r.error;

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1348 deposit file', { pais: 'US' });
  sibling = await crearEntidadHermana(f, 'MNE-001-1348 sibling');
  email = (await query<{ email: string }>('SELECT email FROM users WHERE id = $1', [f.userId])).rows[0].email;
  schedule = randomUUID();
  await query(
    `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start)
     VALUES ($1,$2,$3,'Monthly','monthly','US','2026-01-01')`,
    [schedule, f.tenantId, f.entityId]
  );
  folder = mkdtempSync(join(tmpdir(), 'mne-1348-'));
  companyFile = join(folder, 'company.json');
  writeFileSync(companyFile, JSON.stringify(COMPANY));
  const routes = Router();
  routes.use(negotiateLocale, payrollRouter);
  srv = await levantar([['/v1/payroll', routes]], {
    ...sesionDe(f), permissions: ['payroll:read', 'payroll:create', 'payroll:approve'],
  });
}, 180_000);

afterEach(() => {
  setLanguage('en');
  Object.assign(disk, { full: false, closeFails: false });
});

afterAll(async () => {
  await srv?.cerrar();
  rmSync(folder, { recursive: true, force: true });
  await closeDatabase();
});

describe('the deposit file of a run with somebody without an account', () => {
  it('carries two people for 2,000.00 and names the third with the paycheck, the amount and the reason', async () => {
    const run = await twoOfThree();
    const file = await generate(run.id);

    // By hand: 3 x 1,000.00 is the run; two have an account.
    expect(file).toMatchObject({ entry_count: 2, total_amount: 2000, excluded_total: '1000.00', run_net_pay: '3000.00' });
    expect(file.excluded).toEqual([{
      paycheck_id: run.paychecks[2], employee_number: run.numbers[2], employee_name: 'Sample Worker 3',
      net_pay: '1000.00', reason: 'no_bank_account', payment_pending: true,
    }]);
    // The entries of the file itself: two records of type 6, 100000 cents each.
    const entries = file.content.split('\r\n').filter((l) => l.startsWith('6'));
    expect(entries.map((l) => l.slice(29, 39))).toEqual(['0000100000', '0000100000']);
    expect(await batches(run.id)).toEqual([{ id: file.batch_id, total: '2000.00', entries: 2 }]);
  });

  it('links to the file only who is in it, so the third can be paid later', async () => {
    const run = await twoOfThree();
    const file = await generate(run.id);
    const after = await links(run.id);
    expect(after.get(run.paychecks[0])).toMatchObject({ batch: file.batch_id, method: 'direct_deposit' });
    expect(after.get(run.paychecks[1])).toMatchObject({ batch: file.batch_id, method: 'direct_deposit' });
    expect(after.get(run.paychecks[2])?.batch).toBeNull();
  });

  it('leaves in the audit log who generated it and who is out, with no account number', async () => {
    const run = await twoOfThree();
    const file = await generate(run.id);
    const rows = await audited(run.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      user_id: f.userId, entity: f.entityId,
      values: { entry_count: 2, total_amount: '2000.00', excluded_total: '1000.00', run_net_pay: '3000.00' },
    });
    expect(rows[0].values.excluded).toEqual(file.excluded);
    for (const account of ACCOUNTS) expect(JSON.stringify(rows[0])).not.toContain(account);
  });

  it('gives each reason its own name', async () => {
    const run = await approvedRun([
      { bank: bank(ACCOUNTS[0]) },
      { bank: encrypt(JSON.stringify({ routing: '011000015' })) },
      { bank: bank(ACCOUNTS[1]), country: 'MX' },
      { bank: bank(ACCOUNTS[1]), net: '0.00' },
    ]);
    const file = await generate(run.id);
    expect(file.entry_count).toBe(1);
    expect(file.excluded.map((e) => [e.employee_number, e.net_pay, e.reason, e.payment_pending])).toEqual([
      [run.numbers[1], '1000.00', 'incomplete_bank_account', true],
      [run.numbers[2], '1000.00', 'employee_not_us', true],
      [run.numbers[3], '0.00', 'no_net_pay', false],
    ]);
  });
});

describe('what stops the file', () => {
  it.each([
    ['cannot be decrypted', () => 'not:a:ciphertext'],
    ['decrypts to something that is not an account', () => encrypt('111122223333')],
  ])('an account that %s: no file, and the error names the employee and not the datum', async (_why, stored) => {
    const run = await approvedRun([{ bank: bank(ACCOUNTS[0]) }, { bank: stored() }]);
    const refusal = await generate(run.id).catch((e: unknown) => e as Error & { messageKey?: { params?: object } });
    expect(refusal).toMatchObject({ statusCode: 409, messageKey: { key: 'payrun.deposit_file.bank_account_unreadable' } });
    const said = JSON.stringify((refusal as { messageKey?: unknown }).messageKey) + (refusal as Error).message;
    expect(said).toContain(`${run.numbers[1]} Sample Worker 2`);
    expect(said).not.toContain('not:a:ciphertext');
    for (const account of ACCOUNTS) expect(said).not.toContain(account);
    await untouched(run);
  });

  it('a net of the run that those in and those out do not add up to', async () => {
    const run = await approvedRun([{ bank: bank(ACCOUNTS[0]) }, { bank: null }], '2000.01');
    await expect(generate(run.id)).rejects.toMatchObject({
      statusCode: 409,
      messageKey: {
        key: 'payrun.deposit_file.does_not_add_up',
        params: { id: run.id, included: '1000.00', excluded: '1000.00', net: '2000.01' },
      },
    });
    await untouched(run);
  });

  it('a paycheck of a person of another entity: the difference stops the file and names nobody of the other one', async () => {
    const run = await approvedRun([{ bank: bank(ACCOUNTS[0]) }, { bank: bank(ACCOUNTS[1]), entity: sibling.entityId }]);
    const refusal = await generate(run.id).catch((e: unknown) => e as Error);
    expect(refusal).toMatchObject({ messageKey: { key: 'payrun.deposit_file.does_not_add_up' } });
    expect((refusal as Error).message).not.toContain(run.numbers[1]);
    await untouched(run);
  });
});

describe('a paycheck goes in one file', () => {
  it('a second file of the run carries only who is left, and says which file has the others', async () => {
    const run = await twoOfThree();
    const first = await generate(run.id);
    await setAccount(run.paychecks[2], bank('777788889999'));
    const second = await generate(run.id);

    // By hand: 1,000.00 in the second file and 2,000.00 already in the first are the 3,000.00 of the run.
    expect(second).toMatchObject({ entry_count: 1, total_amount: 1000, excluded_total: '2000.00', run_net_pay: '3000.00' });
    expect(second.excluded).toEqual([0, 1].map((i) => ({
      paycheck_id: run.paychecks[i], employee_number: run.numbers[i], employee_name: `Sample Worker ${i + 1}`, net_pay: '1000.00',
      reason: 'already_in_file', payment_pending: false, batch_id: first.batch_id, file_made_on: today(),
    })));
    const after = await links(run.id);
    expect(run.paychecks.map((p) => after.get(p)?.batch)).toEqual([first.batch_id, first.batch_id, second.batch_id]);
  });

  it('with everybody in a file there is no second one: no batch, no audit row, and the refusal names the file and its day', async () => {
    const run = await approvedRun([{ bank: bank(ACCOUNTS[0]) }]);
    const first = await generate(run.id);
    const refusal = await generate(run.id).catch((e: unknown) => e as Error);
    expect(refusal).toMatchObject({ statusCode: 409, messageKey: { key: 'payrun.deposit_file.nothing_left' } });
    expect((refusal as Error).message).toContain(first.batch_id);
    expect((refusal as Error).message).toContain(today());
    expect(await batches(run.id)).toHaveLength(1);
    expect(await audited(run.id)).toHaveLength(1);
  });

  it('two at once make one file', async () => {
    const run = await twoOfThree();
    const results = await Promise.allSettled([generate(run.id), generate(run.id)]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(results.find((r) => r.status === 'rejected')).toMatchObject({ reason: { statusCode: 409 } });
    expect(await batches(run.id)).toHaveLength(1);
  });

  it.each([['submitted', true], ['settled', true], ['rejected', false], ['returned', false]])(
    'a file in %s holds its paychecks: %s', async (status, holds) => {
      const run = await approvedRun([{ bank: bank(ACCOUNTS[0]) }]);
      const first = await generate(run.id);
      await setStatus(first.batch_id, status);
      if (holds) {
        await expect(generate(run.id)).rejects.toMatchObject({ messageKey: { key: 'payrun.deposit_file.nothing_left' } });
      } else {
        const second = await generate(run.id);
        expect(second).toMatchObject({ entry_count: 1, excluded: [] });
        expect((await links(run.id)).get(run.paychecks[0])?.batch).toBe(second.batch_id);
      }
    }
  );

  it('a run with nobody to put in a file makes none, and the refusal says why', async () => {
    const run = await approvedRun([{ bank: null }, { bank: null }]);
    const refusal = await generate(run.id).catch((e: unknown) => e as Error);
    expect(refusal).toMatchObject({ statusCode: 409, messageKey: { key: 'payrun.deposit_file.nothing_left' } });
    expect((refusal as Error).message).toContain('2 have no bank account on file');
    await untouched(run);
  });
});

describe('a file that never reached the bank is replaced', () => {
  const REASON = 'The bank refused the file';

  it('the old file is rejected, its paychecks go in the new one, and the audit log keeps both and the reason', async () => {
    const run = await twoOfThree();
    const first = await generate(run.id);
    await setAccount(run.paychecks[1], null);
    const second = await again(run.id, { batchId: first.batch_id, reason: REASON });

    expect(second).toMatchObject({ entry_count: 1, replaces_batch_id: first.batch_id });
    expect(second.excluded.map((e) => e.reason)).toEqual(['no_bank_account', 'no_bank_account']);
    expect([await statusOf(first.batch_id), await statusOf(second.batch_id)]).toEqual(['rejected', 'draft']);
    const after = await links(run.id);
    expect(run.paychecks.map((p) => after.get(p)?.batch)).toEqual([second.batch_id, null, null]);

    const { rows } = await query(
      `SELECT entity_id AS batch, action, old_values, new_values, reason, user_id FROM audit_log
        WHERE entity_type = 'direct_deposit_batches' AND reason = $1 AND entity_id = ANY($2) ORDER BY action COLLATE "C"`,
      [REASON, [first.batch_id, second.batch_id]]
    );
    expect(rows).toMatchObject([
      { batch: second.batch_id, action: 'create', user_id: f.userId, new_values: { replaces_batch_id: first.batch_id } },
      {
        batch: first.batch_id, action: 'update', user_id: f.userId,
        old_values: { status: 'draft' }, new_values: { status: 'rejected', replaced_by_batch_id: second.batch_id },
      },
    ]);
  });

  it.each(['settled', 'rejected'])('a %s file is not replaced', async (status) => {
    const run = await approvedRun([{ bank: bank(ACCOUNTS[0]) }]);
    const first = await generate(run.id);
    await setStatus(first.batch_id, status);
    await expect(again(run.id, { batchId: first.batch_id, reason: REASON })).rejects.toMatchObject({
      statusCode: 409, messageKey: { key: 'payrun.deposit_file.not_replaceable', params: { batch: first.batch_id, status } },
    });
    expect(await statusOf(first.batch_id)).toBe(status);
    expect(await batches(run.id)).toHaveLength(1);
  });

  it('asks for the reason, and for a file of this run', async () => {
    const [run, other] = [await approvedRun([{ bank: bank(ACCOUNTS[0]) }]), await approvedRun([{ bank: bank(ACCOUNTS[1]) }])];
    const [first, foreign] = [await generate(run.id), await generate(other.id)];
    await expect(again(run.id, { batchId: first.batch_id, reason: '  ' })).rejects.toMatchObject({ statusCode: 422, field: 'reason' });
    await expect(again(run.id, { batchId: foreign.batch_id, reason: REASON })).rejects.toMatchObject({ statusCode: 404 });
    expect([await statusOf(first.batch_id), await statusOf(foreign.batch_id)]).toEqual(['draft', 'draft']);
    expect((await links(run.id)).get(run.paychecks[0])?.batch).toBe(first.batch_id);
  });

  it('when the new file cannot be made, the old one stays as it was', async () => {
    const run = await approvedRun([{ bank: bank(ACCOUNTS[0]) }]);
    const first = await generate(run.id);
    await setAccount(run.paychecks[0], null);
    await expect(again(run.id, { batchId: first.batch_id, reason: REASON })).rejects.toMatchObject({ statusCode: 409 });
    expect(await statusOf(first.batch_id)).toBe('draft');
    expect((await links(run.id)).get(run.paychecks[0])?.batch).toBe(first.batch_id);
  });
});

describe('POST /v1/payroll/nacha', () => {
  const ask = (runId: string, language: string) =>
    pedir(srv, 'POST', '/v1/payroll/nacha', { pay_run_id: runId, company_info: COMPANY }, { 'accept-language': language });

  it.each([
    ['en', 'has no bank account on file. The payment is still pending and goes by other means.'],
    ['es', 'no tiene cuenta bancaria registrada. Su pago queda pendiente por otro medio.'],
  ])('answers the list and says it in %s', async (language, reason) => {
    const run = await twoOfThree();
    const r = await ask(run.id, language);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const { data } = r.body as { data: { excluded: Array<Record<string, unknown>>; excluded_total: string } };
    expect(data.excluded_total).toBe('1000.00');
    expect(data.excluded).toHaveLength(1);
    expect(data.excluded[0]).toMatchObject({ paycheck_id: run.paychecks[2], reason: 'no_bank_account' });
    const said = String(data.excluded[0].message);
    for (const part of [run.numbers[2], 'Sample Worker 3', run.paychecks[2], '1000.00', reason]) expect(said).toContain(part);
  });

  it('answers 409 and names the employee when an account cannot be read', async () => {
    const run = await approvedRun([{ bank: 'not:a:ciphertext' }]);
    const r = await ask(run.id, 'en');
    expect(r.status).toBe(409);
    expect(JSON.stringify(r.body)).toContain(`${run.numbers[0]} Sample Worker 1`);
    expect(JSON.stringify(r.body)).not.toContain('not:a:ciphertext');
    await untouched(run);
  });

  it('replaces a file by its id and a reason', async () => {
    const run = await twoOfThree();
    const first = await generate(run.id);
    const body = { pay_run_id: run.id, company_info: COMPANY, replaces_batch_id: first.batch_id };
    const refused = await pedir(srv, 'POST', '/v1/payroll/nacha', body);
    expect(refused.status).toBe(422);
    expect(JSON.stringify(refused.body)).toContain('"field":"reason"');
    const r = await pedir(srv, 'POST', '/v1/payroll/nacha', { ...body, reason: 'Never delivered' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect((r.body as { data: object }).data).toMatchObject({ replaces_batch_id: first.batch_id, entry_count: 2 });
    expect(await statusOf(first.batch_id)).toBe('rejected');
  });

  it.each([
    ['odfi_routing', { ...COMPANY, odfi_routing: undefined }],
    ['immediate_destination', { ...COMPANY, immediate_destination: '12' }],
  ])('names the field of company_info that is wrong: %s', async (field, company_info) => {
    const run = await twoOfThree();
    const r = await pedir(srv, 'POST', '/v1/payroll/nacha', { pay_run_id: run.id, company_info });
    expect(r.status, JSON.stringify(r.body)).toBe(422);
    expect(JSON.stringify(r.body)).toContain(`company_info.${field}`);
    await untouched(run);
  });

  it('the record of the request keeps the summary, not the file, and a repeated request answers what the record has', async () => {
    const run = await twoOfThree();
    const key = `nacha-${randomUUID()}`;
    const send = () =>
      pedir(srv, 'POST', '/v1/payroll/nacha', { pay_run_id: run.id, company_info: COMPANY }, { 'idempotency-key': key });
    const first = (await send()).body as { data: Record<string, unknown> };
    expect(first.data.content).toContain(ACCOUNTS[0]);
    const [record] = (await query<{ kept: string }>('SELECT resultado::text AS kept FROM idempotency_keys WHERE clave = $1', [key])).rows;
    expect(record.kept).toContain(String(first.data.batch_id));
    for (const account of ACCOUNTS) expect(record.kept).not.toContain(account);

    const repeated = await send();
    expect(repeated.status).toBe(200);
    const { content: _file, ...summary } = first.data;
    expect((repeated.body as { data: object }).data).toEqual(summary);
    expect(await batches(run.id)).toHaveLength(1);
  });
});

describe('mnemosine pay-run deposit generate', () => {
  it('writes the file for its owner only, and the screen says who is out with no account number', async () => {
    const run = await twoOfThree();
    const path = target();
    const r = await cli([run.id, '--file', companyFile, '--output', path, '--yes']);
    expect(r.exitCode, r.error).toBe(0);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readFileSync(path, 'utf8')).toContain(ACCOUNTS[0]);
    for (const part of [run.numbers[2], 'Sample Worker 3', run.paychecks[2], '1000.00', 'has no bank account on file']) {
      expect(everythingSaid(r)).toContain(part);
    }
    for (const account of ACCOUNTS) expect(everythingSaid(r)).not.toContain(account);
    expect(await batches(run.id)).toMatchObject([{ total: '2000.00', entries: 2 }]);
    expect(await audited(run.id)).toHaveLength(1);
  });

  it('says the same as the API in --json, and never the content of the file', async () => {
    const run = await twoOfThree();
    const r = await cli([run.id, '--file', companyFile, '--output', target(), '--yes', '--json']);
    const [row] = (JSON.parse(r.out) as { rows: Array<Record<string, unknown>> }).rows;
    expect(row).toMatchObject({ pay_run: run.id, dry_run: false, entry_count: 2, total_amount: '2000.00', excluded_total: '1000.00' });
    expect(row.excluded).toMatchObject([{ paycheck_id: run.paychecks[2], reason: 'no_bank_account', net_pay: '1000.00' }]);
    expect(row).not.toHaveProperty('content');
    for (const account of ACCOUNTS) expect(everythingSaid(r)).not.toContain(account);
  });

  it('--dry-run says who goes and who does not, and writes nothing', async () => {
    const run = await twoOfThree();
    const path = target();
    const r = await cli([run.id, '--file', companyFile, '--output', path, '--dry-run']);
    expect(r.exitCode, r.error).toBe(0);
    // Who goes is the table; who does not, the notices beside it.
    expect(run.numbers.map((n) => r.out.includes(n))).toEqual([true, true, false]);
    expect(r.err).toContain(`${run.numbers[2]} Sample Worker 3`);
    expect(r.err).toContain('has no bank account on file');
    for (const account of ACCOUNTS) expect(everythingSaid(r)).not.toContain(account);
    expect(existsSync(path)).toBe(false);
    await untouched(run);
  });

  it('never writes over a file, and asks for a path instead of printing', async () => {
    const run = await twoOfThree();
    const path = target();
    writeFileSync(path, 'before');
    const over = await cli([run.id, '--file', companyFile, '--output', path, '--yes']);
    expect(over.exitCode).toBe(2);
    expect(readFileSync(path, 'utf8')).toBe('before');
    const nowhere = await cli([run.id, '--file', companyFile, '--yes']);
    expect(nowhere.exitCode).toBe(2);
    expect(nowhere.error).toContain('--output');
    await untouched(run);
  });

  it('leaves no file behind when the run is refused or the person says no', async () => {
    const unreadable = await approvedRun([{ bank: 'not:a:ciphertext' }]);
    const path = target();
    const refused = await cli([unreadable.id, '--file', companyFile, '--output', path, '--yes']);
    expect(refused.exitCode).toBe(5);
    expect(refused.error).toContain(`${unreadable.numbers[0]} Sample Worker 1`);
    expect(existsSync(path)).toBe(false);

    const run = await twoOfThree();
    const no = await cli([run.id, '--file', companyFile, '--output', path], { confirm: false });
    expect(no.exitCode).not.toBe(0);
    expect(existsSync(path)).toBe(false);
    await untouched(run);
  });

  it('asks for the permission of the route and answers a run of another entity as one that does not exist', async () => {
    const run = await twoOfThree();
    const reader = `reader-${randomUUID().slice(0, 8)}@example.test`;
    await query(
      `INSERT INTO users (id, tenant_id, email, password_hash, first_name, last_name, roles, permissions, accessible_entities, is_active)
       VALUES ($1,$2,$3,'x','Only','Reader','["viewer"]'::jsonb,'["payroll:read"]'::jsonb,$4::jsonb,true)`,
      [randomUUID(), f.tenantId, reader, JSON.stringify([f.entityId])]
    );
    const denied = await cli([run.id, '--file', companyFile, '--output', target(), '--yes'], { user: reader });
    expect(denied.exitCode).toBe(7);
    expect(denied.error).toContain('payroll:approve');
    const foreign = await cli([run.id, '--file', companyFile, '--output', target(), '--yes'], { entity: sibling.entityId });
    expect(foreign.exitCode).toBe(3);
    await untouched(run);
  });

  it('a retry with the same key writes no second batch', async () => {
    const run = await twoOfThree();
    const argv = [run.id, '--file', companyFile, '--output', target(), '--yes', '--idempotency-key', `k-${run.id}`];
    expect((await cli(argv)).exitCode).toBe(0);
    const again = await cli(argv);
    expect(again.exitCode, again.error).toBe(0);
    expect(again.err).toContain('was already generated');
    expect(await batches(run.id)).toHaveLength(1);
  });

  it('--replace needs its reason; --dry-run with it shows the result and writes nothing; then it replaces', async () => {
    const run = await twoOfThree();
    const first = await generate(run.id);
    const path = target();
    const argv = [run.id, '--file', companyFile, '--output', path, '--replace', first.batch_id];
    expect((await cli([...argv, '--yes'])).error).toContain('--reason');

    const rehearsal = await cli([...argv, '--reason', 'Never delivered', '--dry-run']);
    expect(rehearsal.exitCode, rehearsal.error).toBe(0);
    expect(run.numbers.map((n) => rehearsal.out.includes(n))).toEqual([true, true, false]);
    expect(rehearsal.err).toContain(first.batch_id);
    expect([await statusOf(first.batch_id), existsSync(path)]).toEqual(['draft', false]);
    expect(await batches(run.id)).toHaveLength(1);
    expect(await audited(run.id)).toHaveLength(1);

    const done = await cli([...argv, '--reason', 'Never delivered', '--yes']);
    expect(done.exitCode, done.error).toBe(0);
    expect(await statusOf(first.batch_id)).toBe('rejected');
    expect(existsSync(path)).toBe(true);
  });

  it.each([['full', 'ENOSPC'], ['closeFails', 'EIO']] as const)(
    'when the disk fails (%s) there is no batch and no file, and the error is the first one', async (failure, code) => {
      const run = await twoOfThree();
      const path = target();
      disk[failure] = true;
      const r = await cli([run.id, '--file', companyFile, '--output', path, '--yes']);
      expect(r.exitCode).not.toBe(0);
      expect(r.error).toContain(code);
      expect(existsSync(path)).toBe(false);
      await untouched(run);
      Object.assign(disk, { full: false });
      expect((await cli([run.id, '--file', companyFile, '--output', path, '--yes'])).exitCode).toBe(0);
    }
  );
});
