import { describe, expect, it } from 'vitest';
import { distributePtu, type PtuWorkerFacts } from '../../../src/services/payroll/mx/ptu-distribution.js';

// MNE-001-943 (#1419) · the PTU of the year split per worker, LFT arts. 123,
// 124 and 127, against figures worked out by hand.

const worker = (number: string, days: number, wages: string, extra: Partial<PtuWorkerFacts> = {}): PtuWorkerFacts => ({
  employeeId: `id-${number}`, number, name: `Worker ${number}`, days, wages, priorPtu: [], role: 'ordinary', ...extra,
});

describe('distributePtu, the hand case of three workers', () => {
  // PTU 110,600.00, so each half is 55,300.00. Days 365 + 365 + 120 = 850;
  // wages 182,500 + 109,500 + 24,000 = 316,000.
  //   A: 55,300 × 365/850 = 23,746.470588 + 55,300 × 182,500/316,000 = 31,937.50 → 55,683.970588
  //   B: 23,746.470588 + 55,300 × 109,500/316,000 = 19,162.50          → 42,908.970588
  //   C: 55,300 × 120/850 = 7,807.058824 + 55,300 × 24,000/316,000 = 4,200.00 → 12,007.058824
  // To the cent the floors add to 110,599.99; the one cent left goes to the
  // largest remainder, C's 0.8824: 55,683.97 · 42,908.97 · 12,007.06.
  // Caps (fr. VIII), three months as 90 days of the daily salary: A 500 × 90 =
  // 45,000.00; B 300 × 90 = 27,000.00, but B received 30,000, 33,000 and
  // 36,000 in the last three years, average 33,000.00, which favours B; C 200
  // × 90 = 18,000.00, above its share. Paid 45,000 + 33,000 + 12,007.06 =
  // 90,007.06; left undistributed 20,592.94.
  const sheet = distributePtu('110600.00', [
    worker('A', 365, '182500.00'),
    worker('B', 365, '109500.00', { priorPtu: ['30000.00', '33000.00', '36000.00'] }),
    worker('C', 120, '24000.00'),
  ]);
  const row = (n: string) => sheet.workers.find((w) => w.employee_number === n);

  it('splits each half by days and by wages, and ties the shares to the PTU to the cent', () => {
    expect(sheet.half).toBe('55300.0000');
    expect([sheet.total_days, sheet.total_wages]).toEqual([850, '316000.0000']);
    expect(row('A')).toMatchObject({ day_share: '23746.4706', wage_share: '31937.5000', share: '55683.97' });
    expect(row('B')).toMatchObject({ day_share: '23746.4706', wage_share: '19162.5000', share: '42908.97' });
    expect(row('C')).toMatchObject({ day_share: '7807.0588', wage_share: '4200.0000', share: '12007.06' });
  });

  it('caps each share at three months of salary or the three-year average, whichever favours the worker', () => {
    expect(row('A')).toMatchObject({ three_months_salary: '45000.00', prior_average: '0.00', cap: '45000.00', paid: '45000.00', over_cap: '10683.97' });
    expect(row('B')).toMatchObject({ three_months_salary: '27000.00', prior_average: '33000.00', cap: '33000.00', paid: '33000.00', over_cap: '9908.97' });
    expect(row('C')).toMatchObject({ three_months_salary: '18000.00', cap: '18000.00', paid: '12007.06', over_cap: '0.00' });
    expect([sheet.distributed, sheet.undistributed]).toEqual(['90007.06', '20592.94']);
  });
});

// MNE-001-1352 (#1778) · fr. VIII, the two limits of who has less than three
// years of service, by the STPS guide of 25 March 2022: a share of 60,000.00,
// three months of salary 500 × 90 = 45,000.00, the position's average 55,000.00.
describe('distributePtu, less than three years of service', () => {
  const only = (extra: Partial<PtuWorkerFacts>) => distributePtu('60000.00', [worker('N', 365, '182500.00', extra)]).workers[0];
  const stated = (amount: string) => ({ amount, source: 'stated' as const });

  it('ACCEPTANCE: the average of the position is a limit too, and the larger one is paid', () => {
    expect(only({ underThreeYears: true, positionAverage: stated('55000.00') })).toMatchObject({
      share: '60000.00', position_average: '55000.00', position_average_source: 'stated', cap: '55000.00', paid: '55000.00', over_cap: '5000.00',
    });
  });

  it('a position average below the other limits lowers nothing: neither the three months nor what the worker received', () => {
    expect(only({ underThreeYears: true, positionAverage: stated('20000.00') }).paid).toBe('45000.00');
    expect(only({ underThreeYears: true, positionAverage: stated('46000.00'), priorPtu: ['50000.00'] }).paid).toBe('50000.00');
  });

  it('without the average the sheet says it is missing, and with three years of service it does not count', () => {
    expect(only({ underThreeYears: true })).toMatchObject({ position_average: null, under_three_years: true, paid: '45000.00' });
    expect(only({ positionAverage: stated('55000.00') })).toMatchObject({ position_average: null, under_three_years: false, paid: '45000.00' });
  });
});

describe('distributePtu, who takes part (LFT art. 127)', () => {
  it('a director (fr. I) and an eventual worker under sixty days (fr. VII) take no share and count in no total', () => {
    const sheet = distributePtu('1000.00', [
      worker('A', 365, '36500.00'),
      worker('D', 365, '365000.00', { role: 'excluded' }),
      worker('E', 59, '5900.00', { role: 'eventual' }),
      worker('F', 60, '6000.00', { role: 'eventual' }),
    ]);
    expect(sheet.workers.map((w) => [w.employee_number, w.status])).toEqual([
      ['A', 'participates'], ['D', 'excluded'], ['E', 'under_sixty_days'], ['F', 'participates'],
    ]);
    expect([sheet.total_days, sheet.total_wages]).toEqual([425, '42500.0000']);
    expect(sheet.workers.find((w) => w.employee_number === 'D')).toMatchObject({ share: '0.00', paid: '0.00' });
    expect(Number(sheet.distributed) + Number(sheet.undistributed)).toBeCloseTo(1000, 2);
  });

  it('a confidence worker (fr. II) counts the wages of the best-paid ordinary worker plus 20 % at most', () => {
    // Ordinary A earns 100 a day; confidence K earns 200 a day, so K counts
    // 120 × 365 = 43,800.00 of its 73,000.00 in the wage half.
    const sheet = distributePtu('2000.00', [
      worker('A', 365, '36500.00'),
      worker('K', 365, '73000.00', { role: 'confidence' }),
    ]);
    expect(sheet.confidence_reference).toEqual({ employee_number: 'A', daily_salary: '100.0000', max_daily_salary: '120.0000' });
    expect(sheet.workers.find((w) => w.employee_number === 'K')).toMatchObject({ wages: '73000.0000', wages_counted: '43800.0000' });
    expect(sheet.total_wages).toBe('80300.0000');
  });

  it('a PTU of zero, or no worker with days, distributes nothing', () => {
    expect(distributePtu('0.00', [worker('A', 365, '36500.00')])).toMatchObject({ distributed: '0.00', undistributed: '0.00' });
    expect(distributePtu('500.00', [worker('D', 365, '1.00', { role: 'excluded' })])).toMatchObject({ distributed: '0.00', undistributed: '500.00' });
  });
});
