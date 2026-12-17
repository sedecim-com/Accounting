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
 * round trip and its retries. The write sets `sat_validated_at` in the same
 * UPDATE, and nothing else writes the status after it, so once the column is
 * set the spec's own UPDATE is the last word.
 */
export async function satCheckSettled(entityId: string, xmlDocumentId: string, timeoutMs = 45_000): Promise<void> {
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
