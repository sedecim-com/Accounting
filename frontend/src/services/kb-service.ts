import kbIndexRaw from '@/data/kb-index.json';
import type {
  CliCommandEntry,
  FichaFull,
  KbDocFull,
  KbIndex,
  OpenApiOperation,
  PolicyCatalogEntry,
  ValidationStatus,
} from '@/types/mnemosyne';

export const kbIndex = kbIndexRaw as unknown as KbIndex;

const domainCache = new Map<string, Record<string, FichaFull>>();
let docsCache: Record<string, KbDocFull> | null = null;
let openApiCache: OpenApiOperation[] | null = null;
let cliCache: CliCommandEntry[] | null = null;
let policiesCache: PolicyCatalogEntry[] | null = null;

export async function loadDomainFichas(domainCode: string): Promise<Record<string, FichaFull>> {
  const cached = domainCache.get(domainCode);
  if (cached) return cached;
  const res = await fetch(`/kb/fichas-by-domain/${domainCode}.json`);
  if (!res.ok) throw new Error(`No se pudieron cargar las fichas del dominio ${domainCode}`);
  const data = (await res.json()) as Record<string, FichaFull>;
  domainCache.set(domainCode, data);
  return data;
}

export async function loadFichaById(fichaId: string): Promise<FichaFull | null> {
  const entry = kbIndex.fichas.find((f) => f.id === fichaId);
  if (!entry) return null;
  const domainMap = await loadDomainFichas(entry.dominioCode);
  return domainMap[fichaId] ?? null;
}

export async function loadAllDocs(): Promise<Record<string, KbDocFull>> {
  if (docsCache) return docsCache;
  const res = await fetch('/kb/docs.json');
  if (!res.ok) throw new Error('No se pudieron cargar los documentos de la base de conocimiento');
  docsCache = (await res.json()) as Record<string, KbDocFull>;
  return docsCache;
}

export async function loadDocById(docId: string): Promise<KbDocFull | null> {
  const all = await loadAllDocs();
  return all[docId] ?? null;
}

export async function loadOpenApiCatalog(): Promise<OpenApiOperation[]> {
  if (openApiCache) return openApiCache;
  const res = await fetch('/kb/openapi-catalog.json');
  if (!res.ok) throw new Error('No se pudo cargar el catálogo OpenAPI');
  openApiCache = (await res.json()) as OpenApiOperation[];
  return openApiCache;
}

export async function loadCliCatalog(): Promise<CliCommandEntry[]> {
  if (cliCache) return cliCache;
  const res = await fetch('/kb/cli-catalog.json');
  if (!res.ok) throw new Error('No se pudo cargar el catálogo CLI');
  cliCache = (await res.json()) as CliCommandEntry[];
  return cliCache;
}

export async function loadPoliciesCatalog(): Promise<PolicyCatalogEntry[]> {
  if (policiesCache) return policiesCache;
  const res = await fetch('/kb/policies-catalog.json');
  if (!res.ok) throw new Error('No se pudo cargar el catálogo de políticas');
  policiesCache = (await res.json()) as PolicyCatalogEntry[];
  return policiesCache;
}

export function resolveWikilinkTarget(rawTarget: string): { route: string; title: string; kind: 'ficha' | 'doc' } | null {
  const clean = rawTarget.split('#')[0].split('|')[0].trim();
  if (!clean) return null;
  const hit = kbIndex.noteLookup[clean];
  if (!hit) return null;
  return {
    kind: hit.kind,
    title: hit.title,
    route: hit.kind === 'ficha' ? `/conocimiento/ficha/${hit.id}` : `/conocimiento/doc/${hit.id}`,
  };
}

// Local validation persistence (so accountants can mark fichas confirmed / requires change)
export interface FichaValidationRecord {
  status: ValidationStatus;
  reviewer: string;
  notes: string;
  updatedAt: string;
}

const VALIDATION_STORAGE_KEY = 'mnemosyne_ficha_validations_v1';

export function loadValidationOverrides(): Record<string, FichaValidationRecord> {
  try {
    // NOTE: pre-rename key is still read so reviewer decisions survive.
    const raw =
      localStorage.getItem(VALIDATION_STORAGE_KEY) ?? localStorage.getItem('mnemosine_ficha_validations_v1');
    return raw ? (JSON.parse(raw) as Record<string, FichaValidationRecord>) : {};
  } catch {
    return {};
  }
}

export function saveValidationOverride(
  fichaId: string,
  record: FichaValidationRecord,
): Record<string, FichaValidationRecord> {
  const current = loadValidationOverrides();
  const next = { ...current, [fichaId]: record };
  localStorage.setItem(VALIDATION_STORAGE_KEY, JSON.stringify(next));
  return next;
}

export function exportValidationsAsMarkdown(records: Record<string, FichaValidationRecord>): string {
  const entries = Object.entries(records).sort(([a], [b]) => a.localeCompare(b));
  const lines = [
    '---',
    'tipo: exportacion-validaciones',
    `commit_base: ${kbIndex.commit}`,
    `generado: ${new Date().toISOString()}`,
    '---',
    '# Decisiones de validación — Mnemosyne',
    '',
    '| Ficha | Tarea | Estado | Responsable | Notas | Fecha |',
    '| --- | --- | --- | --- | --- | --- |',
  ];
  for (const [id, rec] of entries) {
    const ficha = kbIndex.fichas.find((f) => f.id === id);
    const nota = ficha ? `[[${ficha.nota}]]` : id;
    const tarea = ficha ? ficha.tarea : '';
    lines.push(
      `| ${nota} | ${tarea} | ${rec.status} | ${rec.reviewer || '—'} | ${(rec.notes || '—').replace(/\n/g, ' ')} | ${rec.updatedAt.slice(0, 10)} |`,
    );
  }
  return lines.join('\n');
}
