import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import Decimal from 'decimal.js';
import { BUILTIN_PROFILES } from '../../src/ai/providers/config.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { validateAgainstOfficialXsd } from '../helpers/official-xsd.js';

// ============================================================
// MVP-E2E · THE MONTH OF AN SME, END TO END (#311, MNE-001-097)
//
// docs/MVP.md §1 defines the MVP as nine steps a firm can run from the
// terminal. This file is that definition made executable: one synthetic
// company, December 2025, driven ONLY through the real binary
// (`src/cli/mnemosine.ts` in a child process, the way an accountant types
// it), without an AI provider, against the ephemeral database that
// tests/integration/global-setup.ts creates and drops for every run.
//
// EVERY STEP RUNS (MNE-001-098). The skeleton (MNE-001-097) wrote one
// `it.todo` per step that did not work yet, each naming the backlog task(s) in
// docs/backlog/PRD-001.json that would turn it green, so the route to the MVP
// was that list and it emptied itself. The last one, the journal XML, became
// a test with MNE-001-098, and no `it.todo` is left: a step the product cannot
// run is a red test or a task, never a todo again (the criterion
// `mvp-month-spec-has-no-todo` of src/plan fails while one remains).
//
// WHY DECEMBER 2025. Period states depend on today's date (a month after
// today is `future`), so a month in 2026 would change meaning as the calendar
// moves. December 2025 is always in the past, and it is also the last month
// of the year, which is where the fiscal-year close with period 13 belongs.
//
// THE FIGURES ARE WRITTEN BY HAND, never copied from the output: a test
// generated from the system's own answer cannot fail. Each constant carries
// its derivation from the opening and the documents of the month.
//
// NOTHING IS SEEDED WITH SQL. The firm and its user come from `tenant create`
// and `user create`, like every other row of the month (MNE-001-406).
//
// THE OPENING IS MIGRATED, NOT TYPED (MNE-001-407). The company arrives from
// another system with its 2024 books in Anexo 24 XML: `chart import` adds the
// one account the seeded chart lacks, `opening-balance import` posts the
// balances on 2025-01-01, the first day of the fiscal year, and January to
// November, which hold nothing else, are hard-closed in order so that their
// carry-forward opens December with them.
//
// THE ISSUED CFDI GOES BY THE HAND DOOR (MNE-001-415). The company issues a
// PPD to a wholesaler, and with no model `ingest` leaves it to post: it is a
// sale, so it never becomes a bill. `cfdi post` makes it a customer invoice
// with its UUID and its entry, with the IVA in 2125, not yet collected, and the
// REP the company issues when it is paid links to that invoice by itself: the
// bank takes the 9,280 and the IVA moves to 2120. It is December's first
// invoice, so section 3's typed one is INV-2025-00002.
//
// THE RECEIVED CFDI GO BY THE MANUAL PATH (MNE-001-408). A consultant's PPD
// and a cleaner's two PUE come from tests/fixtures/cfdi, rewritten to this
// company and December; the REP that pays the PPD is inline, since that
// folder has none. With no model, `bill inbox edit` and `bill inbox run` post
// the PPD and the first PUE, a rule posts the second on `ingest --retry`, and
// `ingest` links the REP by itself. The child runs with SAT_STATUS_MODE=off,
// so no synthetic UUID goes to the SAT. Each PUE is paid on its date: a PUE
// declares one payment. The PPD is coded by its line (`--line 1`), because
// the product suggests the opening bill's 2110 for an unknown issuer's line.
//
// THE EDGE CASES OF THE CFDI (MNE-001-409). Four more received CFDI, each a
// PUE paid on its date. Two are written here, because every fixture carries
// IVA at 16 %: a bookshop's own edition at 0 % and its resold magazines,
// exempt. Its folio keeps its leading zeros and its name its accents. A hotel
// night brings a local tax (ISH), posted to a leaf of its own once that leaf
// takes the role. An individual's fees bring withholdings: the company pays
// the net, and owes the SAT the ISR and the IVA it withheld.
//
// THE SAT CENSUS OF DECEMBER (MNE-001-410). The firm downloads the metadata
// of what it received in December and loads it with `ingest --kind metadata`.
// `sat download reconcile` then reads that census against the books: the
// eight CFDI above agree, one that arrived and nobody coded is still to post,
// and one the firm never brought in is still to fetch. Both gaps stay to the
// end of the month, since a received gap only warns at the close. No census
// of issued CFDI is loaded, and the command says so: a gap there would stop
// the close by default (`census_missing_at_close`).
//
// THE SUBLEDGERS TIE TO THEIR CONTROL ACCOUNTS (MNE-001-411). `ar reconcile`
// and `ap reconcile` read the open invoices and bills against 1120 and 2110.
// The payables side is cut at 2025-12-31; `ar reconcile` takes no cut-off, so
// receivables are read as they stand on the day of the run, which is where
// December left them: the month posts nothing after the 31st. A sale typed as
// a journal entry, with no invoice, then puts 2,000 on 1120 that no document
// explains, and the close refuses the month until `entry reverse` mirrors it
// with a date inside December. `entry void` would not do: its mirror takes
// the date of the run, outside the month.
//
// THE BANK STATEMENT AND ITS BASELINE (MNE-001-412). The company's one bank
// account is tied to 1111, and December's statement arrives as the CSV the
// bank's site exports: it lists movements and no balances, so the closing
// balance is typed from the printed statement and the opening follows from
// it. The bank and the books tell the same December, which is why the
// computers, paid from the bank on 12-01, are bought in section 3 with the
// rest of the cash: the asset itself is still registered at the close. The
// bank charged a fee the books do not know yet, so it ends 348.00 below 1111.
// This is the account's first reconciliation, and it starts from a baseline:
// the 100,000.00 that 1111 held on 11-30, which is the opening migrated in
// January. Nothing before December is left to explain. A second download
// that repeats movements of the first is refused whole.
//
// RECONCILE, THE FEE AND REOPEN (MNE-001-413). The matcher ties twelve of the
// fourteen movements to the lines of 1111 and finds nothing for the bank's
// own two. The guided pass raises those as reconciling items: charges the
// books still owe. Each gets an adjustment, which is a draft, and an owner
// and a date, which nobody but a person can give. Then the session closes,
// is signed and is posted, and only the post moves the ledger: 300.00 of fee
// to 6310 and its 48.00 of IVA to 1130, both out of 1111, which now ends where
// the statement does. Reopening the posted session deletes nothing: each
// entry gets a mirror dated the same 12-31, the adjustments are drafts again
// and the items open, and the same range closes, is signed and posts a second
// time. All of it happens before December is hard-closed.
//
// THE YEAR END AND THE MONTH'S OBLIGATIONS (MNE-001-416). With December
// sealed, the fiscal year closes in period 13, soft and then hard: only that
// hard close posts the closing entries, on 12-31 and inside period 13, so
// December's own figures do not move and the Mes 13 trial balance shows every
// income and expense account swept to zero. Then the files of the month: the
// firm gives its accounts their SAT grouping code and files the chart of the
// accounts it moved, so the catalog and the trial balance XML validate against
// the SAT's XSD; the two auxiliaries are produced on request; the DIOT batch
// file is compared byte for byte with the one written here, and the IVA paper
// settles the month with its credit note taken out (LIVA art. 7).
//
// THE JOURNAL XML AND THE TRACE OF EACH PAYMENT (MNE-001-098). The vouchers
// file declares how every peso left or reached the bank, and nobody typed it
// when the money moved: the bank account had neither its CLABE nor its
// c_Banco code, and no payment named it. So the first `voucher generate` is
// refused, naming each of December's eighteen bank vouchers. The firm then
// does what a person does with the CEP of each SPEI in hand: it gives the
// bank account its CLABE and code, and completes each of the eleven payments
// already registered with `payment trace record` and `receipt trace record`
// (MNE-001-568 to 570), which fill empty fields of a hard-closed month and
// post nothing. The other seven are money no payment stands behind: the
// computers, typed as an entry, and the bank fee with its reopening. The
// computers went out by SPEI, so the firm gives that entry its trace with
// `entry trace record` (MNE-001-595), from the CEP. The firm's answer to
// `anexo24_voucher_money_without_trace` is `warn`, so the six left go out
// with no node and named, and the file is delivered.
//
// NO MODEL PROVIDER, AND THE FIRST TEST PROVES IT. In the child (`childEnv`)
// the helper blanks MNEMOSINE_PROVIDER, every ANTHROPIC_* variable, the
// credential each built-in profile names (`api_key_env` of BUILTIN_PROFILES)
// and the two switches that would let a .env override those blanks
// (DOTENV_OVERRIDE, DOTENV_CONFIG_OVERRIDE), and it points HOME and
// XDG_CONFIG_HOME at a throwaway directory. So none of these variables, in the
// shell or in a .env of whoever runs the suite, can turn the manual path into
// a model's. A mnemosine.config.json in the checkout can declare providers of
// its own (a key, an api_key_cmd, a default_provider) that no blank reaches,
// so the first test fails when the child loads one; CI has none.
//
// NO POSTGRES, NO RUN: without TEST_ADMIN_DATABASE_URL (a role that can
// CREATE DATABASE) the integration suite refuses to start, and
// `scripts/verify.sh` reports that SKIP with its reason. CI has the database.
// ============================================================

const ROOT = path.resolve(__dirname, '..', '..');
const CLI = path.join(ROOT, 'src', 'cli', 'mnemosine.ts');
/** One CLI invocation costs a tsx start-up (~5 s); a step runs several. */
const STEP_TIMEOUT_MS = 240_000;

// SAT's published test RFC for the company; synthetic ones for its parties.
const COMPANY_RFC = 'EKU9003173C9';
const COMPANY_NAME = 'Comercializadora Sintetica SA de CV';
const CUSTOMER_RFC = 'SIN060101AB1';
const VENDOR_RFC = 'PRV060101AB1';

// ── THE OPENING, FROM THE PREVIOUS SYSTEM ──────────────────────────────
// The books at 2024-12-31: the chart (CtaCatalogo) and the trial balance
// (BalanzaComprobacion) of the migration are both written from these rows.
// Every code but 1320, a rent deposit, is one the seeded chart already has,
// so `chart import` creates 1320 alone; SubCtaDe and Nivel follow the seeded
// tree, where the role accounts 1135 and 2125 hang from 1100 and 2100, the
// headers of their class (MNE-001-482). Eight accounts carry a balance of
// their own:
//   1120  3,480.00 is one open invoice, 3,000 + 480 of IVA: uncollected, so
//         its 480 sits in 2125, IVA trasladado no cobrado
//   2110  2,320.00 is one open bill, 2,000 + 320 of IVA: unpaid, so its 320
//         waits in 1135 until it is paid (LIVA art. 5 fr. III)
// Debits 100,000 + 3,480 + 320 + 4,000 = 107,800 = credits 2,320 + 480
// + 100,000 + 5,000: the entry foots by itself, with no plug. As the Anexo 24
// asks, the parents declare their subaccounts inside, so they carry nothing
// of their own to post: 1000 = 103,800 + 4,000; 1100 = 100,000 + 3,480 + 320;
// 2000 = 2100 = 2,320 + 480; 3000 = 100,000 + 5,000.
const OPENING_2024 = [
  // NumCta, Desc, CodAgrup, SubCtaDe, Nivel, Natur, SaldoFin
  ['1000', 'Activo', '100', '', 1, 'D', '107800.00'],
  ['1100', 'Activo Circulante', '100.01', '1000', 2, 'D', '103800.00'],
  ['1110', 'Caja y Bancos', '102', '1100', 3, 'D', '100000.00'],
  ['1111', 'Banco Nacional - MXN', '102.01', '1110', 4, 'D', '100000.00'],
  ['1120', 'Cuentas por Cobrar', '105.01', '1100', 3, 'D', '3480.00'],
  ['1135', 'IVA Pendiente de Acreditar', '119.01', '1100', 3, 'D', '320.00'],
  ['1300', 'Activo Diferido', '100.02', '1000', 2, 'D', '4000.00'],
  ['1320', 'Depósitos en Garantía', '184.02', '1300', 3, 'D', '4000.00'],
  ['2000', 'Pasivo', '200', '', 1, 'A', '2800.00'],
  ['2100', 'Pasivo Circulante', '200.01', '2000', 2, 'A', '2800.00'],
  ['2110', 'Cuentas por Pagar', '201.01', '2100', 3, 'A', '2320.00'],
  ['2125', 'IVA Trasladado No Cobrado', '209.01', '2100', 3, 'A', '480.00'],
  ['3000', 'Capital Contable', '300', '', 1, 'A', '105000.00'],
  ['3100', 'Capital Social', '301.01', '3000', 2, 'A', '100000.00'],
  ['3200', 'Resultado de Ejercicios Anteriores', '304.01', '3000', 2, 'A', '5000.00'],
] as const;
const OPENING_DEBITS = '107800.00';
// The previous system also carries a CUFIN pair (MNE-001-484, #219): memorandum
// accounts, off the balance sheet, which do not migrate. Both files declare
// it, at the root and 30,000.00 on each side, so it hangs from no ledger
// account and nets to zero: `chart import` and the opening leave it out with
// `--chart`, and no figure above moves. The codes are the firm's; what makes
// them memorandum is the agrupador 802, never the 8 they start with.
const MEMORANDUM_PAIR = [
  ['8100', 'CUFIN', '802.01', '', 1, 'D', '30000.00'],
  ['8200', 'CUFIN Contra', '802.02', '', 1, 'A', '30000.00'],
] as const;
/** The pair as the opening reports it left out: the figure the source declares, at four decimals. */
const MEMORANDUM_EXCLUDED = [{ code: '8100', amount: '30000.0000' }, { code: '8200', amount: '30000.0000' }];
const SAT_NS = 'http://www.sat.gob.mx/esquemas/ContabilidadE/1_3';
const CHART_XML =
  `<?xml version="1.0" encoding="UTF-8"?><catalogocuentas:Catalogo xmlns:catalogocuentas="${SAT_NS}/CatalogoCuentas" ` +
  `Version="1.3" RFC="${COMPANY_RFC}" Mes="12" Anio="2024">` +
  [...OPENING_2024, ...MEMORANDUM_PAIR].map(([num, desc, group, parent, level, nature]) =>
    `<catalogocuentas:Ctas CodAgrup="${group}" NumCta="${num}" Desc="${desc}"` +
    `${parent ? ` SubCtaDe="${parent}"` : ''} Nivel="${level}" Natur="${nature}"/>`).join('') +
  '</catalogocuentas:Catalogo>';
// No movement in December 2024, so SaldoIni is SaldoFin: the cutoff is what matters.
const TRIAL_BALANCE_XML =
  `<?xml version="1.0" encoding="UTF-8"?><BCE:Balanza xmlns:BCE="${SAT_NS}/BalanzaComprobacion" ` +
  `Version="1.3" RFC="${COMPANY_RFC}" Mes="12" Anio="2024" TipoEnvio="N">` +
  [...OPENING_2024, ...MEMORANDUM_PAIR].map(([num, , , , , , balance]) =>
    `<BCE:Ctas NumCta="${num}" SaldoIni="${balance}" Debe="0.00" Haber="0.00" SaldoFin="${balance}"/>`).join('') +
  '</BCE:Balanza>';
// The documents behind 1120 and 2110, as the previous system's subledgers list
// them. Parties of their own, so that section 3's 'Cliente Sintetico' and
// 'Proveedor Sintetico' still name one each.
const OPEN_DOCUMENTS = [
  { cuenta: '1120', documento: 'A-2024-117', contraparte: 'Distribuidora del Bajio SA de CV', rfc: 'DBA060101AB1',
    fecha: '2024-12-10', vencimiento: '2025-01-09', importe: '3480.00', ivaRate: '0.16' },
  { cuenta: '2110', documento: 'F-2024-881', contraparte: 'Servicios Logisticos del Norte SA de CV', rfc: 'SLN060101AB1',
    fecha: '2024-12-12', vencimiento: '2025-01-11', importe: '2320.00', ivaRate: '0.16' },
];

// ── THE RECEIVED CFDI OF DECEMBER (MNE-001-408) ────────────────────────
// Two vendors, personas morales like the company. Their names stay far from
// every vendor name in the entity, the opening's included: `ingest` matches
// an issuer by RFC, or by a name over 0.7 of trigram similarity. Neither name
// holds section 3's 'Proveedor Sintetico'. The consultant issues the PPD and
// its REP; the cleaner issues both PUE, so the rule of step 2·196 meets the
// vendor's second CFDI.
const CONSULTANT_RFC = 'CPA060101AB1';
const CONSULTANT_NAME = 'Consultores Asociados del Pacifico SC';
const CLEANER_RFC = 'LIM060101AB1';
const CLEANER_NAME = 'Limpieza Integral Moderna SA de CV';
const CLEANING_RULE = 'Cleaning goes to 6100';
// Fixed, not uuidv4(): dedupe is per entity and every run has a fresh one, so
// a later slice can name these CFDI by constant.
const PPD_UUID = '5A1E0408-1210-4C0A-9D2E-000000002001';
const CLEANER_PUE_UUIDS = ['5A1E0408-1212-4C0A-9D2E-000000001001', '5A1E0408-1219-4C0A-9D2E-000000001002'] as const;
const REP_UUID = '5A1E0408-1222-4C0A-9D2E-00000000A001';
/**
 * A REP that pays one PPD of 8,000.00 + 1,280.00 of IVA in full, in one
 * installment. Inline because tests/fixtures/cfdi has none. It copies the
 * shape of tests/integration/helpers/rep-xml.ts, which this spec cannot
 * import: that helper reaches src/database, whose config loads a .env.
 */
const paymentReceiptXml = (o: {
  uuid: string; invoiceUuid: string; date: string; operation: string; postalCode: string;
  issuer: { rfc: string; name: string }; receiver: { rfc: string; name: string; postalCode: string };
}): string => `<?xml version="1.0" encoding="UTF-8"?>
<cfdi:Comprobante xmlns:cfdi="http://www.sat.gob.mx/cfd/4"
  xmlns:pago20="http://www.sat.gob.mx/Pagos20" xmlns:tfd="http://www.sat.gob.mx/TimbreFiscalDigital"
  Version="4.0" TipoDeComprobante="P" Moneda="XXX" Total="0" SubTotal="0"
  Fecha="${o.date}T10:00:00" LugarExpedicion="${o.postalCode}" Exportacion="01">
  <cfdi:Emisor Rfc="${o.issuer.rfc}" Nombre="${o.issuer.name}" RegimenFiscal="601"/>
  <cfdi:Receptor Rfc="${o.receiver.rfc}" Nombre="${o.receiver.name}" UsoCFDI="CP01"
    DomicilioFiscalReceptor="${o.receiver.postalCode}" RegimenFiscalReceptor="601"/>
  <cfdi:Conceptos>
    <cfdi:Concepto ClaveProdServ="84111506" Cantidad="1" ClaveUnidad="ACT"
      Descripcion="Pago" ValorUnitario="0" Importe="0" ObjetoImp="01"/>
  </cfdi:Conceptos>
  <cfdi:Complemento>
    <pago20:Pagos Version="2.0">
      <pago20:Pago FechaPago="${o.date}T10:00:00" FormaDePagoP="03" MonedaP="MXN" Monto="9280.00" NumOperacion="${o.operation}">
        <pago20:DoctoRelacionado IdDocumento="${o.invoiceUuid}" MonedaDR="MXN" NumParcialidad="1"
          ImpSaldoAnt="9280.00" ImpPagado="9280.00" ImpSaldoInsoluto="0" ObjetoImpDR="02">
          <pago20:ImpuestosDR><pago20:TrasladosDR>
            <pago20:TrasladoDR BaseDR="8000.00" ImpuestoDR="002"
              TipoFactorDR="Tasa" TasaOCuotaDR="0.160000" ImporteDR="1280.00"/>
          </pago20:TrasladosDR></pago20:ImpuestosDR>
        </pago20:DoctoRelacionado>
      </pago20:Pago>
    </pago20:Pagos>
    <tfd:TimbreFiscalDigital Version="1.1" UUID="${o.uuid}"
      FechaTimbrado="${o.date}T10:05:00" SelloCFD="x" NoCertificadoSAT="1" SelloSAT="y"/>
  </cfdi:Complemento>
</cfdi:Comprobante>`;
/** The consultant's REP of the PPD, on 12-22. */
const REP_XML = paymentReceiptXml({
  uuid: REP_UUID, invoiceUuid: PPD_UUID, date: '2025-12-22', operation: 'OP-2212', postalCode: '06600',
  issuer: { rfc: CONSULTANT_RFC, name: CONSULTANT_NAME },
  receiver: { rfc: COMPANY_RFC, name: COMPANY_NAME, postalCode: '01000' },
});

// ── THE ISSUED CFDI OF DECEMBER (MNE-001-415) ──────────────────────────
// The company sells to a wholesaler on credit: a PPD it issues on 12-02,
// written from the consultant's fixture with issuer and receiver swapped, and
// the REP it issues when the wholesaler pays on 12-11. The wholesaler is
// neither section 3's 'Cliente Sintetico' nor the opening's customer.
const WHOLESALER_RFC = 'GMN060101AB1';
const WHOLESALER_NAME = 'Grupo Mayorista del Norte SA de CV';
const ISSUED_PPD_UUID = '5A1E0415-1202-4C0A-9D2E-000000005001';
const ISSUED_REP_UUID = '5A1E0415-1211-4C0A-9D2E-00000000B001';
/** The PPD the company issues: 8,000.00 + 1,280.00 of IVA, folio A-501. */
const issuedPpdXml = (): string =>
  fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', 'cfdi', 'factura-consultoria-2001.xml'), 'utf-8')
    .replace('Serie="B" Folio="2001"', 'Serie="A" Folio="501"')
    .replace(/ Fecha="[^"]+"/, ' Fecha="2025-12-02T10:00:00"')
    .replace('LugarExpedicion="06600"', 'LugarExpedicion="01000"')
    .replace('<cfdi:Emisor Rfc="SIN060101AB1" Nombre="Servicios Integrales SA"',
      `<cfdi:Emisor Rfc="${COMPANY_RFC}" Nombre="${COMPANY_NAME}"`)
    .replace('<cfdi:Receptor Rfc="XAXX010101000" Nombre="Demo Corp MX" UsoCFDI="G03" DomicilioFiscalReceptor="06600"',
      `<cfdi:Receptor Rfc="${WHOLESALER_RFC}" Nombre="${WHOLESALER_NAME}" UsoCFDI="G01" DomicilioFiscalReceptor="64000"`)
    .replace(/Descripcion="[^"]+"/, 'Descripcion="Mercancia al mayoreo"')
    .replace(/FechaTimbrado="[^"]+"/, 'FechaTimbrado="2025-12-02T10:05:00"')
    .replace(/UUID="[^"]+"/, `UUID="${ISSUED_PPD_UUID}"`);
/** The REP the company issues when the wholesaler pays the PPD in full, on 12-11. */
const ISSUED_REP_XML = paymentReceiptXml({
  uuid: ISSUED_REP_UUID, invoiceUuid: ISSUED_PPD_UUID, date: '2025-12-11', operation: 'OP-1112', postalCode: '01000',
  issuer: { rfc: COMPANY_RFC, name: COMPANY_NAME },
  receiver: { rfc: WHOLESALER_RFC, name: WHOLESALER_NAME, postalCode: '64000' },
});

// ── THE EDGE CASES OF THE RECEIVED CFDI (MNE-001-409) ──────────────────
// The bookshop is created before its CFDI arrive, like the cleaner. In the
// XML its name travels as character references (&#237; is í), so the accents
// the binary prints were decoded by the parser, not copied from this file.
const BOOKSHOP_RFC = 'LEB060101AB1';
const BOOKSHOP_NAME = 'Librería y Editorial del Bajío SA de CV';
// The hotel and the individual keep the issuers of their fixtures.
const HOTEL_RFC = 'HOS060101AB1';
const HOTEL_NAME = 'Hotel Sintetico SA de CV';
const FEES_RFC = 'GOMJ800101HA5';
const FEES_NAME = 'Julian Gomez Martinez';
const ZERO_RATE_UUID = '5A1E0409-1203-4C0A-9D2E-000000000123';
const EXEMPT_UUID = '5A1E0409-1204-4C0A-9D2E-000000000124';
const LODGING_UUID = '5A1E0409-1209-4C0A-9D2E-000000004001';
const FEES_UUID = '5A1E0409-1216-4C0A-9D2E-000000000056';
/** The leaf the lodging tax is posted to, created in step 2·198. */
const LODGING_TAX_ACCOUNT = '6150';
/** A CFDI of the bookshop with one concept and one IVA transfer, at 0 % or exempt. */
const bookshopCfdi = (o: { date: string; uuid: string; invoiceNumber: string; amount: string; exempt: boolean }): string => {
  const transfer = o.exempt
    ? `<cfdi:Traslado Base="${o.amount}" Impuesto="002" TipoFactor="Exento"/>`
    : `<cfdi:Traslado Base="${o.amount}" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.000000" Importe="0.00"/>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<cfdi:Comprobante xmlns:cfdi="http://www.sat.gob.mx/cfd/4" xmlns:tfd="http://www.sat.gob.mx/TimbreFiscalDigital"
  Version="4.0" Folio="${o.invoiceNumber}" Fecha="${o.date}T10:00:00" FormaPago="03" MetodoPago="PUE"
  TipoDeComprobante="I" Moneda="MXN" SubTotal="${o.amount}" Total="${o.amount}" LugarExpedicion="37000">
  <cfdi:Emisor Rfc="${BOOKSHOP_RFC}" Nombre="${BOOKSHOP_NAME.replace(/í/g, '&#237;')}" RegimenFiscal="601"/>
  <cfdi:Receptor Rfc="${COMPANY_RFC}" Nombre="${COMPANY_NAME}" UsoCFDI="G03"
    DomicilioFiscalReceptor="01000" RegimenFiscalReceptor="601"/>
  <cfdi:Conceptos>
    <cfdi:Concepto ClaveProdServ="55101500" ClaveUnidad="H87" Descripcion="Publicaciones" Cantidad="1"
      ValorUnitario="${o.amount}" Importe="${o.amount}" ObjetoImp="02">
      <cfdi:Impuestos><cfdi:Traslados>${transfer}</cfdi:Traslados></cfdi:Impuestos>
    </cfdi:Concepto>
  </cfdi:Conceptos>
  <cfdi:Impuestos${o.exempt ? '' : ' TotalImpuestosTrasladados="0.00"'}><cfdi:Traslados>${transfer}</cfdi:Traslados></cfdi:Impuestos>
  <cfdi:Complemento>
    <tfd:TimbreFiscalDigital Version="1.1" UUID="${o.uuid}" FechaTimbrado="${o.date}T10:05:00"
      RfcProvCertif="SAT970701NN3" SelloCFD="x" NoCertificadoSAT="30001000000500000001" SelloSAT="y"/>
  </cfdi:Complemento>
</cfdi:Comprobante>`;
};

// ── THE SAT CENSUS OF DECEMBER (MNE-001-410) ───────────────────────────
// Two more received CFDI, neither of them in the books. A gardener's arrives
// on 12-29 and is left in the inbox, uncoded: fetched, not posted. A phone
// company's exists only in the SAT's list: the firm never got its XML. Their
// issuers are in no catalog, and no rule names them.
const GARDENER_RFC = 'JAR060101AB1';
const GARDENER_NAME = 'Jardineria Ornamental de Occidente SC';
const PHONE_COMPANY_RFC = 'TEL060101AB1';
const UNPOSTED_UUID = '5A1E0410-1229-4C0A-9D2E-000000007741';
const UNFETCHED_UUID = '5A1E0410-1230-4C0A-9D2E-000000000310';
// What the SAT lists as received by the company in December, a row per CFDI,
// each written by hand from its document: the date, the total and the type
// (I an invoice, P a payment receipt, whose total is 0).
const CENSUS_RECEIVED = [
  // Uuid, RfcEmisor, NombreEmisor, date of FechaEmision, Monto, EfectoComprobante
  [ZERO_RATE_UUID, BOOKSHOP_RFC, BOOKSHOP_NAME, '2025-12-03', '1200.00', 'I'],
  [EXEMPT_UUID, BOOKSHOP_RFC, BOOKSHOP_NAME, '2025-12-04', '450.00', 'I'],
  [LODGING_UUID, HOTEL_RFC, HOTEL_NAME, '2025-12-09', '1190.00', 'I'],
  [PPD_UUID, CONSULTANT_RFC, CONSULTANT_NAME, '2025-12-10', '9280.00', 'I'],
  [CLEANER_PUE_UUIDS[0], CLEANER_RFC, CLEANER_NAME, '2025-12-12', '1160.00', 'I'],
  [FEES_UUID, FEES_RFC, FEES_NAME, '2025-12-16', '9533.33', 'I'],
  [CLEANER_PUE_UUIDS[1], CLEANER_RFC, CLEANER_NAME, '2025-12-19', '1160.00', 'I'],
  [REP_UUID, CONSULTANT_RFC, CONSULTANT_NAME, '2025-12-22', '0', 'P'],
  [UNPOSTED_UUID, GARDENER_RFC, GARDENER_NAME, '2025-12-29', '1160.00', 'I'],
  [UNFETCHED_UUID, PHONE_COMPANY_RFC, 'Telefonia Sintetica SA de CV', '2025-12-30', '580.00', 'I'],
] as const;
// The metadata file of the SAT's bulk download: `~` between fields, CRLF
// between records, Estatus 1 for a CFDI in force (the contract is in
// src/services/sat-census/census.ts).
const CENSUS_METADATA = [
  'Uuid~RfcEmisor~NombreEmisor~RfcReceptor~NombreReceptor~RfcPac~FechaEmision~FechaCertificacionSat~Monto~EfectoComprobante~Estatus~FechaCancelacion',
  ...CENSUS_RECEIVED.map(([uuid, rfc, name, date, amount, type]) =>
    `${uuid}~${rfc}~${name}~${COMPANY_RFC}~${COMPANY_NAME}~SAT970701NN3~${date} 10:00:00~${date} 10:05:00~${amount}~${type}~1~`),
].join('\r\n');

// ── THE BANK STATEMENT OF DECEMBER (MNE-001-412) ───────────────────────
const BANK_ACCOUNT = 'BBVA Operativa MXN';
// What the bank saw in December, a row per movement, each written by hand
// from the document that caused it, on that document's date. The last two
// are the bank's own: the account fee and its IVA, which no document of the
// month announces and the books do not hold yet.
const STATEMENT_MOVEMENTS = [
  // day, DESCRIPCIÓN, CARGO, ABONO
  ['01', 'SPEI ENVIADO EQUIPO DE COMPUTO', '36000.00', ''],
  ['03', 'SPEI ENVIADO LIBRERIA Y EDITORIAL DEL BAJIO', '1200.00', ''],
  ['04', 'SPEI ENVIADO LIBRERIA Y EDITORIAL DEL BAJIO', '450.00', ''],
  ['09', 'SPEI ENVIADO HOTEL SINTETICO', '1190.00', ''],
  ['10', 'SPEI RECIBIDO CLIENTE SINTETICO', '', '1160.00'],
  ['11', 'SPEI RECIBIDO GRUPO MAYORISTA DEL NORTE', '', '9280.00'],
  ['12', 'SPEI ENVIADO LIMPIEZA INTEGRAL MODERNA', '1160.00', ''],
  ['15', 'SPEI RECIBIDO CLIENTE SINTETICO', '', '5800.00'],
  ['16', 'SPEI ENVIADO JULIAN GOMEZ MARTINEZ', '9533.33', ''],
  ['19', 'SPEI ENVIADO LIMPIEZA INTEGRAL MODERNA', '1160.00', ''],
  ['20', 'SPEI ENVIADO PROVEEDOR SINTETICO', '5800.00', ''],
  ['22', 'SPEI ENVIADO CONSULTORES ASOCIADOS DEL PACIFICO', '9280.00', ''],
  ['31', 'COMISIÓN POR MANEJO DE CUENTA', '300.00', ''],
  ['31', 'IVA DE COMISIÓN', '48.00', ''],
] as const;
/**
 * The export of the bank's site (profile bbva-mx): a letterhead, the header
 * and the movements from day `from` on, in Latin-1 as the bank writes it. It
 * has no SALDO column: the file carries no balance at all. Nor a REFERENCIA:
 * a movement has no id of the bank's, so a repeated one is known by its
 * content alone, which is what `bank_statement_overlap` rules on. (With an
 * id, the importer skips the repeated row by itself and names it.)
 */
const statementCsv = (from: string): Buffer => Buffer.from([
  'BBVA MEXICO - MOVIMIENTOS DE LA CUENTA',
  'Cuenta: ****1111',
  '',
  'FECHA,DESCRIPCIÓN,CARGO,ABONO',
  ...STATEMENT_MOVEMENTS.filter(([day]) => day >= from)
    .map(([day, description, charge, credit]) => `${day}/12/2025,${description},${charge},${credit}`),
].join('\n'), 'latin1');
// By hand. The bank's December is the books' December on 1111 plus its fee:
//   credited   1,160 + 9,280 + 5,800                            = 16,240.00
//   charged    36,000 + 1,200 + 450 + 1,190 + 1,160 + 9,533.33
//              + 1,160 + 5,800 + 9,280 = 65,773.33, and 300 + 48 = 66,121.33
// From the 100,000.00 of 11-30: 100,000 + 16,240 − 66,121.33 = 50,118.67, the
// balance the printed statement closes with. Until the reconciliation posts
// the fee and its IVA, the books stand 348.00 above it, at 50,466.67.
const BANK_BASELINE = '100000.00'; // 1111 on 2025-11-30: the opening, untouched until December
const STATEMENT_CLOSING = '50118.67';
const BOOKS_BEFORE_FEE = '50466.67'; // 100,000 + 16,240 − 65,773.33: 1111 before the session is posted
const BANK_FEE = '300.00';
const BANK_FEE_IVA = '48.00'; // 16 % of the fee
/** The December statement and its session, as steps 4·231 and 4·232 leave them. */
let statementId = '';

// ── THE TRACE OF EACH TRANSFER (MNE-001-098) ───────────────────────────
// Every movement of the statement but the bank's own is a SPEI, and a SPEI
// leaves a receipt (the CEP of Banxico) with both accounts and both banks on
// it. Nobody typed them when the money moved: `payment create` and `receipt
// record` ran with no --bank, and the bank account itself was created in step
// 4 with neither its CLABE nor its c_Banco code. These are the receipts the
// firm keeps, written by hand; each CLABE's first three digits are its bank in
// c_Banco and its last one the check digit (weights 3, 7, 1).
const OUR_CLABE = '012180000000001111'; // BBVA (012): the ****1111 the statement prints
const OUR_BANK_CODE = '012';
/**
 * Each payment of December, by its number: the series is the year's, drawn in
 * the order the steps above registered them (the consultant's REP in 2·195
 * first, Proveedor Sintetico's bill in section 3 last; the issued REP of 2·194,
 * the receipt of section 3 and the advance). The other side's account and bank,
 * the date and the amount, as the CEP shows them.
 */
/**
 * MNE-001-595 · the computers of 12-01, typed as an entry, went out by SPEI to
 * a synthetic vendor of computer equipment: its CLABE (Santander, 014, with
 * its check digit), its name and RFC, as the CEP shows them.
 */
const COMPUTERS = { date: '2025-12-01', name: 'Equipos Sinteticos SA de CV', rfc: 'ESI010101AB1', clabe: '014180000000002228', bank: '014' } as const;

const TRANSFERS = [
  { payment: 'VPMT-2025-00001', date: '2025-12-22', amount: '9280.00', name: CONSULTANT_NAME, rfc: CONSULTANT_RFC, clabe: '044180002000022014', bank: '044' },
  { payment: 'VPMT-2025-00002', date: '2025-12-12', amount: '1160.00', name: CLEANER_NAME, rfc: CLEANER_RFC, clabe: '002180002000012011', bank: '002' },
  { payment: 'VPMT-2025-00003', date: '2025-12-19', amount: '1160.00', name: CLEANER_NAME, rfc: CLEANER_RFC, clabe: '002180002000012011', bank: '002' },
  { payment: 'VPMT-2025-00004', date: '2025-12-03', amount: '1200.00', name: BOOKSHOP_NAME, rfc: BOOKSHOP_RFC, clabe: '014370002000003019', bank: '014' },
  { payment: 'VPMT-2025-00005', date: '2025-12-04', amount: '450.00', name: BOOKSHOP_NAME, rfc: BOOKSHOP_RFC, clabe: '014370002000003019', bank: '014' },
  { payment: 'VPMT-2025-00006', date: '2025-12-09', amount: '1190.00', name: HOTEL_NAME, rfc: HOTEL_RFC, clabe: '072320002000009018', bank: '072' },
  { payment: 'VPMT-2025-00007', date: '2025-12-16', amount: '9533.33', name: FEES_NAME, rfc: FEES_RFC, clabe: '137180002000016018', bank: '137' },
  { payment: 'VPMT-2025-00008', date: '2025-12-20', amount: '5800.00', name: 'Proveedor Sintetico SA de CV', rfc: VENDOR_RFC, clabe: '021180002000020013', bank: '021' },
  { payment: 'PMT-2025-00001', date: '2025-12-11', amount: '9280.00', name: WHOLESALER_NAME, rfc: WHOLESALER_RFC, clabe: '072580003000011010', bank: '072' },
  { payment: 'PMT-2025-00002', date: '2025-12-15', amount: '5800.00', name: 'Cliente Sintetico SA de CV', rfc: CUSTOMER_RFC, clabe: '002180003000010012', bank: '002' },
  { payment: 'PMT-2025-00003', date: '2025-12-10', amount: '1160.00', name: 'Cliente Sintetico SA de CV', rfc: CUSTOMER_RFC, clabe: '002180003000010012', bank: '002' },
] as const;

// ── THE MONTH, BY HAND ──────────────────────────────────────────────────
//   12-01 computers      1220 Dr 36,000.00 / 1111 Cr 36,000.00
//   12-02 issued PPD     1120 Dr 9,280.00 / 4100 Cr 8,000.00, 2125 Cr 1,280.00
//                        (the wholesaler's sale on credit: its IVA is caused
//                        when it is collected, LIVA art. 1-B, so it waits in 2125)
//   12-03 received 0 %   6100 Dr 1,200.00 / 2110 Cr 1,200.00, and paid that day:
//                        2110 Dr 1,200.00 / bank Cr 1,200.00 (the bookshop's own
//                        edition, LIVA art. 2-A fr. I i: a rate of 0 %, no IVA line)
//   12-04 received exempt 6100 Dr 450.00 / 2110 Cr 450.00, and paid that day
//                        (magazines it resells, LIVA art. 9 fr. III: no IVA at all)
//   12-05 invoice        1120 Dr 11,600.00 / 4100 Cr 10,000.00, 2120 Cr 1,600.00
//                        (16 % of 10,000; typed with --payment-method PUE)
//   12-08 bill           6100 Dr 5,000.00, 1135 Dr 800.00 / 2110 Cr 5,800.00
//                        (no MetodoPago on a typed bill → PPD, IVA parked in 1135)
//   12-09 lodging        6100 Dr 1,000.00, 6150 Dr 30.00, 1135 Dr 160.00 / 2110 Cr
//                        1,190.00, and paid that day, which moves 1135 → 1130:
//                        160.00. The 3 % ISH on the 1,000 is a cost, not a
//                        creditable tax, in a leaf of its own
//   12-10 advance        bank Dr 1,160.00 / 2150 Cr 1,000.00, 2120 Cr 160.00: a
//                        customer advance with no invoice causes its IVA the
//                        day it is collected (LIVA art. 1-B); 1,160 / 1.16
//   12-10 received PPD   6100 Dr 8,000.00, 1135 Dr 1,280.00 / 2110 Cr 9,280.00
//                        (the consultant's CFDI: PPD, so its IVA waits in 1135)
//   12-11 issued REP     bank Dr 9,280.00 / 1120 Cr 9,280.00, and the IVA now
//                        collected moves 2125 → 2120: 1,280.00, in the same entry
//   12-12 received PUE   6100 Dr 1,000.00, 1135 Dr 160.00 / 2110 Cr 1,160.00, and
//                        paid that day: 2110 Dr 1,160.00 / bank Cr 1,160.00, and
//                        the paid IVA moves 1135 → 1130: 160.00 (MNE-001-492: PUE
//                        is the issuer's label, the IVA is credited once paid)
//   12-15 receipt        bank Dr 5,800.00 / 1120 Cr 5,800.00 (half the invoice)
//   12-16 fees           6100 Dr 10,000.00, 1135 Dr 1,600.00 / 2141 Cr 1,000.00,
//                        2142 Cr 1,066.67, 2110 Cr 9,533.33: an individual's fees,
//                        so the company withholds 10 % of ISR (LISR art. 106) and
//                        two thirds of the 1,600 of IVA (LIVA art. 1-A fr. II a;
//                        RLIVA art. 3), and that day pays the net alone:
//                        2110 Dr 9,533.33 / bank Cr 9,533.33, which moves the
//                        whole 1,600.00 1135 → 1130, and the 1,066.67 of it that was
//                        withheld 1130 → 1137, until its remittance (LIVA art. 5o. fr.
//                        IV; MNE-001-909)
//   12-18 credit note    4400 Dr 1,000.00, 2120 Dr 160.00 / 1120 Cr 1,160.00
//   12-19 received PUE   the same as on 12-12: the cleaner's second CFDI
//   12-20 payment        2110 Dr 5,800.00 / bank Cr 5,800.00,
//                        and the paid IVA moves 1135 → 1130: 800.00
//   12-22 REP            2110 Dr 9,280.00 / bank Cr 9,280.00, and the PPD's
//                        paid IVA moves 1135 → 1130: 1,280.00 (LIVA art. 5 fr. III)
//   12-22 advance's sale 1120 Dr 5,800.00 / 4100 Cr 5,000.00, 2120 Cr 800.00
//                        (the sale the advance was for, INV-2025-00003; typed, so PUE)
//   12-22 its advance    2150 Dr 1,000.00, 2120 Dr 160.00 / 1120 Cr 1,160.00: the
//                        advance of 12-10 applied to it. Its IVA was caused when
//                        collected, so applying it cancels that IVA instead of
//                        causing it twice (the egreso of TipoRelacion 07,
//                        Apéndice 6 procedure A; MNE-001-422)
//   12-28 stray entry    1120 Dr 2,000.00 / 4100 Cr 2,000.00: a sale typed as a
//                        journal entry, with no invoice behind it, so 1120 holds
//                        2,000 that the receivables subledger does not
//   12-31 its reversal   4100 Dr 2,000.00 / 1120 Cr 2,000.00: the mirror, dated
//                        inside December, so both wash out within the month
//   12-31 bank fee       6310 Dr 300.00 / 1111 Cr 300.00, and its IVA, 1130 Dr 48.00
//                        / 1111 Cr 48.00: one entry each, posted by the bank
//                        reconciliation. The bank took both when it charged
//                        them, so the IVA is paid and goes straight to 1130.
//                        Reopening the session mirrors both entries on 12-31
//                        and the second post books them again: three times
//                        348.00 of debits for one fee
//   12-31 depreciation   6140 Dr 900.00 / 1290 Cr 900.00, posted by the close:
//                        computer class, 30 % LISR maximum → 40-month book
//                        life; whole-month convention, so 36,000 / 40
// Debits of December: 36,000 + 11,600 + 5,800 + 5,800 + 1,160 + 5,800 + 800
// + 900 + 1,160 (the advance) + 5,800 + 1,160 (its invoice, and its application)
// = 75,980 typed, and 9,280 + 2 × 1,160 + 2 × (1,160 + 160) + (9,280 + 1,280)
// = 24,800 received by slice 3, and the edge cases: 2 × 1,200 + 2 × 450
// + 1,190 + (1,190 + 160) + (11,600 + 9,533.33 + 1,600 + 1,066.67) = 29,640.00 (each
// PUE's payment releases its IVA, MNE-001-492), and the stray entry and its
// mirror, which move no balance but are debits all the same: 2 × 2,000
// = 4,000, and the bank fee with its IVA, posted, mirrored and posted again:
// 3 × 348 = 1,044, and the issued PPD and its REP: 9,280 + (9,280 + 1,280)
// = 19,840. In all 155,304.00. The dossier seals the trial balance as of
// 12-31, so it counts the opening of 01-01 too: 107,800 + 155,304.00.
const SEALED_DEBITS = '263104.00';
const ENDING = {
  // 100,000 opening − 36,000 − 5,800 + 5,800 − 9,280 (REP) − 1,160 − 1,160 (the PUE)
  // − 1,200 − 450 (the bookshop) − 1,190 (the hotel) − 9,533.33 (the fees, net)
  // + 1,160 (the customer advance) + 9,280 (the issued REP) (see MNE-001-039 in
  // step 4) − 300 − 48 (the bank fee and its IVA): the balance the statement closes with
  '1111': STATEMENT_CLOSING,
  // 3,480 opening + 11,600 − 5,800 − 1,160 + 5,800 − 1,160 (the advance's sale, less the advance applied to it)
  // (+ 9,280 − 9,280, the issued PPD and its REP, and + 2,000 − 2,000, the stray entry and its mirror)
  '1120': '12760.00',
  // the IVA paid in December: 800 + 1,280 (the REP's) + 160 + 160 (the PUE) + 160 (the hotel) + 1,600 (the fees)
  // + 48 (the bank fee's) − 1,066.67 (the part of the fees' that was withheld)
  '1130': '3141.33',
  '1135': '320.00', // the opening's; all December parked (the PPD's, the PUE's) moved to 1130 when paid
  '1137': '1066.67', // the IVA withheld from the fees, creditable after its remittance
  '1220': '36000.00',
  '1290': '-900.00', // accumulated depreciation, credit balance
  '1320': '4000.00', // the deposit, untouched since the opening
  '2110': '-2320.00', // the opening bill: every December bill was paid within the month
  // −1,600 − 160 (the advance's IVA, caused on 12-10) + 160 (the credit note) − 1,280 (the issued PPD's,
  // collected) − 800 (the advance's sale) + 160 (the advance's IVA, cancelled when applied): credit
  // balance. 2150 ends at 0, so --exclude-zero drops it.
  '2120': '-3520.00',
  '2141': '-1000.00', // the ISR withheld from the fees, owed to the SAT
  '2142': '-1066.67', // the IVA withheld from the fees, owed to the SAT
  '2125': '-480.00', // the opening invoice's IVA, still uncollected; the issued PPD's came and went
  '3100': '-100000.00',
  '3200': '-5000.00', // the 2024 result, untouched since the opening
  // 8,000 (the issued PPD) + 10,000 (the typed invoice) + 5,000 (the advance's sale); the stray
  // 2,000 was credited on 12-28 and debited back on 12-31
  '4100': '-23000.00',
  '4400': '1000.00',
  // 5,000 typed + 8,000 (PPD) + 1,000 + 1,000 (the PUE) + 1,200 + 450 (the bookshop)
  // + 1,000 (the hotel) + 10,000 (the fees)
  '6100': '27650.00',
  '6140': '900.00',
  '6310': BANK_FEE, // posted twice and mirrored once: 600 of debits, 300 of credits
  [LODGING_TAX_ACCOUNT]: '30.00', // the ISH of the hotel night
} as const;
const NET_SALES = '22000.00'; // 8,000 + 10,000 + 5,000 − 1,000 returned
const NET_INCOME = '-6880.00'; // 22,000 − 27,650 − 30 − 900 − 300 (the bank fee)
const TOTAL_ASSETS = '106506.67'; // 50,118.67 + 12,760 + 4,208 + 320 + 36,000 − 900 + 4,000
const TOTAL_LIABILITIES = '8386.67'; // 2,320 + 3,520 + 480 + 1,000 + 1,066.67; the advance's 2150 is back at 0
const TOTAL_EQUITY = '98120.00'; // 100,000 + 5,000 − 6,880; and 106,506.67 = 8,386.67 + 98,120
// Indirect method: −6,880 + 900 (depreciation, no cash) − 9,280 (AR up)
// − 4,208 (IVA credit up) + 3,520 (IVA payable up) + 2,066.67 (withholdings
// owed) = −13,881.33; the advance came and went through 2150 within the
// month, and its cash is inside the AR it settled. That is the 9,280
// + 5,800 + 1,160 received minus the 5,800 + 9,280 + 1,160 + 1,160 + 1,200
// + 450 + 1,190 + 9,533.33 + 300 + 48 paid. 1135, 2110 and 2125 end December
// where they began it.
const OPERATING_CASH = '-13881.33';
const INVESTING_CASH = '-36000.00'; // the computers
const FINANCING_CASH = '0.00'; // the capital came in with the opening, in January

// The firm's handle, its owner's login and that login's password: synthetic,
// and fresh on every run, so none of them can name a real account.
const suffix = uuidv4().replace(/-/g, '').slice(0, 12);
const userEmail = `month-${suffix}@example.test`;
const password = `month-${uuidv4()}`;
let tenantId = '';
let entityId = '';
/** The opening's entry number, as `opening-balance import --json` printed it. */
let openingEntry = '';
let workDir: string;

/**
 * The variables that hand the child a model provider by name: the three of
 * MNE-001-406's acceptance, and the credential each built-in profile names
 * (`api_key_env`), read from the profiles so that a provider added there is
 * kept out the day it lands. `childEnv` blanks them. A provider declared in a
 * mnemosine.config.json names its own variables, so the first test catches
 * that file instead.
 */
const PROVIDER_ENV = [
  ...new Set([
    'MNEMOSINE_PROVIDER',
    'ANTHROPIC_API_KEY',
    'OPENAI_API_KEY',
    ...Object.values(BUILTIN_PROFILES).flatMap((p) => (p.api_key_env ? [p.api_key_env] : [])),
  ]),
];

interface Run {
  status: number | null;
  out: string;
  err: string;
}

/**
 * The context flags of one call, typed the way an accountant types them:
 *   'entity'  `-t <firm> -u <user>`, and `-e <entity>` once it exists (the default);
 *   'ingest'  the same with the root's `-T`: `ingest` declares -e and -u, but no -t;
 *   'tenant'  `-t <firm>` alone, for the leaves that declare nothing else (`user create`);
 *   'none'    no flags, for what acts on the installation (`tenant create`, `backup`).
 */
type Scope = 'entity' | 'ingest' | 'tenant' | 'none';

function contextOf(scope: Scope): string[] {
  if (scope === 'none') return [];
  if (scope === 'tenant') return ['-t', tenantId];
  return [scope === 'ingest' ? '-T' : '-t', tenantId, '-u', userEmail, ...(entityId ? ['-e', entityId] : [])];
}

/**
 * The child's environment: the suite's own, plus `extra` for this call, and
 * then none of the variables that hand it a model provider, whatever the shell
 * or a .env of whoever runs the suite holds. PROVIDER_ENV goes, and so does
 * every ANTHROPIC_* variable: with no key, the Anthropic SDK of the default
 * profile authenticates on its own from them (auth token, profile, workload
 * identity: see node_modules/@anthropic-ai/sdk/core/credentials.js) and from
 * the profiles under XDG_CONFIG_HOME, which therefore points inside the
 * throwaway HOME too.
 *
 * NOTE: blanked, not deleted. dotenv does not override a variable that is set
 * unless DOTENV_OVERRIDE (or DOTENV_CONFIG_OVERRIDE) asks it to, so those two
 * are blanked as well, and an empty key keeps the child's own .env from
 * bringing it back.
 */
function childEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    // HOME points at a throwaway directory so no pinned entity, saved setting
    // or login of whoever runs the suite can leak into the month.
    HOME: workDir,
    XDG_CONFIG_HOME: path.join(workDir, '.config'),
    NO_COLOR: '1',
    // `ingest` would ask the SAT about synthetic UUIDs; unvalidated, a CFDI only warns.
    SAT_STATUS_MODE: 'off',
    MNEMOSINE_LOCALE: 'en-US',
    ...extra,
  };
  for (const name of Object.keys(env)) if (name.startsWith('ANTHROPIC_')) env[name] = '';
  for (const name of PROVIDER_ENV) env[name] = '';
  // dotenv reads its options from the environment too, DOTENV_OVERRIDE first
  // and DOTENV_CONFIG_OVERRIDE after it, and '' reads as false.
  for (const name of ['DOTENV_OVERRIDE', 'DOTENV_CONFIG_OVERRIDE']) env[name] = '';
  return env;
}

/** The binary, as typed: `args`, then the flags of `scope`, with `extra` in its environment. */
function mnemosine(args: string[], scope: Scope = 'entity', extra: Record<string, string> = {}): Run {
  const r = spawnSync('npx', ['tsx', CLI, ...args, ...contextOf(scope)], {
    cwd: ROOT,
    encoding: 'utf-8',
    timeout: 120_000,
    env: childEnv(extra),
  });
  return { status: r.status, out: r.stdout ?? '', err: r.stderr ?? '' };
}

/** Runs and demands exit 0, printing everything the CLI said when it is not. */
function ok(args: string[], scope: Scope = 'entity', extra: Record<string, string> = {}): Run {
  const r = mnemosine(args, scope, extra);
  expect(r.status, `mnemosine ${args.join(' ')}\n${r.out}\n${r.err}`).toBe(0);
  return r;
}

/** The `--json` document. Log lines may share stdout, so cut the JSON out. */
function rowsOf<T>(r: Run): T[] {
  const start = r.out.indexOf('{\n');
  const end = r.out.lastIndexOf('\n}');
  expect(start, `no JSON document in:\n${r.out}`).toBeGreaterThanOrEqual(0);
  return (JSON.parse(r.out.slice(start, end + 2)) as { rows: T[] }).rows;
}

/**
 * The error envelope a failing leaf writes under `--json` (MNE-001-698): one
 * line of JSON, the last line of stderr. Warnings and notices come before it.
 */
interface ErrorEnvelope { schema: string; exit_code: number; key: string | null; params: Record<string, unknown>; message: string; remedy: string | null }
function errorOf(r: Run): ErrorEnvelope {
  const last = r.err.trimEnd().split('\n').pop() ?? '';
  const envelope = JSON.parse(last) as ErrorEnvelope;
  expect(envelope.schema).toBe('mnemosine.error/1');
  expect(envelope.exit_code).toBe(r.status);
  return envelope;
}

/** The ISR section of a working paper. Its `--json` is the whole paper, not `{ rows }`; cut out as `rowsOf` does. */
interface IsrPaper {
  blockedBy: string[];
  resultCents: string | null;
  resultWhole: string | null;
  lines: { key: string; cents: string; whole: string; source: { ref?: string; accounts: string[]; entries: { entryDate: string; net: string }[] } }[];
  inputs: Record<string, Record<string, unknown>>;
  /** The paper publishes its findings' keys in Spanish; they are read as printed, never renamed. */
  findings: Record<string, string>[];
}
/** The first section of a working paper asked for one form. */
function sectionOf<T>(r: Run): T {
  return (JSON.parse(r.out.slice(r.out.indexOf('{\n'), r.out.lastIndexOf('\n}') + 2)) as { sections: T[] }).sections[0];
}
const isrPaperOf = (r: Run): IsrPaper => sectionOf<IsrPaper>(r);
/** The IVA section: the ISR one's shape, and its lines trace the documents behind them. */
interface IvaPaper extends Omit<IsrPaper, 'lines'> {
  lines: {
    key: string; cents: string; whole: string;
    source: { documents?: { documentNumber: string; documentKind: string; amount: string; entries: { entryDate: string; net: string }[] }[] };
  }[];
}
/** The rows of an Anexo 24 file, keyed by NumCta: the attributes of each `<element>` as written. */
function anexo24Rows(xml: string, element: string): Record<string, Record<string, string>> {
  const rows: Record<string, Record<string, string>> = {};
  for (const [, attributes] of xml.matchAll(new RegExp(`<${element} ([^>]*?)/?>`, 'g'))) {
    const row = Object.fromEntries([...attributes.matchAll(/(\w+)="([^"]*)"/g)].map(([, k, v]) => [k, v]));
    rows[row.NumCta] = row;
  }
  return rows;
}

const money = (v: string | undefined): string => new Decimal(v ?? 'NaN').toFixed(2);

/** December's movement (`net_change`) of each account in `codes`; 0.00 for one that did not move. */
function decemberMoves(codes: string[]): Record<string, string> {
  const tb = rowsOf<{ account_code: string; net_change: string }>(
    ok(['report', 'trial-balance', 'show', '--period', '2025-12', '--json'])
  );
  return Object.fromEntries(codes.map((c) => [c, money(tb.find((r) => r.account_code === c)?.net_change ?? '0')]));
}

/**
 * A received CFDI of tests/fixtures/cfdi, rewritten by string replacement:
 * the issuer, if given (else the fixture keeps its own), this company as
 * receiver (the fixtures' Rfc, Nombre and 06600), the date, the UUID and, if
 * given, the `Folio`. Written to the run's directory.
 */
function receivedCfdi(
  fixture: string,
  o: { file: string; rfc?: string; name?: string; date: string; uuid: string; invoiceNumber?: string }
): string {
  let xml = fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', 'cfdi', fixture), 'utf-8')
    .replace('Rfc="SIN060101AB1" Nombre="Servicios Integrales SA"', o.rfc ? `Rfc="${o.rfc}" Nombre="${o.name}"` : '$&')
    .replace(/<cfdi:Receptor Rfc="[^"]+" Nombre="[^"]+"/, `<cfdi:Receptor Rfc="${COMPANY_RFC}" Nombre="${COMPANY_NAME}"`)
    .replace('DomicilioFiscalReceptor="06600"', 'DomicilioFiscalReceptor="01000"')
    .replace(/ Fecha="[^"]+"/, ` Fecha="${o.date}T10:00:00"`)
    .replace(/FechaTimbrado="[^"]+"/, `FechaTimbrado="${o.date}T10:05:00"`)
    .replace(/UUID="[^"]+"/, `UUID="${o.uuid}"`);
  if (o.invoiceNumber) xml = xml.replace(/ Folio="[^"]+"/, ` Folio="${o.invoiceNumber}"`);
  const file = path.join(workDir, o.file);
  fs.writeFileSync(file, xml);
  return file;
}

interface StatementRow {
  section: string;
  line: string;
  code: string;
  name: string;
  amount: string;
}
/** The bill number of each of the vendor's invoice numbers: `bill inbox run --json` carries it only in prose. */
function billNumbers(): Record<string, string> {
  return Object.fromEntries(
    rowsOf<{ vendor_invoice_number: string; bill_number: string }>(
      ok(['bill', 'list', '--all', '--fields', 'vendor_invoice_number,bill_number', '--json'])
    ).map((b) => [b.vendor_invoice_number, b.bill_number])
  );
}

/** A bill's own lines and the entry it posted, as `<account> Dr|Cr <amount>`, from one `bill show`. */
function billPosting(billNumber: string): { lines: Record<string, string>[]; entry: string[] } {
  type EntryLine = { account_code: string; debit_amount: string | null; credit_amount: string | null };
  const [bill] = rowsOf<{ lines: Record<string, string>[]; journal_entry: { lines: EntryLine[] } }>(
    ok(['bill', 'show', billNumber, '--journal', '--json'])
  );
  const side = (l: EntryLine): string =>
    new Decimal(l.debit_amount ?? 0).isZero() ? `Cr ${money(l.credit_amount ?? '0')}` : `Dr ${money(l.debit_amount ?? '0')}`;
  return { lines: bill.lines, entry: bill.journal_entry.lines.map((l) => `${l.account_code} ${side(l)}`) };
}

/** Ingests one received CFDI whose vendor exists, codes it to 6100 by hand, posts it and returns its bill number. */
function postToExpense(file: string, invoiceNumber: string, total: string): string {
  expect(ok(['ingest', file, '-y'], 'ingest').out).toContain('1 left to code');
  const ready = rowsOf<{ id: string; document: string; total: string }>(
    ok(['bill', 'inbox', 'list', '--status', 'ready', '--fields', 'id,document,total', '--json'])
  );
  expect(ready.map((r) => `${r.document} ${money(r.total)}`)).toEqual([`${invoiceNumber} ${total}`]);
  ok(['bill', 'inbox', 'edit', ready[0].id, '--account', '6100']);
  ok(['bill', 'inbox', 'run', ready[0].id, '--yes']);
  return billNumbers()[invoiceNumber];
}

const lineOf = (rows: StatementRow[], pred: (r: StatementRow) => boolean): string =>
  money(rows.find(pred)?.amount);

beforeAll(() => {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mnemosine-mvp-month-'));
});

afterAll(() => {
  fs.rmSync(workDir, { recursive: true, force: true });
});

describe('MVP month end to end: December 2025 of a synthetic SME, through the CLI only', () => {
  it('runs with no model provider: no built-in provider credential, no MNEMOSINE_PROVIDER and no mnemosine.config.json reach the binary', () => {
    // A credential takes three roads into the child: the environment that runs
    // the suite, and the two .env files that one dotenv call loads, the
    // checkout's ./.env and the ~/.mnemosine/.env of the child's HOME
    // (src/config/env-file.ts). Both files go through the same override rule,
    // so the test poisons the environment and the HOME file, each naming
    // another provider (the default printed says which one leaked), and leaves
    // the checkout's .env, which belongs to whoever runs the suite, alone.
    // The poisoned names come from the profiles, not from PROVIDER_ENV, the
    // list under test: a name the helper forgets is still poisoned, and reads ✔.
    const keys = [
      ...new Set([
        'ANTHROPIC_API_KEY',
        'OPENAI_API_KEY',
        ...Object.values(BUILTIN_PROFILES).flatMap((p) => (p.api_key_env ? [p.api_key_env] : [])),
      ]),
    ];
    const inherited: Record<string, string> = {
      ...Object.fromEntries(keys.map((name) => [name, `leaked-${name}`])),
      MNEMOSINE_PROVIDER: 'ollama',
      ANTHROPIC_AUTH_TOKEN: 'leaked-token',
      XDG_CONFIG_HOME: '/nonexistent/leaked-config',
      DOTENV_OVERRIDE: 'true',
      DOTENV_CONFIG_OVERRIDE: 'true',
    };
    const saved = Object.fromEntries(Object.keys(inherited).map((name) => [name, process.env[name]]));
    const childDotenv = path.join(workDir, '.mnemosine', '.env');
    fs.mkdirSync(path.dirname(childDotenv), { recursive: true });
    fs.writeFileSync(
      childDotenv,
      [...keys.map((name) => `${name}=leaked-from-dotenv\n`), 'MNEMOSINE_PROVIDER=hermes\n'].join('')
    );
    Object.assign(process.env, inherited);
    try {
      const listed = ok(['providers'], 'none').out;
      for (const { api_key_env: key } of Object.values(BUILTIN_PROFILES)) {
        if (key) expect(listed, `${key} in:\n${listed}`).toContain(`✘ ${key} missing`);
      }
      expect(listed).not.toMatch(/^(ollama|hermes) ← default$/m);
      // A mnemosine.config.json can declare providers, keys and a default that
      // no blank reaches, so the child must load none: `providers` prints this
      // line only when it loads no config file.
      expect(listed, `the child loaded a mnemosine.config.json:\n${listed}`).toContain('Using built-in profiles.');
      // What `providers` cannot print: the Anthropic SDK's own credentials and
      // config directory, and a key that one call's environment tries to hand in.
      expect(childEnv().ANTHROPIC_AUTH_TOKEN).toBe('');
      expect(childEnv().XDG_CONFIG_HOME).toBe(path.join(workDir, '.config'));
      expect(childEnv({ OPENAI_API_KEY: 'leaked-by-a-call' }).OPENAI_API_KEY).toBe('');
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      fs.rmSync(childDotenv, { force: true });
    }
  }, STEP_TIMEOUT_MS);

  describe('1 · registration and migration', () => {
    it('creates the firm and its user without a TTY (tenant create, user create) — MNE-001-085, MNE-001-086', () => {
      const [firm] = rowsOf<{ tenantId: string; subdomain: string }>(
        ok(['tenant', 'create', 'Synthetic firm for the MVP month', '--subdomain', `mvp-${suffix}`, '--json'], 'none')
      );
      expect(firm.subdomain).toBe(`mvp-${suffix}`);
      tenantId = firm.tenantId;

      // The password travels in MNEMOSINE_USER_PASSWORD, never in argv, and
      // never comes back out.
      const created = ok(['user', 'create', '--email', userEmail, '--role', 'owner', '--json'], 'tenant', {
        MNEMOSINE_USER_PASSWORD: password,
      });
      expect(rowsOf<{ email: string; role: string; tenantId: string }>(created)[0])
        .toMatchObject({ email: userEmail, role: 'owner', tenantId });
      expect(created.out + created.err).not.toContain(password);
    }, STEP_TIMEOUT_MS);

    it('creates the entity with its seeded chart and the 2025 fiscal year', () => {
      const created = rowsOf<{ entityId: string; taxId: string }>(
        ok(['entity', 'create', COMPANY_NAME, '--tax-id', COMPANY_RFC,
          '--tax-regime', '601', '--tax-postal-code', '01000', '--json'])
      );
      expect(created[0].taxId).toBe(COMPANY_RFC);
      entityId = created[0].entityId;

      ok(['year', 'create', '2025']);
    }, STEP_TIMEOUT_MS);

    it('records regime 601 and the fiscal address of the persona moral — MNE-001-017', () => {
      // 601 is c_RegimenFiscal's general regime of a persona moral; 01000 is
      // the fiscal postal code typed at `entity create`.
      expect(rowsOf<Record<string, string>>(ok(['entity', 'show', '--json']))[0]).toMatchObject({
        id: entityId,
        tax_id: COMPANY_RFC,
        tax_regime: '601',
        tax_regime_name: 'General de Ley Personas Morales',
        tax_postal_code: '01000',
      });
    }, STEP_TIMEOUT_MS);

    it('reaches `ingest` with the root -T (the helper\'s ingest scope); its dry run writes nothing', () => {
      // `ingest` declares -e and -u but no -t, so the firm goes in the root's -T.
      // A fixture CFDI addressed to this company: --dry-run writes nothing and
      // calls no one, so no figure of the month moves.
      const xml = path.join(workDir, 'ingest-scope.xml');
      fs.writeFileSync(
        xml,
        fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', 'cfdi', 'factura-limpieza-1001.xml'), 'utf-8')
          .replace('Rfc="XAXX010101000"', `Rfc="${COMPANY_RFC}"`)
      );
      const dry = ok(['ingest', xml, '--dry-run'], 'ingest');
      expect(dry.out).toContain(`mnemosine ingest --dry-run · ${COMPANY_NAME} · 1 file(s)`);
      expect(dry.out).toContain('ingest-scope.xml  would_process · received');
      expect(dry.out).toContain('dry-run: nothing was written');
    }, STEP_TIMEOUT_MS);

    it('imports the chart from Anexo 24 XML: the dry run writes nothing, and --yes creates the one account the seeded chart lacks and leaves the CUFIN pair out — MNE-001-018, MNE-001-019, MNE-001-484', () => {
      const chart = path.join(workDir, 'catalogo-2024-12.xml');
      fs.writeFileSync(chart, CHART_XML);
      // The report publishes the service's keys, in Spanish: read as printed, never renamed.
      const [dry] = rowsOf<Record<string, unknown>>(ok(['chart', 'import', chart, '--dry-run', '--json']));
      // The pair is left out by doctrine, which is no defect: the plan is
      // still complete, so --yes needs no --partial.
      const memorandumOut: unknown[] = [
        expect.objectContaining({ code: '8100', motivo: 'cuentas_de_orden' }),
        expect.objectContaining({ code: '8200', motivo: 'cuentas_de_orden' }),
      ];
      expect(dry).toMatchObject({
        dryRun: true, escrito: false, creadas: [], completa: true, omitidas: memorandumOut,
        aCrear: [expect.objectContaining({ code: '1320' })],
      });
      const warned = (r: Record<string, unknown>): string[] => (r['findings'] as Record<string, string>[])
        .filter((x) => x['regla'] === 'IMP-CUENTAS-DE-ORDEN').map((x) => `${x['numCta']} ${x['severidad']}`);
      expect(warned(dry)).toEqual(['8100 aviso', '8200 aviso']);
      // The other fourteen are seeded accounts: named, and left as they are.
      expect(dry['yaExistian']).toHaveLength(14);

      // Only the dry run came before: had it written 1320, this run would list it as existing.
      const [applied] = rowsOf<Record<string, unknown>>(ok(['chart', 'import', chart, '--yes', '--json']));
      expect(applied).toMatchObject({ dryRun: false, escrito: true, creadas: ['1320'], omitidas: memorandumOut });
      expect(warned(applied)).toEqual(['8100 aviso', '8200 aviso']);
      expect(applied['yaExistian']).toHaveLength(14);

      // A second dry run reads the accounts back. Nothing is left to create,
      // 1320 is as the file describes it, and each seeded account still
      // differs from the file in the SAT grouping code alone, which the seed
      // never sets (the names and natures are the seed's): an import creates,
      // and never rewrites what was there.
      const [again] = rowsOf<Record<string, unknown>>(ok(['chart', 'import', chart, '--dry-run', '--json']));
      expect(again['aCrear']).toEqual([]);
      const found = (again['yaExistian'] as { code: string; divergencias: unknown[] }[])
        .map((m): [string, unknown[]] => [m.code, m.divergencias]);
      const expected = OPENING_2024.map(([code, , group]): [string, unknown[]] =>
        [code, code === '1320' ? [] : [{ campo: 'codigo_agrupador_sat', enElArchivo: group, enElSistema: '' }]]);
      expect(Object.fromEntries(found)).toEqual(Object.fromEntries(expected));
    }, STEP_TIMEOUT_MS);

    it('imports the open receivables and payables with the migration, and stops when they do not tie — MNE-001-022, MNE-001-023', () => {
      const trialBalance = path.join(workDir, 'balanza-2024-12.xml');
      fs.writeFileSync(trialBalance, TRIAL_BALANCE_XML);
      const subledger = (name: string, documents: object[]): string => {
        const file = path.join(workDir, name);
        fs.writeFileSync(file, JSON.stringify(documents));
        return file;
      };
      // The catalog of the same migration tells the load which rows are the
      // CUFIN pair; without it, 8100 and 8200 would block as unknown accounts.
      const load = (file: string): string[] => [
        'opening-balance', 'import', trialBalance, '--chart', path.join(workDir, 'catalogo-2024-12.xml'),
        '--subledger', file, '--yes', '--json',
      ];

      // The bill one peso short: 2,319.00 of documents against the 2,320.00
      // the trial balance declares on 2110. With --yes, only the refusal
      // keeps it from writing: exit 4. The report keeps the service's Spanish
      // keys, read as printed. Being the preview's report, it says
      // `escrito: false` by construction. What shows that nothing was written
      // is that the ledger is empty, and so are the open documents and their
      // parties, which the leaf also declares it writes.
      const short = OPEN_DOCUMENTS.map((d) => (d.cuenta === '2110' ? { ...d, importe: '2319.00' } : d));
      const refused = mnemosine(load(subledger('subledger-one-peso-short.json', short)));
      expect(refused.status, refused.out + refused.err).toBe(4);
      const [stopped] = rowsOf<Record<string, unknown>>(refused);
      expect(stopped).toMatchObject({ escrito: false, asiento: null });
      const untied = (stopped['findings'] as Record<string, string>[]).find((f) => f['regla'] === 'APE-DETALLE-NO-CUADRA');
      expect(untied).toMatchObject({ numCta: '2110', severidad: 'bloquea' });
      expect(untied?.['mensaje']).toContain('1.00 is missing');
      // The bill is the one reason: the pair is named, and blocks nothing.
      const blocking = (r: Record<string, unknown>): string[] => (r['findings'] as Record<string, string>[])
        .filter((f) => f['severidad'] === 'bloquea').map((f) => `${f['regla']} ${f['numCta']}`);
      expect(blocking(stopped)).toEqual(['APE-DETALLE-NO-CUADRA 2110']);
      expect(stopped['excluded']).toEqual(MEMORANDUM_EXCLUDED);
      expect(rowsOf(ok(['entry', 'list', '--all', '--json']))).toEqual([]);
      for (const leaf of ['invoice', 'customer', 'bill', 'vendor']) {
        expect(rowsOf(ok([leaf, 'list', '--all', '--json'])), `${leaf} list after the refusal`).toEqual([]);
      }

      const [loaded] = rowsOf<Record<string, unknown>>(ok(load(subledger('subledger.json', OPEN_DOCUMENTS))));
      expect(loaded).toMatchObject({ escrito: true, loadMode: 'post', fecha: '2025-01-01', arInvoices: 1, apBills: 1 });
      expect(money(loaded['totalDebe'] as string)).toBe(OPENING_DEBITS);
      expect(money(loaded['totalHaber'] as string)).toBe(OPENING_DEBITS);
      openingEntry = (loaded['asiento'] as { entry_number: string }).entry_number;
      // 107,800.00 is the opening without the pair: the pair got no line, and
      // each side is named with what the source declares, citing the doctrine.
      expect(loaded['excluded']).toEqual(MEMORANDUM_EXCLUDED);
      const named = (loaded['findings'] as Record<string, string>[]).filter((f) => f['regla'] === 'APE-MEMORANDUM-EXCLUDED');
      expect(named.map((f) => `${f['numCta']} ${f['severidad']}`)).toEqual(['8100 aviso', '8200 aviso']);
      for (const f of named) expect(f['mensaje']).toContain('docs/memorandum-accounts.md');

      // Each document is the invoice or bill it was, hanging from the opening
      // entry, which already carries its amount.
      const invoices = rowsOf<Record<string, string>>(ok(['invoice', 'list', '--json']));
      expect(invoices).toEqual([expect.objectContaining({
        invoice_number: 'A-2024-117', customer_name: 'Distribuidora del Bajio SA de CV', status: 'sent',
      })]);
      expect(money(invoices[0].amount_due)).toBe('3480.00');
      expect(rowsOf(ok(['invoice', 'show', 'A-2024-117', '--json']))[0]).toMatchObject({ journal_entry_number: openingEntry });
      const bills = rowsOf<Record<string, string>>(ok(['bill', 'list', '--json']));
      expect(bills).toHaveLength(1);
      // The BILL series of its own document year, so December's bills start at BILL-2025-00001.
      expect(bills[0].bill_number).toMatch(/^BILL-2024-\d{5}$/);
      expect(money(bills[0].amount_due)).toBe('2320.00');
      // 2,320 / 1.16 = 2,000 of base and 320 of IVA: the 320 the trial balance parks in 1135.
      const [bill] = rowsOf<Record<string, string>>(ok(['bill', 'show', bills[0].bill_number, '--journal', '--json']));
      expect(bill).toMatchObject({
        vendor_invoice_number: 'F-2024-881', status: 'approved', journal_entry: { entry_number: openingEntry },
      });
      expect(money(bill.subtotal)).toBe('2000.00');
      expect(money(bill.tax_amount)).toBe('320.00');

      // The vendor subledger against 2110 on the day of the opening. --strict
      // would exit 4 on any reconciling item, the opening entry included.
      expect(rowsOf(ok(['ap', 'reconcile', '--as-of', '2025-01-01', '--strict', '--json']))[0]).toMatchObject({
        subdiario: '2320.00', mayor: '2320.00', diferencia: '0.00', cuadra: true, partidas: [],
      });
    }, STEP_TIMEOUT_MS);

    it('the opening, posted on 2024-12-31 as the closing balance of a sealed 2024, is the only entry so far and ties to the peso; January to November are hard-closed in order — MNE-001-018, MNE-001-099, MNE-001-1216', () => {
      // Posted and not left as a draft: apertura_modo_de_carga posts by
      // default (MNE-001-099). No opening is typed in December any more.
      // MNE-001-1216: it is dated on the cutoff, in 2024, which the load
      // created sealed, so January 2025 begins with it.
      const entries = rowsOf<Record<string, string>>(ok(['entry', 'list', '--all', '--json']));
      expect(entries).toEqual([expect.objectContaining({
        entry_number: openingEntry, entry_date: '2024-12-31', status: 'posted', source_type: 'opening_balance',
      })]);
      expect(money(entries[0].total_debits)).toBe(OPENING_DEBITS);
      const sealed2024 = rowsOf<{ period_name: string; status: string }>(ok(['period', 'list', '--json']))
        .filter((p) => p.period_name.endsWith('2024'));
      expect(sealed2024).toHaveLength(13);
      expect(new Set(sealed2024.map((p) => p.status))).toEqual(new Set(['hard_close']));

      // The fifteen ledger accounts of the source, parents included, against
      // our ledger on 2025-01-01, rolled up the same way. The catalog names
      // the other two rows, the CUFIN pair: left out of the footing and named.
      const [check] = rowsOf<Record<string, unknown>>(
        ok(['opening-balance', 'check', path.join(workDir, 'balanza-2024-12.xml'),
          '--chart', path.join(workDir, 'catalogo-2024-12.xml'), '--json'])
      );
      expect(check).toMatchObject({
        asOf: '2025-01-01', comparison: { comparadas: 15, iguales: true, faltantes: [], excluded: MEMORANDUM_EXCLUDED },
      });

      // Each month is soft-closed, then hard-closed, oldest first. The hard
      // close carries its endings into the next month and no further, since
      // no later month is closed yet; November's carries the opening into
      // December.
      const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August',
        'September', 'October', 'November', 'December'];
      months.slice(0, 11).forEach((month, i) => {
        const period = `2025-${String(i + 1).padStart(2, '0')}`;
        expect(ok(['close', '--period', period, '--yes']).out).toContain(`✔ ${month} 2025 is now soft_close`);
        const sealed = ok(['close', '--period', period, '--hard', '--yes']).out;
        expect(sealed).toContain(`✔ ${month} 2025 is now hard_close`);
        expect(sealed).toMatch(new RegExp(`Beginning balances carried into: ${months[i + 1]} 2025$`, 'm'));
      });
      const periods = rowsOf<{ period_name: string; status: string }>(ok(['period', 'list', '--json']));
      expect(months.map((m) => periods.find((p) => p.period_name === `${m} 2025`)?.status))
        .toEqual([...Array<string>(11).fill('hard_close'), 'open']);
    }, STEP_TIMEOUT_MS);
  });

  describe('2 · CFDI to the ledger', () => {
    it('posts an issued PPD to receivables by hand, never as expense, and the issued REP settles it — MNE-001-025, MNE-001-028, MNE-001-418', () => {
      // The hand door refuses a receiver outside the customer catalog, so the
      // wholesaler is registered first, as a person would.
      ok(['customer', 'create', '--name', WHOLESALER_NAME, '--tax-id', WHOLESALER_RFC]);
      const ppd = path.join(workDir, 'issued-ppd-2025-12-02.xml');
      fs.writeFileSync(ppd, issuedPpdXml());

      // No model: the company issued it, so it is a sale left to post by
      // hand, and the binary names the command that does it.
      const ingested = ok(['ingest', ppd, '-y'], 'ingest').out;
      expect(ingested).toContain(`mnemosine cfdi post ${ISSUED_PPD_UUID}`);
      // MNE-001-025: never a bill. Its pre-registration waits in the inbox, as
      // every CFDI to code does, but `bill inbox run` would not post it.
      const bills = (): string[] =>
        rowsOf<{ bill_number: string }>(ok(['bill', 'list', '--all', '--json'])).map((b) => b.bill_number);
      expect(bills()).toEqual([expect.stringMatching(/^BILL-2024-\d{5}$/)]);
      const inbox = (): string[] =>
        rowsOf<{ date: string; total: string; status: string }>(ok(['bill', 'inbox', 'list', '--json']))
          .map((r) => `${r.date} ${money(r.total)} ${r.status}`);
      expect(inbox()).toEqual(['2025-12-02 9280.00 draft']);
      expect(rowsOf<{ cfdi_uuid: string }>(
        ok(['cfdi', 'list', '--direction', 'emitido', '--type', 'cfdi_ingreso', '--status', 'pending', '--json'])
      ).map((c) => c.cfdi_uuid.toUpperCase())).toEqual([ISSUED_PPD_UUID]);

      // The rehearsal shows the invoice and its entry and writes neither.
      const moves = ['1120', '4100', '2125', '2120', '1111'];
      const untouched = { '1120': '0.00', '4100': '0.00', '2125': '0.00', '2120': '0.00', '1111': '0.00' };
      expect(ok(['cfdi', 'post', ISSUED_PPD_UUID, '--dry-run']).out).toContain(`Would post CFDI ${ISSUED_PPD_UUID}`);
      expect(rowsOf(ok(['invoice', 'list', '--json']))).toHaveLength(1);
      expect(decemberMoves(moves)).toEqual(untouched);

      // MNE-001-028: posted, it is a customer invoice with the CFDI's UUID,
      // dated as the CFDI, and owed whole. A PPD's IVA is not yet collected,
      // so it waits in 2125 (LIVA art. 1-B: caused when it is paid). It draws
      // 2025's first invoice number, before section 3's typed invoice.
      const [posted] = rowsOf<{ invoice_number: string; status: string; amount_due: string; entry_number: string; dry_run: boolean }>(
        ok(['cfdi', 'post', ISSUED_PPD_UUID, '--yes', '--json'])
      );
      expect({ ...posted, amount_due: money(posted.amount_due) }).toMatchObject(
        { invoice_number: 'INV-2025-00001', status: 'sent', amount_due: '9280.00', dry_run: false }
      );
      const [entry] = rowsOf<{ entry_date: string; lines: { account: string; debit: string; credit: string }[] }>(
        ok(['entry', 'show', posted.entry_number, '--json'])
      );
      expect([entry.entry_date.slice(0, 10), ...entry.lines.map((l) => `${l.account} ${l.debit ? `Dr ${money(l.debit)}` : `Cr ${money(l.credit)}`}`)])
        .toEqual(['2025-12-02', '1120 Dr 9280.00', '4100 Cr 8000.00', '2125 Cr 1280.00']);
      expect(rowsOf<Record<string, string>>(ok(['invoice', 'show', 'INV-2025-00001', '--json']))[0]).toMatchObject({
        customer_name: WHOLESALER_NAME, cfdi_uuid: ISSUED_PPD_UUID, journal_entry_number: posted.entry_number,
      });
      expect(decemberMoves(moves)).toEqual({ ...untouched, '1120': '9280.00', '4100': '-8000.00', '2125': '-1280.00' });
      // The act closed its pre-registration, and still no bill was born.
      expect(inbox()).toEqual(['2025-12-02 9280.00 completed']);
      expect(bills()).toHaveLength(1);

      // The REP the company issues on 12-11 links to that invoice by its UUID:
      // the collection is made by the payments gate, the bank takes the 9,280
      // and the 1,280 of IVA, collected now, leaves 2125 for 2120.
      const rep = path.join(workDir, 'issued-rep-2025-12-11.xml');
      fs.writeFileSync(rep, ISSUED_REP_XML);
      expect(ok(['ingest', rep, '-y'], 'ingest').out).toContain('issued-rep-2025-12-11.xml  rules · Payment receipt linked');
      const [paid] = rowsOf<{ status: string; amount_due: string }>(ok(['invoice', 'show', 'INV-2025-00001', '--json']));
      expect([paid.status, money(paid.amount_due)]).toEqual(['paid', '0.00']);
      expect(decemberMoves(moves)).toEqual({ ...untouched, '4100': '-8000.00', '2120': '-1280.00', '1111': '9280.00' });
    }, STEP_TIMEOUT_MS);

    it('approving a received PPD creates the bill, and its REP moves the IVA from 1135 to 1130 — MNE-001-026, MNE-001-116, MNE-001-117', () => {
      const ppd = receivedCfdi('factura-consultoria-2001.xml',
        { file: 'ppd-2025-12-10.xml', rfc: CONSULTANT_RFC, name: CONSULTANT_NAME, date: '2025-12-10', uuid: PPD_UUID });
      // No model: the CFDI is registered and left to code, with nothing posted.
      expect(ok(['ingest', ppd, '-y'], 'ingest').out).toContain('1 left to code');
      // The issued PPD of step 2·194 stays listed, completed: what waits is the consultant's.
      const inbox = rowsOf<{ id: string; rfc: string; total: string; status: string }>(
        ok(['bill', 'inbox', 'list', '--fields', 'id,rfc,total,status', '--json'])
      ).filter((r) => r.status !== 'completed');
      expect(inbox.map((r) => `${r.rfc} ${money(r.total)}`)).toEqual([`${CONSULTANT_RFC} 9280.00`]);
      const [row] = inbox;

      // The consultant is in no catalog: the inbox refuses to create a vendor
      // without --allow-new-vendor (exit 11, needs a human), and writes nothing.
      const entries = rowsOf(ok(['entry', 'list', '--all', '--json']));
      const refused = mnemosine(['bill', 'inbox', 'run', row.id, '--yes']);
      expect(refused.status, refused.out + refused.err).toBe(11);
      expect(rowsOf(ok(['entry', 'list', '--all', '--json']))).toEqual(entries);
      expect(rowsOf<{ tax_id: string }>(ok(['vendor', 'list', '--json'])).map((v) => v.tax_id))
        .not.toContain(CONSULTANT_RFC);

      // FIXME(#684): a person registers the vendor and codes the line. The
      // line's own account is needed: with no vendor at ingest, the product
      // suggests the opening bill's 2110 for it, and the suggestion beats a
      // default account.
      ok(['vendor', 'create', CONSULTANT_NAME, '--tax-id', CONSULTANT_RFC]);
      ok(['bill', 'inbox', 'edit', row.id, '--line', '1', '--account', '6100']);
      ok(['bill', 'inbox', 'run', row.id, '--yes']);
      const moves = ['6100', '1135', '1130', '2110', '1111'];
      expect(decemberMoves(moves)).toEqual(
        { '6100': '8000.00', '1135': '1280.00', '1130': '0.00', '2110': '-9280.00', '1111': '9280.00' }
      );

      // The REP pays it on 12-22: the payment is created from the receipt, and
      // the IVA it pays leaves 1135 for 1130 in the same entry (LIVA art. 5 fr. III).
      const rep = path.join(workDir, 'rep-2025-12-22.xml');
      fs.writeFileSync(rep, REP_XML);
      expect(ok(['ingest', rep, '-y'], 'ingest').out).toContain('rep-2025-12-22.xml  rules · Payment receipt linked');
      // An inbox bill takes the BILL series of its CFDI's year, and the refused
      // run drew no number (its transaction rolled back): this is 2025's first.
      const [paid] = rowsOf<{ status: string; total_amount: string; amount_due: string }>(
        ok(['bill', 'show', 'BILL-2025-00001', '--json'])
      );
      expect(paid.status).toBe('paid');
      expect([money(paid.total_amount), money(paid.amount_due)]).toEqual(['9280.00', '0.00']);
      expect(decemberMoves(moves)).toEqual(
        { '6100': '8000.00', '1135': '0.00', '1130': '1280.00', '2110': '0.00', '1111': '0.00' }
      );
    }, STEP_TIMEOUT_MS);

    it('classifies the month by the manual path, with no model: reprocess, hand coding and processing rules — MNE-001-029, MNE-001-030, MNE-001-032', () => {
      ok(['vendor', 'create', CLEANER_NAME, '--tax-id', CLEANER_RFC]);
      const [pue12, pue19] = (['12', '19'] as const).map((day, i) => receivedCfdi('factura-limpieza-1001.xml', {
        file: `pue-2025-12-${day}.xml`, rfc: CLEANER_RFC, name: CLEANER_NAME, date: `2025-12-${day}`,
        uuid: CLEANER_PUE_UUIDS[i], invoiceNumber: String(1001 + i),
      }));
      expect(ok(['ingest', pue12, pue19, '-y'], 'ingest').out).toContain('2 left to code');
      const ready = rowsOf<{ id: string; date: string; total: string }>(
        ok(['bill', 'inbox', 'list', '--status', 'ready', '--json'])
      );
      expect(ready.map((r) => `${r.date} ${money(r.total)}`).sort()).toEqual(['2025-12-12 1160.00', '2025-12-19 1160.00']);
      const first = ready.find((r) => r.date === '2025-12-12')?.id ?? '';

      // MNE-001-030: the cleaner has no bills, so nothing suggests an account,
      // and the single gate refuses the uncoded line (exit 1). Coded by hand, it posts.
      const uncoded = mnemosine(['bill', 'inbox', 'run', first, '--yes']);
      expect(uncoded.status, uncoded.out + uncoded.err).toBe(1);
      ok(['bill', 'inbox', 'edit', first, '--account', '6100']);
      ok(['bill', 'inbox', 'run', first, '--yes']);

      // MNE-001-029 and MNE-001-032: a plain ingest calls the second CFDI a
      // duplicate; a rule made in the terminal posts it on --retry, with no
      // hand coding. The first one already has its bill and is not reprocessed.
      expect(ok(['ingest', pue19, '-y'], 'ingest').out).toContain('pue-2025-12-19.xml  duplicate');
      const [rule] = rowsOf<{ id: string }>(ok(['bill', 'rule', 'create', '--name', CLEANING_RULE,
        '--when', `emisor_rfc equals ${CLEANER_RFC}`, '--then', 'set_account=6100', '--then', 'set_processing_mode=auto',
        '--json']));
      const retried = ok(['ingest', pue12, pue19, '--retry', '-y'], 'ingest').out;
      expect(retried).toMatch(/pue-2025-12-12\.xml {2}duplicate · .*not reprocessable/);
      expect(retried).toMatch(new RegExp(`pue-2025-12-19\\.xml {2}rules · .*«${CLEANING_RULE}»`));
      expect(rowsOf<{ id: string; matched: unknown }>(ok(['bill', 'rule', 'list', '--json']))
        .map((r) => [r.id, Number(r.matched)])).toEqual([[rule.id, 1]]);
      expect(rowsOf(ok(['bill', 'inbox', 'list', '--status', 'ready', '--json']))).toEqual([]);

      // A PUE's IVA waits in 1135 until it is paid (MNE-001-492): each is paid
      // on its date, and the payment moves its 160.00 to 1130. The numbers are derived:
      // `bill inbox run --json` carries them only inside its Spanish prose.
      for (const [bill, date] of [['BILL-2025-00002', '2025-12-12'], ['BILL-2025-00003', '2025-12-19']]) {
        expect(ok(['payment', 'create', bill, '--amount', '1160.00', '--method', 'spei', '--date', date, '--yes']).out)
          .toContain('1160.00 → 0.00 (paid)');
      }
      expect(rowsOf<{ bill_number: string; bill_date: string; status: string }>(ok(['bill', 'list', '--json']))
        .filter((b) => b.bill_number.startsWith('BILL-2025-')).map((b) => `${b.bill_number} ${b.bill_date} ${b.status}`)
        .sort()).toEqual(['BILL-2025-00001 2025-12-10 paid', 'BILL-2025-00002 2025-12-12 paid', 'BILL-2025-00003 2025-12-19 paid']);
      // 1,280 (the REP's) + 2 × 160; a 1130 above 1,600.00 would be a second IVA release.
      expect(decemberMoves(['6100', '1130', '1135', '2110', '1111'])).toEqual(
        { '6100': '10000.00', '1130': '1600.00', '1135': '0.00', '2110': '0.00', '1111': '-2320.00' }
      );
    }, STEP_TIMEOUT_MS);

    it('keeps leading zeros and accents of the parsed CFDI, including a 0 % and an exempt one — MNE-001-031, MNE-001-027', () => {
      ok(['vendor', 'create', BOOKSHOP_NAME, '--tax-id', BOOKSHOP_RFC]);
      const received = [
        { file: 'zero-rate-2025-12-03.xml', date: '2025-12-03', uuid: ZERO_RATE_UUID, invoiceNumber: '000123', amount: '1200.00', exempt: false },
        { file: 'exempt-2025-12-04.xml', date: '2025-12-04', uuid: EXEMPT_UUID, invoiceNumber: '000124', amount: '450.00', exempt: true },
      ].map((c) => ({ ...c, file: path.join(workDir, c.file) }));
      for (const c of received) fs.writeFileSync(c.file, bookshopCfdi(c));
      expect(ok(['ingest', ...received.map((c) => c.file), '-y'], 'ingest').out).toContain('2 left to code');

      // MNE-001-031: a folio is a text, so its leading zeros reach the inbox,
      // and the issuer's name comes out of its character references with its
      // accents. The receiver's postal code is in no parsed field: only the
      // bytes as they arrived keep it, zero included.
      const ready = rowsOf<{ id: string; document: string; total: string }>(
        ok(['bill', 'inbox', 'list', '--status', 'ready', '--fields', 'id,document,total', '--json'])
      );
      expect(ready.map((r) => `${r.document} ${money(r.total)}`).sort()).toEqual(['000123 1200.00', '000124 450.00']);
      expect(rowsOf<Record<string, string>>(ok(['cfdi', 'show', ZERO_RATE_UUID, '--json']))[0])
        .toMatchObject({ emisor_rfc: BOOKSHOP_RFC, emisor_nombre: BOOKSHOP_NAME, receptor_rfc: COMPANY_RFC });
      expect(ok(['cfdi', 'show', ZERO_RATE_UUID, '--format', 'xml']).out).toContain('DomicilioFiscalReceptor="01000"');

      for (const r of ready) {
        ok(['bill', 'inbox', 'edit', r.id, '--account', '6100']);
        ok(['bill', 'inbox', 'run', r.id, '--yes']);
      }
      // MNE-001-027: each enters as what it is, a rate of 0 % or no rate at
      // all, which is what tells the two apart in the DIOT. Neither has an
      // IVA line, and each is paid on its date, like every PUE of the month.
      const bills = billNumbers();
      const [zeroRate, exempt] = received.map((c) => billPosting(bills[c.invoiceNumber]));
      expect(zeroRate.lines).toEqual([expect.objectContaining({ tipo_factor: 'tasa', account_code: '6100' })]);
      expect(money(zeroRate.lines[0].tax_rate)).toBe('0.00');
      expect(zeroRate.entry).toEqual(['6100 Dr 1200.00', '2110 Cr 1200.00']);
      expect(exempt.lines).toEqual([expect.objectContaining({ tipo_factor: 'exento', tax_rate: null, account_code: '6100' })]);
      expect(exempt.entry).toEqual(['6100 Dr 450.00', '2110 Cr 450.00']);
      for (const c of received) {
        expect(ok(['payment', 'create', bills[c.invoiceNumber], '--amount', c.amount, '--method', 'spei', '--date', c.date, '--yes']).out)
          .toContain(`${c.amount} → 0.00 (paid)`);
      }
      // 6100: 10,000 + 1,200 + 450; the bank: −2,320 − 1,200 − 450; no IVA moved.
      expect(decemberMoves(['6100', '1130', '1135', '2110', '1111'])).toEqual(
        { '6100': '11650.00', '1130': '1600.00', '1135': '0.00', '2110': '0.00', '1111': '-3970.00' }
      );
    }, STEP_TIMEOUT_MS);

    it('posts a lodging CFDI with its local tax (ISH) in its own account — MNE-001-033', () => {
      // The seeded chart sends local taxes to 6100, with the rest of the
      // expense. The firm opens a leaf for them and points the role at it.
      ok(['account', 'create', LODGING_TAX_ACCOUNT, 'Impuesto sobre Hospedaje', '--type', 'expense', '--parent', '6100']);
      // MNE-001-956: 6100 already carries December's expenses, so by default
      // (role_repoint_with_history = refuse) the role stays; the firm answers warn.
      const refused = mnemosine(['account', 'role', 'set', 'impuestos_locales_gasto', LODGING_TAX_ACCOUNT]);
      expect(refused.status).not.toBe(0);
      expect(refused.err).toContain('The role impuestos_locales_gasto points to 6100');
      ok(['pending', 'define', 'role_repoint_with_history', 'warn'], 'ingest');
      const repointed = ok(['account', 'role', 'set', 'impuestos_locales_gasto', LODGING_TAX_ACCOUNT]);
      expect(repointed.out).toContain(`impuestos_locales_gasto → ${LODGING_TAX_ACCOUNT}`);
      expect(repointed.err).toContain('6100 keeps a balance of');
      ok(['vendor', 'create', HOTEL_NAME, '--tax-id', HOTEL_RFC]);
      const lodging = receivedCfdi('hospedaje-ish-4001.xml',
        { file: 'lodging-2025-12-09.xml', date: '2025-12-09', uuid: LODGING_UUID });

      // 1,000 + 160 of IVA + 30 of ISH (3 %, in the ImpuestosLocales complement)
      // = 1,190: the IVA waits for the payment, the ISH is a cost, and the bill owes both.
      const bill = postToExpense(lodging, 'H4001', '1190.00');
      expect(billPosting(bill).entry)
        .toEqual(['6100 Dr 1000.00', `${LODGING_TAX_ACCOUNT} Dr 30.00`, '1135 Dr 160.00', '2110 Cr 1190.00']);
      expect(ok(['payment', 'create', bill, '--amount', '1190.00', '--method', 'spei', '--date', '2025-12-09', '--yes']).out)
        .toContain('1190.00 → 0.00 (paid)');
      // 6100: 11,650 + 1,000; 1130: 1,600 + 160; the bank: −3,970 − 1,190.
      expect(decemberMoves(['6100', LODGING_TAX_ACCOUNT, '1130', '2110', '1111'])).toEqual(
        { '6100': '12650.00', [LODGING_TAX_ACCOUNT]: '30.00', '1130': '1760.00', '2110': '0.00', '1111': '-5160.00' }
      );
    }, STEP_TIMEOUT_MS);

    it('posts a CFDI with withholdings, and paying its net leaves the withheld ISR and IVA owed to the SAT — MNE-001-056', () => {
      ok(['vendor', 'create', FEES_NAME, '--tax-id', FEES_RFC]);
      const fees = receivedCfdi('honorarios-pf-612.xml', { file: 'fees-2025-12-16.xml', date: '2025-12-16', uuid: FEES_UUID });

      // An individual's fees to a persona moral: 10,000 + 1,600 of IVA, less
      // 1,000 of ISR (10 %) and 1,066.67 of IVA (two thirds of 1,600) withheld
      // = 9,533.33, the CFDI's total and all the vendor is owed. The whole
      // 1,600 waits in 1135, and paying the net releases all of it.
      const bill = postToExpense(fees, 'H56', '9533.33');
      expect(billPosting(bill).entry)
        .toEqual(['6100 Dr 10000.00', '1135 Dr 1600.00', '2141 Cr 1000.00', '2142 Cr 1066.67', '2110 Cr 9533.33']);
      // Paying the net settles the vendor and touches neither withholding:
      // 2141 and 2142 stay owed to the SAT until the company remits them.
      expect(ok(['payment', 'create', bill, '--amount', '9533.33', '--method', 'spei', '--date', '2025-12-16', '--yes']).out)
        .toContain('9533.33 → 0.00 (paid)');
      // 6100: 12,650 + 10,000; 1130: 1,760 + 1,600 − 1,066.67, which waits in 1137; the bank: −5,160 − 9,533.33.
      expect(decemberMoves(['6100', '1130', '2141', '2142', '2110', '1111'])).toEqual(
        { '6100': '22650.00', '1130': '2293.33', '2141': '-1000.00', '2142': '-1066.67', '2110': '0.00', '1111': '-14693.33' }
      );
    }, STEP_TIMEOUT_MS);

    it('loads a synthetic SAT census for 2025-12 and `sat download reconcile --period` names each CFDI as missing, unposted or posted — MNE-001-096, MNE-001-119', () => {
      // The gardener's CFDI arrives and stays in the inbox: with no model, no
      // vendor and no rule, nothing codes it and nothing is posted.
      const unposted = receivedCfdi('factura-limpieza-1001.xml', {
        file: 'unposted-2025-12-29.xml', rfc: GARDENER_RFC, name: GARDENER_NAME, date: '2025-12-29',
        uuid: UNPOSTED_UUID, invoiceNumber: '7741',
      });
      expect(ok(['ingest', unposted, '-y'], 'ingest').out).toContain('1 left to code');

      // MNE-001-096: the metadata loads the census and stops. Ten rows, all
      // received: the company is the receiver of every one.
      const census = path.join(workDir, 'recibidos-2025-12.txt');
      fs.writeFileSync(census, CENSUS_METADATA);
      const loaded = ok(['ingest', census, '--kind', 'metadata', '-y'], 'ingest').out;
      expect(loaded).toContain('10 CFDI (0 issued, 10 received)');
      expect(loaded).toContain('Census loaded from recibidos-2025-12.txt: 10 new, 0 already known.');

      // MNE-001-119: the month is not complete, so the command exits 4
      // (validation) and its rows are the two gaps, the one to fetch first.
      const reconciled = mnemosine(['sat', 'download', 'reconcile', '--period', '2025-12', '--json']);
      expect(reconciled.status, reconciled.out + reconciled.err).toBe(4);
      expect(
        rowsOf<Record<string, string>>(reconciled)
          .map((r) => [r.status, r.direction, r.type, r.uuid, r.date, money(r.amount)].join(' '))
      ).toEqual([
        `to_fetch received I ${UNFETCHED_UUID.toLowerCase()} 2025-12-30 10:00:00 580.00`,
        `to_post received I ${UNPOSTED_UUID.toLowerCase()} 2025-12-29 10:00:00 1160.00`,
      ]);
      // The summary counts what agrees: the seven bills of steps 2·195 to
      // 2·199 and the REP, which matches by the payment it created. Nothing
      // is cancelled, and no posted CFDI is missing from the census.
      expect(reconciled.err).toContain(
        '2025-12: 8 agree · 1 to fetch · 1 to post · 0 cancelled at the SAT but posted · ' +
        '0 posted but not in the census (0 cancelled and never posted: not a gap).'
      );
      // A direction nobody loaded is said apart: it is not «nothing issued».
      expect(reconciled.err).toContain('No census of issued CFDI covers this month: it is not loaded');
      expect(reconciled.err).not.toContain('No census of received CFDI');

      // A census and an uncoded CFDI post nothing: December is where 2·199 left it.
      expect(decemberMoves(['6100', '1130', '2141', '2142', '2110', '1111'])).toEqual(
        { '6100': '22650.00', '1130': '2293.33', '2141': '-1000.00', '2142': '-1066.67', '2110': '0.00', '1111': '-14693.33' }
      );
    }, STEP_TIMEOUT_MS);
  });

  describe('3 · receivables and payables', () => {
    it('buys the computers on 12-01 from the bank, typed as a journal entry', () => {
      // Bought here, with the rest of the month's cash, so that 1111 holds
      // every movement the bank statement of step 4 lists. The asset is
      // registered at the close, in step 6.
      const [purchase] = rowsOf<{ entry_number: string }>(
        ok(['entry', 'create', '--date', '2025-12-01', '--description', 'Computer equipment',
          '--line', '1220:debit:36000.00', '--line', '1111:credit:36000.00', '--json'])
      );
      ok(['entry', 'post', purchase.entry_number, '--yes']);
      // The bank: −14,693.33, where section 2 left it, − 36,000.
      expect(decemberMoves(['1220', '1111'])).toEqual({ '1220': '36000.00', '1111': '-50693.33' });
    }, STEP_TIMEOUT_MS);

    it('issues an invoice, collects half, captures and pays a bill, and issues a credit note', () => {
      ok(['customer', 'create', '--name', 'Cliente Sintetico SA de CV', '--tax-id', CUSTOMER_RFC, '--terms', 'Net 30']);
      ok(['invoice', 'create', '--customer', 'Cliente Sintetico', '--date', '2025-12-05', '--payment-method', 'PUE',
        '--line', 'account=4100;qty=1;price=10000.00;tax-rate=16;description=Mercancia']);
      ok(['invoice', 'issue', 'INV-2025-00002', '--yes']);
      expect(ok(['receipt', 'record', 'INV-2025-00002', '--amount', '5800.00', '--method', 'spei', '--date', '2025-12-15', '--yes']).out)
        .toContain('11600.00 → 5800.00 (partially_paid)');

      ok(['vendor', 'create', 'Proveedor Sintetico SA de CV', '--tax-id', VENDOR_RFC, '--terms', 'Net 30']);
      // The number is read, not written: section 2's inbox bills drew 2025's first ones.
      const [bill] = rowsOf<{ bill_number: string }>(
        ok(['bill', 'create', 'Proveedor Sintetico', '--vendor-invoice-number', 'F-100', '--bill-date', '2025-12-08',
          '--line', 'account=6100;price=5000.00;tax-amount=800.00;description=Papeleria', '--json'])
      );
      ok(['bill', 'approve', bill.bill_number, '--yes']);
      // Captured by hand, it has no CFDI: its customs document is what lets the payment credit its 800.00 (MNE-001-1325).
      ok(['bill', 'support', 'add', bill.bill_number, '--customs-number', '25 47 3987 5000001', '--customs-date', '2025-12-08', '--customs-vat', '800.00', '--yes']);
      expect(ok(['payment', 'create', bill.bill_number, '--amount', '5800.00', '--method', 'spei', '--date', '2025-12-20', '--yes']).out)
        .toContain('5800.00 → 0.00 (paid)');

      ok(['credit-note', 'create', '--type', 'devolucion', '--invoice', 'INV-2025-00002',
        '--amount', '1000.00', '--tax', '160.00', '--date', '2025-12-18']);
      ok(['credit-note', 'issue', 'CN-2025-00001', '--yes']);
    }, STEP_TIMEOUT_MS);

    it('applies the credit note without a TTY: `credit-note apply` asks for --yes, and with it the invoice owes 4,640.00 and no entry is posted — MNE-001-088', () => {
      const owed = (): string =>
        money(rowsOf<{ amount_due: string }>(ok(['invoice', 'show', 'INV-2025-00002', '--json']))[0].amount_due);
      const entries = (): string[] =>
        rowsOf<{ entry_number: string }>(ok(['entry', 'list', '--all', '--json'])).map((e) => e.entry_number);
      const apply = ['credit-note', 'apply', 'CN-2025-00001', '--invoice', 'INV-2025-00002:1160.00'];
      const posted = entries();

      // A pipe is not a terminal: the binary asks for --yes, aborts (exit 10,
      // the code of a declined confirmation) and writes nothing.
      const refused = mnemosine(apply);
      expect(refused.status, refused.out + refused.err).toBe(10);
      expect(refused.err).toContain('Re-run with --yes');
      expect(owed()).toBe('5800.00');

      // 11,600 − 5,800 collected − 1,160 credited (1,000 + 160 IVA). The note
      // posted its entry when it was issued; applying it moves the subledger only.
      expect(ok([...apply, '--yes']).out).toContain('INV-2025-00002 5800.00 → 4640.00 (partially_paid)');
      expect(owed()).toBe('4640.00');
      expect(entries()).toEqual(posted);
    }, STEP_TIMEOUT_MS);

    /** The receipt of the 12-10 advance, as `receipt record --json` printed it. */
    let advanceReceipt = '';

    it('records a customer advance with no invoice from the terminal: its IVA is caused the day it is collected — MNE-001-421', () => {
      // 1,160.00 at 16 %: the base is 1,160 / 1.16 = 1,000.00 and the IVA the other 160.00.
      const [advance] = rowsOf<Record<string, string>>(
        ok(['receipt', 'record', '--customer', 'Cliente Sintetico', '--amount', '1160.00', '--method', 'spei', '--tax-rate', '16',
          '--date', '2025-12-10', '--yes', '--json'])
      );
      expect(advance).toMatchObject({ document: null, advance_base: '1000.00', advance_tax_rate: '16', advance_iva: '160.00' });
      advanceReceipt = advance.payment_number;
      const [entry] = rowsOf<{ lines: { account: string; debit: string; credit: string }[] }>(
        ok(['entry', 'show', advance.journal_entry, '--json'])
      );
      // The bank, the liability and the IVA caused: no revenue account moves.
      expect(entry.lines.map((l) => [l.account, l.debit && money(l.debit), l.credit && money(l.credit)])).toEqual([
        ['1111', '1160.00', ''], ['2150', '', '1000.00'], ['2120', '', '160.00'],
      ]);
    }, STEP_TIMEOUT_MS);

    it('applies the customer advance to the invoice of its sale on 12-22, cancelling the IVA it caused instead of causing it twice — MNE-001-422', () => {
      // The sale the advance was for: 5,000.00 + 800.00, stated PUE (its IVA is caused when issued).
      const [sale] = rowsOf<{ invoice_number: string }>(
        ok(['invoice', 'create', '--customer', 'Cliente Sintetico', '--date', '2025-12-22', '--payment-method', 'PUE',
          '--line', 'account=4100;qty=1;price=5000.00;tax-rate=16;description=Mercancia anticipada', '--json'])
      );
      // December's third invoice: the issued PPD of 12-02 drew 00001 and section 3's typed one 00002.
      expect(sale.invoice_number).toBe('INV-2025-00003');
      ok(['invoice', 'issue', sale.invoice_number, '--yes']);
      const [applied] = rowsOf<Record<string, string>>(
        ok(['receipt', 'apply', advanceReceipt, '--invoice', `${sale.invoice_number}:1160.00`, '--date', '2025-12-22', '--yes', '--json'])
      );
      // The invoice was issued after the advance: its month carried the IVA once, so nothing warns.
      expect(applied).toMatchObject({ advance_iva_cancelled: '160.00', amount_due_after: '4640.00', on_account_after: '0.00', warning: null });
      const [entry] = rowsOf<{ entry_date: string; lines: { account: string; debit: string; credit: string }[] }>(
        ok(['entry', 'show', applied.journal_entry, '--json'])
      );
      expect(entry.entry_date.slice(0, 10)).toBe('2025-12-22');
      expect(entry.lines.map((l) => [l.account, l.debit && money(l.debit), l.credit && money(l.credit)])).toEqual([
        ['2150', '1000.00', ''], ['1120', '', '1160.00'], ['2120', '160.00', ''],
      ]);
    }, STEP_TIMEOUT_MS);

    it('ar reconcile ties to 1120 as of the run and ap reconcile to 2110 at 2025-12-31, and an entry on 1120 blocks the close until it is reversed — MNE-001-034, MNE-001-035, MNE-001-036, MNE-001-037', () => {
      type ArTie = { control_balance: string; subledger_net: string; delta: string; balanced: boolean;
        manual_entries: { entry_number: string }[] };
      const arTie = ['ar', 'reconcile', '--strict', '--json'];
      const closeCheck = ['closing', 'check', '--period', 'December 2025', '--check', 'ar-subledger-delta', '--json'];
      // By hand: the opening invoice, 3,480, what INV-2025-00002 still owes
      // after its receipt and its credit note, 11,600 − 5,800 − 1,160 = 4,640,
      // and what the advance's sale, INV-2025-00003, owes after the advance,
      // 5,800 − 1,160 = 4,640. The issued PPD, INV-2025-00001, is paid. No
      // credit note waits to be applied. 1120 holds the same 12,760.
      const tied = {
        control_balance: '12760.00', open_invoices: '12760.00', unapplied_credit_notes: '0.00',
        subledger_net: '12760.00', delta: '0.00', balanced: true,
      };
      // `ar reconcile` has no --as-of: it reads today's subledger against today's 1120.
      expect(rowsOf<ArTie>(ok(arTie))[0]).toMatchObject(tied);
      // Payables at the end of the month: every December bill was paid within
      // it, so the opening bill, 2,320, is all the subledger and all of 2110.
      // --strict would exit 4 on any reconciling item.
      expect(rowsOf(ok(['ap', 'reconcile', '--as-of', '2025-12-31', '--strict', '--json']))[0]).toMatchObject({
        asOf: '2025-12-31', subdiario: '2320.00', mayor: '2320.00', diferencia: '0.00', cuadra: true, partidas: [],
      });
      expect(rowsOf<{ is_complete: boolean }>(ok(closeCheck))[0].is_complete).toBe(true);

      // A sale typed as a journal entry: 1120 rises by 2,000 with no invoice behind it.
      const [stray] = rowsOf<{ entry_number: string }>(
        ok(['entry', 'create', '--date', '2025-12-28', '--description', 'Sale booked without an invoice',
          '--line', '1120:debit:2000.00', '--line', '4100:credit:2000.00', '--json'])
      );
      ok(['entry', 'post', stray.entry_number, '--yes']);

      // 12,760 + 2,000 = 14,760 in the ledger against 12,760 of documents. The
      // command names the entry and, under --strict, exits 4.
      const untied = mnemosine(arTie);
      expect(untied.status, untied.out + untied.err).toBe(4);
      const [delta] = rowsOf<ArTie>(untied);
      expect(delta).toMatchObject({ control_balance: '14760.00', subledger_net: '12760.00', delta: '2000.00', balanced: false });
      expect(delta.manual_entries.map((m) => m.entry_number)).toContain(stray.entry_number);
      // The close reads the same figure, and it blocks without --strict.
      const blocked = mnemosine(closeCheck);
      expect(blocked.status, blocked.out + blocked.err).toBe(4);
      expect(rowsOf<{ is_complete: boolean; severity: string; details: string }>(blocked)[0]).toMatchObject({
        is_complete: false,
        severity: 'blocking',
        details: 'control 14760.00 vs subledger 12760.00 · delta 2000.00 (ar reconcile lists the causes)',
      });

      // The correction is a mirror dated inside December (NIF B-1). `entry void`
      // would date its mirror on the day of the run, outside the month.
      const reversed = ok(['entry', 'reverse', stray.entry_number, '--date', '2025-12-31',
        '--reason', 'Sale booked without an invoice', '--yes']).out;
      const mirror = /(\S+) posted as the reversal of/.exec(reversed)?.[1] ?? '';
      const [shown] = rowsOf<{ entry_date: string; reverses: string; is_reversal: boolean }>(
        ok(['entry', 'show', mirror, '--no-lines', '--json'])
      );
      expect(shown).toMatchObject({ reverses: stray.entry_number, is_reversal: true });
      expect(shown.entry_date.slice(0, 10)).toBe('2025-12-31');

      expect(rowsOf<ArTie>(ok(arTie))[0]).toMatchObject(tied);
      expect(rowsOf<{ is_complete: boolean }>(ok(closeCheck))[0].is_complete).toBe(true);
      // December moved as if the entry had never been typed: 1120 by 11,600
      // − 5,800 − 1,160 + 5,800 − 1,160 (the issued PPD came and went), and 4100 by the three invoices.
      expect(decemberMoves(['1120', '4100'])).toEqual({ '1120': '9280.00', '4100': '-23000.00' });
    }, STEP_TIMEOUT_MS);
  });

  describe('4 · bank', () => {
    /** The bank's movements as `bank transaction list` prints them: date and signed amount, sorted. */
    const bankMovements = (): string[] =>
      rowsOf<{ date: string; amount: string }>(
        ok(['bank', 'transaction', 'list', '--account', BANK_ACCOUNT, '--all', '--fields', 'date,amount', '--json'])
      ).map((m) => `${m.date} ${money(m.amount)}`).sort();

    type SessionStatus = {
      id: string; status: string; variance: string; unexplained_lines: number; blockers: { code: string }[];
      items: { id: string; date: string; type: string; side: string; amount: string; owner: string; expected: string; resolved: boolean }[];
      adjustments: { type: string; amount: string; draft_status: string; journal_entry: string }[];
    };
    type SessionPost = { entries: { entry_number: string }[] };
    /** The December session, the hash of its first signature and the entries its first post wrote. */
    let sessionId = '';
    let signature = '';
    let postedEntries: string[] = [];
    /** An entry as `<date> <account> Dr|Cr <amount> …`, a line after another. */
    const entryOf = (entryNumber: string): string => {
      const [entry] = rowsOf<{ entry_date: string; lines: { account: string; debit: string; credit: string }[] }>(
        ok(['entry', 'show', entryNumber, '--json'])
      );
      return [entry.entry_date.slice(0, 10),
        ...entry.lines.map((l) => `${l.account} ${l.debit ? `Dr ${money(l.debit)}` : `Cr ${money(l.credit)}`}`)].join(' ');
    };

    it('collections and payments land on 1111, the leaf, not on 1110: debits 16,240.00 and credits 65,773.33 — MNE-001-039', () => {
      // The role that every receipt and payment posts to names the leaf.
      expect(rowsOf<{ account_code: string }>(ok(['account', 'role', 'list', '--role', 'banco', '--json']))
        .map((r) => r.account_code)).toEqual(['1111']);

      // By hand, the cash of the month before its close. Debits: the 9,280 the
      // wholesaler paid, the 1,160 advance and the 5,800 receipt. Credits: the 36,000 computers, the
      // bookshop's 1,200 and 450, the hotel's 1,190, the two PUE of 1,160, the
      // fees' net of 9,533.33, the 5,800 payment and the REP's 9,280.
      const tb = rowsOf<{ account_code: string; debit_total: string; credit_total: string }>(
        ok(['report', 'trial-balance', 'show', '--period', '2025-12', '--json'])
      );
      const moved = (code: string): string[] => {
        const row = tb.find((r) => r.account_code === code);
        return [money(row?.debit_total ?? '0'), money(row?.credit_total ?? '0')];
      };
      expect(moved('1111')).toEqual(['16240.00', '65773.33']);
      // Nothing on the parent itself, nor on its other leaves.
      for (const code of ['1110', '1112', '1115']) expect(moved(code), code).toEqual(['0.00', '0.00']);
    }, STEP_TIMEOUT_MS);

    it('imports the December statement, the first session with a baseline instead of the whole ledger history — MNE-001-038', () => {
      const [account] = rowsOf<Record<string, string>>(
        ok(['bank', 'account', 'create', BANK_ACCOUNT, '--bank', 'BBVA Mexico', '--gl-account', '1111', '--currency', 'MXN', '--json'])
      );
      expect(account).toMatchObject({ account: BANK_ACCOUNT, gl_code: '1111', currency: 'MXN' });

      // The export carries no balance and the account has no earlier
      // statement to carry one from: without --closing-balance it is refused
      // (exit 4) and nothing is imported.
      const csv = path.join(workDir, 'bbva-2025-12.csv');
      fs.writeFileSync(csv, statementCsv('01'));
      const load = ['bank', 'statement', 'import', csv, '--account', BANK_ACCOUNT];
      const bare = mnemosine([...load, '--json']);
      expect(bare.status, bare.out + bare.err).toBe(4);
      expect(bare.err).toContain('--closing-balance');
      expect(bankMovements()).toEqual([]);

      // With the closing balance of the printed statement, the opening
      // follows: 50,118.67 − 16,240 + 66,121.33 = 100,000.00.
      const [imported] = rowsOf<Record<string, unknown>>(ok([...load, '--closing-balance', STATEMENT_CLOSING, '--json']));
      expect(imported).toMatchObject({
        file: 'bbva-2025-12.csv', format: 'csv', profile: 'bbva-mx', account: BANK_ACCOUNT, currency: 'MXN',
        period: '2025-12-01..2025-12-31', read: 14, imported: 14, duplicated: 0, overlaps: [], overlap_policy: 'block',
      });
      expect([money(imported['opening'] as string), money(imported['closing'] as string)])
        .toEqual([BANK_BASELINE, STATEMENT_CLOSING]);
      statementId = imported['statement_id'] as string;

      // The baseline is what 1111 held the day before the period. Typing
      // today's balance of 1111 instead is refused (exit 4) with the
      // difference, 100,000 − 50,466.67 (the fee is not in the books yet), and
      // no session is opened.
      const open = (baseline: string): string[] =>
        ['bank', 'reconciliation', 'open', BANK_ACCOUNT, '--period', '2025-12', '--baseline', baseline, '--json'];
      const refused = mnemosine(open(BOOKS_BEFORE_FEE));
      expect(refused.status, refused.out + refused.err).toBe(4);
      expect(errorOf(refused).message).toContain('50466.67 on 2025-11-30 and the books say 100000.00: they differ by 49533.33');
      expect(rowsOf(ok(['bank', 'reconciliation', 'list', '--json']))).toEqual([]);

      const [session] = rowsOf<Record<string, unknown>>(ok(open(BANK_BASELINE)));
      expect(session).toMatchObject({
        account: BANK_ACCOUNT, period: '2025-12-01..2025-12-31', statement_id: statementId, statements: 1,
        previous_session: '', baseline_date: '2025-11-30', warnings: [], dry_run: false,
      });
      expect(['opening', 'closing_bank', 'baseline_balance'].map((k) => money(session[k] as string)))
        .toEqual([BANK_BASELINE, STATEMENT_CLOSING, BANK_BASELINE]);
    }, STEP_TIMEOUT_MS);

    it('an overlapping statement does not duplicate movements — MNE-001-042', () => {
      // The fourteen movements of the statement, charges negative.
      const movements = STATEMENT_MOVEMENTS
        .map(([day, , charge, credit]) => `2025-12-${day} ${money(credit || `-${charge}`)}`).sort();
      expect(bankMovements()).toEqual(movements);

      // A second download, of the last fortnight: other bytes, so it is not
      // the same document, but its six movements are in the month's file.
      // The panel's default, bank_statement_overlap = block, refuses it whole
      // (exit 6, a conflict) and names where the movements already are.
      const csv = path.join(workDir, 'bbva-2025-12-16-al-31.csv');
      fs.writeFileSync(csv, statementCsv('16'));
      const refused = mnemosine(
        ['bank', 'statement', 'import', csv, '--account', BANK_ACCOUNT, '--closing-balance', STATEMENT_CLOSING, '--json']
      );
      expect(refused.status, refused.out + refused.err).toBe(6);
      const overlap = errorOf(refused);
      expect(overlap.message).toContain('6 line(s) of this file are already in another statement of the account (bbva-2025-12.csv)');
      expect(overlap.message).toContain('`bank_statement_overlap` is set to "block"');

      expect(bankMovements()).toEqual(movements);
      expect(rowsOf<{ id: string }>(ok(['bank', 'statement', 'list', '--account', BANK_ACCOUNT, '--fields', 'id', '--json'])).map((s) => s.id))
        .toEqual([statementId]);
    }, STEP_TIMEOUT_MS);

    it('reconciles, classifies the bank fee and its IVA, and closes the session — MNE-001-040, MNE-001-041, MNE-001-043', () => {
      // Where step 4·231 left the session: nothing matched yet, and the bank
      // 348.00 below the books, 50,118.67 − 50,466.67.
      const [opened] = rowsOf<SessionStatus>(ok(['bank', 'reconciliation', 'status', '--account', BANK_ACCOUNT, '--json']));
      expect(opened).toMatchObject({ status: 'in_progress', variance: '-348.00', unexplained_lines: 14, items: [] });
      sessionId = opened.id;

      // The matcher writes matches and seals lines of 1111, never an entry.
      // Twelve movements have their line in the books, to the cent and on
      // their date; the bank's own two have none.
      const matched = rowsOf<{ outcome: string; amount: string; sealed: boolean; reason: string | null }>(
        ok(['bank', 'match', 'run', '--account', BANK_ACCOUNT, '--session', sessionId, '--json'])
      );
      expect(matched.filter((m) => m.outcome === 'applied' && m.sealed).map((m) => money(m.amount)).sort())
        .toEqual(STATEMENT_MOVEMENTS.slice(0, -2).map(([, , charge, credit]) => charge || credit).sort());
      expect(matched.filter((m) => m.outcome !== 'applied').map((m) => `${m.outcome} ${m.reason}`))
        .toEqual(['skipped sin-candidato', 'skipped sin-candidato']);

      // Two lines of the statement that nothing explains: the session does
      // not close (exit 4), and says what is missing.
      const close = ['bank', 'reconciliation', 'close', sessionId, '--yes', '--json'];
      const early = mnemosine(close);
      expect(early.status, early.out + early.err).toBe(4);
      const [unexplained] = rowsOf<SessionStatus & { closed: boolean }>(early);
      expect(unexplained).toMatchObject({ closed: false, status: 'in_progress', variance: '-348.00', unexplained_lines: 2 });
      expect(unexplained.blockers.map((b) => b.code)).toEqual(['variacion-fuera-de-tolerancia', 'linea-de-banco-sin-explicar']);

      // The guided pass, resumed over the open session, raises each as a
      // reconciling item: a charge of the bank that the books still owe. With
      // them the arithmetic ties, 50,466.67 − 348 = 50,118.67. What is left
      // is theirs to say: who follows each item, and when it settles.
      const [pass] = rowsOf<{ classification: { raised: number }; status: SessionStatus }>(
        ok(['bank', 'reconciliation', 'run', BANK_ACCOUNT, '--period', '2025-12', '--resume', '--json'])
      );
      expect(pass.classification.raised).toBe(2);
      expect(pass.status).toMatchObject({ variance: '0.00', unexplained_lines: 0, undated: 2, ready_to_close: false });
      expect(pass.status.blockers.map((b) => b.code)).toEqual(['partida-sin-fechar']);
      // Both are dated the 31st, so the command breaks the tie by the item's
      // id (MNE-001-672): the order is taken as it comes, not sorted here.
      const [firstItem, secondItem] = pass.status.items;
      expect(firstItem.id < secondItem.id).toBe(true);
      expect(pass.status.items.map((i) => `${i.date} ${i.type} ${i.side} ${i.amount}`))
        .toEqual(expect.arrayContaining([`2025-12-31 cargo-del-banco libros -${BANK_FEE}`, `2025-12-31 cargo-del-banco libros -${BANK_FEE_IVA}`]));
      expect(pass.status.items).toHaveLength(2);
      const [fee, feeIva] = [BANK_FEE, BANK_FEE_IVA].map((amount) => pass.status.items.find((i) => i.amount === `-${amount}`)?.id ?? '');

      // An adjustment proposes the entry of an item. A fee has no account
      // role to resolve, so without --gl-account it is refused (exit 4); its
      // IVA goes to the role of creditable IVA, 1130, by itself. Each comes
      // out with 11: a draft that waits for a person, with no entry.
      const adjust = (type: string, amount: string, item: string, ...account: string[]): Run =>
        mnemosine(['bank', 'adjustment', 'create', sessionId, '--type', type, '--amount', `-${amount}`, '--item', item, ...account, '--json']);
      const noAccount = adjust('comision', BANK_FEE, fee);
      expect(noAccount.status, noAccount.out + noAccount.err).toBe(4);
      expect(noAccount.out + noAccount.err).toContain('comision_bancaria');
      for (const [draft, counterpart, amount] of [
        [adjust('comision', BANK_FEE, fee, '--gl-account', '6310'), '6310', 300],
        [adjust('iva-comision', BANK_FEE_IVA, feeIva), '1130', 48],
      ] as const) {
        expect(draft.status, draft.out + draft.err).toBe(11);
        const [proposed] = rowsOf<Record<string, unknown>>(draft);
        expect(proposed).toMatchObject({ counterparty_account: counterpart, bank_account: '1111', journal_entry: null });
        expect(proposed['lines']).toEqual([
          expect.objectContaining({ account_code: counterpart, debit: amount }),
          expect.objectContaining({ account_code: '1111', credit: amount }),
        ]);
      }
      for (const item of [fee, feeIva]) {
        ok(['bank', 'reconciling-item', 'assign', sessionId, item, '--owner', 'Tesoreria', '--expected', '2025-12-31', '--yes']);
      }

      // Closed: the session says the cash is verified against the bank, with
      // the 348.00 as charges the books have yet to record. Signed: the firm
      // has one user, and by default the panel lets the one who closed sign
      // (segregacion_de_funciones is off), which the signature says aloud.
      // Neither act posts: December moved as section 3 left it.
      expect(rowsOf(ok(close))[0]).toMatchObject({
        status: 'balanced', variance: '0.00', books_balance: BOOKS_BEFORE_FEE, bank_charges: '-348.00',
        bank_adjusted: STATEMENT_CLOSING, books_adjusted: STATEMENT_CLOSING,
      });
      const [signed] = rowsOf<{ hash: string }>(
        ok(['bank', 'reconciliation', 'approve', sessionId, '--reason', 'December statement', '--yes', '--json'])
      );
      expect(signed).toMatchObject({
        status: 'approved', balances: true, items: 2, matches: 12, adjustments: 2,
        segregation: { policy: 'off', approver_is_preparer: true },
      });
      signature = signed.hash;
      expect(decemberMoves(['1111', '1130', '6310'])).toEqual({ '1111': '-49533.33', '1130': '3093.33', '6310': '0.00' });

      // The post is what moves the ledger: an entry per adjustment, dated the
      // last day of the session, each sealed against its line of the statement.
      const [posted] = rowsOf<SessionPost>(ok(['bank', 'reconciliation', 'post', sessionId, '--yes', '--json']));
      expect(posted).toMatchObject({
        status: 'posted', posted: 2, adopted: 0, sealed_lines: 2, matches_written: 2, items_resolved: 2,
      });
      postedEntries = posted.entries.map((e) => e.entry_number).sort();
      expect(postedEntries.map(entryOf).sort()).toEqual([
        '2025-12-31 1130 Dr 48.00 1111 Cr 48.00', '2025-12-31 6310 Dr 300.00 1111 Cr 300.00',
      ]);
      // The bank: −49,533.33 − 348; 1130: 3,093.33 + 48. The books now end
      // where the statement does.
      expect(decemberMoves(['1111', '1130', '6310'])).toEqual({ '1111': '-49881.33', '1130': '3141.33', '6310': BANK_FEE });
      expect(rowsOf<SessionStatus>(ok(['bank', 'reconciliation', 'status', sessionId, '--json']))[0]).toMatchObject({
        status: 'posted', variance: '0.00', resolved_items: 2, unexplained_lines: 0,
        bank: { balance: STATEMENT_CLOSING }, books: { balance: STATEMENT_CLOSING },
      });
    }, STEP_TIMEOUT_MS);

    it('reopens the posted reconciliation from the terminal, which reverses what it posted, and closes, signs and posts it again — MNE-001-044, MNE-001-130', () => {
      // Withdrawing a signature takes a reason: without one the command is
      // refused as misused (exit 2) and the session stays posted.
      const reopen = ['bank', 'reconciliation', 'reopen', sessionId, '--yes', '--json'];
      const unexplained = mnemosine(reopen);
      expect(unexplained.status, unexplained.out + unexplained.err).toBe(2);
      expect(unexplained.out + unexplained.err).toContain('--reason');

      const [reopened] = rowsOf<{ reversals: { entry: string; reversal: string }[] }>(
        ok([...reopen, '--reason', 'The fee is checked against the contract with the bank'])
      );
      expect(reopened).toMatchObject({ id: sessionId, status: 'in_progress', previous_status: 'posted', withdrawn_hash: signature });
      expect(reopened.reversals.map((r) => r.entry).sort()).toEqual(postedEntries);
      // Nothing is deleted: each entry gets its mirror, dated the same 12-31,
      // inside the month that is still open.
      expect(reopened.reversals.map((r) => entryOf(r.reversal)).sort()).toEqual([
        '2025-12-31 1130 Cr 48.00 1111 Dr 48.00', '2025-12-31 6310 Cr 300.00 1111 Dr 300.00',
      ]);
      expect(rowsOf(ok(['entry', 'show', reopened.reversals[0].reversal, '--no-lines', '--json']))[0])
        .toMatchObject({ reverses: reopened.reversals[0].entry, is_reversal: true });

      // The books are back where the first close found them, the two items
      // are open again with their owner and date, and each adjustment is a
      // draft once more, on a draft of its own.
      expect(decemberMoves(['1111', '1130', '6310'])).toEqual({ '1111': '-49533.33', '1130': '3093.33', '6310': '0.00' });
      const [again] = rowsOf<SessionStatus>(ok(['bank', 'reconciliation', 'status', sessionId, '--json']));
      expect(again).toMatchObject({
        status: 'in_progress', variance: '0.00', resolved_items: 0, undated: 0, blockers: [], ready_to_close: true,
        bank: { balance: STATEMENT_CLOSING }, books: { balance: BOOKS_BEFORE_FEE, adjusted: STATEMENT_CLOSING },
      });
      expect(again.items.map((i) => `${i.amount} ${i.owner} ${i.expected} ${i.resolved}`).sort())
        .toEqual([`-${BANK_FEE} Tesoreria 2025-12-31 false`, `-${BANK_FEE_IVA} Tesoreria 2025-12-31 false`]);
      expect(again.adjustments.map((a) => `${a.type} ${a.amount} ${a.draft_status} ${a.journal_entry}`).sort())
        .toEqual([`comision -${BANK_FEE} pending_review `, `iva-comision -${BANK_FEE_IVA} pending_review `]);

      // The same range, a second time: closed, signed with another hash, and
      // posted as two new entries.
      expect(rowsOf(ok(['bank', 'reconciliation', 'close', sessionId, '--yes', '--json']))[0])
        .toMatchObject({ status: 'balanced', variance: '0.00', bank_charges: '-348.00' });
      const [signed] = rowsOf<{ hash: string }>(
        ok(['bank', 'reconciliation', 'approve', sessionId, '--reason', 'Checked: the fee is the contract\'s', '--yes', '--json'])
      );
      expect(signed).toMatchObject({ status: 'approved', items: 2, matches: 12, adjustments: 2 });
      expect(signed.hash).not.toBe(signature);
      const [posted] = rowsOf<SessionPost>(ok(['bank', 'reconciliation', 'post', sessionId, '--yes', '--json']));
      expect(posted).toMatchObject({ status: 'posted', posted: 2, adopted: 0, items_resolved: 2 });
      const second = posted.entries.map((e) => e.entry_number);
      expect(second.filter((n) => postedEntries.includes(n))).toEqual([]);
      expect(second.map(entryOf).sort()).toEqual([
        '2025-12-31 1130 Dr 48.00 1111 Cr 48.00', '2025-12-31 6310 Dr 300.00 1111 Cr 300.00',
      ]);

      // One fee in the balances, three passes in the columns: on 1111, the
      // 16,240 of step 4·230 + 348 of the mirrors, and its 65,773.33 + 2 × 348.
      const tb = rowsOf<{ account_code: string; debit_total: string; credit_total: string; net_change: string }>(
        ok(['report', 'trial-balance', 'show', '--period', '2025-12', '--json'])
      );
      expect(Object.fromEntries(['1111', '1130', '6310'].map((code) => {
        const row = tb.find((r) => r.account_code === code);
        return [code, [row?.debit_total, row?.credit_total, row?.net_change].map(money).join(' ')];
      }))).toEqual({ '1111': '16588.00 66469.33 -49881.33', '1130': '4256.00 1114.67 3141.33', '6310': '600.00 300.00 300.00' });

      // The range was reused, not opened as a second session, and all of it
      // happened with December open: its hard close is step 6.
      expect(rowsOf<{ status: string; variance: string; open_items: number }>(ok(['bank', 'reconciliation', 'list', '--json'])))
        .toEqual([expect.objectContaining({ account: BANK_ACCOUNT, status: 'posted', variance: '0.00', open_items: 0 })]);
      expect(rowsOf<{ period_name: string; status: string }>(ok(['period', 'list', '--json']))
        .find((p) => p.period_name === 'December 2025')?.status).toBe('open');
    }, STEP_TIMEOUT_MS);
  });

  // THE FORTNIGHT IS JANUARY 2026'S (MNE-001-414; decided on 2026-11-15 in
  // #311). The payroll law of the repository starts on 2026-01-01: there is no
  // 2025 fortnightly tariff and no 2025 subsidy, so a December fortnight would
  // be refused, and none is loaded. Both employees are hired on 2026-01-01, so
  // December's close accrues nothing for them, and the fortnight moves no
  // December figure: step 5·238 reads December's trial balance before and
  // after it. The fortnight carries an aguinaldo and a vacation premium so
  // that both ISR caps are read in January, where the 2025 UMA still rules.
  // The state rate is captured with `isn rate set`: the ISN table is a global
  // catalog, so `apartarCatalogos` gives it back as it was when the section ends.
  describe('5 · payroll', () => {
    apartarCatalogos('mx_isn_tasas_estatales');
    const PAYROLL_STATE = 'JAL';
    // Two workers paid by the day, 15 days each. SBC = daily × 383 / 365 (15
    // days of aguinaldo and 25 % of 12 vacation days): an input, not a figure.
    // The salaried one is also paid an aguinaldo; the low earner a vacation premium.
    const STAFF = [
      { employee_number: 'N-001', first_name: 'Andrea', last_name: 'Pena Molina', rfc: 'PEMA900101AB1',
        curp: 'PEMA900101MJCNLN01', nss: '12345678901', sbc: 1049.32,
        earnings: [{ earning_type: 'salary', amount: 15000, cfdi_clave_sat: '001' },
          { earning_type: 'aguinaldo', amount: 5000, cfdi_clave_sat: '002' }] },
      { employee_number: 'N-002', first_name: 'Bruno', last_name: 'Lopez Soto', rfc: 'LOSB920202CD2',
        curp: 'LOSB920202HJCPTR02', nss: '10987654321', sbc: 335.78,
        earnings: [{ earning_type: 'salary', amount: 4800, cfdi_clave_sat: '001' },
          { earning_type: 'prima_vacacional', amount: 2000, cfdi_clave_sat: '021' }] },
    ] as const;
    // By hand. In January 2026 the UMA is still 2025's, 113.14 a day:
    //   aguinaldo exempt        30 × 113.14 = 3,394.20; N-001's ISR base is
    //                           15,000 + (5,000 − 3,394.20) = 16,605.80
    //   vacation premium exempt 15 × 113.14 = 1,697.10; N-002's ISR base is
    //                           4,800 + (2,000 − 1,697.10) = 5,102.90
    //   subsidy  15.59 % × 113.14 × 30.4 = 536.21 a month, × 15 / 30.4 = 264.58
    //            (producto_al_centavo, the default). Only N-002 earns it: its
    //            base is 10,205.80 a month, under the cap of 11,492.66; N-001's
    //            33,211.60 is over it
    //   ISN      3 % of the gross, 20,000 + 6,800 = 26,800: 804.00
    const YEAR_END_BONUS_EXEMPT = '3394.20';
    const VACATION_PREMIUM_EXEMPT = '1697.10';
    const ISR_BASE = { 'N-001': '16605.80', 'N-002': '5102.90' } as const;
    const SUBSIDY = { 'N-001': '0.00', 'N-002': '264.58' } as const;
    const GROSS = { 'N-001': '20000.00', 'N-002': '6800.00' } as const;
    const ISN_RATE = '0.03';
    const ISN = '804.00';
    let payRunId = '';

    it('hires two employees and runs and posts a fortnight of January 2026: ISR with subsidy, IMSS, INFONAVIT, ISN, entry and SUA — MNE-001-061, MNE-001-066, MNE-001-068, MNE-001-069, MNE-001-070', () => {
      const december = (): string =>
        JSON.stringify(rowsOf(ok(['report', 'trial-balance', 'show', '--period', '2025-12', '--json'])));
      const decemberBefore = december();
      ok(['year', 'create', '2026']);
      const [schedule] = rowsOf<{ id: string }>(ok(['pay-schedule', 'create', '--name', 'Quincenal',
        '--frequency', 'quincenal', '--country', 'MX', '--first-start', '2026-01-01', '--json']));
      const [period] = rowsOf<{ id: string; start: string; end: string; pay_date: string; tax_year: number }>(
        ok(['pay-period', 'create', '--schedule', schedule.id, '--count', '1', '--json'])
      );
      expect(period).toMatchObject({ start: '2026-01-01', end: '2026-01-15', pay_date: '2026-01-15', tax_year: 2026 });

      const inputs = STAFF.map(({ earnings, ...person }) => {
        const file = path.join(workDir, `${person.employee_number}.json`);
        fs.writeFileSync(file, JSON.stringify({ ...person, riesgo_puesto: '01', tipo_regimen_sat: '02',
          work_state: PAYROLL_STATE, salary_type: 'salary', currency_code: 'MXN' }));
        const [hired] = rowsOf<{ id: string }>(ok(['employee', 'create', '--file', file, '--country', 'MX',
          '--hire-date', '2026-01-01', '--pay-schedule', schedule.id, '--json']));
        return { employee_id: hired.id, earnings };
      });
      const inputsFile = path.join(workDir, 'fortnight-2026-01-1.json');
      fs.writeFileSync(inputsFile, JSON.stringify({ employee_inputs: inputs }));

      // The work-risk premium is the registration's (MNE-001-927): without it the run is refused. This
      // firm is new, so it pays the mean of its class, class I (LSS art. 73), until February 2027.
      ok(['entity', 'edit', entityId, '--imss-registration', 'A1234567895']);
      ok(['entity', 'risk-premium', 'add', entityId, '--kind', 'class_mean', '--class', 'I', '--since', '2026-01-01',
        '--until', '2027-02-28', '--source', 'Employer registration notice (synthetic)']);

      const [created] = rowsOf<{ id: string; status: string; tax_year: number }>(
        ok(['pay-run', 'create', '--period', period.id, '--json'])
      );
      expect(created).toMatchObject({ status: 'draft', tax_year: 2026 });
      payRunId = created.id;
      const [calculated] = rowsOf<{ status: string; employees: number; gross: string }>(
        ok(['pay-run', 'calculate', payRunId, '--file', inputsFile, '--json'])
      );
      expect({ ...calculated, gross: money(calculated.gross) })
        .toMatchObject({ status: 'calculated', employees: 2, gross: '26800.00' });

      // With no rate for Jalisco the approval would owe an ISN it cannot
      // compute: its rehearsal refuses, naming the state, and writes nothing.
      const unrated = mnemosine(['pay-run', 'approve', payRunId, '--dry-run', '--json']);
      expect(unrated.status, unrated.out + unrated.err).toBe(4);
      expect(rowsOf<{ findings: { code: string }[] }>(unrated)[0].findings.map((h) => h.code))
        .toContain('isn_sin_tasa_capturada');
      // A synthetic rate for a synthetic month: the basis says so, and cites no law.
      ok(['isn', 'rate', 'set', PAYROLL_STATE, ISN_RATE, '--effective-from', '2026-01-01',
        '--legal-basis', 'Synthetic rate of the MVP month spec; not a citation of state law', '-y', '--json']);
      // `isn calculate --json` publishes its keys in Spanish; they are read as printed, never renamed.
      const isn = rowsOf<Record<string, string>>(ok(['isn', 'calculate', '--run', payRunId, '--json']));
      expect(isn.map((r) => [r['estado'], money(r['base']), new Decimal(r['tasa']).toString(), money(r['importe']), r['trabajadores']]))
        .toEqual([[PAYROLL_STATE, '26800.00', ISN_RATE, ISN, 2]]);

      const [approved] = rowsOf<{ status: string; liabilities: { tax_type: string; amount: string }[] }>(
        ok(['pay-run', 'approve', payRunId, '--yes', '--json'])
      );
      expect(approved.status).toBe('approved');
      const owed = (tax: string): string =>
        approved.liabilities.filter((l) => l.tax_type === tax)
          .reduce((s, l) => s.plus(l.amount), new Decimal(0)).toFixed(2);
      expect(owed('isn')).toBe(ISN);
      expect(new Decimal(owed('imss_employer')).gt(0)).toBe(true);

      const [posted] = rowsOf<{ mode: string; entry_date: string; total_debits: string; total_credits: string }>(
        ok(['pay-run', 'post', payRunId, '--method', 'direct_deposit', '--post', '--yes', '--json'])
      );
      expect(posted).toMatchObject({ mode: 'posted', entry_date: '2026-01-15' });
      expect(money(posted.total_credits)).toBe(money(posted.total_debits));

      // The quota sheet of January (MNE-001-929: not the SUA import file, and
      // its first line says so): then one line per worker, NSS first, and its
      // employer IMSS and INFONAVIT (cents, after NSS, RFC, CURP and the names,
      // 123, then SBC 8 and days 2) are what the approval wrote as owed.
      const sua = path.join(workDir, 'cotejo_cuotas_2026-01.txt');
      const [exported] = rowsOf<{ employee_count: number; findings: unknown[] }>(
        ok(['imss', 'sua', 'export', '--period', '2026-01', '-o', sua, '--json'])
      );
      expect(exported).toMatchObject({ employee_count: 2, findings: [] });
      const [note, ...lines] = fs.readFileSync(sua, 'utf8').split('\r\n').filter(Boolean);
      expect(note).toMatch(/^# .*2026-01.*NO es el archivo de importación del SUA/);
      expect(lines.map((l) => l.slice(0, 11)).sort()).toEqual(STAFF.map((s) => s.nss).sort());
      const cents = (at: number): string =>
        lines.reduce((s, l) => s.plus(new Decimal(l.slice(at, at + 10)).div(100)), new Decimal(0)).toFixed(2);
      expect(cents(133)).toBe(owed('imss_employer'));
      expect(cents(153)).toBe(owed('infonavit_employer'));

      expect(december(), 'the January fortnight moved a December figure').toBe(decemberBefore);
    }, STEP_TIMEOUT_MS);

    it('the fortnight figures match the hand-computed ones: aguinaldo and vacation premium exempt, and the January 2026 subsidy — MNE-001-062, MNE-001-063, MNE-001-064', () => {
      const slips = rowsOf<{ id: string; employee: string }>(ok(['payslip', 'list', '--run', payRunId, '--json']));
      expect(slips.map((s) => s.employee)).toEqual(['N-001', 'N-002']);
      type Line = { kind: string; concept: string; amount: string; base: string };
      const figures = Object.fromEntries(slips.map(({ id, employee }) => {
        const [slip] = rowsOf<{ gross: string; lines: Line[] }>(ok(['payslip', 'show', id, '--json']));
        const tax = (concept: string): Line | undefined =>
          slip.lines.find((l) => l.kind === 'tax' && l.concept === concept);
        const isrBase = money(tax('isr')?.base);
        return [employee, {
          gross: money(slip.gross),
          isrBase,
          exempt: new Decimal(slip.gross).minus(isrBase).toFixed(2),
          subsidy: money(tax('subsidio_empleo')?.amount ?? '0'),
        }];
      }));
      expect(figures).toEqual({
        'N-001': { gross: GROSS['N-001'], isrBase: ISR_BASE['N-001'], exempt: YEAR_END_BONUS_EXEMPT, subsidy: SUBSIDY['N-001'] },
        'N-002': { gross: GROSS['N-002'], isrBase: ISR_BASE['N-002'], exempt: VACATION_PREMIUM_EXEMPT, subsidy: SUBSIDY['N-002'] },
      });
    }, STEP_TIMEOUT_MS);
  });

  describe('6 · month-end close', () => {
    it('the checklist flags an entity with no fixed assets while 1220 carries the computers, and the asset is registered — MNE-001-020, MNE-001-021', () => {
      // The computers were bought in step 3, on 12-01: 1220 holds their 36,000
      // and no asset is registered yet.
      // A finding, not a pass: warning weight, so only --strict makes it fail.
      const flagged = mnemosine(['closing', 'check', '--period', 'December 2025',
        '--check', 'depreciation-posted', '--strict', '--json']);
      expect(flagged.status, flagged.out + flagged.err).toBe(4);
      expect(rowsOf<{ is_complete: boolean; details: string }>(flagged)[0]).toMatchObject({
        is_complete: false,
        details: '0 fixed assets registered, but the fixed-asset accounts carry 36000.00 at 2025-12-31: ' +
          'register them (asset create) so the month can be depreciated',
      });

      ok(['asset', 'create', 'Laptops', '--category', 'Equipo de Cómputo', '--cost', '36000.00',
        '--acquired', '2025-12-01', '--capitalized', 'yes']);
    }, STEP_TIMEOUT_MS);

    it('conducts the close of December, posts its depreciation, and seals a balanced dossier', () => {
      // December shares its start month with period 13 ("Year-end adjustments 2025"),
      // so the close leaves refuse 2025-12 and the month is named (MNE-001-087).
      const run = ok(['closing', 'run', 'December 2025', '-y']).out;
      expect(run).toMatch(/December 2025\s+completed/);
      expect(run).toContain('1 asset(s) depreciated');
      // `closing run` ends with the seal (#99, MNE-001-049): the carry-forward
      // into period 13 lives only in the hard close.
      expect(run).toContain('period hard-closed; balances carried into');
      const periods = rowsOf<{ period_name: string; status: string }>(ok(['period', 'list', '--json']));
      expect(periods.find((p) => p.period_name === 'December 2025')?.status).toBe('hard_close');

      const pack = ok(['closing', 'pack', 'generate', 'December 2025', '--json']);
      const [sealed] = rowsOf<{ debit: string; credit: string; balanced: boolean }>(pack);
      expect(money(sealed.debit)).toBe(SEALED_DEBITS);
      expect(money(sealed.credit)).toBe(SEALED_DEBITS);
      expect(sealed.balanced).toBe(true);
    }, STEP_TIMEOUT_MS);

    it('closes the 2025 fiscal year into period 13: `balance generate --closing` nets to 0 and the closing entries are not in December — MNE-001-046', () => {
      // Period 13 is closed by `close`, not by `closing run`, whose monthly
      // depreciation does not look at the period's type and could book the
      // 900 a second time (the plan of #311). Named in full: 2025-12 is
      // December's too. Its hard close is what posts the closing entries.
      const yearEnd = 'Year-end adjustments 2025';
      const december = (): string =>
        JSON.stringify(rowsOf(ok(['report', 'trial-balance', 'show', '--period', '2025-12', '--json'])));
      const decemberBefore = december();
      expect(ok(['close', '--period', yearEnd, '--yes']).out).toContain(`✔ ${yearEnd} is now soft_close`);
      // MNE-001-869: the seal waits for the three attestations a person signs.
      const unsigned = mnemosine(['close', '--period', yearEnd, '--hard', '--yes', '--json']);
      // With --json, close prints its readiness on stdout and exits 1 when the period cannot close.
      expect(unsigned.status).toBe(1);
      const readiness = JSON.parse(unsigned.out) as { canClose: boolean; blockingIssues: string[] };
      expect(readiness.canClose).toBe(false);
      expect(readiness.blockingIssues.join('\n')).toMatch(
        /Not signed for the fiscal year: going_concern \(NIF A-2, going concern uncertainties\), subsequent_events/
      );
      for (const kind of ['going_concern', 'subsequent_events', 'inflationary_environment']) {
        const [signed] = rowsOf<{ kind: string; year: number; source: string }>(
          ok(['closing', 'attestation', 'record', kind, '2025', '--text', `${kind} reviewed by the controller.`, '--json'])
        );
        expect(signed).toMatchObject({ kind, year: 2025 });
      }
      const sealed = ok(['close', '--period', yearEnd, '--hard', '--yes']).out;
      expect(sealed).toContain(`✔ ${yearEnd} is now hard_close`);
      expect(sealed).toMatch(/Beginning balances carried into: January 2026$/m);

      // By hand, the year's result is December's: the opening of 01-01 moved
      // no income or expense. The first entry sweeps them into 3900: 4100 Dr
      // 23,000, and 3900 Dr 28,880 for the expenses (27,650 + 900 + 30 + 300),
      // against 4400 Cr 1,000, 3900 Cr 22,000 and the expenses' own credits:
      // 23,000 + 28,880 = 51,880 a side. The second takes the loss, 28,880
      // − 22,000 = 6,880, from 3900 to 3300 (`destino_del_resultado_del_ejercicio`
      // by default: the result waits in 3300 for the shareholders' meeting).
      const closing = rowsOf<{ entry_date: string; entry_type: string; source_type: string; total_debits: string }>(
        ok(['entry', 'list', '--all', '--json'])
      ).filter((e) => e.entry_type === 'closing');
      expect(closing.map((e) => `${e.entry_date} ${e.source_type} ${money(e.total_debits)}`).sort())
        .toEqual(['2025-12-31 period_close 51880.00', '2025-12-31 period_close 6880.00']);
      // Dated 12-31 and booked into period 13: December reads as it did.
      expect(december(), 'the closing entries moved a December figure').toBe(decemberBefore);

      // Month 13 of the Anexo 24: SaldoIni is December's ending, the movement
      // is the closing entries alone, and every income and expense account
      // ends at zero. A parent declares its subaccounts: 6100 holds 27,650 of
      // its own and its 6140 and 6150 (28,580), 6000 adds 6310, 3000 adds the
      // two sweeps of 3900 and 3300 (Debe 28,880 + 6,880, Haber 28,880) and
      // ends at the 98,120 of equity.
      const file = path.join(workDir, 'balanza-2025-13.xml');
      const [receipt] = rowsOf<Record<string, unknown>>(
        ok(['e-accounting', 'balance', 'generate', '--period', '2025', '--closing', '--yes', '-o', file, '--json'])
      );
      expect(receipt).toMatchObject({ mes: '13', cierre: true, periodo: yearEnd, tipo_envio: 'N' });
      const xml = fs.readFileSync(file, 'utf-8');
      expect(validateAgainstOfficialXsd(xml, 'trialBalance')).toEqual({ valid: true, errors: [] });
      const rows = anexo24Rows(xml, 'BCE:Ctas');
      const line = (r: Record<string, string>): string => `${r.SaldoIni} ${r.Debe} ${r.Haber} ${r.SaldoFin}`;
      const moved = Object.fromEntries(Object.entries(rows)
        .filter(([, r]) => r.Debe !== '0.00' || r.Haber !== '0.00').map(([code, r]) => [code, line(r)]));
      expect(moved).toEqual({
        '3000': '105000.00 35760.00 28880.00 98120.00',
        '3300': '0.00 6880.00 0.00 -6880.00',
        '3900': '0.00 28880.00 28880.00 0.00',
        '4000': '22000.00 23000.00 1000.00 0.00',
        '4100': '23000.00 23000.00 0.00 0.00',
        '4400': '1000.00 0.00 1000.00 0.00',
        '6000': '28880.00 0.00 28880.00 0.00',
        '6100': '28580.00 0.00 28580.00 0.00',
        '6140': '900.00 0.00 900.00 0.00',
        '6150': '30.00 0.00 30.00 0.00',
        '6310': '300.00 0.00 300.00 0.00',
      });
      // Nothing else moved: the balance sheet opens and ends period 13 where December left it.
      for (const [code, r] of Object.entries(rows)) {
        if (!(code in moved)) expect(r.SaldoFin, `account ${code} in month 13`).toBe(r.SaldoIni);
      }
      expect(line(rows['1110'])).toBe(`${STATEMENT_CLOSING} 0.00 0.00 ${STATEMENT_CLOSING}`);
    }, STEP_TIMEOUT_MS);
  });

  describe('7 · financial statements, to the cent', () => {
    it('trial balance, income statement, balance sheet and cash flow match the hand figures', () => {
      // A period's trial balance has a beginning, so its ending balance is
      // `final_balance`; `net_change` is the month's movement (MNE-001-126).
      const tb = rowsOf<{ account_code: string; final_balance: string; debit_total: string; credit_total: string }>(
        ok(['report', 'trial-balance', 'show', '--period', '2025-12', '--exclude-zero', '--json'])
      );
      for (const [code, expected] of Object.entries(ENDING)) {
        expect(money(tb.find((r) => r.account_code === code)?.final_balance), `ending balance of ${code}`).toBe(expected);
      }
      const debits = tb.reduce((s, r) => s.plus(r.debit_total), new Decimal(0));
      const credits = tb.reduce((s, r) => s.plus(r.credit_total), new Decimal(0));
      expect(credits.toFixed(2)).toBe(debits.toFixed(2));

      const is = rowsOf<StatementRow>(ok(['report', 'income-statement', 'show', '--period', '2025-12', '--json']));
      expect(lineOf(is, (r) => r.section === 'revenue' && r.line === 'total')).toBe(NET_SALES);
      expect(lineOf(is, (r) => r.section === '' && r.line === 'total')).toBe(NET_INCOME);

      const bs = rowsOf<StatementRow>(ok(['report', 'balance-sheet', 'show', '--as-of', '2025-12-31', '--json']));
      expect(lineOf(bs, (r) => r.section === 'assets' && r.line === 'total')).toBe(TOTAL_ASSETS);
      expect(lineOf(bs, (r) => r.section === 'liabilities' && r.line === 'total')).toBe(TOTAL_LIABILITIES);
      expect(lineOf(bs, (r) => r.section === 'equity' && r.line === 'total')).toBe(TOTAL_EQUITY);

      const cf = rowsOf<StatementRow>(ok(['cashflow', 'generate', '--period', '2025-12', '--json']));
      expect(lineOf(cf, (r) => r.section === 'operating' && r.line === 'total')).toBe(OPERATING_CASH);
      expect(lineOf(cf, (r) => r.section === 'investing' && r.line === 'total')).toBe(INVESTING_CASH);
      expect(lineOf(cf, (r) => r.section === 'financing' && r.line === 'total')).toBe(FINANCING_CASH);
      expect(lineOf(cf, (r) => r.line === 'residue')).toBe('0.00');
    }, STEP_TIMEOUT_MS);

    it('the trial balance by --level rolls its subaccounts up into their parent — MNE-001-050', () => {
      type TbRow = { account_code: string; debit_total: string; credit_total: string; net_change: string; final_balance: string };
      const detail = rowsOf<TbRow>(ok(['report', 'trial-balance', 'show', '--period', '2025-12', '--json']));
      const leveled = ok(['report', 'trial-balance', 'show', '--period', '2025-12', '--level', '3', '--json']);
      expect(leveled.err).not.toContain('OUT OF BALANCE');
      const tb = rowsOf<TbRow>(leveled);
      const cash = tb.find((r) => r.account_code === '1110');

      // By hand: every cash movement of the month sits in the subtree of 1110,
      // whichever of its accounts it landed on (MNE-001-039). Debits: the
      // issued REP's 9,280, the 5,800 receipt and the 1,160 advance, since the
      // opening is January's; credits: the 36,000
      // computers, the 5,800 payment, the REP's 9,280, the two PUE paid,
      // 1,160 each, and the edge cases: 1,200 + 450 + 1,190 + 9,533.33. The
      // bank fee and its IVA were credited twice, 2 × 348, and debited once,
      // by the mirrors of the reopening: 16,240 + 348 and 65,773.33 + 696.
      // 100,000 + 16,588 − 66,469.33 = 50,118.67, the ending of 1111.
      expect(money(cash?.debit_total)).toBe('16588.00');
      expect(money(cash?.credit_total)).toBe('66469.33');
      expect(money(cash?.final_balance)).toBe(ENDING['1111']);

      // And against the detail balanza: 1110 is itself plus 1111, 1112 and
      // 1115, its children in the seeded chart (issue #100: 1110 = 1111 + 1112).
      for (const col of ['debit_total', 'credit_total', 'net_change', 'final_balance'] as const) {
        const subtree = detail
          .filter((r) => ['1110', '1111', '1112', '1115'].includes(r.account_code))
          .reduce((s, r) => s.plus(r[col]), new Decimal(0));
        expect(money(cash?.[col]), `1110 ${col}`).toBe(subtree.toFixed(2));
      }
      // 1000 → 1100 → 1110 → 1111: the leaves are level 4, so the cut hides
      // them and their money is printed once, inside 1110.
      expect(tb.some((r) => ['1111', '1112', '1115'].includes(r.account_code))).toBe(false);
      // The CUFIN pair of the migration never reached the ledger (MNE-001-484).
      expect(detail.filter((r) => ['8100', '8200'].includes(r.account_code))).toEqual([]);
    }, STEP_TIMEOUT_MS);
  });

  describe('8 · monthly obligations', () => {
    /** The order number of the synthetic audit (AF) the request files answer. */
    const AUDIT = ['--request-type', 'AF', '--order-number', 'ABC1234567/25'];

    it('the Anexo 24 chart and trial balance XML validate against their XSD, and 1110 declares its subaccount 1111 — MNE-001-047', () => {
      // The seeded accounts carry no SAT grouping code (the chart import of
      // step 1·189 created 1320 with its own and rewrote nothing), and the
      // panel's default refuses a catalog with an account that lacks one:
      // exit 4, and no file.
      const chart = path.join(workDir, 'catalogo-2025-12.xml');
      const generate = ['e-accounting', 'catalog', 'generate', '--period', '2025-12', '-o', chart, '--json'];
      const refused = mnemosine(generate);
      expect(refused.status, refused.out + refused.err).toBe(4);
      // The receipt keeps the service's Spanish keys, read as printed.
      const [blocked] = rowsOf<Record<string, Record<string, string>[]>>(refused);
      expect(blocked['hallazgos'].map((h) => h['regla'])).toEqual(['CAT-SIN-AGRUPADOR-BLOQUEA']);
      expect(fs.existsSync(chart)).toBe(false);

      // The firm files the accounts it moved and their parents (a panel
      // option, `las_que_se_mueven`), and gives each its code of the SAT's
      // agrupador. Moved up to 12-31: the eight of the opening, December's,
      // and 3300 and 3900, which the closing entries of 12-31 moved.
      ok(['pending', 'define', 'anexo24_niveles_a_presentar', 'las_que_se_mueven'], 'ingest');
      const GROUPING: Record<string, string> = {
        '1000': '100', '1100': '100.01', '1110': '102', '1111': '102.01', '1120': '105.01',
        '1130': '118.01', // IVA acreditable pagado
        '1135': '119.01', // IVA pendiente de pago
        '1200': '100.02', '1220': '156.01', '1290': '171.05', '1300': '100.02',
        '2000': '200', '2100': '200.01', '2110': '201.01',
        '2120': '208.01', // IVA trasladado cobrado
        '2125': '209.01', // IVA trasladado no cobrado
        '2141': '216.04', // ISR retenido por servicios profesionales
        '2142': '216.10', // IVA retenido
        '2150': '206.01', // anticipo de cliente nacional
        '3000': '300', '3100': '301.01', '3200': '304.01', '3300': '305', '3900': '306.01',
        '4000': '400', '4100': '401.01', '4400': '402.01',
        '6000': '600', '6100': '603', '6140': '613.05', '6150': '603.58', '6310': '701.10',
      };
      const csv = path.join(workDir, 'agrupador.csv');
      fs.writeFileSync(csv, ['code,value', ...Object.entries(GROUPING).map(([code, value]) => `${code},${value}`)].join('\n'));
      ok(['account', 'map', 'import', csv, '--scheme', 'sat-agrupador']);

      ok(generate);
      const catalog = fs.readFileSync(chart, 'utf-8');
      expect(validateAgainstOfficialXsd(catalog, 'chart')).toEqual({ valid: true, errors: [] });
      // The 32 accounts mapped here, 1320 with the code the opening gave it, and 1137 with the one its seed gives it (MNE-001-909).
      const declared = anexo24Rows(catalog, 'catalogocuentas:Ctas');
      expect(Object.fromEntries(Object.entries(declared).map(([code, r]) => [code, r.CodAgrup])))
        .toEqual({ ...GROUPING, '1137': '119.01', '1320': '184.02' });
      // Every SubCtaDe names an account the same file declares.
      for (const r of Object.values(declared)) if (r.SubCtaDe) expect(declared, r.NumCta).toHaveProperty(r.SubCtaDe);

      // December's trial balance, by the same answer of the panel: an account
      // of the catalog per row. 1110 declares 1111 inside it, the bank of the
      // month (16,588.00 in, 66,469.33 out, as step 7 has it); 1112 moved
      // nothing all year and is not filed.
      const trialBalance = path.join(workDir, 'balanza-2025-12.xml');
      ok(['e-accounting', 'balance', 'generate', '--period', '2025-12', '-o', trialBalance, '--json']);
      const filed = fs.readFileSync(trialBalance, 'utf-8');
      expect(validateAgainstOfficialXsd(filed, 'trialBalance')).toEqual({ valid: true, errors: [] });
      const rows = anexo24Rows(filed, 'BCE:Ctas');
      for (const code of Object.keys(rows)) expect(declared, `${code} of the trial balance`).toHaveProperty(code);
      const line = (r: Record<string, string> | undefined): string => `${r?.SaldoIni} ${r?.Debe} ${r?.Haber} ${r?.SaldoFin}`;
      expect(line(rows['1110'])).toBe(`${BANK_BASELINE} 16588.00 66469.33 ${STATEMENT_CLOSING}`);
      expect(line(rows['1110'])).toBe(line(rows['1111']));
      expect(rows).not.toHaveProperty('1112');
    }, STEP_TIMEOUT_MS);

    it('the journal XML of the month (`voucher generate`) is delivered with a payment node on every voucher a registered payment moved, once the firm completes their traces from the CEP, and on the computers typed as an entry — MNE-001-054, MNE-001-568, MNE-001-569, MNE-001-570, MNE-001-595, #532', () => {
      type Finding = { check: string; severity: string; voucher: string; detail: string };
      type Receipt = { deliverable: boolean; vouchers: number; with_payment_trace: number; findings: Finding[] };
      const file = path.join(workDir, 'polizas-2025-12.xml');
      const generate = ['e-accounting', 'voucher', 'generate', '--period', '2025-12', ...AUDIT, '-o', file, '--yes', '--json'];
      const untraced = (r: Receipt): Finding[] => r.findings.filter((f) => f.check === 'poliza-con-dinero-sin-rastro');
      const paid = new Set<string>(TRANSFERS.map((t) => t.payment));

      // By hand, December has 18 vouchers that move 1111: the eleven payments
      // of TRANSFERS, and seven that no payment stands behind (the computers,
      // typed as an entry; the fee and its IVA, posted twice by the
      // reconciliation; and the two mirrors of its reopening). Under the
      // panel's default, `block`, every one of them stops the file: exit 4,
      // and nothing written.
      const refused = mnemosine(generate);
      expect(refused.status, refused.out + refused.err).toBe(4);
      expect(fs.existsSync(file)).toBe(false);
      const [blocked] = rowsOf<Receipt>(refused);
      expect(blocked).toMatchObject({ deliverable: false, with_payment_trace: 0 });
      expect(untraced(blocked)).toHaveLength(18);
      expect(untraced(blocked).every((f) => f.severity === 'blocking')).toBe(true);
      // Each registered payment's finding prescribes the leaf that completes
      // it, named by its number: the vendor side asks first for the
      // destination account, a receipt for our bank account. It never sends
      // the reader back to `payment create` or `receipt record`, which would
      // pay a second time. The voucher it names is the payment's own entry.
      const voucherOf: Record<string, string> = {};
      for (const f of untraced(blocked)) {
        const named = /`(payment|receipt) trace record ((?:V?PMT)-2025-\d{5}) (--to-account|--bank) /.exec(f.detail);
        if (named) voucherOf[named[2]] = f.voucher;
      }
      expect(Object.keys(voucherOf).sort()).toEqual([...paid].sort());
      for (const t of TRANSFERS) {
        const flag = t.payment.startsWith('V') ? `payment trace record ${t.payment} --to-account` : `receipt trace record ${t.payment} --bank`;
        expect(untraced(blocked).find((f) => f.voucher === voucherOf[t.payment])?.detail).toContain(flag);
      }
      const unpaid = untraced(blocked).filter((f) => !Object.values(voucherOf).includes(f.voucher));
      expect(unpaid.every((f) => f.detail.includes('anexo24_voucher_money_without_trace'))).toBe(true);
      type Entry = { entry_number: string; entry_date: string; description: string; total_debits: string };
      const entries = rowsOf<Entry>(ok(['entry', 'list', '--all', '--json']));
      const described = (n: string): string => {
        const e = entries.find((x) => x.entry_number === n);
        // A mirror names the session it reopened by its id, which no hand can write: the id goes.
        return `${e?.entry_date.slice(0, 10)} ${money(e?.total_debits)} ` +
          (e?.description ?? '').replace(/^Reversal of JE-\d{4}-\d{5}: bank reconciliation \S+ reopened · .*$/, 'Reversal: the reconciliation reopened');
      };
      const fee = 'Conciliación bancaria 2025-12-31 · BBVA Operativa MXN';
      expect(unpaid.map((f) => described(f.voucher)).sort()).toEqual([
        '2025-12-01 36000.00 Computer equipment',
        `2025-12-31 300.00 ${fee} · comision`,
        `2025-12-31 300.00 ${fee} · comision`,
        '2025-12-31 300.00 Reversal: the reconciliation reopened',
        `2025-12-31 48.00 ${fee} · iva-comision`,
        `2025-12-31 48.00 ${fee} · iva-comision`,
        '2025-12-31 48.00 Reversal: the reconciliation reopened',
      ].sort());

      // Of the seven, the computers and the fee's four entries can take a
      // trace of their own, so their finding names `entry trace record` with
      // the entry's number (MNE-001-1285). The two mirrors never do.
      const computers = unpaid.find((f) => described(f.voucher) === '2025-12-01 36000.00 Computer equipment')?.voucher ?? '';
      for (const f of unpaid) {
        expect(f.detail.includes('entry trace record'), described(f.voucher)).toBe(!described(f.voucher).includes('Reversal'));
      }
      expect(untraced(blocked).find((f) => f.voucher === computers)?.detail).toContain(`entry trace record ${computers} --bank <cuenta>`);

      // The firm answers the panel for those seven: they are delivered with
      // no node and named, as a bank's charge is, until the computers get
      // their trace below. The answer governs only the money with no payment
      // behind it: the eleven payments still block.
      ok(['pending', 'define', 'anexo24_voucher_money_without_trace', 'warn'], 'ingest');
      const stillBlocked = mnemosine(generate);
      expect(stillBlocked.status, stillBlocked.out + stillBlocked.err).toBe(4);
      const [eleven] = rowsOf<Receipt>(stillBlocked);
      expect(untraced(eleven).filter((f) => f.severity === 'blocking').map((f) => f.voucher).sort())
        .toEqual(Object.values(voucherOf).sort());
      expect(untraced(eleven).filter((f) => f.severity === 'warning').map((f) => f.voucher).sort())
        .toEqual(unpaid.map((f) => f.voucher).sort());

      // Our side of every transfer is the bank account's: its CLABE and its
      // c_Banco code, from the contract with the bank. One edit completes
      // all of them, since the file reads the account when it is generated.
      ok(['bank', 'account', 'edit', BANK_ACCOUNT, '--sat-bank-code', OUR_BANK_CODE, '--clabe', OUR_CLABE,
        '--reason', 'CLABE from the account contract', '--yes']);

      // Each payment, from its CEP: which bank account it went through, and
      // the other side's account and bank. December is hard-closed, and that
      // is said, not refused: the file is asked for after the close, and a
      // completion writes no figure (MNE-001-568). The entry list is the same
      // before and after.
      const ledgerBefore = JSON.stringify(rowsOf(ok(['entry', 'list', '--all', '--json'])));
      for (const t of TRANSFERS) {
        const vendorSide = t.payment.startsWith('V');
        const [done] = rowsOf<{ payment_number: string; journal_entry: string; period_status: string; filled: Record<string, string> }>(
          ok(vendorSide
            ? ['payment', 'trace', 'record', t.payment, '--to-account', t.clabe, '--to-bank', t.bank, '--bank', BANK_ACCOUNT,
              '--reason', `CEP of the SPEI of ${t.date}`, '--yes', '--json']
            : ['receipt', 'trace', 'record', t.payment, '--payer-bank', t.bank, '--payer-account', t.clabe, '--bank', BANK_ACCOUNT,
              '--reason', `CEP of the SPEI of ${t.date}`, '--yes', '--json'])
        );
        expect(done).toMatchObject({ payment_number: t.payment, journal_entry: voucherOf[t.payment], period_status: 'hard_close' });
        // An account is shown by its last four digits, the bank account by its name.
        expect(done.filled).toEqual(vendorSide
          ? { cuenta_destino: `…${t.clabe.slice(-4)}`, banco_destino_sat: t.bank, bank_account_id: BANK_ACCOUNT }
          : { cuenta_origen: `…${t.clabe.slice(-4)}`, banco_origen_sat: t.bank, bank_account_id: BANK_ACCOUNT });
      }
      // The computers went out by SPEI, typed as an entry: their trace has a
      // row of its own (MNE-001-595), recorded once from the CEP, in the same
      // hard-closed month, posting nothing.
      const [traced] = rowsOf<{ entry_number: string; outcome: string; period_status: string; recorded: Record<string, string> }>(
        ok(['entry', 'trace', 'record', computers, '--bank', BANK_ACCOUNT, '--method', 'transfer',
          '--to-account', COMPUTERS.clabe, '--to-bank', COMPUTERS.bank, '--beneficiary', COMPUTERS.name,
          '--beneficiary-rfc', COMPUTERS.rfc, '--reason', `CEP of the SPEI of ${COMPUTERS.date}`, '--yes', '--json'])
      );
      expect(traced).toEqual({
        entry_number: computers, outcome: 'recorded', method: 'transfer',
        recorded: {
          bank_account_id: BANK_ACCOUNT, cuenta_destino: '…2228', banco_destino_sat: '014',
          beneficiario: COMPUTERS.name, beneficiario_rfc: COMPUTERS.rfc,
        },
        period: '2025-12', period_status: 'hard_close', archived_voucher_files: 0, dry_run: false,
      });
      expect(JSON.stringify(rowsOf(ok(['entry', 'list', '--all', '--json']))), 'a completion posted something').toBe(ledgerBefore);

      // Delivered: exit 0, the file written, and it validates against
      // PolizasPeriodo 1.3. Nothing blocks; what is left are the six of the
      // panel's answer, named as warnings, and the one notice that the bank
      // codes were checked against the XSD's c_Banco and not against
      // `sat_bancos`, which no command seeds. Twelve nodes: the eleven
      // payments and the computers.
      const [delivered] = rowsOf<Receipt>(ok(generate));
      expect(delivered).toMatchObject({ deliverable: true, with_payment_trace: 12 });
      expect(delivered.findings.filter((f) => f.severity === 'blocking')).toEqual([]);
      expect(untraced(delivered).map((f) => `${f.voucher} ${f.severity}`).sort())
        .toEqual(unpaid.filter((f) => f.voucher !== computers).map((f) => `${f.voucher} warning`).sort());
      expect(untraced(delivered)).toHaveLength(6);
      expect(delivered.findings.filter((f) => f.check === 'banco-en-catalogo').map((f) => `${f.voucher}|${f.severity}`))
        .toEqual(['|warning']);
      const xml = fs.readFileSync(file, 'utf-8');
      expect(validateAgainstOfficialXsd(xml, 'journal')).toEqual({ valid: true, errors: [] });

      // Each voucher a payment moved carries its Transferencia on the bank's
      // line, with both national bank codes. Out of a vendor payment, we are
      // the origin and the vendor the beneficiary; into a receipt, the
      // customer's account is the origin. Either way Benef and RFC name the
      // counterparty, the «tercero vinculado» the XSD asks for (#856): the
      // customer's synthetic RFC, never ours.
      const voucher = (n: string): string =>
        xml.split('<PLZ:Poliza ').find((block) => block.includes(`NumUnIdenPol="${n}"`)) ?? '';
      for (const t of TRANSFERS) {
        const node = t.payment.startsWith('V')
          ? `<PLZ:Transferencia CtaOri="${OUR_CLABE}" BancoOriNal="${OUR_BANK_CODE}" CtaDest="${t.clabe}" BancoDestNal="${t.bank}" ` +
            `Fecha="${t.date}" Benef="${t.name}" RFC="${t.rfc}" Monto="${t.amount}" Moneda="MXN"/>`
          : `<PLZ:Transferencia CtaOri="${t.clabe}" BancoOriNal="${t.bank}" CtaDest="${OUR_CLABE}" BancoDestNal="${OUR_BANK_CODE}" ` +
            `Fecha="${t.date}" Benef="${t.name}" RFC="${t.rfc}" Monto="${t.amount}" Moneda="MXN"/>`;
        const block = voucher(voucherOf[t.payment]);
        expect(block, `${t.payment} in ${voucherOf[t.payment]}`).toContain(node);
        expect(block, t.payment).not.toContain(`RFC="${COMPANY_RFC}"`);
        // One node, on the line of 1111, after the CFDI that line carries (MNE-001-1284).
        expect(block.match(/<PLZ:(Transferencia|Cheque|OtrMetodoPago) /g), t.payment).toHaveLength(1);
        expect(block).toMatch(/<PLZ:Transaccion NumCta="1111"[^>]*>(?:\s*<PLZ:CompNal [^>]*>)*\s*<PLZ:Transferencia /);
      }
      // The computers' node, by hand: from our CLABE and BBVA to the vendor's
      // CLABE and Santander, on the entry's date, for what left 1111.
      expect(voucher(computers)).toContain(
        `<PLZ:Transferencia CtaOri="${OUR_CLABE}" BancoOriNal="${OUR_BANK_CODE}" CtaDest="014180000000002228" BancoDestNal="014" ` +
          'Fecha="2025-12-01" Benef="Equipos Sinteticos SA de CV" RFC="ESI010101AB1" Monto="36000.00" Moneda="MXN"/>'
      );
      expect(voucher(computers)).toMatch(/<PLZ:Transaccion NumCta="1111"[^>]*>\s*<PLZ:Transferencia /);
      // The six with no payment and no trace behind them carry no node at all.
      for (const f of unpaid.filter((x) => x.voucher !== computers)) {
        expect(voucher(f.voucher), f.voucher).not.toMatch(/<PLZ:(Transferencia|Cheque|OtrMetodoPago) /);
      }
    }, STEP_TIMEOUT_MS);

    it('the two auxiliaries of the month, by account and by folio, are produced on request and validate against their XSD — MNE-001-054', () => {
      // By account: each account December moved, from its beginning to its
      // ending in its own nature, with its lines. The beginnings are the
      // opening's; the endings are those of step 7 after the two closing
      // entries of period 13, which the SAT's schema has no other month for
      // (MNE-001-1283): income and expense at zero, 3900 back at zero, and in
      // 3300 the loss of 6,880.
      const byAccount = path.join(workDir, 'auxiliar-cuentas-2025-12.xml');
      ok(['e-accounting', 'subledger', 'generate', '--period', '2025-12', '--kind', 'accounts', ...AUDIT, '-o', byAccount, '--json']);
      const accounts = fs.readFileSync(byAccount, 'utf-8');
      expect(validateAgainstOfficialXsd(accounts, 'accountAuxiliary')).toEqual({ valid: true, errors: [] });
      const own = (v: string): string => new Decimal(v).abs().toFixed(2);
      const opening: Record<string, string> = { '1111': BANK_BASELINE, '1120': '3480.00', '1135': '320.00', '2110': '2320.00', '2125': '480.00' };
      const expected = Object.fromEntries(
        [...Object.keys(ENDING).filter((c) => !['1320', '3100', '3200'].includes(c)), '2150', '3300', '3900'].sort()
          .map((c) => [c, `${opening[c] ?? '0.00'} ${
            c === '3300' ? NET_INCOME : /^(2150|3900|[46])/.test(c) ? '0.00' : own(ENDING[c as keyof typeof ENDING])}`])
      );
      const declared = anexo24Rows(accounts, 'AuxiliarCtas:Cuenta');
      expect(Object.fromEntries(Object.entries(declared).map(([c, r]) => [c, `${r.SaldoIni} ${r.SaldoFin}`]))).toEqual(expected);
      // The bank's lines, by hand: in, the advance, the issued REP, the
      // receipt and the two mirrors of the reopening (5); out, the computers,
      // the bookshop twice, the hotel, the two PUE, the fees, the payment, the
      // REP and the fee with its IVA posted twice (13).
      const from = accounts.indexOf('NumCta="1111"');
      const bank = accounts.slice(from, accounts.indexOf('</AuxiliarCtas:Cuenta>', from));
      const details = [...bank.matchAll(/Debe="([^"]+)" Haber="([^"]+)"/g)];
      expect(details).toHaveLength(18);
      expect(details.reduce((s, [, d]) => s.plus(d), new Decimal(0)).toFixed(2)).toBe('16588.00');
      expect(details.reduce((s, [, , h]) => s.plus(h), new Decimal(0)).toFixed(2)).toBe('66469.33');

      // By folio: each voucher of December born from a CFDI, with its UUID,
      // its counterparty and its total. The issued PPD and its REP, the seven
      // received invoices posted, and the consultant's REP; a REP's total is
      // what it paid. The gardener's CFDI waits uncoded and has no voucher.
      // The six PUE bills are there twice, on one date: in the voucher of the
      // purchase and in the one of its payment (MNE-001-1284). The first CFDI
      // of each voucher is listed here; the vouchers of the two REPs name the
      // PPD document they pay after it.
      const byVoucher = path.join(workDir, 'auxiliar-folios-2025-12.xml');
      ok(['e-accounting', 'subledger', 'generate', '--period', '2025-12', '--kind', 'folios', ...AUDIT, '-o', byVoucher, '--json']);
      const vouchers = fs.readFileSync(byVoucher, 'utf-8');
      expect(validateAgainstOfficialXsd(vouchers, 'voucherAuxiliary')).toEqual({ valid: true, errors: [] });
      expect([...vouchers.matchAll(/Fecha="([^"]+)">\s*<RepAuxFol:ComprNal UUID_CFDI="([^"]+)" RFC="([^"]+)" MontoTotal="([^"]+)"/g)]
        .map(([, date, uuid, rfc, total]) => `${date} ${uuid.toUpperCase()} ${rfc} ${total}`)).toEqual([
        `2025-12-02 ${ISSUED_PPD_UUID} ${WHOLESALER_RFC} 9280.00`,
        `2025-12-03 ${ZERO_RATE_UUID} ${BOOKSHOP_RFC} 1200.00`,
        `2025-12-03 ${ZERO_RATE_UUID} ${BOOKSHOP_RFC} 1200.00`,
        `2025-12-04 ${EXEMPT_UUID} ${BOOKSHOP_RFC} 450.00`,
        `2025-12-04 ${EXEMPT_UUID} ${BOOKSHOP_RFC} 450.00`,
        `2025-12-09 ${LODGING_UUID} ${HOTEL_RFC} 1190.00`,
        `2025-12-09 ${LODGING_UUID} ${HOTEL_RFC} 1190.00`,
        `2025-12-10 ${PPD_UUID} ${CONSULTANT_RFC} 9280.00`,
        `2025-12-11 ${ISSUED_REP_UUID} ${WHOLESALER_RFC} 9280.00`,
        `2025-12-12 ${CLEANER_PUE_UUIDS[0]} ${CLEANER_RFC} 1160.00`,
        `2025-12-12 ${CLEANER_PUE_UUIDS[0]} ${CLEANER_RFC} 1160.00`,
        `2025-12-16 ${FEES_UUID} ${FEES_RFC} 9533.33`,
        `2025-12-16 ${FEES_UUID} ${FEES_RFC} 9533.33`,
        `2025-12-19 ${CLEANER_PUE_UUIDS[1]} ${CLEANER_RFC} 1160.00`,
        `2025-12-19 ${CLEANER_PUE_UUIDS[1]} ${CLEANER_RFC} 1160.00`,
        `2025-12-22 ${REP_UUID} ${CONSULTANT_RFC} 9280.00`,
      ]);
      const cfdisOn = (date: string): string[] =>
        [...(vouchers.split('<RepAuxFol:DetAuxFol ').filter((b) => b.includes(`Fecha="${date}"`)).join('')).matchAll(/UUID_CFDI="([^"]+)"/g)]
          .map(([, uuid]) => uuid.toUpperCase());
      expect(cfdisOn('2025-12-11')).toEqual([ISSUED_REP_UUID, ISSUED_PPD_UUID]);
      expect(cfdisOn('2025-12-22')).toEqual([REP_UUID, PPD_UUID]);
    }, STEP_TIMEOUT_MS);

    it('`diot export --layout sat` matches, byte for byte, the file written by hand — MNE-001-055, MNE-001-027', () => {
      // One record per vendor paid in December, by RFC, each field at its
      // number in the SAT's instructivo (§3.1 to §3.5): 1 third-party type
      // (04, national), 2 operation type (85, the panel's default: no vendor
      // declares one), 3 RFC, 12 the value of acts at 16 %, 22 its IVA paid,
      // 48 the IVA withheld, 50 exempt acts, 51 acts at 0 % and 54 the tax
      // effects (01). In whole pesos, by CFF art. 20: 1,066.67 is 1,067. Of
      // the fees' 1,600.00 the DIOT credits what was paid to the vendor, 533.33:
      // the rest waits for its remittance (LIVA art. 5o. fr. IV; MNE-001-909). The
      // cleaner's two PUE make one record; the hotel's ISH is no act of IVA.
      // The opening bill is unpaid and the bank's fee has no vendor: neither
      // is declared.
      const record = (fields: Record<number, string>): string =>
        Array.from({ length: 54 }, (_, i) => fields[i + 1] ?? '').join('|');
      const national = (rfc: string, fields: Record<number, string>): string =>
        record({ 1: '04', 2: '85', 3: rfc, ...fields, 54: '01' });
      const DIOT_2025_12 = [
        national(CONSULTANT_RFC, { 12: '8000', 22: '1280' }),
        national(FEES_RFC, { 12: '10000', 22: '533', 48: '1067' }),
        national(HOTEL_RFC, { 12: '1000', 22: '160' }),
        national(BOOKSHOP_RFC, { 50: '450', 51: '1200' }),
        national(CLEANER_RFC, { 12: '2000', 22: '320' }),
        national(VENDOR_RFC, { 12: '5000', 22: '800' }),
      ].join('\r\n');
      const file = path.join(workDir, 'diot-sat-2025-12.txt');
      ok(['diot', 'export', '--period', '2025-12', '--layout', 'sat', '-o', file, '--json']);
      expect(fs.readFileSync(file).equals(Buffer.from(DIOT_2025_12, 'utf8'))).toBe(true);
    }, STEP_TIMEOUT_MS);

    // THE IVA PAPER, BY HAND (MNE-001-416, for the task that closes the gap).
    // What December declares. Charged, the IVA collected: the two typed
    // invoices whole, on their day (PUE: 10,000 + 1,600 on 12-05 and 5,000 +
    // 800 on 12-22), the issued PPD by what its REP collected on 12-11 (8,000
    // + 1,280), less the credit note of 12-18 (1,000 + 160), which takes its
    // IVA out of the month (LIVA art. 7). The advance caused 1,000 + 160 on
    // 12-10 and gave them back on 12-22, applied to its sale. Creditable, the
    // IVA paid: the DIOT's bills, 26,000 at 16 % with 4,160, 1,200 at 0 % and
    // 450 exempt, and the bank fee's 300 + 48, creditable in the month of the
    // charge, which is its payment (LIVA arts. 1-B and 5 fr. III; MNE-001-041,
    // `treasury-posting.ts`). Its adjustment was posted on 12-31, mirrored by
    // the reopening and posted again, so it counts once. Withheld and still to
    // remit: 1,066.67 of the fees, shown and not netted. That 1,066.67 is part
    // of the 4,208 the month paid, and December does not credit it
    // (MNE-001-909; LIVA art. 5o. fr. IV, `withheld_vat_credit_month =
    // after_remittance`, the default): it is credited in the return after the
    // one that remits it, so December credits 4,208.00 − 1,066.67 = 3,141.33,
    // shows the 1,066.67 that waits, and ties out with 1130. In cents and in
    // pesos (`cada_renglon`):
    //   charged.tasa16.base     22,000.00 / 22,000   charged.tasa16.iva     3,520.00 / 3,520
    //   charged.tasa8, tasa0, exento (base and iva) and no_objeto.base: 0.00 / 0
    //   creditable.tasa16.base  26,300.00 / 26,300   creditable.tasa16.iva  3,141.33 / 3,141
    //   creditable.tasa8.base and .iva: 0.00 / 0
    //   creditable.tasa0.base    1,200.00 / 1,200    creditable.tasa0.iva       0.00 / 0
    //   creditable.exento.base     450.00 / 450      creditable.exento.iva      0.00 / 0
    //   creditable.withheld_awaiting_remittance  1,066.67 / 1,067, shown only
    //   withheld_by_customers 0.00 / 0 · prior_balance_in_favor 0.00 / 0
    //   withheld_paid_in_month   1,066.67 / 1,067, what the month's payments withheld (LIVA art. 1o.-A; MNE-001-910)
    //   withheld_to_remit        1,066.67 / 1,067
    //   result  3,520.00 − 3,141.33 = 378.67 in cents, 3,520 − 3,141 = 379 in pesos, payable
    // Traced by the day of each cash event: charged 1,600 on 12-05, 800 on
    // 12-22, 1,280 on 12-11; creditable 1,280 on 12-22, 160 on 12-09, 12-12
    // and 12-19, 1,600 on 12-16, 800 on 12-20, 48 on 12-31 (the bank fee);
    // 0 % on 12-03; exempt on 12-04; the withholding on 12-16. The charged
    // tie-out is silent: 2120 moved 3,520. So is the creditable one: 1130 moved
    // 3,141.33, and the 1,066.67 withheld waits in 1137. The fee's credit
    // still needs the bank's CFDI in hand (art. 5 fr. II), which the paper reminds.
    it('the IVA paper takes the credit note of 12-18 out of December, credits the bank fee at its charge, holds the withheld IVA back, and settles 378.67 / 379 — MNE-001-565, MNE-001-566, MNE-001-909, #799', () => {
      const run = ok(['filing', 'workpaper', 'generate', '--period', '2025-12', '--form', 'iva', '--json']);
      const iva = sectionOf<IvaPaper>(run);
      expect(iva.blockedBy).toEqual([]);
      const zero = (key: string): [string, string, string] => [key, '0.00', '0'];
      // MNE-001-631: the check lines of the SAT's IVA tool sit beside these and never enter the result.
      expect(iva.lines.filter((l) => !l.key.endsWith('.check')).map((l) => [l.key, l.cents, l.whole])).toEqual([
        ['charged.tasa16.base', '22000.00', '22000'], ['charged.tasa16.iva', '3520.00', '3520'],
        zero('charged.tasa8.base'), zero('charged.tasa8.iva'), zero('charged.tasa0.base'), zero('charged.tasa0.iva'),
        zero('charged.exento.base'), zero('charged.exento.iva'), zero('charged.no_objeto.base'),
        ['creditable.tasa16.base', '26300.00', '26300'], ['creditable.tasa16.iva', '3141.33', '3141'],
        zero('creditable.tasa8.base'), zero('creditable.tasa8.iva'),
        ['creditable.tasa0.base', '1200.00', '1200'], zero('creditable.tasa0.iva'),
        ['creditable.exento.base', '450.00', '450'], zero('creditable.exento.iva'),
        ['creditable.withheld_awaiting_remittance', '1066.67', '1067'],
        zero('withheld_by_customers'), zero('prior_balance_in_favor'),
        ['withheld_paid_in_month', '1066.67', '1067'], ['withheld_to_remit', '1066.67', '1067'],
      ]);
      expect([iva.resultCents, iva.resultWhole]).toEqual(['378.67', '379']);

      const charged = iva.lines.find((l) => l.key === 'charged.tasa16.iva')?.source.documents ?? [];
      const note = charged.find((d) => d.documentNumber === 'CN-2025-00001');
      expect(note).toMatchObject({ documentKind: 'credit_note', amount: '-160.0000' });
      expect(note?.entries.map((e) => [e.entryDate, e.net])).toEqual([['2025-12-18', '160.0000']]);

      const paid = iva.lines.find((l) => l.key === 'creditable.tasa16.iva')?.source.documents ?? [];
      const bankFee = paid.filter((d) => d.documentKind === 'bank_fee');
      expect(bankFee.map((d) => d.amount)).toEqual(['48.0000']);
      expect(bankFee[0].entries.map((e) => [e.entryDate, e.net])).toEqual([['2025-12-31', '48.0000']]);

      const codes = iva.findings.map((h) => h.codigo);
      expect(codes).not.toContain('IVA-WP-CHARGED-VS-LEDGER');
      expect(codes).not.toContain('IVA-WP-CREDITABLE-VS-LEDGER');
      expect(iva.findings.find((h) => h.codigo === 'IVA-WP-WITHHELD-VAT-AWAITS-REMITTANCE')?.mensaje).toContain('--withheld-vat-remitted 2025-12:<acuse>');
      expect(iva.findings.find((h) => h.codigo === 'IVA-WP-BANK-FEE-CFDI')?.mensaje).toContain('48.0000');
    }, STEP_TIMEOUT_MS);

    // THE FULL CYCLE OF THE WITHHELD IVA, BY HAND (MNE-001-909). December's
    // 1,066.67 is remitted with December's return (LIVA art. 1o.-A) and
    // credited in the return that follows it (art. 5o. fr. IV): on January's
    // paper and on no other, when a person states the remittance with its
    // acuse. January 2026 collected and paid nothing with IVA (its only
    // entry is the fortnight's payroll), so:
    //   creditable.tasa16.base  0.00 / 0   creditable.tasa16.iva  1,066.67 / 1,067
    //   creditable.withheld_remitted  1,066.67 / 1,067, shown only: it is inside the line above
    //   every other line 0.00 / 0
    //   result  0 − 1,066.67 = −1,066.67 / −1,067, a balance in favor
    // 1130 did not move in January: the 1,066.67 waits in 1137, where December
    // left it, so the tie-out is silent. Without the statement January's paper
    // credits nothing and names the 1,066.67 as not credited.
    it('January\'s paper credits the 1,066.67 withheld in December once its remittance is stated, and settles −1,066.67 / −1,067 — MNE-001-909', () => {
      const paper = ['filing', 'workpaper', 'generate', '--period', '2026-01', '--form', 'iva', '--json'];
      const unstated = sectionOf<IvaPaper>(ok(paper));
      expect(unstated.lines.find((l) => l.key === 'creditable.tasa16.iva')).toMatchObject({ cents: '0.00', whole: '0' });
      expect(unstated.findings.find((h) => h.codigo === 'IVA-WP-WITHHELD-VAT-NOT-CREDITED')?.mensaje)
        .toContain('--withheld-vat-remitted 2025-12:<acuse>');

      const iva = sectionOf<IvaPaper>(ok([...paper, '--withheld-vat-remitted', '2025-12:ACUSE-DIC-0001']));
      expect(iva.blockedBy).toEqual([]);
      const zero = (key: string): [string, string, string] => [key, '0.00', '0'];
      const boxes = (side: string, rates: string[]): [string, string, string][] => rates.flatMap((r) => [zero(`${side}.${r}.base`), zero(`${side}.${r}.iva`)]);
      // MNE-001-631: the check lines of the SAT's IVA tool sit beside these and never enter the result.
      expect(iva.lines.filter((l) => !l.key.endsWith('.check')).map((l) => [l.key, l.cents, l.whole])).toEqual([
        ...boxes('charged', ['tasa16', 'tasa8', 'tasa0', 'exento']), zero('charged.no_objeto.base'),
        zero('creditable.tasa16.base'), ['creditable.tasa16.iva', '1066.67', '1067'],
        ...boxes('creditable', ['tasa8', 'tasa0', 'exento']),
        ['creditable.withheld_remitted', '1066.67', '1067'],
        zero('withheld_by_customers'), zero('prior_balance_in_favor'), zero('withheld_paid_in_month'), zero('withheld_to_remit'),
      ]);
      expect([iva.resultCents, iva.resultWhole]).toEqual(['-1066.67', '-1067']);
      expect(iva.inputs.withheld_vat).toMatchObject({ credited: '2025-12:ACUSE-DIC-0001=1066.6700', checkedBySystem: false });
      expect(iva.findings.map((h) => h.codigo)).not.toContain('IVA-WP-CREDITABLE-VS-LEDGER');
    }, STEP_TIMEOUT_MS);

    it('the ISR working paper blocks until the 2024 return is captured, and then has the exact hand figures — MNE-001-420', () => {
      const paper = ['filing', 'workpaper', 'generate', '--period', '2025-12', '--form', 'isr', '--ptu-paid', '0', '--json'];
      const blocked = mnemosine(paper);
      expect(blocked.status, blocked.err).toBe(4);
      expect(isrPaperOf(blocked).blockedBy).toEqual(['ISR-WP-NO-COEFFICIENT']);
      expect(blocked.err).toContain('mnemosine annual figure record');

      // The 2024 return, invented: filed 2025-03-28 as operation 000777. The
      // losses are typed already updated through June, the target month of a
      // July to December payment (LISR art. 57), so their factor is 1.0000 and
      // no INPC is read: the binary cannot load the index yet (MNE-001-306).
      const source = '2024 return, operation 000777';
      const return2024 = ['--year', '2024', '--filed-on', '2025-03-28', '--source', source];
      ok(['annual', 'figure', 'record', '--kind', 'profit_coefficient', '--value', '0.1125', ...return2024]);
      ok(['annual', 'figure', 'record', '--kind', 'pending_tax_losses', '--value', '412.50', '--updated-through', '2025-06', ...return2024]);

      const isr = isrPaperOf(ok(paper));
      expect(isr.blockedBy).toEqual([]);
      // By hand, in cents and in pesos. Each line is adjusted to pesos on its
      // own (`cada_renglon`, the default; CFF art. 20: up from 51 cents), and
      // the pesos column runs its own chain.
      //   nominal income  23,000.00: the issued PPD of 12-02, 8,000, accrued
      //                   when it was issued though collected later (LISR art.
      //                   17 fr. I a), the 12-05 invoice, 10,000, and the 12-22
      //                   invoice, 5,000, all on 4100. The 2,000 of 12-28 and its
      //                   mirror of 12-31 wash out; the 1,000 returned on 4400
      //                   stays out, a deduction of the annual return by default
      //                   (`provisional_isr_sales_returns`); the 1,000 advance
      //                   credited to 2150 on 12-10 is inside the 5,000 invoiced
      //                   on 12-22, to which it was applied
      //   profit          23,000 × 0.1125 = 2,587.50; in pesos its 50 cents go down: 2,587
      //   PTU             none paid; no payment was due before December and
      //                   nobody withheld ISR from the company
      //   losses          412.50, all of it, being under the profit; in pesos
      //                   its 50 cents go down: 412
      //   base            2,587.50 − 412.50 = 2,175.00; in pesos 2,587 − 412 = 2,175
      //   tax             2,175.00 × 30 % = 652.50; in pesos 2,175 × 30 % = 652.50,
      //                   whose 50 cents go down: 652
      expect(isr.lines.map((l) => [l.key, l.cents, l.whole])).toEqual([
        ['nominal_income', '23000.00', '23000'],
        ['estimated_profit', '2587.50', '2587'],
        ['ptu_deducted', '0.00', '0'],
        ['pending_losses_applied', '412.50', '412'],
        ['taxable_base', '2175.00', '2175'],
        ['tax_caused', '652.50', '652'],
        ['prior_provisional_payments', '0.00', '0'],
        ['withheld_income_tax', '0.00', '0'],
        ['payable', '652.50', '652'],
      ]);
      expect([isr.resultCents, isr.resultWhole]).toEqual(['652.50', '652']);

      const line = (key: string): IsrPaper['lines'][number]['source'] =>
        isr.lines.find((l) => l.key === key)?.source ?? { accounts: [], entries: [] };
      expect(line('estimated_profit').ref).toBe('coefficient');
      expect(line('pending_losses_applied').ref).toBe('losses');
      const from2024 = { sourceFiscalYear: 2024, sourceFiledOn: '2025-03-28', sourceDocument: source };
      expect(isr.inputs.coefficient).toEqual({ value: '0.1125', ...from2024 });
      expect(isr.inputs.losses).toEqual({
        value: '412.5000', ...from2024, updatedThrough: '2025-06', updatedTo: '2025-06', factor: '1.0000', factorApplied: '1.0000', applied: '412.5000',
      });
      // The year's revenue entries, debit positive: the three invoices, the stray sale and its mirror.
      expect(line('nominal_income').accounts).toEqual(['4100']);
      expect(line('nominal_income').entries.map((e) => [e.entryDate, e.net])).toEqual([
        ['2025-12-02', '-8000.0000'], ['2025-12-05', '-10000.0000'], ['2025-12-22', '-5000.0000'],
        ['2025-12-28', '-2000.0000'], ['2025-12-31', '2000.0000'],
      ]);
      // MNE-001-914 · The advance of 12-10 was recorded with its treatment,
      // so `provisional_isr_customer_advances` = add (the default) takes the
      // net credit of the year of its receipt to 2150: 1,000.00 on 12-10, and
      // its application to the 12-22 invoice took it back out. Its 1,000.00
      // is already inside the 23,000.00 (MNE-001-421, MNE-001-422), it is not
      // added twice, and nothing is left to warn about.
      expect(isr.findings.map((h) => [h['codigo'], h['severidad']])).toEqual([]);
      expect(isr.inputs.customer_advances).toMatchObject({ value: 'add', added: '0.0000', accounts: null });
    }, STEP_TIMEOUT_MS);
  });

  describe('9 · safe operation', () => {
    it('the ledger checks pass, and the backup restores into another database with its checks green', () => {
      ok(['ledger', 'check']);
      const target = path.join(workDir, 'backups');
      // Every backup is sealed, with a key made once and kept outside its folder.
      const keyFile = path.join(workDir, 'keys', 'backup.key');
      fs.mkdirSync(path.dirname(keyFile), { mode: 0o700 });
      ok(['vault', 'key', 'create', '--output', keyFile], 'none');
      const sealing = { BACKUP_KEY_FILE: keyFile };
      // `backup --json` publishes its keys in Spanish; they are read as printed, never renamed.
      const [dump] = rowsOf<Record<string, string>>(ok(['backup', 'create', '--target', target, '--json'], 'none', sealing));
      const [verified] = rowsOf<Record<string, unknown>>(
        ok(['backup', 'verify', dump['archivo'], '--restore', '--json'], 'none', sealing)
      );
      // restored, intact, and no blocking ledger finding in the restored copy
      expect(verified).toMatchObject({ restauro: true, integro: true, bloqueantes: 0 });
    }, STEP_TIMEOUT_MS);
  });
});
