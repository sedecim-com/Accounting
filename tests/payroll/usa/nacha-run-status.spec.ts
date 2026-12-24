import { describe, it, expect, vi, beforeEach } from 'vitest';

// MNE-001-720 (#601): the deposit file reads the run's status in the statement
// that already reads the run, and a run that is not approved costs that one
// statement: no paycheck is read, no account is decrypted, nothing is written.

const { mockQuery } = vi.hoisted(() => ({ mockQuery: vi.fn() }));
vi.mock('../../../src/database/connection.js', () => ({
  currentTenant: () => 't-1',
  withTransaction: (fn: (client: unknown) => unknown) => fn({ query: mockQuery }),
}));

import { encrypt } from '../../../src/utils/encryption.js';
import { generateNachaFile } from '../../../src/services/payroll/usa/nacha-generator.js';

const scope = { kind: 'entity', tenantId: 't-1', entityId: 'ent-1' } as const;
const company = {
  immediate_destination: '021000021', immediate_origin: '1234567890', company_name: 'SAMPLE CO',
  company_identification: '1234567890', odfi_routing: '02100002', effective_entry_date: '',
};

const paycheck = () => ({
  id: 'p-1', net_pay: '10.00', first_name: 'Sample', last_name: 'Worker', employee_number: 'E-1', country_code: 'US',
  bank_account_encrypted: encrypt(JSON.stringify({ routing: '021000021', account: '111122223333' })),
  batch_id: null, batch_created_at: null,
});

function runIs(status: string, paychecks: object[] = []): void {
  const net = paychecks.length > 0 ? '10.00' : '0.00';
  mockQuery.mockImplementation(async (sql: string) =>
    /FROM pay_runs pr/.test(sql)
      ? { rows: [{ tenant_id: 't-1', pay_date: '2026-03-20', status, net }] }
      : /FROM paychecks p/.test(sql) ? { rows: paychecks } : { rows: [], rowCount: paychecks.length }
  );
}

beforeEach(() => mockQuery.mockReset());

describe('the deposit file asks the run for its status', () => {
  it.each(['draft', 'calculating', 'calculated', 'voided'])('a %s run is refused by key after one statement', async (status) => {
    runIs(status);
    await expect(generateNachaFile(scope, 'run-1', company, { userId: 'u-1' })).rejects.toMatchObject({
      statusCode: 409,
      messageKey: { key: 'payrun.deposit_file.run_not_approved', params: { id: 'run-1', status } },
    });
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });

  it.each(['approved', 'paid'])('a run that is %s costs the run, its paychecks, the batch, the link and the audit row', async (status) => {
    runIs(status, [paycheck()]);
    const file = await generateNachaFile(scope, 'run-1', company, { userId: 'u-1' });
    expect(file.entry_count).toBe(1);
    expect(mockQuery).toHaveBeenCalledTimes(5);
    expect(String(mockQuery.mock.calls[0][0])).toMatch(/SELECT pr\.tenant_id, pp\.pay_date, pr\.status, .* FROM pay_runs pr[\s\S]*FOR UPDATE OF pr/);
  });

  it('a run with no paychecks makes no file and writes nothing', async () => {
    runIs('approved');
    await expect(generateNachaFile(scope, 'run-1', company, { userId: 'u-1' })).rejects.toMatchObject({
      statusCode: 409, messageKey: { key: 'payrun.deposit_file.nothing_left' },
    });
    expect(mockQuery).toHaveBeenCalledTimes(2);
  });

  it('a run outside the scope is a 404 whatever its status would be', async () => {
    mockQuery.mockResolvedValue({ rows: [] });
    await expect(generateNachaFile(scope, 'run-1', company, { userId: 'u-1' })).rejects.toMatchObject({ statusCode: 404 });
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });
});
