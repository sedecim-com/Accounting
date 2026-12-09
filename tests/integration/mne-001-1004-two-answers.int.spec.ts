import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { query, closeDatabase, withTransaction } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { vatNotCredited } from '../../src/services/accounting/iva-cash-basis.js';
import { resolvePolicy, seedPolicies } from '../../src/services/policy/policy-service.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { answerHeldDecision } from '../../src/services/xml-ingestion/decision-answers.js';
import { getClassificationTrail } from '../../src/services/xml-ingestion/cfdi-query-service.js';

// ============================================================
// MNE-001-1004 (#1073) · A CFDI WITH TWO ANSWERED DECISIONS FOLLOWS BOTH, OR
// WAITS NAMING THE COMBINATION.
//
// Measured before, on 7dfd7065 (MNE-001-1001): a received CFDI of 25,000.00 +
// 4,000.00 = 29,000.00 PUE paid in cash is held on `gasto_vs_activo` and on
// `efectivo_no_deducible`. A person answers both with `bill inbox answer`, and
// `bill inbox run` still refuses it with `answer_not_followed`: the classifier
// took the first answer only. Answered `gasto` + `no_deducible`, the entry it
// built credited the IVA of an expense answered non-deductible.
//
// Now the entry follows every answer. An asset or an inventory answered
// non-deductible posts by the firm's panel key `capitalized_purchase_not_deductible`;
// under its default, `hold`, it waits and names the key. Synthetic data only.
// ============================================================

const service = new PreRegistrationService();
const GOLDEN = fs.readFileSync(path.resolve(__dirname, '../golden/cfdi/pue-recibido.xml'), 'utf-8');

/** The golden received cleaning service at 25,000.00 + 4,000.00 = 29,000.00, paid in cash (FormaPago 01). */
function largeInCash(): string {
  return GOLDEN.replace('FormaPago="03"', 'FormaPago="01"')
    .replace('SubTotal="3500.00" Total="4060.00"', 'SubTotal="25000.00" Total="29000.00"')
    .replace('ValorUnitario="3500.00" Importe="3500.00"', 'ValorUnitario="25000.00" Importe="25000.00"')
    .replace('TotalImpuestosTrasladados="560.00"', 'TotalImpuestosTrasladados="4000.00"')
    .replace('Base="3500.00"', 'Base="25000.00"')
    .replace('Importe="560.00"', 'Importe="4000.00"')
    .replace('UUID="11A1A1A1-0001-4A01-8A01-A1A1A1A1A001"', `UUID="${uuidv4().toUpperCase()}"`);
}

let f: Fixture;
/** A firm that answered `capitalized_purchase_not_deductible = vat_to_non_deductible_expense`. */
let g: Fixture;

async function upload(fx: Fixture): Promise<{ id: string; uuid: string }> {
  const xml = largeInCash();
  const up = await service.processXMLUpload(fx.entityId, xml, 'api', fx.userId);
  const id = up.preRegistration.id as string;
  await query(
    `UPDATE pre_registrations SET status = 'ready', default_account_id = $3 WHERE id = $1 AND entity_id = $2`,
    [id, fx.entityId, fx.cuentas['6100']]
  );
  return { id, uuid: /UUID="([^"]+)"/.exec(xml)![1] };
}

/** `bill inbox run <id>`, as its service: the row read fresh and run to accounting. */
async function run(fx: Fixture, id: string): Promise<{ bill?: Record<string, unknown> }> {
  const row = await query<Record<string, unknown>>(
    `SELECT * FROM pre_registrations WHERE id = $1 AND entity_id = $2`, [id, fx.entityId]
  );
  return service.processToAccounting(row.rows[0], fx.userId, { permitirProveedorNuevo: false });
}

/** Held on both decisions, then each answered for this CFDI alone, in the order given. */
async function answered(fx: Fixture, answers: Array<[string, string]>): Promise<{ id: string; uuid: string }> {
  const doc = await upload(fx);
  const held = await run(fx, doc.id).catch((e: Error) => e);
  expect((held as Error).message).toContain('gasto_vs_activo = activo_fijo | gasto');
  expect((held as Error).message).toContain('efectivo_no_deducible = no_deducible | gasto');
  for (const [decision, answer] of answers) await answerHeldDecision(fx.entityId, doc.id, { decision, answer }, fx.userId);
  return doc;
}

/** The entry of the bill a pre-registration became, as `code debit/credit`; [] while it has none. */
async function entryOf(fx: Fixture, id: string): Promise<string[]> {
  const { rows } = await query<{ line: string }>(
    `SELECT a.code || ' ' || COALESCE(l.debit_amount, 0)::numeric(19,2) || '/' || COALESCE(l.credit_amount, 0)::numeric(19,2) AS line
       FROM pre_registrations pr
       JOIN journal_entry_lines l ON l.journal_entry_id = pr.journal_entry_id
       JOIN accounts a ON a.id = l.account_id
      WHERE pr.id = $1 AND pr.entity_id = $2 ORDER BY a.code COLLATE "C"`,
    [id, fx.entityId]
  );
  return rows.map((r) => r.line);
}

async function billOf(fx: Fixture, uuid: string): Promise<{ id: string; lines: string[] }> {
  const { rows } = await query<{ id: string; code: string }>(
    `SELECT b.id, a.code FROM bills b JOIN bill_lines bl ON bl.bill_id = b.id JOIN accounts a ON a.id = bl.account_id
      WHERE b.entity_id = $1 AND b.cfdi_uuid = $2 ORDER BY bl.line_number`,
    [fx.entityId, uuid]
  );
  return { id: rows[0]?.id, lines: rows.map((r) => r.code) };
}

async function vendorOf(fx: Fixture): Promise<void> {
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1, $2, 'V-1004', 'Limpieza Corporativa del Centro SA de CV', 'LIM040404LM8', 'rfc', 'MXN', $3)`,
    [uuidv4(), fx.entityId, fx.userId]
  );
}

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1004 two answers');
  await seedPolicies({ tenantId: f.tenantId, entityId: f.entityId });
  await vendorOf(f);
  g = await crearInquilino('MNE-001-1004 two answers, the key answered');
  await seedPolicies({ tenantId: g.tenantId, entityId: g.entityId });
  const scope = { tenantId: g.tenantId, entityId: g.entityId };
  await resolvePolicy(scope, 'capitalized_purchase_not_deductible', 'vat_to_non_deductible_expense', 'mne-001-1004@test');
  // Only a firm on perpetual inventories is offered `inventario` (cfdi-classifier.ts).
  await resolvePolicy(scope, 'lleva_inventarios', 'perpetuos', 'mne-001-1004@test');
  await vendorOf(g);
}, 120_000);

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

describe('two answers that agree: the entry follows both', () => {
  it('«gasto» (a period expense) and «no_deducible»: 25,000.00 + 4,000.00 to 6900, none to 1135', async () => {
    const doc = await answered(f, [['gasto_vs_activo', 'gasto'], ['efectivo_no_deducible', 'no_deducible']]);

    expect((await run(f, doc.id)).bill).toBeDefined();
    expect(await entryOf(f, doc.id)).toEqual(['2110 0.00/29000.00', '6900 29000.00/0.00']);
    expect((await getClassificationTrail(f.entityId, doc.uuid)).status).toBe('posted');
  }, 120_000);

  it('«activo_fijo» and «gasto» (the payment form is wrong), answered in either order: the asset\'s entry', async () => {
    for (const order of [
      [['gasto_vs_activo', 'activo_fijo'], ['efectivo_no_deducible', 'gasto']],
      [['efectivo_no_deducible', 'gasto'], ['gasto_vs_activo', 'activo_fijo']],
    ] as Array<Array<[string, string]>>) {
      const doc = await answered(f, order);
      expect((await run(f, doc.id)).bill).toBeDefined();
      expect(await entryOf(f, doc.id)).toEqual(['1135 4000.00/0.00', '1210 25000.00/0.00', '2110 0.00/29000.00']);
    }
  }, 120_000);
});

describe('an asset or an inventory answered non-deductible follows capitalized_purchase_not_deductible', () => {
  it('under the default, «hold», it waits naming both answers and the key; nothing is posted', async () => {
    const doc = await answered(f, [['gasto_vs_activo', 'activo_fijo'], ['efectivo_no_deducible', 'no_deducible']]);

    const held = await run(f, doc.id).catch((e: Error) => e);
    expect(held).toMatchObject({
      code: 'CFDI_REQUIERE_DECISION',
      messageKey: {
        key: 'error.CFDI_REQUIERE_DECISION.answers_combination_not_built',
        params: {
          answers: 'gasto_vs_activo = activo_fijo, efectivo_no_deducible = no_deducible',
          panelKey: 'capitalized_purchase_not_deductible',
          id: doc.id,
        },
      },
    });
    expect((held as Error).message).toContain('mnemosine pending define capitalized_purchase_not_deductible');
    expect(await entryOf(f, doc.id)).toEqual([]);
    expect((await billOf(f, doc.uuid)).lines).toEqual([]);
    const pre = await query<{ status: string }>(`SELECT status FROM pre_registrations WHERE id = $1 AND entity_id = $2`, [doc.id, f.entityId]);
    expect(pre.rows[0].status).not.toBe('completed');
  }, 120_000);

  it('answered «vat_to_non_deductible_expense»: 25,000.00 to 1210 and its 4,000.00 of IVA to 6900; the DIOT credits none of it', async () => {
    const doc = await answered(g, [['gasto_vs_activo', 'activo_fijo'], ['efectivo_no_deducible', 'no_deducible']]);

    expect((await run(g, doc.id)).bill).toBeDefined();
    expect(await entryOf(g, doc.id)).toEqual(['1210 25000.00/0.00', '2110 0.00/29000.00', '6900 4000.00/0.00']);
    const bill = await billOf(g, doc.uuid);
    expect(bill.lines).toEqual(['1210']);
    const { whole } = await withTransaction((client) => vatNotCredited(client, g.entityId, [bill.id]));
    expect([...whole]).toEqual([bill.id]);
    const trail = await getClassificationTrail(g.entityId, doc.uuid);
    expect(trail.status).toBe('posted');
  }, 120_000);

  it('the same for «inventario»: 25,000.00 to 1140 and 4,000.00 to 6900', async () => {
    const doc = await upload(g);
    await expect(run(g, doc.id)).rejects.toMatchObject({ code: 'CFDI_REQUIERE_DECISION' });
    await answerHeldDecision(g.entityId, doc.id, { decision: 'gasto_vs_activo', answer: 'inventario' }, g.userId);
    await answerHeldDecision(g.entityId, doc.id, { decision: 'efectivo_no_deducible', answer: 'no_deducible' }, g.userId);

    expect((await run(g, doc.id)).bill).toBeDefined();
    expect(await entryOf(g, doc.id)).toEqual(['1140 25000.00/0.00', '2110 0.00/29000.00', '6900 4000.00/0.00']);
    expect((await billOf(g, doc.uuid)).lines).toEqual(['1140']);
  }, 120_000);
});
