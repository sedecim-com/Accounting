import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

// The SAT download engine reads the SAT's answers with the shared XML reader
// (#218, MNE-001-1163). Every answer here is written by hand: the database,
// the token, the e.firma and the signer are stand-ins, and `fetchImpl` answers
// from the test, so no SAT host is ever called. Accents are written as NUMERIC
// references, never `&amp;`, which the library decodes even without the option.

vi.mock('../../src/database/connection.js', () => ({
  query: vi.fn(),
  withTransaction: vi.fn(),
}));

vi.mock('../../src/services/sat-download/authentication.js', () => ({
  authenticateWithSat: vi.fn(async () => ({ value: 'simulated-token' })),
  forgetSatToken: vi.fn(),
}));

vi.mock('../../src/services/fiscal-credentials/service.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/services/fiscal-credentials/service.js')>();
  return {
    ...real,
    withCredential: vi.fn(async (_entity: string, _tenant: string, _access: unknown, fn: (m: unknown, c: unknown) => unknown) =>
      fn({ key: Buffer.alloc(4), cer: Buffer.alloc(4), password: 'x' }, { rfc: RFC })),
  };
});

vi.mock('../../src/services/sat-download/ws-security.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/services/sat-download/ws-security.js')>();
  return { ...real, buildSignedRequest: () => '<des:Signed/>' };
});

import { requestDownload, verifyDownload, downloadPackage } from '../../src/services/sat-download/descarga-masiva.js';
import { query, withTransaction } from '../../src/database/connection.js';

const RFC = 'AAA010101AAA';
const DES = 'http://DescargaMasivaTerceros.sat.gob.mx';
const CTX = { tenantId: 'tenant-a', entityId: 'entity-1', actor: 'user-1', unattended: false };
const SAT_REQUEST_ID = '4e80345d-917f-40bb-a98f-4a73939343c5';

const mockQuery = query as unknown as Mock;
const mockTransaction = withTransaction as unknown as Mock;

/** The parameters of the last UPDATE of sat_download_requests: $4 status … $10 package ids, $7 the message. */
let settled: unknown[] | undefined;
let requestRow: Record<string, unknown>;

function envelope(body: string, header = ''): string {
  return `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/">${header}<s:Body>${body}</s:Body></s:Envelope>`;
}

function answering(xml: string) {
  return vi.fn(async () => new Response(xml, { status: 200 }));
}

beforeEach(() => {
  settled = undefined;
  requestRow = {
    rfc: RFC, direction: 'issued', request_type: 'CFDI', start: '2026-11-01T00:00:00', end: '2026-11-30T23:59:59',
    status: 'accepted', sat_request_id: SAT_REQUEST_ID, package_ids: [],
  };
  mockQuery.mockReset();
  mockQuery.mockImplementation(async (sql: string, params: unknown[]) => {
    if (sql.includes('FROM fiscal_credentials')) return { rows: [{ rfc: RFC }], rowCount: 1 };
    if (sql.includes('FROM sat_download_requests')) return { rows: [requestRow], rowCount: 1 };
    if (sql.includes('UPDATE sat_download_requests')) settled = params;
    return { rows: [], rowCount: 1 };
  });
  mockTransaction.mockReset();
  mockTransaction.mockImplementation(async (fn: (client: unknown) => unknown) =>
    fn({ query: vi.fn(async () => ({ rows: [{ id: 'req-1' }], rowCount: 1 })) }));
});

describe('the SAT download engine reads the SAT answer through the shared XML reader', () => {
  it('SolicitaDescarga: the Mensaje arrives with its numeric references decoded, and the status attributes still read', async () => {
    const op = 'SolicitaDescargaEmitidos';
    const fetchImpl = answering(envelope(
      `<${op}Response xmlns="${DES}"><${op}Result IdSolicitud="${SAT_REQUEST_ID}" RfcSolicitante="${RFC}" ` +
      `CodEstatus="5000" Mensaje="Solicitud Aceptada: c&#243;digo&#10;5000"/></${op}Response>`
    ));
    const state = await requestDownload(CTX, {
      direction: 'issued', requestType: 'CFDI', start: '2026-11-01T00:00:00', end: '2026-11-30T23:59:59',
    }, { fetchImpl, requestUrl: 'http://sat.invalid/solicita' });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(state).toMatchObject({ status: 'accepted', satRequestId: SAT_REQUEST_ID, satCode: '5000', errorKey: null });
    expect(settled?.[6]).toBe('Solicitud Aceptada: código 5000');
  });

  it('VerificaSolicitudDescarga: the Mensaje is decoded, and the state, count and package ids still read', async () => {
    const op = 'VerificaSolicitudDescarga';
    const fetchImpl = answering(envelope(
      `<${op}Response xmlns="${DES}"><${op}Result CodEstatus="5000" EstadoSolicitud="3" CodigoEstadoSolicitud="5000" ` +
      `NumeroCFDIs="12" Mensaje="Solicitud Aceptada&#10;con c&#243;digo 5000">` +
      `<IdsPaquetes>${SAT_REQUEST_ID}_01</IdsPaquetes><IdsPaquetes>${SAT_REQUEST_ID}_02</IdsPaquetes>` +
      `</${op}Result></${op}Response>`
    ));
    const state = await verifyDownload(CTX, 'req-1', { fetchImpl, verifyUrl: 'http://sat.invalid/verifica' });

    expect(state).toMatchObject({
      status: 'finished', satCode: '5000', errorKey: null, cfdiCount: 12,
      packageIds: [`${SAT_REQUEST_ID}_01`, `${SAT_REQUEST_ID}_02`],
    });
    expect(settled?.[6]).toBe('Solicitud Aceptada con código 5000');
  });

  it('Descargar: the status in the header and the package in the body still read', async () => {
    requestRow = { ...requestRow, status: 'finished', package_ids: [`${SAT_REQUEST_ID}_01`] };
    const zip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]);
    const fetchImpl = answering(envelope(
      `<RespuestaDescargaMasivaTercerosSalida xmlns="${DES}"><Paquete>${zip.toString('base64')}</Paquete></RespuestaDescargaMasivaTercerosSalida>`,
      `<s:Header><h:respuesta xmlns:h="${DES}" CodEstatus="5000" Mensaje="Solicitud Aceptada"/></s:Header>`
    ));
    const pkg = await downloadPackage(CTX, 'req-1', `${SAT_REQUEST_ID}_01`, { fetchImpl, downloadUrl: 'http://sat.invalid/descarga' });

    expect(pkg.bytes.equals(zip)).toBe(true);
  });
});
