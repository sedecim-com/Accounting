import { Router, Response } from 'express';
import { z } from 'zod';
import { boundedString } from '../../../utils/zod-compat.js';
import { requirePermission, requireEntityAccess } from '../middleware/auth.js';
import { asyncHandler, validateBody, validateQuery, type RouteRequest as Request } from '../middleware/async-handler.js';
import { ValidationError } from '../../../utils/errors.js';
import { withTenant } from '../../../database/connection.js';
import { resolveEntity } from '../../../ai/context.js';
import {
  canonicalDraftHash,
  listDrafts, approveDraft, rejectDraft, DraftValidationError,
} from '../../../ai/draft-service.js';
import {
  listQuestions, answerQuestion, dismissQuestion, searchPrecedents,
} from '../../../ai/question-service.js';
import type { AgentContext } from '../../../ai/context.js';
import { declararRiesgoRuta } from '../risk.js';

const router = Router();

// ============================================================
// /v1/ai — the surface the CLI was missing to stop being a
// database client.
//
// The eleven READ tools already had endpoints (accounts,
// customers, vendors, journal-entries and the six reports). Here go
// the ones that did not: drafts, questions and precedents.
//
// Each request runs inside withTenant() — the form that SCOPES, not
// enterWith() — because a server handles many tenants in the same
// process and the context must not outlive the request.
// ============================================================

/**
 * The context the services expect, built from the token.
 * The entity comes from the x-entity-id header already validated by
 * requireEntityAccess: the model never chooses it.
 */
async function contextFrom(req: Request): Promise<AgentContext> {
  const entityId = req.entityId;
  if (!entityId) throw new ValidationError('Missing entity: send x-entity-id');
  return resolveEntity(entityId);
}

/** Wraps the handler in the token's tenant. */
function scoped(fn: (req: Request, res: Response, ctx: AgentContext) => Promise<void>) {
  return asyncHandler(async (req: Request, res: Response) => {
    const tenantId = req.tenantId;
    if (!tenantId) throw new ValidationError('The token carries no tenant');
    await withTenant(tenantId, async () => {
      const ctx = await contextFrom(req);
      await fn(req, res, ctx);
    });
  });
}

const meta = (req: Request) => ({
  request_id: req.headers['x-request-id'],
  timestamp: new Date().toISOString(),
  version: 'v1',
});

// ─── Schemas ───
const approveSchema = z.object({
  notes: boundedString({ max: 2000 }).optional(),
  /** The `hash` GET /drafts gave for the draft: the approval is bound to what was read. */
  hash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
});
const rejectSchema = z.object({ reason: boundedString({ min: 1, max: 2000 }) });
const answerSchema = z.object({
  answer: boundedString({ min: 1, max: 4000 }),
  is_precedent: z.boolean().optional(),
});
const draftStatus = z.enum(['pending_review', 'approved', 'rejected']);
const questionStatus = z.enum(['pending', 'answered', 'dismissed']);
const precedentSearch = boundedString({ min: 1 });

// ─── Drafts ───

// CONTRACT (compatible): each draft carries `hash`, the sha256 of what an
// approval would post.
router.get('/drafts', requirePermission('journal_entries:read'), requireEntityAccess,
  validateQuery('status', draftStatus.optional()),
  scoped(async (req, res, ctx) => {
    const status = req.query.status as z.infer<typeof draftStatus> | undefined;
    const drafts = await listDrafts(ctx, status, { limit: 100, newestFirst: true });
    res.json({ data: drafts.map((d) => ({ ...d, hash: canonicalDraftHash(d.payload, d.origin) })), meta: meta(req) });
  })
);

// LA PUERTA DE LOS CUATRO OJOS, y por eso `agente: false` esta escrito
// aunque sea el valor por omision: esta ruta aprueba lo que el agente
// propuso, y si el agente pudiera llamarla proponer y disponer serian el
// mismo acto. `declararRiesgoRuta` ya lo impediria —irreversible y agente
// juntos no compilan— pero la razon merece leerse aqui.
// CONTRACT (breaking by refusal): approving posts the entry, so it asks for
// `journal_entries:post` besides `journal_entries:create`.
// CONTRACT (compatible): the body takes an optional `hash`. With it, a draft
// that changed since it was read answers 409 and posts nothing, and one that is
// not 64 hexadecimal characters answers 422. Without it nothing is compared.
router.post('/drafts/:id/approve', declararRiesgoRuta({ riesgo: 'irreversible', agente: false, escribe: 'journal_entries + journal_entry_lines POSTEADOS al aprobar el borrador; ai_drafts.status; bills + bill_lines + pre_registrations cuando el borrador viene de un CFDI recibido (#318)' }), requirePermission('journal_entries:create', 'journal_entries:post'), requireEntityAccess,
  validateBody(approveSchema),
  scoped(async (req, res, ctx) => {
    // The reviewer is the token's subject, not "the first active user": the
    // journal entry has to be attributed to whoever actually approved it.
    const reviewer = { userId: req.user!.user_id, email: req.user!.email };
    const { notes, hash } = req.body as z.infer<typeof approveSchema>;
    try {
      const posted = await approveDraft(ctx, req.params.id, reviewer, notes, hash);
      res.json({ data: posted, meta: meta(req) });
    } catch (err) {
      if (err instanceof DraftValidationError) {
        throw new ValidationError(err.message, undefined, { errors: err.errors });
      }
      throw err;
    }
  })
);

router.post('/drafts/:id/reject', declararRiesgoRuta({ riesgo: 'escritura', agente: false, escribe: 'ai_drafts.status + el motivo del revisor' }), requirePermission('journal_entries:create'), requireEntityAccess,
  validateBody(rejectSchema),
  scoped(async (req, res, ctx) => {
    const reviewer = { userId: req.user!.user_id, email: req.user!.email };
    await rejectDraft(ctx, req.params.id, reviewer, req.body.reason);
    res.json({ data: { rejected: true }, meta: meta(req) });
  })
);

// ─── Questions and precedents ───

router.get('/questions', requirePermission('journal_entries:read'), requireEntityAccess,
  validateQuery('status', questionStatus.optional()),
  scoped(async (req, res, ctx) => {
    const status = req.query.status as z.infer<typeof questionStatus> | undefined;
    const questions = await listQuestions(ctx, status);
    res.json({ data: questions, meta: meta(req) });
  })
);

router.post('/questions/:id/answer', declararRiesgoRuta({ riesgo: 'escritura', agente: false, escribe: 'ai_questions.answer + precedentes' }), requirePermission('journal_entries:create'), requireEntityAccess,
  validateBody(answerSchema),
  scoped(async (req, res, ctx) => {
    await answerQuestion(ctx, req.params.id, req.body.answer, req.user!.email, req.body.is_precedent ?? true);
    res.json({ data: { answered: true }, meta: meta(req) });
  })
);

router.post('/questions/:id/dismiss', declararRiesgoRuta({ riesgo: 'escritura', agente: false, escribe: 'ai_questions.status' }), requirePermission('journal_entries:create'), requireEntityAccess,
  scoped(async (req, res, ctx) => {
    await dismissQuestion(ctx, req.params.id, req.user!.email);
    res.json({ data: { dismissed: true }, meta: meta(req) });
  })
);

router.get('/precedents', requirePermission('journal_entries:read'), requireEntityAccess,
  validateQuery('search', precedentSearch),
  scoped(async (req, res, ctx) => {
    const search = req.query.search as string;
    const precedents = await searchPrecedents(ctx, search);
    res.json({ data: precedents, meta: meta(req) });
  })
);

export default router;
