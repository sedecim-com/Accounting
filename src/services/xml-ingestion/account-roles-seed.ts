import type pg from 'pg';
import { withTransaction } from '../../database/connection.js';
import { getPolicy } from '../policy/policy-service.js';
import type { AccountRole } from './cfdi-taxonomy.js';

// ============================================================
// SEED OF ACCOUNTING ROLES
// The CFDI taxonomy expresses entries with abstract ROLES; this
// maps them to concrete accounts. Accounts a Mexican chart needs
// but a minimal seed usually lacks (IVA pending credit, advances,
// withholdings receivable) are created here rather than silently
// mapped to something close enough.
//
// Each account is born inside the seeded tree, under the header of its class
// (MNE-001-482), as the base chart hangs 1130 from 1100. Left at the root,
// a migrated trial balance that nests 1135 under 1100 put 1135's balance on
// the header itself, and the opening refused it.
// ============================================================

export interface AccountSpec {
  code: string;
  name: string;
  account_type:
    | 'asset' | 'liability' | 'equity' | 'revenue' | 'expense'
    | 'contra_asset' | 'contra_liability' | 'contra_equity';
  normal_balance: 'debit' | 'credit';
  fs_category?: string;
  /**
   * Code of the account this one hangs from. Only headers of the universal
   * stratum, never an account a role posts to (BAN-1, #324): 2141 goes under
   * 2100, not under 2140. The five codes the base chart also seeds name the
   * parent it gives them, 6140's posting parent 6100 included.
   */
  parent?: string;
  description: string;
  /**
   * SAT grouping code (c_CodAgrup) the account is born with, only where a
   * decision names it (MNE-001-1003: 1175, 107.05). The others get theirs
   * with `account map set`, as the Anexo 24 catalog asks.
   */
  groupingCode?: string;
}

/**
 * Accounts required by the taxonomy that a minimal chart lacks.
 * Codes follow the existing numbering so they slot in naturally.
 */
export const REQUIRED_ACCOUNTS: AccountSpec[] = [
  // ── Assets ──
  {
    // Lives in BASE_CHART_MX too, and it is listed HERE as well on purpose.
    // The base chart is only built when an entity has no accounts at all
    // (the 'auto' strategy), so a client onboarded with its own chart used to
    // end up with 1135 mapped and 1130 missing — which made every PUE bill
    // and every PPD release throw MISSING_ROLE_ACCOUNT. In Mexico the four
    // IVA accounts are not optional, so all four are seeded unconditionally.
    code: '1130', name: 'IVA Acreditable', account_type: 'asset',
    normal_balance: 'debit', fs_category: 'current_assets', parent: '1100',
    description:
      'IVA efectivamente pagado y por tanto acreditable en el mes. Es el destino del ' +
      '1135 cuando llega el REP.',
  },
  {
    code: '1135', name: 'IVA Pendiente de Acreditar', account_type: 'asset',
    normal_balance: 'debit', fs_category: 'current_assets', parent: '1100',
    description:
      'IVA de facturas PPD todavía no pagadas. En México el IVA se acredita al PAGAR ' +
      '(con el REP), no al recibir la factura: sin esta cuenta el acreditamiento del mes se infla.',
  },
  {
    // MNE-001-909 (#1075). Paid, and not creditable yet: apart from 1130, so
    // that 1130 is what the month's return credits, and from 1135, which is
    // VAT not paid. SAT grouping code 119.01, tax still to be paid to the SAT.
    code: '1137', name: 'IVA Retenido por Acreditar', account_type: 'asset',
    normal_balance: 'debit', fs_category: 'current_assets', parent: '1100', groupingCode: '119.01',
    description:
      'The IVA withheld to vendors on what was paid to them (LIVA art. 1o.-A), creditable in the monthly return ' +
      'after the one that remitted it (art. 5o. fr. IV). The payment debits it; the determination of the month that credits it empties it.',
  },
  {
    code: '1145', name: 'ISR Retenido a Favor', account_type: 'asset',
    normal_balance: 'debit', fs_category: 'current_assets', parent: '1100',
    description:
      'ISR que terceros retuvieron a la empresa —clientes sobre honorarios y arrendamiento, y el ' +
      'banco sobre los intereses que paga— y que se acredita contra el impuesto propio. La ' +
      'descripción decía sólo «clientes» y por eso parecía que la retención bancaria necesitaba ' +
      'cuenta aparte: no la necesita, porque las dos son créditos contra el MISMO impuesto anual. ' +
      'Separarlas sería una cuenta más sin una pregunta detrás.',
  },
  {
    code: '1146', name: 'IVA Retenido a Favor', account_type: 'asset',
    normal_balance: 'debit', fs_category: 'current_assets', parent: '1100',
    description: 'The IVA its customers withheld from the company.',
  },
  {
    // MNE-001-915 (#308). SAT grouping code 113.01. Where the month's IVA
    // determination leaves a balance in favour, and what a later month's
    // return credits (LIVA art. 6o.).
    code: '1131', name: 'IVA a Favor', account_type: 'asset',
    normal_balance: 'debit', fs_category: 'current_assets', parent: '1100',
    description:
      'The IVA balance in favour a month\'s determination leaves (LIVA art. 6o.): the draft of ' +
      '`filing post --form iva` debits it when the creditable IVA exceeds the IVA charged, and ' +
      'a later month\'s draft credits it when its return credits that balance.',
  },
  {
    // MNE-001-915 (#308). SAT grouping code 114.01. The provisional ISR paid
    // in the year (LISR art. 14), apart from 1145, which is ISR others withheld.
    code: '1147', name: 'Pagos Provisionales de ISR', account_type: 'asset',
    normal_balance: 'debit', fs_category: 'current_assets', parent: '1100',
    description:
      'The ISR paid in the year\'s provisional payments (LISR art. 14), credited against the ' +
      'annual ISR. Not 1145, which is ISR others withheld from the entity.',
  },
  {
    code: '1150', name: 'Anticipo a Proveedores', account_type: 'asset',
    normal_balance: 'debit', fs_category: 'current_assets', parent: '1100',
    description: 'Advances paid: a right to receive the goods or service, not an expense.',
  },
  {
    code: '1160', name: 'Pagos Anticipados', account_type: 'asset',
    normal_balance: 'debit', fs_category: 'current_assets', parent: '1100',
    description: 'Insurance, rent and subscriptions that cover future periods; they are expensed month by month.',
  },
  {
    code: '1165', name: 'IEPS Acreditable', account_type: 'asset',
    normal_balance: 'debit', fs_category: 'current_assets', parent: '1100',
    description: 'IEPS of paid bills, creditable. Only for a taxpayer of the IEPS; for everybody else it is part of the cost.',
  },
  {
    // MNE-001-496 (#694) · Where the IEPS of a received bill waits until it is
    // paid (LIEPS art. 4o., fr. V), as 1135 holds its VAT. Created only when the
    // panel's IEPS treatment makes it creditable (`cuentasRequeridasPara`): for
    // everybody else the IEPS is cost and the account would be dead weight. It
    // is born with no SAT grouping code; the firm maps it with `account map set`
    // (119.03).
    code: '1166', name: 'IEPS Pendiente de Acreditar', account_type: 'asset',
    normal_balance: 'debit', fs_category: 'current_assets', parent: '1100',
    description:
      'IEPS transferred on received bills not yet paid, PUE or PPD. It is creditable once paid: each ' +
      'payment moves its share to 1165. Only for a taxpayer of the IEPS.',
  },
  {
    // MNE-001-1003 (#1318) · What a third party owes for a received CFDI billed
    // on its behalf, when a person answers that the third party owes it: the whole CFDI, its IVA included.
    // Never 1120, whose balance must match the open invoices at the close. The
    // owner's decision of 21 Dec 2026 seeds it under the SAT grouping code 107.05
    // (other sundry debtors); an administrator repoints the role with `account role set`.
    // 1175 and not 1170: tests/integration/g1b-ataque creates its own 1170.
    code: '1175', name: 'Otros Deudores Diversos', account_type: 'asset',
    normal_balance: 'debit', fs_category: 'current_assets', parent: '1100', groupingCode: '107.05',
    description:
      'What a third party owes for a received CFDI paid on its behalf (ACuentaTerceros node): ' +
      'the whole amount, its IVA included, which is neither an expense nor creditable IVA of the entity. SAT grouping code 107.05.',
  },
  // ── Liabilities ──
  {
    // Same reason as 1130: seeded here as well as in the base chart, so an
    // onboarded chart cannot be left with the pending account but not the
    // due one.
    code: '2120', name: 'IVA Trasladado', account_type: 'liability',
    normal_balance: 'credit', fs_category: 'current_liabilities', parent: '2100',
    description:
      'IVA efectivamente cobrado y por tanto causado en el mes. Es el destino del ' +
      '2125 cuando se cobra la factura.',
  },
  {
    // MNE-001-915 (#308). SAT grouping code 213.01. 2120 holds the IVA caused
    // in the month; once the month is determined, what the return leaves
    // payable moves here until it is paid on the 17th (LIVA art. 5o.-D).
    code: '2122', name: 'IVA por Pagar', account_type: 'liability',
    normal_balance: 'credit', fs_category: 'current_liabilities', parent: '2100',
    description:
      'The IVA payable a month\'s determination leaves: the IVA charged less the creditable ' +
      'IVA, the IVA withheld and the balance in favour credited (LIVA art. 5o.-D). The draft ' +
      'of `filing post --form iva` credits it; the payment of the return settles it.',
  },
  {
    code: '2125', name: 'IVA Trasladado No Cobrado', account_type: 'liability',
    normal_balance: 'credit', fs_category: 'current_liabilities', parent: '2100',
    description:
      'IVA de ventas PPD aún no cobradas. El IVA se causa al COBRAR: llevarlo directo a ' +
      'IVA Trasladado adelanta el entero del impuesto.',
  },
  {
    // MNE-001-056 (#309). The two withholding roles shared 2140 «Retenciones
    // por Pagar» with each other and with payroll ISR, so no balance said how
    // much had been withheld from vendors, nor of which tax: the 17th pays
    // them on separate lines. One account per tax, each only these.
    code: '2141', name: 'ISR Retenido por Enterar', account_type: 'liability',
    normal_balance: 'credit', fs_category: 'current_liabilities', parent: '2100',
    description:
      'ISR retenido a personas físicas por honorarios (LISR 106) y arrendamiento (LISR 116), ' +
      'pendiente de enterar el día 17. Su saldo es la suma de lo retenido.',
  },
  {
    code: '2142', name: 'IVA Retenido por Enterar', account_type: 'liability',
    normal_balance: 'credit', fs_category: 'current_liabilities', parent: '2100',
    description:
      'IVA retenido a personas físicas —dos terceras partes del trasladado (RLIVA 3-I)—, ' +
      'pendiente de enterar el día 17. Su saldo es la suma de lo retenido.',
  },
  {
    code: '2150', name: 'Anticipos de Clientes', account_type: 'liability',
    normal_balance: 'credit', fs_category: 'current_liabilities', parent: '2100',
    description: 'Anticipos recibidos: pasivo hasta que se devenga el ingreso.',
  },
  {
    // MNE-001-299 (#111). The contract liability a calendar turns into revenue
    // (NIF D-1), apart from 2150: an advance is released when it is applied to
    // an invoice, this one month by month, and one balance cannot back both.
    // SAT grouping code 203.18, other collections in advance.
    code: '2158', name: 'Ingresos Cobrados por Anticipado', account_type: 'liability',
    normal_balance: 'credit', fs_category: 'current_liabilities', parent: '2100',
    description: 'Servicios cobrados o facturados por adelantado: pasivo que se reconoce como ingreso mes a mes con su calendario (deferred-revenue).',
  },
  {
    code: '2160', name: 'Sueldos por Pagar', account_type: 'liability',
    normal_balance: 'credit', fs_category: 'current_liabilities', parent: '2100',
    description: 'Neto de nómina pendiente de pagar al trabajador.',
  },
  {
    code: '2170', name: 'IMSS por Pagar', account_type: 'liability',
    normal_balance: 'credit', fs_category: 'current_liabilities', parent: '2100',
    description: 'Cuotas obrero-patronales pendientes de entero.',
  },
  {
    code: '2180', name: 'IEPS por Pagar', account_type: 'liability',
    normal_balance: 'credit', fs_category: 'current_liabilities', parent: '2100',
    description: 'IEPS trasladado a clientes, pendiente de entero.',
  },
  {
    // #699 · The IEPS of a PPD sale is caused on collection and on what is
    // collected (LIEPS art. 10), as its VAT is: it waits here, as the VAT
    // waits in 2125, and each collection moves its share to 2180. Grouping
    // code 209.02 «IEPS trasladado no cobrado» (Anexo 24), set by
    // `account map set` like every seeded account.
    code: '2181', name: 'IEPS Trasladado No Cobrado', account_type: 'liability',
    normal_balance: 'credit', fs_category: 'current_liabilities', parent: '2100',
    description:
      'IEPS de ventas PPD aún no cobradas. El IEPS se causa al COBRAR (LIEPS art. 10): ' +
      'llevarlo directo a IEPS por Pagar adelanta el entero del impuesto.',
  },
  {
    code: '2190', name: 'Impuestos Locales por Pagar', account_type: 'liability',
    normal_balance: 'credit', fs_category: 'current_liabilities', parent: '2100',
    description: 'ISH y otros impuestos estatales; viven en su propio complemento del CFDI.',
  },
  // ── Results ──
  {
    code: '4400', name: 'Devoluciones y Descuentos sobre Ventas', account_type: 'revenue',
    normal_balance: 'debit', fs_category: 'revenue', parent: '4000',
    description: 'Contra-ingreso: reduce las ventas, no es un gasto.',
  },
  {
    code: '5200', name: 'Devoluciones y Descuentos sobre Compras', account_type: 'expense',
    normal_balance: 'credit', fs_category: 'cogs', parent: '5000',
    description: 'Contra-costo: reduce las compras.',
  },
  {
    // 4300 y no 4200. El razonamiento de arriba es correcto y el número que
    // eligió lo contradecía: 4200 es «Ingresos por Servicios» en el catálogo
    // base, que corre ANTES, así que la guarda por código se saltaba esta
    // cuenta y el rol acababa apuntando a ingresos de operación — igual de
    // cotejables contra los CFDI emitidos que 4100, que es justo lo que la
    // descripción quería evitar. 4300 «Otros Ingresos» ya existe en el
    // catálogo base con este nombre exacto y este mismo fs_category; se
    // declara aquí ADEMÁS porque el catálogo base es condicional y sobre uno
    // importado la cuenta tiene que existir igual.
    code: '4300', name: 'Otros Ingresos', account_type: 'revenue',
    normal_balance: 'credit', fs_category: 'other_income', parent: '4000',
    description:
      'Ingresos que no provienen de una venta. Existe porque la política ' +
      '`pago_corto_residual` permite tratar como ganancia el saldo que deja de ' +
      'deberse al cerrar un gasto pagando de menos, y esa ganancia no puede ' +
      'ensuciar 4100: las ventas se comparan contra los CFDI emitidos.',
  },
  {
    // F05d. Las comisiones NO van a 6300 «Gastos Financieros» aunque quepan:
    // mezclar el costo de mover dinero con el costo de pedirlo empobrece el
    // estado de resultados justo en la línea donde un despacho mira si el
    // banco le está saliendo caro. (La pérdida cambiaria, que también vivió
    // en 6300, salió a su propia 6320 por el mismo argumento — R4.)
    code: '6310', name: 'Comisiones y Gastos Bancarios', account_type: 'expense',
    normal_balance: 'debit', fs_category: 'other_expenses', parent: '6000',
    description:
      'Comisiones de manejo de cuenta, transferencias y devoluciones que cobra el banco. ' +
      'Su IVA se acredita en el mes del cargo, porque el cargo es el pago (LIVA arts. 1-B y 5 ' +
      'fr. III): `bank fee post` lo pasa de 1135 a 1130 en el mismo acto. Conserva el CFDI del ' +
      'banco: sin él no hay acreditamiento (art. 5 fr. II).',
  },
  {
    // F05d. Separado de 4300 «Otros Ingresos» por la misma razón: el interés
    // que paga el banco es un producto financiero recurrente, y confundirlo con
    // lo esporádico esconde la única partida de ingreso que un tesorero mira.
    code: '4310', name: 'Productos Financieros', account_type: 'revenue',
    normal_balance: 'credit', fs_category: 'other_income', parent: '4000',
    description:
      'Intereses ganados sobre saldos e inversiones. El ISR que el banco retiene sobre ellos ' +
      'NO es gasto: es pago provisional a favor (1145), y tratarlo como gasto lo pierde.',
  },
  {
    // F06a. La ficha del activo necesita a dónde mandar el gasto y el
    // acumulado, y una entidad que IMPORTÓ su catálogo puede no traer 1290 ni
    // 6140 — el mismo argumento que metió aquí a las cuatro cuentas de IVA.
    // La primera versión venía SIN rol «para no crear capacidad huérfana», y
    // la prueba de la casa la rechazó: toda cuenta de esta lista lleva su rol,
    // porque una cuenta sembrada que ningún rol nombra es exactamente la que
    // alguien cablea después a mano y por código.
    code: '1290', name: 'Depreciación Acumulada', account_type: 'contra_asset',
    normal_balance: 'credit', fs_category: 'non_current_assets', parent: '1200',
    description: 'Contra-activo: el costo ya consumido de los activos fijos. La abona cada corrida mensual.',
  },
  {
    code: '6140', name: 'Depreciación', account_type: 'expense',
    normal_balance: 'debit', fs_category: 'operating_expenses', parent: '6100',
    description: 'El gasto mensual por depreciación. Lo carga la corrida contra 1290.',
  },
  {
    code: '6900', name: 'Gastos No Deducibles', account_type: 'expense',
    normal_balance: 'debit', fs_category: 'operating_expenses', parent: '6000',
    description:
      'Consumos no deducibles, pagos en efectivo sobre el límite y demás partidas que no ' +
      'cumplen requisitos fiscales. Separarlas simplifica la conciliación fiscal-contable.',
  },
  {
    // R4 · NIF B-15. La utilidad cambiaria compartía la 4300 con
    // otros_ingresos y eso las hacía INDISTINGUIBLES: B-15 exige identificar
    // la fluctuación cambiaria, y una cifra fundida con el pago corto
    // residual no se identifica. Cuenta propia, mismo fs_category que 4300
    // (other_income es categoría legal del CHECK de la 001): que la mitad
    // ganadora y la perdedora (6320) vivan en secciones opuestas del estado
    // de resultados NO es el defecto — el neteo de la fluctuación que pide
    // B-3 es de la PRESENTACIÓN (lo hace el reporte), no de las cuentas.
    code: '4320', name: 'Utilidad Cambiaria', account_type: 'revenue',
    normal_balance: 'credit', fs_category: 'other_income', parent: '4000',
    description:
      'Fluctuación cambiaria a favor: la diferencia entre el tipo del origen y el del cobro, ' +
      'pago o cierre. Separada de 4300 porque NIF B-15 exige identificarla, y fundida con ' +
      'otros ingresos no se puede ni netear en la presentación.',
  },
  {
    // R4 · NIF B-15. La pérdida cambiaria apuntaba a la 6300 «Gastos
    // Financieros», que el catálogo base trae pero esta lista NO sembraba:
    // sobre un catálogo importado sin 6300, requireRole reventaba en el
    // primer asiento con fluctuación. Y aunque existiera, repartir la pérdida
    // cambiaria DENTRO de los gastos financieros la hacía invisible — la 6300
    // se queda como genérica del costo financiero y la fluctuación tiene
    // cuenta propia, igual que 6310 sacó de ahí las comisiones bancarias.
    code: '6320', name: 'Pérdida Cambiaria', account_type: 'expense',
    normal_balance: 'debit', fs_category: 'other_expenses', parent: '6000',
    description:
      'Fluctuación cambiaria en contra: el peso se movió entre el origen y el cobro, pago o ' +
      'cierre. No va dentro de 6300 «Gastos Financieros»: el costo de pedir dinero y el efecto ' +
      'de que la moneda se moviera son preguntas distintas del mismo estado de resultados.',
  },
  {
    // MNE-001-879 (#1069). What an asset still carried when it leaves the
    // books: `asset dispose` charges it here. Another expense, never the
    // monthly depreciation of 6140.
    code: '6330', name: 'Pérdida en Baja de Activo Fijo', account_type: 'expense',
    normal_balance: 'debit', fs_category: 'other_expenses', parent: '6000',
    description:
      'El valor en libros de un activo fijo que se da de baja sin recibir nada por él ' +
      '(desecho, donación o siniestro), o lo que le falta a su precio de venta para cubrirlo. ' +
      'La carga el borrador de `asset dispose`.',
  },
  {
    // MNE-001-879 (#1069), part 3. What a sale brings above the book value:
    // other income, never 4100, whose sales are matched against the issued CFDI.
    code: '4330', name: 'Utilidad en Venta de Activo Fijo', account_type: 'revenue',
    normal_balance: 'credit', fs_category: 'other_income', parent: '4000',
    description:
      'Lo que se recibe por un activo fijo vendido por encima de su valor en libros, sin IVA. ' +
      'La abona el borrador de `asset dispose --proceeds`.',
  },
];

/**
 * Roles the seed never maps (decision review #1507). Which revenue is not
 * accumulable income (LISR art. 16) is the administrator's call, account by
 * account: no default account can say it, and a default mapping would take an
 * account out of the provisional ISR's nominal income without anybody
 * deciding it. `account role set` accepts it; seeding skips it.
 */
export const UNSEEDED_ROLES = ['ingreso_no_acumulable_isr'] as const satisfies readonly AccountRole[];

/**
 * Role → account code. Where the chart already had a suitable account it is
 * reused; the rest point to the ones created above.
 */
export const ROLE_MAP: Record<Exclude<AccountRole, (typeof UNSEEDED_ROLES)[number]>, string> = {
  // Income and collection
  ingreso: '4100',
  otros_ingresos: '4300',
  devolucion_ventas: '4400',
  anticipo_clientes: '2150',
  ingreso_cobrado_por_anticipado: '2158',
  cxc: '1120',
  // MNE-001-1003: a third party's debt for a CFDI paid on its behalf, apart from the customers' 1120.
  cxc_terceros: '1175',
  // BAN-1 (#324): a leaf, never 1110 «Caja y Bancos». 1110 is the PARENT of
  // the bank accounts, and a role that posts to a parent leaves that parent
  // with a balance of its own on top of its children's, which every roll-up
  // of the trial balance then counts twice. Seeded entities that still point
  // at 1110 are repointed by `npm run backfill:account-roles`.
  banco: '1111',
  // BAN-1 (#324): cash as a whole, read by the cash-flow statement with its
  // descendants. 1110 «Caja y Bancos» is the parent of every bank account in
  // both charts, the Mexican and the neutral one. It is in NON_POSTING_ROLES.
  efectivo: '1110',
  iva_trasladado: '2120',
  iva_trasladado_no_cobrado: '2125',
  // The month's determination (MNE-001-915): payable or in favour.
  iva_por_pagar: '2122',
  iva_a_favor: '1131',
  // Purchases, expenses and assets
  gasto: '6100',
  gasto_no_deducible: '6900',
  gasto_anticipado: '1160',
  inventario: '1140',
  // #1508: a purchase from a vendor that supplies merchandise, on direct-cost books.
  // 5100 is in the universal stratum (chart-seed.ts), so every entity gets it.
  costo_ventas: '5100',
  // #1464 (MNE-001-1204): a count difference or an NRV write-down is cost of
  // sales unless the firm repoints it; the allowance for obsolete inventory is
  // 1149, a contra-asset of the universal stratum.
  ajuste_inventario: '5100',
  estimacion_inventario: '1149',
  activo_fijo: '1210',
  depreciacion_acumulada: '1290',
  depreciacion_gasto: '6140',
  devolucion_compras: '5200',
  anticipo_proveedores: '1150',
  cxp: '2110',
  iva_acreditable: '1130',
  iva_pendiente_acreditar: '1135',
  iva_retenido_por_acreditar: '1137',
  // Withholdings
  isr_retenido_por_pagar: '2141',
  iva_retenido_por_pagar: '2142',
  isr_retenido_a_favor: '1145',
  iva_retenido_a_favor: '1146',
  // The year's provisional ISR payments (MNE-001-915, LISR art. 14).
  isr_pagos_provisionales: '1147',
  // Other taxes
  ieps_acreditable: '1165',
  // MNE-001-496: seeded only where the IEPS is creditable (`rolesPara`).
  ieps_pendiente_acreditar: '1166',
  ieps_por_pagar: '2180',
  ieps_trasladado_no_cobrado: '2181',
  impuestos_locales_gasto: '6100',
  impuestos_locales_por_pagar: '2190',
  // Payroll
  sueldos_gasto: '6110',
  sueldos_por_pagar: '2160',
  isr_nomina_por_pagar: '2140',
  imss_por_pagar: '2170',
  // Provisiones de beneficios a empleados (D1). Las cuatro cuentas viven en el
  // ESTRATO MEXICANO del catálogo base (chart-seed.ts), porque el aguinaldo y
  // la prima vacacional son de la LFT y no significan nada en Delaware; por eso
  // los cuatro roles están además en ROLES_FISCALES_MX y una entidad no
  // mexicana no los recibe.
  provision_aguinaldo: '2202',
  provision_vacaciones: '2203',
  provision_prima_vacacional: '2204',
  provision_prestaciones_gasto: '6116',
  // The PTU of the year (MNE-001-298, ptu.ts): its liability and its charge.
  provision_ptu: '2205',
  ptu_gasto: '6117',
  // The income tax of the year (MNE-001-300, income-tax-provision.ts): the
  // tax payable and the charge of the current tax.
  isr_por_pagar: '2130',
  isr_causado_gasto: '6410',
  // FX differences — cuentas PROPIAS (R4): en 4300/6300 la fluctuación se
  // fundía con otros ingresos y con los gastos financieros, y NIF B-15 exige
  // poder identificarla. El neteo que pide B-3 lo hace la presentación.
  comision_bancaria: '6310',
  producto_financiero: '4310',
  utilidad_cambiaria: '4320',
  perdida_cambiaria: '6320',
  perdida_baja_activo: '6330',
  utilidad_venta_activo: '4330',
  // The annual close (MNE-001-867): 3900, 3300 and 3200 of the universal
  // stratum, so every entity gets them. Never 3100 «Capital Social»: share
  // capital only moves by a corporate act (NIF C-11).
  resumen_de_resultados: '3900',
  resultado_del_ejercicio: '3300',
  resultados_acumulados: '3200',
};

/**
 * Roles that name an account to READ, not to post to (BAN-1, #324).
 *
 * `efectivo` anchors cash on 1110, a parent by design: the cash-flow statement
 * reads it with its descendants, and nothing posts there. The plan criterion
 * `posting-roles-point-to-leaf-accounts` exempts these roles from the leaf
 * rule, and goes red if a CFDI case or a posting path ever uses one, so this
 * list cannot become a way around the rule.
 */
export const NON_POSTING_ROLES: readonly AccountRole[] = ['efectivo'];

// ── Qué de todo esto es mexicano ─────────────────────────────
//
// REQUIRED_ACCOUNTS y ROLE_MAP se sembraban ENTEROS en toda entidad, sin mirar
// el país, porque esta capa nació para el CFDI y el CFDI es mexicano por
// definición. Pero la lista mezcla dos cosas: impuestos mexicanos (IVA, IEPS,
// retenciones, IMSS) y contabilidad general que cualquier país necesita
// (anticipos de clientes y proveedores, pagos anticipados, sueldos por pagar,
// devoluciones sobre ventas y sobre compras).
//
// Separarlas no es cosmética: catorce de los treinta y un roles apuntan a
// códigos que sólo trae el catálogo base, y `ar-ap-posting.ts` exige cxc, cxp,
// banco, ingreso y gasto con requireRole en toda factura. Quitarle los roles a
// una entidad no mexicana la dejaría sin postear nada; quitarle sólo el
// estrato fiscal mexicano le quita exactamente lo que no puede usar.

/** Códigos de REQUIRED_ACCOUNTS que sólo existen en una contabilidad mexicana. */
const CODIGOS_FISCALES_MX = new Set([
  '1130', // IVA Acreditable
  '1131', // IVA balance in favour (MNE-001-915)
  '1135', // IVA Pendiente de Acreditar
  '1137', // IVA withheld to vendors, waiting for its remittance (MNE-001-909)
  '1145', // ISR Retenido a Favor
  '1146', // IVA Retenido a Favor
  '1147', // provisional ISR payments (MNE-001-915)
  '1165', // IEPS Acreditable
  '1166', // Pending received IEPS (MNE-001-496), and only where it is creditable
  '1175', // Other sundry debtors (MNE-001-1003): a CFDI paid on a third party's behalf
  '2120', // IVA Trasladado
  '2122', // IVA payable (MNE-001-915)
  '2125', // IVA Trasladado No Cobrado
  '2141', // ISR Retenido por Enterar
  '2142', // IVA Retenido por Enterar
  '2170', // IMSS por Pagar
  '2180', // IEPS por Pagar
  '2181', // IEPS Trasladado No Cobrado
  '2190', // Impuestos Locales por Pagar
]);

/**
 * Roles que no significan nada fuera de México. Los dos genéricos de impuesto
 * —iva_trasladado e iva_acreditable— NO están aquí a propósito: el motor los
 * pide en cuanto una factura trae impuesto, venga de donde venga, así que una
 * entidad no mexicana los conserva apuntando al estrato fiscal neutro.
 * MNE-001-988: except the creditable one on a United States entity
 * (`rolesPara`): the tax of its purchases is cost, and nothing asks for it.
 */
const ROLES_FISCALES_MX: readonly AccountRole[] = [
  'iva_trasladado_no_cobrado',
  'iva_pendiente_acreditar',
  'iva_retenido_por_acreditar',
  'isr_retenido_por_pagar',
  'iva_retenido_por_pagar',
  'isr_retenido_a_favor',
  'iva_retenido_a_favor',
  'ieps_acreditable',
  'ieps_pendiente_acreditar',
  'ieps_por_pagar',
  'ieps_trasladado_no_cobrado',
  'impuestos_locales_gasto',
  'impuestos_locales_por_pagar',
  'isr_nomina_por_pagar',
  'imss_por_pagar',
  // Prestaciones de la LFT: aguinaldo (87), vacaciones (76) y prima vacacional
  // (80). No hay equivalente fuera de México, y sus cuentas sólo se siembran en
  // el estrato mexicano: dejarlos pasar mandaría a `unmapped` cuatro roles en
  // toda entidad estadounidense, que es ruido en la salida del alta.
  'provision_aguinaldo',
  'provision_vacaciones',
  'provision_prima_vacacional',
  'provision_prestaciones_gasto',
  // The PTU of LFT art. 117-131 and its charge (MNE-001-298).
  'provision_ptu',
  'ptu_gasto',
  // The year's income tax of LISR art. 9 and its charge (MNE-001-300).
  'isr_por_pagar',
  'isr_causado_gasto',
  // A CFDI billed on behalf of a third party (MNE-001-1003): its account carries a SAT grouping code.
  'cxc_terceros',
  // The month's IVA determination and the provisional ISR (MNE-001-915).
  'iva_por_pagar',
  'iva_a_favor',
  'isr_pagos_provisionales',
];

/** Where the two generic tax roles and the bank role land in a non-Mexican entity. */
const ROLES_NEUTROS: Partial<Record<AccountRole, string>> = {
  // 1111 is a peso account of the Mexican stratum; the neutral chart has its
  // own bank leaf, the same one `cash_payroll` uses in the US bucket map.
  banco: '1115',            // Cuenta Bancaria Operativa
  iva_trasladado: '2135',   // Impuesto sobre Ventas por Pagar
  iva_acreditable: '1136',  // Impuesto Acreditable sobre Compras
};

/** The role only an entity whose received IEPS is creditable needs, and its account (MNE-001-496). */
const PENDING_IEPS = { role: 'ieps_pendiente_acreditar', code: '1166' } as const satisfies { role: AccountRole; code: string };

/**
 * Las cuentas que le tocan a la entidad según lleve o no libros mexicanos.
 * `creditableIeps` (MNE-001-496): whether the panel says its IEPS is
 * creditable; without it, 1166 is not one of them.
 */
export function cuentasRequeridasPara(esMexicana: boolean, creditableIeps = false): AccountSpec[] {
  return REQUIRED_ACCOUNTS.filter(
    (a) => (esMexicana || !CODIGOS_FISCALES_MX.has(a.code)) && (creditableIeps || a.code !== PENDING_IEPS.code)
  );
}

/**
 * Los roles que le tocan a la entidad.
 *
 * Se DERIVA de ROLE_MAP en vez de escribirse aparte: ROLE_MAP está tipado como
 * un `Record` de todo AccountRole salvo UNSEEDED_ROLES, así que el compilador obliga a mapear todo rol
 * nuevo de la taxonomía. Una segunda lista escrita a mano perdería esa
 * garantía y se desincronizaría en el primer rol que alguien añada.
 */
export function rolesPara(
  esMexicana: boolean,
  purchaseTaxIsCost = false,
  /** MNE-001-496: with the pending role of a received IEPS, which only a creditable one waits in. */
  creditableIeps = false
): Partial<Record<AccountRole, string>> {
  if (esMexicana) {
    const roles: Partial<Record<AccountRole, string>> = { ...ROLE_MAP };
    if (!creditableIeps) delete roles[PENDING_IEPS.role];
    return roles;
  }
  const salida: Partial<Record<AccountRole, string>> = {};
  for (const [rol, codigo] of Object.entries(ROLE_MAP) as [AccountRole, string][]) {
    if (ROLES_FISCALES_MX.includes(rol)) continue;
    if (purchaseTaxIsCost && rol === 'iva_acreditable') continue;
    salida[rol] = ROLES_NEUTROS[rol] ?? codigo;
  }
  return salida;
}

export interface SeedResult {
  accountsCreated: string[];
  rolesMapped: number;
  /** Roles whose account is missing from the chart, or is not one the role can post to, and could not be mapped. */
  unmapped: Array<{ role: string; code: string }>;
}

/**
 * Idempotent: creates only the missing accounts and maps only the roles that
 * have no mapping yet, so re-running it never overwrites a manual choice.
 *
 * A created account hangs from its spec's `parent` only when the entity has
 * that code as a header. On a chart the entity imported, the code may be
 * missing or may be an account that takes entries; the account is then
 * created at the root. An account that already exists keeps its parent, NULL
 * included: a root left by an older seed cannot be told from a chosen one.
 *
 * MNE-001-496: 1166 and its role are seeded only when the panel's IEPS
 * treatment says the entity's IEPS is creditable, read here so every caller
 * gets the same answer; and the role is mapped only to a debit-balance asset
 * that takes entries. A chart that uses 1166 for something else keeps it, and
 * the role is reported unmapped.
 */
export async function seedAccountRoles(
  entityId: string,
  tenantId: string,
  createdBy: string,
  /** Corre dentro de la transacción del llamador en vez de abrir una propia:
   *  el alta de entidad siembra catálogo y roles en un solo acto.
   *  `esMexicana` por omisión true: ante la duda, contabilidad mexicana.
   *  `purchaseTaxIsCost` (MNE-001-988): without the creditable-tax role. */
  options?: { client?: pg.PoolClient; esMexicana?: boolean; purchaseTaxIsCost?: boolean }
): Promise<SeedResult> {
  const esMexicana = options?.esMexicana ?? true;
  const run = async (client: pg.PoolClient): Promise<SeedResult> => {
    const creditableIeps =
      esMexicana && (await getPolicy({ tenantId, entityId }, 'tratamiento_ieps', client)).value === 'acreditable';
    const existing = await client.query<{ code: string; id: string; is_header: boolean; holds_debit_asset: boolean }>(
      `SELECT code, id, is_header,
              (is_active AND NOT is_header AND account_type = 'asset' AND normal_balance = 'debit') AS holds_debit_asset
         FROM accounts WHERE entity_id = $1`,
      [entityId]
    );
    const pendingIepsUnfit = existing.rows.some((r) => r.code === PENDING_IEPS.code && !r.holds_debit_asset);
    const byCode = new Map(existing.rows.map((r) => [r.code, r.id]));
    const headers = new Map(existing.rows.filter((r) => r.is_header).map((r) => [r.code, r.id]));
    const accountsCreated: string[] = [];

    for (const spec of cuentasRequeridasPara(esMexicana, creditableIeps)) {
      if (byCode.has(spec.code)) continue;
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO accounts (
           code, name, account_type, normal_balance, fs_category, description,
           entity_id, allow_manual_entries, is_header, created_by, parent_id, codigo_agrupador_sat
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,true,false,$8,$9,$10)
         RETURNING id`,
        [
          spec.code, spec.name, spec.account_type, spec.normal_balance,
          spec.fs_category ?? null, spec.description, entityId, createdBy,
          (spec.parent && headers.get(spec.parent)) ?? null, spec.groupingCode ?? null,
        ]
      );
      byCode.set(spec.code, inserted.rows[0].id);
      accountsCreated.push(`${spec.code} ${spec.name}`);
    }

    let rolesMapped = 0;
    const unmapped: SeedResult['unmapped'] = [];
    for (const [role, code] of Object.entries(rolesPara(esMexicana, options?.purchaseTaxIsCost, creditableIeps))) {
      const accountId = byCode.get(code);
      if (!accountId || (role === PENDING_IEPS.role && pendingIepsUnfit)) {
        unmapped.push({ role, code });
        continue;
      }
      const r = await client.query(
        `INSERT INTO account_roles (tenant_id, entity_id, role, account_id)
         VALUES ($1, $2, $3, $4)
         -- No target: uniqueness lives in two partial indexes (default role
         -- with qualifier NULL, and qualified role). Naming the old
         -- constraint would not protect the NULL case at all.
         ON CONFLICT DO NOTHING`,
        [tenantId, entityId, role, accountId]
      );
      rolesMapped += r.rowCount ?? 0;
    }

    return { accountsCreated, rolesMapped, unmapped };
  };

  return options?.client ? run(options.client) : withTransaction(run);
}
