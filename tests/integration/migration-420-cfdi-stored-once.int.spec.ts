import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import pg from 'pg';

/**
 * Migration 420 · one row per CFDI, whatever the letter case of its UUID, over
 * a database that already holds CFDIs.
 *
 * The bench of migration-418: a database of its own whose tables belong to a
 * NOBYPASSRLS role, hardened, and each file run as migrate.ts runs it. Two
 * firms; the second holds CFDIs twice. The file stops and names them, the
 * read-only script lists the same rows, the steps of docs/RUNBOOK.md leave one
 * of each, and then the file runs.
 */

const ADMIN =
  process.env.TEST_ADMIN_DATABASE_URL || process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
const TAG = randomBytes(4).toString('hex');
const DATABASE = `mnem_420_${TAG}`;
const MIGRATOR = `it_mig420_${TAG}`;
const ROOT = path.join(__dirname, '..', '..');
const DIR = path.join(ROOT, 'src', 'database', 'migrations');
const FILE = '420_a_cfdi_is_stored_once_in_any_letter_case.sql';
const HARDENING = fs.readFileSync(path.join(DIR, '..', 'rls-policies.sql'), 'utf-8');
const sqlOf = (file: string): string => fs.readFileSync(path.join(DIR, file), 'utf-8');
const urlWithDatabase = (url: string, database: string): string => {
  const u = new URL(url);
  u.pathname = `/${database}`;
  return u.toString();
};
/** A file written for psql, without the lines only psql reads. */
const withoutPsqlLines = (text: string): string => text.replace(/^\\.*$/gm, '');

const TABLES = ['cfdi_classifications', 'customer_payments', 'vendor_payments', 'xml_documents'];
type Row = Record<string, unknown>;

let admin: pg.Client;
/** The runner: logs in as the superuser and works as MIGRATOR (SET ROLE). */
let db: pg.Client;
/** A superuser on THIS database: seeds, and judges what the file left. */
let judge: pg.Client;

const upper = (): string => randomUUID().toUpperCase();
interface Firm { tenant: string; entity: string; user: string; vendor: string; customer: string }
let one: Firm;
let two: Firm;

async function firm(name: string): Promise<Firm> {
  const f: Firm = { tenant: randomUUID(), entity: randomUUID(), user: randomUUID(), vendor: randomUUID(), customer: randomUUID() };
  const org = randomUUID();
  await judge.query('INSERT INTO tenants (id, name, subdomain, schema_name) VALUES ($1, $2, $3, $4)',
    [f.tenant, name, `${name}-${TAG}`, `s_${name}_${TAG}`]);
  await judge.query(`INSERT INTO users (id, tenant_id, email, password_hash, first_name, last_name) VALUES ($1, $2, $3, 'x', 'T', 'U')`,
    [f.user, f.tenant, `clerk-${name}@example.test`]);
  await judge.query(`INSERT INTO organizations (id, tenant_id, name, type) VALUES ($1, $2, $3, 'holding')`, [org, f.tenant, name]);
  await judge.query(
    `INSERT INTO legal_entities (id, tenant_id, organization_id, name, entity_type, tax_id, tax_id_type, incorporation_country, functional_currency)
     VALUES ($1, $2, $3, $4, 'corporation', 'XAXX010101000', 'rfc', 'MX', 'MXN')`, [f.entity, f.tenant, org, name]);
  await judge.query(`INSERT INTO vendors (id, entity_id, vendor_number, company_name, created_by) VALUES ($1, $2, 'V-1', 'Vendor', $3)`,
    [f.vendor, f.entity, f.user]);
  await judge.query(`INSERT INTO customers (id, entity_id, customer_number, company_name, created_by) VALUES ($1, $2, 'C-1', 'Customer', $3)`,
    [f.customer, f.entity, f.user]);
  return f;
}

/** One CFDI with a line, its pre-registration and its trail. Returns the id of the mirror's row. */
async function cfdi(f: Firm, uuid: string): Promise<string> {
  const { rows } = await judge.query<{ id: string }>(
    `INSERT INTO xml_documents (entity_id, document_type, cfdi_uuid, cfdi_version, cfdi_fecha, emisor_rfc, receptor_rfc,
       subtotal, total, xml_content, xml_hash, import_source)
     VALUES ($1, 'cfdi_ingreso', $2, '4.0', '2026-03-10', 'AAA010101AAA', 'XAXX010101000', 100, 116, '<x/>', $3, 'api') RETURNING id`,
    [f.entity, uuid, randomUUID()]);
  const id = rows[0].id;
  await judge.query(
    `INSERT INTO xml_document_lines (xml_document_id, line_number, clave_prod_serv, clave_unidad, descripcion, cantidad, valor_unitario, importe)
     VALUES ($1, 1, '01010101', 'H87', 'line', 1, 100, 100)`, [id]);
  await judge.query(
    `INSERT INTO pre_registrations (entity_id, xml_document_id, source_type, document_type, document_date, currency_code, subtotal, total_amount, lines, status)
     VALUES ($1, $2, 'xml_cfdi', 'bill', '2026-03-10', 'MXN', 100, 116, '[]'::jsonb, 'draft')`, [f.entity, id]);
  await judge.query(
    `INSERT INTO cfdi_classifications (tenant_id, entity_id, cfdi_uuid, tipo_comprobante, direction, case_id, facts, status)
     VALUES ($1, $2, $3, 'I', 'recibido', 'a_case', '{}'::jsonb, 'pending')`, [f.tenant, f.entity, uuid]);
  return id;
}

async function payment(f: Firm, side: 'vendor' | 'customer', number: string, uuid: string, node: number): Promise<string> {
  const { rows } = await judge.query<{ id: string }>(
    `INSERT INTO ${side}_payments (entity_id, payment_number, ${side}_id, payment_date, payment_amount, currency_code, payment_method,
       status, created_by, cfdi_uuid, cfdi_pago_indice)
     VALUES ($1, $2, $3, '2026-03-10', 116, 'MXN', 'check', 'completed', $4, $5, $6) RETURNING id`,
    [f.entity, number, f[side], f.user, uuid, node]);
  return rows[0].id;
}

const everything = async (): Promise<Row[]> => {
  const out: Row[] = [];
  for (const table of TABLES) {
    out.push(...(await judge.query<Row>(`SELECT to_jsonb(r) AS row FROM ${table} r ORDER BY id`)).rows);
  }
  return out;
};
const indexes = async (): Promise<string[]> =>
  (await judge.query<{ indexname: string }>(
    `SELECT indexname FROM pg_indexes WHERE tablename = ANY($1) AND indexdef LIKE '%cfdi_uuid%' ORDER BY indexname COLLATE "C"`, [TABLES]
  )).rows.map((r) => r.indexname);

/** Runs the file as the owner, with the floor of migrate.ts, in one transaction. */
async function apply(role: string | null = MIGRATOR): Promise<void> {
  await db.query(role === null ? 'RESET ROLE' : `SET ROLE ${role}`);
  await db.query('SET row_security = off');
  await db.query('BEGIN');
  try {
    await db.query(sqlOf(FILE));
    await db.query('COMMIT');
  } catch (err) {
    await db.query('ROLLBACK');
    throw err;
  }
}
const stopped = async (role?: string | null): Promise<pg.DatabaseError> =>
  apply(role).then(() => { throw new Error('it did not stop'); }, (e: pg.DatabaseError) => e);

/** What scripts/cfdi-case-pairs.sql answers. */
async function listed(): Promise<Array<{ table: string; uuid: string; id: string; produced: string | null }>> {
  const results = await judge.query(withoutPsqlLines(fs.readFileSync(path.join(ROOT, 'scripts', 'cfdi-case-pairs.sql'), 'utf-8')));
  return (results as unknown as pg.QueryResult[]).flatMap((r) => (r.command === 'SELECT' || r.command === 'WITH' ? r.rows : []));
}

const PAIR = upper();
const TRAIL_ONLY = upper();
const REP = upper();
const ISSUED_REP = upper();
let kept: string;
let left: string;
let reversed: { vendor: string; customer: string };

beforeAll(async () => {
  if (!ADMIN) throw new Error('missing TEST_ADMIN_DATABASE_URL / MIGRATION_DATABASE_URL / DATABASE_URL');
  admin = new pg.Client({ connectionString: urlWithDatabase(ADMIN, 'postgres') });
  await admin.connect();
  await admin.query(`CREATE ROLE ${MIGRATOR} NOLOGIN NOBYPASSRLS`);
  await admin.query(`GRANT ${MIGRATOR} TO CURRENT_USER`);
  await admin.query(`CREATE DATABASE ${DATABASE} OWNER ${MIGRATOR}`);
  db = new pg.Client({ connectionString: urlWithDatabase(ADMIN, DATABASE) });
  await db.connect();
  judge = new pg.Client({ connectionString: urlWithDatabase(ADMIN, DATABASE) });
  await judge.connect();

  await db.query('SET row_security = off');
  for (const file of fs.readdirSync(DIR).filter((f) => f.endsWith('.sql') && f < FILE).sort()) {
    // 071 ends with RESET ROLE: in production that returns to mnemosine_owner, here to the superuser.
    await db.query(`SET ROLE ${MIGRATOR}`);
    await db.query('BEGIN');
    await db.query(sqlOf(file));
    await db.query('COMMIT');
  }
  await db.query(`SET ROLE ${MIGRATOR}`);
  await db.query(HARDENING);

  one = await firm('one');
  two = await firm('two');
  // The first firm holds nothing twice: the other side of the operation is another entity's row.
  await cfdi(one, PAIR.toLowerCase());
  // The second firm: one CFDI twice, a trail twice, and a REP on each side registered twice.
  kept = await cfdi(two, PAIR);
  left = await cfdi(two, PAIR.toLowerCase());
  for (const uuid of [TRAIL_ONLY, TRAIL_ONLY.toLowerCase()]) {
    await judge.query(
      `INSERT INTO cfdi_classifications (tenant_id, entity_id, cfdi_uuid, tipo_comprobante, direction, case_id, facts, status)
       VALUES ($1, $2, $3, 'I', 'recibido', 'a_case', '{}'::jsonb, 'pending')`, [two.tenant, two.entity, uuid]);
  }
  await payment(two, 'vendor', 'P-1', REP, 0);
  // Another node of the same REP is another payment, in either case.
  await payment(two, 'vendor', 'P-2', REP.toLowerCase(), 1);
  await payment(two, 'customer', 'R-1', ISSUED_REP, 0);
  reversed = {
    vendor: await payment(two, 'vendor', 'P-3', REP.toLowerCase(), 0),
    customer: await payment(two, 'customer', 'R-2', ISSUED_REP.toLowerCase(), 0),
  };
}, 900_000);

afterAll(async () => {
  await judge?.end();
  await db?.end();
  await admin?.query(`DROP DATABASE IF EXISTS ${DATABASE}`);
  await admin?.query(`DROP ROLE IF EXISTS ${MIGRATOR}`);
  await admin?.end();
});

describe('420 over an installation that holds a CFDI twice', () => {
  it.each([['the owner, which cannot bypass row security', MIGRATOR], ['a superuser', null]])(
    'run by %s it stops, names each one and what to do, and changes nothing', async (_who, role) => {
      const [before, keys] = [await everything(), await indexes()];
      const error = await stopped(role);
      expect(error.code).toBe('23505');
      expect(error.message).toBe(
        '420: 5 CFDI(s) are stored more than once, in upper and in lower case: ' +
        [
          ...[PAIR, TRAIL_ONLY].sort().map((u) => `cfdi_classifications, entity ${two.entity}: ${u} and ${u.toLowerCase()}`),
          `customer_payments, entity ${two.entity}: ${ISSUED_REP} and ${ISSUED_REP.toLowerCase()}`,
          `vendor_payments, entity ${two.entity}: ${REP} and ${REP.toLowerCase()}`,
          `xml_documents, entity ${two.entity}: ${PAIR} and ${PAIR.toLowerCase()}`,
        ].join('; ') +
        '. Nothing was changed. Keep one row of each and run the migrations again: docs/RUNBOOK.md, «Un CFDI guardado dos veces».'
      );
      // A double quote would cut the message in the runner's log (safeErrorLog).
      expect(error.message).not.toContain('"');
      expect(await everything()).toEqual(before);
      expect(await indexes()).toEqual(keys);
    }
  );

  it('the read-only script lists those rows beforehand, two by two, with what each one produced', async () => {
    const before = await everything();
    const rows = await listed();
    expect(rows.map((r) => [r.table, r.uuid.toUpperCase()])).toEqual([
      ...[PAIR, TRAIL_ONLY].sort().flatMap((u) => [['cfdi_classifications', u], ['cfdi_classifications', u]]),
      ['customer_payments', ISSUED_REP], ['customer_payments', ISSUED_REP],
      ['vendor_payments', REP], ['vendor_payments', REP],
      ['xml_documents', PAIR], ['xml_documents', PAIR],
    ]);
    expect(rows.filter((r) => r.table === 'xml_documents').map((r) => r.id).sort()).toEqual([kept, left].sort());
    expect(rows.find((r) => r.id === reversed.vendor)?.produced).toBe('payment P-3 (completed)');
    expect(await everything()).toEqual(before);
  });

  it('the script fails, and does not answer «none», with a role that row security would filter', async () => {
    await db.query(`SET ROLE ${MIGRATOR}`);
    await expect(db.query(withoutPsqlLines(fs.readFileSync(path.join(ROOT, 'scripts', 'cfdi-case-pairs.sql'), 'utf-8'))))
      .rejects.toMatchObject({ code: '42501' });
    await db.query('ROLLBACK');
  });

  it('the steps of the RUNBOOK leave one of each, and the file then runs', async () => {
    const runbook = fs.readFileSync(path.join(ROOT, 'docs', 'RUNBOOK.md'), 'utf-8');
    const section = runbook.split('\n## ').find((s) => s.startsWith('Un CFDI guardado dos veces'));
    const blocks = [...(section ?? '').matchAll(/```sql\n([\s\S]*?)```/g)].map((m) => m[1]);
    expect(blocks).toHaveLength(3);
    const run = (block: string, values: Record<string, string>): Promise<unknown> =>
      judge.query(withoutPsqlLines(Object.entries(values).reduce((sql, [name, id]) => sql.replaceAll(`:'${name}'`, `'${id}'`), block)));
    const [document, trail, rep] = blocks;

    await run(document, { se_queda: kept, sobra: left });
    expect((await judge.query(`SELECT status, xml_document_id FROM pre_registrations WHERE entity_id = $1 ORDER BY status`, [two.entity])).rows)
      .toEqual([{ status: 'draft', xml_document_id: kept }, { status: 'duplicate', xml_document_id: null }]);
    const { rows: extra } = await judge.query<{ id: string }>(
      `SELECT id FROM cfdi_classifications WHERE entity_id = $1 AND cfdi_uuid = $2`, [two.entity, TRAIL_ONLY.toLowerCase()]);
    await run(trail, { sobra: extra[0].id });
    // The program reverses the payment before (payment reverse, receipt reverse).
    for (const side of ['vendor', 'customer'] as const) {
      await judge.query(`UPDATE ${side}_payments SET status = 'reversed', reversed_at = NOW() WHERE id = $1`, [reversed[side]]);
      await run(rep.replaceAll('vendor_payments', `${side}_payments`), { sobra: reversed[side] });
    }

    expect(await listed()).toEqual([]);
    const before = await everything();
    await apply();
    expect(await everything()).toEqual(before);
    expect(await indexes()).toEqual([
      'uq_cfdi_classifications_entity_cfdi_any_case', 'uq_customer_payments_rep', 'uq_customer_payments_rep_any_case',
      'uq_vendor_payments_rep', 'uq_vendor_payments_rep_any_case', 'uq_xml_documents_entity_cfdi',
      'uq_xml_documents_entity_cfdi_any_case',
    ]);
  });
});

describe('after 420', () => {
  it('the four tables refuse the same CFDI in the other case, inside one entity', async () => {
    for (const insert of [
      () => judge.query(
        `INSERT INTO xml_documents (entity_id, document_type, cfdi_uuid, cfdi_version, cfdi_fecha, emisor_rfc, receptor_rfc,
           subtotal, total, xml_content, xml_hash, import_source)
         VALUES ($1, 'cfdi_ingreso', $2, '4.0', '2026-03-10', 'A', 'B', 1, 1, '<x/>', 'other', 'api')`, [two.entity, PAIR.toLowerCase()]),
      () => judge.query(
        `INSERT INTO cfdi_classifications (tenant_id, entity_id, cfdi_uuid, tipo_comprobante, direction, case_id, facts, status)
         VALUES ($1, $2, $3, 'I', 'recibido', 'a_case', '{}'::jsonb, 'pending')`, [two.tenant, two.entity, PAIR.toLowerCase()]),
      () => payment(two, 'vendor', 'P-9', REP.toLowerCase(), 0),
      () => payment(two, 'customer', 'R-9', ISSUED_REP.toLowerCase(), 0),
    ]) {
      await expect(insert()).rejects.toMatchObject({ code: '23505' });
    }
  });

  it('another entity keeps the same CFDI, and a payment without a REP is held to nothing', async () => {
    const { rows } = await judge.query(`SELECT entity_id FROM xml_documents WHERE lower(cfdi_uuid) = lower($1)`, [PAIR]);
    expect(rows.map((r: Row) => r.entity_id).sort()).toEqual([one.entity, two.entity].sort());
    for (const number of ['P-10', 'P-11']) {
      await expect(judge.query(
        `INSERT INTO vendor_payments (entity_id, payment_number, vendor_id, payment_date, payment_amount, currency_code, payment_method, status, created_by)
         VALUES ($1, $2, $3, '2026-03-10', 1, 'MXN', 'check', 'completed', $4)`, [two.entity, number, two.vendor, two.user]
      )).resolves.toBeDefined();
    }
  });
});
