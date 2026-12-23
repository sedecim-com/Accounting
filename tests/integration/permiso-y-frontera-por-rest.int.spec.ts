import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import { query, closeDatabase } from '../../src/database/connection.js';
import {
  crearInquilino,
  crearEntidadHermana,
  fechaEnPeriodo,
  type Fixture,
} from './helpers/tenant-fixture.js';
import { levantar, pedir, sesionDe } from './helpers/servidor.js';
import { olvidarAlcances } from '../../src/database/scope.js';
import { drainAttestations } from '../../src/services/accounting/posting.js';
import { permissionsOf } from '../../src/auth/roles.js';
import journalEntriesRouter from '../../src/api/rest/routes/journal-entries.js';
import fiscalPeriodsRouter from '../../src/api/rest/routes/fiscal-periods.js';
import xmlIngestionRouter from '../../src/api/rest/routes/xml-ingestion.js';
import { PreRegistrationService } from '../../src/services/xml-ingestion/pre-registration-service.js';
import { repXml } from './helpers/rep-xml.js';

/**
 * LOS DOS EJES DEL MAYOR, AFIRMADOS POR LA PUERTA QUE SE QUEDA.
 *
 * `frontera-caminos.int.spec.ts` los afirmaba —contra Postgres y con el
 * asiento releído después del rechazo— pasando por los resolutores de
 * GraphQL. Esa superficie se retira, y estos dos hechos NO se van con ella:
 *
 *   · PERMISO. `assertPermissions` (src/api/rest/middleware/auth.ts:160) es
 *     el mismo código que usaban las dos puertas; REST lo llama por
 *     `requirePermission`. Un rol de sólo lectura sobre SU PROPIA entidad
 *     —donde la pertenencia no objeta nada— no postea, no anula y no cierra.
 *   · FRONTERA DE ENTIDAD por id. `assertEntryAccess` de la ruta
 *     (journal-entries.ts:31) mete el filtro DENTRO del SQL con
 *     `requireByIdInScope`, así que el asiento ajeno y el inexistente salen
 *     los dos por 404.
 *
 * Y en los dos casos se relee la fila: un 403 concedido después de escribir
 * no es un 403, y un 404 que ya posteó tampoco es un 404.
 *
 * Corre como SUPERUSUARIO, con RLS inerte a propósito, por la misma razón que
 * frontera-caminos: RLS acota por INQUILINO y lo que aquí se cruza es la
 * frontera de ENTIDAD, el eje que RLS no cubre ni activa.
 */

let a: Fixture;
let b: Fixture;

beforeAll(async () => {
  olvidarAlcances();
  a = await crearInquilino('REST permiso A');
  b = await crearEntidadHermana(a, 'REST permiso B');
});

afterAll(async () => {
  await drainAttestations(2000);
  await closeDatabase();
});

async function asientoBorrador(f: Fixture): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO journal_entries (id, entity_id, fiscal_period_id, entry_number, entry_type,
       entry_date, description, status, created_by)
     VALUES ($1, $2, $3, $4, 'standard', $5, 'Borrador', 'draft', $6)`,
    [id, f.entityId, f.periodos[8], `JE-${uuidv4().slice(0, 8)}`, fechaEnPeriodo(), f.userId]
  );
  return id;
}

const estadoDe = async (id: string): Promise<string> => {
  const { rows } = await query<{ status: string }>(
    'SELECT status FROM journal_entries WHERE id = $1',
    [id]
  );
  return rows[0].status;
};

const LECTOR = [...permissionsOf('viewer')];

/** La misma sesión de siempre, pero con los permisos de un rol de lectura. */
const sesionLectora = (f: Fixture) => ({ ...sesionDe(f), permissions: LECTOR });

describe('el eje del PERMISO: un lector sobre lo suyo', () => {
  it('no postea su propio asiento, y el asiento no se mueve', async () => {
    const propio = await asientoBorrador(a);
    const s = await levantar([['/v1/journal-entries', journalEntriesRouter]], sesionLectora(a));
    try {
      const r = await pedir(s, 'POST', `/v1/journal-entries/${propio}/post`);
      expect(r.status).toBe(403);
      const err = (r.body.errors as Array<{ message: string; details?: Record<string, unknown> }>)[0];
      expect(err.message).toBe('Insufficient permissions');
      // La misma carga que enseña el error de la otra puerta: qué se pedía,
      // qué faltaba y qué se traía. Sin esto, un 403 no dice qué conceder.
      expect(err.details).toEqual({
        required: ['journal_entries:post'],
        missing: ['journal_entries:post'],
        current: LECTOR,
      });
    } finally {
      await s.cerrar();
    }
    expect(await estadoDe(propio), 'el 403 llegó ANTES de postear').toBe('draft');
  });

  it('ni lo anula', async () => {
    const propio = await asientoBorrador(a);
    const s = await levantar([['/v1/journal-entries', journalEntriesRouter]], sesionLectora(a));
    try {
      const r = await pedir(s, 'POST', `/v1/journal-entries/${propio}/void`, { reason: 'x' });
      expect(r.status).toBe(403);
      expect((r.body.errors as Array<{ details?: { missing?: string[] } }>)[0].details?.missing)
        .toEqual(['journal_entries:void']);
    } finally {
      await s.cerrar();
    }
    expect(await estadoDe(propio)).toBe('draft');
  });

  it('ni cierra el periodo en duro', async () => {
    const s = await levantar([['/v1/fiscal-periods', fiscalPeriodsRouter]], sesionLectora(a));
    try {
      const r = await pedir(s, 'POST', `/v1/fiscal-periods/${a.periodos[8]}/hard-close`, {});
      expect(r.status).toBe(403);
      expect((r.body.errors as Array<{ details?: { missing?: string[] } }>)[0].details?.missing)
        .toEqual(['periods:close']);
    } finally {
      await s.cerrar();
    }

    const { rows } = await query<{ status: string }>(
      'SELECT status FROM fiscal_periods WHERE id = $1',
      [a.periodos[8]]
    );
    expect(rows[0].status).not.toBe('hard_close');
  });

  it('y sí lee lo que su rol concede, sobre lo suyo', async () => {
    // La puerta ACOTA, no apaga: sin esto las tres de arriba pasarían con un
    // `throw` incondicional en el middleware.
    const propio = await asientoBorrador(a);
    const s = await levantar([['/v1/journal-entries', journalEntriesRouter]], sesionLectora(a));
    try {
      const r = await pedir(s, 'GET', `/v1/journal-entries/${propio}`);
      expect(r.status).toBe(200);
      expect((r.body.data as { id: string }).id).toBe(propio);
    } finally {
      await s.cerrar();
    }
  });
});

describe('el eje de la ENTIDAD: el asiento de la hermana, por id', () => {
  it('postear un asiento ajeno da 404 y lo deja en borrador', async () => {
    const ajeno = await asientoBorrador(b);
    const s = await levantar([['/v1/journal-entries', journalEntriesRouter]], sesionDe(a));
    try {
      expect((await pedir(s, 'POST', `/v1/journal-entries/${ajeno}/post`)).status).toBe(404);
    } finally {
      await s.cerrar();
    }
    expect(await estadoDe(ajeno)).toBe('draft');
  });

  it('anularlo, igual', async () => {
    const ajeno = await asientoBorrador(b);
    const s = await levantar([['/v1/journal-entries', journalEntriesRouter]], sesionDe(a));
    try {
      expect(
        (await pedir(s, 'POST', `/v1/journal-entries/${ajeno}/void`, { reason: 'x' })).status
      ).toBe(404);
    } finally {
      await s.cerrar();
    }
    expect(await estadoDe(ajeno)).toBe('draft');
  });

  it('404 y no 403: no distingue el asiento ajeno del inexistente', async () => {
    const ajeno = await asientoBorrador(b);
    const s = await levantar([['/v1/journal-entries', journalEntriesRouter]], sesionDe(a));
    try {
      const inventado = uuidv4();
      const conAjeno = await pedir(s, 'POST', `/v1/journal-entries/${ajeno}/post`);
      const conInventado = await pedir(s, 'POST', `/v1/journal-entries/${inventado}/post`);
      expect(conAjeno.status).toBe(conInventado.status);
      expect(conAjeno.status).toBe(404);
      // Ni el texto delata: si uno dijera «no es tuyo» y el otro «no existe»,
      // la ruta seguiría siendo oráculo del mayor ajeno. Se normaliza el id,
      // que es lo único que legítimamente cambia entre las dos respuestas.
      const texto = (r: typeof conAjeno, id: string) =>
        (r.body.errors as Array<{ message: string }>)[0].message.replace(id, 'ID');
      expect(texto(conAjeno, ajeno)).toBe(texto(conInventado, inventado));
    } finally {
      await s.cerrar();
    }
  });

  it('tener la entidad concedida NO basta si no es la entidad activa', async () => {
    // El alcance de la petición es UNO: `assertEntryAccess` acota con
    // req.entityId, no con la lista del token.
    const ajeno = await asientoBorrador(b);
    const s = await levantar(
      [['/v1/journal-entries', journalEntriesRouter]],
      sesionDe(a, [a.entityId, b.entityId])
    );
    try {
      expect((await pedir(s, 'POST', `/v1/journal-entries/${ajeno}/post`)).status).toBe(404);
    } finally {
      await s.cerrar();
    }
    expect(await estadoDe(ajeno)).toBe('draft');
  });

  it('sobre el suyo, postear sigue llegando al motor', async () => {
    // La frontera no puede ser «lanza siempre».
    const propio = await asientoBorrador(a);
    const s = await levantar([['/v1/journal-entries', journalEntriesRouter]], sesionDe(a));
    try {
      const r = await pedir(s, 'POST', `/v1/journal-entries/${propio}/post`);
      // El asiento se sembró sin renglones a propósito: lo que se comprueba
      // aquí es que la petición ATRAVIESA permiso y frontera y llega al motor
      // contable, que es quien decide si la póliza cuadra.
      expect(r.status, JSON.stringify(r.body)).not.toBe(403);
      expect(r.status, JSON.stringify(r.body)).not.toBe(404);
    } finally {
      await s.cerrar();
    }
  });
});

// ============================================================
// MNE-001-526 · The bulk and batch routes for received documents follow the
// single routes: the same permission for the same act, and a batch holds the
// rows of its own entity.
// ============================================================

type Outcome = { id: string; status: string; error?: string };
interface PreRow { status: string; approval: string | null; notes: string | null; batch: string | null; mode: string }

const OPERATOR = ['bills:create'];
const ACCOUNTANT = [...permissionsOf('contador')];
const ADMIN = [...permissionsOf('admin')];

const preRow = async (id: string): Promise<PreRow> => (await query<PreRow>(
  `SELECT status, approval_status AS approval, notes, scheduled_batch_id AS batch, processing_mode AS mode
     FROM pre_registrations WHERE id = $1`, [id])).rows[0];

/** A received bill waiting in the inbox; `held` leaves it pending approval, `batchId` puts it in that batch. */
async function receivedBill(f: Fixture, o: { held?: boolean; batchId?: string } = {}): Promise<string> {
  const [id, vendorId] = [uuidv4(), uuidv4()];
  const ref = id.slice(0, 8);
  await query(
    `INSERT INTO vendors (id, entity_id, vendor_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1,$2,$3,'Proveedor de prueba','BBB020202BB2','rfc','MXN',$4)`,
    [vendorId, f.entityId, `V-${ref}`, f.userId]
  );
  const lines = [{
    line_number: 1, clave_prod_serv: '01010101', clave_unidad: 'E48', descripcion: 'Servicio',
    cantidad: 1, valor_unitario: 1000, importe: 1000, account_id: f.cuentas['6100'],
  }];
  await query(
    `INSERT INTO pre_registrations (id, entity_id, source_type, document_type, vendor_id, external_reference, document_date,
       due_date, currency_code, subtotal, tax_amount, total_amount, lines, status, requires_approval, approval_status,
       scheduled_batch_id, processing_mode, created_by)
     VALUES ($1,$2,'manual','bill',$3,$4,$5,$5,'MXN',1000,160,1160,$6::jsonb,'ready',$7,$8,$9,$10,$11)`,
    [id, f.entityId, vendorId, `PR-${ref}`, fechaEnPeriodo(), JSON.stringify(lines), o.held === true,
     o.held ? 'pending' : null, o.batchId ?? null, o.batchId ? 'batch' : 'manual', f.userId]
  );
  return id;
}

/** A payment receipt the entity issued for a sent invoice of 3,480.00, ready in the inbox. */
async function issuedReceipt(f: Fixture, batchId?: string): Promise<{ id: string; uuid: string }> {
  const [customerId, invoiceUuid, uuid] = [uuidv4(), uuidv4(), uuidv4()];
  await query(
    `INSERT INTO customers (id, entity_id, customer_number, company_name, tax_id, tax_id_type, currency_code, created_by)
     VALUES ($1,$2,$3,'Cliente de prueba','CPU010101AB1','rfc','MXN',$4)`,
    [customerId, f.entityId, `C-${customerId.slice(0, 8)}`, f.userId]
  );
  await query(
    `INSERT INTO invoices (id, entity_id, invoice_number, customer_id, subtotal, tax_amount, total_amount, amount_due,
       amount_paid, currency_code, invoice_date, due_date, status, cfdi_uuid, created_by)
     VALUES ($1,$2,$3,$4,3000.00,480.00,3480.00,3480.00,0,'MXN',$5,$5,'sent',$6,$7)`,
    [uuidv4(), f.entityId, `INV-${invoiceUuid.slice(0, 8)}`, customerId, fechaEnPeriodo(), invoiceUuid, f.userId]
  );
  const [{ tax_id: rfc }] = (await query<{ tax_id: string }>(`SELECT tax_id FROM legal_entities WHERE id = $1`, [f.entityId])).rows;
  const xml = repXml({ cfdiUuid: invoiceUuid, total: '3480.00', iva: 480 }, uuid, {
    issuerRfc: rfc, issuerName: 'Entidad de prueba', receiverRfc: 'CPU010101AB1',
  });
  const { preRegistration } = await new PreRegistrationService().processXMLUpload(f.entityId, xml, 'manual_upload', f.userId);
  const id = String(preRegistration.id);
  if (batchId) {
    await query(`UPDATE pre_registrations SET scheduled_batch_id = $1, processing_mode = 'batch' WHERE id = $2`, [batchId, id]);
  }
  return { id, uuid };
}

async function batchOf(f: Fixture): Promise<string> {
  const id = uuidv4();
  await query(
    `INSERT INTO processing_batches (id, entity_id, batch_number, batch_name, status) VALUES ($1,$2,$3,'Lote','scheduled')`,
    [id, f.entityId, `B-${id.slice(0, 8)}`]
  );
  return id;
}

const collections = async (uuid: string): Promise<number> => Number((await query<{ n: string }>(
  `SELECT count(*) AS n FROM customer_payments WHERE lower(cfdi_uuid) = lower($1)`, [uuid])).rows[0].n);

/** One request to the real router, under a session of `f` with these permissions. */
async function ask(f: Fixture, permissions: string[], route: string, body: unknown = {}) {
  const s = await levantar([['/v1', xmlIngestionRouter]], { ...sesionDe(f), permissions });
  try {
    return await pedir(s, 'POST', `/v1${route}`, body);
  } finally {
    await s.cerrar();
  }
}

async function bulk(f: Fixture, permissions: string[], action: string, ids: string[], params: object = {}): Promise<Outcome[]> {
  const r = await ask(f, permissions, '/pre-registrations/bulk', { action, ids, params });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return (r.body.data as { results: Outcome[] }).results;
}

describe('received documents in bulk ask for the permission of the single route', () => {
  it.each([
    ['approve', 'an operator', OPERATOR, 'bills:approve'],
    ['reject', 'an operator', OPERATOR, 'bills:void'],
    ['approve', 'an accountant', ACCOUNTANT, null],
    ['reject', 'an accountant', ACCOUNTANT, 'bills:void'],
    ['approve', 'an admin', ADMIN, null],
    ['reject', 'an admin', ADMIN, null],
  ])('%s by %s: the single route and the bulk agree', async (action, _who, permissions, missing) => {
    const [one, many] = [await receivedBill(a, { held: true }), await receivedBill(a, { held: true })];
    const single = await ask(a, permissions, `/pre-registrations/${one}/${action}`, { reason: 'Duplicada', notes: 'n' });
    const [row] = await bulk(a, permissions, action, [many], { reason: 'Duplicada', notes: 'n' });
    if (missing) {
      expect(single.status).toBe(403);
      expect(row).toMatchObject({ id: many, status: 'error' });
      expect(row.error).toContain(missing);
      expect(await preRow(many)).toMatchObject({ status: 'ready', approval: 'pending', notes: null });
    } else {
      expect(single.status).toBe(200);
      expect(row).toEqual({ id: many, status: 'success' });
    }
    expect(await preRow(many), 'both doors leave the same row').toEqual(await preRow(one));
  });

  it('approve in bulk takes only a document pending approval', async () => {
    const id = await receivedBill(a);
    expect((await bulk(a, ACCOUNTANT, 'approve', [id]))[0]).toMatchObject({ status: 'error' });
    expect((await preRow(id)).approval).toBeNull();
  });

  it('an issued payment receipt asks for invoices:create, by its id and in bulk', async () => {
    const { id, uuid } = await issuedReceipt(a);
    expect((await ask(a, OPERATOR, `/pre-registrations/${id}/process`)).status).toBe(403);
    const [refused] = await bulk(a, OPERATOR, 'process', [id]);
    expect(refused).toMatchObject({ id, status: 'error' });
    expect(refused.error).toContain('invoices:create');
    expect(await collections(uuid)).toBe(0);
    expect((await preRow(id)).status).toBe('ready');

    expect(await bulk(a, [...OPERATOR, 'invoices:create'], 'process', [id])).toEqual([{ id, status: 'success' }]);
    expect(await collections(uuid)).toBe(1);
  });

  it('a received bill still asks for bills:create alone', async () => {
    const id = await receivedBill(a);
    expect(await bulk(a, OPERATOR, 'process', [id])).toEqual([{ id, status: 'success' }]);
  });
});

describe('a batch', () => {
  it('counts an issued payment receipt as failed without invoices:create, and runs the others', async () => {
    const batchId = await batchOf(a);
    const receipt = await issuedReceipt(a, batchId);
    const bill = await receivedBill(a, { batchId });
    const r = await ask(a, OPERATOR, `/processing-batches/${batchId}/execute`);
    expect(r.body.data).toMatchObject({ total: 2, successful: 1, failed: 1, errors: [{ id: receipt.id }] });
    expect(JSON.stringify(r.body.data)).toContain('invoices:create');
    expect(await collections(receipt.uuid)).toBe(0);
    expect([(await preRow(receipt.id)).status, (await preRow(bill)).status]).toEqual(['ready', 'completed']);

    expect((await ask(a, ['*'], `/processing-batches/${batchId}/execute`)).body.data)
      .toMatchObject({ total: 1, successful: 1, failed: 0 });
    expect(await collections(receipt.uuid)).toBe(1);
  });

  it('runs and counts the rows of its own entity', async () => {
    const batchId = await batchOf(a);
    const own = await receivedBill(a, { batchId });
    const sister = await receivedBill(b, { batchId });
    const r = await ask(a, ['*'], `/processing-batches/${batchId}/execute`);
    expect(r.body.data).toEqual({ total: 1, successful: 1, failed: 0, errors: [] });
    expect([(await preRow(own)).status, (await preRow(sister)).status]).toEqual(['completed', 'ready']);
  });

  it('takes a document only when it is a batch of the entity; any other reads as not found', async () => {
    const id = await receivedBill(a);
    const [own, sister, unknown] = [await batchOf(a), await batchOf(b), uuidv4()];
    const before = await preRow(id);
    const said: string[] = [];
    for (const batch of [sister, unknown, 'not-a-uuid']) {
      const [row] = await bulk(a, ['*'], 'set_batch', [id], { batch_id: batch });
      expect(row.status).toBe('error');
      said.push(String(row.error).replace(batch, 'ID'));
    }
    expect(new Set(said)).toEqual(new Set(['Processing Batch with id ID not found']));
    expect(await preRow(id)).toEqual(before);

    expect(await bulk(a, ['*'], 'set_batch', [id], { batch_id: own })).toEqual([{ id, status: 'success' }]);
    expect(await preRow(id)).toMatchObject({ batch: own, mode: 'batch' });
  });

  it('cancelled while it runs, stays cancelled and the answer says so', async () => {
    const batchId = await batchOf(a);
    await receivedBill(a, { batchId });
    const spy = vi.spyOn(PreRegistrationService.prototype, 'processToAccounting').mockImplementation(async () => {
      await query(`UPDATE processing_batches SET status = 'cancelled' WHERE id = $1`, [batchId]);
      return {};
    });
    try {
      const r = await ask(a, ['*'], `/processing-batches/${batchId}/execute`);
      expect(r.status).toBe(409);
      expect(JSON.stringify(r.body)).toMatch(/1 (de|of) 1/);
    } finally {
      spy.mockRestore();
    }
    expect((await query<{ status: string }>(`SELECT status FROM processing_batches WHERE id = $1`, [batchId])).rows[0].status)
      .toBe('cancelled');
  });
});

describe('a pre-registration over REST', () => {
  it.each([
    ['rejected', `status = 'rejected'`],
    ['waiting for approval', `requires_approval = true, approval_status = 'pending'`],
  ])('%s: /process and the bulk refuse it, and it stays as it was', async (_state, set) => {
    const id = await receivedBill(a);
    await query(`UPDATE pre_registrations SET ${set} WHERE id = $1`, [id]);
    const before = await preRow(id);
    expect((await ask(a, ['*'], `/pre-registrations/${id}/process`)).status).toBe(409);
    expect((await bulk(a, ['*'], 'process', [id]))[0]).toMatchObject({ id, status: 'error' });
    expect(await preRow(id)).toEqual(before);
  });

  it('answers the reason of a failure', async () => {
    const id = await receivedBill(a);
    await query(`UPDATE pre_registrations SET status = 'error', error_details = '{"stack":"at f (x.ts:1)","motivo":"why"}' WHERE id = $1`, [id]);
    const s = await levantar([['/v1', xmlIngestionRouter]], sesionDe(a));
    try {
      const one = await pedir(s, 'GET', `/v1/pre-registrations/${id}`);
      const many = await pedir(s, 'GET', '/v1/pre-registrations?status=error');
      expect((one.body.data as { error_details: unknown }).error_details).toEqual({ motivo: 'why' });
      expect(JSON.stringify(many.body)).toContain(id);
      expect(JSON.stringify(many.body)).not.toContain('x.ts:1');
    } finally {
      await s.cerrar();
    }
  });
});
