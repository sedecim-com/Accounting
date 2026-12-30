import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

// ============================================================
// MNE-001-699 (#1398) · the six root read leaves take the kernel's output
// options and answer in its envelope: entities, sessions, drafts, whoami,
// prompt-size and compact.
//
// Run over the shipped `program`, so the root hook, `reportError` and the exit
// code take part; only what reads the database, the credential or the model's
// prompt is mocked. The texts below were read off the code from before the
// change and pass on it: with no option each leaf prints the same bytes. All
// data is synthetic.
//
// `stdout.write`, `process.exit` and the selector of the entity are replaced
// here. That the bytes reach a slow reader, and which entity is read, is in
// tests/integration/mne-001-699-root-leaves-real-binary.int.spec.ts.
// ============================================================

const world = vi.hoisted(() => {
  // `entities` reads the pinned entity from the state file of the home folder.
  const home = `${process.env.TMPDIR ?? '/tmp'}/mne-699-${process.pid}-${Date.now()}`;
  const realHome = process.env.HOME;
  process.env.HOME = home;
  return {
    home, realHome,
    entities: [] as unknown[], sessions: [] as unknown[], drafts: [] as Array<{ status: string }>,
    token: null as unknown, session: null as unknown, messages: [] as unknown[], tools: [] as unknown[],
  };
});

vi.mock('../../src/database/connection.js', async (o) => ({ ...(await o<Record<string, unknown>>()),
  initDatabase: vi.fn(async () => ({ tunneled: false })), closeDatabase: vi.fn(async () => undefined),
  currentTenant: () => undefined, query: vi.fn(async () => ({ rows: [], rowCount: 0 })) }));
vi.mock('../../src/ai/context.js', async (o) => ({ ...(await o<Record<string, unknown>>()),
  bootstrapTenant: () => undefined, listEntities: vi.fn(async () => world.entities), estadoDelInquilino: vi.fn(async () => 'activo'),
  resolveEntity: vi.fn(async () => ({ tenantId: 't1', entityId: 'e1', entityName: 'Entidad Sintetica SA', taxId: 'ESI010101AA1', currency: 'MXN', country: 'MX' })) }));
vi.mock('../../src/ai/session-store.js', async (o) => ({ ...(await o<Record<string, unknown>>()),
  listSessions: vi.fn(async (_c: unknown, limit: number = 20) => world.sessions.slice(0, limit)),
  getSession: vi.fn(async () => world.session), latestSession: vi.fn(async () => world.session), getSessionMessages: vi.fn(async () => world.messages) }));
vi.mock('../../src/ai/draft-service.js', async (o) => ({ ...(await o<Record<string, unknown>>()),
  listDrafts: vi.fn(async (_c: unknown, status?: string) => world.drafts.filter((d) => status === undefined || d.status === status)) }));
vi.mock('../../src/auth/token-store.js', async (o) => ({ ...(await o<Record<string, unknown>>()),
  credentialsPath: '/home/u/SENTINEL-PATH/credentials.json', loadToken: vi.fn(async () => world.token) }));
vi.mock('../../src/services/policy/today.js', async (o) => ({ ...(await o<Record<string, unknown>>()), zoneFor: vi.fn(async () => 'America/Mexico_City') }));
vi.mock('../../src/ai/tools/docs-tools.js', async (o) => ({ ...(await o<Record<string, unknown>>()), docsIndex: () => 'D'.repeat(100) }));
vi.mock('../../src/ai/system-prompt.js', async (o) => ({ ...(await o<Record<string, unknown>>()),
  buildSystemBlocks: vi.fn(async () => [{ type: 'text', text: 'R'.repeat(400) + 'D'.repeat(100) + 'C'.repeat(200) }, { type: 'text', text: 'V'.repeat(41) }]) }));
vi.mock('../../src/ai/tools/index.js', async (o) => ({ ...(await o<Record<string, unknown>>()), buildTools: vi.fn(() => world.tools) }));
vi.mock('../../src/cli/rls-bypass-notice.js', () => ({ noticeRlsBypassOnce: vi.fn(async () => undefined) }));

import type { Command } from 'commander';
import { program, reportError } from '../../src/cli/mnemosine.js';
import { exitCodeFor } from '../../src/cli/kernel/index.js';
import { errorEnvelope, isInternal } from '../../src/cli/kernel/error-envelope.js';
import { olvidarInquilinoDeLaSesion, resolveEntity } from '../../src/ai/context.js';
import { getSession, latestSession } from '../../src/ai/session-store.js';
import { initDatabase } from '../../src/database/connection.js';
import { listDrafts } from '../../src/ai/draft-service.js';
import { resetLanguage, setLanguage } from '../../src/i18n/index.js';

type Lang = 'en' | 'es';
interface Ran { out: string; err: string; code: number | undefined }
interface Envelope { schema: number; count: number; total?: number; truncated?: boolean; rows: Array<Record<string, unknown>> }

/** One invocation of the shipped program. The first exit is the one of the process. */
async function cli(argv: string[], lang: Lang = 'en'): Promise<Ran> {
  const all = (c: Command): Command[] => [c, ...c.commands.flatMap(all)];
  for (const c of all(program)) for (const o of c.options) c.setOptionValue(o.attributeName(), o.defaultValue);
  olvidarInquilinoDeLaSesion();
  setLanguage(lang);
  const ran: Ran = { out: '', err: '', code: undefined };
  const to = (k: 'out' | 'err') => ((s: unknown) => { ran[k] += String(s); return true; }) as never;
  const line = (k: 'out' | 'err') => (...a: unknown[]) => { ran[k] += `${a.join(' ')}\n`; };
  const spies = [
    vi.spyOn(process.stdout, 'write').mockImplementation(to('out')), vi.spyOn(process.stderr, 'write').mockImplementation(to('err')),
    vi.spyOn(console, 'log').mockImplementation(line('out')), vi.spyOn(console, 'error').mockImplementation(line('err')),
    vi.spyOn(process, 'exit').mockImplementation(((code: number) => { ran.code ??= code; }) as never),
  ];
  try {
    // An error that leaves the action is reported as the entry block does.
    await program.parseAsync(['node', 'mnemosine', ...argv]).catch((err: unknown) => { reportError(err); ran.code ??= exitCodeFor(err); });
  } finally {
    for (const s of spies) s.mockRestore();
  }
  return ran;
}
const envelope = (r: Ran): Envelope => JSON.parse(r.out) as Envelope;
const lastLine = (s: string): string => s.trimEnd().split('\n').at(-1) ?? '';

const E_MX = '11111111-1111-4111-8111-111111111111';
const E_US = '22222222-2222-4222-8222-222222222222';
const S1 = '33333333-3333-4333-8333-333333333331';
const S2 = '33333333-3333-4333-8333-333333333332';
const draft = (id: string, status: string) => ({
  id, status, ai_confidence: 0.92, ai_reasoning: 'renta', ai_model: 'm1', origin: null, created_at: new Date('2026-11-03T18:00:00Z'),
  payload: { entry_date: '2026-11-03', description: `Renta ${id}`, lines: [{ account_code: '6100', debit: 1000 }, { account_code: '1150', debit: 160 }, { account_code: '1020', credit: 1160 }] },
});
const ISSUER = 'https://id.example.test';
const EXPIRES = new Date('2026-12-29T12:42:00.000Z');

beforeAll(() => {
  fs.mkdirSync(path.join(world.home, '.mnemosine'), { recursive: true });
  fs.writeFileSync(path.join(world.home, '.mnemosine', 'state.json'), JSON.stringify({ entityId: E_MX }));
});
afterAll(() => {
  fs.rmSync(world.home, { recursive: true, force: true });
  if (world.realHome === undefined) delete process.env.HOME; else process.env.HOME = world.realHome;
});
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-29T12:00:00.000Z') });
  world.entities = [
    { id: E_MX, name: 'Comercial Sintetica SA', tenant_id: 't1', tax_id: 'CSI010101AA1', incorporation_country: 'MX', functional_currency: 'MXN', accounting_standard: 'mx_nif', language: null },
    { id: E_US, name: 'Synthetic Trading LLC', tenant_id: 't1', tax_id: '12-3456789', incorporation_country: 'US', functional_currency: 'USD', accounting_standard: 'us_gaap', language: null },
  ];
  const stored = { tenant_id: 'SENTINEL-TENANT', entity_id: 'SENTINEL-ENTITY', terminal_key: 'SENTINEL-TERMINAL', created_at: new Date('2026-12-31T20:00:00Z'), total: 2 };
  world.sessions = [
    { ...stored, id: S1, title: 'Cierre de noviembre', provider: 'anthropic', model: 'm1', message_count: 2, last_active_at: new Date('2026-12-31T23:30:00Z') },
    { ...stored, id: S2, title: null, provider: 'hermes', model: 'h', message_count: 1, last_active_at: new Date('2026-12-30T15:00:00Z') },
  ];
  world.drafts = [draft('d1', 'pending_review'), draft('d2', 'approved'), draft('d3', 'rejected')];
  world.token = { accessToken: 'SENTINEL-ACCESS', refreshToken: 'SENTINEL-REFRESH', expiresAt: EXPIRES.getTime(), issuer: ISSUER };
  world.tools = [];
  world.session = { id: 's1', title: 'Cierre de noviembre' };
  // 39 × 400 characters and one of 33,780: 3,900 + 8,445 = 12,345 tokens.
  world.messages = Array.from({ length: 40 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: 'x'.repeat(i === 39 ? 33_780 : 400), tool_calls: null }));
});
afterEach(() => { vi.useRealTimers(); resetLanguage(); });

interface Leaf {
  argv: string[];
  /** What it prints with no option, and what goes to stderr with it. */
  text: Record<Lang, string>;
  note?: Record<Lang, string>;
  rows: Array<Record<string, unknown>>;
  total?: number;
  /** The fields its --json had before the envelope, still there. */
  legacy?: Record<string, unknown>;
  /** The column --quiet prints. */
  id: string;
}

const RENAMED = {
  en: '`mnemosine entities` is now `mnemosine entity list`; the old name still works.\n',
  es: '`mnemosine entities` ahora es `mnemosine entity list`; el nombre anterior sigue funcionando.\n',
};
const section = (name: string, chars: number, tokens: number, cached: boolean) => ({ kind: 'section', name, chars, tokens, cached });
const sum = (name: string, chars: number, tokens: number) => ({ kind: 'total', name, chars, tokens, cached: null });

const LEAVES: Record<string, Leaf> = {
  entities: {
    argv: ['entities'],
    text: {
      en: `Comercial Sintetica SA  (CSI010101AA1, MX, MXN)
  id: ${E_MX}
Synthetic Trading LLC  (12-3456789, US, USD)
  id: ${E_US}
`,
      es: `Comercial Sintetica SA  (CSI010101AA1, MX, MXN)
  id: ${E_MX}
Synthetic Trading LLC  (12-3456789, US, USD)
  id: ${E_US}
`,
    },
    note: RENAMED,
    rows: [
      { id: E_MX, name: 'Comercial Sintetica SA', tax_id: 'CSI010101AA1', country: 'MX', currency: 'MXN', standard: 'mx_nif', active: '*', language: 'es-MX' },
      { id: E_US, name: 'Synthetic Trading LLC', tax_id: '12-3456789', country: 'US', currency: 'USD', standard: 'us_gaap', active: '', language: 'en-US' },
    ],
    total: 2, id: 'id',
  },
  sessions: {
    argv: ['sessions'],
    text: {
      en: `Cierre de noviembre  (2026-12-31 17:30 · anthropic · m1 · 2 messages)\n  id: ${S1}\n(untitled)  (2026-12-30 09:00 · hermes · h · 1 message)\n  id: ${S2}\n`,
      es: `Cierre de noviembre  (2026-12-31 17:30 · anthropic · m1 · 2 mensajes)\n  id: ${S1}\n(sin título)  (2026-12-30 09:00 · hermes · h · 1 mensaje)\n  id: ${S2}\n`,
    },
    rows: [
      { id: S1, title: 'Cierre de noviembre', provider: 'anthropic', model: 'm1', message_count: 2, last_active_at: '2026-12-31T23:30:00.000Z' },
      { id: S2, title: null, provider: 'hermes', model: 'h', message_count: 1, last_active_at: '2026-12-30T15:00:00.000Z' },
    ],
    total: 2, id: 'id',
  },
  drafts: {
    argv: ['drafts'],
    text: {
      en: '⏳ 2026-11-03  Renta d1  (3 lines · conf 0.92 · pending_review · d1)\n✔ 2026-11-03  Renta d2  (3 lines · conf 0.92 · approved · d2)\n✘ 2026-11-03  Renta d3  (3 lines · conf 0.92 · rejected · d3)\n',
      es: '⏳ 2026-11-03  Renta d1  (3 líneas · confianza 0.92 · pending_review · d1)\n✔ 2026-11-03  Renta d2  (3 líneas · confianza 0.92 · approved · d2)\n✘ 2026-11-03  Renta d3  (3 líneas · confianza 0.92 · rejected · d3)\n',
    },
    rows: ([['d1', 'pending_review'], ['d2', 'approved'], ['d3', 'rejected']] as const).map(([id, status]) => ({
      id, status, entry_date: '2026-11-03', description: `Renta ${id}`, lines: 3, total: '1160.00', confidence: '0.92', cfdi_uuid: '',
    })),
    total: 3, id: 'id',
  },
  whoami: {
    argv: ['whoami'],
    text: {
      en: `Provider: ${ISSUER}\nValid for 42 more min (renewable).\n`,
      es: `Proveedor: ${ISSUER}\nSirve 42 min más (renovable).\n`,
    },
    rows: [{ issuer: ISSUER, valid: true, renewable: true, expires_at: '2026-12-29T12:42:00.000Z' }],
    id: 'issuer',
  },
  'prompt-size': {
    argv: ['prompt-size'],
    text: {
      en: `
Prompt budget (offline estimate, ~4 chars/token)

System blocks
  role instructions (stable)               400 ch  ~    100 tok  [cached]
  docs index (stable)                      100 ch  ~     25 tok  [cached]
  chart of accounts (stable)               200 ch  ~     50 tok  [cached]
  volatile block (entity + date)            41 ch  ~     11 tok  [uncached]

Tool schemas (top 0 of 0, largest first)
  all tools (0)                              0 ch  ~      0 tok  [cached]

Total
  cached prefix (tools + stable)           700 ch  ~    175 tok
  uncached (volatile)                       41 ch  ~     11 tok
  TOTAL                                    741 ch  ~    186 tok

`,
      es: `
Presupuesto del prompt (estimación sin conexión, ~4 caracteres/token)

Bloques del sistema
  instrucciones del rol (estables)         400 ch  ~    100 tok  [en caché]
  índice de documentos (estable)           100 ch  ~     25 tok  [en caché]
  catálogo de cuentas (estable)            200 ch  ~     50 tok  [en caché]
  bloque volátil (entidad + fecha)          41 ch  ~     11 tok  [sin caché]

Esquemas de herramientas (0 más grandes de 0, de mayor a menor)
  todas las herramientas (0)                 0 ch  ~      0 tok  [en caché]

Total
  en caché (herramientas + estable)        700 ch  ~    175 tok
  sin caché (volátil)                       41 ch  ~     11 tok
  TOTAL                                    741 ch  ~    186 tok

`,
    },
    rows: [
      section('role instructions (stable)', 400, 100, true), section('docs index (stable)', 100, 25, true),
      section('chart of accounts (stable)', 200, 50, true), section('volatile block (entity + date)', 41, 11, false),
      sum('tools', 0, 0), sum('cached', 700, 175), sum('uncached', 41, 11), sum('total', 741, 186),
    ],
    legacy: {
      sections: [
        { label: 'role instructions (stable)', chars: 400, tokens: 100, cached: true }, { label: 'docs index (stable)', chars: 100, tokens: 25, cached: true },
        { label: 'chart of accounts (stable)', chars: 200, tokens: 50, cached: true }, { label: 'volatile block (entity + date)', chars: 41, tokens: 11, cached: false },
      ],
      tools: [], toolsTotal: { chars: 0, tokens: 0 },
      cached: { chars: 700, tokens: 175 }, uncached: { chars: 41, tokens: 11 }, total: { chars: 741, tokens: 186 },
    },
    id: 'name',
  },
  compact: {
    argv: ['compact', '--keep', '8000'],
    text: {
      en: `
Compaction dry-run (offline estimate, ~4 chars/token)
  session   s1  — Cierre de noviembre
  transcript 40 messages, ~12,345 tokens
  keep tail  ~8,000 tokens (intact)

  A live /compact would:
    summarize 39 older messages (~3,900 tokens)
    keep 1 recent message (~8,445 tokens)

  Dry-run only: compaction rewrites the MODEL'S in-flight view, so it runs inside chat (/compact). The Postgres transcript is never modified.

`,
      es: `
Ensayo de compactación (estimación sin conexión, ~4 caracteres/token)
  sesión        s1  — Cierre de noviembre
  transcripción 40 mensajes, ~12,345 tokens
  cola reciente ~8,000 tokens (intactos)

  Un /compact real haría esto:
    resumiría 39 mensajes antiguos (~3,900 tokens)
    conservaría 1 mensaje reciente (~8,445 tokens)

  Sólo ensayo: la compactación reescribe la vista en curso del MODELO, así que corre dentro del chat (/compact). La transcripción de Postgres nunca se modifica.

`,
    },
    rows: [{ session_id: 's1', title: 'Cierre de noviembre', messages: 40, transcript_tokens: 12345, keep_recent_tokens: 8000,
      drop_messages: 39, drop_tokens: 3900, keep_messages: 1, keep_tokens: 8445 }],
    legacy: { sessionId: 's1', title: 'Cierre de noviembre', messages: 40, totalTokens: 12345, keepRecentTokens: 8000, plan: { cutIndex: 39, dropTokens: 3900, keepTokens: 8445 } },
    id: 'session_id',
  },
};

const FORMATS = ['json', 'ndjson', 'csv', 'tsv', 'md'] as const;
const LANGS = ['en', 'es'] as const;

describe.each(Object.entries(LEAVES))('%s', (_name, leaf) => {
  it.each(LANGS)('with no option prints what it printed before, byte for byte (%s)', async (lang) => {
    expect(await cli(leaf.argv, lang)).toEqual({ out: leaf.text[lang], err: leaf.note?.[lang] ?? '', code: 0 });
  });

  it.each(LANGS)('--format table typed prints the same text (%s)', async (lang) => {
    expect(await cli([...leaf.argv, '--format', 'table'], lang)).toEqual({ out: leaf.text[lang], err: leaf.note?.[lang] ?? '', code: 0 });
  });

  it('--json prints one document, the envelope of the kernel, and nothing else on stdout', async () => {
    const r = await cli([...leaf.argv, '--json']);
    expect(envelope(r)).toEqual({
      schema: 1, count: leaf.rows.length, ...(leaf.total === undefined ? {} : { total: leaf.total, truncated: false }), rows: leaf.rows, ...leaf.legacy,
    });
    expect(r.err).toBe(leaf.note?.en ?? '');
    expect(r.code).toBe(0);
  });

  it('--format json is --json, and no machine format changes a byte with the language', async () => {
    const json = (await cli([...leaf.argv, '--json'])).out;
    expect((await cli([...leaf.argv, '--format', 'json'])).out).toBe(json);
    for (const format of FORMATS) {
      const en = await cli([...leaf.argv, '--format', format]);
      expect(en.code, format).toBe(0);
      expect(en.out, format).not.toBe('');
      expect((await cli([...leaf.argv, '--format', format], 'es')).out, format).toBe(en.out);
    }
  });

  it('ndjson, csv, --fields and -q give the record', async () => {
    const cols = Object.keys(leaf.rows[0]);
    const ndjson = (await cli([...leaf.argv, '--format', 'ndjson'])).out;
    expect(ndjson.trimEnd().split('\n').map((l) => JSON.parse(l) as unknown)).toEqual(leaf.rows);
    const csv = (await cli([...leaf.argv, '--format', 'csv'])).out.trimEnd().split('\n');
    expect(csv[0]).toBe(cols.join(','));
    expect(csv).toHaveLength(leaf.rows.length + 1);
    expect((await cli([...leaf.argv, '--fields'])).out).toBe(`${cols.join('\n')}\n`);
    const picked = envelope(await cli([...leaf.argv, '--fields', leaf.id, '--json']));
    expect(picked.rows).toEqual(leaf.rows.map((r) => ({ [leaf.id]: r[leaf.id] })));
    // --fields asks for columns of the rows: what the old shape had stays out.
    expect(Object.keys(picked).filter((k) => !['schema', 'count', 'total', 'truncated', 'rows'].includes(k))).toEqual([]);
    expect((await cli([...leaf.argv, '-q'])).out).toBe(leaf.rows.map((r) => `${String(r[leaf.id])}\n`).join(''));
  });

  it('-o writes the record to the file and nothing to stdout', async () => {
    const file = path.join(world.home, `${leaf.argv[0]}.json`);
    const r = await cli([...leaf.argv, '--json', '-o', file]);
    expect(r).toMatchObject({ out: '', code: 0 });
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ rows: leaf.rows });
  });

  it.each(LANGS)('-o with an empty destination is a usage error, and what it would have saved is not printed (%s)', async (lang) => {
    const sentence = { en: '-o/--output came with an empty destination. Name where to write.', es: '-o/--output llegó con el destino vacío. Di dónde escribir.' }[lang];
    for (const empty of [['-o', ''], ['--output='], ['--output', ''], ['-o', 'x.json', '-o', '']]) {
      for (const json of [['--json'], ['--format', 'json'], ['--format', 'ndjson']]) {
        const r = await cli([...leaf.argv, ...json, ...empty], lang);
        expect(r, [...json, ...empty].join(' ')).toMatchObject({ out: '', code: 2 });
        expect(JSON.parse(r.err)).toEqual({ schema: 'mnemosine.error/1', exit_code: 2, key: 'cli.output.empty_destination', params: {}, message: sentence, remedy: null });
      }
      for (const prose of [[], ['--format', 'table'], ['--format', 'csv'], ['-q'], ['--fields']]) {
        expect(await cli([...leaf.argv, ...prose, ...empty], lang), [...prose, ...empty].join(' ')).toEqual({ out: '', err: `\n${sentence}\n`, code: 2 });
      }
    }
  });

  it('an unknown format is a usage error with nothing on stdout', async () => {
    expect(await cli([...leaf.argv, '--format', 'xml'])).toMatchObject({ out: '', code: 2 });
  });
});

describe('an empty destination is refused in every command, before it reads or writes', () => {
  it.each([
    ['draft', 'list', '--json', '-o', ''],
    ['entity', 'list', '--json', '--output='],
    // Here -o names the deliverable. This one stored the sealed file and wrote it nowhere.
    ['closing', 'pack', 'generate', '2026-08', '--json', '-o', ''],
    ['e-accounting', 'catalog', 'generate', '--period', '2026-08', '--json', '--output='],
    ['diot', 'export', '--period', '2026-08', '--json', '-o', ''],
    ['sat', 'package', 'download', 'p1', '-o', ''],
  ])('%s %s %s', async (...argv) => {
    vi.mocked(resolveEntity).mockClear();
    vi.mocked(initDatabase).mockClear();
    const r = await cli(argv);
    expect({ out: r.out, code: r.code }, r.err).toEqual({ out: '', code: 2 });
    expect(r.err).toContain('empty destination');
    expect(resolveEntity).not.toHaveBeenCalled();
    expect(initDatabase).not.toHaveBeenCalled();
  });
});

describe('an empty list is a result, not a sentence', () => {
  it.each([['entities', { total: 0, truncated: false }], ['sessions', { total: 0, truncated: false }], ['drafts', { total: 0, truncated: false }], ['whoami', {}]] as const)(
    '%s --json gives count 0 and exits 0', async (leaf, total) => {
      Object.assign(world, { entities: [], sessions: [], drafts: [], token: null });
      const r = await cli([leaf, '--json']);
      expect(envelope(r)).toEqual({ schema: 1, count: 0, ...total, rows: [] });
      expect(r.code).toBe(0);
      expect(await cli([leaf, '--format', 'ndjson'])).toMatchObject({ out: '', code: 0 });
    });

  it.each(['', ' ', 'draft'])('drafts with an output option refuses --status "%s" as draft list does, and reads nothing', async (status) => {
    vi.mocked(listDrafts).mockClear();
    const [list, ...drafts] = [
      await cli(['draft', 'list', '--status', status, '--json']),
      await cli(['drafts', '--status', status, '--json']),
      await cli(['drafts', '--json', '--status', status, '--format', 'csv']),
    ];
    for (const r of drafts) expect({ out: r.out, code: r.code, error: lastLine(r.err) }).toEqual({ out: '', code: 2, error: lastLine(list.err) });
    expect(await cli(['drafts', '--status', status, '--format', 'table'])).toMatchObject({ out: '', code: 2 });
    expect(listDrafts).not.toHaveBeenCalled();
    expect(envelope(await cli(['drafts', '--json', '--status', 'approved'])).rows.map((r) => r.id)).toEqual(['d2']);
  });

  it('with no option the sentence of before stays', async () => {
    Object.assign(world, { entities: [], sessions: [], drafts: [], token: null });
    expect((await cli(['entities'])).out).toBe('No entities visible. If the database enforces tenant isolation, specify one with --tenant <uuid> or MNEMOSINE_TENANT.\n');
    expect((await cli(['sessions'])).out).toBe('No recorded sessions for this entity.\n');
    expect((await cli(['drafts'])).out).toBe('No drafts.\n');
    expect((await cli(['drafts', '--status', 'approved'])).out).toBe('No drafts with status approved.\n');
    expect(await cli(['drafts', '--status', ''])).toMatchObject({ out: 'No drafts.\n', code: 0 });
    expect((await cli(['whoami'])).out).toBe('No session. Use `mnemosine login`.\n');
  });
});

describe('the rows shared with the two lists of the noun', () => {
  it('entities --json is entity list --json', async () => {
    expect((await cli(['entities', '--json'])).out).toBe((await cli(['entity', 'list', '--json'])).out);
  });

  it('drafts --json is draft list --all --json; with no --status, draft list gives the pending ones only', async () => {
    expect((await cli(['drafts', '--json', '-e', 'e1'])).out).toBe((await cli(['draft', 'list', '--all', '--json', '-e', 'e1'])).out);
    expect(envelope(await cli(['draft', 'list', '--json', '-e', 'e1'])).count).toBe(1);
    expect(envelope(await cli(['drafts', '--status', 'approved', '--json'])).rows.map((r) => r.id)).toEqual(['d2']);
  });

  it('a draft whose stored payload is malformed keeps its row, and its text cannot move the cursor', async () => {
    world.drafts = [{ ...draft('d9', 'rejected'), payload: { entry_date: '2026-11-03', description: 'a\u001b[2Jb' } } as never];
    const r = await cli(['drafts', '--json']);
    expect(envelope(r).rows).toMatchObject([{ id: 'd9', lines: 0 }]);
    expect(String(envelope(r).rows[0].description)).not.toContain('\u001b');
  });
});

describe('sessions says what it leaves out', () => {
  it('a limit below the total is truncated, and says it on stderr outside JSON', async () => {
    const three = world.sessions.map((s) => ({ ...(s as object), total: 3 }));
    world.sessions = three;
    expect(envelope(await cli(['sessions', '--limit', '2', '--json']))).toMatchObject({ count: 2, total: 3, truncated: true });
    const csv = await cli(['sessions', '--limit', '2', '--format', 'csv']);
    expect(csv.err).toBe('Showing 2 of 3 sessions, the most recent first. Raise --limit, up to 100.\n');
    expect((await cli(['sessions', '--limit', '2', '--format', 'csv'], 'es')).err).toBe('Se muestran 2 sesiones de 3, de la más reciente a la más antigua. Sube --limit, hasta 100.\n');
    expect((await cli(['sessions', '--limit', '1', '-q'], 'es')).err).toBe('Se muestra 1 sesión de 3, de la más reciente a la más antigua. Sube --limit, hasta 100.\n');
    expect((await cli(['sessions', '--limit', '2'])).err).toBe('');
  });

  it.each(LANGS)('--format table typed says it on stderr, and at the exact limit there is nothing to say (%s)', async (lang) => {
    // Nothing this command takes gives the session that is missing, so the note offers no option.
    const note = {
      en: 'Showing 100 of 101 sessions, the most recent first. This list never gives more than 100.\n',
      es: 'Se muestran 100 sesiones de 101, de la más reciente a la más antigua. Esta lista nunca da más de 100.\n',
    }[lang];
    const list = (total: number) => Array.from({ length: 100 }, (_, i) => ({ ...(world.sessions[0] as object), id: `s${i}`, total }));
    const whole = list(100);
    const cut = list(101);
    world.sessions = whole;
    const text = (await cli(['sessions', '--limit', '500'], lang)).out;
    expect(await cli(['sessions', '--limit', '500', '--format', 'table'], lang)).toEqual({ out: text, err: '', code: 0 });
    world.sessions = cut;
    expect(await cli(['sessions', '--limit', '500'], lang)).toEqual({ out: text, err: '', code: 0 });
    const table = await cli(['sessions', '--limit', '500', '--format', 'table'], lang);
    expect(table).toMatchObject({ out: text, err: note, code: 0 });
    // The same words in the formats that go through the kernel.
    for (const form of [['-q'], ['--format', 'csv'], ['--format', 'ndjson'], ['--fields', 'id']]) {
      expect((await cli(['sessions', '--limit', '5000', ...form], lang)).err, form.join(' ')).toBe(note);
    }
  });

  it('nothing else of the stored row leaves', async () => {
    for (const format of FORMATS) {
      const r = await cli(['sessions', '--format', format]);
      expect(r.out + r.err, format).not.toContain('SENTINEL');
    }
  });
});

describe('whoami', () => {
  it('a credential inside the 60-second margin is not valid, as the text says', async () => {
    world.token = { accessToken: 'a', expiresAt: Date.now() + 30_000, issuer: ISSUER };
    expect(envelope(await cli(['whoami', '--json'])).rows).toEqual([{ issuer: ISSUER, valid: false, renewable: false, expires_at: '2026-12-29T12:00:30.000Z' }]);
    expect((await cli(['whoami'])).out).toBe(`Provider: ${ISSUER}\nExpired. Sign in again.\n`);
  });

  it('neither token nor the path of the credentials file goes out, in any format', async () => {
    const file = path.join(world.home, 'whoami.txt');
    for (const extra of [...FORMATS.map((f) => ['--format', f]), ['--fields'], ['--fields', 'issuer,valid'], ['-q'], ['-o', file], ['--fields', 'accessToken']]) {
      const r = await cli(['whoami', ...extra]);
      expect(r.out + r.err, extra.join(' ')).not.toContain('SENTINEL');
    }
    expect(fs.readFileSync(file, 'utf8')).toContain(ISSUER);
    expect(fs.readFileSync(file, 'utf8')).not.toContain('SENTINEL');
  });
});

describe('prompt-size', () => {
  it('one row per tool, all of them, and the totals of the budget rather than the sum of the rows', async () => {
    // The wire form of a tool is {"name":…,"description":…,"input_schema":…}: 46 characters around its name and
    // its description, so each of these eleven is 57 characters long and 15 tokens.
    world.tools = Array.from({ length: 11 }, (_, i) => ({ name: `tool_${String(i).padStart(2, '0')}`, description: 'abcd', input_schema: {} }));
    const rows = envelope(await cli(['prompt-size', '--json'])).rows;
    const tools = rows.filter((r) => r.kind === 'tool');
    expect(tools).toHaveLength(11);
    expect(tools[0]).toEqual({ kind: 'tool', name: 'tool_00', chars: 57, tokens: 15, cached: true });
    // 11 × 57 = 627 characters are 157 tokens; the rows, each rounded up, add to 165.
    expect(rows.find((r) => r.kind === 'total' && r.name === 'tools')).toEqual({ kind: 'total', name: 'tools', chars: 627, tokens: 157, cached: null });
    expect(rows.at(-1)).toEqual({ kind: 'total', name: 'total', chars: 1368, tokens: 342, cached: null });
  });
});

describe('compact', () => {
  it('with nothing to compact, the four figures of the plan are null', async () => {
    const document = envelope(await cli(['compact', '--json']));
    expect(document).toMatchObject({ plan: null });
    expect(document.rows).toEqual([{ session_id: 's1', title: 'Cierre de noviembre', messages: 40, transcript_tokens: 12345,
      keep_recent_tokens: 20000, drop_messages: null, drop_tokens: null, keep_messages: null, keep_tokens: null }]);
  });

  it.each([
    [['compact', '--session', S1], 'platform.compact.session_not_found', 'Session not found for this entity.'],
    [['compact'], 'platform.compact.no_sessions', 'No sessions yet for this entity.'],
  ])('%j with no session: exit 3, the sentence as before, and the error envelope with JSON', async (argv, key, sentence) => {
    world.session = null;
    expect(await cli(argv)).toEqual({ out: `${sentence}\n`, err: '', code: 3 });
    for (const json of [['--json'], ['--format', 'json'], ['--format', 'ndjson']]) {
      const r = await cli([...argv, ...json]);
      expect(r).toMatchObject({ out: '', code: 3 });
      expect(JSON.parse(lastLine(r.err))).toMatchObject({ schema: 'mnemosine.error/1', exit_code: 3, key, message: sentence });
    }
    const csv = await cli([...argv, '--format', 'csv']);
    expect(csv).toMatchObject({ out: '', code: 3 });
    expect(csv.err).toContain(sentence);
  });
});

describe('a failure of the database while the pinned entity is looked up', () => {
  const LEAVES = [['drafts'], ['sessions'], ['compact'], ['prompt-size']];
  const FAILURES: Array<[string, () => Error]> = [
    ['permission', () => Object.assign(new Error('SENTINEL-DRIVER permission denied for table legal_entities'), { severity: 'ERROR', code: '42501' })],
    ['connection', () => Object.assign(new Error('connect ECONNREFUSED SENTINEL-DRIVER:5432'), { code: 'ECONNREFUSED', syscall: 'connect' })],
    ['certificate', () => Object.assign(new Error('SENTINEL-DRIVER self-signed certificate'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' })],
    // What node-postgres and its pool throw with text alone, copied from the installed ones.
    ...[
      'Connection terminated', 'Connection terminated unexpectedly', 'Connection terminated due to connection timeout',
      'Client was closed and is not queryable', 'Client has encountered a connection error and is not queryable',
      'timeout expired', 'timeout exceeded when trying to connect', 'Query read timeout',
      'The server does not support SSL connections', 'There was an error establishing an SSL connection',
      'Received unexpected dataRow message from backend.', 'SASL: SCRAM-SERVER-FIRST-MESSAGE: client password must be a string',
      'Cannot use a pool after calling end on the pool',
      // And what only the caller can tell, since no driver is known to write it.
      'could not open a tunnel to SENTINEL-DRIVER',
    ].map((text): [string, () => Error] => [text, () => new Error(text)]),
  ];
  const lookup = (err: Error) => vi.mocked(resolveEntity).mockImplementation(async () => { throw err; });
  let before: typeof resolveEntity;
  beforeEach(() => { before = vi.mocked(resolveEntity).getMockImplementation() as typeof resolveEntity; });
  afterEach(() => { vi.mocked(resolveEntity).mockImplementation(before); });

  describe.each(FAILURES)('%s', (_name, failure) => {
    it.each(LANGS)('is an internal error with no text of the driver, in each of the four and with JSON or NDJSON (%s)', async (lang) => {
      lookup(failure());
      for (const leaf of LEAVES) {
        for (const form of [['--json'], ['--format', 'json'], ['--format', 'ndjson']]) {
          const r = await cli([...leaf, ...form], lang);
          const name = [...leaf, ...form].join(' ');
          expect(r, name).toMatchObject({ out: '', code: 1 });
          expect(r.err, name).not.toContain('SENTINEL');
          expect(r.err, name).not.toContain(failure().message);
          expect(JSON.parse(lastLine(r.err)), name).toMatchObject({ schema: 'mnemosine.error/1', exit_code: 1, key: 'cli.error.internal', params: {} });
        }
      }
    });

    it('reads as with no option, and as with nothing pinned', async () => {
      lookup(failure());
      const state = path.join(world.home, '.mnemosine', 'state.json');
      const pinned = fs.readFileSync(state, 'utf8');
      const forms = [['--format', 'table'], ['--format', 'csv'], ['-q'], ['--json']];
      for (const leaf of LEAVES) {
        const plain = await cli(leaf);
        expect(plain.code, leaf[0]).toBe(1);
        const ran = [];
        for (const form of forms) ran.push(await cli([...leaf, ...form]));
        for (const r of ran.slice(0, 3)) expect(r, leaf[0]).toEqual(plain);
        fs.rmSync(state);
        try {
          for (const [i, form] of forms.entries()) expect(await cli([...leaf, ...form]), [...leaf, ...form].join(' ')).toEqual(ran[i]);
        } finally {
          fs.writeFileSync(state, pinned);
        }
      }
    });
  });

  it('the same text is internal after the entity was found, and with none pinned, --entity typed', async () => {
    const dropped = new Error('Connection terminated unexpectedly');
    vi.mocked(latestSession).mockImplementationOnce(async () => { throw dropped; });
    const later = await cli(['compact', '--json']);
    lookup(dropped);
    for (const r of [later, await cli(['compact', '--entity', E_MX, '--json'])]) {
      expect(r).toMatchObject({ out: '', code: 1 });
      expect(r.err).not.toContain(dropped.message);
      expect(JSON.parse(lastLine(r.err))).toMatchObject({ exit_code: 1, key: 'cli.error.internal', params: {} });
    }
  });

  it.each([
    'The connection of the bank is not configured: run bank connect.', 'The timeout expired is not a number.',
    'A contract terminated in June has no receipt in July.', 'Client ACME was closed and is not active.',
  ])('a sentence of this code keeps its words: %s', (text) => {
    expect(isInternal(new Error(text))).toBe(false);
    expect(errorEnvelope(new Error(text), 1)).toMatchObject({ key: null, message: text });
  });

  it('a pinned entity that is no longer there is still a selection to correct, exit 3', async () => {
    lookup(new Error(`No active entity matches "${E_MX}"`));
    for (const leaf of LEAVES) {
      const r = await cli([...leaf, '--json']);
      expect(r, leaf[0]).toMatchObject({ out: '', code: 3 });
      expect(JSON.parse(lastLine(r.err)), leaf[0]).toMatchObject({ exit_code: 3, key: 'cli.entity.pinned_unresolved', params: { entity: E_MX } });
    }
  });
});

describe('compact --session: only leaving it out means the latest', () => {
  beforeEach(() => { vi.mocked(getSession).mockClear(); vi.mocked(latestSession).mockClear(); });

  it.each([['nope'], [''], [' '], [`${S1} `], [S1.slice(0, -1)], [`${S1}\n`]])('%j is a usage error that reads no session', async (id) => {
    const message = `--session "${id}" is not an identifier: a uuid is expected.`;
    for (const typed of [['--session', id], [`--session=${id}`]]) {
      const r = await cli(['compact', ...typed, '--json']);
      expect(r).toMatchObject({ out: '', code: 2 });
      expect(JSON.parse(r.err)).toMatchObject({ schema: 'mnemosine.error/1', exit_code: 2, key: 'bank.parse.uuid_invalid', params: { flag: '--session', value: id } });
      for (const prose of [[], ['--format', 'table'], ['--format', 'csv']]) {
        expect(await cli(['compact', ...typed, ...prose])).toEqual({ out: '', err: `\n${message}\n`, code: 2 });
      }
    }
    expect(getSession).not.toHaveBeenCalled();
    expect(latestSession).not.toHaveBeenCalled();
  });

  const HEX = '3333333333334333833333333333333a';
  it.each([[`${HEX.slice(1)}`], [`${HEX}0`], [`{${HEX}`], [`${HEX}}`], [`{{${HEX}}}`], [`3-${HEX.slice(1)}`], [`${HEX}-`], [`3333--${HEX.slice(4)}`], [`g${HEX.slice(1)}`]])(
    '%s is no spelling of a uuid either', async (id) => {
      expect(await cli(['compact', `--session=${id}`])).toMatchObject({ out: '', code: 2 });
      expect(getSession).not.toHaveBeenCalled();
    });

  it('every spelling PostgreSQL reads is asked for as typed, and the latest is not', async () => {
    const grouped = HEX.match(/.{4}/g)!.join('-');
    for (const id of [S1, S1.toUpperCase(), E_MX.replaceAll('1', 'A'), HEX, HEX.toUpperCase(), `{${S1}}`, `{${HEX}}`, grouped, `{${grouped}}`, `3333-${HEX.slice(4)}`]) {
      await cli(['compact', '--session', id, '--json']);
      expect(vi.mocked(getSession).mock.lastCall?.[1]).toBe(id);
    }
    expect(latestSession).not.toHaveBeenCalled();
    await cli(['compact', '--json']);
    expect(latestSession).toHaveBeenCalledTimes(1);
  });
});

it('a token count is not printed as money in the table of --fields', async () => {
  expect((await cli(['compact', '--keep', '8000', '--fields', 'transcript_tokens'])).out).toContain('12345');
  expect((await cli(['prompt-size', '--fields', 'name,tokens'])).out).toMatch(/^total +186$/m);
});

it('drafts --fields id prints a table of 150,000 rows whole', async () => {
  const [one] = world.drafts;
  world.drafts = Array.from({ length: 150_000 }, (_, i) => ({ ...one, id: `d${i}` }));
  const { out, code } = await cli(['drafts', '--fields', 'id']);
  const lines = out.split('\n');
  expect(code).toBe(0);
  expect(lines.slice(0, 2)).toEqual(['id', '─'.repeat('d149999'.length)]);
  expect(lines.slice(2)).toEqual([...world.drafts.map((_, i) => `d${i}`), '']);
}, 60_000);
