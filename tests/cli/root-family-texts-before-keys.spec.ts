import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { resetLanguage, t, type MessageParams, type TranslationKey } from '../../src/i18n/index.js';

// MNE-001-810 and 814 (#1360): THE ENGLISH OF BEFORE IS A FIXTURE, not a copy typed here. Each row of
// tests/fixtures/cli/root-english-before-keys.json was read from the source of develop at 3ef664e8: `site` is the
// expression as the code wrote it and `en` is what it gave with the parameters of the row, without the line breaks,
// marks and colours the code still adds. The key has to give the same, byte for byte. A Spanish reader read that same
// English, so the Spanish is new; the screens are driven in root-family-run-time-by-key.spec.ts.

// MNE-001-814: the rows of the plurals were rendered by the catalogue of 3ef664e8 itself, so they have no `site`.

interface Before { key: TranslationKey; params: MessageParams; site?: string; en: string }
const BEFORE = JSON.parse(
  fs.readFileSync(path.join(__dirname, '../fixtures/cli/root-english-before-keys.json'), 'utf8')
) as Record<string, Before[]>;
afterEach(() => resetLanguage());

describe('MNE-001-810: the English of before, by key', () => {
  const rows = BEFORE['MNE-001-810'];

  it('every key gives, byte for byte, the English its site wrote', () => {
    for (const { key, params, en } of rows) expect(t(key, params, 'en'), key).toBe(en);
  });

  it('the Spanish is another text and carries every value', () => {
    for (const { key, params, en } of rows) {
      const spanish = t(key, params, 'es');
      expect(spanish, key).not.toBe(en);
      for (const value of Object.values(params).map(String)) expect(spanish, `${key}: ${value}`).toContain(value);
    }
  });

  it('the fixture covers every key of the block', () => {
    const source = fs.readFileSync(path.join(__dirname, '../../src/i18n/en.ts'), 'utf8');
    const block = source.slice(source.indexOf('family root, part 5 (MNE-001-810'), source.indexOf('end of I8b · root, part 5'));
    const covered = new Set<string>(rows.map((row) => row.key));
    expect([...block.matchAll(/^ {2}'([^']+)':/gm)].map((m) => m[1]).filter((key) => !covered.has(key))).toEqual([]);
  });
});

describe('MNE-001-814: the English says one of a thing in the singular', () => {
  const rows = BEFORE['MNE-001-814'];
  /** Written by hand: what each key says of 1. The old text said «There are 1 decisions». */
  const ONE: Partial<Record<TranslationKey, string>> = {
    'init.infra.rls.scoped': 'tenant t-1 scoped · 1 entity visible',
    'init.policies.intro_count': 'There is 1 decision I cannot make on my own.',
    'init.policies.non_interactive': 'Non-interactive mode: leaving 1 policy on its default.',
    'init.policies.check.summary': '1 policy, 1 still on defaults',
    'init.identity.chart_seeded': 'Chart of accounts seeded (1 account)',
    'init.identity.year_has': 'Fiscal year 2026 already has 1 period',
    'root.chat.compacted': 'Compacted: summarized 1 older message (~1 tokens); kept ~1 tokens intact.',
    'root.drafts.meta': '(1 line · conf 0.8 · pending_review · d-1)',
    'root.review.done': 'Done: 1 approved (1 corrected first), 1 rejected, 1 criterion seeded.',
    'report.trial_balance.footing': 'Debits 1.00   Credits 1.00   (1 account)',
    'report.general_ledger.page_totals': 'Page debits 1.00   page credits 1.00   (1 of 1 movement)',
    'platform.compact.transcript': 'transcript 1 message, ~1 tokens',
    'platform.compact.summarize': 'summarize 1 older message (~1 tokens)',
    'platform.compact.keep': 'keep 1 recent message (~1 tokens)',
    'platform.prompt_size.more_tools': '… 1 more tool',
  };
  /** The params of a row whose count is 2, with 1 in its place, as a number or as the text some leaves pass. */
  const withOne = (params: MessageParams, one: number | string) =>
    Object.fromEntries(Object.entries(params).map(([name, value]) => [name, value === 2 ? one : value])) as MessageParams;

  it('of 1, the singular', () => {
    const twos = rows.filter((row) => Object.values(row.params).includes(2));
    expect(twos.map((row) => row.key)).toEqual(Object.keys(ONE));
    for (const { key, params } of twos) for (const one of [1, '1']) expect(t(key, withOne(params, one), 'en'), key).toBe(ONE[key]);
  });

  it('of any other count, byte for byte the English of before', () => {
    for (const { key, params, en } of rows) expect(t(key, params, 'en'), key).toBe(en);
  });
});
