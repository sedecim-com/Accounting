import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { crearInquilino, crearEntidadHermana, type Fixture } from './helpers/tenant-fixture.js';
import { query, closeDatabase } from '../../src/database/connection.js';
import { entityScope } from '../../src/database/scope.js';
import { normalizeTaxId } from '../../src/services/ap/vendor-service.js';
import { listCustomerTaxProfiles, setCustomerTaxProfile } from '../../src/services/ar/customer-service.js';
import { ConflictError, NotFoundError, ValidationError } from '../../src/utils/errors.js';

// MNE-001-665 (#607, part 2) · `customer tax set --rfc` against Postgres: the
// reason is required, the RFC is checked by the vendor side's validator
// (`normalizeTaxId`), and an RFC another customer of the entity carries is
// refused naming that customer. Every RFC is synthetic.

const REASON = 'Tax status certificate received in October';
const RFC = 'CCO120301AB1';

let f: Fixture;
let sister: Fixture;

async function customer(fx: Fixture, name: string, taxId: string | null = null): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, 'MXN', $7)`,
    [id, fx.entityId, `C-${id.slice(0, 8)}`, name, taxId, taxId === null ? null : 'rfc', fx.userId]
  );
  return id;
}

const set = (id: string, taxId: string, reason?: string, fx: Fixture = f) =>
  setCustomerTaxProfile(id, entityScope(fx.tenantId, fx.entityId), { taxId },
    { userId: fx.userId, tenantId: fx.tenantId, reason });
const storedTaxId = async (id: string) =>
  (await query<{ tax_id: string | null }>(`SELECT tax_id FROM customers WHERE id = $1`, [id])).rows[0].tax_id;
const auditRows = async (id: string) =>
  (await query<{ user_id: string; old_values: Record<string, unknown>; new_values: Record<string, unknown>; reason: string | null }>(
    `SELECT user_id, old_values, new_values, reason FROM audit_log
      WHERE entity_type = 'customers' AND entity_id = $1 AND action = 'update'`,
    [id]
  )).rows;
/** What the vendor side's validator says about `raw`. */
const vendorVerdict = (raw: string): string => {
  try {
    normalizeTaxId(raw, 'rfc');
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error(`normalizeTaxId accepted ${raw}`);
};

beforeAll(async () => {
  f = await crearInquilino('MNE-665 customer RFC');
  sister = await crearEntidadHermana(f, 'MNE-665 sister');
});

afterAll(async () => {
  await closeDatabase();
});

describe('customer tax set --rfc (MNE-001-665)', () => {
  it('refuses an RFC without a reason, or with a blank one, and writes nothing', async () => {
    const id = await customer(f, 'Sin Motivo SA');
    for (const reason of [undefined, '', '   ']) {
      await expect(set(id, RFC, reason)).rejects.toMatchObject({
        messageKey: { key: 'error.VALIDATION_ERROR.customer.tax_id_reason_required' },
      });
    }
    expect(await storedTaxId(id)).toBeNull();
    expect(await auditRows(id)).toEqual([]);
  });

  it.each([
    ['an impossible date (month 99)', 'CCO129901AB1'],
    ['the wrong shape', 'NO-ES-RFC'],
  ])('refuses %s with the vendor side\'s validator', async (_label, raw) => {
    const id = await customer(f, 'Forma Mala SA');
    const refusal = await set(id, raw, REASON).catch((e: unknown) => e);
    expect(refusal).toBeInstanceOf(ValidationError);
    expect((refusal as ValidationError).message).toBe(vendorVerdict(raw));
    expect(await storedTaxId(id)).toBeNull();
    expect(await auditRows(id)).toEqual([]);
  });

  it('refuses an RFC another customer of the entity carries, naming that customer', async () => {
    // Stored as a hand-typed record would have it: lower case, with hyphens.
    const holder = await customer(f, 'Titular Original SA', 'cco-120301-ab1');
    const number = (await query<{ customer_number: string }>(
      `SELECT customer_number FROM customers WHERE id = $1`, [holder]
    )).rows[0].customer_number;
    const id = await customer(f, 'Segundo Alta SA');

    const refusal = await set(id, RFC, REASON).catch((e: unknown) => e);
    expect(refusal).toBeInstanceOf(ConflictError);
    expect((refusal as ConflictError).messageKey).toMatchObject({
      key: 'error.RESOURCE_ALREADY_EXISTS.customer.tax_id_taken',
      params: { taxId: RFC, number, name: 'Titular Original SA' },
    });
    expect(await storedTaxId(id)).toBeNull();
    expect(await auditRows(id)).toEqual([]);

    // A customer of another entity with the same RFC is no obstacle.
    const elsewhere = await customer(sister, 'Otra Entidad SA');
    await set(elsewhere, RFC, REASON, sister);
    expect(await storedTaxId(elsewhere)).toBe(RFC);
  });

  it('lets the SAT generic RFC sit on several customers', async () => {
    const one = await customer(f, 'Publico Uno', 'XAXX010101000');
    const two = await customer(f, 'Publico Dos');
    await set(two, 'XAXX010101000', REASON);
    expect(await storedTaxId(one)).toBe('XAXX010101000');
    expect(await storedTaxId(two)).toBe('XAXX010101000');
  });

  it('writes the RFC with its reason, and the audit row keeps old, new, who and why', async () => {
    const id = await customer(f, 'Correccion SA', 'TST010101AA1');
    const profile = await set(id, ' tst010101ab2 ', REASON);
    expect(profile.tax_id).toBe('TST010101AB2');
    expect(await storedTaxId(id)).toBe('TST010101AB2');
    const rows = await auditRows(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      user_id: f.userId,
      reason: REASON,
      old_values: { tax_id: 'TST010101AA1' },
      new_values: { tax_id: 'TST010101AB2', tax_id_type: 'rfc' },
    });
  });

  it('answers for a customer of another entity as for one that does not exist', async () => {
    const theirs = await customer(sister, 'Ajeno SA');
    await expect(set(theirs, 'TST010101AC3', REASON)).rejects.toThrow(NotFoundError);
    expect(await storedTaxId(theirs)).toBeNull();
  });

  it('customer tax list --missing flags a stored RFC the validator refuses', async () => {
    const id = await customer(f, 'Fecha Imposible SA', 'CCO129901AB9');
    // Complete otherwise: only the RFC can put it on the list.
    await query(
      `UPDATE customers SET tax_regime = '601', tax_postal_code = '06600', uso_cfdi = 'G03' WHERE id = $1`, [id]
    );
    const { rows } = await listCustomerTaxProfiles(entityScope(f.tenantId, f.entityId), { missing: true, limit: 500 });
    expect(rows.map((r) => r.id)).toContain(id);
  });
});
