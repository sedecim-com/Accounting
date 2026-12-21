import { afterEach, describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

vi.mock('../../src/database/connection.js', () => ({
  query: vi.fn(),
  enterTenant: vi.fn(),
  currentTenant: vi.fn(),
  withTenant: vi.fn(async (_t: string, fn: () => Promise<unknown>) => fn()),
}));

import { checkLegalParametersInForce, CHECK_IDENTITIES } from '../../src/ai/doctor-service.js';
import { LEGAL_PARAMETER_READERS } from '../../src/services/jurisdiction/legal-parameter-readers.js';
import { query } from '../../src/database/connection.js';
import { resetLanguage, setLanguage } from '../../src/i18n/index.js';

// ============================================================
// MNE-001-328 (#123) · `doctor` FAILS ON A KEY WITH A READER AND NO FIGURE TODAY
//
// One query over the list of keys with a reader, for the fiscal jurisdictions of
// the active entities; the gap is judged here as the reader judges it
// (legal-parameters.ts): never loaded, not yet in force, repealed, not a figure.
// ============================================================

const mockQuery = query as unknown as Mock;
const TODAY = '2026-12-01';
const inForce = (jurisdiction: string, key: string) => ({ jurisdiction, key, value: '1.0000', since: '2014-01-01', first_from: '2014-01-01' });

beforeEach(() => mockQuery.mockReset());
afterEach(() => resetLanguage());

describe('checkLegalParametersInForce', () => {
  it('asks once, for the listed keys, on today, bounded by the active entities', async () => {
    mockQuery.mockResolvedValue({ rows: [inForce('MX', 'ptu.rate'), inForce('MX', 'income_tax.corporate_rate')] });
    const c = await checkLegalParametersInForce(TODAY);
    expect(mockQuery).toHaveBeenCalledTimes(1);
    const [sql, params] = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(sql).toMatch(/FROM legal_entities e\s+WHERE e\.is_active/);
    expect(sql).toMatch(/effective_from <= \$3::date\s+ORDER BY p\.effective_from DESC\s+LIMIT 1/);
    // #1486 · a key read only from a later date (readFrom) is not asked for before it.
    const asked = LEGAL_PARAMETER_READERS.filter((r) => r.readFrom === undefined || r.readFrom <= TODAY);
    expect(params).toEqual([asked.map((r) => r.jurisdiction), asked.map((r) => r.key), TODAY]);
    expect(asked.length).toBeLessThan(LEGAL_PARAMETER_READERS.length);
    expect(c).toMatchObject({ ...CHECK_IDENTITIES.legalParameters, level: 'ok' });
    expect(c.detail).toBe('2 keys with a reader have a figure in force on 2026-12-01 (MX)');
  });

  it('#1486 · asks for a key with readFrom from that day on, so the threshold of art. 78-D is due on 2027-01-01', async () => {
    mockQuery.mockResolvedValue({ rows: [] });
    const keysOn = async (day: string): Promise<string[]> => {
      mockQuery.mockClear();
      await checkLegalParametersInForce(day);
      return (mockQuery.mock.calls[0] as [string, unknown[]])[1][1] as string[];
    };
    expect(await keysOn('2026-12-31')).not.toContain('income_tax.deduction_control.income_threshold');
    expect(await keysOn('2026-12-31')).toContain('income_tax.deduction_control.loss_share_of_profit');
    expect(await keysOn('2027-01-01')).toContain('income_tax.deduction_control.income_threshold');
    expect(await keysOn('2027-01-01')).toHaveLength(LEGAL_PARAMETER_READERS.length);
  });

  it('is ok and says so when no active entity reads the law', async () => {
    mockQuery.mockResolvedValue({ rows: [] });
    const c = await checkLegalParametersInForce(TODAY);
    expect(c.level).toBe('ok');
    expect(c.detail).toBe('no active entity: no key of the law to check');
  });

  it('fails naming each gap, three at most, with the command that loads the law', async () => {
    mockQuery.mockResolvedValue({
      rows: [
        inForce('MX', 'ptu.rate'),
        { jurisdiction: 'MX', key: 'income_tax.exempt_cap.separation_uma_per_year_of_service', value: null, since: null, first_from: null },
        { jurisdiction: 'MX', key: 'test.later', value: null, since: null, first_from: '2027-01-01' },
        { jurisdiction: 'MX', key: 'test.repealed', value: null, since: '2020-01-01', first_from: '2019-01-01' },
        { jurisdiction: 'US', key: 'test.blank', value: ' ', since: '2020-01-01', first_from: '2020-01-01' },
      ],
    });
    const c = await checkLegalParametersInForce(TODAY);
    expect(c.level).toBe('fail');
    expect(c.detail).toBe(
      '4 keys with a reader have no figure in force on 2026-12-01: ' +
        'MX income_tax.exempt_cap.separation_uma_per_year_of_service (never loaded); ' +
        'MX test.later (its first row starts on 2027-01-01); ' +
        'MX test.repealed (repealed since 2020-01-01) and 1 more — what reads them refuses or leaves the figure uncalculated'
    );
    expect(c.fix).toBe(
      'mnemosine legal-parameter import <file.json> --source <official URL>  (each row with its date of entry; see what is loaded with mnemosine legal-parameter list)'
    );
  });

  // MNE-001-922: the border decrees end on 2026-12-31 by their own text (migration 376); the CFDI door refuses by key.
  it('a border-region rate repealed by the end of its decree is not a gap: on 2027-01-02 doctor stays ok', async () => {
    mockQuery.mockResolvedValue({
      rows: [
        inForce('MX', 'ptu.rate'),
        { jurisdiction: 'MX', key: 'vat.border_rate.northern', value: null, since: '2027-01-01', first_from: '2019-01-01' },
        { jurisdiction: 'MX', key: 'vat.border_rate.southern', value: null, since: '2027-01-01', first_from: '2021-01-01' },
      ],
    });
    const c = await checkLegalParametersInForce('2027-01-02');
    expect(c.level).toBe('ok');
    expect(c.detail).toBe('1 key with a reader has a figure in force on 2027-01-02 (MX)');
  });

  it('a value that is not a figure is a gap, as the reader judges it', async () => {
    mockQuery.mockResolvedValue({ rows: [{ jurisdiction: 'US', key: 'test.blank', value: '', since: '2020-01-01', first_from: '2020-01-01' }] });
    const c = await checkLegalParametersInForce(TODAY);
    expect(c.level).toBe('fail');
    expect(c.detail).toContain('US test.blank (its row in force does not hold a figure)');
  });

  it('speaks Spanish by key', async () => {
    setLanguage('es');
    mockQuery.mockResolvedValue({ rows: [{ jurisdiction: 'MX', key: 'test.k', value: null, since: null, first_from: null }] });
    const c = await checkLegalParametersInForce(TODAY);
    expect(c.detail).toContain('nunca se cargó');
    expect(c.fix).toContain('--source <URL oficial>');
  });
});
