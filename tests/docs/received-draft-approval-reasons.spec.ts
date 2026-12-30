import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// ============================================================
// MNE-001-1017 (#1073) · the agent manual names every reason the approval of
// a draft bound to a received CFDI rolls back, and states no count of them.
//
// The manual said «Tres cosas» while the code had grown to more: the currency
// (MNE-001-894), the relations 04 and 07 (MNE-001-999, 1027, 1032), the bank
// payment in another currency. This spec reads the functions the approval
// runs (draft-service.ts → registrarFacturaDeBorradorAprobado) and holds the
// list both ways: a refusal the code raises that the table below does not
// name is red, and so is a reason the code no longer raises. Each reason
// carries the panel key or command the manual must print for it.
// ============================================================

const ROOT = path.resolve(__dirname, '../..');
const SOURCE = path.join(ROOT, 'src/services/xml-ingestion/pre-registration-service.ts');
const MANUAL = path.join(ROOT, 'docs/wiki/Manual-Trabajar-con-el-agente.md');

/** What the approval runs before the entry is posted; any throw rolls it back. */
const APPROVAL_FUNCTIONS = [
  'registrarFacturaDeBorradorAprobado',
  'receivedRelationRefusal',
  'receivedFxOf',
  'linesPerConcept',
  'insertarFacturaDePreRegistro',
] as const;

const REJECT_DRAFT = '`r` en `mnemosyne review`';

/**
 * Each refusal those functions raise, and what the manual's passage must say
 * for it: the key of the panel or the command that resolves it.
 * `CFDI_REQUIERE_DECISION` is a family: its keys are the reasons.
 */
const REASONS: Record<string, readonly string[]> = {
  CFDI_ALREADY_BILLED: [REJECT_DRAFT],
  CFDI_REQUIERE_DECISION: [],
  'error.CFDI_REQUIERE_DECISION.received_substitutes_live_bill': ['`mnemosyne bill void <gasto> --reason "..."`'],
  'error.CFDI_REQUIERE_DECISION.received_substitutes_live_bill_through': ['`mnemosyne bill void <gasto> --reason "..."`'],
  'error.CFDI_REQUIERE_DECISION.received_substituted_by': ['`mnemosyne bill inbox run <id> --action reject --reason "..."`'],
  'error.CFDI_REQUIERE_DECISION.received_substituted_through': ['`mnemosyne bill inbox run <id> --action reject --reason "..."`'],
  'error.CFDI_REQUIERE_DECISION.received_applies_advance': ['relación `07`'],
  'error.CFDI_REQUIERE_DECISION.received_foreign_currency': ['`received_cfdi_exchange_rate`'],
  'error.CFDI_REQUIERE_DECISION.received_rate_not_stated': ['`document_rate`'],
  FX_RATE_MISSING: ['`mnemosyne fx rate set`'],
  'error.CFDI_REQUIERE_DECISION.received_foreign_paid_draft': ['`payment create`'],
  POLICY_VALUE_UNKNOWN: ['`mnemosyne pending define <clave>`'],
  'error.POLICY_VALUE_UNKNOWN': ['`mnemosyne pending define <clave>`'],
  CFDI_RECONCILIATION_FAILED: [],
  'error.CFDI_RECONCILIATION_FAILED.received': ['`cfdi_tolerancia_cuadre`', '`mnemosyne bill inbox run <id>`', 'IEPS'],
  // One line of the list that message carries, not a refusal of its own.
  'error.CFDI_RECONCILIATION_FAILED.received_figure': [],
  BILL_LINES_DO_NOT_MATCH_CONCEPTS: ['`lineas_factura_desde = conceptos_cfdi`'],
  CFDI_ISSUED_BY_ENTITY: [REJECT_DRAFT],
  ProveedorNuevoSinAutorizar: ["`mnemosyne vendor create '<razón social>' --tax-id <RFC>`", '`proveedor_desconocido_al_aprobar`'],
  ValidationError: ["`mnemosyne vendor create '<razón social>' --tax-id <RFC>`"],
};

function body(source: string, name: string): string {
  const at = source.search(new RegExp(`function ${name}[(<]`));
  expect(at, `${name} is not in pre-registration-service.ts`).toBeGreaterThanOrEqual(0);
  return source.slice(at, source.indexOf('\n}\n', at));
}

/** Every refusal a piece of source raises, by key, by code or by class. */
function refusalsIn(text: string): Set<string> {
  const found = new Set<string>();
  for (const m of text.matchAll(/'(error\.[A-Za-z_]+(?:\.[A-Za-z_]+)*)'/g)) found.add(m[1]);
  for (const m of text.matchAll(/new AccountingError\(\s*'([A-Z_]+)'/g)) found.add(m[1]);
  for (const m of text.matchAll(/\.code === '([A-Z_]+)'/g)) found.add(m[1]);
  for (const m of text.matchAll(/new (ValidationError|ProveedorNuevoSinAutorizar)\(/g)) found.add(m[1]);
  return found;
}

/** The passage on a draft bound to a received CFDI, up to the next heading. */
function passage(): string {
  const text = fs.readFileSync(MANUAL, 'utf8');
  const from = text.indexOf('**Un borrador que viene de un CFDI recibido crea la factura del proveedor al aprobarlo**');
  expect(from, 'the passage on a received CFDI draft is gone').toBeGreaterThanOrEqual(0);
  return text.slice(from, text.indexOf('\n### ', from));
}

describe('the reasons an approval of a received-CFDI draft rolls back', () => {
  const source = fs.readFileSync(SOURCE, 'utf8');
  const raised = new Set(APPROVAL_FUNCTIONS.flatMap((name) => [...refusalsIn(body(source, name))]));

  it('every refusal the approval raises is a named reason, and every named reason is still raised', () => {
    expect([...raised].filter((r) => !(r in REASONS)), 'raised by the code, missing from REASONS and the manual').toEqual([]);
    expect(Object.keys(REASONS).filter((r) => !raised.has(r)), 'in REASONS, no longer raised by the code').toEqual([]);
  });

  it('the manual prints the key or command of each reason', () => {
    const text = passage();
    const missing = Object.entries(REASONS).flatMap(([reason, says]) =>
      says.filter((s) => !text.includes(s)).map((s) => `${reason}: ${s}`)
    );
    expect(missing).toEqual([]);
  });

  it('the manual states no count of them, which would go stale', () => {
    const counts = passage().match(/\b(?:dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|\d+) (?:cosas|motivos|razones|casos)\b/gi);
    expect(counts).toBeNull();
  });

  it('reads refusals by key, code and class, so the guard is not vacuous', () => {
    expect(refusalsIn(`throw new AccountingError('X_Y', { key: 'error.X_Y.z' }); if (e.code === 'W') throw new ValidationError('v');`))
      .toEqual(new Set(['error.X_Y.z', 'X_Y', 'W', 'ValidationError']));
    expect(raised.size).toBeGreaterThan(10);
  });
});
