import { CFDIParser } from './cfdi-parser.js';
import { TIPO_RELACION, relatedUuids } from './cfdi-facts.js';
import type { Queryable } from '../../utils/sequence.js';

// ============================================================
// MNE-001-1032 (#1073) · THE CHAIN OF SUBSTITUTIONS (TipoRelacion 04) OF ONE
// ISSUER. A CFDI that substitutes another is issued first and the original is
// then cancelled with reason 01 naming it (the SAT's Anexo 20 filling guide,
// question 42), so in A ← B ← C, where each node 04 names only the one before
// it, A and B are cancelled and C is the operation. Both sides read the chain
// here: the received doors (receivedRelationRefusal) and the issued core
// (registerIssuedInvoice).
// ============================================================

/** A CFDI of the issuer that names others under a node 04: its UUID, those it names (lower case), and whether a person rejected it. */
export interface SubstitutionLink {
  uuid: string;
  names: string[];
  rejected: boolean;
}

/** A CFDI reached along the chain, lower case, and the UUIDs of the CFDIs between it and the start, in order. */
export interface ChainHop {
  uuid: string;
  through: string[];
}

// A node 04 with either quote, as the XML may write it; the parsed node decides.
const NODE_04 = `TipoRelacion\\s*=\\s*["']04`;

/**
 * The issuer's type I CFDIs of the entity that carry a node 04, but the one at
 * `xmlDocumentId`, in the order they were imported: ONE query, bounded by
 * the entity and the issuer RFC (both indexed), whatever the length of the chain.
 * The regex only narrows; the parser reads the nodes.
 */
export async function substitutionLinks(
  db: Queryable,
  entityId: string,
  issuerRfc: string,
  xmlDocumentId: string
): Promise<SubstitutionLink[]> {
  const { rows } = await db.query<{ cfdi_uuid: string; xml_content: string; rejected: boolean }>(
    `SELECT x.cfdi_uuid, x.xml_content,
            EXISTS (SELECT 1 FROM pre_registrations p
                     WHERE p.xml_document_id = x.id AND p.entity_id = x.entity_id AND p.status = 'rejected') AS rejected
       FROM xml_documents x
      WHERE x.entity_id = $1 AND x.emisor_rfc = $2 AND x.id <> $3 AND x.document_type = 'cfdi_ingreso'
        AND x.xml_content ~ $4
      ORDER BY x.imported_at, x.cfdi_uuid COLLATE "C"`,
    [entityId, issuerRfc, xmlDocumentId, NODE_04]
  );
  const parser = new CFDIParser();
  return rows
    .map((r) => ({
      uuid: r.cfdi_uuid,
      names: relatedUuids({ relations: parser.parse(r.xml_content).cfdiRelacionados }, TIPO_RELACION.SUSTITUCION).map((u) => u.toLowerCase()),
      rejected: r.rejected,
    }))
    .filter((l) => l.names.length > 0);
}

/**
 * Every CFDI that `self` substitutes, directly (`named`, its own nodes 04) or
 * through the issuer's links, nearest first. A UUID is visited once, so a
 * cycle ends the walk.
 */
export function substitutedChain(self: string, named: string[], links: SubstitutionLink[]): ChainHop[] {
  const byUuid = new Map(links.map((l) => [l.uuid.toLowerCase(), l]));
  const seen = new Set([self.toLowerCase()]);
  const hops: ChainHop[] = [];
  const visit = (uuid: string, through: string[]) => {
    if (seen.has(uuid)) return;
    seen.add(uuid);
    hops.push({ uuid, through });
  };
  named.forEach((u) => visit(u.toLowerCase(), []));
  for (let i = 0; i < hops.length; i++) {
    const link = byUuid.get(hops[i].uuid);
    link?.names.forEach((u) => visit(u, [...hops[i].through, link.uuid]));
  }
  return hops;
}

/**
 * The nearest CFDI that substitutes `self` and that nobody rejected, walking
 * through rejected ones: a rejected B does not release A while C, which
 * substitutes B, stands. Null when none does.
 */
export function standingSubstitute(self: string, links: SubstitutionLink[]): ChainHop | null {
  const seen = new Set([self.toLowerCase()]);
  const queue: ChainHop[] = [{ uuid: self.toLowerCase(), through: [] }];
  for (let i = 0; i < queue.length; i++) {
    for (const link of links) {
      const uuid = link.uuid.toLowerCase();
      if (seen.has(uuid) || !link.names.includes(queue[i].uuid)) continue;
      if (!link.rejected) return { uuid: link.uuid, through: queue[i].through };
      seen.add(uuid);
      queue.push({ uuid, through: [...queue[i].through, link.uuid] });
    }
  }
  return null;
}
