import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';
import { LEGAL_PARAMETERS_SEED } from '../../../src/services/jurisdiction/legal-parameters-seed.js';
import { LISR_MAX_RATES, LISR_RATE_NAMES } from '../../../src/services/assets/lisr-max-rates.js';
import { CATALOGO_LISR } from '../../../src/services/assets/asset-service.js';
import { t } from '../../../src/i18n/index.js';

/**
 * MNE-001-1231 (#1069) · Every fraction of LISR arts. 34 and 35, by hand from
 * the text in force (Cámara de Diputados, «Última Reforma DOF 13-11-2026»).
 * What a machine then deducts is proven against Postgres in
 * tests/integration/mne-001-1231-lisr-arts-34-35.int.spec.ts.
 */

const PREFIX = 'income_tax.depreciation_max_rate.';
const seeded = LEGAL_PARAMETERS_SEED.filter((p) => p.key.startsWith(PREFIX));
const MIGRATION = readFileSync(
  join(process.cwd(), 'src/database/migrations/412_an_asset_class_carries_its_art_34_or_35_rate.sql'),
  'utf8'
).replace(/\s+/g, ' ');

/** [article, fraction, percent]; the six rates of migration 088 are the ones marked `088`. */
const LAW: ReadonlyArray<readonly [34 | 35, string, number, '088'?]> = [
  [34, 'fr. I, a)', 10], [34, 'fr. I, b)', 5, '088'],
  [34, 'fr. II, a)', 3], [34, 'fr. II, b)', 5], [34, 'fr. II, c)', 6], [34, 'fr. II, d)', 7], [34, 'fr. II, e)', 10],
  [34, 'fr. III', 10, '088'], [34, 'fr. IV', 6], [34, 'fr. V, a)', 25], [34, 'fr. V, b)', 10],
  [34, 'fr. VI', 25, '088'], [34, 'fr. VII', 30, '088'], [34, 'fr. VIII', 35, '088'], [34, 'fr. IX', 100],
  [34, 'fr. X, a)', 5], [34, 'fr. X, b)', 8], [34, 'fr. X, c)', 10], [34, 'fr. X, d)', 25], [34, 'fr. X, e)', 10],
  [34, 'fr. XI, a)', 8], [34, 'fr. XI, b)', 10], [34, 'fr. XII', 100], [34, 'fr. XIII', 100],
  [34, 'fr. XIV', 25], [34, 'fr. XV', 5],
  [35, 'fr. I', 5], [35, 'fr. II', 6], [35, 'fr. III', 7], [35, 'fr. IV', 8], [35, 'fr. V', 9], [35, 'fr. VI', 10],
  [35, 'fr. VII', 11], [35, 'fr. VIII', 12], [35, 'fr. IX', 16], [35, 'fr. X', 20], [35, 'fr. XI', 25],
  [35, 'fr. XII', 35], [35, 'fr. XIII', 50], [35, 'fr. XIV', 10, '088'],
];

describe('the fractions of LISR arts. 34 and 35', () => {
  const rates = [...LISR_MAX_RATES.values()].filter((r) => r.article !== 33);

  it('--lisr-rate names each one once, in the order of the law', () => {
    expect(rates.map((r) => r.basis)).toEqual(LAW.map(([article, fraction]) => `LISR art. ${article}, ${fraction}`));
  });

  it('each has the rate the law gives it: 34 rows of this migration, six of 088', () => {
    const early = new Set(CATALOGO_LISR.map((e) => e.maxRateKey));
    LAW.forEach(([article, fraction, percent, from088], i) => {
      const { key } = rates[i];
      expect(early.has(key), key).toBe(from088 !== undefined);
      if (from088) return;
      const row = seeded.find((p) => p.key === key);
      expect(row?.value, `art. ${article} ${fraction}`).toBe((percent / 100).toFixed(4));
      expect(row?.sourceNote).toContain(`LISR art. ${article}, ${fraction}: «${percent}% `);
    });
    expect(seeded).toHaveLength(34);
  });

  it('all date from 2014 but the two fractions added later', () => {
    expect(seeded.filter((p) => p.effectiveFrom !== '2014-01-01').map((p) => [p.key.slice(PREFIX.length), p.effectiveFrom])).toEqual([
      ['bicycles_and_electric_motorcycles', '2017-01-01'],
      ['real_estate_usufruct', '2022-01-01'],
    ]);
  });

  it('each seed row is the migration row, word for word', () => {
    for (const p of seeded) {
      const quoted = [p.jurisdiction, p.key, p.effectiveFrom, p.value, p.unit, p.sourceUrl, p.sourceNote]
        .map((v) => `'${v.replace(/'/g, "''")}'`);
      expect(MIGRATION, p.key).toContain(`(${quoted.join(', ')})`);
    }
    expect(MIGRATION.match(/\('MX', '/g)).toHaveLength(seeded.length);
    expect(MIGRATION).toContain('ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING');
  });
});

describe('the help of asset category create', () => {
  it.each(['en', 'es'] as const)('lists every name with its fraction, in %s', (language) => {
    const lines = t('help.asset.category.create.lisr_fractions', undefined, language).split('\n').filter((l) => l.startsWith('    '));
    expect(lines.map((l) => l.trim().split(/\s+/)[0])).toEqual([...LISR_RATE_NAMES]);
    for (const line of lines) {
      const [name, fraction] = /^ {4}(\S+)\s+(fr\. [^:]+):/.exec(line)?.slice(1) ?? [];
      // The basis is «LISR art. 34, fr. X», alone or followed by «: …».
      const basis = LISR_MAX_RATES.get(name)?.basis ?? '';
      expect(basis, line).toMatch(/^LISR art\. 3[345], /);
      expect(basis.split(', ').slice(1).join(', ').split(':')[0], line).toBe(fraction);
    }
  });
});
