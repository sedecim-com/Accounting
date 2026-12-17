import { query } from '../../../src/database/connection.js';

/**
 * Waits until the background SAT check that `processXMLUpload` starts for
 * `xmlDocumentId` (of `entityId`) has written its answer (MNE-001-1067, #1291).
 *
 * NOTE: the upload fires `SATValidationService.validateAndUpdate` without
 * awaiting it, and that write sets `sat_validation_status` whatever the row
 * holds. A spec that marks the CFDI itself (`sat_validation_status =
 * 'cancelled'`) right after the upload can have its mark overwritten a moment
 * later, and a run then posts the CFDI it meant to hold. CI runs with
 * SAT_STATUS_MODE as production does (on), so the answer may take a network
 * round trip and its retries; a spec stubs `fetch` with `satAnswersValid` so the
 * answer lands in milliseconds and no spec calls the real SAT. The write sets
 * `sat_validated_at` in the same UPDATE, and nothing else writes the status
 * after it, so once the column is set the spec's own UPDATE is the last word.
 * The 20 s bound stays under the suite's 30 s testTimeout, so a check that
 * never answers fails with this message, not a bare timeout.
 */
export async function satCheckSettled(entityId: string, xmlDocumentId: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const r = await query<{ at: Date | null }>(
      `SELECT sat_validated_at AS at FROM xml_documents WHERE id = $1 AND entity_id = $2`, [xmlDocumentId, entityId]
    );
    if (r.rows.length === 0) throw new Error(`xml_document ${xmlDocumentId} is not in entity ${entityId}`);
    if (r.rows[0].at) return;
    if (Date.now() >= deadline) {
      throw new Error(`the background SAT check of xml_document ${xmlDocumentId} did not answer within ${timeoutMs} ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/**
 * A `fetch` that answers every SAT status query «Vigente», as the ConsultaCFDI
 * service does (the shape of mne-001-601's stub). Install it with
 * `vi.stubGlobal('fetch', satAnswersValid)` only in the tests that need it: the
 * REST helper in servidor.ts uses the real `fetch`.
 */
export async function satAnswersValid(): Promise<Response> {
  return new Response(
    '<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body>' +
      '<ConsultaResponse xmlns="http://tempuri.org/"><ConsultaResult xmlns:a="http://schemas.datacontract.org/2004/07/Sat.Cfdi">' +
      '<a:CodigoEstatus>S - Comprobante obtenido satisfactoriamente.</a:CodigoEstatus><a:Estado>Vigente</a:Estado>' +
      '<a:EsCancelable>Cancelable sin aceptación</a:EsCancelable><a:EstatusCancelacion></a:EstatusCancelacion>' +
      '</ConsultaResult></ConsultaResponse></s:Body></s:Envelope>',
    { status: 200 }
  );
}
