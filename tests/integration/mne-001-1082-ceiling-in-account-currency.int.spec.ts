import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import { entityScope, olvidarAlcances } from '../../src/database/scope.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { previsualizarCotejo } from '../../src/services/banking/match-service.js';
import { autoMatchUnreconciled } from '../../src/services/banking/matching.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';

// ============================================================
// MNE-001-1082 (#1575), against Postgres.
//
// A Mexican entity with a dollar account. `cotejo_monto_maximo_auto` says
// 50,000 MXN (nobody answered), and a 4,000 USD line pairs exactly with an
// open invoice (confidence 1.0). Before, the line was measured against 50,000
// as if both were pesos and paired on its own. Now the ceiling is converted to
// dollars at the DOF rate of the line's day (the default of
// `fuente_tipo_cambio`), 20.00: 2,500.00 USD, and the line is left for a
// person; on a day with no rate it is left too, naming the missing rate. A
// peso account reads 50,000 MXN as before.
//
// The rates are synthetic and on days no other spec uses; `exchange_rates`
// is a table the whole run shares, so it is set aside and restored.
// ============================================================

apartarCatalogos('exchange_rates');

let f: Fixture;
const accounts = new Map<string, string>();

/** The bank account in `currency`, opened once on a ledger account of its own. */
async function bankAccount(currency: string): Promise<string> {
  const known = accounts.get(currency);
  if (known) return known;
  const id = uuidv4();
  const gl = (
    await query<{ id: string }>(
      `SELECT a.id FROM accounts a
        WHERE a.entity_id = $1 AND a.account_type = 'asset'
          AND NOT EXISTS (SELECT 1 FROM bank_accounts b WHERE b.gl_account_id = a.id)
        ORDER BY a.code COLLATE "C" LIMIT 1`,
      [f.entityId]
    )
  ).rows[0].id;
  await query(
    `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id, currency_code, is_active)
     VALUES ($1, $2, $3, 'Banco de prueba', $4, $5, true)`,
    [id, f.entityId, `Operativa ${currency}`, gl, currency]
  );
  accounts.set(currency, id);
  return id;
}

/** A line of `amount` on `day` in the `currency` account, with an open invoice of the same amount and day. */
async function exactPair(currency: string, amount: string, day: string): Promise<{ account: string; tx: string }> {
  const account = await bankAccount(currency);
  const customer = uuidv4();
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, created_by)
     VALUES ($1, $2, $3, 'Cliente prueba', $4)`,
    [customer, f.entityId, `C-${customer.slice(0, 8)}`, f.userId]
  );
  const invoice = uuidv4();
  await query(
    `INSERT INTO invoices (id, entity_id, invoice_number, customer_id, subtotal, tax_amount,
      total_amount, currency_code, invoice_date, due_date, status, amount_paid, amount_due,
      description, created_by)
     VALUES ($1, $2, $3, $4, $5, '0', $5, $6, $7::date, $7::date, 'sent', 0, $5, 'Servicios', $8)`,
    [invoice, f.entityId, `F-${invoice.slice(0, 8)}`, customer, amount, currency, day, f.userId]
  );
  const tx = uuidv4();
  await query(
    `INSERT INTO bank_transactions (id, bank_account_id, transaction_date, amount, transaction_type, description, is_matched)
     VALUES ($1, $2, $3::date, $4::numeric, 'credit', 'Deposito cliente', false)`,
    [tx, account, day, amount]
  );
  return { account, tx };
}

beforeAll(async () => {
  olvidarAlcances();
  f = await crearInquilino('MNE-001-1082 · a Mexican entity with a dollar account');
  await seedPolicies({ tenantId: f.tenantId });
  // The DOF's USD/MXN for one day only.
  await query(
    `INSERT INTO exchange_rates (id, from_currency, to_currency, rate, effective_date, source, rate_type, created_by)
     VALUES ($1, 'USD', 'MXN', 20.0000, '2026-05-12'::date, 'dof', 'spot', $2)`,
    [uuidv4(), f.userId]
  );
}, 240_000);

afterAll(async () => {
  await closeDatabase();
});

const fifty = { amount: 2500, currency: 'USD', converted: { amount: 50000, currency: 'MXN', source: 'dof', date: '2026-05-12' } };

describe('a dollar line against the 50,000 MXN ceiling', () => {
  it('bank match preview: 4,000 USD is over 2,500.00 USD, and the proposal names the ceiling', async () => {
    const { tx } = await exactPair('USD', '4000.0000', '2026-05-12');
    const [p] = await previsualizarCotejo(entityScope(f.tenantId, f.entityId), { txId: tx });
    expect([p.propuesta?.confianza, p.aplicable, p.motivo]).toEqual([1, false, 'monto-sobre-piso']);
    expect(p.ceiling).toMatchObject(fifty);
  });

  it('a 2,000 USD line of the same day is under the converted ceiling and pairs', async () => {
    const { tx } = await exactPair('USD', '2000.0000', '2026-05-12');
    const [p] = await previsualizarCotejo(entityScope(f.tenantId, f.entityId), { txId: tx });
    expect([p.aplicable, p.motivo]).toEqual([true, null]);
  });

  it('a day with no DOF rate leaves the line for a person and names the missing rate', async () => {
    const { tx } = await exactPair('USD', '100.0000', '2026-05-13');
    const [p] = await previsualizarCotejo(entityScope(f.tenantId, f.entityId), { txId: tx });
    expect([p.aplicable, p.motivo]).toEqual([false, 'no-exchange-rate']);
    expect(p.ceiling).toEqual({ amount: 0, currency: 'USD', missingRate: { from: 'MXN', to: 'USD', date: '2026-05-13' } });
  });

  it('the REST auto-match reads the same ceiling: only the 2,000 pairs, and each result names its ceiling', async () => {
    const account = await bankAccount('USD');
    const r = await autoMatchUnreconciled(account, { scope: entityScope(f.tenantId, f.entityId) });
    expect(r.matched).toBe(1);
    const byAmount = new Map<string, unknown>();
    for (const res of r.results) {
      const [tx] = (await query<{ amount: string; is_matched: boolean }>(
        `SELECT amount::text AS amount, is_matched FROM bank_transactions WHERE id = $1`, [res.transaction_id]
      )).rows;
      byAmount.set(tx.amount, { matched: tx.is_matched, ceiling: res.ceiling });
    }
    expect(byAmount.get('4000.0000')).toMatchObject({ matched: false, ceiling: fifty });
    expect(byAmount.get('2000.0000')).toMatchObject({ matched: true, ceiling: fifty });
    expect(byAmount.get('100.0000')).toMatchObject({ matched: false, ceiling: { amount: 0, missingRate: { date: '2026-05-13' } } });
  });
});

describe('a peso account', () => {
  it('reads 50,000 MXN as before, without a rate', async () => {
    const { tx } = await exactPair('MXN', '4000.0000', '2026-05-13');
    const [p] = await previsualizarCotejo(entityScope(f.tenantId, f.entityId), { txId: tx });
    expect([p.aplicable, p.motivo]).toEqual([true, null]);
    expect(p.ceiling).toEqual({ amount: 50000, currency: 'MXN' });
  });
});
