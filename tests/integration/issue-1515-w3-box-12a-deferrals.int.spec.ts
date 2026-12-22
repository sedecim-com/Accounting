import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';

import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { readW3 } from '../../src/services/payroll/usa/forms/w3-generator.js';
import { encrypt } from '../../src/utils/encryption.js';

// ============================================================
// #1515 · W-3 BOX 12a TOTALS EVERY DEFERRAL CODE THE W-2s REPORT
//
// General Instructions for Forms W-2 and W-3 (2026),
// https://www.irs.gov/pub/irs-pdf/iw2w3.pdf, read 2026-12-15, Box 12a—Deferred
// compensation: «Enter the total of all amounts reported with codes D through
// H, S, Y, AA, BB, and EE in box 12 on Forms W-2. Do not enter a code.» And:
// «The total of Form W-2 box 12 amounts reported with codes A through C, J
// through R, T through W, Z, DD, FF through II, TA, TP, and TT is not reported
// on Form W-3.» `readW3` summed code D only, so a Roth 401(k) (code AA, which
// the W-2 writes) was left out of box 12a.
//
// Hand figures:
//  · W-2 of A: D 5,000.00 and DD 6,000.00; W-2 of B: AA 3,000.00 and
//    W 1,500.00. Box 12a = 5,000.00 + 3,000.00 = 8,000.00 (develop: 5,000.00);
//    DD and W stay off the W-3.
//  · Adding a W-2 of C with E 100, F 200, G 300, H 400, S 500, Y 600, BB 700
//    and EE 800 (3,600.00), plus C 50.00 and V 1,000.00 that the W-3 does not
//    carry: box 12a = 8,000.00 + 3,600.00 = 11,600.00.
// The rows are written straight into tax_form_filings, as generateW2 stores
// them: the W-2 generator writes D, W, AA and DD only, and the W-3 must add
// whatever deferral code a live W-2 carries. No pay run, so no worker is owed
// a W-2 and readW3 does not refuse. Fake SSN only.
// ============================================================

const SSN = '000-00-1515';

let f: Fixture;
let schedule: string;

async function w2(number: string, box12: Array<{ code: string; amount: number }>): Promise<void> {
  const employeeId = uuidv4();
  await query(
    `INSERT INTO employees (id, tenant_id, entity_id, employee_number, first_name, last_name,
       hire_date, status, country_code, ssn_encrypted, pay_schedule_id, salary_type, currency_code,
       w4_data, work_state, residence_state)
     VALUES ($1, $2, $3, $4, 'Sample', $4, '2020-01-01', 'active', 'US', $5, $6, 'salary', 'USD',
       '{"filing_status":"single"}'::jsonb, 'TX', 'TX')`,
    [employeeId, f.tenantId, f.entityId, number, encrypt(SSN), schedule]
  );
  await query(
    `INSERT INTO tax_form_filings (tenant_id, entity_id, form_type, tax_year, status, data, employee_id)
     VALUES ($1, $2, 'w2', 2026, 'ready', $3::jsonb, $4)`,
    [f.tenantId, f.entityId, JSON.stringify({ tax_year: 2026, box_1_wages: 60000, box_12: box12 }), employeeId]
  );
}

beforeAll(async () => {
  f = await crearInquilino('#1515 · W-3 box 12a', { pais: 'US' });
  schedule = uuidv4();
  await query(
    `INSERT INTO pay_schedules (id, tenant_id, entity_id, name, frequency, country_code, first_period_start, is_active)
     VALUES ($1, $2, $3, 'Monthly', 'monthly', 'US', '2026-01-01', true)`,
    [schedule, f.tenantId, f.entityId]
  );
});

afterAll(async () => {
  await closeDatabase();
});

describe('W-3 box 12a is the total of the deferral codes of the W-2s', () => {
  it('a 401(k) code D 5,000.00 and a Roth 401(k) code AA 3,000.00 give 8,000.00; W and DD stay off', async () => {
    await w2('US-1515-A', [{ code: 'D', amount: 5000 }, { code: 'DD', amount: 6000 }]);
    await w2('US-1515-B', [{ code: 'AA', amount: 3000 }, { code: 'W', amount: 1500 }]);

    const w3 = await readW3(f.tenantId, f.entityId, 2026);
    expect(w3.total_w2_count).toBe(2);
    expect(w3.box_12a_deferred.toFixed(2)).toBe('8000.00');
  });

  it('codes E to H, S, Y, BB and EE add in too; C and V do not', async () => {
    await w2('US-1515-C', [
      { code: 'E', amount: 100 }, { code: 'F', amount: 200 }, { code: 'G', amount: 300 },
      { code: 'H', amount: 400 }, { code: 'S', amount: 500 }, { code: 'Y', amount: 600 },
      { code: 'BB', amount: 700 }, { code: 'EE', amount: 800 },
      { code: 'C', amount: 50 }, { code: 'V', amount: 1000 },
    ]);

    const w3 = await readW3(f.tenantId, f.entityId, 2026);
    expect(w3.total_w2_count).toBe(3);
    expect(w3.box_12a_deferred.toFixed(2)).toBe('11600.00');
  });
});
