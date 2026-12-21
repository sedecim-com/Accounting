import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { query, closeDatabase } from '../../src/database/connection.js';
import { crearInquilino, type Fixture } from './helpers/tenant-fixture.js';
import { createJob } from '../../src/ai/jobs/job-store.js';
import { runDueJobs } from '../../src/ai/jobs/runner.js';
import { conCorridaRegistrada } from '../../src/ai/ingest-runs.js';
import type { AgentContext } from '../../src/ai/context.js';

// ============================================================
// MNE-001-1144 · A STORED POSTGRES MESSAGE DOES NOT KEEP THE VALUE IT QUOTES (#1345)
//
// A Postgres data exception quotes the value it refused: 22P02 says
// «invalid input syntax for type numeric: "<value>"». The job runner stored
// `err.message` in ai_job_runs.detail, and the ingest run in
// ai_ingest_runs.error, so whatever the value held (an RFC, a name) stayed
// in a table any reviewer reads. Both now store safeErrorLog(err).message
// (MNE-001-1127): the same sentence, with the quoted value cut out.
//
// The 22P02 is a real one, raised by this Postgres on a synthetic value.
// ============================================================

const SYNTHETIC = 'ZZZZ991144ZZ9';

/** A real 22P02 from the server, quoting SYNTHETIC. */
const raise22P02 = async (): Promise<never> => {
  await query('SELECT $1::numeric AS n', [SYNTHETIC]);
  throw new Error('the cast did not fail');
};

let f: Fixture;
let ctx: AgentContext;

beforeAll(async () => {
  f = await crearInquilino('MNE-001-1144 · pg quoted value');
  ctx = {
    entityId: f.entityId,
    entityName: 'MNE-001-1144',
    tenantId: f.tenantId,
    currency: 'MXN',
    country: 'MX',
    accountingStandard: 'mx_nif',
    taxId: 'XAXX010101000',
  };
}, 120_000);

afterAll(async () => {
  await closeDatabase();
});

describe('a job whose wake-gate fails with a 22P02', () => {
  it('stores in ai_job_runs.detail the message without the value it quoted', async () => {
    const job = await createJob(ctx, { name: 'mne-001-1144', kind: 'close_verification', schedule: '* * * * *' });
    // Due now. Whole seconds: the claim compares next_run_at with the value a JS Date read back.
    await query(`UPDATE ai_jobs SET next_run_at = date_trunc('second', NOW()) - interval '1 minute' WHERE id = $1 AND entity_id = $2`, [
      job.id,
      ctx.entityId,
    ]);

    const progress: string[] = [];
    const outcomes = await runDueJobs(ctx, {
      only: new Set([job.id]),
      gate: raise22P02,
      runAgentTurn: () => Promise.reject(new Error('the agent must not run')),
      onProgress: (m) => progress.push(m),
    });

    expect(outcomes).toHaveLength(1);
    expect(outcomes[0].status).toBe('error');
    expect(outcomes[0].recordError).toBeUndefined();
    expect(outcomes[0].detail).not.toContain(SYNTHETIC);

    const runs = await query<{ detail: { phase: string; error: string } }>(
      `SELECT detail FROM ai_job_runs WHERE job_id = $1 AND entity_id = $2`,
      [job.id, ctx.entityId]
    );
    expect(runs.rows).toHaveLength(1);
    const { detail } = runs.rows[0];
    expect(detail.phase).toBe('wake_gate');
    expect(detail.error).toBe('invalid input syntax for type numeric: "…"');
    expect(JSON.stringify(detail)).not.toContain(SYNTHETIC);
    expect(progress.join('\n')).not.toContain(SYNTHETIC);
  });
});

describe('an ingest run whose body fails with a 22P02', () => {
  it('stores in ai_ingest_runs.error the message without the value it quoted', async () => {
    let id: string | null = null;
    await expect(
      conCorridaRegistrada({
        ctx,
        apertura: { provider: 'anthropic', model: 'claude-opus-5', filesTotal: 1, autoPostEnabled: false, createdBy: 'mne-001-1144' },
        cuerpo: async (runId) => {
          id = runId;
          return raise22P02();
        },
        cierre: () => ({
          sospechaCount: 0, draftsCreated: 0, inputTokens: 0, outputTokens: 0, estimatedCostUsd: null, durationMs: 1,
        }),
        onAviso: (m) => expect.unreachable(`no warning expected: ${m}`),
      })
    ).rejects.toMatchObject({ code: '22P02' });

    expect(id).not.toBeNull();
    const r = await query<{ status: string; error: string }>(
      `SELECT status, error FROM ai_ingest_runs WHERE id = $1 AND entity_id = $2`,
      [id, ctx.entityId]
    );
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0].status).toBe('failed');
    expect(r.rows[0].error).toBe('invalid input syntax for type numeric: "…"');
  });
});
