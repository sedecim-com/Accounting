import { auditedSource, nameKey, taxIdKeys, type RecordImport } from '../record-import/engine.js';
import { resolveAccount } from '../accounting/account-service.js';
import {
  checkedDiotIdentity,
  createVendor,
  isIndividualTinType,
  parsePaymentTerms,
  VENDOR_TAX_ID_TYPES,
  type CreateVendorInput,
} from './vendor-service.js';

/**
 * MNE-001-1268 (#1337) · What `vendor import` says of a vendor: its columns,
 * the data `vendor create` takes with the same checks (`normalizeTaxId`,
 * `parsePaymentTerms`, `checkedDiotIdentity`), and how two are the same one.
 * The rules of every load are the engine's (record-import/engine.ts).
 *
 * A FILE WITH BANK DATA IS REFUSED WHOLE. The vendor's account decides where
 * the money goes, and a list that travels by mail is the easiest place to
 * change one: it is captured per vendor, never taken from a file. Its other
 * columns are not loaded either, so nobody reads the load as having kept them.
 */

/** Words of a header that say where a vendor is paid. A column this load knows, such as the default expense account, never gets here. */
const BANK_WORDS =
  /(^|_)(banco|bancos|bank|bancari[oa]s?|clabe|cta|ctas|cuentas?|accounts?|acct|iban|swift|bic|aba|routing|sucursal|beneficiari[oa]|beneficiary|tarjeta|card|spei|transferencia|deposito)(_|$)|clabe|iban|banc/;

export const isBankHeader = (key: string): boolean => BANK_WORDS.test(key);

const foreignKey = (country: string | null | undefined, id: string | null | undefined): string[] => {
  const key = (id ?? '').toUpperCase().replace(/[\s-]/g, '');
  return key === '' ? [] : [`foreign_tax_id:${(country ?? '').trim().toUpperCase()}:${key}`];
};

/**
 * MNE-001-1368 · What is stored of a person's number is encrypted: a stored
 * vendor is known again by its last four digits and its name. Nothing is decrypted.
 */
const last4Key = (last4: string | null | undefined, name: string): string[] =>
  last4 ? [`tax_id:last4:${last4}:${nameKey(name)}`] : [];

export const vendorImport: RecordImport<CreateVendorInput> = {
  kind: 'vendor',
  auditedAs: 'vendor',
  keptAs: 'vendors',
  columns: [
    { name: 'name', aliases: ['nombre', 'razon_social', 'company_name', 'proveedor'], field: 'company_name', maxLength: 255 },
    { name: 'contact', aliases: ['contacto', 'contact_name'], field: 'contact_name', maxLength: 255 },
    { name: 'tax_id', aliases: ['rfc'], field: 'tax_id', maxLength: 50 },
    { name: 'tax_id_type', aliases: ['tipo_de_identificador'], field: 'tax_id_type' },
    { name: 'email', aliases: ['correo', 'correo_electronico', 'e_mail'], field: 'email', maxLength: 255 },
    { name: 'phone', aliases: ['telefono'], field: 'phone', maxLength: 50 },
    { name: 'terms', aliases: ['payment_terms', 'condiciones', 'condiciones_de_pago'], field: 'payment_terms', maxLength: 100 },
    { name: 'currency', aliases: ['currency_code', 'moneda'], field: 'currency_code' },
    {
      name: 'default_account',
      aliases: ['default_expense_account', 'expense_account', 'cuenta_de_gasto', 'cuenta_contable'],
      field: 'default_expense_account_id',
    },
    { name: '1099', aliases: ['is_1099', 'is_1099_vendor'], field: 'is_1099_vendor' },
    { name: 'supplies_merchandise', aliases: ['surte_mercancia'], field: 'supplies_merchandise' },
    { name: 'diot_party_type', aliases: ['tipo_de_tercero', 'tipo_tercero'], field: 'tipo_tercero' },
    { name: 'diot_operation_type', aliases: ['tipo_de_operacion', 'tipo_operacion'], field: 'tipo_operacion' },
    { name: 'foreign_tax_id', aliases: ['id_fiscal_extranjero', 'id_fiscal'], field: 'id_fiscal_extranjero' },
    { name: 'country', aliases: ['pais', 'pais_de_residencia'], field: 'pais_residencia' },
    { name: 'other_jurisdiction', aliases: ['otra_jurisdiccion'], field: 'foreign_tax_jurisdiction' },
    { name: 'nationality', aliases: ['nacionalidad'], field: 'nacionalidad' },
  ],
  anyOf: ['name'],

  refusedHeader: (key, header) =>
    isBankHeader(key)
      ? { key: 'error.VALIDATION_ERROR.record_import.bank_column', params: { column: header } }
      : null,

  async read(row, ctx) {
    const name = row.text('name');
    if (name === null) row.defect('name', { key: 'record_import.name_missing' });
    const tax = await row.taxId(ctx.country, VENDOR_TAX_ID_TYPES);

    const stated = row.text('terms') ?? 'Net 30';
    const terms = parsePaymentTerms(stated);
    if (!terms.recognized) {
      row.defect('terms', { key: 'record_import.terms_not_understood', params: { value: stated } });
    }
    const code = row.text('default_account');
    const account = code === null
      ? undefined
      : await row.attempt('default_account', () => resolveAccount(ctx.scope.entityId, code));
    const diot = await row.attempt('diot_party_type', () =>
      checkedDiotIdentity({}, {
        tipo_tercero: row.text('diot_party_type'),
        tipo_operacion: row.text('diot_operation_type'),
        id_fiscal_extranjero: row.text('foreign_tax_id'),
        pais_residencia: row.text('country'),
        foreign_tax_jurisdiction: row.text('other_jurisdiction'),
        nacionalidad: row.text('nationality'),
      })
    );
    return {
      entity_id: ctx.scope.entityId,
      created_by: ctx.userId,
      company_name: name ?? '',
      contact_name: row.text('contact'),
      tax_id: tax?.taxId ?? null,
      tax_id_type: tax?.taxIdType ?? null,
      email: row.text('email'),
      phone: row.text('phone'),
      payment_terms: terms.normalized,
      default_expense_account_id: account?.id ?? null,
      currency_code: row.currency('currency'),
      is_1099_vendor: row.yesNo('1099'),
      supplies_merchandise: row.yesNo('supplies_merchandise'),
      ...diot,
    };
  },

  identity: (input) => ({
    keys: [
      ...taxIdKeys(input.tax_id),
      ...(isIndividualTinType(input.tax_id_type) ? last4Key(input.tax_id?.slice(-4), input.company_name) : []),
      ...foreignKey(input.pais_residencia, input.id_fiscal_extranjero),
    ],
    hasTaxId: Boolean(input.tax_id ?? input.id_fiscal_extranjero),
    name: input.company_name,
  }),

  notKept: (input) => isIndividualTinType(input.tax_id_type),

  async stored(client, entityId) {
    const { rows } = await client.query<{
      id: string; vendor_number: string; company_name: string; tax_id: string | null; tin_last4: string | null;
      pais_residencia: string | null; id_fiscal_extranjero: string | null;
    }>(
      `SELECT id, vendor_number, company_name, tax_id, tin_last4, pais_residencia, id_fiscal_extranjero FROM vendors
        WHERE entity_id = $1 ORDER BY vendor_number COLLATE "C"`,
      [entityId]
    );
    return rows.map((r) => ({
      id: r.id,
      number: r.vendor_number,
      name: r.company_name,
      keys: [
        ...taxIdKeys(r.tax_id), ...last4Key(r.tin_last4, r.company_name),
        ...foreignKey(r.pais_residencia, r.id_fiscal_extranjero),
      ],
      hasTaxId: Boolean(r.tax_id ?? r.tin_last4 ?? r.id_fiscal_extranjero),
    }));
  },

  async create(client, input, source) {
    const created = await createVendor(input, { client, auditedSource: auditedSource(source) });
    return { id: String(created.id), number: String(created.vendor_number) };
  },
};
