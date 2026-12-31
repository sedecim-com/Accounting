import * as readline from 'node:readline/promises';
import { cashFindingMessage, withCashFindingMessage } from '../i18n/cash-finding-text.js';
import { getLanguage, t } from '../i18n/index.js';
import { readFileSync } from 'node:fs';
import { stdin, stdout } from 'node:process';
import type { Command } from 'commander';
import Decimal from 'decimal.js';
import { bootstrapTenant } from '../ai/context.js';
import { query } from '../database/connection.js';
import {
  PreRegistrationService,
  PROVEEDOR_NUEVO_SIN_AUTORIZAR,
} from '../services/xml-ingestion/pre-registration-service.js';
import {
  codePreRegistration,
  PRE_REGISTRATION_NOT_CODABLE,
  rejectPreRegistration,
  restorePreRegistration,
} from '../services/xml-ingestion/pre-registration-coding.js';
import { answerHeldDecision } from '../services/xml-ingestion/decision-answers.js';
import { conLlave, hashDeCarga } from '../services/idempotency/idempotency-store.js';
import {
  listBills,
  getBillById,
  resolveBill,
  resolveBillLine,
  createBill,
  setBillExchangeRate,
  setBillLine,
  setBillLineIvaCredit,
  approveBill,
  voidBill,
  computeBill,
  APPROVABLE_STATUSES,
  type BillLineInput,
} from '../services/ap/bill-service.js';
import type { BillRate } from '../services/ap/bill-exchange-rate.js';
import type { VatRegime } from '../services/fiscal/vat-regime.js';
import { supportBill, type BillSupported, type VatDocument } from '../services/ap/bill-support.js';
import { resolveVendor, dueDateFrom } from '../services/ap/vendor-service.js';
import { vendorCreditOfEntry } from '../services/ap/vendor-credit-balance.js';
import { postUndoneCreditNote, undoneBillsOfNote } from '../services/xml-ingestion/received-credit-note-posting.js';
import type { DuplicateVendorInvoice } from '../services/ap/vendor-invoice-guard.js';
import { resolveAccount } from '../services/accounting/account-service.js';
import { eligibleSuggestions, uncodedLines, type CodableLine } from '../services/xml-ingestion/expense-line-account.js';
import { attestEntryAsync } from '../services/accounting/posting.js';
import { resolvePeriodRange } from '../services/reporting/report-service.js';
import { resolveReviewer } from '../ai/draft-service.js';
import { AppError, ConflictError, ErrorCodes } from '../utils/errors.js';
import type { Palette } from './palette.js';
import { periodRangeNote } from './period-note.js';
import { IVA_CREDIT_DESTINATIONS, type IvaCreditDestination } from '../types/index.js';
import {
  declareRisk,
  gateMutation,
  optionByKey,
  describeCommand,
  argumentByKey,
  render,
  withContext,
  withOutput,
  withSelection,
  withTime,
  resolveActiveEntity,
  requireExplicitEntity,
  usageError,
  notFound,
  blockedByState,
  abortedByUser,
  exitCodeFor,
  CliError,
  dateOnly,
  ExitCode,
  type ExitCodeValue,
} from './kernel/index.js';
import { confirmarConReintento, noEntendi, yesNoPrompt } from './kernel/confirmacion.js';
import {
  legacyCommaWarning,
  LEGACY_LINE_FORMS_RETIRE_IN,
  lineKeysHelp,
  normalizeLineRecord,
  parseKeyValueLine,
  type LineGrammar,
} from './kernel/line-spec.js';
import { registerBillRuleCommands } from './bill-rule-command.js';
import { todayFor } from '../services/policy/today.js';
import { showInventoryItem } from '../services/inventory/item-service.js';
import { recostNotices } from './inventory-command.js';

// ============================================================
// mnemosine bill
// Vendor bills from the terminal, on services/ap/bill-service.ts
// — the same path the REST API takes.
//
// `bill approve` is the boundary of this family: before it, a
// bill is a document we are arguing about; after it, it is a
// liability in the ledger and creditable IVA on a tax return.
// That is irreversible, so it is declared irreversible and the
// agent may not invoke it. What the agent CAN do is everything
// up to the boundary — read, list, and propose — which is the
// whole point of splitting the two.
//
// `--dry-run` on approve is not a simulation: it runs the real
// posting inside a transaction and rolls it back, so the entry
// it prints is the entry that would exist, computed by the same
// engine, with the same period and role lookups.
// ============================================================

export interface BillCommandDeps {
  palette: Palette;
  shutdown: (code: number) => Promise<void> | void;
  reportError: (err: unknown) => void;
  home?: string;
  /** Test seam: answers the confirmation prompt. */
  confirm?: (question: string) => Promise<boolean>;
}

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
  status?: string[];
  user?: string;
  period?: string;
  since?: string;
  until?: string;
  asOf?: string;
  dateBasis?: string;
}

const LIST_COLUMNS = [
  'bill_number', 'vendor_name', 'bill_date', 'due_date', 'status', 'total_amount', 'amount_due',
] as const;

/** Money stays a string: it came out of Postgres as a numeric string and it leaves as one. */
function summarize(row: Record<string, unknown>): Record<string, unknown> {
  return {
    bill_number: row.bill_number,
    vendor_name: row.vendor_name ?? '',
    vendor_invoice_number: row.vendor_invoice_number ?? '',
    bill_date: dateOnly(row.bill_date),
    due_date: dateOnly(row.due_date),
    status: row.status,
    currency_code: row.currency_code,
    total_amount: row.total_amount,
    amount_due: row.amount_due,
    id: row.id,
  };
}


const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function requireDate(flag: string, value: string): string {
  if (!DATE_RE.test(value) || Number.isNaN(new Date(`${value}T00:00:00Z`).getTime())) {
    throw usageError({ key: 'ap.bill.date_invalid', params: { flag, value } });
  }
  return value;
}

/**
 * `--line "account=5100;qty=2;price=350.00;tax-amount=112;description=Papelería"`,
 * the one grammar of #327. The old comma form is still read (with a warning,
 * see legacyCommaWarning). Keys are spelled the way the flags are, not the
 * way the columns are: a person typing a bill is not reading the schema.
 */
export function parseLineSpec(spec: string): Record<string, string> {
  return parseKeyValueLine(spec, { allowLegacyComma: true, grammar: BILL_LINE_GRAMMAR }).fields;
}

/**
 * qty/quantity and price/unit-price set one field each, so a line that gives
 * both is refused. tax/tax-amount is not in that list on purpose: the
 * explicit tax-amount= has won over the legacy tax= since that key was
 * named (resolveLineTaxAmount), and this change keeps that rule.
 */
const BILL_LINE_GRAMMAR: LineGrammar = {
  known: [
    'account', 'qty', 'quantity', 'price', 'unit-price', 'tax-amount', 'tax',
    'description', 'cost-center', 'project', 'vat', 'iva-credit', 'item', 'landed',
  ],
  sameField: [['qty', 'quantity'], ['price', 'unit-price']],
};

/**
 * El IVA de la línea de un bill, resuelto desde las claves que el operador
 * tecleó.
 *
 * `tax=` aquí siempre significó MONTO, mientras que el `tax=` de invoice
 * significa TASA; quien cruza de un comando al otro y pone `tax=16` creyendo
 * que es tasa registra 16 pesos de IVA donde iban 160, y lo descubre en la
 * declaración. La semántica NO cambia —sigue siendo monto—, pero el nombre
 * canónico pasa a ser `tax-amount=`, que no deja lugar a la confusión, y el
 * sinónimo viejo dispara un aviso.
 */
export function resolveLineTaxAmount(parsed: Record<string, string>): {
  tax_amount: string;
  usedLegacyTaxKey: boolean;
} {
  const explicit = parsed['tax-amount'];
  const legacy = parsed.tax;
  return {
    tax_amount: explicit ?? legacy ?? '0',
    usedLegacyTaxKey: explicit === undefined && legacy !== undefined,
  };
}

/**
 * One warning line, per invocation, when someone writes `tax=`. A function and
 * not a constant (MNE-001-614): the locale is resolved after this module loads.
 */
export function legacyTaxKeyWarning(): string {
  return t('ap.bill.create.legacy_tax_key', { version: LEGACY_LINE_FORMS_RETIRE_IN });
}

/**
 * La ayuda de --line, una clave por renglón. El help enumeraba cinco claves de
 * las que el comando acepta, y justo la que faltaba documentar (tax) era la
 * que se prestaba a registrar el IVA equivocado. Built when the help is shown:
 * its heading is keyed.
 */
/** Decision review #1516: `iva-credit=` / `--iva-credit`, one of the three destinations; empty goes back to the account's. */
export function ivaCreditOf(value: string | undefined): IvaCreditDestination | null {
  const destination = (value ?? '').trim().toLowerCase();
  if (destination === '') return null;
  if (!(IVA_CREDIT_DESTINATIONS as readonly string[]).includes(destination)) {
    throw usageError({ key: 'ap.bill.line.iva_credit_unreadable', params: { value: String(value) } });
  }
  return destination as IvaCreditDestination;
}

/** MNE-001-1213: `landed=<bill>:<line>`, the line of another bill whose goods this cost belongs to; empty is none. */
async function landedLineOf(entityId: string, value: string): Promise<string | null> {
  if (value.trim() === '') return null;
  const read = /^(.+):(\d+)$/.exec(value.trim());
  if (!read) throw usageError({ key: 'ap.bill.line.landed_unreadable', params: { value } });
  return resolveBillLine(entityId, read[1], Number(read[2]));
}

const billLineKeysHelp = (): string => lineKeysHelp([
  ['account', 'chart account code the line is coded to (required)'],
  ['qty', 'quantity; defaults to 1'],
  ['quantity', 'same as qty'],
  ['price', 'unit price before tax (required)'],
  ['unit-price', 'same as price'],
  ['tax-amount', 'IVA of the line as an AMOUNT in the bill currency — NOT a rate'],
  ['tax', `deprecated (warns; retired in ${LEGACY_LINE_FORMS_RETIRE_IN}): same as tax-amount, an AMOUNT`],
  ['description', 'free text for the line'],
  ['cost-center', 'cost center id'],
  ['project', 'project id'],
  ['vat', 'VAT regime of the line: 16, 8, 0, exento or no_objeto (LIVA art. 32 fr. VIII; the DIOT declares each apart)'],
  ['iva-credit', 'taxed_only, exempt_only or mixed: the acts this line serves, over its account (LIVA art. 5o. fr. V; settings:manage)'],
  ['item', "inventory item code: the line is a purchase of that item, coded to its inventory account; approval receives it"],
  ['landed', "<bill>:<line>: freight, duties or another cost of the goods that line received, coded to their inventory account; approval adds it to their cost"],
]);

// ---- la bandeja de CFDI ---------------------------------------------
//
// Los dominios son los CHECK de la tabla (005_xml_ingestion.sql), copiados
// aquí para poder rechazar un valor imposible ANTES de mandar SQL: un
// `--status listo` debe contestar con la lista de estados que existen, no con
// una tabla vacía que se lee como «no hay nada pendiente».

/** pre_registrations.status (005_xml_ingestion.sql:219-222). */
const ESTADOS_BANDEJA = [
  'draft', 'validating', 'ready', 'queued', 'processing', 'completed', 'rejected', 'error', 'duplicate',
] as const;

/** pre_registrations.processing_mode (005_xml_ingestion.sql:188-190). */
export const MODOS_BANDEJA = ['auto', 'batch', 'manual', 'hold'] as const;

const ACCIONES_BANDEJA = ['process', 'approve', 'reject', 'set-batch'] as const;
type AccionBandeja = (typeof ACCIONES_BANDEJA)[number];

/** Las claves que admite `--query`. Son las mismas del listado, a propósito. */
export const CLAVES_QUERY = ['status', 'mode', 'requires-approval', 'vendor', 'since', 'until', 'search'] as const;

/**
 * Cuántos pre-registros admite una sola orden masiva.
 *
 * No es un límite técnico: es lo que separa una orden que alguien revisó de
 * una que barre la bandeja. El REST tiene el suyo por construcción —el cliente
 * enumera los ids—; aquí la consulta puede seleccionar miles, así que el tope
 * lo pone el comando y obliga a acotar.
 */
const TOPE_DEL_LOTE = 200;

const INBOX_COLUMNS = [
  'ref', 'date', 'vendor', 'total', 'currency', 'status', 'mode', 'approval', 'valid',
] as const;

/**
 * Las columnas de una salida que OTRO va a consumir, con el id entero.
 *
 * `ref` son los ocho primeros caracteres del uuid, que caben en una tabla pero
 * que `bill inbox run` rechaza —exige el uuid completo—. Con sólo INBOX_COLUMNS
 * el `--json` tampoco traía `id`, así que el operador leía un identificador que
 * el comando siguiente no aceptaba y el agente, que lee esta fila en json, no
 * tenía forma de encadenar los dos comandos. La tabla sigue estrecha; las
 * salidas para máquina llevan el id.
 */
const INBOX_COLUMNS_MAQUINA = ['id', ...INBOX_COLUMNS] as const;

/**
 * Una columna cruda de la base, dicha en un mensaje.
 *
 * `String(x)` sobre un `unknown` imprime «[object Object]» en cuanto la
 * columna no es lo que se esperaba —y el linter lo avisa—, que es justo
 * cuando el mensaje más falta hace: el del documento raro.
 */
function textoDe(valor: unknown, alterno: string): string {
  return typeof valor === 'string' && valor.trim() ? valor : alterno;
}

/** Marca de la fila que más atención necesita. Viaja en el DATO, no en el color. */
const MARCA_NUEVO = '⚠ nuevo:';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Un renglón de la bandeja, con lo que hace falta para decidir y para mostrar. */
type FilaBandeja = {
  id: string;
  external_reference: string | null;
  document_date: Date | string | null;
  total_amount: string | null;
  currency_code: string | null;
  status: string;
  processing_mode: string;
  requires_approval: boolean | null;
  approval_status: string | null;
  validation_status: string | null;
  is_new_vendor: boolean | null;
  document_type: string;
  error_message: string | null;
  vendor_name: string | null;
  suggested_vendor_name: string | null;
  emisor_rfc: string | null;
  emisor_nombre: string | null;
  /** MNE-001-1011: the void bill a CFDI waiting for a person still names (`bill_id`), when it is not completed. */
  voided_bill: string | null;
};

type FiltroBandeja = {
  ids?: string[];
  status?: string[];
  processingMode?: string;
  requiresApproval?: boolean;
  vendorId?: string;
  since?: string;
  until?: string;
  search?: string;
};

type ResultadoLote = {
  action: string;
  total: number;
  ok: number;
  skipped: number;
  failed: number;
  /** Cuántos de los fallidos esperan a una persona y no a un arreglo. */
  needsHuman: number;
  results: Array<Record<string, unknown>>;
};

// ============================================================
// EJEMPLOS · invocaciones copiables, con datos mexicanos
//
// El separador de `--line` de esta familia es la COMA, y no el ';' de invoice
// ni el ':' de entry. Es la brecha H3 y la razón por la que cada ejemplo se
// escribe entero: quien cruza de un comando a otro no tiene por qué recordar
// tres gramáticas. `tax-amount=` es MONTO aquí (el `tax=` de invoice es TASA).
//
// Las cuentas son códigos del catálogo base real (chart-seed.ts). La prosa va
// en inglés porque es el idioma del nodo; los datos son mexicanos.
// ============================================================
const EJEMPLOS = {
  list: `
Examples:
  # Everything still owed to one vendor.
  mnemosine bill list --vendor "Papeleria del Centro" --open
  # What falls due on or before the 15th and is already approved.
  mnemosine bill list --due-before 2026-07-15 --status approved --limit 20
`,
  show: `
Examples:
  # The bill with its lines and their account coding.
  mnemosine bill show BILL-2026-00007
  # Add the journal entry the approval produced and the CFDI it came from.
  mnemosine bill show BILL-2026-00007 --journal --cfdi
`,
  create: `
Examples:
  # One line, coded to administrative expense, with 2,000.00 of IVA.
  # Inside --line the pairs are separated by ";", as in invoice and entry.
  mnemosine bill create "Papeleria del Centro" --vendor-invoice-number A-4471 --bill-date 2026-07-08 --line "account=6100;qty=1;price=12500.00;tax-amount=2000.00;description=Papeleria de oficina"
  # Two lines, one of them capital equipment; the due date comes from the vendor terms.
  mnemosine bill create --vendor "Papeleria del Centro" --description "Compras de julio" --line "account=6100;price=8600.00;tax-amount=1376.00" --line "account=1220;qty=2;price=15900.00;tax-amount=5088.00"
  # In dollars, at the rate they were bought at; without --exchange-rate, the one published for 8 July.
  mnemosine bill create "Nube Sintetica" --bill-date 2026-07-08 --currency USD --exchange-rate 18.60 --line "account=6100;price=1000.00;vat=no_objeto"
`,
  lineSet: `
Examples:
  # Re-code line 2 to utilities; only a bill that is not approved yet accepts this.
  mnemosine bill line set BILL-2026-00007 --line 2 --account 6130
  # Re-code it and fix its text in the same call.
  mnemosine bill line set BILL-2026-00007 --line 2 --account 6130 --description "Energia electrica de la bodega"
  # The freight of line 1 belongs to the goods line 2 of another bill received.
  mnemosine bill line set BILL-2026-00009 --line 1 --account 1140 --landed BILL-2026-00007:2
  # This line serves only exempt acts, whatever its account says: its VAT is not credited (any live bill).
  mnemosine bill line set BILL-2026-00007 --line 1 --iva-credit exempt_only --reason "Renta de la casa habitacion"
`,
  approve: `
Examples:
  # Recognize the liability in the ledger: DR expense + IVA / CR payables.
  mnemosine bill approve BILL-2026-00007
  # Show the entry it would post, writing nothing.
  mnemosine bill approve BILL-2026-00007 --dry-run
`,
  inboxList: `
Examples:
  # What arrived as CFDI and is ready to become a bill.
  mnemosine bill inbox list --status ready
  # Only what is held waiting for a prior approval, for one vendor.
  mnemosine bill inbox list --requires-approval --vendor "Papeleria del Centro"
`,
  inboxEdit: `
Examples:
  # Code line 1 of a CFDI the model never classified, then post it with \`bill inbox run\`.
  mnemosine bill inbox edit 6f2b0d24-9b8a-4c1e-8f4d-2a7c1e5b3d90 --line 1 --account 6130
  # One account for every line that has none of its own.
  mnemosine bill inbox edit 6f2b0d24-9b8a-4c1e-8f4d-2a7c1e5b3d90 --account 6130
`,
  inboxRun: `
Examples:
  # Turn one pre-registration into a vendor bill.
  mnemosine bill inbox run 6f2b0d24-9b8a-4c1e-8f4d-2a7c1e5b3d90
  # Approve in bulk what --query selects, after seeing the whole effect first.
  mnemosine bill inbox run --bulk --query "status=ready,mode=batch" --action approve --dry-run
  # Reject one, with the reason that lands in the audit trail.
  mnemosine bill inbox run 6f2b0d24-9b8a-4c1e-8f4d-2a7c1e5b3d90 --action reject --reason "CFDI de otro contribuyente"
  # Post again a received credit note that \`vendor-credit unapply\` undid.
  mnemosine bill inbox run 6f2b0d24-9b8a-4c1e-8f4d-2a7c1e5b3d90 --reason "It was undone by mistake"
`,
} as const;

export function registerBillCommand(program: Command, deps: BillCommandDeps): void {
  const bill = describeCommand(program.command('bill').alias('factura-proveedor'), 'help.bill.description');

  // Devuelve un código porque `bill inbox run` puede terminar a medias: parte
  // de un lote contabilizada y parte esperando a una persona no es ni éxito ni
  // fallo, y salir 0 lo escondería. Los demás manejadores siguen devolviendo
  // void, que es 0.
  const run = async (fn: () => Promise<ExitCodeValue | void>): Promise<void> => {
    try {
      const code = await fn();
      await deps.shutdown(code ?? 0);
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

  const ask = async (question: string): Promise<boolean> => {
    if (deps.confirm) return deps.confirm(question);
    if (!stdin.isTTY) return false;
    const rl = readline.createInterface({ input: stdin, output: stdout });
    try {
      const veredicto = await confirmarConReintento(
        (p) => rl.question(p).catch(() => null),
        deps.palette.cyan(yesNoPrompt(question))
      );
      if (veredicto.incomprendida !== undefined) {
        process.stderr.write(`${t('bank.confirm.taken_as_no', { reason: noEntendi(veredicto.incomprendida) })}\n`);
      }
      return veredicto.si;
    } finally {
      rl.close();
    }
  };

  // ---- bill list ---------------------------------------------------
  const list = describeCommand(bill.command('list').alias('listar'), 'help.bill.list.description');
  argumentByKey(list, '[search]', 'help.bill.list.argument.search');
  withOutput(withSelection(withTime(withContext(list))));
  // A bill list must show bills that were never posted — they are the ones
  // somebody still has to act on — so the date flags mean the DOCUMENT date
  // here unless the caller says otherwise. The kernel's global default
  // (posting) is right for the ledger and wrong for a subledger inbox.
  const basisOption = list.options.find((o) => o.long === '--date-basis');
  if (basisOption) {
    basisOption.defaultValue = 'document';
    // Commander copies an option's default into the parsed values at
    // REGISTRATION time (addOption), so moving `defaultValue` afterwards only
    // rewrites the help text: the value the action reads was already 'posting'.
    // Both have to move, or `bill list --since` silently answers the ledger
    // question — and every unapproved bill, the ones somebody still has to act
    // on, disappears from a list that says nothing is wrong.
    list.setOptionValueWithSource('dateBasis', 'document', 'default');
  }
  optionByKey(list, '--vendor <ref>', 'help.bill.list.option.vendor');
  optionByKey(list, '--due-before <date>', 'help.bill.list.option.due_before');
  optionByKey(list, '--open', 'help.bill.list.option.open');
  declareRisk(list, { risk: 'lectura', agent: true });
  list.addHelpText('after', EJEMPLOS.list);
  list.action(
    (search: string | undefined, opts: CommonOpts & { vendor?: string; dueBefore?: string; open?: boolean }) =>
      run(async () => {
        const ctx = await entityOf(opts);

        if (opts.asOf) {
          throw usageError({ key: 'ap.bill.list.as_of_unsupported' });
        }
        const basis = String(opts.dateBasis ?? 'document');
        if (basis !== 'document' && basis !== 'posting') {
          throw usageError({ key: 'ap.bill.list.date_basis_invalid', params: { basis } });
        }

        let since = opts.since;
        let until = opts.until;
        if (opts.period) {
          const range = await resolvePeriodRange(ctx.entityId, opts.period);
          since = range.start_date;
          until = range.end_date;
          // Only the entity's own year is said here: this list never announced a calendar range.
          if (range.fiscal_year) process.stderr.write(deps.palette.dim(`${periodRangeNote(range, opts.period)}\n`));
        }

        const vendorId = opts.vendor ? (await resolveVendor(ctx.entityId, opts.vendor)).id : undefined;
        const status = opts.open
          ? ['draft', 'pending_approval', 'approved', 'posted', 'partially_paid']
          : opts.status;

        const { rows, total } = await listBills(ctx.entityId, {
          vendorId,
          status,
          startDate: since,
          endDate: until,
          dateBasis: basis,
          dueBefore: opts.dueBefore ? requireDate('--due-before', opts.dueBefore) : undefined,
          search,
          limit: opts.all ? undefined : (opts.limit ?? 50),
          offset: opts.offset,
        });

        render(rows.map(summarize), {
          ...opts,
          total,
          idField: 'bill_number',
          // Only name the default columns when there are rows to have them.
          fields: opts.fields ?? (rows.length ? LIST_COLUMNS.join(',') : undefined),
          numeric: ['total_amount', 'amount_due'],
        });
      })
  );

  // ---- bill show ---------------------------------------------------
  const show = describeCommand(bill.command('show').alias('ver'), 'help.bill.show.description');
  argumentByKey(show, '<bill>', 'help.bill.show.argument.bill');
  withOutput(withContext(show));
  optionByKey(show, '--no-lines', 'help.bill.show.option.no_lines');
  optionByKey(show, '--journal', 'help.bill.show.option.journal');
  optionByKey(show, '--cfdi', 'help.bill.show.option.cfdi');
  declareRisk(show, { risk: 'lectura', agent: true });
  show.addHelpText('after', EJEMPLOS.show);
  show.action((ref: string, opts: CommonOpts & { lines?: boolean; journal?: boolean; cfdi?: boolean }) =>
    run(async () => {
      const ctx = await entityOf(opts);
      const found = await resolveBill(ctx.entityId, ref);
      const full = await getBillById(ctx.entityId, found.id, {
        includeLines: opts.lines !== false,
        includeLineAccounts: true,
        includeJournal: opts.journal === true,
        includeCfdi: opts.cfdi === true,
      });
      if (!full) throw notFound({ key: 'ap.bill.show.disappeared', params: { ref } });

      const lines = (full.lines as Record<string, unknown>[] | undefined) ?? [];
      const journal = full.journal_entry as { lines?: Record<string, unknown>[] } | undefined;
      const format = opts.json ? 'json' : (opts.format ?? 'table');

      // Machine formats get one nested object; a terminal gets the tables
      // stacked, because a JSON blob is not something a person reads.
      if (format !== 'table' || opts.quiet) {
        render([full], { ...opts, idField: 'bill_number' });
        return;
      }

      // A bill has thirty columns. Side by side they are a wall; stacked as
      // field/value they are a document.
      const { lines: _l, journal_entry: _j, cfdi: _c, ...header } = full;
      render(
        Object.entries(header).map(([field, value]) => ({
          field,
          // Calendar dates lose their spurious midnight; timestamps keep theirs.
          value: /_date$/.test(field) ? dateOnly(value) : (value ?? ''),
        })),
        { format: 'table', idField: 'field' }
      );

      if (lines.length) {
        process.stderr.write(deps.palette.dim(`\n${t('ap.bill.show.lines_title')}\n`));
        render(
          lines.map((l) => ({
            line: l.line_number,
            account: l.account_code ?? l.account_id,
            account_name: l.account_name ?? '',
            description: l.description ?? '',
            quantity: l.quantity, unit_price: l.unit_price, line_amount: l.line_amount,
            tax_amount: l.tax_amount, total_amount: l.total_amount,
          })),
          { format: 'table', idField: 'line' }
        );
      }
      if (journal?.lines?.length) {
        process.stderr.write(deps.palette.dim(`\n${t('ap.bill.show.journal_title')}\n`));
        render(journal.lines, { format: 'table', idField: 'line_number' });
      }
      if (opts.cfdi) {
        const cfdi = (full.cfdi as Record<string, unknown>[] | undefined) ?? [];
        process.stderr.write(deps.palette.dim('\nCFDI\n'));
        if (cfdi.length) render(cfdi, { format: 'table', idField: 'cfdi_uuid' });
        else process.stderr.write(deps.palette.dim(`  ${t('ap.bill.show.no_cfdi')}\n`));
      }
    })
  );

  // ---- bill create -------------------------------------------------
  const create = describeCommand(bill.command('create').alias('crear'), 'help.bill.create.description');
  argumentByKey(create, '[vendor]', 'help.bill.create.argument.vendor');
  withContext(create);
  optionByKey(create, '--vendor <ref>', 'help.bill.create.option.vendor');
  optionByKey(create, '--vendor-invoice-number <text>', 'help.bill.create.option.vendor_invoice_number');
  optionByKey(create, '--bill-date <date>', 'help.bill.create.option.bill_date');
  optionByKey(create, '--due-date <date>', 'help.bill.create.option.due_date');
  optionByKey(create, '--line <spec...>', 'help.bill.create.option.line');
  create.addHelpText('after', billLineKeysHelp);
  optionByKey(create, '--currency <code>', 'help.bill.create.option.currency');
  optionByKey(create, '--exchange-rate <rate>', 'help.bill.create.option.exchange_rate');
  optionByKey(create, '--terms <text>', 'help.bill.create.option.terms');
  optionByKey(create, '--description <text>', 'help.bill.create.option.description');
  // The shape is a parameter: a literal brace is a placeholder to t(), and these keys the code reads stay as typed.
  optionByKey(create, '--from-file <path>', 'help.bill.create.option.from_file', {
    params: { shape: '{ lines: [...], ... }' },
  });
  optionByKey(create, '--json', 'help.bill.create.option.json');
  declareRisk(create, { risk: 'escritura', agent: false, writes: 'bills, bill_lines' });
  create.addHelpText('after', EJEMPLOS.create);
  create.action(
    (
      positional: string | undefined,
      opts: CommonOpts & {
        vendor?: string; vendorInvoiceNumber?: string; billDate?: string; dueDate?: string;
        line?: string[]; currency?: string; exchangeRate?: string; terms?: string; description?: string; fromFile?: string;
      }
    ) =>
      run(async () => {
        // Tenant FIRST: entity resolution is itself scoped by RLS, so a
        // --tenant applied afterwards resolves nothing.
        bootstrapTenant(opts.tenant);
        const ctx = await requireExplicitEntity({ entity: opts.entity }, { home: deps.home });

        const fromFile = opts.fromFile ? readBillFile(opts.fromFile) : {};
        const vendorRef = positional ?? opts.vendor ?? (fromFile.vendor as string | undefined);
        if (!vendorRef) throw usageError({ key: 'ap.bill.create.vendor_missing' });
        const vendorRow = await resolveVendor(ctx.entityId, vendorRef);

        const specs = [...(opts.line ?? []), ...((fromFile.lines as unknown[] | undefined) ?? [])];
        if (specs.length === 0) {
          throw usageError({ key: 'ap.bill.create.lines_missing' });
        }

        const lines: BillLineInput[] = [];
        let someLineUsedLegacyTaxKey = false;
        let someLineUsedLegacyComma = false;
        for (const spec of specs) {
          let parsed: Record<string, string>;
          if (typeof spec === 'string') {
            const read = parseKeyValueLine(spec, { allowLegacyComma: true, grammar: BILL_LINE_GRAMMAR });
            parsed = read.fields;
            someLineUsedLegacyComma ||= read.legacyComma;
          } else {
            parsed = normalizeLineRecord(spec as Record<string, unknown>, BILL_LINE_GRAMMAR);
          }
          const accountRef = parsed.account;
          if (!accountRef) throw usageError({ key: 'ap.bill.create.line_without_account' });
          const price = parsed.price ?? parsed['unit-price'];
          if (price === undefined) throw usageError({ key: 'ap.bill.create.line_without_price', params: { account: accountRef } });

          const tax = resolveLineTaxAmount(parsed);
          someLineUsedLegacyTaxKey ||= tax.usedLegacyTaxKey;
          const account = await resolveAccount(ctx.entityId, accountRef);
          // MNE-001-1206: the item by its code; createBill checks the line goes to its inventory account.
          const item = parsed.item ? await showInventoryItem({ tenantId: ctx.tenantId, entityId: ctx.entityId }, parsed.item) : null;
          lines.push({
            account_id: account.id,
            item_id: item?.id ?? null,
            landed_bill_line_id: parsed.landed ? await landedLineOf(ctx.entityId, parsed.landed) : null,
            description: parsed.description ?? null,
            quantity: parsed.qty ?? parsed.quantity ?? '1',
            unit_price: price,
            tax_amount: tax.tax_amount,
            cost_center_id: parsed['cost-center'] ?? null,
            project_id: parsed.project ?? null,
            // Checked against VAT_REGIMES by computeBill, which names the line.
            vat_regime: parsed.vat as VatRegime | undefined,
            iva_credit_destination: ivaCreditOf(parsed['iva-credit']),
          });
        }
        // Un aviso por invocación, no por línea: quien tecleó tax= tres veces
        // ya entendió a la primera.
        if (someLineUsedLegacyTaxKey) {
          process.stderr.write(deps.palette.dim(`  ${legacyTaxKeyWarning()}\n`));
        }
        if (someLineUsedLegacyComma) {
          process.stderr.write(deps.palette.dim(`  ${legacyCommaWarning()}\n`));
        }

        const billDate = opts.billDate
          ? requireDate('--bill-date', opts.billDate)
          : ((fromFile.bill_date as string | undefined) ?? (await todayFor({ tenantId: ctx.tenantId, entityId: ctx.entityId })));
        const terms = opts.terms ?? (fromFile.terms as string | undefined) ?? vendorRow.payment_terms;
        const dueDate =
          (opts.dueDate ? requireDate('--due-date', opts.dueDate) : undefined) ??
          (fromFile.due_date as string | undefined) ??
          dueDateFrom(billDate, terms) ??
          undefined;
        if (!dueDate) {
          throw usageError({ key: 'ap.bill.create.no_due_date', params: { terms: String(terms) } });
        }

        // The arithmetic is shown before it is written: a bill whose total
        // surprises the person typing it should not reach the database.
        const computed = computeBill(lines);
        // #1511: zero tax is no regime; the DIOT will ask for one, so say it now.
        const unstated = computed.lines.filter((l) => l.factor_type === 'unstated').map((l) => l.line_number);
        if (unstated.length > 0) {
          process.stderr.write(deps.palette.yellow(`  ${t('ap.bill.create.vat_regime_unstated', { lines: unstated.join(', ') })}\n`));
        }
        const reviewer = await resolveReviewer(ctx.tenantId, opts.user);

        const currency = opts.currency ?? (fromFile.currency_code as string | undefined) ?? vendorRow.currency_code;
        const created = await createBill({
          entity_id: ctx.entityId,
          vendor_id: vendorRow.id,
          created_by: reviewer.userId,
          bill_date: billDate,
          due_date: dueDate,
          lines,
          vendor_invoice_number:
            opts.vendorInvoiceNumber ?? (fromFile.vendor_invoice_number as string | undefined) ?? null,
          currency_code: currency,
          exchange_rate: opts.exchangeRate ?? (fromFile.exchange_rate as string | number | undefined) ?? null,
          terms,
          description: opts.description ?? (fromFile.description as string | undefined) ?? null,
        }, {
          onDuplicateVendorInvoice: (d) => process.stderr.write(deps.palette.yellow(`  ${duplicateInvoiceNotice(d)}\n`)),
          onExchangeRate: (r) => process.stderr.write(deps.palette.dim(`  ${rateNotice(currency, r)}\n`)),
        });

        if (opts.json) {
          render([created as unknown as Record<string, unknown>], { json: true });
          return;
        }
        process.stdout.write(
          `${deps.palette.green('✔')} ${deps.palette.bold(created.bill_number)} ` +
            `${vendorRow.company_name} ${deps.palette.dim(
              t('ap.bill.create.done', {
                subtotal: computed.subtotal,
                tax: computed.tax_amount,
                total: computed.total_amount,
                currency: created.currency_code,
                due: dueDate,
              })
            )}\n`
        );
        process.stderr.write(deps.palette.dim(`  ${t('ap.bill.create.draft_note')}\n`));
      })
  );

  // ---- bill edit (MNE-001-1323) ------------------------------------
  const edit = describeCommand(bill.command('edit').alias('editar'), 'help.bill.edit.description');
  argumentByKey(edit, '<bill>', 'help.bill.edit.argument.bill');
  withContext(edit);
  optionByKey(edit, '--exchange-rate [rate]', 'help.bill.edit.option.exchange_rate');
  declareRisk(edit, { risk: 'escritura', agent: false, remote: 'server', writes: 'bills.exchange_rate, audit_log' });
  edit.addHelpText('after', () => `\n${t('help.bill.edit.footer')}\n`);
  edit.action((ref: string, opts: CommonOpts & { exchangeRate?: string | true }) =>
    run(async () => {
      if (opts.exchangeRate === undefined) throw usageError({ key: 'ap.bill.edit.nothing' });
      bootstrapTenant(opts.tenant);
      const ctx = await requireExplicitEntity({ entity: opts.entity }, { home: deps.home });
      const target = await resolveBill(ctx.entityId, ref);
      const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
      const { bill: edited, rate } = await setBillExchangeRate(
        { entityId: ctx.entityId, userId: reviewer.userId }, target.id, opts.exchangeRate === true ? null : opts.exchangeRate
      );
      process.stdout.write(`${deps.palette.green('✔')} ${deps.palette.bold(edited.bill_number)} ${rateNotice(edited.currency_code, rate)}\n`);
    })
  );

  // ---- bill line set -----------------------------------------------
  const line = describeCommand(bill.command('line').alias('linea'), 'help.bill.line.description');
  const lineSet = describeCommand(line.command('set').alias('fijar'), 'help.bill.line.set.description');
  argumentByKey(lineSet, '<bill>', 'help.bill.line.set.argument.bill');
  withContext(lineSet);
  optionByKey(lineSet, '--line <n>', 'help.bill.line.set.option.line', { mandatory: true });
  optionByKey(lineSet, '--account <code>', 'help.bill.line.set.option.account');
  optionByKey(lineSet, '--cost-center <id>', 'help.bill.line.set.option.cost_center');
  optionByKey(lineSet, '--project <id>', 'help.bill.line.set.option.project');
  optionByKey(lineSet, '--description <text>', 'help.bill.line.set.option.description');
  optionByKey(lineSet, '--landed <bill:line>', 'help.bill.line.set.option.landed');
  optionByKey(lineSet, '--iva-credit <destination>', 'help.bill.line.set.option.iva_credit');
  optionByKey(lineSet, '--reason <text>', 'help.bill.line.set.option.reason');
  declareRisk(lineSet, { risk: 'escritura', agent: false, writes: 'bill_lines' });
  lineSet.addHelpText('after', EJEMPLOS.lineSet);
  lineSet.action(
    (
      ref: string,
      opts: CommonOpts & {
        line: string; account?: string; costCenter?: string; project?: string; description?: string; landed?: string; ivaCredit?: string; reason?: string;
      }
    ) =>
      run(async () => {
        const ctx = await entityOf(opts);
        const lineNumber = Number(opts.line);
        if (!Number.isInteger(lineNumber) || lineNumber < 1) {
          throw usageError({ key: 'ap.bill.line_number_invalid', params: { line: String(opts.line) } });
        }
        const destination = opts.ivaCredit === undefined ? undefined : ivaCreditOf(opts.ivaCredit);
        const landed = opts.landed === undefined ? undefined : await landedLineOf(ctx.entityId, opts.landed);
        const target = await resolveBill(ctx.entityId, ref);
        const accountId = opts.account ? (await resolveAccount(ctx.entityId, opts.account)).id : undefined;
        const coding = opts.account ?? opts.costCenter ?? opts.project ?? opts.description ?? opts.landed;

        // Decision review #1516: the destination does not touch the entry, so it is set on any live bill, audited.
        if (destination !== undefined) {
          const set = await setBillLineIvaCredit(
            { entityId: ctx.entityId, userId: (await resolveReviewer(ctx.tenantId, opts.user)).userId },
            target.id, lineNumber, destination, opts.reason ?? null
          );
          process.stdout.write(`${deps.palette.green('✔')} ${t('ap.bill.line.iva_credit_set', {
            bill: target.bill_number, line: set.line_number, destination: destination ?? 'account',
          })}\n`);
          if (coding === undefined) return;
        }
        const { line: updated } = await setBillLine(target.id, lineNumber, {
          ...(accountId !== undefined ? { account_id: accountId } : {}),
          ...(opts.costCenter !== undefined ? { cost_center_id: opts.costCenter } : {}),
          ...(opts.project !== undefined ? { project_id: opts.project } : {}),
          ...(opts.description !== undefined ? { description: opts.description } : {}),
          ...(landed !== undefined ? { landed_bill_line_id: landed } : {}),
        });

        process.stdout.write(
          `${deps.palette.green('✔')} ${t('ap.bill.line.set.done', { bill: target.bill_number, line: updated.line_number })} ` +
            `${deps.palette.dim(`(${updated.total_amount})`)}\n`
        );
      })
  );

  // ---- bill approve ------------------------------------------------
  const approve = describeCommand(bill.command('approve').alias('aprobar'), 'help.bill.approve.description');
  argumentByKey(approve, '<bill>', 'help.bill.approve.argument.bill');
  // Its own key, not cli.flag.json: this leaf has no --format to be a shorthand for (#314, answer 3).
  optionByKey(approve, '--json', 'help.bill.approve.option.json');
  withContext(approve);
  // irreversible ⇒ the kernel adds --dry-run, --yes and --idempotency-key,
  // and refuses at startup to let the agent invoke this.
  declareRisk(approve, {
    risk: 'irreversible',
    agent: false,
    llave: { innecesaria: t('bill.approve.key_unneeded') },
    writes: 'bills.status, journal_entries, inventory_movements (the lines that name an item or a receipt)',
  });
  approve.addHelpText('after', EJEMPLOS.approve);
  approve.action(
    (ref: string, opts: CommonOpts & { dryRun?: boolean; yes?: boolean; idempotencyKey?: string }) =>
      run(async () => {
        // Tenant FIRST: entity resolution is itself scoped by RLS, so a
        // --tenant applied afterwards resolves nothing.
        bootstrapTenant(opts.tenant);
        const ctx = await requireExplicitEntity({ entity: opts.entity }, { home: deps.home });

        const target = await resolveBill(ctx.entityId, ref);
        if (!(APPROVABLE_STATUSES as readonly string[]).includes(target.status)) {
          throw blockedByState({
            key: 'ap.bill.approve.not_approvable',
            params: {
              bill: target.bill_number,
              status: target.status,
              approvable: {
                key: 'ap.bill.approve.statuses',
                params: { list: APPROVABLE_STATUSES.slice(0, -1).join(', '), last: APPROVABLE_STATUSES[APPROVABLE_STATUSES.length - 1] },
              },
              reason: target.journal_entry_id ? 'posted' : 'other',
            },
          });
        }
        const reviewer = await resolveReviewer(ctx.tenantId, opts.user);

        // The preview and the real thing are the same code path; only the
        // commit differs. Anything the engine would refuse — a closed
        // period, a missing account role, an unbalanced entry — is refused
        // here too, before anyone is asked to confirm.
        const preview = await approveBill(target.id, reviewer.userId, {
          entityId: ctx.entityId,
          dryRun: true,
        }).catch((err: unknown) => {
          throw asLedgerRefusal(err, target.bill_number);
        });
        printEntry(preview, deps.palette, target.bill_number);
        if (preview.exchangeRate) process.stderr.write(deps.palette.dim(`${rateNotice(target.currency_code, preview.exchangeRate)}\n`));
        // The signal comes BEFORE the question: once posted, the entry cannot be
        // reclassified from here (`bill void` takes the whole bill back, never one line).
        for (const w of preview.deductibilityFindings) process.stderr.write(deps.palette.yellow(`${cashFindingMessage(w, getLanguage())}\n`));
        // MNE-001-953: under `warn`, the bills of the vendor with the same invoice number, before the question too.
        if (preview.duplicateInvoice) process.stderr.write(deps.palette.yellow(`${duplicateInvoiceNotice(preview.duplicateInvoice)}\n`));

        if (opts.dryRun) {
          process.stderr.write(deps.palette.dim(`${t('ap.bill.dry_run')}\n`));
          if (opts.json) {
            render([{ bill: target.bill_number, dry_run: true, deductibility_findings: preview.deductibilityFindings.map((f) => withCashFindingMessage(f, getLanguage())) }], { json: true });
          }
          return;
        }

        if (!opts.yes) {
          const question = t('ap.bill.approve.confirm', {
            bill: target.bill_number,
            total: target.total_amount,
            currency: target.currency_code,
            entity: ctx.entityName,
          });
          if (!stdin.isTTY && !deps.confirm) {
            throw abortedByUser({ key: 'ap.bill.approve.no_terminal' });
          }
          if (!(await ask(question))) throw abortedByUser();
        }

        const result = await approveBill(target.id, reviewer.userId, { entityId: ctx.entityId })
          .catch((err: unknown) => { throw asLedgerRefusal(err, target.bill_number); });
        if (result.attestation) {
          attestEntryAsync(ctx.tenantId, result.attestation.entityId, result.attestation.entryId);
        }

        if (opts.json) {
          render(
            [{
              bill: target.bill_number,
              dry_run: false,
              journal_entry: result.entry?.entry_number ?? null,
              deductibility_findings: result.deductibilityFindings.map((f) => withCashFindingMessage(f, getLanguage())),
              ...(result.inventory ? { inventory_recost: { entries: result.inventory.entries, drafts: result.inventory.drafts } } : {}),
            }],
            { json: true }
          );
        } else {
          process.stdout.write(
            `${deps.palette.green('✔')} ${t('ap.bill.approve.done', {
              bill: deps.palette.bold(target.bill_number),
              posted: result.entry ? 'entry' : 'none',
              entry: result.entry ? deps.palette.bold(result.entry.entry_number) : '',
              date: result.entry ? dateOnly(result.entry.entry_date) : '',
            })}\n`
          );
          for (const n of recostNotices(result.inventory)) process.stdout.write(`  ${n}\n`);
        }
        for (const w of result.deductibilityFindings) process.stderr.write(deps.palette.yellow(`${cashFindingMessage(w, getLanguage())}\n`));
        if (opts.idempotencyKey) {
          process.stderr.write(deps.palette.dim(`  ${t('ap.bill.approve.key_not_needed')}\n`));
        }
      })
  );

  // ---- bill void (MNE-001-947) ------------------------------------
  const voidCmd = describeCommand(bill.command('void').alias('anular'), 'help.bill.void.description');
  argumentByKey(voidCmd, '<bill>', 'help.bill.void.argument.bill');
  optionByKey(voidCmd, '--json', 'help.bill.void.option.json');
  withContext(voidCmd);
  // An undo verb: the kernel adds --reason and gateMutation requires it.
  declareRisk(voidCmd, {
    risk: 'irreversible',
    agent: false,
    llave: { innecesaria: t('ap.bill.void.key_not_needed') },
    writes: 'bills.status and amount_due, a reversing journal_entry, inventory_movements (its receipts and late costs reversed), audit_log',
  });
  voidCmd.addHelpText('after', () => `\n${t('help.bill.void.footer')}\n`);
  voidCmd.action((ref: string, opts: CommonOpts & { yes?: boolean; idempotencyKey?: string }) =>
    run(async () => {
      const { dryRun, reason } = gateMutation(voidCmd, opts as Record<string, unknown>);
      bootstrapTenant(opts.tenant);
      const ctx = await requireExplicitEntity({ entity: opts.entity }, { home: deps.home });
      const target = await resolveBill(ctx.entityId, ref);
      const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
      const act = (rehearse: boolean) =>
        voidBill(target.id, reviewer.userId, { entityId: ctx.entityId, reason: reason ?? '', dryRun: rehearse });
      const mirrorOf = (r: Awaited<ReturnType<typeof act>>) => ({
        mirror: !r.mirror ? 'none' : r.mirror.posted ? 'posted' : 'by_hand',
        entry: r.mirror?.entryNumber ?? '',
        date: r.mirror?.date ?? '',
        by: r.mirror?.datedBy ?? '',
      });

      // The rehearsal is the real act, rolled back: whatever the service
      // refuses is refused here, before anyone is asked to confirm.
      const preview = await act(true);
      if (preview.mirror?.posted && !opts.json) {
        process.stderr.write(
          deps.palette.dim(`\n${t('ap.bill.approve.entry_title', { entry: preview.mirror.entryNumber, date: preview.mirror.date })}\n`)
        );
        render(
          preview.mirrorLines.map((l) => ({ account: l.account_code, name: l.account_name, debit: l.debit_amount ?? '', credit: l.credit_amount ?? '' })),
          { format: 'table', numeric: ['debit', 'credit'] }
        );
      }
      if (!dryRun && !opts.yes) {
        if (!stdin.isTTY && !deps.confirm) throw abortedByUser({ key: 'ap.bill.void.no_terminal' });
        const question = t('ap.bill.void.confirm', {
          bill: target.bill_number, total: target.total_amount, currency: target.currency_code, entity: ctx.entityName,
          ...mirrorOf(preview),
        });
        if (!(await ask(question))) throw abortedByUser();
      }

      const result = dryRun ? preview : await act(false);
      if (result.attestation && !dryRun) {
        attestEntryAsync(ctx.tenantId, result.attestation.entityId, result.attestation.entryId);
      }
      if (opts.json) {
        render(
          [{
            bill: target.bill_number,
            status: result.bill.status,
            dry_run: dryRun,
            mirror_entry: result.mirror?.entryNumber ?? null,
            mirror_date: result.mirror?.date ?? null,
            mirror_posted: result.mirror?.posted ?? false,
            dated_by: result.mirror?.datedBy ?? null,
            mirror_lines: result.mirrorLines,
            ...(result.inventory ? { inventory_recost: { entries: result.inventory.entries, drafts: result.inventory.drafts } } : {}),
          }],
          { json: true }
        );
      } else {
        const line = t('ap.bill.void.result', {
          mode: dryRun ? 'dry_run' : 'done', bill: deps.palette.bold(target.bill_number), ...mirrorOf(result),
        });
        process.stdout.write(`${dryRun ? '' : `${deps.palette.green('✔')} `}${line}\n`);
        for (const n of recostNotices(result.inventory)) process.stdout.write(`  ${n}\n`);
      }
      if (dryRun) process.stderr.write(deps.palette.dim(`${t('ap.bill.dry_run')}\n`));
      if (opts.idempotencyKey) process.stderr.write(deps.palette.dim(`  ${t('ap.bill.void.key_not_needed')}\n`));
    })
  );

  // ---- bill support add (MNE-001-1325) --------------------------------
  const support = describeCommand(bill.command('support').alias('soporte'), 'help.bill.support.description');
  const supportCmd = describeCommand(support.command('add').alias('agregar'), 'help.bill.support.add.description');
  argumentByKey(supportCmd, '<bill>', 'help.bill.support.add.argument.bill');
  optionByKey(supportCmd, '--cfdi <uuid>', 'help.bill.support.add.option.cfdi');
  optionByKey(supportCmd, '--customs-number <number>', 'help.bill.support.add.option.customs_number');
  optionByKey(supportCmd, '--customs-date <date>', 'help.bill.support.add.option.customs_date');
  optionByKey(supportCmd, '--customs-vat <amount>', 'help.bill.support.add.option.customs_vat');
  optionByKey(supportCmd, '--foreign-receipt <number>', 'help.bill.support.add.option.foreign_receipt');
  optionByKey(supportCmd, '--receipt-date <date>', 'help.bill.support.add.option.receipt_date');
  optionByKey(supportCmd, '--receipt-vat <amount>', 'help.bill.support.add.option.receipt_vat');
  optionByKey(supportCmd, '--reopen', 'help.bill.support.add.option.reopen');
  optionByKey(supportCmd, '--json', 'help.bill.support.add.option.json');
  withContext(supportCmd);
  declareRisk(supportCmd, {
    risk: 'irreversible',
    agent: false,
    llave: { innecesaria: t('ap.bill.support.key_not_needed') },
    remote: 'server',
    writes: 'bills (its CFDI, customs document or foreign receipt), one journal_entry per payment whose VAT it credits, payment_applications, pre_registrations (the CFDI leaves the inbox), fiscal_periods with --reopen, audit_log',
  });
  supportCmd.addHelpText('after', () => `\n${t('help.bill.support.add.footer')}\n`);
  supportCmd.action((ref: string, opts: CommonOpts & {
    yes?: boolean; idempotencyKey?: string; cfdi?: string; customsNumber?: string; customsDate?: string; customsVat?: string;
    foreignReceipt?: string; receiptDate?: string; receiptVat?: string; reopen?: boolean;
  }) =>
    run(async () => {
      const { dryRun } = gateMutation(supportCmd, opts as Record<string, unknown>);
      const whole = (type: VatDocument['type'], number?: string, date?: string, vat?: string): VatDocument | undefined => {
        if (number !== undefined && date !== undefined && vat !== undefined) return { type, number, date, vat };
        if ((number ?? date ?? vat) === undefined) return undefined;
        throw usageError(t(type === 'customs' ? 'ap.bill.support.customs_together' : 'ap.bill.support.receipt_together'));
      };
      const customs = whole('customs', opts.customsNumber, opts.customsDate, opts.customsVat);
      const receipt = whole('foreign_receipt', opts.foreignReceipt, opts.receiptDate, opts.receiptVat);
      if (customs && receipt) throw usageError(t('bill.support.one_document'));
      const document = customs ?? receipt;
      bootstrapTenant(opts.tenant);
      const ctx = await requireExplicitEntity({ entity: opts.entity }, { home: deps.home });
      const target = await resolveBill(ctx.entityId, ref);
      const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
      const act = (rehearse: boolean) =>
        supportBill(ctx.entityId, target.id, { userId: reviewer.userId, cfdi: opts.cfdi, document, reopen: opts.reopen, dryRun: rehearse });
      const totalOf = (r: BillSupported) => r.credited.reduce((s, c) => s.plus(c.amount), new Decimal(0)).toFixed(2);

      const preview = await act(true);
      if (!dryRun && !opts.yes) {
        if (!stdin.isTTY && !deps.confirm) throw abortedByUser({ key: 'ap.bill.support.no_terminal' });
        const question = t('ap.bill.support.confirm', {
          bill: target.bill_number, entity: ctx.entityName, document: preview.document ?? t('ap.bill.support.no_document'),
          credited: preview.credited.length, amount: totalOf(preview), days: [...new Set(preview.credited.map((c) => c.date))].join(', '),
        });
        // What the rule asks of a foreign receipt is the person's to confirm: nothing here reads the receipt.
        const requisites = receipt ? `${t('ap.bill.support.confirm_receipt', { document: preview.document ?? receipt.number })}\n` : '';
        if (!(await ask(`${requisites}${question}`))) throw abortedByUser();
      }
      const result = dryRun ? preview : await act(false);
      if (opts.json) {
        render([{
          bill: result.billNumber, dry_run: dryRun, document: result.document, vat_credited: totalOf(result), vat_waiting: result.held,
          credited: result.credited.map((c) => ({ payment: c.paymentNumber, date: c.date, amount: c.amount, entry: c.entryNumber })),
          complementary_months: result.complementary, failures: result.failures,
        }], { json: true });
      } else {
        process.stdout.write(`${dryRun ? '' : `${deps.palette.green('✔')} `}${t('ap.bill.support.result', {
          mode: dryRun ? 'dry_run' : 'done', bill: deps.palette.bold(result.billNumber),
          document: result.document ?? t('ap.bill.support.no_document'), amount: totalOf(result), held: new Decimal(result.held).toFixed(2),
        })}\n`);
        for (const c of result.credited) {
          process.stdout.write(`  ${t('ap.bill.support.line', { payment: c.paymentNumber, date: c.date, amount: c.amount, entry: c.entryNumber ?? 'none' })}\n`);
        }
      }
      if (result.complementary.length > 0) {
        process.stderr.write(deps.palette.yellow(`${t('ap.bill.support.complementary', { months: result.complementary.join(', ') })}\n`));
      }
      for (const f of result.failures) process.stderr.write(deps.palette.red(`${f}\n`));
      if (dryRun) process.stderr.write(deps.palette.dim(`${t('ap.bill.dry_run')}\n`));
      if (opts.idempotencyKey) process.stderr.write(deps.palette.dim(`  ${t('ap.bill.support.key_not_needed')}\n`));
      return result.failures.length > 0 ? ExitCode.FAILURE : undefined;
    })
  );

  // ============================================================
  // LA BANDEJA DE CFDI — `bill inbox`
  //
  // Entre «llegó un XML» y «existe una factura de proveedor» vive un
  // pre-registro: el comprobante ya parseado, con el proveedor que se le pudo
  // casar, la cuenta que se le sugiere y el motivo por el que sigue parado.
  // `inbox list` es esa cola; `inbox run` es lo que la vacía.
  //
  // El nodo intermedio no declara riesgo ni tiene acción, igual que `bill
  // line`: la auditoría sólo exige verbo en la última posición de las HOJAS, y
  // `bill inbox list` mide justo los tres tokens que R1 permite.
  //
  // SOBRE LA CLASE DE RIESGO DE `run`, que conviene dejar escrita. El catálogo
  // la declara `escritura` y aquí se respeta, pero lo que hace de verdad con
  // `--action process` es más grave que la etiqueta: el pre-registro nace ya
  // como bill en estado 'posted' y su póliza se postea en la misma llamada
  // (`createBillFromPreReg`). Es decir, hace lo mismo que `bill approve`
  // declara irreversible, y sobre varios documentos a la vez. Lo que sostiene
  // la línea aquí no es la etiqueta sino tres cosas concretas: `agent: false`
  // —la IA no lo invoca—, la confirmación obligatoria de `process`, y que
  // `--allow-new-vendor` sea la única forma de que nazca una contraparte.
  // ============================================================
  const inbox = describeCommand(bill.command('inbox').alias('bandeja'), 'help.bill.inbox.description');

  // ---- bill inbox list ---------------------------------------------
  const inboxList = describeCommand(inbox.command('list').alias('listar'), 'help.bill.inbox.list.description');
  withOutput(withSelection(withContext(inboxList)));
  optionByKey(inboxList, '--processing-mode <mode>', 'help.bill.inbox.list.option.processing_mode', {
    params: { modes: MODOS_BANDEJA.join(', ') },
  });
  optionByKey(inboxList, '--requires-approval', 'help.bill.inbox.list.option.requires_approval');
  optionByKey(inboxList, '--vendor <ref>', 'help.bill.inbox.list.option.vendor');
  declareRisk(inboxList, { risk: 'lectura', agent: true });
  inboxList.addHelpText('after', EJEMPLOS.inboxList);
  inboxList.action(
    (opts: CommonOpts & { processingMode?: string; requiresApproval?: boolean; vendor?: string }) =>
      run(async () => {
        const ctx = await entityOf(opts);

        const filtro: FiltroBandeja = {
          status: opts.status?.length ? validarDominio('--status', opts.status, ESTADOS_BANDEJA) : undefined,
          processingMode: opts.processingMode
            ? validarDominio('--processing-mode', [opts.processingMode], MODOS_BANDEJA)[0]
            : undefined,
          requiresApproval: opts.requiresApproval === true ? true : undefined,
          vendorId: opts.vendor ? (await resolveVendor(ctx.entityId, opts.vendor)).id : undefined,
        };

        const { rows, total } = await leerBandeja(ctx.entityId, filtro, {
          limit: opts.all ? undefined : (opts.limit ?? 50),
          offset: opts.offset,
        });

        render(rows.map(resumirPreRegistro), {
          ...opts,
          total,
          // El id COMPLETO se queda en la fila aunque no se pinte: `--quiet`
          // lee del renglón, no de las columnas elegidas, así que
          // `bill inbox list -q | xargs -n1 mnemosine bill inbox run` funciona.
          idField: 'id',
          fields:
            opts.fields ??
            (rows.length
              ? (opts.json || opts.output || (opts.format && opts.format !== 'table')
                  ? INBOX_COLUMNS_MAQUINA
                  : INBOX_COLUMNS
                ).join(',')
              : undefined),
          numeric: ['total'],
        });

        const nuevos = rows.filter(esProveedorNuevo);
        if (nuevos.length) {
          // La fila del proveedor nuevo se marca EN EL TEXTO de la celda y no
          // con color: el color rompe el ancho de la columna que calcula el
          // renderizador y desaparece en csv, json y en un `| less`. La marca
          // viaja con el dato.
          process.stderr.write(
            deps.palette.yellow(
              `\n${t('ap.bill.inbox.list.new_vendors', { count: nuevos.length, total: rows.length, mark: MARCA_NUEVO })}\n`
            ) + deps.palette.dim(`${t('ap.bill.inbox.list.new_vendors_note')}\n`)
          );
        }
      })
  );

  // ---- bill inbox edit ---------------------------------------------
  // ING-2 (#319): the way to code a CFDI the model never classified. It only
  // writes the pre-registration; the ledger is reached by `bill inbox run`, or
  // by `cfdi post` for a CFDI the entity issued (MNE-001-418).
  const inboxEdit = describeCommand(inbox.command('edit').alias('editar'), 'help.bill.inbox.edit.description');
  argumentByKey(inboxEdit, '<id>', 'help.bill.inbox.edit.argument.id');
  withContext(inboxEdit);
  optionByKey(inboxEdit, '--line <n>', 'help.bill.inbox.edit.option.line');
  optionByKey(inboxEdit, '--account <code>', 'help.bill.inbox.edit.option.account');
  optionByKey(inboxEdit, '--cost-center <id>', 'help.bill.inbox.edit.option.cost_center');
  declareRisk(inboxEdit, { risk: 'escritura', agent: false, writes: 'pre_registrations.lines, default_account_id' });
  inboxEdit.addHelpText('after', EJEMPLOS.inboxEdit);
  inboxEdit.action(
    (idArg: string, opts: CommonOpts & { line?: string; account?: string; costCenter?: string }) =>
      run(async () => {
        bootstrapTenant(opts.tenant);
        const ctx = await requireExplicitEntity({ entity: opts.entity }, { home: deps.home });
        if (!UUID_RE.test(idArg.trim())) {
          throw usageError({ key: 'ap.bill.inbox.id_invalid', params: { id: idArg } });
        }
        let lineNumber: number | undefined;
        if (opts.line !== undefined) {
          lineNumber = Number(opts.line);
          if (!Number.isInteger(lineNumber) || lineNumber < 1) {
            throw usageError({ key: 'ap.bill.line_number_invalid', params: { line: String(opts.line) } });
          }
        }
        if (opts.costCenter !== undefined && lineNumber === undefined) {
          throw usageError({ key: 'ap.bill.inbox.edit.cost_center_needs_line' });
        }
        if (opts.costCenter !== undefined && !UUID_RE.test(opts.costCenter.trim())) {
          throw usageError({ key: 'ap.bill.inbox.edit.cost_center_invalid', params: { value: opts.costCenter } });
        }
        if (!opts.account && opts.costCenter === undefined) {
          throw usageError({ key: 'ap.bill.inbox.edit.nothing_to_code' });
        }
        const accountId = opts.account ? (await resolveAccount(ctx.entityId, opts.account)).id : undefined;

        let coded: Record<string, unknown>;
        try {
          coded = await codePreRegistration(
            ctx.entityId,
            idArg.trim(),
            lineNumber === undefined
              ? { defaultAccountId: accountId }
              : { line: { lineNumber, accountId, costCenterId: opts.costCenter?.trim() } }
          );
        } catch (err) {
          if ((err as { code?: string }).code === PRE_REGISTRATION_NOT_CODABLE) {
            throw blockedByState((err as Error).message);
          }
          throw err;
        }

        // Counted as `bill inbox run` will pick: a suggestion that may not post is not an account.
        const lines = (coded.lines ?? []) as CodableLine[];
        const uncoded = uncodedLines(
          lines, coded.default_account_id as string | null, await eligibleSuggestions({ query }, ctx.entityId, lines)
        ).length;
        process.stdout.write(
          `${deps.palette.green('✔')} ${t('ap.bill.inbox.edit.done', {
            ref: idArg.trim().slice(0, 8),
            target: lineNumber === undefined ? 'default' : 'line',
            line: lineNumber ?? '',
          })}` +
            deps.palette.dim(` ${t('ap.bill.inbox.edit.uncoded', { count: uncoded })}`) +
            '\n'
        );
        const uuid = coded.document_type === 'invoice' ? await issuedCfdiUuid(ctx.entityId, coded.xml_document_id) : null;
        if (uuid) {
          process.stderr.write(deps.palette.dim(`  ${t('bill.inbox.edit.issued_post_with', { uuid })}\n`));
        } else if (uncoded === 0) {
          process.stderr.write(deps.palette.dim(`  ${t('ap.bill.inbox.edit.post_with', { id: idArg.trim() })}\n`));
        }
      })
  );

  // ---- bill inbox answer -------------------------------------------
  // MNE-001-906 (#1075): the answer to a decision ONE held CFDI waits on. A verb
  // on the document and not a flag of `run`, which takes a batch: a fact about
  // one CFDI (its payment form is wrong) must not reach the next one. It only
  // writes the trail; `bill inbox run` posts. A person answers, never the agent.
  const inboxAnswer = describeCommand(inbox.command('answer').alias('responder'), 'help.bill.inbox.answer.description');
  argumentByKey(inboxAnswer, '<id>', 'help.bill.inbox.answer.argument.id');
  argumentByKey(inboxAnswer, '<decision>', 'help.bill.inbox.answer.argument.decision');
  argumentByKey(inboxAnswer, '<value>', 'help.bill.inbox.answer.argument.value');
  withContext(inboxAnswer);
  declareRisk(inboxAnswer, { risk: 'escritura', agent: false, writes: 'cfdi_classifications.decisions' });
  inboxAnswer.addHelpText('after', () => `\n${t('help.bill.inbox.answer.footer')}\n`);
  inboxAnswer.action((idArg: string, decision: string, value: string, opts: CommonOpts) =>
    run(async () => {
      bootstrapTenant(opts.tenant);
      const ctx = await requireExplicitEntity({ entity: opts.entity }, { home: deps.home });
      if (!UUID_RE.test(idArg.trim())) {
        throw usageError({ key: 'ap.bill.inbox.id_invalid', params: { id: idArg } });
      }
      const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
      let kept;
      try {
        kept = await answerHeldDecision(ctx.entityId, idArg.trim(), { decision: decision.trim(), answer: value.trim() }, reviewer.userId);
      } catch (err) {
        if (err instanceof AppError && err.code === 'CFDI_ANSWER_NOT_OPEN') throw blockedByState(err.messageKey ?? err.message);
        throw err;
      }
      process.stdout.write(
        `${deps.palette.green('✔')} ${t('ap.bill.inbox.answer.done', {
          ref: idArg.trim().slice(0, 8), decision: kept.decision, answer: kept.answer,
        })}\n`
      );
      process.stderr.write(deps.palette.dim(`  ${t('ap.bill.inbox.edit.post_with', { id: idArg.trim() })}\n`));
    })
  );

  // ---- bill inbox restore ------------------------------------------
  // MNE-001-1249 (#1442): the way back from `run --action reject`. A verb on the
  // document and not an --action, which takes a batch: a mistake is undone for
  // the CFDI it was made on. It posts nothing; a person decides again, never the agent.
  const inboxRestore = describeCommand(inbox.command('restore').alias('restaurar'), 'help.bill.inbox.restore.description');
  argumentByKey(inboxRestore, '<id>', 'help.bill.inbox.restore.argument.id');
  withContext(inboxRestore);
  optionByKey(inboxRestore, '--reason <text>', 'help.bill.inbox.restore.option.reason');
  declareRisk(inboxRestore, {
    risk: 'escritura',
    agent: false,
    remote: 'server',
    writes: 'pre_registrations (status, validation, approval, notes), audit_log',
  });
  inboxRestore.addHelpText('after', () => `\n${t('help.bill.inbox.restore.footer')}\n`);
  inboxRestore.action((idArg: string, opts: CommonOpts & { reason?: string }) =>
    run(async () => {
      bootstrapTenant(opts.tenant);
      const ctx = await requireExplicitEntity({ entity: opts.entity }, { home: deps.home });
      const id = idArg.trim();
      if (!UUID_RE.test(id)) throw usageError({ key: 'ap.bill.inbox.id_invalid', params: { id: idArg } });
      const reason = opts.reason?.trim();
      if (!reason) throw usageError({ key: 'inbox.restore.reason_required' });
      const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
      let back;
      try {
        back = await restorePreRegistration({
          tenantId: ctx.tenantId, entityId: ctx.entityId, preRegistrationId: id, userId: reviewer.userId, reason,
        });
      } catch (err) {
        if (err instanceof ConflictError) throw blockedByState(err.messageKey ?? err.message);
        throw err;
      }
      process.stdout.write(`${deps.palette.green('✔')} ${t('ap.bill.inbox.restore.done', { ref: id.slice(0, 8), status: String(back.row.status) })}\n`);
      const door = back.row.requires_approval === true ? 'approve'
        : back.row.document_type === 'payment' ? 'receipt'
          : back.issued ? 'issued'
            : back.voidedBill ? 'voided' : 'run';
      process.stderr.write(deps.palette.dim(
        `  ${t('ap.bill.inbox.restore.next', { door, id, uuid: back.uuid ?? '', bill: back.voidedBill ?? '' })}\n`
      ));
    })
  );

  // ---- bill inbox run ----------------------------------------------
  const inboxRun = describeCommand(inbox.command('run').alias('ejecutar'), 'help.bill.inbox.run.description');
  argumentByKey(inboxRun, '[id]', 'help.bill.inbox.run.argument.id');
  withContext(inboxRun);
  optionByKey(inboxRun, '--action <process|approve|reject|set-batch>', 'help.bill.inbox.run.option.action', {
    defaultValue: 'process',
  });
  optionByKey(inboxRun, '--bulk', 'help.bill.inbox.run.option.bulk');
  optionByKey(inboxRun, '--query <expr>', 'help.bill.inbox.run.option.query', {
    params: { keys: CLAVES_QUERY.join(', ') },
  });
  optionByKey(inboxRun, '--batch <ref>', 'help.bill.inbox.run.option.batch');
  optionByKey(inboxRun, '--allow-new-vendor', 'help.bill.inbox.run.option.allow_new_vendor');
  optionByKey(inboxRun, '--reason <text>', 'help.bill.inbox.run.option.reason');
  optionByKey(inboxRun, '--note <text>', 'help.bill.inbox.run.option.note');
  optionByKey(inboxRun, '--dry-run', 'help.bill.inbox.run.option.dry_run');
  // These two already said the kernel's words, and do exactly what they say, so they take its keys.
  optionByKey(inboxRun, '-y, --yes', 'cli.flag.yes');
  optionByKey(inboxRun, '--idempotency-key <key>', 'cli.flag.idempotency_key');
  optionByKey(inboxRun, '--json', 'help.bill.inbox.run.option.json');
  // `escritura` es lo que el catálogo comete; el porqué —y por qué no basta—
  // está en el bloque de arriba. `writes` nombra el camino más grave, que es
  // lo que va al rastro de auditoría.
  declareRisk(inboxRun, {
    risk: 'escritura',
    llave: { scope: 'bill inbox run' },
    agent: false,
    writes:
      'pre_registrations; with --action process also bills, bill_lines, POSTED ENTRIES and, ' +
      'only with --allow-new-vendor, vendors',
  });
  inboxRun.addHelpText('after', EJEMPLOS.inboxRun);
  inboxRun.action(
    (
      idArg: string | undefined,
      opts: CommonOpts & {
        action?: string; bulk?: boolean; query?: string; batch?: string;
        allowNewVendor?: boolean; reason?: string; note?: string;
        dryRun?: boolean; yes?: boolean; idempotencyKey?: string;
      }
    ) =>
      run(async () => {
        // Tenant FIRST: entity resolution is itself scoped by RLS, so a
        // --tenant applied afterwards resolves nothing.
        bootstrapTenant(opts.tenant);
        const ctx = await requireExplicitEntity({ entity: opts.entity }, { home: deps.home });
        const { dryRun } = gateMutation(inboxRun, opts as unknown as Record<string, unknown>);

        const accion = normalizarAccion(opts.action);
        if (accion === 'reject' && !opts.reason) {
          throw usageError({ key: 'ap.bill.inbox.run.reason_missing' });
        }
        if (accion === 'set-batch' && !opts.batch) {
          throw usageError({ key: 'ap.bill.inbox.run.batch_missing' });
        }

        // ── LA SELECCIÓN. Un id, o --bulk con --query; nunca las dos, y nunca
        // --bulk a secas: un lote que no nombra su selección acabaría actuando
        // sobre la bandeja entera, que es el error que no se puede deshacer.
        if (idArg && opts.bulk) {
          throw usageError({ key: 'ap.bill.inbox.run.id_and_bulk' });
        }
        let filtro: FiltroBandeja;
        if (idArg) {
          if (!UUID_RE.test(idArg.trim())) {
            throw usageError({ key: 'ap.bill.inbox.id_invalid', params: { id: idArg } });
          }
          filtro = { ids: [idArg.trim()] };
        } else if (!opts.bulk) {
          throw usageError({ key: 'ap.bill.inbox.run.nothing_selected' });
        } else if (!opts.query) {
          throw usageError({ key: 'ap.bill.inbox.run.bulk_without_query', params: { keys: CLAVES_QUERY.join(', ') } });
        } else {
          filtro = await filtroDesdeQuery(ctx.entityId, opts.query);
        }

        // Se lee una fila de más a propósito: es lo que distingue «doscientas»
        // de «más de doscientas» sin un segundo conteo.
        const { rows } = await leerBandeja(ctx.entityId, filtro, { limit: TOPE_DEL_LOTE + 1 });
        if (idArg && rows.length === 0) {
          // «No existe» y «no es de tu entidad» dan la misma respuesta: el
          // filtro va dentro del SQL y aquí no hay rama que los distinga.
          throw notFound({ key: 'ap.bill.inbox.run.not_in_inbox', params: { id: idArg, entity: ctx.entityName } });
        }
        if (rows.length > TOPE_DEL_LOTE) {
          throw usageError({ key: 'ap.bill.inbox.run.over_cap', params: { cap: TOPE_DEL_LOTE } });
        }
        if (rows.length === 0) {
          // Y SE DICE DÓNDE MIRAR, porque el caso frecuente no es que no haya
          // nada: es que lo que falló ya no está donde se le busca. Un CFDI
          // que se rechaza por proveedor sin autorizar sale de 'ready' y cae a
          // 'draft'/needs_review, así que repetir LA MISMA consulta tras dar de
          // alta al proveedor selecciona cero filas y responde «nada que
          // hacer» — con los documentos fuera del mes y el operador creyendo
          // que terminó.
          const rezagados = await query<{ n: string }>(
            `SELECT COUNT(*) AS n FROM pre_registrations
              WHERE entity_id = $1 AND status = 'draft' AND validation_status = 'needs_review'`,
            [ctx.entityId]
          );
          const n = Number(rezagados.rows[0]?.n ?? 0);
          process.stderr.write(
            deps.palette.dim(`${t('ap.bill.inbox.run.query_selects_none', { query: String(opts.query) })}\n`) +
              (n > 0
                ? deps.palette.yellow(`${t('ap.bill.inbox.run.waiting', { count: n })}\n`) +
                  deps.palette.dim(`${t('ap.bill.inbox.run.waiting_note')}\n`)
                : '')
          );
          return;
        }

        // ── LA MARCHA SECA. Enumera exactamente lo que tocaría, con la misma
        // tabla del listado para que sea la misma lectura, y luego el resumen
        // que decide: cuántos, cuáles parirían un proveedor y cuánto suman.
        //
        // Con --json la selección sólo se emite en la marcha seca: en una
        // corrida de verdad el documento que sale por stdout tiene que ser UNO,
        // el del resultado. Dos objetos JSON seguidos no los lee nadie.
        const nuevos = rows.filter(esProveedorNuevo);
        const vistaPreviaJson = dryRun && opts.json === true;
        if (dryRun || !opts.json) {
          render(rows.map(resumirPreRegistro), {
            format: vistaPreviaJson ? 'json' : 'table',
            idField: 'id',
            fields: vistaPreviaJson ? undefined : INBOX_COLUMNS.join(','),
            numeric: ['total'],
          });
        }
        process.stderr.write(
          deps.palette.dim(
            `\n${t('ap.bill.inbox.run.summary', { action: accion, count: rows.length, totals: totalesPorMoneda(rows) })}\n`
          )
        );
        if (accion === 'process') {
          // MNE-001-1271: a credit note a person undid is posted again only by its id and with a reason.
          const undoneOn = idArg ? await undoneNoteOf(ctx.entityId, rows[0]) : [];
          const again = undoneOn.length > 0 && Boolean(opts.reason?.trim());
          if (again) process.stderr.write(deps.palette.yellow(`${t('ap.bill.inbox.run.note_again', { bills: undoneOn.join(', ') })}\n`));
          const yaHechos = again ? 0 : rows.filter((r) => r.status === 'completed').length;
          if (yaHechos) {
            process.stderr.write(
              deps.palette.dim(`${t('ap.bill.inbox.run.already_posted', { count: yaHechos })}\n`)
            );
          }
          if (nuevos.length) {
            const aviso = `${t('ap.bill.inbox.run.new_vendors', {
              count: nuevos.length,
              vendors: nuevos.map((r) => `${nombreDelEmisor(r)} (${r.emisor_rfc ?? t('ap.bill.inbox.no_rfc')})`).join('; '),
            })}\n`;
            process.stderr.write(
              (opts.allowNewVendor ? deps.palette.yellow(aviso) : deps.palette.dim(aviso)) +
                deps.palette.dim(
                  `${opts.allowNewVendor ? t('ap.bill.inbox.run.new_vendor_allowed') : t('ap.bill.inbox.run.new_vendor_refused')}\n`
                )
            );
          }
        }

        if (dryRun) {
          process.stderr.write(deps.palette.dim(`${t('ap.bill.dry_run')}\n`));
          return;
        }

        // ── LA CONFIRMACIÓN. `process` siempre, porque postea al mayor; y
        // cualquier acción sobre más de un documento, porque un lote escrito
        // de memoria es la forma normal de equivocarse.
        if (!opts.yes && (accion === 'process' || rows.length > 1)) {
          const pregunta = t('ap.bill.inbox.run.confirm', {
            kind: accion === 'process' ? 'process' : 'other',
            action: accion,
            count: rows.length,
            entity: ctx.entityName,
          });
          if (!stdin.isTTY && !deps.confirm) {
            throw abortedByUser({ key: 'ap.bill.inbox.run.no_terminal' });
          }
          if (!(await ask(pregunta))) throw abortedByUser();
        }

        const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
        // El lote se resuelve ANTES de la llave: un --batch que no existe es
        // un error de uso, y debe salir como tal en vez de convertirse en el
        // fallo de doscientas filas.
        const batchId = opts.batch ? await resolverLote(ctx.entityId, opts.batch) : undefined;
        const ids = rows.map((r) => r.id);
        const acto = await conLlave(
          { tenantId: ctx.tenantId, entityId: ctx.entityId },
          {
            scope: 'bill inbox run',
            clave: opts.idempotencyKey,
            // La carga incluye la AUTORIZACIÓN, y eso resuelve el caso
            // incómodo: el lote se graba tal como salió —con los que se
            // rechazaron dentro—, así que repetir la MISMA llave devuelve ese
            // mismo informe sin ejecutar nada. Quien vuelva a intentarlo
            // después de dar de alta al proveedor, o añadiendo
            // --allow-new-vendor, está ejecutando otro acto: el hash cambia y
            // el almacén acusa reuso de llave (salida 6) en vez de contestar
            // con el informe viejo, que es el fallo que de verdad duele.
            payloadHash: hashDeCarga(
              accion,
              [...ids].sort().join(','),
              opts.allowNewVendor === true,
              opts.batch ?? '',
              opts.reason ?? ''
            ),
          },
          async () =>
            ejecutarBandeja({
              accion,
              filas: rows,
              bulk: opts.bulk === true,
              entityId: ctx.entityId,
              userId: reviewer.userId,
              permitirProveedorNuevo: opts.allowNewVendor === true,
              batchId,
              reason: opts.reason,
              note: opts.note,
            })
        );

        if (acto.repetido) {
          process.stderr.write(
            `${t('ap.bill.inbox.run.idempotency_hit', {
              key: String(opts.idempotencyKey),
              ok: acto.resultado.ok,
              total: acto.resultado.total,
              action: accion,
            })}\n`
          );
          if (opts.json) render([acto.resultado], { json: true });
          return;
        }

        const { ok, skipped, failed, needsHuman, results } = acto.resultado;
        if (opts.json) {
          render([acto.resultado], { json: true });
        } else {
          render(results, { format: 'table', idField: 'ref' });
          process.stdout.write(
            `${failed === 0 ? deps.palette.green('✔') : deps.palette.yellow('!')} ` +
              t('ap.bill.inbox.run.done', { action: accion, ok, total: results.length }) +
              (skipped ? deps.palette.dim(t('ap.bill.inbox.run.skipped', { count: skipped })) : '') +
              (failed ? deps.palette.dim(t('ap.bill.inbox.run.failed', { count: failed })) : '') +
              '\n'
          );
        }

        if (failed === 0) return ExitCode.OK;
        // Un pre-registro que espera a una persona no es un fallo del programa:
        // es el código 11 del contrato, «needs human». Sólo cuando TODO lo que
        // falló era eso; si hubo un error de verdad, manda el error.
        return needsHuman === failed ? ExitCode.NEEDS_HUMAN : ExitCode.FAILURE;
      })
  );

  // ---- bill rule create|list (ING-2 · #319, MNE-001-032) ---------
  registerBillRuleCommands(bill, { palette: deps.palette, home: deps.home, run });
}

/**
 * A closed or locked period is not a validation failure, it is a state that
 * blocks the write — exit 5, per the exit-code contract. The posting engine
 * only knows HTTP 422, so the translation happens here, where the state is
 * known.
 */
function asLedgerRefusal(err: unknown, billNumber: string): unknown {
  const code = (err as { code?: string } | null)?.code;
  // A keyed refusal travels as its key, so it renders in the sentence's language (MNE-001-154).
  const message = err instanceof AppError && err.messageKey ? err.messageKey : (err as Error).message;
  if (code === ErrorCodes.PERIOD_CLOSED) {
    return blockedByState({ key: 'ap.bill.approve.period_closed', params: { bill: billNumber, message } });
  }
  if (code === 'MISSING_ROLE_ACCOUNT') {
    return blockedByState({ key: 'ap.bill.approve.missing_role', params: { bill: billNumber, message } });
  }
  return err;
}

/** MNE-001-1323: the rate a bill in another currency takes, and where it comes from. */
function rateNotice(currency: string, r: BillRate): string {
  const origin = r.origin === 'written' ? 'written' : r.date ? 'published' : 'cfdi';
  return t('ap.bill.exchange_rate.notice', { currency, rate: r.rate, origin, source: r.origin, date: r.date ?? '' });
}

/** MNE-001-953: what `bill create` and `bill approve` say when `duplicate_vendor_bill = warn` lets a repeated invoice number in. */
function duplicateInvoiceNotice(d: DuplicateVendorInvoice): string {
  return t('ap.bill.duplicate_vendor_invoice.notice', { invoice: d.invoiceNumber, vendor: d.vendor, bills: d.bills.join(', ') });
}

/** Reads --from-file, tolerating the `@file.json` spelling the catalog uses. */
function readBillFile(path: string): Record<string, unknown> {
  const clean = path.startsWith('@') ? path.slice(1) : path;
  let text: string;
  try {
    text = readFileSync(clean, 'utf-8');
  } catch {
    throw usageError({ key: 'ap.bill.create.file_unreadable', params: { path: clean } });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw usageError({ key: 'ap.bill.create.file_not_json', params: { path: clean, message: (err as Error).message } });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw usageError({ key: 'ap.bill.create.file_not_object', params: { path: clean } });
  }
  return parsed as Record<string, unknown>;
}

// ============================================================
// LA BANDEJA, POR DENTRO
// ============================================================

/** Un valor fuera del dominio de la columna se rechaza aquí, con la lista. */
function validarDominio(flag: string, values: string[], dominio: readonly string[]): string[] {
  for (const v of values) {
    if (!dominio.includes(v)) {
      throw usageError({ key: 'ap.bill.inbox.value_unknown', params: { flag, value: v, values: dominio.join(', ') } });
    }
  }
  return values;
}

/**
 * El WHERE de la bandeja.
 *
 * `pr.entity_id = $1` es el primer predicado y no es opcional: la frontera
 * multi-inquilino vive DENTRO del SQL, nunca en un filtro de JavaScript
 * aplicado después. Todo lo demás se le añade encima.
 */
function whereDeBandeja(entityId: string, f: FiltroBandeja): { where: string; params: unknown[] } {
  const params: unknown[] = [entityId];
  let where = 'WHERE pr.entity_id = $1';
  const siguiente = (valor: unknown): number => params.push(valor);

  if (f.ids?.length) where += ` AND pr.id = ANY($${siguiente(f.ids)}::uuid[])`;
  if (f.status?.length) where += ` AND pr.status = ANY($${siguiente(f.status)}::text[])`;
  if (f.processingMode) where += ` AND pr.processing_mode = $${siguiente(f.processingMode)}`;
  if (f.requiresApproval !== undefined) {
    where += ` AND pr.requires_approval = $${siguiente(f.requiresApproval)}`;
  }
  if (f.vendorId) where += ` AND pr.vendor_id = $${siguiente(f.vendorId)}`;
  if (f.since) where += ` AND pr.document_date >= $${siguiente(f.since)}`;
  if (f.until) where += ` AND pr.document_date <= $${siguiente(f.until)}`;
  if (f.search) {
    const i = siguiente(`%${f.search}%`);
    where +=
      ` AND (pr.external_reference ILIKE $${i} OR xd.emisor_nombre ILIKE $${i} OR xd.cfdi_uuid ILIKE $${i})`;
  }
  return { where, params };
}

async function leerBandeja(
  entityId: string,
  filtro: FiltroBandeja,
  page: { limit?: number; offset?: number }
): Promise<{ rows: FilaBandeja[]; total: number }> {
  const { where, params } = whereDeBandeja(entityId, filtro);

  const conteo = await query<{ n: string }>(
    `SELECT COUNT(*) AS n
       FROM pre_registrations pr
       LEFT JOIN xml_documents xd ON xd.id = pr.xml_document_id
      ${where}`,
    params
  );

  const conPagina = [...params];
  let limites = '';
  if (page.limit !== undefined) limites += ` LIMIT $${conPagina.push(page.limit)}`;
  if (page.offset) limites += ` OFFSET $${conPagina.push(page.offset)}`;

  // El importe sale como texto y se queda como texto: es dinero, y un
  // redondeo de coma flotante en el camino a la terminal es un centavo que
  // nadie encuentra después.
  const filas = await query<FilaBandeja>(
    `SELECT pr.id, pr.external_reference, pr.document_date,
            pr.total_amount::text AS total_amount, pr.currency_code,
            pr.status, pr.processing_mode, pr.requires_approval, pr.approval_status,
            pr.validation_status, pr.is_new_vendor, pr.document_type, pr.error_message,
            v.company_name AS vendor_name,
            pr.suggested_vendor_data->>'company_name' AS suggested_vendor_name,
            COALESCE(pr.suggested_vendor_data->>'tax_id', xd.emisor_rfc) AS emisor_rfc,
            xd.emisor_nombre, vb.bill_number AS voided_bill
       FROM pre_registrations pr
       LEFT JOIN vendors v ON v.id = pr.vendor_id
       LEFT JOIN xml_documents xd ON xd.id = pr.xml_document_id
       LEFT JOIN bills vb ON vb.id = pr.bill_id AND vb.entity_id = pr.entity_id
                         AND vb.status = 'void' AND pr.status <> 'completed'
      ${where}
      ORDER BY pr.created_at DESC${limites}`,
    conPagina
  );

  return { rows: filas.rows, total: Number(conteo.rows[0]?.n ?? 0) };
}

/**
 * Un pre-registro cuyo emisor no está en el catálogo.
 *
 * Es la fila que más atención necesita: contabilizarla no sólo reconoce un
 * pasivo, además da de alta la contraparte con datos escritos por un tercero.
 */
function esProveedorNuevo(r: FilaBandeja): boolean {
  return !r.vendor_name && r.is_new_vendor === true;
}

function nombreDelEmisor(r: FilaBandeja): string {
  return r.suggested_vendor_name ?? r.emisor_nombre ?? t('ap.bill.inbox.unnamed_issuer');
}

function resumirPreRegistro(r: FilaBandeja): Record<string, unknown> {
  return {
    ref: String(r.id).slice(0, 8),
    date: dateOnly(r.document_date),
    vendor: esProveedorNuevo(r) ? `${MARCA_NUEVO} ${nombreDelEmisor(r)}` : (r.vendor_name ?? nombreDelEmisor(r)),
    total: r.total_amount ?? '',
    currency: r.currency_code ?? '',
    status: r.status,
    mode: r.processing_mode,
    // En blanco significa «no requiere aprobación»; con texto, en qué punto
    // de la aprobación está.
    approval: r.requires_approval ? (r.approval_status ?? 'pending') : '',
    valid: r.validation_status ?? '',
    id: r.id,
    document: r.external_reference ?? '',
    rfc: r.emisor_rfc ?? '',
    type: r.document_type,
    error: r.error_message ?? '',
  };
}

/**
 * El importe seleccionado, por moneda.
 *
 * Nunca en una sola cifra: sumar pesos con dólares produce un número que
 * parece un total y no lo es.
 */
function totalesPorMoneda(filas: FilaBandeja[]): string {
  const por = new Map<string, Decimal>();
  for (const f of filas) {
    const moneda = f.currency_code ?? 'MXN';
    por.set(moneda, (por.get(moneda) ?? new Decimal(0)).plus(f.total_amount ?? '0'));
  }
  const partes = [...por.entries()].map(([m, t]) => `${t.toFixed(2)} ${m}`);
  return partes.length ? ` · ${partes.join(' + ')}` : '';
}

function normalizarAccion(valor: string | undefined): AccionBandeja {
  const v = (valor ?? 'process').trim().toLowerCase();
  // El REST escribe `set_batch` y el catálogo promete `set-batch`. El guión
  // medio es la grafía del CLI; la traducción a la del backend ocurre donde
  // se manda el SQL, no en la superficie.
  const canon = v === 'set_batch' ? 'set-batch' : v;
  if (!(ACCIONES_BANDEJA as readonly string[]).includes(canon)) {
    throw usageError({ key: 'ap.bill.inbox.run.action_unknown', params: { value: String(valor), actions: ACCIONES_BANDEJA.join(', ') } });
  }
  return canon as AccionBandeja;
}

/** `--query "status=ready,mode=manual"` → el mismo filtro que usa el listado. */
async function filtroDesdeQuery(entityId: string, spec: string): Promise<FiltroBandeja> {
  const pares: Record<string, string> = {};
  for (const parte of spec.split(',')) {
    const eq = parte.indexOf('=');
    if (eq < 0) {
      throw usageError({ key: 'ap.bill.inbox.run.query_unparsable', params: { spec, keys: CLAVES_QUERY.join(', ') } });
    }
    pares[parte.slice(0, eq).trim().toLowerCase()] = parte.slice(eq + 1).trim();
  }

  const desconocidas = Object.keys(pares).filter((k) => !(CLAVES_QUERY as readonly string[]).includes(k));
  if (desconocidas.length) {
    throw usageError({
      key: 'ap.bill.inbox.run.query_keys_unknown',
      params: { count: desconocidas.length, unknown: desconocidas.join(', '), keys: CLAVES_QUERY.join(', ') },
    });
  }

  const filtro: FiltroBandeja = {};
  if (pares.status) filtro.status = validarDominio('status', pares.status.split('|'), ESTADOS_BANDEJA);
  if (pares.mode) filtro.processingMode = validarDominio('mode', [pares.mode], MODOS_BANDEJA)[0];
  if (pares['requires-approval']) {
    const v = pares['requires-approval'].toLowerCase();
    if (v !== 'true' && v !== 'false') {
      throw usageError({ key: 'ap.bill.inbox.run.requires_approval_invalid', params: { value: pares['requires-approval'] } });
    }
    filtro.requiresApproval = v === 'true';
  }
  if (pares.vendor) filtro.vendorId = (await resolveVendor(entityId, pares.vendor)).id;
  if (pares.since) filtro.since = requireDate('--query since', pares.since);
  if (pares.until) filtro.until = requireDate('--query until', pares.until);
  if (pares.search) filtro.search = pares.search;

  // Una consulta con todas las claves vacías selecciona la bandeja entera,
  // que es justo lo que --bulk no puede hacer sin nombrarlo.
  if (Object.keys(filtro).length === 0) {
    throw usageError({ key: 'ap.bill.inbox.run.query_narrows_nothing', params: { spec } });
  }
  return filtro;
}

/** El lote programado, por número o por id, dentro de la entidad. */
async function resolverLote(entityId: string, ref: string): Promise<string> {
  const r = await query<{ id: string }>(
    `SELECT id FROM processing_batches
      WHERE entity_id = $1 AND (batch_number = $2 OR id::text = $2)
      LIMIT 1`,
    [entityId, ref.trim()]
  );
  if (r.rows.length === 0) throw notFound({ key: 'ap.bill.inbox.run.batch_not_found', params: { ref } });
  return r.rows[0].id;
}

/**
 * Aplica la acción, documento a documento.
 *
 * Un fallo no detiene al resto: en un lote de treinta, el que le falta un
 * proveedor no puede impedir que los veintinueve buenos entren. Cada renglón
 * sale con su motivo, y el código de salida distingue «esto espera a una
 * persona» de «esto se rompió».
 */
async function ejecutarBandeja(orden: {
  accion: AccionBandeja;
  filas: FilaBandeja[];
  /** Selected by --bulk, not by one id. */
  bulk: boolean;
  entityId: string;
  userId: string;
  permitirProveedorNuevo: boolean;
  batchId?: string;
  reason?: string;
  note?: string;
}): Promise<ResultadoLote> {
  // Se construye sólo cuando hace falta: instanciarlo arrastra el parser de
  // CFDI, el validador del SAT y el motor de reglas, y `approve`/`reject` no
  // necesitan ninguno de los tres.
  const service = orden.accion === 'process' ? new PreRegistrationService() : null;

  const results: Array<Record<string, unknown>> = [];
  let ok = 0;
  let skipped = 0;
  let failed = 0;
  let needsHuman = 0;

  for (const fila of orden.filas) {
    const ref = fila.id.slice(0, 8);
    try {
      if (orden.accion === 'process' && fila.status === 'completed') {
        // Repetir un lote donde algunos ya entraron es normal, no un error:
        // se salta y se dice, y el código de salida no se mancha por ello.
        const undoneOn = await undoneNoteOf(orden.entityId, fila);
        if (undoneOn.length === 0 || orden.bulk || !orden.reason?.trim()) {
          skipped++;
          const detail = undoneOn.length === 0
            ? t('ap.bill.inbox.run.detail.already_posted')
            : t('ap.bill.inbox.run.detail.undone_by_id', { bills: undoneOn.join(', ') });
          results.push({ ref, status: 'skipped', detail, id: fila.id });
          continue;
        }
      }
      if (orden.accion === 'process' && orden.bulk && fila.voided_bill) {
        // MNE-001-1011: a batch never books again the CFDI of a voided bill; a person names it by its id.
        skipped++;
        results.push({ ref, status: 'skipped', detail: t('ap.bill.inbox.run.detail.voided_by_id', { bill: fila.voided_bill }), id: fila.id });
        continue;
      }
      const detail = await unActoDeBandeja(orden, fila, service);
      ok++;
      results.push({ ref, status: 'ok', detail, id: fila.id });
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      const espera = code === PROVEEDOR_NUEVO_SIN_AUTORIZAR || code === 'CFDI_REQUIERE_DECISION';
      failed++;
      if (espera) needsHuman++;
      results.push({
        ref,
        status: espera ? 'needs-human' : 'error',
        // The person's language: a keyed refusal renders now; its `.message` is the English one.
        detail: err instanceof CliError || err instanceof AppError ? err.localized() : (err as Error).message,
        id: fila.id,
      });
    }
  }

  return { action: orden.accion, total: orden.filas.length, ok, skipped, failed, needsHuman, results };
}

/** The bills a processed credit note was undone on, by number; empty for any other row. */
async function undoneNoteOf(entityId: string, row: FilaBandeja): Promise<string[]> {
  return row.document_type === 'credit_note' && row.status === 'completed' ? undoneBillsOfNote(entityId, row.id) : [];
}

/** The UUID `cfdi post` takes for an issued pre-registration, read by its XML within the entity. */
async function issuedCfdiUuid(entityId: string, xmlDocumentId: unknown): Promise<string | null> {
  const found = await query<{ cfdi_uuid: string | null }>(
    `SELECT cfdi_uuid FROM xml_documents WHERE id = $1 AND entity_id = $2`,
    [xmlDocumentId, entityId]
  );
  return found.rows[0]?.cfdi_uuid ?? null;
}

/** Una sola fila, una sola acción. Todo UPDATE lleva su `entity_id` dentro. */
async function unActoDeBandeja(
  orden: {
    accion: AccionBandeja;
    entityId: string;
    userId: string;
    permitirProveedorNuevo: boolean;
    batchId?: string;
    reason?: string;
    note?: string;
  },
  fila: FilaBandeja,
  service: PreRegistrationService | null
): Promise<string> {
  switch (orden.accion) {
    case 'process': {
      // Se relee acotada por entidad justo antes de contabilizar: el servicio
      // recibe la FILA entera, así que quien se la entrega es responsable de
      // haberla acotado, y el estado que importa es el de ahora.
      const fresca = await query<Record<string, unknown>>(
        `SELECT * FROM pre_registrations WHERE id = $1 AND entity_id = $2`,
        [fila.id, orden.entityId]
      );
      if (fresca.rows.length === 0) throw notFound({ key: 'ap.bill.inbox.run.vanished' });
      const cruda = fresca.rows[0];

      // ESTE COMANDO SÓLO CONTABILIZA FACTURAS DE PROVEEDOR.
      //
      // `processToAccounting` bifurca por `document_type`, y `'payment'` va a
      // `procesarREP`, que para un REP EMITIDO registra COBROS DE CLIENTES.
      // La bandeja no filtraba por tipo, así que `bill inbox run --bulk` podía
      // registrar cartera de clientes bajo una confirmación que decía
      // «cada uno nace como factura POSTEADA»: el operador aprobaba una cosa y
      // ocurría otra. La ruta REST ya exigía permiso de `invoices:create` para
      // ese caso; aquí no había contrapeso ninguno.
      //
      // Se rechaza en voz alta en vez de filtrarse en silencio: un documento
      // que el operador seleccionó y no se contabiliza tiene que decir por qué.
      const uuid = cruda.document_type === 'invoice' ? await issuedCfdiUuid(orden.entityId, cruda.xml_document_id) : null;
      if (uuid) throw blockedByState({ key: 'bill.inbox.run.issued_not_a_bill', params: { uuid } });
      //
      // MNE-001-555: a vendor's credit note goes through too. It lowers the
      // bill it names, or waits with its reason (received-credit-note.ts).
      if (cruda.document_type !== 'bill' && cruda.document_type !== 'credit_note') {
        throw blockedByState({
          key: 'ap.bill.inbox.run.not_a_bill',
          params: {
            type: typeof cruda.document_type === 'string' && cruda.document_type.trim()
              ? cruda.document_type
              : { key: 'ap.bill.inbox.run.type_unknown' },
          },
        });
      }

      // LA APROBACIÓN QUE EL LISTADO PROMETE, EXIGIDA.
      //
      // `bill inbox list` pinta una columna `approval`, este mismo comando
      // ofrece `--action approve` para levantar la retención… y `process` la
      // atravesaba sin mirarla: el gasto nacía posteado con `approved_by` en
      // NULL para siempre. Una columna que anuncia un control y un verbo que
      // lo ignora es peor que no tener el control.
      if (cruda.requires_approval === true && cruda.approval_status !== 'approved') {
        throw blockedByState({
          key: 'ap.bill.inbox.run.needs_approval',
          params: { state: textoDe(cruda.approval_status, 'pending') },
        });
      }

      // MNE-001-1011: the CFDI of a voided bill still names it on `bill_id`; with a reason it is
      // processed again, once. Without one, processToAccounting refuses it and says how.
      const options = { permitirProveedorNuevo: orden.permitirProveedorNuevo };
      // MNE-001-1271: so is a credit note a person undid, which stays completed.
      const r = cruda.bill_id && cruda.status !== 'completed' && orden.reason?.trim()
        ? await service!.reprocessVoidedBill(cruda, orden.userId, orden.reason, options)
        : cruda.document_type === 'credit_note' && cruda.status === 'completed' && orden.reason?.trim()
          ? { bill: undefined, paymentId: undefined, journalEntry: await postUndoneCreditNote(orden.entityId, fila.id, orden.reason, orden.userId) }
          : await service!.processToAccounting(cruda, orden.userId, options);
      const bill = r.bill as { bill_number?: string } | undefined;
      const asiento = r.journalEntry as { id?: string; entry_number?: string } | null | undefined;
      const credit = cruda.document_type === 'credit_note' && asiento?.id ? await vendorCreditOfEntry(orden.entityId, asiento.id) : null;
      return [
        bill?.bill_number ? t('ap.bill.inbox.run.detail.bill', { bill: bill.bill_number }) : null,
        asiento?.entry_number ? t('ap.bill.inbox.run.detail.entry', { entry: asiento.entry_number }) : null,
        r.paymentId ? t('ap.bill.inbox.run.detail.payment', { payment: String(r.paymentId) }) : null,
        credit ? t('ap.bill.inbox.run.detail.vendor_credit', { credit: credit.number, amount: credit.amount }) : null,
      ]
        .filter(Boolean)
        .join(' · ') || t('ap.bill.inbox.run.detail.posted');
    }

    case 'approve': {
      // La condición de aprobación va en el WHERE, como en la ruta individual
      // del REST: aprobar lo que no estaba pendiente no es una aprobación, y
      // el lote del REST —que no mira rowCount— reporta «success» al hacerlo.
      const r = await query(
        `UPDATE pre_registrations
            SET approval_status = 'approved', approved_by = $1, approved_at = NOW(),
                approval_notes = COALESCE($2, approval_notes)
          WHERE id = $3 AND entity_id = $4
            AND requires_approval = true AND approval_status = 'pending'
            -- Y NO ESTA RECHAZADO. Sin esta linea se podia aprobar lo que se
            -- acababa de rechazar: reject no tocaba approval_status, asi que
            -- la retencion seguia "pendiente" sobre un documento muerto y el
            -- listado lo mostraba esperando una firma que ya no sirve. Se
            -- ataca por los dos lados: aqui y en la rama reject.
            AND status <> 'rejected'`,
        [orden.userId, orden.note ?? null, fila.id, orden.entityId]
      );
      if (!r.rowCount) {
        throw blockedByState({ key: 'ap.bill.inbox.run.not_pending' });
      }
      return t('ap.bill.inbox.run.detail.approved');
    }

    case 'reject': {
      const rejected = await rejectPreRegistration(
        orden.entityId,
        fila.id,
        `\nRechazado: ${orden.reason}${orden.note ? ` - ${orden.note}` : ''}`
      );
      if (!rejected) throw blockedByState({ key: 'ap.bill.inbox.run.not_rejectable' });
      return t('ap.bill.inbox.run.detail.rejected');
    }

    case 'set-batch': {
      const r = await query(
        `UPDATE pre_registrations
            SET scheduled_batch_id = $1, processing_mode = 'batch'
          WHERE id = $2 AND entity_id = $3 AND status NOT IN ('completed', 'rejected')`,
        [orden.batchId, fila.id, orden.entityId]
      );
      if (!r.rowCount) throw blockedByState({ key: 'ap.bill.inbox.run.not_schedulable' });
      return t('ap.bill.inbox.run.detail.scheduled', { batch: String(orden.batchId) });
    }
  }
}

function printEntry(
  result: { entry: { entry_number: string; entry_date: Date | string } | null; entryLines: Array<Record<string, unknown>> },
  p: Palette,
  billNumber: string
): void {
  if (!result.entry) {
    process.stderr.write(p.yellow(`${t('ap.bill.approve.no_entry', { bill: billNumber })}\n`));
    return;
  }
  process.stderr.write(
    p.dim(`\n${t('ap.bill.approve.entry_title', { entry: result.entry.entry_number, date: dateOnly(result.entry.entry_date) })}\n`)
  );
  render(result.entryLines, { format: 'table', idField: 'line_number' });
}
