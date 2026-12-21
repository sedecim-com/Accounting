import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { XMLParser } from 'fast-xml-parser';

import { query, closeDatabase, enterTenant } from '../../src/database/connection.js';
import { crearInquilino, fechaEnPeriodo, type Fixture } from './helpers/tenant-fixture.js';
import { createJournalEntry, drainAttestations } from '../../src/services/accounting/posting.js';
import { seedPolicies, getPolicy } from '../../src/services/policy/policy-service.js';
import { JournalEntryType } from '../../src/types/index.js';
import { generarCatalogoCuentas } from '../../src/services/sat/anexo24/index.js';
import { generarBalanza } from '../../src/services/sat/anexo24/balanza-service.js';
import { generarAuxiliar } from '../../src/services/sat/anexo24/polizas-service.js';

// ============================================================
// #1514 · THE MINIMUM LEVELS OF THE ANEXO 24 FILE CUENTAS DE MAYOR, NOT RUBROS
//
// RMF 2026 rule 2.8.1.5 fr. I sends the catalogue «al menos a nivel de cuenta
// de mayor y subcuenta a primer nivel» and says rubros such as activo or
// activo a corto plazo are not cuentas de mayor; fr. II asks the same floor of
// the trial balance; Anexo 24 apartado E names the auxiliary of the cuenta de
// mayor and first-level subaccount. `hasta_nivel_2` cut at depth 2, and on
// the seeded chart depth 1 and 2 are 1000 Activo and 1100 Activo Circulante:
// the minimum filed rubro headers only.
//
// The entity here answered the panel BEFORE the change, with the retired
// `hasta_nivel_2`, written straight into its row. It must read the new
// option, and its files must declare 1110 Caja y Bancos and 1120 Cuentas por
// Cobrar with their first subaccounts, and roll the third level up.
//
// Hand figures (MXN), the seeded chart plus three accounts:
//   1111 Banco Nacional - MXN  ← 111101 Cuenta 0001 (third level under 1110)
//   1120 Cuentas por Cobrar    ← 1121 Clientes nacionales ← 112101 Cliente A
//   January:  Dr 112101 1,160.00 / Cr 4100 1,160.00   (a sale on credit)
//             Dr 111101   500.00 / Cr 112101 500.00   (part collected)
//   February: Dr 111101   300.00 / Cr 112101 300.00   (more collected)
//             Dr 1112     200.00 / Cr 4100   200.00   (a sale in dollars' bank)
// February trial balance at the minimum:
//   1110  SaldoIni 500.00  Debe 500.00  Haber   0.00  SaldoFin 1000.00
//   1111  SaldoIni 500.00  Debe 300.00  Haber   0.00  SaldoFin  800.00
//   1112  SaldoIni   0.00  Debe 200.00  Haber   0.00  SaldoFin  200.00
//   1120  SaldoIni 660.00  Debe   0.00  Haber 300.00  SaldoFin  360.00
//   1121  SaldoIni 660.00  Debe   0.00  Haber 300.00  SaldoFin  360.00
//   111101 and 112101 are not declared: their figures are in 1111 and 1121.
// ============================================================

let fx: Fixture;

function rows(xml: string, node: 'Ctas' | 'Cuenta'): Record<string, string>[] {
  const p = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '',
    removeNSPrefix: true,
    parseAttributeValue: false,
    parseTagValue: false,
    isArray: (n) => n === node || n === 'DetalleAux',
  });
  const doc = p.parse(xml) as Record<string, Record<string, unknown>>;
  const root = doc['Catalogo'] ?? doc['Balanza'] ?? doc['AuxiliarCtas'];
  return (root?.[node] as Record<string, string>[] | undefined) ?? [];
}

function row(xml: string, accountCode: string): Record<string, string> | undefined {
  return rows(xml, 'Ctas').find((r) => r.NumCta === accountCode);
}

async function subaccount(code: string, name: string, parent: string): Promise<string> {
  const r = await query<{ id: string }>(
    `INSERT INTO accounts (code, name, account_type, account_subtype, fs_category, normal_balance,
                           entity_id, parent_id, created_by)
     VALUES ($1, $2, 'asset', 'current_asset', 'current_assets', 'debit', $3, $4, $5)
     RETURNING id`,
    [code, name, fx.entityId, fx.cuentas[parent], fx.userId]
  );
  fx.cuentas[code] = r.rows[0].id;
  return r.rows[0].id;
}

async function entry(month: number, label: string, debit: string, credit: string, amount: string) {
  await createJournalEntry(
    fx.entityId,
    fechaEnPeriodo(month, 10),
    JournalEntryType.STANDARD,
    label,
    [
      { account_id: fx.cuentas[debit], debit_amount: amount, credit_amount: null, description: label },
      { account_id: fx.cuentas[credit], debit_amount: null, credit_amount: amount, description: label },
    ],
    fx.userId,
    { autoPost: true }
  );
}

beforeAll(async () => {
  fx = await crearInquilino('issue-1514-minimum-levels');
  await seedPolicies({ tenantId: fx.tenantId });
  // The answer as it was stored before the option was retired.
  await query(
    `UPDATE policy_decisions SET status = 'resolved', resolved_value = 'hasta_nivel_2', resolved_at = NOW()
      WHERE tenant_id = $1 AND key = 'anexo24_niveles_a_presentar'`,
    [fx.tenantId]
  );

  await subaccount('111101', 'Banco Nacional - MXN cuenta 0001', '1111');
  await subaccount('1121', 'Clientes nacionales', '1120');
  await subaccount('112101', 'Cliente A', '1121');

  // Every account carries its grouping code, or the default policy blocks.
  // The two rubro headers carry the SAT's own rubro concepts.
  await query(`UPDATE accounts SET codigo_agrupador_sat = '102.01' WHERE entity_id = $1`, [fx.entityId]);
  await query(`UPDATE accounts SET codigo_agrupador_sat = '105.01' WHERE entity_id = $1 AND code LIKE '112%'`, [
    fx.entityId,
  ]);
  await query(`UPDATE accounts SET codigo_agrupador_sat = '100' WHERE entity_id = $1 AND code = '1000'`, [fx.entityId]);
  await query(`UPDATE accounts SET codigo_agrupador_sat = '100.01' WHERE entity_id = $1 AND code = '1100'`, [
    fx.entityId,
  ]);

  await entry(1, 'Venta a crédito de enero', '112101', '4100', '1160.0000');
  await entry(1, 'Cobro parcial de enero', '111101', '112101', '500.0000');
  await entry(2, 'Cobro de febrero', '111101', '112101', '300.0000');
  await entry(2, 'Venta de febrero', '1112', '4100', '200.0000');
}, 120_000);

afterAll(async () => {
  await drainAttestations(3000);
  await closeDatabase();
});

describe('the retired hasta_nivel_2 reads as the legal minimum', () => {
  it('an entity that had stored hasta_nivel_2 reads hasta_subcuenta_primer_nivel', async () => {
    const p = await getPolicy({ tenantId: fx.tenantId, entityId: fx.entityId }, 'anexo24_niveles_a_presentar');
    expect(p.value).toBe('hasta_subcuenta_primer_nivel');
    expect(p.defined).toBe(true);
  });
});

describe('catalog generate at the minimum declares the cuentas de mayor and their first subaccounts', () => {
  it('1110 and 1120 with 1111, 1112 and 1121; the third level is left out, not the second', async () => {
    enterTenant(fx.tenantId);
    const cat = await generarCatalogoCuentas(
      { tenantId: fx.tenantId, entityId: fx.entityId },
      { entityId: fx.entityId, anio: 2026, mes: 2, userId: fx.userId }
    );
    expect(cat.puedeEntregarse, JSON.stringify(cat.hallazgos)).toBe(true);
    const declared = rows(cat.xml as string, 'Ctas').map((r) => r.NumCta);
    expect(declared).toEqual(expect.arrayContaining(['1110', '1111', '1112', '1120', '1121', '4100']));
    expect(declared).not.toContain('111101');
    expect(declared).not.toContain('112101');
    // Not a file of rubro headers: the cuentas de mayor are in it, and they
    // outnumber the headers.
    const headers = ['1000', '1100', '1200', '1300', '2000', '2100', '2201', '3000', '4000', '5000', '6000'];
    expect(declared.filter((c) => !headers.includes(c)).length).toBeGreaterThan(headers.length);
    expect(row(cat.xml as string, '1111')).toMatchObject({ SubCtaDe: '1110', Nivel: '4' });
    expect(row(cat.xml as string, '1121')).toMatchObject({ SubCtaDe: '1120', Nivel: '4' });
    expect(cat.omitidas.map((o) => [o.code, o.motivo]).sort()).toEqual([
      ['111101', 'fuera_del_alcance_de_niveles'],
      ['112101', 'fuera_del_alcance_de_niveles'],
    ]);
  }, 120_000);
});

describe('the trial balance at the minimum carries the figures of the rolled-up levels', () => {
  it('February: 1110 500 + 500 = 1,000.00; 1111 800.00; 1120 and 1121 660 − 300 = 360.00', async () => {
    enterTenant(fx.tenantId);
    const b = await generarBalanza(fx.entityId, { periodo: fx.periodos[2], generadoPor: fx.userId });
    expect(b.meta.criterio_niveles).toBe('hasta_subcuenta_primer_nivel');
    const figures = (c: string) => {
      const r = row(b.xml, c);
      return r && [r.SaldoIni, r.Debe, r.Haber, r.SaldoFin];
    };
    expect(figures('1110')).toEqual(['500.00', '500.00', '0.00', '1000.00']);
    expect(figures('1111')).toEqual(['500.00', '300.00', '0.00', '800.00']);
    expect(figures('1112')).toEqual(['0.00', '200.00', '0.00', '200.00']);
    expect(figures('1120')).toEqual(['660.00', '0.00', '300.00', '360.00']);
    expect(figures('1121')).toEqual(['660.00', '0.00', '300.00', '360.00']);
    expect(row(b.xml, '111101')).toBeUndefined();
    expect(row(b.xml, '112101')).toBeUndefined();
  }, 120_000);
});

describe('the accounts auxiliary at the minimum files the same accounts', () => {
  it('the movements of 111101 and 112101 go to 1111 and 1121, with their balances', async () => {
    enterTenant(fx.tenantId);
    const a = await generarAuxiliar(fx.entityId, 'accounts', {
      periodo: '2026-02',
      solicitud: { tipo: 'AF', numOrden: 'ABC1234567/26' },
      generadoPor: fx.userId,
    });
    const accounts = rows(a.xml, 'Cuenta');
    expect(accounts.map((c) => c.NumCta)).toEqual(['1111', '1112', '1121', '4100']);
    const c1111 = accounts.find((c) => c.NumCta === '1111');
    expect([c1111?.SaldoIni, c1111?.SaldoFin]).toEqual(['500.00', '800.00']);
    const c1121 = accounts.find((c) => c.NumCta === '1121');
    expect([c1121?.SaldoIni, c1121?.SaldoFin]).toEqual(['660.00', '360.00']);
  }, 120_000);
});
