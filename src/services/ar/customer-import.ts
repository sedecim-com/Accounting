import type { RecordImport } from '../record-import/engine.js';
import { auditedSource, taxIdKeys } from '../record-import/engine.js';
import { createCustomer, customerLabel, customerTaxId, type CreateCustomerInput } from './customer-service.js';

/**
 * MNE-001-1267 (#1327) · What `customer import` says of a customer: its
 * columns, the data `customer create` takes, and how two are the same one.
 * The rules of every load are the engine's (record-import/engine.ts).
 *
 * Like `customer create` it takes no credit limit, no accounts and no fiscal
 * profile: each has its command, with its own checks.
 */
export const customerImport: RecordImport<CreateCustomerInput> = {
  kind: 'customer',
  auditedAs: 'customers',
  keptAs: 'customers',
  columns: [
    { name: 'name', aliases: ['nombre', 'razon_social', 'company_name', 'cliente'], field: 'company_name', maxLength: 255 },
    { name: 'first_name', aliases: ['nombre_de_pila', 'nombres'], field: 'first_name', maxLength: 100 },
    { name: 'last_name', aliases: ['apellidos', 'apellido'], field: 'last_name', maxLength: 100 },
    { name: 'tax_id', aliases: ['rfc'], field: 'tax_id', maxLength: 50 },
    { name: 'tax_id_type', aliases: ['tipo_de_identificador'], field: 'tax_id_type' },
    { name: 'email', aliases: ['correo', 'correo_electronico', 'e_mail'], field: 'email', maxLength: 255 },
    { name: 'phone', aliases: ['telefono'], field: 'phone', maxLength: 50 },
    { name: 'terms', aliases: ['payment_terms', 'condiciones', 'condiciones_de_pago'], field: 'payment_terms', maxLength: 100 },
    { name: 'currency', aliases: ['currency_code', 'moneda'], field: 'currency_code' },
  ],
  anyOf: ['name', 'first_name'],

  async read(row, ctx) {
    const [companyName, firstName] = [row.text('name'), row.text('first_name')];
    if (companyName === null && firstName === null) row.defect('name', { key: 'record_import.name_missing' });
    const tax = await row.taxId(ctx.country);
    if (tax) await row.attempt('tax_id_type', () => customerTaxId(tax.taxId, tax.taxIdType));
    return {
      entity_id: ctx.scope.entityId,
      created_by: ctx.userId,
      company_name: companyName,
      first_name: firstName,
      last_name: row.text('last_name'),
      tax_id: tax?.taxId ?? null,
      tax_id_type: tax?.taxIdType ?? null,
      email: row.text('email'),
      phone: row.text('phone'),
      payment_terms: row.text('terms'),
      currency_code: row.currency('currency'),
    };
  },

  identity: (input) => ({ keys: taxIdKeys(input.tax_id), hasTaxId: Boolean(input.tax_id), name: customerLabel(input) }),

  async stored(client, entityId) {
    const { rows } = await client.query<{
      id: string; customer_number: string; tax_id: string | null;
      company_name: string | null; first_name: string | null; last_name: string | null;
    }>(
      `SELECT id, customer_number, tax_id, company_name, first_name, last_name FROM customers
        WHERE entity_id = $1 ORDER BY customer_number COLLATE "C"`,
      [entityId]
    );
    return rows.map((r) => ({
      id: r.id,
      number: r.customer_number,
      name: customerLabel(r),
      keys: taxIdKeys(r.tax_id),
      hasTaxId: Boolean(r.tax_id),
    }));
  },

  async create(client, input, source) {
    const created = await createCustomer(input, { client, auditedSource: auditedSource(source) });
    return { id: created.id, number: created.customer_number };
  },
};
