import { resolvePolicy } from '../../../src/services/policy/policy-service.js';

/**
 * Answers `daily_salary_divisor = 365` for an entity whose panel was just
 * seeded. Decision review #1509 moved the default to 360 (LFT art. 89); the
 * specs that call this were written with figures built on the annual salary
 * ÷ 365, and they test something else (the provision's posting, its census,
 * the settlement's ISR). The 360 default has its own spec:
 * decision-review-1509-daily-salary-divisor.int.spec.ts.
 */
export async function keepDailySalaryDivisor365(f: { tenantId: string; entityId: string; userId: string }): Promise<void> {
  await resolvePolicy(
    { tenantId: f.tenantId, entityId: f.entityId },
    'daily_salary_divisor',
    '365',
    f.userId,
    'Figures of this spec were built on the annual salary ÷ 365.'
  );
}
