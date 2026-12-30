import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as readline from 'node:readline/promises';
import { PassThrough, Writable } from 'node:stream';
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';

// ============================================================
// The init section context over a REAL readline, not a stub.
//
// The policy section's spec feeds `askText` a scripted '' for Enter, so it
// never saw what a terminal does: the real `askText` turns an empty line into
// its fallback, and with no fallback into `null` — the same value it returns
// at end of input. The policy card read that `null` as «stop asking», so
// Enter on the first card ended the section instead of keeping the default
// the card promises. These tests type into a readline over a stream and keep
// the two cases apart: Enter is '', end of input is null.
// ============================================================

vi.mock('../../../src/ai/context.js', () => ({
  resolveEntity: vi.fn(),
  bootstrapTenant: vi.fn(),
}));
vi.mock('../../../src/services/policy/policy-service.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/services/policy/policy-service.js')>();
  return {
    seedPolicies: vi.fn(),
    listPending: vi.fn(),
    listPolicies: vi.fn(),
    resolvePolicy: vi.fn(),
    policyWording: actual.policyWording,
  };
});
vi.mock('../../../src/services/policy/policy-preview.js', () => ({
  previewFor: vi.fn(),
}));
const m = vi.hoisted(() => ({ createEntity: vi.fn(), fiscalYear: vi.fn() }));
vi.mock('../../../src/database/connection.js', () => ({
  query: vi.fn(async () => ({ rows: [] })), withTransaction: vi.fn(), enterTenant: vi.fn(), currentTenant: vi.fn(), withTenant: vi.fn(),
}));
vi.mock('../../../src/services/entity/entity-service.js', async (original) => ({
  ...(await original<Record<string, unknown>>()), createEntity: m.createEntity,
}));
vi.mock('../../../src/services/accounting/entity-accounting.js', () => ({
  ensureEntityAccounting: vi.fn(async () => ({ cuentasBaseCreadas: [], accountsCreated: [], rolesMapped: 0, unmapped: [] })),
}));
vi.mock('../../../src/services/accounting/fiscal-calendar-service.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  ensureFiscalYear: m.fiscalYear, currentFiscalYearNumber: vi.fn(async () => new Date().getFullYear()),
}));

import { makeSectionContext } from '../../../src/cli/init-command.js';
import { IdentidadSection } from '../../../src/cli/init/s1-identity.js';
import { PoliciesSection } from '../../../src/cli/init/s4-policies.js';
import { resolveEntity } from '../../../src/ai/context.js';
import { seedPolicies, listPending, resolvePolicy } from '../../../src/services/policy/policy-service.js';
import { previewFor } from '../../../src/services/policy/policy-preview.js';
import { resetLanguage, setLanguage, t } from '../../../src/i18n/index.js';

const ENTITY = {
  entityId: 'e1', entityName: 'Acme MX', tenantId: 't1',
  currency: 'MXN', country: 'MX', accountingStandard: 'mx_nif', taxId: 'AAA010101AAA',
};

function row(key: string, defaultValue: string, priority: number) {
  return {
    id: key, key, category: 'contable', question: key, impact: key,
    options: [], default_value: defaultValue, default_rationale: 'r',
    status: 'pending', resolved_value: null, resolved_by: null,
    resolved_at: null, resolution_notes: null, priority, entity_id: null,
  };
}

const CARD_1 = row('umbral_capitalizacion_mxn', '20000', 10);
const CARD_2 = row('ingest_auto_post', 'false', 20);

/** What the person does at each prompt: press Enter, end the input (Ctrl+D), or type a line. */
type Keystroke = 'enter' | 'eof' | { line: string };

/**
 * A readline over a PassThrough. A line written while no question is pending
 * is lost, so each keystroke is typed only once its prompt reaches the output.
 */
function terminal(keys: Keystroke[], prompt: string) {
  const input = new PassThrough();
  let echoed = '';
  let next = 0;
  const output = new Writable({
    write(chunk: Buffer, _enc, done) {
      echoed += chunk.toString('utf-8');
      if (echoed.endsWith(prompt) && next < keys.length) {
        const key = keys[next++];
        setImmediate(() => (key === 'eof' ? input.end() : input.write(key === 'enter' ? '\n' : `${key.line}\n`)));
      }
      done();
    },
  });
  const rl = readline.createInterface({ input, output, terminal: false });
  return { rl, typed: () => next };
}

let rl: readline.Interface | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  (resolveEntity as unknown as Mock).mockResolvedValue(ENTITY);
  (seedPolicies as unknown as Mock).mockResolvedValue({ inserted: 0 });
  (previewFor as unknown as Mock).mockResolvedValue([]);
});

afterEach(() => {
  rl?.close();
  rl = undefined;
  resetLanguage();
});

/** Runs the policy section against a real readline and returns what it printed. */
async function runPolicies(keys: Keystroke[]) {
  const pending = [CARD_1, CARD_2];
  (listPending as unknown as Mock).mockResolvedValue(pending);
  const term = terminal(keys, '     > ');
  rl = term.rl;
  const lines: string[] = [];
  const ctx = makeSectionContext(rl, { entity: 'Acme', user: 'admin@demo.com' }, {}, (l = '') => lines.push(l));
  await new PoliciesSection().configure(ctx);
  return { out: lines.join('\n'), typed: term.typed() };
}

describe('init policy section over a real readline', () => {
  it('Enter on card 1 keeps the default: card 2 is printed and card 1 stays pending', async () => {
    const { out } = await runPolicies(['enter', 'eof']);
    expect(out).toContain(`── 1/2 · `);
    expect(out).toContain(`── 2/2 · `);
    expect(resolvePolicy).not.toHaveBeenCalled();
    // Enter is not «stop asking»: the stop line only follows the end of input on card 2.
    const stop = t('init.policies.stopping');
    expect(out.indexOf(stop)).toBeGreaterThan(out.indexOf('── 2/2 · '));
  });

  it('end of input stops the section and says so', async () => {
    const { out, typed } = await runPolicies(['eof']);
    expect(typed).toBe(1);
    expect(out).toContain('── 1/2 · ');
    expect(out).not.toContain('── 2/2 · ');
    expect(out).toContain(t('init.policies.stopping'));
    expect(resolvePolicy).not.toHaveBeenCalled();
  });
});

describe('the day of incorporation over a real readline (MNE-001-348)', () => {
  const thisYear = new Date().getFullYear();
  let home: string;
  const pinned = process.env.MNEMOSINE_TENANT;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'init-348-'));
    delete process.env.MNEMOSINE_TENANT;
    m.createEntity.mockResolvedValue({ tenantId: 't1', entityId: 'e1' });
    m.fiscalYear.mockResolvedValue({ created: true, periods: 13, calendar: { start: `${thisYear}-01-01`, months: 12 } });
  });
  afterEach(() => {
    if (pinned === undefined) delete process.env.MNEMOSINE_TENANT;
    else process.env.MNEMOSINE_TENANT = pinned;
    fs.rmSync(home, { recursive: true, force: true });
  });

  async function runIdentity(keys: Keystroke[], yes = false) {
    const term = terminal(keys, `  ${t('init.identity.incorporated_prompt')} `);
    rl = term.rl;
    const lines: string[] = [];
    const flags = { entity: 'Nueva SA', country: 'MX', rfc: 'SIN260515AB1', yes };
    // With an .env of the person's own already there, the step asks only the day.
    fs.mkdirSync(path.join(home, '.mnemosine'), { mode: 0o700 });
    fs.writeFileSync(path.join(home, '.mnemosine', '.env'), '', { mode: 0o600 });
    await new IdentidadSection({ cwd: home, home }).configure(makeSectionContext(rl, flags, {}, (l = '') => void lines.push(l)));
    return { lines, typed: term.typed() };
  }

  it.each([
    ['after a refused day', [{ line: `${thisYear + 1}-01-01` }, 'eof']],
    ['after an unreadable day', [{ line: '2026-02-30' }, 'eof']],
    ['at the first question', ['eof']],
  ] as Array<[string, Keystroke[]]>)('input that ends %s creates no entity and pins no tenant', async (_when, keys) => {
    const { lines, typed } = await runIdentity(keys);
    expect(typed).toBe(keys.length);
    expect(m.createEntity).not.toHaveBeenCalled();
    expect(m.fiscalYear).not.toHaveBeenCalled();
    expect(process.env.MNEMOSINE_TENANT).toBeUndefined();
    expect(fs.readFileSync(path.join(home, '.mnemosine', '.env'), 'utf-8')).toBe('');
    expect(lines.at(-1)).toBe(`  ${t('init.identity.input_ended')}`);
  });

  it.each([
    ['Enter', ['enter'], false, 1],
    ['Enter after a refused day', [{ line: `${thisYear + 1}-01-01` }, 'enter'], false, 2],
    ['--yes, which asks nothing', [], true, 0],
  ] as Array<[string, Keystroke[], boolean, number]>)('%s is the whole year, as it says', async (_what, keys, yes, asked) => {
    const { typed } = await runIdentity(keys, yes);
    expect(typed).toBe(asked);
    expect(m.createEntity).toHaveBeenCalledTimes(1);
    expect(m.createEntity.mock.lastCall![0].incorporatedOn).toBeUndefined();
    expect(process.env.MNEMOSINE_TENANT).toBe('t1');
    expect(fs.readFileSync(path.join(home, '.mnemosine', '.env'), 'utf-8')).toContain('MNEMOSINE_TENANT=t1');
  });
});

describe('askText keeps its contract', () => {
  it('returns null for an empty line when there is no fallback', async () => {
    const term = terminal(['enter'], 'Country? ');
    rl = term.rl;
    const ctx = makeSectionContext(rl, {}, {}, () => undefined);
    await expect(ctx.askText('Country? ')).resolves.toBeNull();
  });

  it('returns the fallback for an empty line when there is one', async () => {
    const term = terminal(['enter'], 'Country? ');
    rl = term.rl;
    const ctx = makeSectionContext(rl, {}, {}, () => undefined);
    await expect(ctx.askText('Country? ', 'MX')).resolves.toBe('MX');
  });
});

describe('askLine tells Enter from end of input', () => {
  it("is '' for Enter and null at end of input", async () => {
    const term = terminal(['enter', 'eof'], 'Line? ');
    rl = term.rl;
    const ctx = makeSectionContext(rl, {}, {}, () => undefined);
    await expect(ctx.askLine!('Line? ')).resolves.toBe('');
    await expect(ctx.askLine!('Line? ')).resolves.toBeNull();
  });

  it('is null without asking in --yes mode', async () => {
    const ctx = makeSectionContext(null, { yes: true }, {}, () => undefined);
    await expect(ctx.askLine!('Line? ')).resolves.toBeNull();
  });
});

describe('confirm asks with the suffix the kernel builds, in the language of the user (MNE-001-811)', () => {
  /** The prompts `confirm` writes, and what Enter answers to each of its two defaults. */
  async function ask(language: 'en' | 'es') {
    setLanguage(language);
    const asked: string[] = [];
    const line = { question: (prompt: string) => { asked.push(prompt); return Promise.resolve(''); } };
    const ctx = makeSectionContext(line as unknown as readline.Interface, {}, {}, () => undefined);
    const enter = [await ctx.confirm('  Q?'), await ctx.confirm('  Q?', true), await ctx.confirm('  Q?', false)];
    return { asked, enter };
  }

  it('under es-MX: [S/n] and [s/N], and Enter takes the default it announces', async () => {
    expect(await ask('es')).toEqual({ asked: ['  Q? [S/n] ', '  Q? [S/n] ', '  Q? [s/N] '], enter: [true, true, false] });
  });

  it('under en-US the question is byte for byte the one of before', async () => {
    expect(await ask('en')).toEqual({ asked: ['  Q? [Y/n] ', '  Q? [Y/n] ', '  Q? [y/N] '], enter: [true, true, false] });
  });
});
