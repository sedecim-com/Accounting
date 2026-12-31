import { TIPO_RELACION, hasRelation, transferredVat, type CfdiFacts } from './cfdi-facts.js';

// ============================================================
// CFDI TAXONOMY → ACCOUNTING TREATMENT
// Declarative matrix: (type, direction, characteristics) → entry.
// Accounts are expressed as abstract ROLES; the role→account mapping
// lives per entity (account_roles table), so the same taxonomy works
// for any chart of accounts.
// ============================================================

export type AccountRole =
  // Revenue and collections
  | 'ingreso' | 'devolucion_ventas' | 'anticipo_clientes' | 'cxc' | 'banco'
  // The contract liability a deferred-revenue calendar recognizes (MNE-001-299).
  | 'ingreso_cobrado_por_anticipado'
  // Cash as a whole: the account whose tree the cash-flow statement reads as
  // cash (BAN-1, #324). It is NOT a posting role: no case posts to it, and
  // `banco` is where money lands. They are separate so that `banco` can live on
  // a leaf while cash keeps its parent and every bank account under it.
  | 'efectivo'
  // Ingresos que no son ventas: hoy sólo el remanente de un pago corto que se
  // decide tratar como ganancia (política `pago_corto_residual`). Separado de
  // `ingreso` a propósito — meterlo en 4100 inflaría las ventas con algo que
  // nadie compró, y es justo la cifra que el despacho compara contra el CFDI.
  | 'otros_ingresos'
  // Revenue that is not accumulable income under LISR Title II (art. 16, e.g.
  // dividends from Mexican entities), so not nominal income (art. 14)
  // (decision review #1507). No case posts to it and no seed maps it: an
  // administrator points it at each such revenue account with `account role
  // set`, one qualifier per account. Its reader is provisional-income-tax.ts.
  | 'ingreso_no_acumulable_isr'
  // What a third party owes for a received CFDI billed on its behalf, when a person
  // answers that it is owed by that third party (MNE-001-1003). Never the
  // customers' control account: its balance must match the open invoices, and a
  // line there with no invoice opens the close's ar-subledger-delta. Mexican books are
  // seeded with it on 1175, grouping code 107.05 (account-roles-seed.ts); an entity
  // seeded before gets it from `npm run backfill:account-roles`, and the
  // administrator repoints it with `account role set`. Unmapped, the inbox holds
  // the CFDI naming the role.
  | 'cxc_terceros'
  // VAT owed to the SAT. Under PPD, VAT is TRIGGERED on collection, not on invoicing.
  | 'iva_trasladado' | 'iva_trasladado_no_cobrado'
  // Purchases, expenses and assets
  | 'gasto' | 'gasto_no_deducible' | 'gasto_anticipado' | 'inventario' | 'activo_fijo'
  // Cost of sales (#1508): where a purchase from a vendor that supplies merchandise
  // for resale posts on direct-cost books (LISR art. 39; Anexo 24, 501).
  | 'costo_ventas'
  // The inventory cost engine (#1464, MNE-001-1204): where a count difference
  // or a write-down to net realisable value is charged (the adjustment role,
  // 5100 until a firm points it at a line of its own), and the allowance that
  // carries the write-down (the contra-asset 1149). Their readers are the
  // count and NRV drafts of parts 10 and 11.
  | 'ajuste_inventario' | 'estimacion_inventario'
  | 'devolucion_compras' | 'anticipo_proveedores' | 'cxp'
  // Creditable VAT. Under PPD it is credited when PAYING (with the REP), not on receipt.
  | 'iva_acreditable' | 'iva_pendiente_acreditar'
  // MNE-001-909: the part of it the entity withheld to the vendor, which is creditable only in the
  // return after the one that remitted it (LIVA art. 5o. fr. IV). It waits here from the payment on.
  | 'iva_retenido_por_acreditar'
  // Withholdings: as withholder (liability) or as withheld party (asset in favor)
  | 'isr_retenido_por_pagar' | 'iva_retenido_por_pagar'
  | 'isr_retenido_a_favor' | 'iva_retenido_a_favor'
  // Other taxes. Under PPD a sale's IEPS, like its VAT, is caused on collection
  // (LIEPS art. 10): it waits in `ieps_trasladado_no_cobrado` (2181, grouping
  // code 209.02) and each collection moves its share to `ieps_por_pagar` (#699).
  | 'ieps_acreditable' | 'ieps_por_pagar' | 'ieps_trasladado_no_cobrado'
  // MNE-001-496 (#694): a received IEPS is creditable once paid (LIEPS art. 4o.,
  // fr. V), PUE or PPD. Until then it waits here (1166, grouping code 119.03),
  // and each vendor payment moves its share to 1165, the creditable one.
  | 'ieps_pendiente_acreditar'
  | 'impuestos_locales_gasto' | 'impuestos_locales_por_pagar'
  // Payroll
  | 'sueldos_gasto' | 'sueldos_por_pagar' | 'isr_nomina_por_pagar' | 'imss_por_pagar'
  // Provisiones de beneficios a empleados (D1 · NIF D-3). El pasivo se abre en
  // tres porque cada uno se extingue con un hecho distinto —el aguinaldo se
  // paga antes del 20 de diciembre, las vacaciones se disfrutan o se liquidan
  // en el finiquito, la prima acompaña al disfrute— y por tanto se concilia por
  // separado. El cargo es UNO: en el estado de resultados los tres son la
  // misma línea de costo laboral devengado.
  //
  // The seniority premium has no role: it needs an actuarial valuation (NIF
  // D-3) and has no engine, and a role with no engine is an account someone
  // ends up wiring by hand. The PTU is not accrued per worker but on the
  // entity's taxable income (LFT 120); its engine is ptu.ts (MNE-001-298).
  | 'provision_aguinaldo' | 'provision_vacaciones' | 'provision_prima_vacacional'
  | 'provision_prestaciones_gasto'
  | 'provision_ptu' | 'ptu_gasto'
  // The year's current income tax, proposed at close (MNE-001-300).
  | 'isr_por_pagar' | 'isr_causado_gasto'
  // The month's tax determination (MNE-001-915): what the IVA return leaves
  // payable or in favour once charged and creditable IVA are settled against
  // each other (LIVA arts. 5o.-D and 6o.), and the provisional ISR payments of
  // the year (LISR art. 14). Their reader is `filing post --form iva`
  // (fiscal/iva-settlement.ts); the payment of either is part 2 of the task.
  | 'iva_por_pagar' | 'iva_a_favor' | 'isr_pagos_provisionales'
  // Exchange differences
  | 'utilidad_cambiaria' | 'perdida_cambiaria'
  // Tesorería (F05d): lo que cuesta mover el dinero y lo que el dinero produce.
  // Ninguno de los dos va a la cuenta genérica que le quedaría cerca —6300 es
  // pérdida cambiaria y 4300 es «otros ingresos»—: mezclarlos esconde
  // exactamente las dos líneas que un tesorero mira.
  | 'comision_bancaria' | 'producto_financiero'
  // Activos (F06a): el gasto mensual y su contra-activo. El consumidor es la
  // siembra de categorías del alta, que los resuelve para dar cuentas por
  // omisión a cada categoría.
  | 'depreciacion_gasto' | 'depreciacion_acumulada'
  // The book value an asset leaves the books with, when nothing is received
  // for it (MNE-001-879): what `asset dispose` charges. Its reader is the
  // disposal draft (assets/asset-dispose.ts).
  | 'perdida_baja_activo'
  // What a sale brings above the book value (MNE-001-879, part 3): its reader
  // is the same draft, when it carries proceeds.
  | 'utilidad_venta_activo'
  // The three accounts of the annual close (MNE-001-867, NIF B-6 and C-11):
  // the income summary the year's revenue and expenses are closed to, and the
  // two destinations the panel key of the year result chooses between.
  // Their reader is generateClosingEntries (period-close.ts); a migrated chart
  // points them at its own accounts (304.01, say) with `account role set`.
  | 'resumen_de_resultados' | 'resultado_del_ejercicio' | 'resultados_acumulados';

export interface PostingLine {
  role: AccountRole;
  side: 'debit' | 'credit';
  /** Which CFDI fact the amount comes from. */
  amount: (f: CfdiFacts) => number;
  description: string;
  /** If the amount is 0, the line is omitted (keeps the journal entry clean). */
  omitIfZero?: boolean;
}

export interface CfdiCase {
  id: string;
  label: string;
  tipos: string[];
  directions: Array<CfdiFacts['direction']>;
  /** Extra condition; without it the case applies to every (type, direction). */
  when?: (f: CfdiFacts) => boolean;
  /**
   * null = generates NO journal entry (transfers, informational). An
   * explicit decision, not an omission.
   */
  posting: PostingLine[] | null;
  /** Decisions that must be resolved before posting. */
  decisions?: string[];
  /** Requires linking to prior documents (payments, credit notes). */
  requiresLinkage?: boolean;
  notes: string;
  /** More specific wins: the classifier sorts by priority desc. */
  priority: number;
}

// Amount shortcuts
const A = {
  subtotalNeto: (f: CfdiFacts) => f.subtotal - f.descuento,
  total: (f: CfdiFacts) => f.total,
  ivaTrasladado: (f: CfdiFacts) => transferredVat(f).toNumber(),
  ieps: (f: CfdiFacts) => f.iepsTrasladado,
  isrRet: (f: CfdiFacts) => f.isrRetenido,
  ivaRet: (f: CfdiFacts) => f.ivaRetenido,
  // What the entity withholds as payer: the law's amount when it applies.
  isrRetDue: (f: CfdiFacts) => f.withholdingDue?.isr ?? f.isrRetenido,
  ivaRetDue: (f: CfdiFacts) => f.withholdingDue?.iva ?? f.ivaRetenido,
  localesTras: (f: CfdiFacts) => f.impuestosLocalesTrasladados,
  pagado: (f: CfdiFacts) => f.docsRelacionados.reduce((s, d) => s + d.impPagado, 0),
};

// ============================================================
// CASES
// ============================================================

export const CASES: CfdiCase[] = [
  // ─────────────────────────────────────────────────────────
  // BLOCKS (maximum priority)
  // ─────────────────────────────────────────────────────────
  {
    id: 'ajeno',
    label: 'CFDI that does not belong to the entity',
    tipos: ['I', 'E', 'T', 'N', 'P', 'R'],
    directions: ['ajeno'],
    posting: null,
    notes:
      'Neither the issuer nor the receiver is the entity RFC. Not recorded: it was probably ' +
      'loaded into the wrong entity.',
    priority: 1000,
  },
  {
    id: 'sin_timbre',
    label: 'CFDI without fiscal stamp',
    tipos: ['I', 'E', 'T', 'N', 'P'],
    directions: ['emitido', 'recibido'],
    when: (f) => !f.uuid,
    posting: null,
    notes: 'Without a TimbreFiscalDigital UUID it is not a valid document before the SAT.',
    priority: 999,
  },

  // ─────────────────────────────────────────────────────────
  // I — INGRESO, RECEIVED (purchases and expenses)
  // ─────────────────────────────────────────────────────────
  {
    id: 'ingreso_recibido_anticipo',
    label: 'Advance payment made to vendor',
    tipos: ['I'],
    directions: ['recibido'],
    when: (f) => f.esAnticipo,
    posting: [
      { role: 'anticipo_proveedores', side: 'debit', amount: A.subtotalNeto, description: 'Advance to vendor' },
      { role: 'iva_acreditable', side: 'debit', amount: A.ivaTrasladado, description: 'Creditable VAT on the advance', omitIfZero: true },
      { role: 'cxp', side: 'credit', amount: A.total, description: 'Vendor payable for advance' },
    ],
    decisions: ['anticipo_o_gasto'],
    notes:
      'An advance is an ASSET (a right to receive), not an expense. It is cancelled against the ' +
      'final CFDI, which will arrive together with an egreso carrying TipoRelacion 07.',
    priority: 90,
  },
  {
    id: 'ingreso_recibido_ppd',
    label: 'Purchase/expense on credit (PPD)',
    tipos: ['I'],
    directions: ['recibido'],
    when: (f) => f.metodoPago === 'PPD',
    posting: [
      { role: 'gasto', side: 'debit', amount: A.subtotalNeto, description: 'Expense/purchase' },
      { role: 'ieps_pendiente_acreditar', side: 'debit', amount: A.ieps, description: 'IEPS pending crediting (credited on payment)', omitIfZero: true },
      { role: 'impuestos_locales_gasto', side: 'debit', amount: A.localesTras, description: 'Local taxes', omitIfZero: true },
      // As for a PUE (MNE-001-492): the VAT is NOT creditable yet. On an entity off Mexican books no
      // payment releases it, so the classifier posts this line and the one of a PUE to the creditable role (MNE-001-742).
      { role: 'iva_pendiente_acreditar', side: 'debit', amount: A.ivaTrasladado, description: 'VAT pending crediting (credited with the REP)', omitIfZero: true },
      { role: 'isr_retenido_por_pagar', side: 'credit', amount: A.isrRetDue, description: 'ISR withheld from vendor', omitIfZero: true },
      { role: 'iva_retenido_por_pagar', side: 'credit', amount: A.ivaRetDue, description: 'VAT withheld from vendor', omitIfZero: true },
      { role: 'cxp', side: 'credit', amount: A.total, description: 'Vendor' },
    ],
    // CONTRACT: the food questions are a PUE's too (MNE-001-1435), since LISR art. 28 fr. XX does not ask how the
    // CFDI is to be paid. The two of cash are not: a PPD states FormaPago 99, and what paid it comes with its payment.
    decisions: [
      'gasto_vs_activo', 'gasto_vs_anticipado', 'cuenta_ambigua',
      'consumo_restaurante', 'food_service_kind', 'ieps_acreditable', 'por_cuenta_terceros',
    ],
    notes:
      'Under PPD the VAT is credited when it is PAID (upon receiving the REP), not when the invoice ' +
      'arrives. Recording it as creditable VAT inflates the month\'s crediting and is an audit risk.',
    priority: 80,
  },
  {
    id: 'ingreso_recibido_pue',
    label: 'Cash purchase/expense (PUE)',
    tipos: ['I'],
    directions: ['recibido'],
    posting: [
      { role: 'gasto', side: 'debit', amount: A.subtotalNeto, description: 'Expense/purchase' },
      { role: 'ieps_pendiente_acreditar', side: 'debit', amount: A.ieps, description: 'IEPS pending crediting (credited on payment)', omitIfZero: true },
      { role: 'impuestos_locales_gasto', side: 'debit', amount: A.localesTras, description: 'Local taxes', omitIfZero: true },
      // MNE-001-492: PUE is the issuer's label, not proof of payment (RMF rule
      // 2.7.1.39). The VAT is creditable once paid (LIVA art. 5-III), so it
      // parks as a PPD's does and the vendor payment releases it.
      { role: 'iva_pendiente_acreditar', side: 'debit', amount: A.ivaTrasladado, description: 'VAT pending crediting (credited on payment)', omitIfZero: true },
      { role: 'isr_retenido_por_pagar', side: 'credit', amount: A.isrRetDue, description: 'ISR withheld from vendor', omitIfZero: true },
      { role: 'iva_retenido_por_pagar', side: 'credit', amount: A.ivaRetDue, description: 'VAT withheld from vendor', omitIfZero: true },
      { role: 'cxp', side: 'credit', amount: A.total, description: 'Vendor' },
    ],
    decisions: [
      'gasto_vs_activo', 'gasto_vs_anticipado', 'cuenta_ambigua', 'efectivo_no_deducible',
      'consumo_restaurante', 'food_service_kind', 'combustible_efectivo', 'ieps_acreditable', 'por_cuenta_terceros',
    ],
    notes:
      'Credited to vendors and not to banks: the payment shows up when reconciling the bank ' +
      'statement. Crediting banks directly would double the outflow when the bank movement arrives.',
    priority: 70,
  },

  // ─────────────────────────────────────────────────────────
  // I — INGRESO, ISSUED (sales)
  // ─────────────────────────────────────────────────────────
  {
    id: 'ingreso_emitido_anticipo',
    label: 'Advance payment received from customer',
    tipos: ['I'],
    directions: ['emitido'],
    when: (f) => f.esAnticipo,
    posting: [
      { role: 'cxc', side: 'debit', amount: A.total, description: 'Customer receivable for advance' },
      { role: 'anticipo_clientes', side: 'credit', amount: A.subtotalNeto, description: 'Customer advances' },
      { role: 'iva_trasladado', side: 'credit', amount: A.ivaTrasladado, description: 'Output VAT on the advance', omitIfZero: true },
    ],
    notes: 'A customer advance is a LIABILITY until the revenue is earned.',
    priority: 90,
  },
  {
    id: 'ingreso_emitido_ppd',
    label: 'Sale on credit (PPD)',
    tipos: ['I'],
    directions: ['emitido'],
    when: (f) => f.metodoPago === 'PPD',
    posting: [
      { role: 'cxc', side: 'debit', amount: A.total, description: 'Customer' },
      { role: 'isr_retenido_a_favor', side: 'debit', amount: A.isrRet, description: 'ISR withheld by the customer', omitIfZero: true },
      { role: 'iva_retenido_a_favor', side: 'debit', amount: A.ivaRet, description: 'VAT withheld by the customer', omitIfZero: true },
      { role: 'ingreso', side: 'credit', amount: A.subtotalNeto, description: 'Sale' },
      // The IEPS is caused on collection too (LIEPS art. 10): it waits beside the VAT (#699).
      { role: 'ieps_trasladado_no_cobrado', side: 'credit', amount: A.ieps, description: 'IEPS transferred not collected (caused on collection)', omitIfZero: true },
      // Symmetric to received PPD: the VAT is triggered on collection.
      { role: 'iva_trasladado_no_cobrado', side: 'credit', amount: A.ivaTrasladado, description: 'Output VAT not collected (triggered with the REP)', omitIfZero: true },
      { role: 'impuestos_locales_por_pagar', side: 'credit', amount: A.localesTras, description: 'Local taxes transferred', omitIfZero: true },
    ],
    notes:
      'The VAT on a PPD sale is triggered at the moment of collection. Booking it straight to ' +
      'output VAT brings the tax remittance forward. Its IEPS likewise (LIEPS art. 10): it waits ' +
      'in IEPS not collected and each collection moves its share to IEPS payable.',
    priority: 80,
  },
  {
    id: 'ingreso_emitido_pue',
    label: 'Cash sale (PUE)',
    tipos: ['I'],
    directions: ['emitido'],
    posting: [
      { role: 'cxc', side: 'debit', amount: A.total, description: 'Customer' },
      { role: 'isr_retenido_a_favor', side: 'debit', amount: A.isrRet, description: 'ISR withheld by the customer', omitIfZero: true },
      { role: 'iva_retenido_a_favor', side: 'debit', amount: A.ivaRet, description: 'VAT withheld by the customer', omitIfZero: true },
      { role: 'ingreso', side: 'credit', amount: A.subtotalNeto, description: 'Sale' },
      { role: 'ieps_por_pagar', side: 'credit', amount: A.ieps, description: 'IEPS transferred', omitIfZero: true },
      { role: 'iva_trasladado', side: 'credit', amount: A.ivaTrasladado, description: 'Output VAT', omitIfZero: true },
      // A hotel's ISH (#102): collected for the state, so a liability, never revenue.
      { role: 'impuestos_locales_por_pagar', side: 'credit', amount: A.localesTras, description: 'Local taxes transferred', omitIfZero: true },
    ],
    notes: 'Exports (Comercio Exterior complement) carry 0% VAT: there is no output VAT.',
    priority: 70,
  },

  // ─────────────────────────────────────────────────────────
  // E — EGRESO (credit notes, returns, advances)
  // ─────────────────────────────────────────────────────────
  {
    id: 'egreso_recibido_aplicacion_anticipo',
    label: 'Advance payment application (received)',
    tipos: ['E'],
    directions: ['recibido'],
    when: (f) => hasRelation(f, TIPO_RELACION.APLICACION_ANTICIPO),
    posting: [
      { role: 'cxp', side: 'debit', amount: A.total, description: 'Cancellation by advance application' },
      { role: 'anticipo_proveedores', side: 'credit', amount: A.subtotalNeto, description: 'Application of the advance' },
      { role: 'iva_acreditable', side: 'credit', amount: A.ivaTrasladado, description: 'Reversal of the advance VAT', omitIfZero: true },
    ],
    requiresLinkage: true,
    notes:
      'TipoRelacion 07: this is NOT a return. It cancels the advance against the final invoice. ' +
      'Treating it as a purchase return would invent revenue.',
    priority: 95,
  },
  {
    id: 'egreso_recibido_sustitucion',
    label: 'Substitution of a cancelled CFDI (received)',
    tipos: ['E'],
    directions: ['recibido'],
    when: (f) => hasRelation(f, TIPO_RELACION.SUSTITUCION),
    posting: null,
    requiresLinkage: true,
    notes:
      'TipoRelacion 04: the previous CFDI was cancelled and this one replaces it. The prior ' +
      'record must be reversed, not a new one created. Requires human review.',
    priority: 95,
  },
  {
    id: 'egreso_recibido_nota_credito',
    label: 'Credit note / return on purchases',
    tipos: ['E'],
    directions: ['recibido'],
    posting: [
      { role: 'cxp', side: 'debit', amount: A.total, description: 'Vendor credit note' },
      { role: 'devolucion_compras', side: 'credit', amount: A.subtotalNeto, description: 'Return/discount on purchases' },
      {
        role: 'iva_acreditable', side: 'credit', amount: A.ivaTrasladado, omitIfZero: true,
        description: 'Reversal of VAT: out of pending crediting up to what the bill still has there, the rest out of creditable VAT',
      },
    ],
    requiresLinkage: true,
    notes:
      'Reduces the balance owed to the vendor on the one bill it names. Its VAT leaves "pending ' +
      'crediting" up to what that bill still has parked there, and creditable VAT for the rest (LIVA ' +
      'arts. 5 fr. III and 7). This case only names the roles: the posting comes from ' +
      'received-credit-note.ts, which splits the VAT and decides the cost side.',
    priority: 70,
  },
  {
    id: 'egreso_emitido_aplicacion_anticipo',
    label: 'Advance payment application (issued)',
    tipos: ['E'],
    directions: ['emitido'],
    when: (f) => hasRelation(f, TIPO_RELACION.APLICACION_ANTICIPO),
    posting: [
      { role: 'anticipo_clientes', side: 'debit', amount: A.subtotalNeto, description: 'Application of the customer advance' },
      { role: 'iva_trasladado', side: 'debit', amount: A.ivaTrasladado, description: 'Reversal of the advance VAT', omitIfZero: true },
      { role: 'cxc', side: 'credit', amount: A.total, description: 'Cancellation against the customer' },
    ],
    requiresLinkage: true,
    notes: 'TipoRelacion 07: cancels the customer advance against the final invoice.',
    priority: 95,
  },
  {
    id: 'egreso_emitido_nota_credito',
    label: 'Credit note / return on sales',
    tipos: ['E'],
    directions: ['emitido'],
    posting: [
      { role: 'devolucion_ventas', side: 'debit', amount: A.subtotalNeto, description: 'Return/discount on sales' },
      { role: 'iva_trasladado', side: 'debit', amount: A.ivaTrasladado, description: 'Reversal of output VAT', omitIfZero: true },
      { role: 'cxc', side: 'credit', amount: A.total, description: 'Credit note to the customer' },
    ],
    requiresLinkage: true,
    notes: 'Sales returns is a results account contra to revenue, not an expense.',
    priority: 70,
  },

  // ─────────────────────────────────────────────────────────
  // P — PAYMENT (Payment Receipt Complement)
  // ─────────────────────────────────────────────────────────
  {
    id: 'pago_recibido',
    label: 'Payment made to vendor (REP received)',
    tipos: ['P'],
    directions: ['recibido'],
    posting: [
      { role: 'cxp', side: 'debit', amount: A.pagado, description: 'Payment applied to the vendor' },
      { role: 'banco', side: 'credit', amount: A.pagado, description: 'Bank outflow' },
    ],
    requiresLinkage: true,
    notes:
      'A type-P CFDI is NOT an expense: it is the application of a payment to prior PPD invoices. ' +
      'Recording it as an expense doubles the cost. NOTE: in production a REP does NOT post through ' +
      'this case — rep-linkage.ts matches it to (or creates) a payment via the payment door, which ' +
      'is what releases the parked VAT through the payment applications. Posting these two lines AND ' +
      'the payment would credit the bank twice. This case remains as the classifier description of ' +
      'the economic fact, not as a posting path.',
    priority: 80,
  },
  {
    id: 'pago_emitido',
    label: 'Collection received from customer (REP issued)',
    tipos: ['P'],
    directions: ['emitido'],
    posting: [
      { role: 'banco', side: 'debit', amount: A.pagado, description: 'Bank inflow' },
      { role: 'cxc', side: 'credit', amount: A.pagado, description: 'Collection applied to the customer' },
    ],
    requiresLinkage: true,
    notes:
      'It is not revenue: the revenue was recognized with the invoice. NOTE: in production a REP does ' +
      'NOT post through this case — rep-linkage.ts routes it through the payment door, which releases ' +
      'the deferred output VAT via the payment allocations. See pago_recibido for why.',
    priority: 80,
  },

  // ─────────────────────────────────────────────────────────
  // T — TRANSFER
  // ─────────────────────────────────────────────────────────
  {
    id: 'traslado',
    label: 'Merchandise transfer (no transfer of ownership)',
    tipos: ['T'],
    directions: ['emitido', 'recibido'],
    posting: null,
    notes:
      'No economic transaction: generates no journal entry. Only a movement between warehouses if ' +
      'the company tracks inventory by location. Usually carries a Carta Porte complement.',
    priority: 70,
  },

  // ─────────────────────────────────────────────────────────
  // N — PAYROLL
  // ─────────────────────────────────────────────────────────
  {
    id: 'nomina_emitida',
    label: 'Payroll receipt issued',
    tipos: ['N'],
    directions: ['emitido'],
    posting: [
      { role: 'sueldos_gasto', side: 'debit', amount: A.subtotalNeto, description: 'Wages and salaries (earnings)' },
      { role: 'isr_nomina_por_pagar', side: 'credit', amount: A.isrRet, description: 'ISR withheld from the employee', omitIfZero: true },
      { role: 'sueldos_por_pagar', side: 'credit', amount: A.total, description: 'Net payable to the employee' },
    ],
    notes:
      'The fine-grained breakdown (employee IMSS, loans, subsidy, sick leave) comes from the ' +
      'Nomina 1.2 complement and is handled by the payroll module. Only the base entry here.',
    priority: 70,
  },
  {
    id: 'nomina_recibida',
    label: 'Payroll receipt received',
    tipos: ['N'],
    directions: ['recibido'],
    posting: null,
    notes:
      'A company does not receive payroll receipts; if one shows up it is because the receiver RFC ' +
      'is an individual. It does not belong in the entity\'s books.',
    priority: 70,
  },

  // ─────────────────────────────────────────────────────────
  // R — WITHHOLDINGS (different XML schema)
  // ─────────────────────────────────────────────────────────
  {
    id: 'retenciones_recibido',
    label: 'Withholding certificate received',
    tipos: ['R'],
    directions: ['recibido'],
    posting: [
      { role: 'isr_retenido_a_favor', side: 'debit', amount: A.isrRet, description: 'ISR withheld in our favor', omitIfZero: true },
      { role: 'iva_retenido_a_favor', side: 'debit', amount: A.ivaRet, description: 'VAT withheld in our favor', omitIfZero: true },
      { role: 'ingreso', side: 'credit', amount: (f) => f.isrRetenido + f.ivaRetenido, description: 'Counterpart of the withholding' },
    ],
    notes:
      'The Withholdings CFDI uses the retenciones:Retenciones schema, NOT cfdi:Comprobante: ' +
      'the current parser would reject it. Needs its own parser.',
    priority: 70,
  },
];

/** Case applicable to these facts: the highest-priority one that matches. */
export function matchCase(facts: CfdiFacts): CfdiCase | undefined {
  return CASES
    .filter((c) => c.tipos.includes(facts.tipo) && c.directions.includes(facts.direction))
    .filter((c) => (c.when ? c.when(facts) : true))
    .sort((a, b) => b.priority - a.priority)[0];
}
