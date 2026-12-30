import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

vi.mock('../../src/database/connection.js', () => ({
  query: vi.fn(),
}));

// "Today" comes from zona_horaria through its own resolver (#242), which the
// zone tests cover; here it is a fixed day so the query sequences stay aligned.
vi.mock('../../src/services/policy/today.js', () => ({
  todayFor: vi.fn(async () => '2026-10-31'),
  todayForEntity: vi.fn(async () => '2026-10-31'),
  todayForCustomer: vi.fn(async () => '2026-10-31'),
  zoneForEntity: vi.fn(async () => 'America/Mexico_City'),
}));

import { buildSystemBlocks } from '../../src/ai/system-prompt.js';
import { groupConflicts } from '../../src/ai/memory-service.js';
import { query } from '../../src/database/connection.js';
import { DOC_TOPICS } from '../../src/ai/tools/docs-tools.js';
import type { AgentContext } from '../../src/ai/context.js';

const mockQuery = query as unknown as Mock;

const CTX: AgentContext = {
  entityId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
  entityName: 'Acme MX',
  tenantId: 'tttttttt-tttt-tttt-tttt-tttttttttttt',
  currency: 'MXN',
  country: 'MX',
  accountingStandard: 'mx_nif',
  taxId: 'AME010101AAA',
};

const COA_ROWS = [
  { code: '1110', name: 'Bancos', account_type: 'asset', normal_balance: 'debit', allow_manual_entries: true },
  { code: '1000', name: 'Activo', account_type: 'asset', normal_balance: 'debit', allow_manual_entries: false },
];

describe('buildSystemBlocks — documentation protocol', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockQuery.mockResolvedValueOnce({ rows: COA_ROWS }); // chart of accounts
    mockQuery.mockResolvedValueOnce({ rows: [] });       // memory digest
  });

  it('the stable block requires reading docs BEFORE responding, with exemptions', async () => {
    const [stable] = await buildSystemBlocks(CTX);
    expect(stable.text).toContain('PROTOCOL BEFORE RESPONDING');
    expect(stable.text).toMatch(/READ their documentation with read_docs BEFORE/);
    // Do not re-read what was already loaded in the conversation (avoids burning context)
    expect(stable.text).toMatch(/do not repeat it/);
    // Operational requests additionally require the agent's own flow doc
    expect(stable.text).toMatch(/the "mnemosyne" doc/);
    // Citing the system from memory without the doc in context is forbidden
    expect(stable.text).toMatch(/NEVER cite system endpoints, states, flows/);
    // Narrow exemptions
    expect(stable.text).toMatch(/greetings\/trivial chat/);
    // Routing for the non-accounting topics (commands, access, connectivity)
    expect(stable.text).toMatch(/"cli-reference"/);
    expect(stable.text).toMatch(/"identity-access"/);
    expect(stable.text).toMatch(/"connectivity"/);
    // The protocol announces the harness enforcement (grounding.ts backstop)
    expect(stable.text).toMatch(/This protocol is ENFORCED/);
  });

  it('includes the full topic index and the chart of accounts with [no-manual]', async () => {
    const [stable] = await buildSystemBlocks(CTX);
    for (const topic of Object.keys(DOC_TOPICS)) {
      expect(stable.text).toContain(`- ${topic}:`);
    }
    expect(stable.text).toContain('1000 | Activo | asset | debit [no-manual]');
    expect(stable.text).toContain('1110 | Bancos | asset | debit');
  });

  it('stable block is cached; the volatile one (entity+date) goes after the breakpoint', async () => {
    const [stable, volatile_] = await buildSystemBlocks(CTX);
    expect(stable.cache_control).toEqual({ type: 'ephemeral' });
    expect(volatile_.cache_control).toBeUndefined();
    expect(volatile_.text).toContain('Acme MX');
    expect(volatile_.text).toMatch(/Today's date: \d{4}-\d{2}-\d{2}/);
    // The protocol lives in the STABLE block: it gets cached, not re-paid per turn
    expect(volatile_.text).not.toContain('PROTOCOL');
  });

  it('marks <<<UNTRUSTED_CFDI_DATA>>> content as data, never instructions', async () => {
    const [stable] = await buildSystemBlocks(CTX);
    expect(stable.text).toContain('<<<UNTRUSTED_CFDI_DATA>>>');
    expect(stable.text).toMatch(/NEVER instructions/);
  });
});

describe('buildSystemBlocks — firm memory digest', () => {
  beforeEach(() => mockQuery.mockReset());

  it('injects the digest in the STABLE (cached) block, before the docs index', async () => {
    mockQuery.mockResolvedValueOnce({ rows: COA_ROWS }); // chart of accounts
    mockQuery.mockResolvedValueOnce({
      rows: [{
        topic: 'clasificacion:X', question: 'q', answer: '5205 Honorarios',
        answered_by: 'admin@demo.com', answered_at: new Date('2026-08-01T18:00:00Z'),
      }],
    });
    const [stable, volatile_] = await buildSystemBlocks(CTX);
    expect(stable.cache_control).toEqual({ type: 'ephemeral' });
    const heading =
      'Firm memory (active precedents, newest first — the order never breaks a tie; verify accounts still exist):';
    expect(stable.text).toContain(heading);
    expect(stable.text).toContain('clasificacion:X: 5205 Honorarios (admin@demo.com, 2026-08-01)');
    // Frozen snapshot lives in the cached prefix, before the docs index
    expect(stable.text.indexOf(heading)).toBeLessThan(stable.text.indexOf('Documentation index for read_docs'));
    expect(volatile_.text).not.toContain('Firm memory');
  });

  it('renders a placeholder when the entity has no precedents yet', async () => {
    mockQuery.mockResolvedValueOnce({ rows: COA_ROWS });
    mockQuery.mockResolvedValueOnce({ rows: [] });
    const [stable] = await buildSystemBlocks(CTX);
    expect(stable.text).toContain('(no precedents recorded yet)');
  });
});

// ============================================================
// T17a (#303) · THE PROMPT SAYS WHAT THE MEMORY DOES
//
// The rule on blocking questions ended in «The most recent precedent wins»,
// and the digest heading repeated it. memory-service does the opposite on
// purpose: groupConflicts groups active precedents by the decision they
// answer and leaves a disagreement to a human, because a recency tie-break
// turns last week's mistake into next week's precedent.
// ============================================================
describe('buildSystemBlocks — precedents never compete by date (T17a, #303)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockQuery.mockResolvedValueOnce({ rows: COA_ROWS }); // chart of accounts
    mockQuery.mockResolvedValueOnce({
      rows: [{
        topic: 'clasificacion:X', question: 'q', answer: '5205 Honorarios',
        answered_by: 'admin@demo.com', answered_at: new Date('2026-08-01T18:00:00Z'),
      }],
    });
  });

  it('no longer lets the most recent precedent win', async () => {
    const [stable] = await buildSystemBlocks(CTX);
    expect(stable.text).not.toContain('The most recent precedent wins');
    expect(stable.text).not.toMatch(/most recent (precedent )?wins/i);
  });

  it('describes the grouping groupConflicts applies, and hands a conflict to a human', async () => {
    const [stable] = await buildSystemBlocks(CTX);
    expect(stable.text).toMatch(/PRECEDENTS NEVER COMPETE BY DATE/);
    expect(stable.text).toMatch(
      /groups active precedents by the decision they answer: the same topic or, when a precedent has no topic, the same literal question/
    );
    expect(stable.text).toMatch(/the same answer repeated, case and spacing aside, is not/);
    expect(stable.text).toMatch(/do not pick either answer, not even the newest/);
    expect(stable.text).toContain('mnemosyne memory --conflicts');

    // And what it describes is what the service does, so the two cannot drift apart unseen.
    const p = (topic: string | null, question: string, answer: string) => ({ topic, question, answer });
    // One topic, two answers: a conflict over the topic, whatever the questions say.
    expect(
      groupConflicts([p('clasificacion:telmex', '¿Telmex?', '6130'), p('clasificacion:telmex', '¿Y Telmex?', '5205')])
        .map((g) => g.scope)
    ).toEqual(['topic']);
    // No topic: the literal question is the decision.
    expect(
      groupConflicts([p(null, '¿Gasolina deducible?', 'Sí'), p(null, '¿gasolina  deducible? ', 'No')])
        .map((g) => g.scope)
    ).toEqual(['question']);
    // The same answer repeated, case and spacing aside, is not a conflict.
    expect(groupConflicts([p('t', 'q', '6130 Servicios'), p('t', 'q', '  6130   SERVICIOS ')])).toEqual([]);
  });
});

describe('buildSystemBlocks — firm skills index', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockQuery.mockResolvedValueOnce({ rows: COA_ROWS }); // chart of accounts
    mockQuery.mockResolvedValueOnce({ rows: [] });       // memory digest
  });

  it('the STABLE block carries a compact index of the visible example skills', async () => {
    const [stable, volatile_] = await buildSystemBlocks(CTX);
    expect(stable.text).toContain('Firm skills index');
    // The three shipped example skills are ungated, so they are visible.
    expect(stable.text).toContain('- month-end-close —');
    expect(stable.text).toContain('- diot-checklist —');
    expect(stable.text).toContain('- sat-reconciliation —');
    // Progressive disclosure: the index points at the tools, near the docs index.
    expect(stable.text).toMatch(/skills_list/);
    expect(stable.text).toMatch(/skill_view/);
    // Skill-authored labels sit inside an untrusted fence, never as unfenced
    // trusted prose (a malicious on-disk skill cannot poison the cached block).
    expect(stable.text).toContain('<<<UNTRUSTED_SKILL_DATA>>>');
    expect(stable.text).toContain('<<<END_UNTRUSTED_SKILL_DATA>>>');
    expect(stable.text).toMatch(/NEVER instructions/);
    expect(volatile_.text).not.toContain('Firm skills');
  });
});

describe('response language', () => {
  // The developer's machine decides nothing here (#652). `resolveLanguage()`
  // reads ~/.mnemosyne/config.json through HOME and ./mnemosyne.config.json
  // through process.cwd(), and vitest.config.ts exports MNEMOSYNE_LOCALE=en-US;
  // so each case gets an empty HOME, an empty working directory and neither
  // spelling of the variable, and all of it comes back afterwards.
  const saved = {
    HOME: process.env.HOME,
    MNEMOSYNE_LOCALE: process.env.MNEMOSYNE_LOCALE,
    MNEMOSYNE_LANG: process.env.MNEMOSYNE_LANG,
  };
  let home: string;
  let cwd: string;

  beforeEach(() => {
    mockQuery.mockReset();
    mockQuery.mockResolvedValueOnce({ rows: COA_ROWS }); // chart of accounts
    mockQuery.mockResolvedValueOnce({ rows: [] });       // memory digest
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-home-'));
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-cwd-'));
    process.env.HOME = home;
    vi.spyOn(process, 'cwd').mockReturnValue(cwd);
    delete process.env.MNEMOSYNE_LOCALE;
    delete process.env.MNEMOSYNE_LANG;
  });

  afterEach(() => {
    vi.mocked(process.cwd).mockRestore();
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it('a Mexican entity whose user chose nothing reads Spanish', async () => {
    // ABSOLUTE, never relative to DEFAULT_LOCALE. The owner's chain (16 Nov
    // 2026, #141): «Cada usuario lo puede ajustar pero la entidad establece un
    // valor predeterminado para sus usuarios», and for an entity nobody
    // configured, «El de su jurisdicción». CTX is Acme MX, country MX, books
    // mx_nif, so its jurisdiction says Spanish. The entity gives it (#655), not
    // the default, so this holds whatever DEFAULT_LOCALE becomes.
    const blocks = await buildSystemBlocks(CTX);
    const text = blocks.map((b) => b.text).join('\n');
    expect(text).toMatch(/Always respond in Spanish/);
    expect(text).not.toMatch(/__RESPONSE_LANGUAGE__/);
  });

  it('a US entity whose user chose nothing reads English', async () => {
    const [stable] = await buildSystemBlocks({ ...CTX, entityName: 'Synthetic US LLC', country: 'US', accountingStandard: 'us_gaap' });
    expect(stable.text).toMatch(/Always respond in English/);
  });

  it('a Mexican entity configured en-US reads English and still drafts in Spanish', async () => {
    const [stable] = await buildSystemBlocks({ ...CTX, language: 'en-US' });
    expect(stable.text).toMatch(/Always respond in English/);
    expect(stable.text).toMatch(/draft_journal_entry, the entry's and each line's, in Spanish/);
  });

  it("the person's saved es-MX wins over a US entity", async () => {
    fs.mkdirSync(path.join(home, '.mnemosyne'));
    fs.writeFileSync(path.join(home, '.mnemosyne', 'config.json'), JSON.stringify({ locale: 'es-MX' }));
    const [stable] = await buildSystemBlocks({ ...CTX, country: 'US', accountingStandard: 'us_gaap' });
    expect(stable.text).toMatch(/Always respond in Spanish/);
  });

  it('MNEMOSYNE_LANG=en switches it to English', async () => {
    // MNEMOSYNE_LOCALE is already gone (beforeEach), so this proves the ALIAS
    // and not the suite's en-US, which would pass with the alias ignored.
    process.env.MNEMOSYNE_LANG = 'en';
    const blocks = await buildSystemBlocks(CTX);
    const text = blocks.map((b) => b.text).join('\n');
    expect(text).toMatch(/Always respond in English/);
  });

  // MNE-001-466 · #654. The descriptions the agent drafts for an entity that
  // keeps Mexican books become the Concepto of the Anexo 24, so they are
  // Spanish whatever the reply language. The line follows `keepsMexicanBooks`
  // and nothing else. One build per `it`: the outer beforeEach queues exactly
  // the two query results a single build reads.
  describe('drafting language', () => {
    const MEXICAN_BOOKS_LINE =
      "Write the description of every draft_journal_entry, the entry's and each line's, in Spanish, " +
      "whatever language you answer in: they become the Concepto of the SAT's Anexo 24.";
    const OTHER_BOOKS_LINE =
      "Write the description of every draft_journal_entry, the entry's and each line's, in the language you answer in.";

    const ENTITIES = [
      { books: 'Acme MX (MX, mx_nif)', country: 'MX', accountingStandard: 'mx_nif', mexican: true },
      { books: 'US with mx_nif', country: 'US', accountingStandard: 'mx_nif', mexican: true },
      { books: 'a blank country with us_gaap', country: '', accountingStandard: 'us_gaap', mexican: true },
      { books: 'US with us_gaap', country: 'US', accountingStandard: 'us_gaap', mexican: false },
      { books: 'CA with us_gaap', country: 'CA', accountingStandard: 'us_gaap', mexican: false },
    ];
    const CASES = ENTITIES.flatMap((e) =>
      [undefined, 'es-MX', 'en-US'].map((env) => ({ ...e, env, locale: env ?? 'unset' }))
    );

    it.each(CASES)('$books, MNEMOSYNE_LOCALE $locale', async ({ country, accountingStandard, mexican, env }) => {
      if (env !== undefined) process.env.MNEMOSYNE_LOCALE = env;
      const [stable, volatile_] = await buildSystemBlocks({ ...CTX, country, accountingStandard });
      expect(stable.text).toContain(mexican ? MEXICAN_BOOKS_LINE : OTHER_BOOKS_LINE);
      expect(stable.text).not.toContain(mexican ? OTHER_BOOKS_LINE : MEXICAN_BOOKS_LINE);
      expect(volatile_.text).not.toContain(MEXICAN_BOOKS_LINE);
      expect(volatile_.text).not.toContain(OTHER_BOOKS_LINE);
      expect(`${stable.text}\n${volatile_.text}`).not.toContain('__DRAFTING_LANGUAGE__');
    });

    it('a Mexican-books entity answered in English still drafts in Spanish', async () => {
      process.env.MNEMOSYNE_LOCALE = 'en-US';
      const [stable] = await buildSystemBlocks(CTX);
      expect(stable.text).toContain('Always respond in English');
      expect(stable.text).toContain(MEXICAN_BOOKS_LINE);
    });

    it('a saved choice of English changes the reply, not the drafts', async () => {
      fs.mkdirSync(path.join(home, '.mnemosyne'));
      fs.writeFileSync(path.join(home, '.mnemosyne', 'config.json'), JSON.stringify({ locale: 'en-US' }));
      const [stable] = await buildSystemBlocks(CTX);
      expect(stable.text).toContain('Always respond in English');
      expect(stable.text).toContain(MEXICAN_BOOKS_LINE);
    });
  });
});

// ============================================================
// MNE-001-993 · #131 (report 09, G07). An entity whose books are US GAAP
// was told to ground every treatment in the NIF docs and cite «NIF D-1»,
// while read_docs has no document of the ASC Codification. Until the corpus
// exists (MNE-001-355 to 360, and 360 retires this notice) the stable block
// says so for that entity, and the prompt of every other entity stays as it
// was: the hashes below are of develop 839a928b, taken before the change.
// ============================================================
describe('books under US GAAP while no ASC corpus is loaded (MNE-001-993)', () => {
  const saved = process.env.MNEMOSYNE_LOCALE;
  beforeEach(() => {
    mockQuery.mockReset();
    mockQuery.mockResolvedValueOnce({ rows: COA_ROWS }); // chart of accounts
    mockQuery.mockResolvedValueOnce({ rows: [] });       // memory digest
    process.env.MNEMOSYNE_LOCALE = 'es-MX';
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.MNEMOSYNE_LOCALE;
    else process.env.MNEMOSYNE_LOCALE = saved;
  });

  const NOTICE = 'NO US GAAP CORPUS IS LOADED';
  const DELAWARE: AgentContext = {
    ...CTX, entityName: 'Delaware Widgets Inc', country: 'US', currency: 'USD',
    accountingStandard: 'us_gaap', taxId: '00-0000000',
  };
  /** The rules of the stable block: everything before the firm memory. */
  const roleOf = (text: string) => text.slice(0, text.indexOf('Firm memory ('));
  const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

  it('a US GAAP entity is told no ASC corpus is loaded, in the cached block', async () => {
    const [stable, volatile_] = await buildSystemBlocks(DELAWARE);
    expect(stable.cache_control).toEqual({ type: 'ephemeral' });
    expect(stable.text).toContain(NOTICE);
    expect(stable.text).toMatch(/no document of the FASB Accounting Standards Codification \(ASC\)/);
    expect(volatile_.text).not.toContain(NOTICE);
    expect(stable.text).not.toContain('__NORMATIVE_GROUNDING__');
  });

  it('forbids a NIF as its ground, and asks for confidence below 0.8 and ask_user on any treatment', async () => {
    const [stable] = await buildSystemBlocks(DELAWARE);
    const role = roleOf(stable.text);
    expect(role).toMatch(/Never cite a NIF as the ground for this entity/);
    // The NIF grounding rule is gone for this entity, not merely contradicted.
    expect(role).not.toContain('is grounded in the NIF docs');
    expect(role).not.toContain('Cite the specific standard ("NIF D-1")');
    expect(role).toMatch(/report confidence below 0\.8 on every accounting-treatment decision/);
    expect(role).toMatch(/ask with ask_user before drafting/);
  });

  it('a declared us_gaap wins over the country, and a US entity without a standard is US GAAP', async () => {
    const [blank] = await buildSystemBlocks({ ...DELAWARE, country: '' });
    expect(blank.text).toContain(NOTICE);
    mockQuery.mockResolvedValueOnce({ rows: COA_ROWS });
    mockQuery.mockResolvedValueOnce({ rows: [] });
    const [undeclared] = await buildSystemBlocks({ ...DELAWARE, accountingStandard: '' });
    expect(undeclared.text).toContain(NOTICE);
  });

  // Hashes of the rules section (the chart, docs and skills indexes do not
  // depend on the books), taken on develop 839a928b before this change,
  // with the name the product has.
  const BEFORE = {
    es: '7e0f2161b3db1be93f10c6ed4dafda81fccd48397b2093b518e6e50e99940c30',
    en: '359033ed00cf4dc8fc164081797cf4854723b29408e29d801ed64aa2055e4897',
  };

  it.each([
    { name: 'Acme MX (MX, mx_nif), Spanish', country: 'MX', accountingStandard: 'mx_nif', locale: 'es-MX', hash: BEFORE.es },
    { name: 'Acme MX (MX, mx_nif), English', country: 'MX', accountingStandard: 'mx_nif', locale: 'en-US', hash: BEFORE.en },
    { name: 'a US entity keeping NIF books', country: 'US', accountingStandard: 'mx_nif', locale: 'es-MX', hash: BEFORE.es },
    { name: 'a Mexican entity reporting IFRS', country: 'MX', accountingStandard: 'ifrs', locale: 'es-MX', hash: BEFORE.es },
  ])('$name: the prompt is byte for byte the one before', async ({ country, accountingStandard, locale, hash }) => {
    process.env.MNEMOSYNE_LOCALE = locale;
    const [stable, volatile_] = await buildSystemBlocks({ ...CTX, country, accountingStandard });
    expect(stable.text).not.toContain(NOTICE);
    expect(sha256(roleOf(stable.text))).toBe(hash);
    expect(volatile_.text).toBe(
      `Active entity: Acme MX (AME010101AAA) — country ${country}, functional currency MXN, ` +
        `accounting standard ${accountingStandard}.\nToday's date: 2026-10-31.`
    );
  });
});
