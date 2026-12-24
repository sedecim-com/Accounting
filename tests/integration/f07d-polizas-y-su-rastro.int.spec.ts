import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import Decimal from 'decimal.js';
import {
  crearInquilino,
  crearEntidadHermana,
  fechaEnPeriodo,
  type Fixture,
} from './helpers/tenant-fixture.js';
import { apartarCatalogos } from './helpers/catalogos-globales.js';
import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { createJournalEntry, drainAttestations } from '../../src/services/accounting/posting.js';
import { JournalEntryType } from '../../src/types/index.js';
import { approveBill } from '../../src/services/ap/bill-service.js';
import { createInvoice, issueInvoice } from '../../src/services/ar/invoice-service.js';
import {
  recordVendorPayment,
  recordCustomerPayment,
} from '../../src/services/payments/payment-service.js';
import { seedPolicies } from '../../src/services/policy/policy-service.js';
import { encrypt } from '../../src/utils/encryption.js';
import { ValidationError, NotFoundError } from '../../src/utils/errors.js';
import {
  generarPolizas,
  generarAuxiliar,
} from '../../src/services/sat/anexo24/polizas-service.js';
import { validateAgainstOfficialXsd } from '../helpers/official-xsd.js';
import { voucherReceipt } from '../../src/cli/e-accounting-request-command.js';

// ============================================================
// F07d · LAS PÓLIZAS Y SU RASTRO DE PAGO, MEDIDO CONTRA POSTGRES.
//
// Las unitarias (tests/sat/anexo24/polizas-*.spec.ts) prueban la forma del
// archivo y la aritmética con los datos ya en la mano. Lo que NO pueden probar
// es que esos datos SEAN los del mayor y los del pago de verdad:
//
//   · que `check_number` LLEGUE A LA COLUMNA. Existía desde la 002, la leían
//     tres sitios de treasury-posting y el INSERT del servicio la omitía: un
//     arnés que fabrica la fila reproduce el INSERT que el código escribe, no
//     el que debería. Aquí se lee de la tabla.
//   · que la cuenta ORIGEN salga descifrada de `bank_accounts`, que es donde
//     vive cifrada desde la 051.
//   · que una póliza que mueve dinero SIN rastro se denuncie CON SU NÚMERO y
//     que entonces NO se archive artefacto ninguno.
//   · que con `sat_bancos` vacía la validación de la clave de banco DIGA que
//     no miró nada, en vez de aprobar en silencio.
//   · y la frontera de entidad, octava aparición: las pólizas de la hermana no
//     entran en este archivo ni conociendo su id.
//
// Corre como superusuario a propósito: RLS queda inerte y lo que se comprueba
// es la frontera del CÓDIGO (ver frontera-entidad-ten).
// ============================================================

let f: Fixture;
let hermana: Fixture;
let bancoId: string;

const CLABE = '012180001234567895';
const SOLICITUD = { tipo: 'AF' as const, numOrden: 'ABC1234567/26' };
/** El mes en el que caen todos los movimientos de este archivo. */
const MES = 8;

async function cuentaPorCodigo(entityId: string, code: string): Promise<string> {
  const r = await query<{ id: string }>(
    `SELECT id FROM accounts WHERE entity_id = $1 AND code = $2`,
    [entityId, code]
  );
  if (r.rows.length === 0) throw new Error(`falta la cuenta ${code}`);
  return r.rows[0].id;
}

// `sat_bancos` es GLOBAL —sin tenant_id ni entity_id, por diseño de la 064: el
// c_Banco es un hecho publicado por la autoridad—, así que la comparte toda la
// corrida. Este archivo la VACÍA y luego la siembra con dos claves para probar
// los dos lados de la validación de la clave de banco, y tiene que devolverla
// como la encontró.
//
// ESTE ES EL DESCUIDO QUE COSTÓ EL FALLO INTERMITENTE: sin esta línea, las dos
// claves sobrevivían al archivo y `f07cd-ataque` —que afirma que el c_Banco
// nace VACÍO en una instalación recién migrada— fallaba en las corridas en que
// el sequencer lo colocaba después de éste. El informe acusaba a la víctima, y
// el orden lo decide el resultado de la corrida anterior, no el alfabeto.
apartarCatalogos('sat_bancos');

beforeAll(async () => {
  f = await crearInquilino('F07d pólizas');
  hermana = await crearEntidadHermana(f, 'F07d hermana');
  await seedPolicies({ tenantId: f.tenantId });

  // LA CUENTA BANCARIA CON SU CLABE CIFRADA Y SU CLAVE DE BANCO.
  // La CLABE va cifrada porque así la escribe `bank account create` (051): el
  // generador tiene que descifrarla para poner CtaOri, y si el arnés la
  // guardara en claro esta prueba no mediría el camino real.
  bancoId = uuidv4();
  await query(
    `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id,
       currency_code, sat_bank_code, clabe_encrypted, clabe_last4, is_active)
     VALUES ($1,$2,'Cuenta de cheques','BBVA México',$3,'MXN','012',$4,$5,true)`,
    [bancoId, f.entityId, await cuentaPorCodigo(f.entityId, '1120'), encrypt(CLABE), CLABE.slice(-4)]
  );
}, 180_000);

afterAll(async () => {
  await drainAttestations(2000);
  // `sat_bancos` ES GLOBAL: no lleva inquilino ni entidad, así que las dos
  // filas que este archivo siembra (más abajo, para probar que la validación
  // de la clave SÍ valida cuando el catálogo existe) sobreviven a la muerte de
  // sus fixtures y las ve el resto de la suite. F07cd afirma —con razón— que
  // el catálogo nace VACÍO y que nadie lo siembra, así que quien corriera
  // último decidía el resultado: el orden de vitest depende de la duración
  // cacheada de cada archivo, y basta añadir un archivo nuevo en cualquier
  // parte de la suite para voltearlo. Lo que se ensucia fuera del inquilino se
  // limpia a mano; lo demás se va con la base efímera.
  await query(`DELETE FROM sat_bancos`);
  await closeDatabase();
});

/**
 * Un gasto aprobado, con su CFDI, listo para pagarse.
 *
 * `vendor` overrides the vendor's name and `tax_id` and the month the bill
 * falls in; by default it is a well-formed vendor in `MES`.
 */
async function gastoAprobado(
  entityId: string,
  userId: string,
  subtotal = '1000.00',
  iva = '160.00',
  vendor: { name?: string; taxId?: string; month?: number } = {}
): Promise<{ billId: string; total: string; vendorId: string; uuid: string }> {
  const total = new Decimal(subtotal).plus(iva).toFixed(2);
  const fecha = fechaEnPeriodo(vendor.month ?? MES);
  const billId = uuidv4();
  const vendorId = uuidv4();
  const marca = uuidv4().slice(0, 8);
  const uuidCfdi = uuidv4();

  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1,$2,$3,$5,$6,'rfc','MXN',$4)`,
    [vendorId, entityId, `V-${marca}`, userId, vendor.name ?? 'Aceros & Cía', vendor.taxId ?? 'CCC030303CC3']
  );
  await query(
    `INSERT INTO bills (
       id, entity_id, bill_number, vendor_id, vendor_invoice_number,
       subtotal, tax_amount, total_amount, amount_due, amount_paid,
       currency_code, bill_date, due_date, status, created_by, terms, cfdi_uuid
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8,0,'MXN',$9,$9,'draft',$10,'PPD',$11)`,
    [billId, entityId, `BILL-${marca}`, vendorId, `CFDI-${marca}`,
     subtotal, iva, total, fecha, userId, uuidCfdi]
  );
  await query(
    `INSERT INTO bill_lines (id, bill_id, line_number, account_id, description, quantity, unit_price, line_amount, tax_amount, total_amount)
     VALUES ($1,$2,1,$3,'Servicio a crédito',1,$4,$4,$5,$6)`,
    [uuidv4(), billId, await cuentaPorCodigo(entityId, '6100'), subtotal, iva, total]
  );
  await approveBill(billId, userId, { entityId });
  return { billId, total, vendorId, uuid: uuidCfdi };
}

/** An issued invoice to a well-formed customer on day 5 of `month`, ready to be collected. */
async function issuedInvoice(month: number, unitPrice: string): Promise<{ invoiceId: string; total: string; customerId: string }> {
  const customerId = uuidv4();
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, tax_id, currency_code, created_by)
     VALUES ($1,$2,$3,'Cliente Puntual SA','CPU010101AB1','MXN',$4)`,
    [customerId, f.entityId, `C-${customerId.slice(0, 8)}`, f.userId]
  );
  const day = fechaEnPeriodo(month, 5).toISOString().slice(0, 10);
  const draft = await createInvoice({
    entity_id: f.entityId,
    customer_id: customerId,
    invoice_date: day,
    due_date: day,
    currency_code: 'MXN',
    cfdi_metodo_pago: 'PUE',
    lines: [
      {
        revenue_account_id: await cuentaPorCodigo(f.entityId, '4100'),
        description: 'Servicio',
        quantity: '1',
        unit_price: unitPrice,
        tax_rate: '16.0000',
      },
    ],
    created_by: f.userId,
  });
  const issued = await issueInvoice(draft.id, f.userId, { entityId: f.entityId });
  return { invoiceId: issued.invoice.id, total: new Decimal(unitPrice).times('1.16').toFixed(2), customerId };
}

// ============================================================
// 1 · EL NÚMERO DE CHEQUE, QUE POR FIN TIENE ESCRITOR
// ============================================================

describe('la columna que se leía y nadie escribía', () => {
  it('`recordVendorPayment` guarda check_number, cuenta destino y banco destino', async () => {
    const g = await gastoAprobado(f.entityId, f.userId);
    const r = await recordVendorPayment(
      {
        entityId: f.entityId,
        paymentAmount: g.total,
        paymentDate: fechaEnPeriodo(MES),
        paymentMethod: 'check',
        bankAccountId: bancoId,
        checkNumber: '10042',
        cuentaDestino: '002180009876543210',
        bancoDestinoSat: '002',
        applications: [{ documentId: g.billId, amountApplied: g.total }],
      },
      f.userId
    );

    const fila = await query<{
      check_number: string | null;
      cuenta_destino: string | null;
      banco_destino_sat: string | null;
      banco_destino_extranjero: string | null;
    }>(
      `SELECT check_number, cuenta_destino, banco_destino_sat, banco_destino_extranjero
         FROM vendor_payments WHERE id = $1 AND entity_id = $2`,
      [r.paymentId, f.entityId]
    );
    // Antes de este commit las cuatro valían NULL SIEMPRE, y las tres lecturas
    // de treasury-posting caían al payment_number sin que nada lo dijera.
    expect(fila.rows[0].check_number).toBe('10042');
    expect(fila.rows[0].cuenta_destino).toBe('002180009876543210');
    expect(fila.rows[0].banco_destino_sat).toBe('002');
    expect(fila.rows[0].banco_destino_extranjero).toBeNull();
  });

  it('rechaza el número de cheque sobre una transferencia, ANTES de tocar la base', async () => {
    const g = await gastoAprobado(f.entityId, f.userId);
    await expect(
      recordVendorPayment(
        {
          entityId: f.entityId,
          paymentAmount: g.total,
          paymentDate: fechaEnPeriodo(MES),
          paymentMethod: 'spei',
          bankAccountId: bancoId,
          checkNumber: '10043',
          applications: [{ documentId: g.billId, amountApplied: g.total }],
        },
        f.userId
      )
    ).rejects.toThrow(ValidationError);
    // Y el gasto sigue intacto: el rechazo ocurrió antes de mover nada.
    const b = await query<{ amount_due: string }>(
      `SELECT amount_due::text FROM bills WHERE id = $1`,
      [g.billId]
    );
    expect(new Decimal(b.rows[0].amount_due).toFixed(2)).toBe(g.total);
  });

  it('rechaza declarar banco destino nacional Y extranjero: el CHECK de la 064, con mensaje', async () => {
    const g = await gastoAprobado(f.entityId, f.userId);
    await expect(
      recordVendorPayment(
        {
          entityId: f.entityId,
          paymentAmount: g.total,
          paymentDate: fechaEnPeriodo(MES),
          paymentMethod: 'spei',
          bankAccountId: bancoId,
          cuentaDestino: '002180009876543210',
          bancoDestinoSat: '002',
          bancoDestinoExtranjero: 'Bank of Nowhere',
          applications: [{ documentId: g.billId, amountApplied: g.total }],
        },
        f.userId
      )
    ).rejects.toThrow(/incompatible/);
  });

  it('rechaza el banco destino SIN cuenta destino: el banco solo no permite emitir el rastro', async () => {
    const g = await gastoAprobado(f.entityId, f.userId);
    await expect(
      recordVendorPayment(
        {
          entityId: f.entityId,
          paymentAmount: g.total,
          paymentDate: fechaEnPeriodo(MES),
          paymentMethod: 'spei',
          bankAccountId: bancoId,
          bancoDestinoSat: '002',
          applications: [{ documentId: g.billId, amountApplied: g.total }],
        },
        f.userId
      )
    ).rejects.toThrow(/destination account/);
  });
});

// ============================================================
// 2 · EL RASTRO DENTRO DEL XML
// ============================================================

describe('el XML de pólizas lleva el rastro del pago', () => {
  it('el nodo Cheque sale con su número, su banco emisor y la cuenta origen DESCIFRADA', async () => {
    const r = await generarPolizas(f.entityId, {
      periodo: `2026-0${MES}`,
      solicitud: SOLICITUD,
    });

    expect(r.xml).toContain('<PLZ:Cheque');
    expect(r.xml).toContain('Num="10042"');
    expect(r.xml).toContain('BanEmisNal="012"');
    // La CLABE entra cifrada en la tabla y sale en claro en el archivo: es el
    // dato que hace seguible la deducción, y poner los últimos cuatro en su
    // lugar habría declarado como número de cuenta algo que no lo es.
    expect(r.xml).toContain(`CtaOri="${CLABE}"`);
    expect(r.xml).toContain('Benef="Aceros &amp; Cía"');
  });

  it('the CFDI of a bill hangs from every line of its voucher, not only from the control account (MNE-001-1284)', async () => {
    const g = await gastoAprobado(f.entityId, f.userId, '500.00', '80.00');
    const r = await generarPolizas(f.entityId, {
      periodo: `2026-0${MES}`,
      solicitud: SOLICITUD,
    });
    const voucher = r.xml.split('<PLZ:Poliza ').find((block) => block.includes(`UUID_CFDI="${g.uuid}"`)) ?? '';
    const lines = voucher.split('<PLZ:Transaccion ').slice(1);
    // The expense (6100), its VAT and the vendor (2110).
    expect(lines).toHaveLength(3);
    for (const line of lines) expect(line).toContain(`UUID_CFDI="${g.uuid}"`);
    expect(voucher).toContain('NumCta="6100"');
    expect(voucher).toContain('NumCta="2110"');
  });

  it('el archivo sale SIN SELLAR y lo dice', async () => {
    const r = await generarPolizas(f.entityId, {
      periodo: `2026-0${MES}`,
      solicitud: SOLICITUD,
    });
    expect(r.xml).not.toContain('Sello=');
    expect(r.meta.sellada).toBe(false);
    expect(r.notaDeSellado).toContain('SIN SELLAR');
    // Y qué contestaba el panel queda registrado con el archivo.
    expect(r.meta.criterio_sellado).toBeTruthy();
  });

  it('produce BYTES IDÉNTICOS en dos corridas seguidas', async () => {
    const a = await generarPolizas(f.entityId, { periodo: `2026-0${MES}`, solicitud: SOLICITUD });
    const b = await generarPolizas(f.entityId, { periodo: `2026-0${MES}`, solicitud: SOLICITUD });
    expect(a.hash).toBe(b.hash);
  });
});

// ============================================================
// 3 · LA HONESTIDAD DE LO QUE FALTA
// ============================================================

describe('una póliza que mueve dinero y no trae el rastro', () => {
  it('se denuncia CON SU NÚMERO y el archivo no se puede entregar', async () => {
    const g = await gastoAprobado(f.entityId, f.userId, '300.00', '48.00');
    // Una transferencia sin cuenta destino: el pago se registra —ya ocurrió—
    // y es la PÓLIZA la que se queda coja.
    const pago = await recordVendorPayment(
      {
        entityId: f.entityId,
        paymentAmount: '348.00',
        paymentDate: fechaEnPeriodo(MES),
        paymentMethod: 'spei',
        bankAccountId: bancoId,
        applications: [{ documentId: g.billId, amountApplied: '348.00' }],
      },
      f.userId
    );
    const numero = pago.journalEntry?.entry_number;
    expect(numero, 'el pago tiene que haber posteado').toBeTruthy();

    const r = await generarPolizas(f.entityId, {
      periodo: `2026-0${MES}`,
      solicitud: SOLICITUD,
      generadoPor: f.userId,
    });

    const sinRastro = r.hallazgos.filter((h) => h.check === 'poliza-con-dinero-sin-rastro');
    expect(sinRastro.length).toBeGreaterThan(0);
    expect(sinRastro.map((h) => h.referencia)).toContain(numero);
    expect(sinRastro[0].detalle).toContain('cuenta destino');
    // The datum belongs on the payment here, so the remedy completes it there
    // (MNE-001-568), unlike a payee gap that lives on the counterparty record.
    expect(sinRastro[0].detalle).toContain(`payment trace record ${pago.paymentNumber} --to-account`);
    expect(sinRastro[0].detalle).not.toContain('payment create');
    expect(sinRastro[0].detalle).not.toContain('falta en el registro');
    expect(r.puedeEntregarse).toBe(false);
    // Y NO se archiva: un artefacto es lo que se entrega, y esto no se entrega.
    expect(r.artefacto).toBeNull();
    // El XML sí se construye: el contador tiene que poder MIRAR lo que falta.
    expect(r.xml).toContain('<PLZ:Polizas');
  });
});

describe('la clave de banco cuando no hay catálogo', () => {
  it('con `sat_bancos` vacía DICE que no validó nada, en vez de aceptar en silencio', async () => {
    await query(`DELETE FROM sat_bancos`);
    const r = await generarPolizas(f.entityId, {
      periodo: `2026-0${MES}`,
      solicitud: SOLICITUD,
    });
    const aviso = r.hallazgos.find((h) => h.check === 'banco-en-catalogo');
    expect(aviso, 'sin catálogo tiene que haber aviso').toBeDefined();
    expect(aviso!.severity).toBe('warning');
    expect(aviso!.detalle).toContain('sat_bancos');
    expect(r.meta.bancos_sembrados).toBe(false);
  });

  it('sembrado el catálogo, una clave que no está en él BLOQUEA', async () => {
    await query(
      `INSERT INTO sat_bancos (clave, nombre_corto, vigente) VALUES ('012','BBVA',true)
       ON CONFLICT (clave) DO NOTHING`
    );
    // Una TRANSFERENCIA con banco destino '002', que no está sembrado. Tiene
    // que ser transferencia y no cheque: el nodo `Cheque` del Anexo 24 declara
    // el banco EMISOR y no tiene dónde poner el destino, así que un cheque con
    // banco destino capturado no lo emite — el dato se guarda y el archivo no
    // lo lleva, que es lo correcto y no evidente.
    const g = await gastoAprobado(f.entityId, f.userId, '200.00', '32.00');
    await recordVendorPayment(
      {
        entityId: f.entityId,
        paymentAmount: '232.00',
        paymentDate: fechaEnPeriodo(MES),
        paymentMethod: 'spei',
        bankAccountId: bancoId,
        cuentaDestino: '002180009876543210',
        bancoDestinoSat: '002',
        applications: [{ documentId: g.billId, amountApplied: '232.00' }],
      },
      f.userId
    );

    const r = await generarPolizas(f.entityId, {
      periodo: `2026-0${MES}`,
      solicitud: SOLICITUD,
    });
    const fuera = r.hallazgos.filter(
      (h) => h.check === 'banco-en-catalogo' && h.severity === 'blocking'
    );
    expect(fuera.length).toBeGreaterThan(0);
    expect(fuera[0].detalle).toContain('002');
    expect(r.meta.bancos_sembrados).toBe(true);

    // Se deja sembrado lo que hace falta para el resto del archivo.
    await query(
      `INSERT INTO sat_bancos (clave, nombre_corto, vigente) VALUES ('002','Banamex',true)
       ON CONFLICT (clave) DO NOTHING`
    );
  });
});

// ============================================================
// 4 · LA FRONTERA DE ENTIDAD
// ============================================================

describe('la frontera de entidad, dentro del SQL', () => {
  it('las pólizas de la hermana no entran en el archivo de esta entidad', async () => {
    const g = await gastoAprobado(hermana.entityId, hermana.userId, '900.00', '144.00');
    expect(g.billId).toBeTruthy();

    const mia = await generarPolizas(f.entityId, {
      periodo: `2026-0${MES}`,
      solicitud: SOLICITUD,
    });
    expect(mia.xml).not.toContain(g.uuid);
  });

  it('un inquilino ajeno no resuelve el contribuyente: no archiva a su nombre', async () => {
    const otro = await crearInquilino('F07d otro despacho');
    enterTenant(otro.tenantId);
    try {
      await expect(
        generarPolizas(f.entityId, { periodo: `2026-0${MES}`, solicitud: SOLICITUD })
      ).rejects.toThrow(NotFoundError);
    } finally {
      enterTenant(f.tenantId);
    }
  });
});

// ============================================================
// 5 · LOS DOS AUXILIARES
// ============================================================

describe('el auxiliar, que el SAT pide sólo a requerimiento', () => {
  it('`--kind folios` lista los comprobantes de cada póliza y archiva su artefacto', async () => {
    const r = await generarAuxiliar(f.entityId, 'folios', {
      periodo: `2026-0${MES}`,
      solicitud: SOLICITUD,
      generadoPor: f.userId,
    });
    expect(r.xml).toContain('<RepAuxFol:RepAuxFol');
    expect(r.xml).toContain('<RepAuxFol:DetAuxFol');
    expect(r.xml).toContain('<RepAuxFol:ComprNal');
    // Comparte la cabecera de solicitud con las pólizas, literalmente.
    expect(r.xml).toContain('TipoSolicitud="AF"');
    expect(r.xml).toContain('NumOrden="ABC1234567/26"');
    expect(r.artefacto).not.toBeNull();

    const fila = await query<{ tipo: string; hash_sha256: string }>(
      `SELECT tipo, hash_sha256 FROM sat_anexo24_artefactos WHERE id = $1`,
      [r.artefacto!.id]
    );
    expect(fila.rows[0].tipo).toBe('auxiliar_folios');
    expect(fila.rows[0].hash_sha256).toBe(r.hash);
  });

  it('`--kind accounts` declara el saldo de la cuenta EN SU PROPIA NATURALEZA', async () => {
    const r = await generarAuxiliar(f.entityId, 'accounts', {
      periodo: `2026-0${MES}`,
      solicitud: SOLICITUD,
      generadoPor: f.userId,
    });
    expect(r.xml).toContain('<AuxiliarCtas:AuxiliarCtas');
    expect(r.xml).toContain('<AuxiliarCtas:Cuenta');
    expect(r.xml).toContain('<AuxiliarCtas:DetalleAux');

    // 2110 es ACREEDORA: el mayor la lleva en negativo y el archivo la declara
    // positiva. Un `abs()` daría la misma cifra por la razón equivocada; lo
    // que se comprueba es que NO salga con el signo del libro.
    const cuenta = r.xml.split('\n').find((l) => l.includes('NumCta="2110"'));
    expect(cuenta, 'la cuenta de proveedores tiene que estar en el auxiliar').toBeDefined();
    expect(cuenta).not.toContain('SaldoFin="-');
    expect(cuenta).not.toContain('SaldoIni="-');
  });

  it('los dos auxiliares se archivan como tipos DISTINTOS', async () => {
    const folios = await generarAuxiliar(f.entityId, 'folios', {
      periodo: `2026-0${MES}`,
      solicitud: SOLICITUD,
      generadoPor: f.userId,
    });
    const cuentas = await generarAuxiliar(f.entityId, 'accounts', {
      periodo: `2026-0${MES}`,
      solicitud: SOLICITUD,
      generadoPor: f.userId,
    });
    expect(folios.hash).not.toBe(cuentas.hash);
    expect(folios.nombre.endsWith('XF.XML')).toBe(true);
    expect(cuentas.nombre.endsWith('XC.XML')).toBe(true);
  });

  it('regenerar sin cambios NO crea fila nueva: la idempotencia es por hash', async () => {
    const a = await generarAuxiliar(f.entityId, 'accounts', {
      periodo: `2026-0${MES}`,
      solicitud: SOLICITUD,
      generadoPor: f.userId,
    });
    const b = await generarAuxiliar(f.entityId, 'accounts', {
      periodo: `2026-0${MES}`,
      solicitud: SOLICITUD,
      generadoPor: f.userId,
    });
    expect(b.artefacto!.yaExistia).toBe(true);
    expect(b.artefacto!.id).toBe(a.artefacto!.id);
  });
});

// ============================================================
// 6 · LO QUE NO SE PUEDE PEDIR
// ============================================================

describe('el salto de línea pegado desde Excel', () => {
  it('se limpia para que el archivo salga, y se DENUNCIA con el número de póliza', async () => {
    // El constructor de F07b RECHAZA un salto de línea dentro de un atributo:
    // XML 1.0 §3.3.3 obliga a todo analizador a convertirlo en espacio, así que
    // el SAT recibiría un texto distinto del que se firmó. Sin esta limpieza el
    // archivo ENTERO moriría por un concepto tecleado con Intro.
    const asiento = await createJournalEntry(
      f.entityId,
      fechaEnPeriodo(MES),
      JournalEntryType.STANDARD,
      'Ajuste\nde   fin de mes',
      [
        {
          account_id: await cuentaPorCodigo(f.entityId, '6100'),
          debit_amount: '10.00',
          credit_amount: null,
          description: 'reclasificación',
        },
        {
          account_id: await cuentaPorCodigo(f.entityId, '6200'),
          debit_amount: null,
          credit_amount: '10.00',
          description: 'reclasificación',
        },
      ],
      f.userId,
      { autoPost: true }
    );

    const r = await generarPolizas(f.entityId, {
      periodo: `2026-0${MES}`,
      solicitud: SOLICITUD,
    });

    expect(r.xml).toContain('Concepto="Ajuste de fin de mes"');
    const aviso = r.hallazgos.find(
      (h) => h.check === 'texto-normalizado' && h.referencia === asiento.entry_number
    );
    expect(aviso, 'el cambio se dice en vez de callarse').toBeDefined();
    expect(aviso!.severity).toBe('warning');
  });
});

describe('los errores de uso, dichos en el idioma del que los comete', () => {
  it('una entidad sin RFC no puede entregar pólizas del Anexo 24', async () => {
    const usa = await crearInquilino('F07d entidad de EEUU', { pais: 'US' });
    enterTenant(usa.tenantId);
    try {
      // MNE-001-331: refused by its jurisdiction first, by key.
      await expect(
        generarPolizas(usa.entityId, { periodo: '2026-08', solicitud: SOLICITUD })
      ).rejects.toMatchObject({
        messageKey: { key: 'error.VALIDATION_ERROR.sat_taxpayer.not_mexican', params: { jurisdiction: 'US', document: 'polizas' } },
      });
    } finally {
      enterTenant(f.tenantId);
    }
  });

  it('sin TipoSolicitud válido no hay archivo: las pólizas no se presentan de oficio', async () => {
    await expect(
      generarPolizas(f.entityId, {
        periodo: `2026-0${MES}`,
        solicitud: { tipo: 'AF' },
      })
    ).rejects.toThrow(/exige NumOrden/);
  });
});

describe('a payment node without its c_Banco code is left out and its entry is named (#532)', () => {
  // PolizasPeriodo_1_3.xsd declares Cheque/@BanEmisNal, Transferencia/@BancoOriNal
  // and Transferencia/@BancoDestNal use="required", type c_Banco; a foreign
  // bank's name in `*Ext` goes on top of the code, never instead of it. A month
  // of its own keeps the other tests' entries, some of them invalid on purpose
  // (the '003' bank below), out of the file this one validates. The bills stay
  // in `MES`: only the payments fall in this month.
  const TRACE_MONTH = 10;
  const PAYMENT_NODE = /<PLZ:(Cheque|Transferencia|OtrMetodoPago)\b/;
  let noCodeBankId: string;

  beforeAll(async () => {
    // A bank account with a CLABE and no `sat_bank_code`: what `bank account
    // create` leaves when the code is not given and cannot be derived.
    noCodeBankId = uuidv4();
    await query(
      `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id,
         currency_code, sat_bank_code, clabe_encrypted, clabe_last4, is_active)
       VALUES ($1,$2,'Cuenta sin clave SAT','Banco sin clave',$3,'MXN',NULL,$4,$5,true)`,
      [noCodeBankId, f.entityId, await cuentaPorCodigo(f.entityId, '1110'), encrypt(CLABE), CLABE.slice(-4)]
    );
  });

  /** What the payment captured for its trace, under the service's own names. */
  type Captured = Pick<
    Parameters<typeof recordVendorPayment>[0],
    'checkNumber' | 'cuentaDestino' | 'bancoDestinoSat' | 'bancoDestinoExtranjero'
  >;

  async function vendorPayment(
    method: 'check' | 'spei',
    bank: 'with code' | 'without code' | 'none',
    captured: Captured
  ): Promise<string | undefined> {
    const g = await gastoAprobado(f.entityId, f.userId, '100.00', '16.00');
    const payment = await recordVendorPayment(
      {
        entityId: f.entityId,
        paymentAmount: g.total,
        paymentDate: fechaEnPeriodo(TRACE_MONTH),
        paymentMethod: method,
        // 'none' is a payment that names no account of ours: one recorded before MNE-001-1332, or a REP's.
        ...(bank === 'none' ? { bankLeftUnnamed: true } : { bankAccountId: bank === 'with code' ? bancoId : noCodeBankId }),
        ...captured,
        applications: [{ documentId: g.billId, amountApplied: g.total }],
      },
      f.userId
    );
    return payment.journalEntry?.entry_number;
  }

  async function customerTransfer(): Promise<string | undefined> {
    const issued = await issuedInvoice(TRACE_MONTH, '100.00');
    // Our own account has a code and a number, so the destination is complete:
    // the only gap left is the payer's bank, which this receipt does not give.
    const receipt = await recordCustomerPayment(
      {
        entityId: f.entityId,
        paymentAmount: '116.00',
        paymentDate: fechaEnPeriodo(TRACE_MONTH, 20),
        paymentMethod: 'spei',
        bankAccountId: bancoId,
        applications: [{ documentId: issued.invoiceId, amountApplied: '116.00' }],
      },
      f.userId
    );
    return receipt.journalEntry?.entry_number;
  }

  // Each case captures everything else its node needs, payee included, so the
  // only gap left is one bank code: with the fix reverted, the node leaves
  // without it and the XSD rejects the whole file. The last two columns are
  // the remedy: what the accountant must read, and a remedy that would fix
  // nothing for that cause, which must not appear.
  // MNE-001-568: a registered payment is completed, never captured again.
  const PAYMENT_REMEDY = 'payment create';
  it.each([
    ['a cheque from a bank account with no SAT bank code', 'Cheque', 'BanEmisNal',
      'bank account edit <cuenta> --sat-bank-code', 'payment create',
      () => vendorPayment('check', 'without code', { checkNumber: '30001' })],
    ['a cheque with no bank account linked', 'Cheque', 'BanEmisNal',
      'se registró sin cuenta bancaria', 'bank account edit',
      () => vendorPayment('check', 'none', { checkNumber: '30002' })],
    ['a vendor transfer from a bank account with no SAT bank code', 'Transferencia', 'BancoOriNal',
      '«Cuenta sin clave SAT»', PAYMENT_REMEDY,
      () => vendorPayment('spei', 'without code', { cuentaDestino: '002180009876543210', bancoDestinoSat: '002' })],
    ['a vendor transfer with no bank account linked', 'Transferencia', 'BancoOriNal',
      'Complétalo en el pago ya registrado (`payment trace record', 'bank account edit',
      () => vendorPayment('spei', 'none', { cuentaDestino: '002180009876543210', bancoDestinoSat: '002' })],
    ['a vendor transfer with no destination bank captured', 'Transferencia', 'BancoDestNal',
      'Complétalo en el pago ya registrado (`payment trace record', PAYMENT_REMEDY,
      () => vendorPayment('spei', 'with code', { cuentaDestino: '002180009876543210' })],
    // MNE-001-570: a registered receipt is completed, never recorded again.
    ['a customer transfer with no payer bank', 'Transferencia', 'BancoOriNal',
      '--payer-bank <clave> --reason <motivo>`', 'receipt record',
      () => customerTransfer()],
  ] as const)('%s', async (_label, node, attribute, remedy, wrongRemedy, record) => {
    const entry = await record();
    expect(entry, 'the payment must have posted').toBeTruthy();

    const r = await generarPolizas(f.entityId, {
      periodo: `2026-${TRACE_MONTH}`,
      solicitud: SOLICITUD,
    });

    expect(validateAgainstOfficialXsd(r.xml, 'journal')).toEqual({ valid: true, errors: [] });
    const voucher = r.xml
      .split('<PLZ:Poliza ')
      .find((block) => block.includes(`NumUnIdenPol="${entry}"`));
    expect(voucher, 'the entry must be in the file').toBeDefined();
    expect(voucher).not.toMatch(PAYMENT_NODE);
    const untraced = r.hallazgos.filter(
      (h) => h.check === 'poliza-con-dinero-sin-rastro' && h.referencia === entry
    );
    expect(untraced).toHaveLength(1);
    expect(untraced[0].severity).toBe('blocking');
    expect(untraced[0].detalle).toContain(`el nodo ${node} exige ${attribute}`);
    expect(untraced[0].detalle).toContain(remedy);
    expect(untraced[0].detalle).not.toContain(wrongRemedy);
    // The open questions are said in words, not by a tracker number.
    expect(untraced[0].detalle).not.toMatch(/#\d/);
    expect(r.puedeEntregarse).toBe(false);
  });
});

describe('a bank code off the XSD c_Banco (#404 review)', () => {
  it('is a blocking finding that names the entry, and the XML is still returned', async () => {
    // '003' has the three digits the bank-account check asks for and is not
    // on the c_Banco the official XSD declares. It must not kill the month.
    // Since MNE-001-569 `payment create` refuses it, so the row is the one a
    // payment recorded before that check left: stored by hand, as it was.
    const g = await gastoAprobado(f.entityId, f.userId, '50.00', '8.00');
    const payment = await recordVendorPayment(
      {
        entityId: f.entityId,
        paymentAmount: '58.00',
        paymentDate: fechaEnPeriodo(MES),
        paymentMethod: 'spei',
        bankAccountId: bancoId,
        cuentaDestino: '003180009876543210',
        bancoDestinoSat: '002',
        applications: [{ documentId: g.billId, amountApplied: '58.00' }],
      },
      f.userId
    );
    const entry = payment.journalEntry?.entry_number;
    expect(entry, 'the payment must have posted').toBeTruthy();
    await query(`UPDATE vendor_payments SET banco_destino_sat = '003' WHERE id = $1 AND entity_id = $2`, [payment.paymentId, f.entityId]);

    const r = await generarPolizas(f.entityId, {
      periodo: `2026-0${MES}`,
      solicitud: SOLICITUD,
      generadoPor: f.userId,
    });

    const offList = r.hallazgos.filter(
      (h) => h.check === 'banco-en-catalogo' && h.referencia === entry
    );
    expect(offList).toHaveLength(1);
    expect(offList[0].severity).toBe('blocking');
    expect(offList[0].detalle).toContain('PLZ:Transferencia/@BancoDestNal = «003»');
    expect(offList[0].detalle).toContain('c_Banco');
    expect(r.puedeEntregarse).toBe(false);
    expect(r.artefacto).toBeNull();
    expect(r.xml).toContain('BancoDestNal="003"');
  });
});

describe('a payment node the XSD would reject is left out and its entry is named (#530)', () => {
  // PolizasPeriodo_1_3.xsd declares Benef (minLength 1) and RFC (the RFC
  // pattern) use="required" on Cheque, Transferencia and OtrMetodoPago alike.
  // A month of its own keeps the other tests' entries, some of them invalid on
  // purpose (the '003' bank above), out of the file this one validates.
  const TRACE_MONTH = 9;
  const PAYMENT_NODE = /<PLZ:(Cheque|Transferencia|OtrMetodoPago)\b/;

  // Each case captures everything else its node needs, so the only gap left
  // is the payee: with the fix reverted, the node leaves without Benef or RFC.
  it.each([
    ['cash', 'a malformed tax_id', { name: 'Papelería del Centro', taxId: 'PDC12345' }, {},
      'OtrMetodoPago', 'tiene «PDC12345» como RFC'],
    ['other', 'an empty tax_id', { name: 'Fletes del Norte', taxId: '' }, {},
      'OtrMetodoPago', 'no tiene RFC capturado'],
    ['check', 'a blank name', { name: '   ' }, { checkNumber: '20001' },
      'Cheque', 'no tiene nombre'],
    ['spei', 'a blank name', { name: '   ' }, { cuentaDestino: '002180009876543210', bancoDestinoSat: '002' },
      'Transferencia', 'no tiene nombre'],
  ] as const)('%s to a vendor with %s', async (method, _label, vendor, trace, node, reason) => {
    const g = await gastoAprobado(f.entityId, f.userId, '100.00', '16.00', {
      ...vendor,
      month: TRACE_MONTH,
    });
    const payment = await recordVendorPayment(
      {
        entityId: f.entityId,
        paymentAmount: g.total,
        paymentDate: fechaEnPeriodo(TRACE_MONTH),
        paymentMethod: method,
        bankAccountId: bancoId,
        ...trace,
        applications: [{ documentId: g.billId, amountApplied: g.total }],
      },
      f.userId
    );
    const entry = payment.journalEntry?.entry_number;
    expect(entry, 'the payment must have posted').toBeTruthy();

    const r = await generarPolizas(f.entityId, {
      periodo: `2026-0${TRACE_MONTH}`,
      solicitud: SOLICITUD,
    });

    expect(validateAgainstOfficialXsd(r.xml, 'journal')).toEqual({ valid: true, errors: [] });
    const voucher = r.xml
      .split('<PLZ:Poliza ')
      .find((block) => block.includes(`NumUnIdenPol="${entry}"`));
    expect(voucher, 'the entry must be in the file').toBeDefined();
    expect(voucher).not.toMatch(PAYMENT_NODE);
    const untraced = r.hallazgos.filter(
      (h) => h.check === 'poliza-con-dinero-sin-rastro' && h.referencia === entry
    );
    expect(untraced).toHaveLength(1);
    expect(untraced[0].severity).toBe('blocking');
    expect(untraced[0].detalle).toContain(reason);
    expect(untraced[0].detalle).toContain(`el nodo ${node} lo exige`);
    // The motive names the vendor whose record lacks the datum, and the
    // remedy does not send anyone to the payment: reversing it and paying
    // again leaves two blocking entries where there was one.
    // The motive names the vendor on its own. The remedy repeats the name
    // after «el registro del», so the leading comma pins the motive's
    // wording: without it «del proveedor» would satisfy the substring.
    const namedVendor =
      vendor.name.trim() === ''
        ? `, el proveedor (id ${g.vendorId}), `
        : `, el proveedor «${vendor.name}» (id ${g.vendorId}), `;
    expect(untraced[0].detalle).toContain(namedVendor);
    expect(untraced[0].detalle).toContain('falta en el registro del proveedor');
    expect(untraced[0].detalle).not.toContain('payment create');
    expect(r.puedeEntregarse).toBe(false);
  });

  // Both gaps at once. The payee's gap survives a new payment, so naming the
  // payment's gap first would have the reader pay again and block twice.
  it.each([
    ['check', 'its number', {}],
    ['spei', 'its destination account', {}],
  ] as const)('a %s without %s to a vendor without RFC names the vendor record first', async (method, _label, trace) => {
    const g = await gastoAprobado(f.entityId, f.userId, '100.00', '16.00', {
      name: 'Tornillos del Bajío',
      taxId: '',
      month: TRACE_MONTH,
    });
    const payment = await recordVendorPayment(
      {
        entityId: f.entityId,
        paymentAmount: g.total,
        paymentDate: fechaEnPeriodo(TRACE_MONTH),
        paymentMethod: method,
        bankAccountId: bancoId,
        ...trace,
        applications: [{ documentId: g.billId, amountApplied: g.total }],
      },
      f.userId
    );
    const entry = payment.journalEntry?.entry_number;
    expect(entry, 'the payment must have posted').toBeTruthy();

    const r = await generarPolizas(f.entityId, {
      periodo: `2026-0${TRACE_MONTH}`,
      solicitud: SOLICITUD,
    });

    const untraced = r.hallazgos.filter(
      (h) => h.check === 'poliza-con-dinero-sin-rastro' && h.referencia === entry
    );
    expect(untraced).toHaveLength(1);
    expect(untraced[0].detalle).toContain('no tiene RFC capturado');
    expect(untraced[0].detalle).toContain('falta en el registro del proveedor');
    expect(untraced[0].detalle).not.toContain('payment create');
  });

  it('a name that needs cleaning is not reported as emitted when its node is left out', async () => {
    const g = await gastoAprobado(f.entityId, f.userId, '100.00', '16.00', {
      name: 'Aceros del\nNorte',
      taxId: '',
      month: TRACE_MONTH,
    });
    const payment = await recordVendorPayment(
      {
        entityId: f.entityId,
        paymentAmount: g.total,
        paymentDate: fechaEnPeriodo(TRACE_MONTH),
        paymentMethod: 'cash',
        bankAccountId: bancoId,
        applications: [{ documentId: g.billId, amountApplied: g.total }],
      },
      f.userId
    );
    const entry = payment.journalEntry?.entry_number;
    expect(entry, 'the payment must have posted').toBeTruthy();

    const r = await generarPolizas(f.entityId, {
      periodo: `2026-0${TRACE_MONTH}`,
      solicitud: SOLICITUD,
    });

    const untraced = r.hallazgos.filter(
      (h) => h.check === 'poliza-con-dinero-sin-rastro' && h.referencia === entry
    );
    expect(untraced).toHaveLength(1);
    // There is no Benef in the file, so no notice may say it «se emite como».
    const benefNotices = r.hallazgos.filter(
      (h) =>
        h.check === 'texto-normalizado' && h.referencia === entry && h.detalle.includes('Benef del pago')
    );
    expect(benefNotices).toEqual([]);
  });
});

describe('a receipt declares the payer bank and account, and our account as the destination (#611)', () => {
  // A month of its own (8, 9 and 10 are taken). Hand figures from the plan:
  // T1 SPEI 116.00 from 002 into ours (012 and its CLABE); C1 a cheque 4501
  // for 232.00 drawn on 072, account 1234567890, deposited with no `--bank`.
  const RECEIPT_MONTH = 11;
  const PAYER_ACCOUNT = '002180009876543210';
  type Payer = Pick<
    Parameters<typeof recordCustomerPayment>[0],
    'checkNumber' | 'payerBankCode' | 'payerAccount' | 'payerForeignBank' | 'bankAccountId' | 'paymentMethod'
  >;

  const receiptRows = async (): Promise<number> =>
    Number((await query<{ n: string }>(`SELECT count(*) AS n FROM customer_payments WHERE entity_id = $1`, [f.entityId])).rows[0].n);

  async function receipt(unitPrice: string, payer: Payer): Promise<{ id: string; entry: string | undefined }> {
    const issued = await issuedInvoice(RECEIPT_MONTH, unitPrice);
    const r = await recordCustomerPayment(
      {
        entityId: f.entityId, bankLeftUnnamed: true,
        paymentAmount: issued.total,
        paymentDate: fechaEnPeriodo(RECEIPT_MONTH, 20),
        ...payer,
        applications: [{ documentId: issued.invoiceId, amountApplied: issued.total }],
      },
      f.userId
    );
    return { id: r.paymentId, entry: r.journalEntry?.entry_number };
  }

  let t1: { id: string; entry: string | undefined };
  let c1: { id: string; entry: string | undefined };

  beforeAll(async () => {
    // The catalogue the earlier blocks leave holds 012 and 002; 072 joins it so
    // the cheque is judged on its trace, not on a catalogue seeded for others.
    await query(
      `INSERT INTO sat_bancos (clave, nombre_corto, vigente)
       VALUES ('002','Banamex',true), ('012','BBVA',true), ('072','Banorte',true)
       ON CONFLICT (clave) DO NOTHING`
    );
    t1 = await receipt('100.00', {
      paymentMethod: 'spei', bankAccountId: bancoId, payerBankCode: '002', payerAccount: PAYER_ACCOUNT,
    });
    c1 = await receipt('200.00', {
      paymentMethod: 'check', checkNumber: '4501', payerBankCode: '072', payerAccount: '1234567890',
    });
  });

  it('stores the payer bank and account on the receipt', async () => {
    const r = await query<Record<string, string | null>>(
      `SELECT check_number, banco_origen_sat, cuenta_origen, banco_origen_extranjero
         FROM customer_payments WHERE id = ANY($1::uuid[]) AND entity_id = $2 ORDER BY check_number NULLS FIRST`,
      [[t1.id, c1.id], f.entityId]
    );
    expect(r.rows).toEqual([
      { check_number: null, banco_origen_sat: '002', cuenta_origen: PAYER_ACCOUNT, banco_origen_extranjero: null },
      { check_number: '4501', banco_origen_sat: '072', cuenta_origen: '1234567890', banco_origen_extranjero: null },
    ]);
  });

  it.each([
    ['a payer bank off c_Banco', { paymentMethod: 'spei', payerBankCode: '003' }, /«003».*c_Banco/],
    ['a payer bank that is not three digits', { paymentMethod: 'spei', payerBankCode: '12' }, /«12».*c_Banco/],
    ['a national and a foreign payer bank', { paymentMethod: 'spei', payerBankCode: '002', payerForeignBank: 'Bank of Nowhere' }, /national.*foreign/],
    ['999 with a foreign name', { paymentMethod: 'spei', payerBankCode: '999', payerForeignBank: 'Bank of Nowhere' }, /national.*foreign/],
    ['a payer account with no payer bank', { paymentMethod: 'spei', payerAccount: PAYER_ACCOUNT }, /customer's account was given and its bank/],
    ['a payer bank on a cash receipt', { paymentMethod: 'cash', payerBankCode: '002' }, /«cash»/],
    ['a cheque number longer than the node allows', { paymentMethod: 'check', checkNumber: '1'.repeat(21) }, /20 characters/],
  ] as const)('refuses %s before anything is written', async (_case, payer, message) => {
    const before = await receiptRows();
    const issued = await issuedInvoice(RECEIPT_MONTH, '10.00');
    const refused = await recordCustomerPayment(
      {
        entityId: f.entityId,
        paymentAmount: issued.total,
        paymentDate: fechaEnPeriodo(RECEIPT_MONTH, 20),
        ...payer,
        applications: [{ documentId: issued.invoiceId, amountApplied: issued.total }],
      },
      f.userId
    ).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(ValidationError);
    expect((refused as Error).message).toMatch(message);
    expect(await receiptRows()).toBe(before);
  });

  it('refuses the payer fields on a vendor payment: its origin is our bank account', async () => {
    const g = await gastoAprobado(f.entityId, f.userId, '10.00', '1.60', { month: RECEIPT_MONTH });
    await expect(
      recordVendorPayment(
        {
          entityId: f.entityId,
          paymentAmount: g.total,
          paymentDate: fechaEnPeriodo(RECEIPT_MONTH, 20),
          paymentMethod: 'spei',
          bankAccountId: bancoId,
          payerBankCode: '002',
          applications: [{ documentId: g.billId, amountApplied: g.total }],
        },
        f.userId
      )
    ).rejects.toBeInstanceOf(ValidationError);
  });

  it('the database refuses a national and a foreign payer bank together', async () => {
    await expect(
      query(
        `UPDATE customer_payments SET banco_origen_extranjero = 'Bank of Nowhere' WHERE id = $1 AND entity_id = $2`,
        [t1.id, f.entityId]
      )
    ).rejects.toMatchObject({ code: '23514', constraint: 'banco_origen_nacional_o_extranjero_cobro' });
  });

  it('the month leaves both receipts with their node, validates, and names neither', async () => {
    const r = await generarPolizas(f.entityId, { periodo: `2026-${RECEIPT_MONTH}`, solicitud: SOLICITUD });
    expect(validateAgainstOfficialXsd(r.xml, 'journal')).toEqual({ valid: true, errors: [] });
    const voucher = (entry: string | undefined): string =>
      r.xml.split('<PLZ:Poliza ').find((block) => block.includes(`NumUnIdenPol="${entry}"`)) ?? '';

    expect(voucher(t1.entry)).toContain(
      `<PLZ:Transferencia CtaOri="${PAYER_ACCOUNT}" BancoOriNal="002" CtaDest="${CLABE}" BancoDestNal="012" `
    );
    expect(voucher(t1.entry)).toContain('Monto="116.00"');
    expect(voucher(c1.entry)).toContain('<PLZ:Cheque Num="4501" BanEmisNal="072" CtaOri="1234567890" ');
    expect(voucher(c1.entry)).toContain('Monto="232.00"');
    expect(voucher(c1.entry)).not.toContain('BanEmisNal="012"');
    expect(voucher(c1.entry)).not.toContain(CLABE);
    // #856: the payee of a collection is the customer, name and RFC, never our entity.
    const ours = (await query<{ tax_id: string }>(`SELECT tax_id FROM legal_entities WHERE id = $1`, [f.entityId])).rows[0].tax_id;
    expect(voucher(t1.entry)).toContain('Benef="Cliente Puntual SA" RFC="CPU010101AB1" Monto="116.00"');
    expect(voucher(c1.entry)).toContain('Benef="Cliente Puntual SA" RFC="CPU010101AB1" Monto="232.00"');
    for (const entry of [t1.entry, c1.entry]) expect(voucher(entry)).not.toContain(`RFC="${ours}"`);

    // Neither receipt is named for its trace: only for the invoice it collects,
    // which this fixture issues with no folio (MNE-001-1284). The file's shared bank account posts to 1120,
    // so this fixture's invoices read as bank moves with no payment: those
    // are the only blocking findings left, and none is a receipt's.
    expect(r.hallazgos.filter((h) => h.referencia === t1.entry || h.referencia === c1.entry).map((h) => h.messageKey?.key))
      .toEqual(['anexo24.voucher.settled_without_uuid', 'anexo24.voucher.settled_without_uuid']);
    const blocking = r.hallazgos.filter((h) => h.severity === 'blocking');
    expect(blocking.every((h) => h.detalle.includes('(source_type invoice)')), JSON.stringify(blocking)).toBe(true);
  });
});

describe('a collection whose customer lacks its name or RFC is left out and names the customer (#856)', () => {
  // A month of its own (8 to 12 are taken). Each receipt captures everything
  // its node needs; the customer's record is then left without the datum, as
  // a record corrected after capture is, so the payee is the only gap.
  const MONTH = 7;
  const PAYMENT_NODE = /<PLZ:(Cheque|Transferencia|OtrMetodoPago)\b/;

  beforeAll(async () => {
    await query(
      `INSERT INTO sat_bancos (clave, nombre_corto, vigente)
       VALUES ('002','Banamex',true), ('012','BBVA',true), ('072','Banorte',true)
       ON CONFLICT (clave) DO NOTHING`
    );
  });

  it.each([
    ['a SPEI', 'with no RFC', 'tax_id = NULL', { paymentMethod: 'spei', payerBankCode: '002', payerAccount: '002180009876543210' },
      'Transferencia', 'no tiene RFC capturado', false],
    ['a cash receipt', 'with a malformed RFC', `tax_id = 'CPU12345'`, { paymentMethod: 'cash' },
      'OtrMetodoPago', 'tiene «CPU12345» como RFC', false],
    ['a cheque', 'with a blank name', `company_name = '   '`, { paymentMethod: 'check', checkNumber: '4601', payerBankCode: '072', payerAccount: '1234567890' },
      'Cheque', 'no tiene nombre (el nombre del cliente está vacío)', true],
  ] as const)('%s from a customer %s', async (_what, _label, gap, payer, node, reason, blankName) => {
    const issued = await issuedInvoice(MONTH, '100.00');
    const receipt = await recordCustomerPayment(
      {
        entityId: f.entityId,
        paymentAmount: issued.total,
        paymentDate: fechaEnPeriodo(MONTH, 20),
        bankAccountId: bancoId,
        ...payer,
        applications: [{ documentId: issued.invoiceId, amountApplied: issued.total }],
      },
      f.userId
    );
    const entry = receipt.journalEntry?.entry_number;
    expect(entry, 'the receipt must have posted').toBeTruthy();
    await query(`UPDATE customers SET ${gap} WHERE id = $1 AND entity_id = $2`, [issued.customerId, f.entityId]);

    const r = await generarPolizas(f.entityId, { periodo: `2026-0${MONTH}`, solicitud: SOLICITUD });

    expect(validateAgainstOfficialXsd(r.xml, 'journal')).toEqual({ valid: true, errors: [] });
    const voucher = r.xml.split('<PLZ:Poliza ').find((block) => block.includes(`NumUnIdenPol="${entry}"`));
    expect(voucher, 'the entry must be in the file').toBeDefined();
    expect(voucher).not.toMatch(PAYMENT_NODE);
    const untraced = r.hallazgos.filter((h) => h.check === 'poliza-con-dinero-sin-rastro' && h.referencia === entry);
    expect(untraced).toHaveLength(1);
    expect(untraced[0].severity).toBe('blocking');
    expect(untraced[0].detalle).toContain(reason);
    expect(untraced[0].detalle).toContain(`el nodo ${node} lo exige`);
    // The customer's record is named, by its name and id, never the entity's.
    const named = blankName ? `el cliente (id ${issued.customerId})` : `el cliente «Cliente Puntual SA» (id ${issued.customerId})`;
    expect(untraced[0].detalle).toContain(`, ${named}, `);
    expect(untraced[0].detalle).toContain('falta en el registro del cliente');
    expect(untraced[0].detalle).not.toContain('de la entidad');
    expect(untraced[0].detalle).not.toContain('receipt record');
    expect(r.puedeEntregarse).toBe(false);
  });
});

describe('a foreign bank is declared as 999 with its name (#532)', () => {
  // MNE-001-401. A month of its own (8 to 11 are taken). Hand figures:
  // X1 a vendor SPEI of 116.00 to a foreign bank, X2 a receipt SPEI of 232.00
  // from a foreign payer bank, X3 a customer cheque 7001 of 348.00 drawn on a
  // foreign bank whose name carries a line break, X4 a vendor SPEI of 58.00
  // captured with --to-bank 999 and no name, X5 a vendor cheque 30101 of 11.60
  // from an own account coded 999. The bills stay in `MES`.
  const FOREIGN_MONTH = 12;
  const PAYER_IBAN = 'DE89370400440532013000';
  const TO_IBAN = 'GB29NWBK60161331926819';
  const entries: Record<'x1' | 'x2' | 'x3' | 'x4' | 'x5', string | undefined> = {
    x1: undefined, x2: undefined, x3: undefined, x4: undefined, x5: undefined,
  };

  async function paidBill(subtotal: string, iva: string, over: Partial<Parameters<typeof recordVendorPayment>[0]>): Promise<string | undefined> {
    const g = await gastoAprobado(f.entityId, f.userId, subtotal, iva);
    const r = await recordVendorPayment(
      {
        entityId: f.entityId,
        paymentAmount: g.total,
        paymentDate: fechaEnPeriodo(FOREIGN_MONTH),
        paymentMethod: 'spei',
        bankAccountId: bancoId,
        ...over,
        applications: [{ documentId: g.billId, amountApplied: g.total }],
      },
      f.userId
    );
    return r.journalEntry?.entry_number;
  }

  async function collected(
    unitPrice: string,
    over: Pick<Parameters<typeof recordCustomerPayment>[0], 'paymentMethod'> & Partial<Parameters<typeof recordCustomerPayment>[0]>
  ): Promise<string | undefined> {
    const issued = await issuedInvoice(FOREIGN_MONTH, unitPrice);
    const r = await recordCustomerPayment(
      {
        entityId: f.entityId, bankLeftUnnamed: true,
        paymentAmount: issued.total,
        paymentDate: fechaEnPeriodo(FOREIGN_MONTH, 20),
        ...over,
        applications: [{ documentId: issued.invoiceId, amountApplied: issued.total }],
      },
      f.userId
    );
    return r.journalEntry?.entry_number;
  }

  beforeAll(async () => {
    // The published c_Banco lists 999 as «N/A»; the earlier blocks leave 012, 002 and 072.
    await query(
      `INSERT INTO sat_bancos (clave, nombre_corto, vigente)
       VALUES ('002','Banamex',true), ('012','BBVA',true), ('072','Banorte',true), ('999','N/A',true)
       ON CONFLICT (clave) DO NOTHING`
    );
    const ownAccountCoded999 = uuidv4();
    await query(
      `INSERT INTO bank_accounts (id, entity_id, account_name, bank_name, gl_account_id,
         currency_code, sat_bank_code, clabe_encrypted, clabe_last4, is_active)
       VALUES ($1,$2,'Cuenta con clave 999','Banco N/A',$3,'MXN','999',$4,$5,true)`,
      [ownAccountCoded999, f.entityId, await cuentaPorCodigo(f.entityId, '1111'), encrypt(CLABE), CLABE.slice(-4)]
    );
    entries.x1 = await paidBill('100.00', '16.00', { cuentaDestino: TO_IBAN, bancoDestinoExtranjero: 'Bank of Nowhere' });
    entries.x2 = await collected('200.00', {
      paymentMethod: 'spei', bankAccountId: bancoId, payerForeignBank: 'First Bank of Elsewhere', payerAccount: PAYER_IBAN,
    });
    entries.x3 = await collected('300.00', {
      paymentMethod: 'check', checkNumber: '7001', payerForeignBank: 'Banco de Ultramar\nSA', payerAccount: '9876543210',
    });
    entries.x4 = await paidBill('50.00', '8.00', { cuentaDestino: '002180009876543210', bancoDestinoSat: '999' });
    entries.x5 = await paidBill('10.00', '1.60', { paymentMethod: 'check', checkNumber: '30101', bankAccountId: ownAccountCoded999 });
    for (const [name, entry] of Object.entries(entries)) expect(entry, `${name} must have posted`).toBeTruthy();
  });

  it('the month validates, each foreign bank carries 999 and its name, and a bare 999 warns', async () => {
    const r = await generarPolizas(f.entityId, { periodo: `2026-${FOREIGN_MONTH}`, solicitud: SOLICITUD });
    expect(validateAgainstOfficialXsd(r.xml, 'journal')).toEqual({ valid: true, errors: [] });
    const voucher = (entry: string | undefined): string =>
      r.xml.split('<PLZ:Poliza ').find((block) => block.includes(`NumUnIdenPol="${entry}"`)) ?? '';

    expect(voucher(entries.x1)).toContain(
      `<PLZ:Transferencia CtaOri="${CLABE}" BancoOriNal="012" CtaDest="${TO_IBAN}" BancoDestNal="999" BancoDestExt="Bank of Nowhere" `
    );
    expect(voucher(entries.x1)).toContain('Monto="116.00"');
    expect(voucher(entries.x2)).toContain(
      `<PLZ:Transferencia CtaOri="${PAYER_IBAN}" BancoOriNal="999" BancoOriExt="First Bank of Elsewhere" CtaDest="${CLABE}" BancoDestNal="012" `
    );
    expect(voucher(entries.x2)).toContain('Monto="232.00"');
    expect(voucher(entries.x3)).toContain(
      '<PLZ:Cheque Num="7001" BanEmisNal="999" BanEmisExt="Banco de Ultramar SA" CtaOri="9876543210" '
    );
    expect(voucher(entries.x3)).toContain('Monto="348.00"');
    expect(voucher(entries.x4)).toContain('CtaDest="002180009876543210" BancoDestNal="999" Fecha=');
    expect(voucher(entries.x4)).toContain('Monto="58.00"');
    expect(voucher(entries.x5)).toContain(`<PLZ:Cheque Num="30101" BanEmisNal="999" CtaOri="${CLABE}" `);
    expect(voucher(entries.x5)).toContain('Monto="11.60"');

    const of = (entry: string | undefined) => r.hallazgos.filter((h) => h.referencia === entry);
    // The foreign banks are named neither as untraced nor against the catalogue.
    for (const entry of [entries.x1, entries.x2, entries.x3]) {
      expect(of(entry).filter((h) => h.check === 'poliza-con-dinero-sin-rastro' || h.check === 'banco-en-catalogo')).toEqual([]);
    }
    // The cheque's name was cleaned to leave, and that is said, as is its invoice's missing folio.
    expect(of(entries.x3).map((h) => [h.check, h.severity])).toEqual([['texto-normalizado', 'warning'], ['origin-cfdi-without-node', 'warning']]);
    // A bare 999 leaves with its node and one warning naming its voucher.
    for (const [entry, attribute] of [[entries.x4, 'BancoDestNal'], [entries.x5, 'BanEmisNal']] as const) {
      expect(of(entry).map((h) => [h.check, h.severity])).toEqual([['banco-en-catalogo', 'warning']]);
      expect(of(entry)[0].detalle).toContain(`${attribute}="999" sin `);
    }
    // The only blocking findings left are this fixture's invoices (see the #611 block).
    const blocking = r.hallazgos.filter((h) => h.severity === 'blocking');
    expect(blocking.every((h) => h.detalle.includes('(source_type invoice)')), JSON.stringify(blocking)).toBe(true);

    // And it reaches the --json receipt of `voucher generate`.
    const receipt = voucherReceipt(r, SOLICITUD, '-', []);
    expect(receipt.findings).toContainEqual(expect.objectContaining({ check: 'banco-en-catalogo', severity: 'warning', voucher: entries.x4 }));
  });
});
