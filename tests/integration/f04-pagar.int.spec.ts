import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import Decimal from 'decimal.js';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, fechaEnPeriodo, saldoDe, type Fixture } from './helpers/tenant-fixture.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { approveBill } from '../../src/services/ap/bill-service.js';
import {
  recordVendorPayment,
  applyVendorPayment,
} from '../../src/services/payments/payment-service.js';
import { AccountingError, ValidationError } from '../../src/utils/errors.js';
import {
  resolvePolicy,
  seedPolicies,
  reopenPolicy,
} from '../../src/services/policy/policy-service.js';

/**
 * F04 · PAGAR, contra la base real.
 *
 * Tres cosas que hasta hoy no se podían hacer y una que se hacía mal:
 *
 *   1. EL ANTICIPO REPARTIDO DESPUÉS. Una transferencia global al proveedor
 *      quedaba en 1150 sin forma de aplicarla nunca a las facturas concretas.
 *   2. EL DESCUENTO POR PRONTO PAGO. Se rechazaba en voz alta diciendo que
 *      faltaba una cuenta que llevaba sembrada desde el principio (5200).
 *   3. EL PAGO CORTO. Cerrar un gasto pagando de menos, con motivo escrito y
 *      con la cuenta destino decidida por el panel, no por el código.
 *   4. Y el residuo: el IVA de la parte condonada, que si no sale de 1135 en
 *      el mismo asiento se queda vivo para siempre en un gasto CERRADO.
 *
 * Todo contra Postgres real, porque lo que importa no es que las funciones se
 * llamen, sino dónde acaban los saldos.
 */

let f: Fixture;
let cuentaPendiente: string;
let cuentaAcreditable: string;
let cuentaCxp: string;
let cuentaAnticipo: string;
let cuentaDescuento: string;
let cuentaOtrosIngresos: string;

async function cuentaPorCodigo(entityId: string, code: string): Promise<string> {
  const r = await query<{ id: string }>(
    `SELECT id FROM accounts WHERE entity_id = $1 AND code = $2`,
    [entityId, code]
  );
  if (r.rows.length === 0) throw new Error(`falta la cuenta ${code}`);
  return r.rows[0].id;
}

beforeAll(async () => {
  f = await crearInquilino('F04 pagar', { runningYearOpen: true });
  cuentaPendiente = await cuentaPorCodigo(f.entityId, '1135');
  cuentaAcreditable = await cuentaPorCodigo(f.entityId, '1130');
  cuentaCxp = await cuentaPorCodigo(f.entityId, '2110');
  cuentaAnticipo = await cuentaPorCodigo(f.entityId, '1150');
  cuentaDescuento = await cuentaPorCodigo(f.entityId, '5200');
  // 4300 y no 4200. Esta línea decía 4200 y la prueba pasaba POR la colisión,
  // no a pesar de ella: en el catálogo base 4200 es «Ingresos por Servicios»,
  // así que la semilla de roles se saltaba su propia cuenta y el rol
  // `otros_ingresos` resolvía a ingresos de operación. La prueba pedía ese
  // mismo id y lo llamaba «otros ingresos», de modo que el ✅ describía el
  // defecto. Por eso ahora también se afirma el NOMBRE: un código acertado con
  // la cuenta equivocada es exactamente lo que no se ve.
  cuentaOtrosIngresos = await cuentaPorCodigo(f.entityId, '4300');
  // El panel se siembra a nivel de INQUILINO (entity_id NULL), y ahí es donde
  // se resuelve: `resolvePolicy` exige el mismo alcance en que la decisión
  // está pendiente.
  await seedPolicies({ tenantId: f.tenantId });
}, 120_000);

/**
 * El periodo en el que cayó el ASIENTO DE LA APLICACIÓN, que no es el del
 * gasto.
 *
 * Aplicar un pago es un evento de HOY: el efectivo salió del banco en su
 * fecha y ya se posteó entonces; repartirlo entre facturas es una decisión
 * posterior, y su asiento lleva la fecha en que se toma. Medir los saldos en
 * el periodo del gasto —que es lo que este archivo hacía— encontraba las
 * cuentas intactas y parecía que la aplicación no había movido nada.
 */
function periodoDelAsiento(r: { journalEntry: { fiscal_period_id?: string } | null }): string {
  const periodo = r.journalEntry?.fiscal_period_id;
  if (!periodo) throw new Error('la aplicación tiene que haber generado asiento');
  return periodo;
}

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

/** Un gasto a crédito (PPD) aprobado: pasivo en el mayor, IVA aparcado en 1135. */
async function gastoAprobado(
  subtotal = '1000.00',
  iva = '160.00'
): Promise<{ billId: string; numero: string; total: string; periodo: string; vendorId: string }> {
  const total = new Decimal(subtotal).plus(iva).toFixed(2);
  const fecha = fechaEnPeriodo();
  const billId = uuidv4();
  const vendorId = uuidv4();
  const marca = uuidv4().slice(0, 8);

  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1,$2,$3,'Proveedor F04','CCC030303CC3','rfc','MXN',$4)`,
    [vendorId, f.entityId, `V-${marca}`, f.userId]
  );
  await query(
    `INSERT INTO bills (
       cfdi_uuid, id, entity_id, bill_number, vendor_id, vendor_invoice_number,
       subtotal, tax_amount, total_amount, amount_due, amount_paid,
       currency_code, bill_date, due_date, status, created_by, terms
     ) VALUES (upper(gen_random_uuid()::text), $1,$2,$3,$4,$5,$6,$7,$8,$8,0,'MXN',$9,$9,'draft',$10,'PPD')`,
    [billId, f.entityId, `BILL-${marca}`, vendorId, `CFDI-${marca}`,
     subtotal, iva, total, fecha, f.userId]
  );
  await query(
    `INSERT INTO bill_lines (id, bill_id, line_number, account_id, description, quantity, unit_price, line_amount, tax_amount, total_amount)
     VALUES ($1,$2,1,$3,'Servicio a crédito',1,$4,$4,$5,$6)`,
    [uuidv4(), billId, await cuentaPorCodigo(f.entityId, '6100'), subtotal, iva, total]
  );

  const aprobado = await approveBill(billId, f.userId, { entityId: f.entityId });
  const periodo = (aprobado as { entry?: { fiscal_period_id: string } }).entry?.fiscal_period_id;
  return { billId, numero: `BILL-${marca}`, total, periodo: periodo as string, vendorId };
}

/** Una transferencia global al proveedor, sin aplicar a nada: anticipo puro. */
async function pagoACuenta(vendorId: string, importe: string): Promise<string> {
  const r = await recordVendorPayment(
    {
      entityId: f.entityId,
      counterpartyId: vendorId,
      paymentAmount: importe,
      paymentDate: fechaEnPeriodo(),
      paymentMethod: 'spei',
      applications: [],
      onAccount: true,
    },
    f.userId
  );
  return r.paymentId;
}

describe('el anticipo a proveedores se reparte DESPUÉS', () => {
  it('una transferencia global sin factura queda viva en 1150 y luego baja al aplicarse', async () => {
    const gasto = await gastoAprobado('1000.00', '160.00');
    const pagoId = await pagoACuenta(gasto.vendorId, '1160.00');

    const r = await applyVendorPayment(
      f.entityId, pagoId,
      [{ documentId: gasto.billId, amountApplied: '1160.00' }],
      f.userId
    );
    const periodo = periodoDelAsiento(r);

    expect(r.documentos[0].saldoNuevo).toBe('0.00');
    expect(r.documentos[0].estado).toBe('paid');
    expect(r.remanenteAnterior).toBe('1160.00');
    expect(r.remanenteNuevo).toBe('0.00');
    // El efectivo NO se mueve: ya salió del banco. Lo que se mueve es el
    // derecho, del anticipo (crédito: baja el activo) al pasivo que extingue
    // (débito: baja la deuda). Se miden las DOS patas del mismo asiento.
    const lineas = await lineasDelAsiento(r.journalEntry!.id);
    expect(lineas.get(cuentaAnticipo)?.credito).toBe('1160.0000');
    expect(lineas.get(cuentaCxp)?.debito).toBe('1160.0000');
    expect(periodo).toBeTruthy();
  });

  it('libera el IVA aparcado del gasto PPD que paga', async () => {
    const gasto = await gastoAprobado('2000.00', '320.00');
    const pagoId = await pagoACuenta(gasto.vendorId, '2320.00');

    expect(
      await saldoDe(cuentaPendiente, gasto.periodo),
      'aprobar el gasto PPD aparca su IVA'
    ).toBeGreaterThan(0);

    const r = await applyVendorPayment(
      f.entityId, pagoId,
      [{ documentId: gasto.billId, amountApplied: '2320.00' }],
      f.userId
    );

    const lineas = await lineasDelAsiento(r.journalEntry!.id);
    expect(lineas.get(cuentaPendiente)?.credito, 'sale de 1135').toBe('320.0000');
    expect(lineas.get(cuentaAcreditable)?.debito, 'entra en 1130').toBe('320.0000');
  });

  it('no deja aplicar más de lo que el pago tiene sin repartir', async () => {
    const gasto = await gastoAprobado('500.00', '80.00');
    const pagoId = await pagoACuenta(gasto.vendorId, '200.00');
    await expect(
      applyVendorPayment(
        f.entityId, pagoId,
        [{ documentId: gasto.billId, amountApplied: '580.00' }],
        f.userId
      )
    ).rejects.toThrow(/balance on account does not cover it/);
  });

  it('rechaza el mismo gasto dos veces en la misma aplicación', async () => {
    const gasto = await gastoAprobado('500.00', '80.00');
    const pagoId = await pagoACuenta(gasto.vendorId, '580.00');
    await expect(
      applyVendorPayment(
        f.entityId, pagoId,
        [
          { documentId: gasto.billId, amountApplied: '290.00' },
          { documentId: gasto.billId, amountApplied: '290.00' },
        ],
        f.userId
      )
    ).rejects.toThrow(/appears twice/);
  });

  it('no alcanza un pago de OTRA entidad ni conociendo su id', async () => {
    const otra = await crearInquilino('F04 · frontera', { runningYearOpen: true });
    const gasto = await gastoAprobado('100.00', '16.00');
    const pagoId = await pagoACuenta(gasto.vendorId, '116.00');
    await expect(
      applyVendorPayment(
        otra.entityId, pagoId,
        [{ documentId: gasto.billId, amountApplied: '116.00' }],
        otra.userId
      )
    ).rejects.toThrow(/Vendor payment/);
  }, 120_000);
});

describe('el descuento por pronto pago, que se rechazaba por una cuenta que sí existía', () => {
  it('extingue más pasivo que el efectivo, y la diferencia va al contra-costo 5200', async () => {
    // 1160 de deuda: se pagan 1100 y se pactan 60 de descuento.
    const gasto = await gastoAprobado('1000.00', '160.00');
    const pagoId = await pagoACuenta(gasto.vendorId, '1100.00');

    const r = await applyVendorPayment(
      f.entityId, pagoId,
      [{ documentId: gasto.billId, amountApplied: '1100.00', discountAmount: '60.00' }],
      f.userId
    );

    expect(r.documentos[0].saldoNuevo, 'efectivo + descuento saldan el gasto entero').toBe('0.00');
    expect(r.documentos[0].estado).toBe('paid');
    const lineas = await lineasDelAsiento(r.journalEntry!.id);
    // 5200 es contra-costo: se ABONA para reducir la compra. MNE-001-597:
    // sólo por la parte de costo; 60 × 160 / 1160 = 8.2759 → 8.28 (MNE-001-862)
    // es IVA que nunca será acreditable y sale de 1135 en el mismo asiento.
    expect(lineas.get(cuentaDescuento)?.credito).toBe('51.7200');
    expect(lineas.get(cuentaPendiente)?.credito, '151.72 liberados + 8.28 del descuento').toBe('160.0000');
    expect(
      lineas.get(cuentaCxp)?.debito,
      'el pasivo se extingue por los 1160 completos, no sólo por el efectivo'
    ).toBe('1160.0000');
  });

  it('el descuento NO cuenta como dinero recibido por el proveedor', async () => {
    const gasto = await gastoAprobado('1000.00', '160.00');
    const pagoId = await pagoACuenta(gasto.vendorId, '1100.00');
    await applyVendorPayment(
      f.entityId, pagoId,
      [{ documentId: gasto.billId, amountApplied: '1100.00', discountAmount: '60.00' }],
      f.userId
    );
    const bd = await query<{ amount_paid: string; amount_due: string; status: string }>(
      `SELECT amount_paid, amount_due, status FROM bills WHERE id = $1`, [gasto.billId]
    );
    // Contar el descuento como pagado inflaría lo que salió del banco y
    // descuadraría cualquier conciliación bancaria.
    expect(bd.rows[0].amount_paid).toBe('1100.0000');
    expect(bd.rows[0].amount_due).toBe('0.0000');
    expect(bd.rows[0].status).toBe('paid');
  });

  it('no deja extinguir más de lo que se debe, y dice de qué se compone', async () => {
    const gasto = await gastoAprobado('100.00', '16.00');
    const pagoId = await pagoACuenta(gasto.vendorId, '116.00');
    await expect(
      applyVendorPayment(
        f.entityId, pagoId,
        [{ documentId: gasto.billId, amountApplied: '116.00', discountAmount: '50.00' }],
        f.userId
      )
    ).rejects.toThrow(/in cash \+ 50\.00 in discount/);
  });
});

describe('el pago corto: cerrar un gasto pagando de menos', () => {
  it('sin motivo escrito no se hace, porque un pasivo que desaparece necesita explicación', async () => {
    const gasto = await gastoAprobado('1000.00', '160.00');
    const pagoId = await pagoACuenta(gasto.vendorId, '1000.00');
    await expect(
      applyVendorPayment(
        f.entityId, pagoId,
        [{ documentId: gasto.billId, amountApplied: '1000.00' }],
        f.userId,
        { modo: 'residual' }
      )
    ).rejects.toThrow(/--short-pay-reason/);
  });

  it('en modo `partial` el gasto SIGUE ABIERTO por la diferencia', async () => {
    const gasto = await gastoAprobado('1000.00', '160.00');
    const pagoId = await pagoACuenta(gasto.vendorId, '1000.00');
    const r = await applyVendorPayment(
      f.entityId, pagoId,
      [{ documentId: gasto.billId, amountApplied: '1000.00' }],
      f.userId,
      { modo: 'partial' }
    );
    expect(r.documentos[0].saldoNuevo).toBe('160.00');
    expect(r.documentos[0].estado).toBe('partially_paid');
    expect(r.condonado).toBe('0.00');
  });

  it('en modo `residual` el gasto se CIERRA y lo que falta deja de deberse', async () => {
    const gasto = await gastoAprobado('1000.00', '160.00');
    const pagoId = await pagoACuenta(gasto.vendorId, '1000.00');
    const r = await applyVendorPayment(
      f.entityId, pagoId,
      [{ documentId: gasto.billId, amountApplied: '1000.00' }],
      f.userId,
      { modo: 'residual', shortPayReason: 'Flete en disputa, acordado con el proveedor' }
    );

    expect(r.documentos[0].saldoNuevo).toBe('0.00');
    expect(r.documentos[0].estado).toBe('paid');
    expect(r.condonado, 'los 160 que no se pagaron').toBe('160.00');
    // El defecto declarado del panel mientras nadie lo decida.
    expect(r.cuentaCondonacion).toBe('devolucion_compras');
    expect(r.politicaDefinida, 'nadie ha resuelto la política todavía').toBe(false);

    const lineas = await lineasDelAsiento(r.journalEntry!.id);
    // El pasivo se extingue ENTERO: efectivo 1000 + condonado 160.
    expect(lineas.get(cuentaCxp)?.debito).toBe('1160.0000');
    // De los 160 condonados, la parte de IVA (160 × 160/1160 = 22.07) sale de
    // 1135 SIN acreditarse; sólo el resto (137.93) es costo y va al 5200.
    expect(r.ivaNoAcreditable).toBe('22.07');
    expect(lineas.get(cuentaDescuento)?.credito).toBe('137.9300');
  });

  it('EL RESIDUO: 1135 queda en cero para un gasto cerrado corto', async () => {
    // Es el defecto que este modo podía introducir: liberar sólo la parte
    // pagada dejaría vivo en 1135 el IVA de un gasto que ya nadie va a pagar,
    // y ningún informe sabría de dónde salió ese resto.
    const gasto = await gastoAprobado('1000.00', '160.00');
    const pagoId = await pagoACuenta(gasto.vendorId, '1000.00');

    await applyVendorPayment(
      f.entityId, pagoId,
      [{ documentId: gasto.billId, amountApplied: '1000.00' }],
      f.userId,
      { modo: 'residual', shortPayReason: 'Merma aceptada' }
    );

    const parked = await query<{ saldo: string }>(
      `SELECT COALESCE(SUM(COALESCE(jel.debit_amount,0) - COALESCE(jel.credit_amount,0)), 0)::text AS saldo
         FROM journal_entry_lines jel
         JOIN journal_entries je ON je.id = jel.journal_entry_id
        WHERE je.entity_id = $1 AND je.status = 'posted'
          AND jel.account_id = $2
          AND je.source_id IN (
            SELECT id FROM bills WHERE id = $3
            UNION SELECT payment_id FROM payment_applications WHERE bill_id = $3
          )`,
      [f.entityId, cuentaPendiente, gasto.billId]
    );
    expect(
      new Decimal(parked.rows[0].saldo).abs().toNumber(),
      'todo el IVA aparcado por este gasto tiene que haber salido de 1135'
    ).toBeLessThan(0.005);
  });

  it('el motivo del pago corto queda en la bitácora, que es su única huella', async () => {
    const gasto = await gastoAprobado('500.00', '80.00');
    const pagoId = await pagoACuenta(gasto.vendorId, '500.00');
    const motivo = 'Nota de crédito prometida y nunca emitida';
    const r = await applyVendorPayment(
      f.entityId, pagoId,
      [{ documentId: gasto.billId, amountApplied: '500.00' }],
      f.userId,
      { modo: 'residual', shortPayReason: motivo }
    );
    const log = await query<{ new_values: Record<string, unknown> }>(
      `SELECT new_values FROM audit_log
        WHERE entity_type = 'vendor_payments' AND entity_id = $1
        ORDER BY timestamp DESC LIMIT 1`,
      [r.paymentId]
    );
    expect(log.rows[0].new_values.short_pay_reason).toBe(motivo);
    expect(log.rows[0].new_values.condonado).toBe('80.00');
  });
});

// MNE-001-516 (#664): a payment on account settles only bills of its own vendor.
describe('payment apply stays within the payment\'s own vendor', () => {
  const billRow = async (id: string) =>
    (await query<{ amount_due: string; amount_paid: string; status: string }>(
      `SELECT amount_due::text, amount_paid::text, status FROM bills WHERE id = $1`, [id]
    )).rows[0];
  const OPEN = { amount_due: '1160.0000', amount_paid: '0.0000', status: 'approved' };
  /** What the payment left behind: its application rows and its journal entries. */
  const tracesOf = async (paymentId: string) => ({
    applications: (await query(`SELECT 1 FROM payment_applications WHERE payment_id = $1`, [paymentId])).rows.length,
    entries: (await query(
      `SELECT 1 FROM journal_entries WHERE entity_id = $1 AND source_id = $2`, [f.entityId, paymentId]
    )).rows.length,
  });
  const refusal = async (
    paymentId: string,
    app: Parameters<typeof applyVendorPayment>[2][number],
    opts: Parameters<typeof applyVendorPayment>[4] = {}
  ): Promise<ValidationError> => {
    const e = await applyVendorPayment(f.entityId, paymentId, [app], f.userId, opts).then(
      () => null, (err: unknown) => err
    );
    expect(e, 'the application must be refused').toBeInstanceOf(ValidationError);
    return e as ValidationError;
  };
  // Over every period: an application posts on today's date, not on the bill's.
  const ledgerNet = async (accountId: string) =>
    (await query<{ net: string }>(
      `SELECT COALESCE(SUM(COALESCE(jel.debit_amount, 0) - COALESCE(jel.credit_amount, 0)), 0)::text AS net
         FROM journal_entry_lines jel JOIN journal_entries je ON je.id = jel.journal_entry_id
        WHERE je.entity_id = $1 AND jel.account_id = $2`,
      [f.entityId, accountId]
    )).rows[0].net;
  const vendorNumber = async (id: string) =>
    (await query<{ vendor_number: string }>(`SELECT vendor_number FROM vendors WHERE id = $1`, [id])).rows[0].vendor_number;

  it('T8 · refuses a bill of another vendor, naming the bill and both vendors, and writes nothing', async () => {
    const ofV = await gastoAprobado('1000.00', '160.00');
    const ofW = await gastoAprobado('1000.00', '160.00');
    const paymentId = await pagoACuenta(ofV.vendorId, '1160.00');
    const parked = await ledgerNet(cuentaPendiente);
    const creditable = await ledgerNet(cuentaAcreditable);

    const e = await refusal(paymentId, { documentId: ofW.billId, amountApplied: '1160.00' });
    expect(e.messageKey?.key).toBe('payment.apply.other_vendor');
    const payment = await query<{ payment_number: string }>(
      `SELECT payment_number FROM vendor_payments WHERE id = $1`, [paymentId]
    );
    for (const text of [e.message, e.localized('es')]) {
      for (const part of [
        ofW.numero, payment.rows[0].payment_number,
        `${await vendorNumber(ofV.vendorId)} Proveedor F04`, `${await vendorNumber(ofW.vendorId)} Proveedor F04`,
      ]) {
        expect(text).toContain(part);
      }
    }
    expect(e.localized('es')).not.toBe(e.message);

    expect(await tracesOf(paymentId)).toEqual({ applications: 0, entries: 1 });
    expect(await billRow(ofW.billId)).toEqual(OPEN);
    expect(await ledgerNet(cuentaPendiente), '1135 unchanged').toBe(parked);
    expect(await ledgerNet(cuentaAcreditable), '1130 unchanged').toBe(creditable);
  });

  it('T9 · the party refusal speaks before the discount one', async () => {
    const ofV = await gastoAprobado('1000.00', '160.00');
    const ofW = await gastoAprobado('1000.00', '160.00');
    // 2 % of 1,160.00 is 23.20: a discount of 60.00 is more than the terms grant.
    await query(`UPDATE bills SET terms = '2/10 Net 30' WHERE id = $1 AND entity_id = $2`, [ofW.billId, f.entityId]);
    const paymentId = await pagoACuenta(ofV.vendorId, '1100.00');

    const e = await refusal(paymentId, { documentId: ofW.billId, amountApplied: '1100.00', discountAmount: '60.00' });
    expect(e.messageKey?.key).toBe('payment.apply.other_vendor');
    expect(await tracesOf(paymentId)).toEqual({ applications: 0, entries: 1 });
  });

  it('T10 · a short pay in residual mode is refused, and the bill stays open', async () => {
    const ofV = await gastoAprobado('1000.00', '160.00');
    const ofW = await gastoAprobado('1000.00', '160.00');
    const paymentId = await pagoACuenta(ofV.vendorId, '1000.00');

    const e = await refusal(
      paymentId, { documentId: ofW.billId, amountApplied: '1000.00' },
      { modo: 'residual', shortPayReason: 'Flete en disputa' }
    );
    expect(e.messageKey?.key).toBe('payment.apply.other_vendor');
    expect(await billRow(ofW.billId)).toEqual(OPEN);
    expect(await tracesOf(paymentId)).toEqual({ applications: 0, entries: 1 });
  });
});

describe('payment record names one vendor when the caller omits it (MNE-001-531)', () => {
  const OPEN = { amount_due: '1160.0000', amount_paid: '0.0000', status: 'approved' };
  const billRow = async (id: string) =>
    (await query<{ amount_due: string; amount_paid: string; status: string }>(
      `SELECT amount_due::text, amount_paid::text, status FROM bills WHERE id = $1`, [id]
    )).rows[0];
  const vendorLabel = async (id: string) =>
    `${(await query<{ vendor_number: string }>(`SELECT vendor_number FROM vendors WHERE id = $1`, [id])).rows[0].vendor_number} Proveedor F04`;
  const ledgerNet = async (accountId: string) =>
    (await query<{ net: string }>(
      `SELECT COALESCE(SUM(COALESCE(jel.debit_amount, 0) - COALESCE(jel.credit_amount, 0)), 0)::text AS net
         FROM journal_entry_lines jel JOIN journal_entries je ON je.id = jel.journal_entry_id
        WHERE je.entity_id = $1 AND jel.account_id = $2`,
      [f.entityId, accountId]
    )).rows[0].net;
  /** What a recording leaves in the entity: payments, entries, applications on the given bills, 1135 and 1130. */
  const traces = async (billIds: string[]) => ({
    payments: (await query(`SELECT 1 FROM vendor_payments WHERE entity_id = $1`, [f.entityId])).rows.length,
    entries: (await query(`SELECT 1 FROM journal_entries WHERE entity_id = $1`, [f.entityId])).rows.length,
    applications: (await query(`SELECT 1 FROM payment_applications WHERE bill_id = ANY($1::uuid[])`, [billIds])).rows.length,
    parked: await ledgerNet(cuentaPendiente),
    creditable: await ledgerNet(cuentaAcreditable),
  });
  const record = (apps: { documentId: string; amountApplied: string }[], extra: { counterpartyId?: string } = {}, dryRun = false) =>
    recordVendorPayment(
      {
        entityId: f.entityId, ...extra,
        paymentAmount: apps.reduce((s, a) => s.plus(a.amountApplied), new Decimal(0)).toFixed(2),
        paymentDate: fechaEnPeriodo(), paymentMethod: 'spei', applications: apps,
      },
      f.userId, { dryRun }
    );
  const refusal = async (...args: Parameters<typeof record>): Promise<ValidationError> => {
    const e = await record(...args).then(() => null, (err: unknown) => err);
    expect(e, 'the recording must be refused').toBeInstanceOf(ValidationError);
    return e as ValidationError;
  };

  it('P1-P3 · bills of two vendors, none declared: refused, naming each bill and its vendor, and nothing is written', async () => {
    const ofV = await gastoAprobado('1000.00', '160.00');
    const ofW = await gastoAprobado('1000.00', '160.00');
    const before = await traces([ofV.billId, ofW.billId]);
    const apps = [
      { documentId: ofV.billId, amountApplied: '1160.00' },
      { documentId: ofW.billId, amountApplied: '1160.00' },
    ];
    const named = `${ofV.numero} (${await vendorLabel(ofV.vendorId)}), ${ofW.numero} (${await vendorLabel(ofW.vendorId)})`;
    for (const dryRun of [false, true]) {
      const e = await refusal(apps, {}, dryRun);
      expect(e.messageKey?.key).toBe('error.VALIDATION_ERROR.payment.bills_of_several_vendors');
      for (const text of [e.message, e.localized('es')]) expect(text).toContain(named);
      expect(e.localized('es')).not.toBe(e.message);
    }
    expect(await traces([ofV.billId, ofW.billId])).toEqual(before);
    expect(await billRow(ofV.billId)).toEqual(OPEN);
    expect(await billRow(ofW.billId)).toEqual(OPEN);
  });

  it('P5 · with the vendor declared, a bill of another one keeps today\'s refusal', async () => {
    const ofV = await gastoAprobado('1000.00', '160.00');
    const ofW = await gastoAprobado('1000.00', '160.00');
    const e = await refusal([{ documentId: ofW.billId, amountApplied: '1160.00' }], { counterpartyId: ofV.vendorId });
    expect(e.messageKey?.key).toBe('error.VALIDATION_ERROR.payment.bill_other_vendor');
    expect(await billRow(ofW.billId)).toEqual(OPEN);
  });

  it('P4 · a single bill, no vendor declared: recorded under its vendor, as today', async () => {
    const ofW = await gastoAprobado('1000.00', '160.00');
    const r = await record([{ documentId: ofW.billId, amountApplied: '1160.00' }]);
    const payment = await query<{ vendor_id: string }>(
      `SELECT vendor_id FROM vendor_payments WHERE id = $1 AND entity_id = $2`, [r.paymentId, f.entityId]
    );
    expect(payment.rows[0].vendor_id).toBe(ofW.vendorId);
    expect((await billRow(ofW.billId)).status).toBe('paid');
  });
});

describe('the bill UPDATE of a payment is guarded (invariant 3, MNE-001-532)', () => {
  const billRow = async (id: string) =>
    (await query<{ amount_due: string; amount_paid: string; status: string }>(
      `SELECT amount_due::text, amount_paid::text, status FROM bills WHERE id = $1`, [id]
    )).rows[0];
  const OPEN = { amount_due: '1160.0000', amount_paid: '0.0000', status: 'approved' };
  const PAID = { amount_due: '0.0000', amount_paid: '1160.0000', status: 'paid' };
  const lastPaymentDate = async (id: string) =>
    (await query<{ d: string | null }>(
      `SELECT to_char(last_payment_date, 'YYYY-MM-DD') AS d FROM bills WHERE id = $1`, [id]
    )).rows[0].d;
  const tracesOf = async (paymentId: string) => ({
    applications: (await query(`SELECT 1 FROM payment_applications WHERE payment_id = $1`, [paymentId])).rows.length,
    entries: (await query(
      `SELECT 1 FROM journal_entries WHERE entity_id = $1 AND source_id = $2`, [f.entityId, paymentId]
    )).rows.length,
  });
  const entriesOfEntity = async () =>
    (await query(`SELECT 1 FROM journal_entries WHERE entity_id = $1`, [f.entityId])).rows.length;
  /**
   * Under the row lock nothing else can move the bill, so the UPDATE is made
   * to match no row the way f08a-ataque-2 sabotages a write: a trigger on this
   * bill alone that skips it. Returns its undo.
   */
  const sabotage = async (billId: string): Promise<() => Promise<void>> => {
    const tag = billId.replace(/-/g, '').slice(0, 12);
    await query(
      `CREATE OR REPLACE FUNCTION f04_skip_${tag}() RETURNS TRIGGER AS $$ BEGIN RETURN NULL; END; $$ LANGUAGE plpgsql`
    );
    await query(
      `CREATE TRIGGER trg_f04_skip_${tag} BEFORE UPDATE ON bills
       FOR EACH ROW WHEN (OLD.id = '${billId}') EXECUTE FUNCTION f04_skip_${tag}()`
    );
    return async () => {
      await query(`DROP TRIGGER IF EXISTS trg_f04_skip_${tag} ON bills`);
      await query(`DROP FUNCTION IF EXISTS f04_skip_${tag}()`);
    };
  };
  const failure = async (call: () => Promise<unknown>): Promise<AccountingError> => {
    const e = await call().then(() => null, (err: unknown) => err);
    expect(e, 'the call must be refused').toBeInstanceOf(AccountingError);
    expect((e as AccountingError).code).toBe('BILL_CHANGED');
    return e as AccountingError;
  };

  it('T1 · payment apply: a bill UPDATE that touches no row refuses the call whole; unsabotaged, it posts', async () => {
    const bill = await gastoAprobado('1000.00', '160.00');
    const paymentId = await pagoACuenta(bill.vendorId, '1160.00');
    const apply = () =>
      applyVendorPayment(f.entityId, paymentId, [{ documentId: bill.billId, amountApplied: '1160.00' }], f.userId);

    const restore = await sabotage(bill.billId);
    let e: AccountingError;
    try {
      e = await failure(apply);
    } finally {
      await restore();
    }
    expect(e.message).toContain(bill.numero);
    expect(e.localized('es')).toContain(bill.numero);
    expect(e.localized('es')).not.toBe(e.message);
    expect(await tracesOf(paymentId), 'only the payment\'s own entry').toEqual({ applications: 0, entries: 1 });
    expect(await billRow(bill.billId)).toEqual(OPEN);

    // T2 · the same call, the trigger gone, posts as today.
    await apply();
    expect(await billRow(bill.billId)).toEqual(PAID);
    expect(await tracesOf(paymentId)).toEqual({ applications: 1, entries: 2 });
  });

  it('T3 · payment record: a bill UPDATE that touches no row writes no payment and no entry', async () => {
    const bill = await gastoAprobado('1000.00', '160.00');
    const entries = await entriesOfEntity();

    const restore = await sabotage(bill.billId);
    try {
      await failure(() =>
        recordVendorPayment(
          {
            entityId: f.entityId, counterpartyId: bill.vendorId, paymentAmount: '1160.00',
            paymentDate: fechaEnPeriodo(), paymentMethod: 'spei',
            applications: [{ documentId: bill.billId, amountApplied: '1160.00' }],
          },
          f.userId
        )
      );
    } finally {
      await restore();
    }
    const payments = await query(`SELECT 1 FROM vendor_payments WHERE vendor_id = $1`, [bill.vendorId]);
    expect(payments.rows.length).toBe(0);
    expect(await billRow(bill.billId)).toEqual(OPEN);
    expect(await entriesOfEntity()).toBe(entries);
  });

  it('T4 · payment record: a payment dated before the last one does not move the bill\'s last payment back', async () => {
    const bill = await gastoAprobado('1000.00', '160.00');
    const pay = (amount: string, day: number) =>
      recordVendorPayment(
        {
          entityId: f.entityId, counterpartyId: bill.vendorId, paymentAmount: amount,
          paymentDate: fechaEnPeriodo(8, day), paymentMethod: 'spei',
          applications: [{ documentId: bill.billId, amountApplied: amount }],
        },
        f.userId
      );
    await pay('500.00', 20);
    await pay('660.00', 10); // 500.00 + 660.00 = 1,160.00: the bill is paid
    expect(await billRow(bill.billId)).toEqual(PAID);
    expect(await lastPaymentDate(bill.billId)).toBe('2026-08-20');
  });

  it('T5 · payment apply: an application does not move a later last payment back', async () => {
    const bill = await gastoAprobado('1000.00', '160.00');
    const paymentId = await pagoACuenta(bill.vendorId, '1160.00');
    // A later payment already on the bill, stamped by hand thirty days ahead.
    const later = (await query<{ d: string }>(
      `UPDATE bills SET last_payment_date = CURRENT_DATE + 30 WHERE id = $1 AND entity_id = $2
       RETURNING to_char(last_payment_date, 'YYYY-MM-DD') AS d`,
      [bill.billId, f.entityId]
    )).rows[0].d;

    await applyVendorPayment(f.entityId, paymentId, [{ documentId: bill.billId, amountApplied: '1160.00' }], f.userId);
    expect(await billRow(bill.billId)).toEqual(PAID);
    expect(await lastPaymentDate(bill.billId)).toBe(later);
  });
});

describe('la cuenta del pago corto la decide el PANEL, no el código', () => {
  it('resuelta a `otros_ingresos`, el saldo condonado deja de tocar el 5200', async () => {
    await resolvePolicy(
      { tenantId: f.tenantId },
      'pago_corto_residual',
      'otros_ingresos',
      'victor@example.com',
      'El despacho lo trata como ganancia del periodo'
    );

    const gasto = await gastoAprobado('1000.00', '160.00');
    const pagoId = await pagoACuenta(gasto.vendorId, '1000.00');
    const r = await applyVendorPayment(
      f.entityId, pagoId,
      [{ documentId: gasto.billId, amountApplied: '1000.00' }],
      f.userId,
      { modo: 'residual', shortPayReason: 'Acuerdo comercial' }
    );

    expect(r.cuentaCondonacion).toBe('otros_ingresos');
    expect(r.politicaDefinida, 'ahora sí la decidió alguien').toBe(true);
    const lineas = await lineasDelAsiento(r.journalEntry!.id);
    expect(lineas.get(cuentaOtrosIngresos)?.credito).toBe('137.9300');
    expect(lineas.get(cuentaDescuento), 'el contra-costo ya no participa').toBeUndefined();
    const nombre = await query<{ name: string }>(
      'SELECT name FROM accounts WHERE id = $1', [cuentaOtrosIngresos]
    );
    expect(nombre.rows[0].name, 'la condonación no puede caer en ingresos de operación')
      .toBe('Otros Ingresos');
  });

  it('resuelta a `prohibir`, el modo residual se niega y dice qué hacer en su lugar', async () => {
    // Cambiar de criterio no es re-resolver: hay que REABRIR primero. El
    // UPDATE de resolvePolicy exige status 'pending' a propósito, para que
    // una decisión ya tomada no se sobrescriba sin dejar rastro del cambio.
    await reopenPolicy({ tenantId: f.tenantId }, 'pago_corto_residual', 'it@example.test');
    await resolvePolicy(
      { tenantId: f.tenantId },
      'pago_corto_residual',
      'prohibir',
      'victor@example.com',
      'Aquí no se cierra nada sin nota de crédito del proveedor'
    );

    const gasto = await gastoAprobado('1000.00', '160.00');
    const pagoId = await pagoACuenta(gasto.vendorId, '1000.00');
    await expect(
      applyVendorPayment(
        f.entityId, pagoId,
        [{ documentId: gasto.billId, amountApplied: '1000.00' }],
        f.userId,
        { modo: 'residual', shortPayReason: 'Da igual el motivo: está prohibido' }
      )
    ).rejects.toThrow(/credit note/);
  });

  it('y `partial` sigue funcionando aunque `residual` esté prohibido', async () => {
    const gasto = await gastoAprobado('1000.00', '160.00');
    const pagoId = await pagoACuenta(gasto.vendorId, '1000.00');
    const r = await applyVendorPayment(
      f.entityId, pagoId,
      [{ documentId: gasto.billId, amountApplied: '1000.00' }],
      f.userId
    );
    expect(r.documentos[0].estado).toBe('partially_paid');
  });
});

/**
 * Las líneas de un asiento, por cuenta.
 *
 * Se mide el ASIENTO y no el saldo acumulado del periodo a propósito: los
 * saldos materializados mezclan todo lo que la suite haya posteado antes en
 * esa cuenta, así que una aserción sobre ellos pasa o falla según en qué
 * orden corran las pruebas. Las líneas del asiento son de este evento y de
 * ningún otro.
 */
async function lineasDelAsiento(
  entryId: string
): Promise<Map<string, { debito: string | null; credito: string | null }>> {
  const r = await query<{ account_id: string; debit_amount: string | null; credit_amount: string | null }>(
    `SELECT account_id, debit_amount, credit_amount
       FROM journal_entry_lines WHERE journal_entry_id = $1`,
    [entryId]
  );
  const m = new Map<string, { debito: string | null; credito: string | null }>();
  for (const l of r.rows) {
    // Una cuenta puede recibir DOS líneas en el mismo asiento (p. ej. 1135
    // pierde IVA por acreditación y por condonación). Se suman, que es lo que
    // el mayor acaba viendo.
    const previo = m.get(l.account_id);
    const debito = new Decimal(previo?.debito ?? '0').plus(l.debit_amount ?? '0');
    const credito = new Decimal(previo?.credito ?? '0').plus(l.credit_amount ?? '0');
    m.set(l.account_id, {
      debito: debito.isZero() ? null : debito.toFixed(4),
      credito: credito.isZero() ? null : credito.toFixed(4),
    });
  }
  return m;
}
