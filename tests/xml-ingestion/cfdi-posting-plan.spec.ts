import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

/**
 * EL IVA DE UNA FACTURA A CRÉDITO NO ES ACREDITABLE TODAVÍA.
 *
 * Bajo PUE (pago en una sola exhibición) el IVA trasladado se acredita al
 * recibir la factura. Bajo PPD (parcialidades o diferido) NO: se acredita
 * cuando se paga, con el REP. La ruta viva de ingesta mandaba todo a la
 * 1130 «IVA Acreditable» sin mirar el método de pago, de modo que cada
 * factura a crédito adelantaba un acreditamiento que aún no existía.
 *
 * Estas pruebas fijan la diferencia: mismo CFDI, un solo atributo distinto,
 * dos cuentas distintas.
 */

const { consultaFalsa } = vi.hoisted(() => ({ consultaFalsa: vi.fn() }));

vi.mock('../../src/database/connection.js', () => ({
  query: (...a: unknown[]) => consultaFalsa(...a),
}));

import { planearAsiento, planContabilizable, singleExpenseRole } from '../../src/services/xml-ingestion/cfdi-posting-plan.js';

const ENTIDAD = '11111111-1111-1111-1111-111111111111';
const RFC_RECEPTOR = 'XAXX010101000';

const XML_PUE = fs.readFileSync(
  path.join(__dirname, '..', 'fixtures', 'cfdi', 'factura-limpieza-1001.xml'),
  'utf-8'
);
const XML_PPD = XML_PUE.replace('MetodoPago="PUE"', 'MetodoPago="PPD"');

/** Rol → código, tal como los siembra account-roles-seed. */
const ROLES: Array<[string, string, string]> = [
  ['gasto', '6100', 'Gastos Generales'],
  ['cxp', '2110', 'Proveedores'],
  ['iva_acreditable', '1130', 'IVA Acreditable'],
  ['iva_pendiente_acreditar', '1135', 'IVA Pendiente de Acreditar'],
  ['iva_trasladado', '2120', 'IVA Trasladado'],
  ['iva_trasladado_no_cobrado', '2125', 'IVA Trasladado No Cobrado'],
  ['ingreso', '4100', 'Ingresos'],
  ['cxc', '1120', 'Clientes'],
];

/** id determinista por código, para poder afirmar sobre él. */
const idDe = (code: string): string => `cuenta-${code}`;

beforeEach(() => {
  consultaFalsa.mockReset();
  consultaFalsa.mockImplementation((sql: string, params: unknown[]) => {
    if (/FROM account_roles/.test(sql)) {
      return Promise.resolve({
        rows: ROLES.map(([role, code, name]) => ({ role, code, name })),
      });
    }
    if (/FROM accounts WHERE entity_id/.test(sql)) {
      const codigos = params[1] as string[];
      return Promise.resolve({ rows: codigos.map((code) => ({ id: idDe(code), code })) });
    }
    throw new Error(`Consulta no esperada: ${sql}`);
  });
});

const RENGLONES = [
  { line_number: 1, descripcion: 'Servicio de limpieza', importe: 1000, account_id: 'cuenta-gasto-limpieza' },
];

function lineaDe(plan: Awaited<ReturnType<typeof planearAsiento>>, cuenta: string) {
  return plan.lineas.find((l) => l.account_id === cuenta);
}

describe('el método de pago decide la cuenta del IVA', () => {
  // MNE-001-492: la PUE recibida también espera su pago para acreditar.
  it('PUE: el IVA queda PENDIENTE de acreditar (1135) hasta pagarla', async () => {
    const plan = await planearAsiento({
      entityId: ENTIDAD, entityRfc: RFC_RECEPTOR, xml: XML_PUE,
      renglones: RENGLONES, referencia: 'BILL-2026-00001',
      vendorExists: true, periodOpen: true, satStatus: 'vigente',
    });

    expect(plan.clasificacion.verdict).toBe('ready');
    expect(lineaDe(plan, idDe('1135'))?.debit_amount).toBe('160.0000');
    expect(lineaDe(plan, idDe('1130'))).toBeUndefined();
  });

  it('PPD: el IVA queda PENDIENTE de acreditar (1135), no acreditado', async () => {
    const plan = await planearAsiento({
      entityId: ENTIDAD, entityRfc: RFC_RECEPTOR, xml: XML_PPD,
      renglones: RENGLONES, referencia: 'BILL-2026-00002',
      vendorExists: true, periodOpen: true, satStatus: 'vigente',
    });

    expect(plan.clasificacion.verdict).toBe('ready');
    expect(lineaDe(plan, idDe('1135'))?.debit_amount).toBe('160.0000');
    // Este es el defecto que se corrige: antes esta línea existía.
    expect(lineaDe(plan, idDe('1130'))).toBeUndefined();
  });

  it('en ambos casos el asiento cuadra y toca la cuenta por pagar', async () => {
    for (const xml of [XML_PUE, XML_PPD]) {
      const plan = await planearAsiento({
        entityId: ENTIDAD, entityRfc: RFC_RECEPTOR, xml,
        renglones: RENGLONES, referencia: 'BILL', vendorExists: true, periodOpen: true, satStatus: 'vigente',
      });
      const cargos = plan.lineas.reduce((s, l) => s + Number(l.debit_amount ?? 0), 0);
      const abonos = plan.lineas.reduce((s, l) => s + Number(l.credit_amount ?? 0), 0);
      expect(cargos).toBeCloseTo(1160, 2);
      expect(abonos).toBeCloseTo(1160, 2);
      expect(lineaDe(plan, idDe('2110'))?.credit_amount).toBe('1160.0000');
      expect(planContabilizable(plan).ok).toBe(true);
    }
  });
});

describe('el desglose por renglón y el clasificador se reparten el trabajo', () => {
  it('el gasto se abre en las cuentas de los renglones, no en la genérica 6100', async () => {
    const plan = await planearAsiento({
      entityId: ENTIDAD, entityRfc: RFC_RECEPTOR, xml: XML_PUE,
      renglones: RENGLONES, referencia: 'BILL', vendorExists: true, periodOpen: true, satStatus: 'vigente',
    });
    expect(plan.desglose).toBe('abierta');
    expect(lineaDe(plan, 'cuenta-gasto-limpieza')?.debit_amount).toBe('1000.0000');
    expect(lineaDe(plan, idDe('6100'))).toBeUndefined();
  });

  it('si los renglones no suman lo que el CFDI dice, se usa la cuenta genérica y se avisa', async () => {
    const plan = await planearAsiento({
      entityId: ENTIDAD, entityRfc: RFC_RECEPTOR, xml: XML_PUE,
      // 900 ≠ 1000: un desglose que descuadraría el asiento.
      renglones: [{ ...RENGLONES[0], importe: 900 }],
      referencia: 'BILL', vendorExists: true, periodOpen: true, satStatus: 'vigente',
    });
    expect(plan.desglose).toBe('generica');
    expect(lineaDe(plan, idDe('6100'))?.debit_amount).toBe('1000.0000');
    expect(plan.avisos.join(' ')).toMatch(/no coincide/);
    // Lo que importa: el asiento sigue cuadrando.
    expect(planContabilizable(plan).ok).toBe(true);
  });

  it('un renglón sin cuenta tampoco produce un desglose incompleto', async () => {
    const plan = await planearAsiento({
      entityId: ENTIDAD, entityRfc: RFC_RECEPTOR, xml: XML_PUE,
      renglones: [{ line_number: 1, descripcion: 'Servicio', importe: 1000 }],
      referencia: 'BILL', vendorExists: true, periodOpen: true, satStatus: 'vigente',
    });
    expect(plan.desglose).toBe('generica');
    expect(plan.avisos.join(' ')).toMatch(/sin cuenta asignada/);
  });

  it('a line with a suggestion and a default opens on the default (MNE-001-552)', async () => {
    const plan = await planearAsiento({
      entityId: ENTIDAD, entityRfc: RFC_RECEPTOR, xml: XML_PUE,
      renglones: [{ line_number: 1, descripcion: 'Servicio', importe: 1000, suggested_account_id: 'acct-suggested' }],
      cuentaGastoPorDefecto: 'acct-default',
      referencia: 'BILL', vendorExists: true, periodOpen: true, satStatus: 'vigente',
    });
    expect(plan.desglose).toBe('abierta');
    expect(lineaDe(plan, 'acct-default')?.debit_amount).toBe('1000.0000');
    expect(lineaDe(plan, 'acct-suggested')).toBeUndefined();
  });
});

/** The entity's role map without one role, as on a chart that never had it. */
function withoutRole(...missing: string[]): void {
  consultaFalsa.mockImplementation((sql: string, params: unknown[]) => {
    if (/FROM account_roles/.test(sql)) {
      return Promise.resolve({
        rows: ROLES.filter(([r]) => !missing.includes(r)).map(([role, code, name]) => ({ role, code, name })),
      });
    }
    if (/FROM accounts WHERE entity_id/.test(sql)) {
      const codigos = params[1] as string[];
      return Promise.resolve({ rows: codigos.map((code) => ({ id: idDe(code), code })) });
    }
    throw new Error(`Consulta no esperada: ${sql}`);
  });
}

// MNE-001-742: 1,000.00 + 160.00 = 1,160.00. Off Mexican books no payment releases VAT, so none is parked.
describe('an entity that does not keep Mexican books parks no VAT', () => {
  const planOf = (xml: string) => planearAsiento({
    entityId: ENTIDAD, entityRfc: RFC_RECEPTOR, xml, renglones: RENGLONES, referencia: 'BILL',
    vendorExists: true, periodOpen: true, satStatus: 'vigente', cashBasisVat: false,
  });

  it.each([['PUE', XML_PUE], ['PPD', XML_PPD]])('%s: the 160.00 go to the creditable role (1130), and the line says why', async (_method, xml) => {
    const plan = await planOf(xml);
    expect(plan.clasificacion.verdict).toBe('ready');
    expect(lineaDe(plan, idDe('1130'))?.debit_amount).toBe('160.0000');
    expect(lineaDe(plan, idDe('1130'))?.description).toMatch(/off the Mexican cash basis/);
    expect(lineaDe(plan, idDe('1135'))).toBeUndefined();
    expect(lineaDe(plan, idDe('2110'))?.credit_amount).toBe('1160.0000');
    expect(plan.clasificacion.lines.map((l) => l.role)).toEqual(['gasto', 'iva_acreditable', 'cxp']);
  });

  it('on a chart with no role for parked VAT the plan is postable: the role is never asked for', async () => {
    withoutRole('iva_pendiente_acreditar');
    const plan = await planOf(XML_PPD);
    expect(plan.clasificacion.missingRoles).toEqual([]);
    expect(planContabilizable(plan)).toMatchObject({ ok: true });
  });
});

// MNE-001-1056: an entity whose purchase tax is cost (of the United States) recovers no VAT. The
// 160.00 of the cleaning bill (1,000.00 + 160.00) joins the expense line, which opens by concept with
// each concept's own VAT: 600.00 carrying all 160.00 and 400.00 carrying none is 760.00 and 400.00;
// with no VAT stated by concept it rides on the amounts, 96.00 and 64.00 (696.00 and 464.00).
describe('an entity whose purchase tax is cost puts the VAT of a received CFDI into its lines', () => {
  const planOf = (xml: string, lines: Parameters<typeof planearAsiento>[0]['renglones'] = RENGLONES) => planearAsiento({
    entityId: ENTIDAD, entityRfc: RFC_RECEPTOR, xml, renglones: lines, referencia: 'BILL',
    vendorExists: true, periodOpen: true, satStatus: 'vigente', cashBasisVat: false, purchaseTaxIsCost: true,
  });

  it.each([['PUE', XML_PUE], ['PPD', XML_PPD]])('%s: DR the coded line 1,160.00 · CR 2110 1,160.00, and no VAT role is asked for', async (_method, xml) => {
    withoutRole('iva_acreditable', 'iva_pendiente_acreditar');
    const plan = await planOf(xml);
    expect(plan.clasificacion.lines.map((l) => l.role)).toEqual(['gasto', 'cxp']);
    expect(plan.clasificacion.lines[0]).toMatchObject({ debit: 1160, vatInCost: '160.00' });
    expect(plan.lineas.map((l) => `${l.account_id} ${l.debit_amount ?? '-'}/${l.credit_amount ?? '-'}`)).toEqual([
      'cuenta-gasto-limpieza 1160.0000/-', 'cuenta-2110 -/1160.0000',
    ]);
    expect(planContabilizable(plan)).toMatchObject({ ok: true });
  });

  it('two concepts open with their own VAT: 760.00 and 400.00, not 696.00 and 464.00', async () => {
    const plan = await planOf(XML_PUE, [
      { line_number: 1, descripcion: 'Taxed', importe: 600, vat: 160, account_id: 'cuenta-a' },
      { line_number: 2, descripcion: 'Not subject', importe: 400, vat: 0, account_id: 'cuenta-b' },
    ]);
    expect(plan.desglose).toBe('abierta');
    expect(plan.lineas.filter((l) => l.expense).map((l) => `${l.account_id} ${l.debit_amount}`)).toEqual(['cuenta-a 760.0000', 'cuenta-b 400.0000']);
  });

  it('with no VAT stated by concept the VAT rides on the amounts: 696.00 and 464.00', async () => {
    const plan = await planOf(XML_PUE, [
      { line_number: 1, descripcion: 'One', importe: 600, account_id: 'cuenta-a' },
      { line_number: 2, descripcion: 'Two', importe: 400, account_id: 'cuenta-b' },
    ]);
    expect(plan.lineas.filter((l) => l.expense).map((l) => `${l.account_id} ${l.debit_amount}`)).toEqual(['cuenta-a 696.0000', 'cuenta-b 464.0000']);
  });

  it('without the option the same entity is planned as before: the 160.00 go to 1130', async () => {
    const plan = await planearAsiento({
      entityId: ENTIDAD, entityRfc: RFC_RECEPTOR, xml: XML_PUE, renglones: RENGLONES, referencia: 'BILL',
      vendorExists: true, periodOpen: true, satStatus: 'vigente', cashBasisVat: false,
    });
    expect(plan.clasificacion.lines.map((l) => l.role)).toEqual(['gasto', 'iva_acreditable', 'cxp']);
    expect(plan.clasificacion.lines[0].vatInCost).toBeUndefined();
  });
});

// MNE-001-759: the mirror on a sale, 8,000.00 + 1,280.00 = 9,280.00 PPD. Off Mexican books no collection moves its VAT.
describe('an entity that does not keep Mexican books parks no VAT on a sale', () => {
  const SALE = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'cfdi', 'factura-consultoria-2001.xml'), 'utf-8');
  const planOf = () => planearAsiento({
    entityId: ENTIDAD, entityRfc: 'SIN060101AB1', xml: SALE, referencia: 'INV', periodOpen: true, satStatus: 'vigente',
    renglones: [{ line_number: 1, descripcion: 'Consulting', importe: 8000 }], cashBasisVat: false,
  });

  it('PPD: the 1,280.00 go to the due role (2120), and the line says why', async () => {
    const plan = await planOf();
    expect(plan.clasificacion.verdict).toBe('ready');
    expect(lineaDe(plan, idDe('2120'))?.credit_amount).toBe('1280.0000');
    expect(lineaDe(plan, idDe('2120'))?.description).toMatch(/off the Mexican cash basis/);
    expect(lineaDe(plan, idDe('2125'))).toBeUndefined();
    expect(plan.clasificacion.lines.map((l) => l.role)).toEqual(['cxc', 'ingreso', 'iva_trasladado']);
  });

  it('on a chart with no role for parked VAT the plan is postable: the role is never asked for', async () => {
    withoutRole('iva_trasladado_no_cobrado');
    const plan = await planOf();
    expect(plan.clasificacion.missingRoles).toEqual([]);
    expect(planContabilizable(plan)).toMatchObject({ ok: true });
  });
});

describe('un plan incompleto no se contabiliza', () => {
  it('si a la entidad le falta la cuenta de un rol, se dice cuál y no se postea', async () => {
    withoutRole('iva_pendiente_acreditar');

    const plan = await planearAsiento({
      entityId: ENTIDAD, entityRfc: RFC_RECEPTOR, xml: XML_PPD,
      renglones: RENGLONES, referencia: 'BILL', vendorExists: true, periodOpen: true, satStatus: 'vigente',
    });

    const veredicto = planContabilizable(plan);
    expect(veredicto.ok).toBe(false);
    expect(veredicto.motivo).toMatch(/iva_pendiente_acreditar/);
  });

  it('un CFDI ajeno —ni emitido ni recibido por la entidad— no genera asiento', async () => {
    const plan = await planearAsiento({
      entityId: ENTIDAD, entityRfc: 'AAA010101AAA', xml: XML_PUE,
      renglones: RENGLONES, referencia: 'BILL', vendorExists: true, periodOpen: true, satStatus: 'vigente',
    });
    expect(plan.lineas).toEqual([]);
    expect(planContabilizable(plan).ok).toBe(false);
  });
});

// MNE-001-454: the revenue line of an issued sale opens by concept, so a
// person's coding of each line reaches the entry. Only with `revenueLines`.
describe('the revenue line of an issued sale opens by concept', () => {
  const ISSUER_RFC = 'SIN060101AB1';
  const SALE = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'cfdi', 'factura-consultoria-2001.xml'), 'utf-8');
  const CONCEPT = 'Consultoria en procesos administrativos agosto 2026';
  // Two concepts with their own discounts: 5,000.00 − 300.00 and 3,000.00 − 200.00.
  const SALE_TWO = SALE.replace('SubTotal="8000.00" Total="9280.00"', 'SubTotal="8000.00" Descuento="500.00" Total="8700.00"')
    .replace(/<cfdi:Concepto [^>]*\/>/, (c) =>
      c.replace('ValorUnitario="8000.00" Importe="8000.00"', 'ValorUnitario="5000.00" Importe="5000.00" Descuento="300.00"') +
      c.replace('ValorUnitario="8000.00" Importe="8000.00"', 'ValorUnitario="3000.00" Importe="3000.00" Descuento="200.00"'))
    .replace('TotalImpuestosTrasladados="1280.00"', 'TotalImpuestosTrasladados="1200.00"')
    .replace('Base="8000.00"', 'Base="7500.00"')
    .replace('Importe="1280.00"', 'Importe="1200.00"');
  const one = (extra: object = {}) => [{ line_number: 1, descripcion: CONCEPT, importe: 8000, ...extra }];
  const two = (secondDiscount: number) => [
    { line_number: 1, descripcion: 'First', importe: 5000, discount: 300, account_id: 'acct-4300' },
    { line_number: 2, descripcion: 'Second', importe: 3000, discount: secondDiscount, account_id: 'acct-4400' },
  ];
  const plan = (xml: string, docLines: Parameters<typeof planearAsiento>[0]['renglones'], revenueLines?: object) =>
    planearAsiento({
      entityId: ENTIDAD, entityRfc: ISSUER_RFC, xml, renglones: docLines, referencia: 'INV',
      periodOpen: true, satStatus: 'vigente', ...(revenueLines ? { revenueLines } : {}),
    });
  const credits = (p: Awaited<ReturnType<typeof planearAsiento>>) =>
    p.lineas.filter((l) => l.credit_amount !== null).map((l) => [l.account_id, l.credit_amount]);

  it('without the option: one credit of the whole revenue to the role account, as before', async () => {
    const p = await plan(SALE, one({ account_id: 'acct-4300' }));
    expect(credits(p)).toEqual([[idDe('4100'), '8000.0000'], [idDe('2125'), '1280.0000']]);
    expect(p.revenueLinesMismatch).toBeUndefined();
  });

  it('with the option and nothing coded: the credit goes to the role account with the concept description', async () => {
    const p = await plan(SALE, one(), {});
    expect(lineaDe(p, idDe('1120'))?.debit_amount).toBe('9280.0000');
    expect(credits(p)).toEqual([[idDe('4100'), '8000.0000'], [idDe('2125'), '1280.0000']]);
    expect(lineaDe(p, idDe('4100'))?.description).toBe(CONCEPT);
    expect(planContabilizable(p).ok).toBe(true);
  });

  it.each([
    ['a coded line wins over the account passed', { account_id: 'acct-4300' }, { callerAccountId: 'acct-4200' }, 'acct-4300'],
    ['the account passed wins over the stored one', {}, { callerAccountId: 'acct-4300', storedDefaultAccountId: 'acct-4200' }, 'acct-4300'],
    ['the stored account wins over the role', {}, { storedDefaultAccountId: 'acct-4200' }, 'acct-4200'],
    ['a suggestion is never read', { suggested_account_id: idDe('6100') }, {}, idDe('4100')],
  ])('precedence: %s', async (_name, line, option, expected) => {
    const p = await plan(SALE, one(line), option);
    expect(credits(p)[0]).toEqual([expected, '8000.0000']);
  });

  it('two concepts with discounts: one credit each, net of its own discount, to its own account', async () => {
    const p = await plan(SALE_TWO, two(200), {});
    expect(lineaDe(p, idDe('1120'))?.debit_amount).toBe('8700.0000');
    expect(credits(p)).toEqual([['acct-4300', '4700.0000'], ['acct-4400', '2800.0000'], [idDe('2125'), '1200.0000']]);
    expect(planContabilizable(p).ok).toBe(true);
  });

  it('nets that do not add up to the revenue of the CFDI: not opened, and the plan says so', async () => {
    const p = await plan(SALE_TWO, two(300), {});
    expect(credits(p)).toEqual([[idDe('4100'), '7500.0000'], [idDe('2125'), '1200.0000']]);
    expect(p.revenueLinesMismatch).toEqual({ linesTotal: '7400.00', revenueTotal: '7500.00' });
    expect(p.avisos.join(' ')).toMatch(/7400\.00.*7500\.00/);
  });

  it('nets one cent short: opened, and the last credit carries the cent', async () => {
    const p = await plan(SALE_TWO, two(200.01), {});
    expect(credits(p)).toEqual([['acct-4300', '4700.0000'], ['acct-4400', '2800.0000'], [idDe('2125'), '1200.0000']]);
    expect(p.revenueLinesMismatch).toBeUndefined();
    expect(planContabilizable(p).ok).toBe(true);
    expect(p.avisos.join(' ')).toMatch(/line 2.*0\.01/);
  });

  it('a received CFDI with the option present: the expense side is untouched', async () => {
    const base = {
      entityId: ENTIDAD, entityRfc: RFC_RECEPTOR, xml: XML_PUE, renglones: RENGLONES, referencia: 'BILL',
      vendorExists: true, periodOpen: true, satStatus: 'vigente' as const,
    };
    expect(await planearAsiento({ ...base, revenueLines: { callerAccountId: 'acct-4200' } })).toEqual(await planearAsiento(base));
  });
});

describe('singleExpenseRole · the account a line nobody coded may take (MNE-001-553)', () => {
  const line = (role: string, accountCode: string | null) =>
    ({ role, accountCode, accountName: null, debit: 100, credit: null, description: role }) as never;

  it('one expense role with its account: that account, whatever else the entry carries', () => {
    expect(singleExpenseRole([line('gasto', '6100'), line('iva_pendiente_acreditar', '1135'), line('cxp', '2110')]))
      .toEqual({ role: 'gasto', accountCode: '6100' });
  });

  it('no expense line, two expense roles, or a role with no account: none, and it says why', () => {
    const why = (r: ReturnType<typeof singleExpenseRole>): string => ('why' in r ? r.why : `chose ${r.accountCode}`);
    expect(why(singleExpenseRole([line('cxp', '2110')]))).toContain('no expense line');
    expect(why(singleExpenseRole([line('gasto', '6100'), line('activo_fijo', '1210')]))).toContain('gasto, activo_fijo');
    expect(why(singleExpenseRole([line('gasto', null)]))).toContain('role gasto has no account');
  });
});

describe('MNE-001-1001 · an answer that moves the expense to an asset takes its expense-coded lines to the role', () => {
  /** The cleaning CFDI (1,000.00 + 160.00) held on gasto_vs_activo at a threshold of 1,000.00, and answered. */
  const answered = (answer: string, lines: Array<Record<string, unknown>>) =>
    planearAsiento({
      entityId: ENTIDAD, entityRfc: RFC_RECEPTOR, xml: XML_PUE, renglones: lines as never, referencia: 'BILL',
      vendorExists: true, periodOpen: true, satStatus: 'vigente', answers: { gasto_vs_activo: answer },
      thresholds: { capitalizationThreshold: 1000, restaurantPolicy: 'split_85', iepsTreatment: 'costo', inventoryPolicy: 'perpetuos' },
    });
  const EXPENSE = new Set(['cuenta-6100', 'cuenta-6120']);

  beforeEach(() => {
    consultaFalsa.mockImplementation((sql: string, params: unknown[]) => {
      if (/FROM account_roles/.test(sql)) {
        return Promise.resolve({
          rows: [...ROLES, ['activo_fijo', '1210', 'Mobiliario y Equipo'], ['inventario', '1140', 'Inventarios']]
            .map(([role, code, name]) => ({ role, code, name })),
        });
      }
      if (/FROM accounts WHERE entity_id/.test(sql)) {
        return Promise.resolve({ rows: (params[1] as string[]).map((code) => ({ id: idDe(code), code })) });
      }
      if (/account_type = 'expense'/.test(sql)) {
        return Promise.resolve({ rows: (params[1] as string[]).filter((id) => EXPENSE.has(id)).map((id) => ({ id })) });
      }
      if (/account_subtype = 'fixed_asset'/.test(sql)) {
        return Promise.resolve({ rows: (params[1] as string[]).filter((id) => id === 'cuenta-1220').map((id) => ({ id })) });
      }
      throw new Error(`Consulta no esperada: ${sql}`);
    });
  });

  it('«activo_fijo»: two lines coded to expense accounts both debit 1210, each with its description and cost center', async () => {
    const plan = await answered('activo_fijo', [
      { line_number: 1, descripcion: 'Escritorio', importe: 600, account_id: 'cuenta-6100', cost_center_id: 'cc-1' },
      { line_number: 2, descripcion: 'Silla', importe: 400, account_id: 'cuenta-6120' },
    ]);
    expect(plan.clasificacion.verdict).toBe('ready');
    expect(plan.lineas.filter((l) => l.debit_amount !== null && l.account_id === idDe('1210'))).toEqual([
      { account_id: idDe('1210'), debit_amount: '600.0000', credit_amount: null, description: 'Escritorio', cost_center_id: 'cc-1', expense: true },
      { account_id: idDe('1210'), debit_amount: '400.0000', credit_amount: null, description: 'Silla', expense: true },
    ]);
    expect(plan.openedOffRoleAccount).toEqual({});
    expect(plan.movedToRoleAccount).toEqual([
      { line_number: 1, account_id: idDe('1210') }, { line_number: 2, account_id: idDe('1210') },
    ]);
    expect(planContabilizable(plan).ok).toBe(true);
  });

  it('a line coded to an account that is not an expense keeps it, and the plan names the role it misses', async () => {
    const plan = await answered('inventario', [
      { line_number: 1, descripcion: 'Mercancía', importe: 700, account_id: 'cuenta-6100' },
      { line_number: 2, descripcion: 'Equipo', importe: 300, account_id: 'cuenta-1220' },
    ]);
    expect(plan.lineas.filter((l) => l.expense).map((l) => `${l.account_id} ${l.debit_amount}`)).toEqual([
      'cuenta-1140 700.0000', 'cuenta-1220 300.0000',
    ]);
    expect(plan.openedOffRoleAccount).toEqual({ inventario: '1140' });
    expect(plan.movedToRoleAccount).toEqual([{ line_number: 1, account_id: idDe('1140') }]);
  });

  it('MNE-001-1191 · under «activo_fijo» another fixed-asset account keeps its line and holds nothing; one that is not holds', async () => {
    const plan = await answered('activo_fijo', [
      { line_number: 1, descripcion: 'Laptop', importe: 700, account_id: 'cuenta-1220' },
      { line_number: 2, descripcion: 'Escritorio', importe: 300, account_id: 'cuenta-6100' },
    ]);
    expect(plan.lineas.filter((l) => l.expense).map((l) => `${l.account_id} ${l.debit_amount}`)).toEqual([
      'cuenta-1220 700.0000', 'cuenta-1210 300.0000',
    ]);
    expect(plan.openedOffRoleAccount).toEqual({});
    expect(plan.movedToRoleAccount).toEqual([{ line_number: 2, account_id: idDe('1210') }]);

    const other = await answered('activo_fijo', [
      { line_number: 1, descripcion: 'Laptop', importe: 700, account_id: 'cuenta-1220' },
      { line_number: 2, descripcion: 'Mercancía', importe: 300, account_id: 'cuenta-1140' },
    ]);
    expect(other.openedOffRoleAccount).toEqual({ activo_fijo: '1210' });
  });

  it('MNE-001-1191 · an expense posted whole moves every line coded elsewhere to the account it posted on', async () => {
    // 1,050.00 of concepts against 1,000.00 of expense: one line on the role's account.
    const lines = [
      { line_number: 1, descripcion: 'Silla', importe: 650, account_id: 'cuenta-6120' },
      { line_number: 2, descripcion: 'Mesa', importe: 400, account_id: 'cuenta-1210' },
    ];
    const plan = await answered('activo_fijo', lines);
    expect(plan.desglose).toBe('generica');
    expect(plan.movedToRoleAccount).toEqual([{ line_number: 1, account_id: idDe('1210') }]);
    expect((await answered('gasto', lines)).movedToRoleAccount).toEqual([
      { line_number: 1, account_id: idDe('6100') }, { line_number: 2, account_id: idDe('6100') },
    ]);
  });

  it('«gasto» moves nothing and asks no account its type', async () => {
    const plan = await answered('gasto', [{ line_number: 1, descripcion: 'Servicio', importe: 1000, account_id: 'cuenta-6120' }]);
    expect(plan.lineas.find((l) => l.expense)?.account_id).toBe('cuenta-6120');
    expect(plan.movedToRoleAccount).toEqual([]);
    expect(consultaFalsa.mock.calls.some(([sql]) => /account_type/.test(sql as string))).toBe(false);
  });
});

describe('MNE-001-494 · under costo each concept carries its own IEPS, so the expense opens by line', () => {
  /** Two concepts: 1,000.00 with IEPS 80.00 (8 %), 500.00 with none; VAT 16 % of 1,580.00. */
  const XML_IEPS = XML_PUE
    .replace('SubTotal="1000.00" Total="1160.00"', 'SubTotal="1500.00" Total="1832.80"')
    .replace(
      /<cfdi:Conceptos>[\s\S]*<\/cfdi:Conceptos>/,
      '<cfdi:Conceptos>' +
        '<cfdi:Concepto ClaveProdServ="50202306" ClaveUnidad="H87" Descripcion="Refrescos" Cantidad="1" ValorUnitario="1000.00" Importe="1000.00" ObjetoImp="02">' +
        '<cfdi:Impuestos><cfdi:Traslados>' +
        '<cfdi:Traslado Base="1000.00" Impuesto="003" TipoFactor="Tasa" TasaOCuota="0.080000" Importe="80.00"/>' +
        '<cfdi:Traslado Base="1080.00" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.160000" Importe="172.80"/>' +
        '</cfdi:Traslados></cfdi:Impuestos></cfdi:Concepto>' +
        '<cfdi:Concepto ClaveProdServ="76111500" ClaveUnidad="E48" Descripcion="Limpieza" Cantidad="1" ValorUnitario="500.00" Importe="500.00" ObjetoImp="02">' +
        '<cfdi:Impuestos><cfdi:Traslados>' +
        '<cfdi:Traslado Base="500.00" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.160000" Importe="80.00"/>' +
        '</cfdi:Traslados></cfdi:Impuestos></cfdi:Concepto>' +
        '</cfdi:Conceptos>'
    )
    .replace(
      /<cfdi:Impuestos TotalImpuestosTrasladados="160.00">[\s\S]*?<\/cfdi:Impuestos>/,
      '<cfdi:Impuestos TotalImpuestosTrasladados="332.80"><cfdi:Traslados>' +
        '<cfdi:Traslado Base="1000.00" Impuesto="003" TipoFactor="Tasa" TasaOCuota="0.080000" Importe="80.00"/>' +
        '<cfdi:Traslado Base="1580.00" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.160000" Importe="252.80"/>' +
        '</cfdi:Traslados></cfdi:Impuestos>'
    );
  const LINES = [
    { line_number: 1, descripcion: 'Refrescos', importe: 1000, ieps: 80, account_id: 'cuenta-5010' },
    { line_number: 2, descripcion: 'Limpieza', importe: 500, ieps: 0, account_id: 'cuenta-6120' },
  ];
  const planOf = (lines: typeof LINES | Array<Omit<(typeof LINES)[number], 'ieps'>>, answers: Record<string, string> = {}) =>
    planearAsiento({
      entityId: ENTIDAD, entityRfc: RFC_RECEPTOR, xml: XML_IEPS, renglones: lines, referencia: 'BILL-IEPS',
      vendorExists: true, periodOpen: true, satStatus: 'vigente', answers,
    });
  const expenseLines = (plan: Awaited<ReturnType<typeof planOf>>) =>
    plan.lineas.filter((l) => l.expense).map((l) => `${l.account_id} ${l.debit_amount}`);

  beforeEach(() => {
    consultaFalsa.mockImplementation((sql: string, params: unknown[]) => {
      if (/FROM account_roles/.test(sql)) {
        return Promise.resolve({
          rows: [...ROLES, ['ieps_acreditable', '1165', 'IEPS Acreditable'], ['ieps_pendiente_acreditar', '1166', 'IEPS Pendiente de Acreditar']].map(([role, code, name]) => ({ role, code, name })),
        });
      }
      if (/FROM accounts WHERE entity_id/.test(sql)) {
        return Promise.resolve({ rows: (params[1] as string[]).map((code) => ({ id: idDe(code), code })) });
      }
      throw new Error(`Consulta no esperada: ${sql}`);
    });
  });

  for (const [label, answers] of [['no answer', {}], ['costo', { ieps_acreditable: 'costo' }]] as const) {
    it(`${label}: the concept with IEPS carries its 80.00, the other none; the split stays open and no line hits 1165 or 1166`, async () => {
      const plan = await planOf(LINES, answers);
      expect(plan.desglose).toBe('abierta');
      expect(expenseLines(plan)).toEqual(['cuenta-5010 1080.0000', 'cuenta-6120 500.0000']);
      expect(lineaDe(plan, idDe('1165'))).toBeUndefined();
      expect(lineaDe(plan, idDe('1166'))).toBeUndefined();
      expect(lineaDe(plan, idDe('1135'))?.debit_amount).toBe('252.8000');
      expect(planContabilizable(plan).ok).toBe(true);
    });
  }

  it('lines that state no IEPS share it by their amount', async () => {
    const plan = await planOf(LINES.map(({ ieps: _ieps, ...line }) => line));
    expect(plan.desglose).toBe('abierta');
    expect(expenseLines(plan)).toEqual(['cuenta-5010 1053.3300', 'cuenta-6120 526.6700']);
    expect(planContabilizable(plan).ok).toBe(true);
  });

  it('acreditable: each concept keeps its amount and the 80.00 waits on the pending IEPS role alone', async () => {
    const plan = await planOf(LINES, { ieps_acreditable: 'acreditable' });
    expect(plan.desglose).toBe('abierta');
    expect(expenseLines(plan)).toEqual(['cuenta-5010 1000.0000', 'cuenta-6120 500.0000']);
    expect(lineaDe(plan, idDe('1166'))?.debit_amount).toBe('80.0000');
    expect(lineaDe(plan, idDe('1165'))).toBeUndefined();
    expect(planContabilizable(plan).ok).toBe(true);
  });
});
