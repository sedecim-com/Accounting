import { afterEach, describe, expect, it, vi } from 'vitest';

// ============================================================
// MNE-001-1042 (#1076) · what doctor says when the next pay run of a Mexican
// entity has no work-risk premium, in both languages, and which period it
// looks at. The query and the close are in the integration spec of the task.
// ============================================================

const db = vi.hoisted(() => ({ rows: [] as unknown[] }));
vi.mock('../../src/database/connection.js', () => ({
  query: vi.fn(() => Promise.resolve({ rows: db.rows })),
  withTenant: vi.fn(async (_t: string, fn: () => Promise<unknown>) => fn()),
  withTransaction: vi.fn(),
  enterTenant: vi.fn(),
  currentTenant: vi.fn(),
}));

import { checkRiskPremiumOfNextPeriod } from '../../src/ai/doctor-service.js';
import { censusRiskPremiumOfNextPeriod } from '../../src/services/payroll/mx/risk-premium-of-next-period.js';
import { resetLanguage, setLanguage } from '../../src/i18n/index.js';

const TODAY = '2026-12-22';
const YEAR = { from: '2026-03-01', to: '2027-02-28' };
const row = (over: Record<string, unknown> = {}) => ({
  entity_id: 'e1', entity_name: 'Acme', tax_id: 'AAA010101AAA', registration: 'Y5412345109', frequency: null,
  last_end: null, next_start: null, next_end: null, windows: [], ...over,
});
const missingOn = async (over: Record<string, unknown>, today = TODAY) => {
  db.rows = [row(over)];
  return (await censusRiskPremiumOfNextPeriod({}, today)).missing.map((m) => [m.missingOn, m.periodStart, m.periodEnd]);
};

describe('doctor on the work-risk premium of the next pay period (MNE-001-1042)', () => {
  afterEach(() => resetLanguage());

  it.each([
    ['en' as const,
      'the next pay run is refused in 2 Mexican entities with no work-risk premium recorded: ' +
        'Acme (registration Y5412345109, from 2026-12-22) · Beta (no IMSS employer registration, from 2026-12-22)',
      'no Mexican entity has workers', '1 Mexican entity has the premium of the next pay period'],
    ['es' as const,
      'la siguiente nómina no se va a calcular en 2 entidades mexicanas sin prima de riesgo de trabajo registrada: ' +
        'Acme (registro patronal Y5412345109, desde el 2026-12-22) · Beta (sin registro patronal del IMSS, desde el 2026-12-22)',
      'ninguna entidad mexicana tiene trabajadores', '1 entidad mexicana tiene la prima del siguiente periodo de nómina'],
  ])('says it in %s, with one command per entity', async (language, missing, none, ok) => {
    setLanguage(language);
    db.rows = [row(), row({ entity_id: 'e2', entity_name: 'Beta', tax_id: 'BBB010101BBB', registration: null })];
    expect(await checkRiskPremiumOfNextPeriod(TODAY)).toMatchObject({
      level: 'warn', detail: missing,
      fix: 'mnemosine entity risk-premium add AAA010101AAA · mnemosine entity edit BBB010101BBB --imss-registration <number>',
    });
    db.rows = [];
    expect((await checkRiskPremiumOfNextPeriod(TODAY)).detail).toBe(none);
    db.rows = [row({ windows: [YEAR] })];
    expect(await checkRiskPremiumOfNextPeriod(TODAY)).toMatchObject({ level: 'ok', detail: ok });
  });

  it('looks at the period on file, else the one the schedule computes after the last run, else today', async () => {
    expect(await missingOn({ next_start: '2026-12-16', next_end: '2026-12-31', last_end: '2026-12-15', frequency: 'quincenal' }))
      .toEqual([['2026-12-16', '2026-12-16', '2026-12-31']]);
    expect(await missingOn({ last_end: '2027-02-28', frequency: 'quincenal', windows: [YEAR] }))
      .toEqual([['2027-03-01', '2027-03-01', '2027-03-15']]);
    expect(await missingOn({})).toEqual([[TODAY, TODAY, TODAY]]);
  });

  it('a week across 1 March is named on the first day with no premium, not on the first of the week', async () => {
    expect(await missingOn({ next_start: '2027-02-25', next_end: '2027-03-03', windows: [YEAR] }))
      .toEqual([['2027-03-01', '2027-02-25', '2027-03-03']]);
  });

  it('an entity with two schedules is one entity, with the earliest day', async () => {
    db.rows = [row({ next_start: '2026-12-16', next_end: '2026-12-31' }), row({ next_start: '2026-12-14', next_end: '2026-12-20' })];
    const census = await censusRiskPremiumOfNextPeriod({}, TODAY);
    expect(census.entities).toBe(1);
    expect(census.missing.map((m) => m.missingOn)).toEqual(['2026-12-14']);
  });
});
