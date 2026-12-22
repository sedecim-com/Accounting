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

import { makeSectionContext } from '../../../src/cli/init-command.js';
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

/** What the person does at each prompt: press Enter, or end the input (Ctrl+D). */
type Keystroke = 'enter' | 'eof';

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
        setImmediate(() => (key === 'enter' ? input.write('\n') : input.end()));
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
