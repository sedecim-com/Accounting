import { CFDIParser } from '../../src/services/xml-ingestion/cfdi-parser.js';

/** That XML, as the inbox takes them in: read, and with totals that add up. One it would refuse proves nothing past the door. */
export function acceptedCfdi(xml: string): string {
  const parser = new CFDIParser();
  const { valid, errors } = parser.validate(parser.parseIncoming(xml));
  if (!valid) throw new Error(`The inbox refuses this test CFDI: ${errors.join('; ')}`);
  return xml;
}
