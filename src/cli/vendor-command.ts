import type { Command } from 'commander';
import { bootstrapTenant } from '../ai/context.js';
import {
  listVendors,
  getVendorById,
  resolveVendor,
  classedTaxId,
  createVendor,
  isIndividualTinType,
  updateVendor,
  setVendorTerms,
  setVendorTaxId,
  normalizeTaxId,
  taxIdTypeForCountry,
  parsePaymentTerms,
  TAX_ID_TYPES,
  VENDOR_TAX_ID_TYPES,
  type TaxIdType,
  type VendorTaxIdType,
} from '../services/ap/vendor-service.js';
import { resolveAccount } from '../services/accounting/account-service.js';
import { resolveReviewer } from '../ai/draft-service.js';
import { vendorImport } from '../services/ap/vendor-import.js';
import { t } from '../i18n/index.js';
import { entityScope } from '../database/scope.js';
import {
  declareRisk,
  render,
  withContext,
  withOutput,
  withSelection,
  resolveActiveEntity,
  requireExplicitEntity,
  usageError,
  notFound,
  exitCodeFor,
  describeCommand,
  optionByKey,
  argumentByKey,
} from './kernel/index.js';
import { addRecordImportLeaf, type RecordImportDeps } from './record-import-command.js';
import { maskedTin, readTin, registerVendorTaxFormLeaves, type VendorTaxFormIo } from './vendor-1099-command.js';

// ============================================================
// mnemosine vendor
// The vendor master from the terminal, on services/ap/
// vendor-service.ts — the same path the REST API takes.
//
// NAME COLLISION, DELIBERATELY NOT RESOLVED HERE: `mnemosine
// providers`·`proveedores` already exists and lists AI MODEL
// providers. This family owns `vendor`·`proveedor` (singular,
// never a plural alias) for the commercial vendor. Renaming the
// shipped command is the integrator's call, not this file's.
//
// Nothing that writes is agent-invocable. A vendor record is
// where money is aimed: the name, the tax id and the bank details
// decide who gets paid, and none of that may be changed by
// something that cannot be asked why.
//
// The DIOT identity (party and operation type, foreign tax id,
// country, the place of a ZZZ country and the nationality) is set
// by `vendor create` and `vendor edit` with the --diot-* flags
// below (decision review #1516); the service checks it against the
// 2025 layout and `vendor edit` leaves its audit row.
//
// The tax id is not a field of `vendor edit`: correcting it is
// `vendor tax set` (MNE-001-664, #607), which demands a reason
// and keeps the old and the new value in the audit row.
//
// A US payee's W-9 and the 1099-NEC live in vendor-1099-command.ts
// (`vendor w9 record`, `vendor 1099 generate|list|mark-filed`,
// MNE-001-991): the TIN of an individual never travels in argv.
// `vendor create --tax-id-type ssn` reads it the same way, and nine
// digits in a row say their class in both writers (MNE-001-1368).
//
// There is no bank flag anywhere in this family. Changing a
// vendor's bank details is one of the three gates a human never
// delegates, and it needs a pending state, out-of-band
// verification and a second approver — none of which exist yet.
// A `--clabe` here would look like that gate and be none of it.
// `vendor import` refuses a whole file for a bank column, for the
// same reason (MNE-001-1268).
// ============================================================

export type VendorCommandDeps = VendorTaxFormIo & RecordImportDeps;

interface CommonOpts {
  entity?: string;
  tenant?: string;
  format?: string;
  json?: boolean;
  fields?: string | boolean;
  quiet?: boolean;
  output?: string;
  limit?: number;
  offset?: number;
  all?: boolean;
  user?: string;
}

/** Columns worth seeing by default; --fields reaches the rest. */
const LIST_COLUMNS = [
  'vendor_number', 'company_name', 'tax_id', 'payment_terms', 'currency_code', 'is_active',
] as const;

/**
 * Decision review #1516 · the flags of the DIOT identity: flag, help key,
 * Commander attribute and column. `none` on a type flag, or an empty value on
 * any, takes the field back to «not declared».
 */
const DIOT_FLAGS = [
  ['--diot-party-type <04|05|15|none>', 'party_type', 'diotPartyType', 'tipo_tercero'],
  ['--diot-operation-type <02|03|06|07|08|85|none>', 'operation_type', 'diotOperationType', 'tipo_operacion'],
  ['--foreign-tax-id <id>', 'foreign_tax_id', 'foreignTaxId', 'id_fiscal_extranjero'],
  ['--country <key>', 'country', 'country', 'pais_residencia'],
  ['--other-jurisdiction <text>', 'other_jurisdiction', 'otherJurisdiction', 'foreign_tax_jurisdiction'],
  ['--nationality <text>', 'nationality', 'nationality', 'nacionalidad'],
] as const;

function withDiotIdentity(cmd: Command): Command {
  for (const [flag, key] of DIOT_FLAGS) optionByKey(cmd, flag, `help.vendor.diot.option.${key}`);
  return cmd;
}

/** The columns the DIOT flags name, ready for the service; absent flags stay absent. */
function diotPatch(opts: object): Record<string, string | null> {
  const raw = opts as Record<string, unknown>;
  const patch: Record<string, string | null> = {};
  for (const [, , attribute, column] of DIOT_FLAGS) {
    const value = raw[attribute];
    if (typeof value !== 'string') continue;
    patch[column] = column.startsWith('tipo_') && value.trim().toLowerCase() === 'none' ? null : value;
  }
  return patch;
}

/** The sections `vendor show --include` can add. */
export const INCLUDABLE = ['activity'] as const;

function summarize(row: Record<string, unknown>): Record<string, unknown> {
  return {
    vendor_number: row.vendor_number,
    company_name: row.company_name,
    tax_id: row.tax_id ?? '',
    tax_id_type: row.tax_id_type ?? '',
    payment_terms: row.payment_terms,
    currency_code: row.currency_code,
    is_1099_vendor: row.is_1099_vendor,
    is_active: row.is_active,
    id: row.id,
  };
}

// ============================================================
// EJEMPLOS · invocaciones copiables, con datos mexicanos
//
// El identificador fiscal se valida por FORMA según el país: RFC mexicano
// (3 o 4 letras, AAMMDD y homoclave) o EIN estadounidense NN-NNNNNNN. Los de
// abajo son inventados y bien formados. `--default-account` es un CÓDIGO del
// catálogo, no un nombre: 6100 Gastos de Administración.
// Prosa en inglés (idioma del nodo), datos mexicanos.
// ============================================================
const EJEMPLOS = {
  list: `
Examples:
  # Vendors with no tax id on file — the DIOT and 1099 blockers.
  mnemosine vendor list --no-tax-id
  # Archived vendors, as CSV.
  mnemosine vendor list --inactive --format csv
`,
  show: `
Examples:
  # Show the identity, the terms, the currency and the flags of a vendor.
  mnemosine vendor show "Papeleria del Centro"
  # Add the activity section to what it shows.
  mnemosine vendor show "Papeleria del Centro" --include activity
`,
  create: `
Examples:
  # A Mexican vendor, with its RFC, terms and default expense account.
  mnemosine vendor create "Papeleria del Centro SA de CV" --tax-id PCE180412TF4 --terms "Net 30" --currency MXN --default-account 6100
  # A US vendor flagged for an information return.
  mnemosine vendor create "Northwind Supplies LLC" --tax-id 47-1234567 --tax-id-type ein --currency USD --1099
  # A foreign supplier of a Mexican entity, declared in the DIOT as type 05.
  mnemosine vendor create "Northwind Supplies LLC" --diot-party-type 05 --diot-operation-type 07 --foreign-tax-id 12-3456789 --country USA
`,
  edit: `
Examples:
  # Contact data, with the reason that lands in the audit row.
  mnemosine vendor edit "Papeleria del Centro" --email cobranza@papeleriadelcentro.mx --reason "Aviso de cambio del proveedor"
  # Change who to talk to and how to reach them.
  mnemosine vendor edit "Papeleria del Centro" --contact "Laura Zepeda" --phone "5555123344"
  # The DIOT identity of a foreign supplier resident in a jurisdiction the catalogue lists as ZZZ.
  mnemosine vendor edit "Offshore Supplies Ltd" --diot-party-type 05 --diot-operation-type 03 --foreign-tax-id 998877 --country ZZZ --other-jurisdiction "Isla Sintetica"
`,
  termsSet: `
Examples:
  # Early-payment terms a due date can actually be computed from.
  mnemosine vendor terms set "Papeleria del Centro" --terms "2/10 Net 30" --reason "Renegociacion de julio"
  # Settle in dollars from now on.
  mnemosine vendor terms set "Northwind Supplies LLC" --terms "Net 45" --currency USD --reason "Contrato 2026"
`,
} as const;

/** #1508: `--supplies-merchandise yes|no` of `vendor edit`. */
function yesOrNo(value: string): boolean {
  const v = value.trim().toLowerCase();
  if (v === 'yes' || v === 'y' || v === 'si' || v === 'sí') return true;
  if (v === 'no' || v === 'n') return false;
  throw usageError({ key: 'ap.vendor.edit.supplies_merchandise_unknown', params: { value } });
}

export function registerVendorCommand(program: Command, deps: VendorCommandDeps): void {
  const vendor = describeCommand(program.command('vendor').alias('proveedor'), 'help.vendor.description');

  const run = async (fn: () => Promise<void>): Promise<void> => {
    try {
      await fn();
      await deps.shutdown(0);
    } catch (err) {
      deps.reportError(err);
      await deps.shutdown(exitCodeFor(err));
    }
  };

  const entityOf = async (opts: CommonOpts) => {
    bootstrapTenant(opts.tenant);
    const { ctx } = await resolveActiveEntity(
      { entity: opts.entity },
      { home: deps.home, warn: (m) => process.stderr.write(deps.palette.yellow(`${m}\n`)) }
    );
    return ctx;
  };

  // ---- vendor list -------------------------------------------------
  const list = describeCommand(vendor.command('list').alias('listar'), 'help.vendor.list.description');
  argumentByKey(list, '[search]', 'help.vendor.list.argument.search');
  withOutput(withSelection(withContext(list)));
  optionByKey(list, '--inactive', 'help.vendor.list.option.inactive');
  // A key segment cannot start with a digit, so --1099's keys are named after the column it reads.
  optionByKey(list, '--1099', 'help.vendor.list.option.is_1099');
  optionByKey(list, '--no-tax-id', 'help.vendor.list.option.no_tax_id');
  declareRisk(list, { risk: 'lectura', agent: true });
  list.addHelpText('after', EJEMPLOS.list);
  list.action((search: string | undefined, opts: CommonOpts & { inactive?: boolean; taxId?: boolean }) =>
    run(async () => {
      const ctx = await entityOf(opts);
      const raw = opts as unknown as Record<string, unknown>;

      const { rows, total } = await listVendors(ctx.entityId, {
        // --all means everything, archived vendors included.
        isActive: opts.all ? undefined : !opts.inactive,
        search,
        is1099: raw['1099'] === true ? true : undefined,
        // Commander gives `--no-tax-id` as taxId === false.
        missingTaxId: opts.taxId === false,
        limit: opts.all ? undefined : (opts.limit ?? 50),
        offset: opts.offset,
      });

      render(rows.map(summarize), {
        ...opts,
        total,
        idField: 'vendor_number',
        // The default column set only applies when there ARE columns: an
        // empty result has no fields to name, and naming them would turn
        // "nothing matched" into a usage error.
        fields: opts.fields ?? (rows.length ? LIST_COLUMNS.join(',') : undefined),
      });
    })
  );

  // ---- vendor show -------------------------------------------------
  const show = describeCommand(vendor.command('show').alias('ver'), 'help.vendor.show.description');
  argumentByKey(show, '<vendor>', 'help.vendor.show.argument.vendor');
  withOutput(withContext(show));
  optionByKey(show, '--include <parts>', 'help.vendor.show.option.include', {
    params: { parts: INCLUDABLE.join(', ') },
  });
  declareRisk(show, { risk: 'lectura', agent: true });
  show.addHelpText('after', EJEMPLOS.show);
  show.action((ref: string, opts: CommonOpts & { include?: string }) =>
    run(async () => {
      const ctx = await entityOf(opts);
      const parts = (opts.include ?? '').split(',').map((p) => p.trim()).filter(Boolean);
      for (const part of parts) {
        if (!(INCLUDABLE as readonly string[]).includes(part)) {
          throw usageError({ key: 'ap.vendor.show.include_unknown', params: { part, parts: INCLUDABLE.join(', ') } });
        }
      }

      const found = await resolveVendor(ctx.entityId, ref);
      const full = await getVendorById(found.id, entityScope(ctx.tenantId, ctx.entityId), { includeActivity: parts.includes('activity') });
      if (!full) throw notFound({ key: 'ap.vendor.show.disappeared', params: { ref } });

      // The encrypted bank columns never leave the service; what a reader
      // gets is bank_details_on_file, which is the fact they need.
      render([full], { ...opts, idField: 'vendor_number' });
    })
  );

  // ---- vendor create -----------------------------------------------
  const create = describeCommand(vendor.command('create').alias('crear'), 'help.vendor.create.description');
  argumentByKey(create, '<name>', 'help.vendor.create.argument.name');
  withContext(create);
  optionByKey(create, '--tax-id <id>', 'help.vendor.create.option.tax_id');
  optionByKey(create, '--tax-id-type <type>', 'help.vendor.create.option.tax_id_type', {
    params: { types: VENDOR_TAX_ID_TYPES.join(' | ') },
  });
  optionByKey(create, '--contact <name>', 'help.vendor.create.option.contact');
  optionByKey(create, '--email <address>', 'help.vendor.create.option.email');
  optionByKey(create, '--phone <number>', 'help.vendor.create.option.phone');
  optionByKey(create, '--terms <text>', 'help.vendor.create.option.terms', { defaultValue: 'Net 30' });
  optionByKey(create, '--currency <code>', 'help.vendor.create.option.currency');
  optionByKey(create, '--default-account <code>', 'help.vendor.create.option.default_account');
  optionByKey(create, '--1099', 'help.vendor.create.option.is_1099');
  optionByKey(create, '--supplies-merchandise', 'help.vendor.create.option.supplies_merchandise');
  withDiotIdentity(create);
  optionByKey(create, '--json', 'help.vendor.create.option.json');
  declareRisk(create, { risk: 'escritura', agent: false, writes: 'vendors' });
  create.addHelpText('after', EJEMPLOS.create);
  create.action(
    (
      name: string,
      opts: CommonOpts & {
        taxId?: string; taxIdType?: string; contact?: string; email?: string; phone?: string;
        terms?: string; currency?: string; defaultAccount?: string; suppliesMerchandise?: boolean;
      }
    ) =>
      run(async () => {
        // Tenant FIRST: entity resolution is itself scoped by RLS, so a
        // --tenant applied afterwards resolves nothing.
        bootstrapTenant(opts.tenant);
        const ctx = await requireExplicitEntity({ entity: opts.entity }, { home: deps.home });
        const raw = opts as unknown as Record<string, unknown>;

        // ---- tax id: which country's rule, said out loud ----
        let taxId: string | null = null;
        let taxIdType: VendorTaxIdType | null = null;
        let taxRule: string | null = null;
        if (isIndividualTinType(opts.taxIdType)) {
          if (opts.taxId) throw usageError({ key: 'ap.vendor.create.individual_in_argv' });
          taxId = await readTin(deps, 'ap.vendor.create.tin_terminal');
          taxIdType = opts.taxIdType;
        } else if (opts.taxId) {
          const declared = opts.taxIdType ?? taxIdTypeForCountry(ctx.country);
          if (!declared) {
            throw usageError({
              key: 'ap.vendor.create.no_default_tax_id_type',
              params: { country: ctx.country, types: VENDOR_TAX_ID_TYPES.join('|') },
            });
          }
          if (!(TAX_ID_TYPES as readonly string[]).includes(declared)) {
            throw usageError({
              key: 'ap.vendor.create.tax_id_type_unknown',
              params: { value: declared, types: VENDOR_TAX_ID_TYPES.join(', ') },
            });
          }
          // What the person stated, never the country's default: nine digits say their class.
          classedTaxId(opts.taxId, opts.taxIdType);
          const checked = normalizeTaxId(opts.taxId, declared as TaxIdType);
          taxId = checked.taxId;
          taxIdType = checked.taxIdType;
          taxRule = checked.rule;
        } else if (opts.taxIdType) {
          throw usageError({ key: 'ap.vendor.create.tax_id_type_alone' });
        }

        // ---- terms: parsed now, so a due date can be computed later ----
        const terms = parsePaymentTerms(opts.terms ?? 'Net 30');
        if (!terms.recognized) {
          throw usageError({ key: 'ap.vendor.create.terms_not_understood', params: { terms: opts.terms ?? '' } });
        }

        const accountId = opts.defaultAccount
          ? (await resolveAccount(ctx.entityId, opts.defaultAccount)).id
          : null;
        const reviewer = await resolveReviewer(ctx.tenantId, opts.user);

        const created = await createVendor({
          entity_id: ctx.entityId,
          company_name: name,
          created_by: reviewer.userId,
          contact_name: opts.contact ?? null,
          tax_id: taxId,
          tax_id_type: taxIdType,
          email: opts.email ?? null,
          phone: opts.phone ?? null,
          payment_terms: terms.normalized,
          default_expense_account_id: accountId,
          // The entity's own currency, not a hardcoded USD: a Mexican entity
          // whose vendors default to dollars revalues liabilities that never
          // existed.
          currency_code: opts.currency ?? ctx.currency,
          is_1099_vendor: raw['1099'] === true,
          supplies_merchandise: opts.suppliesMerchandise === true,
          ...diotPatch(opts),
        });

        if (opts.json) {
          render([created], { json: true });
          return;
        }
        process.stdout.write(
          `${deps.palette.green('✔')} ${deps.palette.bold(`${created.vendor_number} ${created.company_name}`)} ` +
            `${deps.palette.dim(`(${created.payment_terms}, ${created.currency_code})`)}\n`
        );
        if (taxRule) {
          process.stderr.write(
            deps.palette.dim(`  ${t('ap.vendor.create.tax_id_accepted', { taxId: taxId ?? '', rule: taxRule })}\n`)
          );
        } else if (created.tin_last4) {
          const type = String(created.tax_id_type);
          const tin = maskedTin(type, String(created.tin_last4));
          process.stderr.write(deps.palette.dim(`  ${t('ap.vendor.create.individual_accepted', { tin, type: type.toUpperCase() })}\n`));
        } else {
          process.stderr.write(deps.palette.yellow(`  ${t('ap.vendor.create.no_tax_id')}\n`));
        }
      })
  );

  // ---- vendor import (MNE-001-1268) ----------------------------------
  addRecordImportLeaf(vendor, deps, vendorImport, {
    command: 'vendor import',
    description: 'help.vendor.import.description',
    file: 'help.vendor.import.option.file',
    footer: 'help.vendor.import.footer',
    table: 'vendors',
  });

  // ---- vendor edit -------------------------------------------------
  const edit = describeCommand(vendor.command('edit').alias('editar'), 'help.vendor.edit.description');
  argumentByKey(edit, '<vendor>', 'help.vendor.edit.argument.vendor');
  withContext(edit);
  optionByKey(edit, '--name <text>', 'help.vendor.edit.option.name');
  optionByKey(edit, '--contact <name>', 'help.vendor.edit.option.contact');
  optionByKey(edit, '--email <address>', 'help.vendor.edit.option.email');
  optionByKey(edit, '--phone <number>', 'help.vendor.edit.option.phone');
  optionByKey(edit, '--notes <text>', 'help.vendor.edit.option.notes');
  optionByKey(edit, '--supplies-merchandise <yes|no>', 'help.vendor.edit.option.supplies_merchandise');
  withDiotIdentity(edit);
  optionByKey(edit, '--reason <text>', 'help.vendor.edit.option.reason');
  declareRisk(edit, { risk: 'escritura', agent: false, writes: 'vendors' });
  edit.addHelpText('after', EJEMPLOS.edit);
  edit.action(
    (
      ref: string,
      opts: CommonOpts & {
        name?: string; contact?: string; email?: string; phone?: string; notes?: string; reason?: string;
        suppliesMerchandise?: string;
      }
    ) =>
      run(async () => {
        const ctx = await entityOf(opts);
        const target = await resolveVendor(ctx.entityId, ref);
        const patch = {
          ...(opts.name !== undefined ? { company_name: opts.name } : {}),
          ...(opts.contact !== undefined ? { contact_name: opts.contact } : {}),
          ...(opts.email !== undefined ? { email: opts.email } : {}),
          ...(opts.phone !== undefined ? { phone: opts.phone } : {}),
          ...(opts.notes !== undefined ? { notes: opts.notes } : {}),
          ...(opts.suppliesMerchandise !== undefined ? { supplies_merchandise: yesOrNo(opts.suppliesMerchandise) } : {}),
          ...diotPatch(opts),
        };
        if (Object.keys(patch).length === 0) {
          throw usageError({ key: 'ap.vendor.edit.nothing_to_change' });
        }
        const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
        const updated = await updateVendor(target.id, entityScope(ctx.tenantId, ctx.entityId), patch, {
          userId: reviewer.userId,
          tenantId: ctx.tenantId,
          reason: opts.reason,
        });
        process.stdout.write(
          `${deps.palette.green('✔')} ${t('ap.vendor.edit.done', {
            number: String(updated.vendor_number),
            fields: deps.palette.dim(Object.keys(patch).join(', ')),
          })}\n`
        );
      })
  );

  // ---- vendor terms set --------------------------------------------
  const terms = describeCommand(vendor.command('terms').alias('terminos'), 'help.vendor.terms.description');
  const termsSet = describeCommand(terms.command('set').alias('fijar'), 'help.vendor.terms.set.description');
  argumentByKey(termsSet, '<vendor>', 'help.vendor.terms.set.argument.vendor');
  withContext(termsSet);
  optionByKey(termsSet, '--terms <text>', 'help.vendor.terms.set.option.terms');
  optionByKey(termsSet, '--currency <code>', 'help.vendor.terms.set.option.currency');
  optionByKey(termsSet, '--reason <text>', 'help.vendor.terms.set.option.reason');
  declareRisk(termsSet, { risk: 'escritura', agent: false, writes: 'vendors.payment_terms' });
  termsSet.addHelpText('after', EJEMPLOS.termsSet);
  termsSet.action(
    (ref: string, opts: CommonOpts & { terms?: string; currency?: string; reason?: string }) =>
      run(async () => {
        const ctx = await entityOf(opts);
        if (opts.terms === undefined && opts.currency === undefined) {
          throw usageError({ key: 'ap.vendor.terms.nothing_to_set' });
        }
        const target = await resolveVendor(ctx.entityId, ref);
        const reviewer = await resolveReviewer(ctx.tenantId, opts.user);

        const { vendor: updated, terms: parsed } = await setVendorTerms(
          target.id,
          entityScope(ctx.tenantId, ctx.entityId),
          { terms: opts.terms, currencyCode: opts.currency },
          { userId: reviewer.userId, tenantId: ctx.tenantId, reason: opts.reason }
        );

        process.stdout.write(
          `${deps.palette.green('✔')} ${updated.vendor_number} → ` +
            `${deps.palette.bold(String(updated.payment_terms))} ${updated.currency_code}\n`
        );
        if (parsed) {
          const readAs = t('ap.vendor.terms.read_as', {
            net: parsed.netDays === null ? 'none' : 'days',
            days: parsed.netDays ?? 0,
            discount: parsed.discountPct === null ? 'none' : 'pct',
            pct: parsed.discountPct ?? 0,
            discountDays: parsed.discountDays ?? 0,
          });
          process.stderr.write(deps.palette.dim(`  ${readAs}\n`));
        }
      })
  );
  // ---- vendor tax set ----------------------------------------------
  // MNE-001-664 (#607): the remedy the DIOT finding and the vouchers file name,
  // under the aliases of its customer twin (`customer tax set`).
  const tax = describeCommand(vendor.command('tax').alias('fiscal'), 'help.vendor.tax.description');
  const taxSet = describeCommand(tax.command('set').alias('fijar'), 'help.vendor.tax.set.description');
  argumentByKey(taxSet, '<vendor>', 'help.vendor.tax.set.argument.vendor');
  withContext(taxSet);
  optionByKey(taxSet, '--tax-id <id>', 'help.vendor.tax.set.option.tax_id', { mandatory: true });
  optionByKey(taxSet, '--tax-id-type <type>', 'help.vendor.tax.set.option.tax_id_type', {
    params: { types: TAX_ID_TYPES.join(' | ') },
  });
  optionByKey(taxSet, '--reason <text>', 'cli.flag.reason', { mandatory: true });
  optionByKey(taxSet, '--json', 'help.vendor.tax.set.option.json');
  declareRisk(taxSet, { risk: 'escritura', agent: false, writes: 'vendors.tax_id/tax_id_type' });
  taxSet.addHelpText('after', () => `\n${t('help.vendor.tax.set.footer')}\n`);
  taxSet.action(
    (ref: string, opts: CommonOpts & { taxId: string; taxIdType?: string; reason: string }) =>
      run(async () => {
        bootstrapTenant(opts.tenant);
        const ctx = await requireExplicitEntity({ entity: opts.entity }, { home: deps.home });
        const target = await resolveVendor(ctx.entityId, ref);
        if (isIndividualTinType(opts.taxIdType)) {
          throw usageError({
            key: 'ap.vendor.tax.set.individual',
            params: { vendor: target.vendor_number, type: opts.taxIdType, class: opts.taxIdType.toUpperCase() },
          });
        }
        // The vendor's own type first: a US vendor of a Mexican entity keeps its EIN.
        const declared = opts.taxIdType ?? target.tax_id_type ?? taxIdTypeForCountry(ctx.country);
        if (!declared) {
          throw usageError({
            key: 'ap.vendor.create.no_default_tax_id_type',
            params: { country: ctx.country, types: TAX_ID_TYPES.join('|') },
          });
        }
        if (!(TAX_ID_TYPES as readonly string[]).includes(declared)) {
          throw usageError({
            key: 'ap.vendor.create.tax_id_type_unknown',
            params: { value: declared, types: TAX_ID_TYPES.join(', ') },
          });
        }
        // What the person stated, never the type the vendor has: nine digits say their class.
        classedTaxId(opts.taxId, opts.taxIdType);
        const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
        const { vendor: updated, previous, rule, posted } = await setVendorTaxId(
          target.id,
          entityScope(ctx.tenantId, ctx.entityId),
          { taxId: opts.taxId, taxIdType: declared as TaxIdType },
          { userId: reviewer.userId, reason: opts.reason }
        );

        if (opts.json) {
          render([{
            vendor_number: updated.vendor_number, company_name: updated.company_name,
            tax_id: updated.tax_id, tax_id_type: updated.tax_id_type,
            previous_tax_id: previous.tax_id, previous_tax_id_type: previous.tax_id_type,
            posted_bills: posted.bills, posted_payments: posted.payments, id: updated.id,
          }], { json: true });
          return;
        }
        const taxId = String(updated.tax_id);
        process.stdout.write(
          `${deps.palette.green('✔')} ${t('ap.vendor.tax.set.done', {
            vendor: deps.palette.bold(`${String(updated.vendor_number)} ${String(updated.company_name)}`),
            taxId,
            type: String(updated.tax_id_type),
            had: previous.tax_id ? 'some' : 'none',
            previous: previous.tax_id ?? '',
          })}\n`
        );
        if (posted.bills + posted.payments > 0) {
          process.stdout.write(`  ${t('ap.vendor.tax.set.posted', { bills: posted.bills, payments: posted.payments })}\n`);
        }
        process.stderr.write(deps.palette.dim(`  ${t('ap.vendor.create.tax_id_accepted', { taxId, rule })}\n`));
      })
  );

  // ---- vendor w9 record · vendor 1099 generate|list|mark-filed (MNE-001-991 part 2)
  registerVendorTaxFormLeaves(vendor, deps, run, entityOf);
}
