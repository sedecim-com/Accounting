import { Router, Response } from 'express';
import { z } from 'zod';
import { boundedString, emailString, uuidString } from '../../../utils/zod-compat.js';
import { schemaMessage } from '../../../utils/zod-client-errors.js';
import { requirePermission, requireEntityAccess } from '../middleware/auth.js';
import { asyncHandler, validateBody, type RouteRequest as Request } from '../middleware/async-handler.js';
import { NotFoundError } from '../../../utils/errors.js';
import {
  listVendors,
  getVendorById,
  createVendor,
  updateVendor,
  VENDOR_UPDATABLE_FIELDS,
} from '../../../services/ap/vendor-service.js';
import type { PaginationMeta } from '../../../types/index.js';
import { entityScope } from '../../../database/scope.js';
import { declararRiesgoRuta } from '../risk.js';

// ============================================================
// /v1/vendors — HTTP surface over the vendor master service.
// The rules live in services/ap/vendor-service.ts so the CLI and
// the agent reach the same behaviour; this file is only request
// parsing, permissions and response shape.
//
// `includeBankSecrets: true` on every call is not a preference:
// this surface has always returned the encrypted bank blobs in
// `SELECT *`, and the extraction is not the place to change what
// an existing client receives. The CLI never asks for them.
// ============================================================

const router = Router();

// ─── Schemas ───
// Decision review #1516: the DIOT identity. Null clears a field («not
// declared»); the pair and the country are checked by the service, against
// the 2025 layout, so the CLI and this surface refuse the same things.
const diotIdentitySchema = {
  tipo_tercero: boundedString({ max: 2 }).nullable().optional(),
  tipo_operacion: boundedString({ max: 2 }).nullable().optional(),
  id_fiscal_extranjero: boundedString({ max: 40 }).nullable().optional(),
  pais_residencia: boundedString({ max: 3 }).nullable().optional(),
  nacionalidad: boundedString({ max: 100 }).nullable().optional(),
  foreign_tax_jurisdiction: boundedString({ max: 300 }).nullable().optional(),
};

const createVendorSchema = z.object({
  entity_id: uuidString(),
  company_name: boundedString({ min: 1, max: 255 }),
  contact_name: boundedString({ max: 255 }).optional(),
  tax_id: boundedString({ max: 50 }).optional(),
  tax_id_type: boundedString({ max: 20 }).optional(),
  email: emailString().optional(),
  phone: boundedString({ max: 50 }).optional(),
  payment_terms: boundedString({ max: 50 }).optional(),
  default_expense_account_id: uuidString().optional(),
  currency_code: boundedString({ length: 3 }).optional(),
  bank_account_number: z.string().optional(),
  bank_routing_number: z.string().optional(),
  clabe: boundedString({ length: 18 }).optional(),
  bank_name: boundedString({ max: 255 }).optional(),
  is_1099_vendor: z.boolean().optional(),
  ...diotIdentitySchema,
});

const updateVendorSchema = z.object({
  company_name: boundedString({ min: 1, max: 255 }).optional(),
  contact_name: boundedString({ max: 255 }).optional(),
  email: emailString().optional(),
  phone: boundedString({ max: 50 }).optional(),
  payment_terms: boundedString({ max: 50 }).optional(),
  is_active: z.boolean().optional(),
  notes: z.string().optional(),
  ...diotIdentitySchema,
}).refine((o) => Object.keys(o).length > 0, { message: schemaMessage('error.VALIDATION_ERROR.schema.at_least_one_field') });

const meta = (req: Request) => ({
  request_id: req.headers['x-request-id'],
  timestamp: new Date().toISOString(),
  version: 'v1',
});

// GET /v1/vendors
router.get('/', requirePermission('bills:read'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  const { entity_id, is_active, search, page = '1', per_page = '50' } = req.query;
  const entityId = (entity_id as string) || req.entityId!;
  const pageNum = Math.max(1, parseInt(page as string, 10));
  const perPage = Math.min(100, parseInt(per_page as string, 10));

  const { rows, total } = await listVendors(entityId, {
    isActive: is_active === undefined ? undefined : is_active === 'true',
    search: search as string | undefined,
    limit: perPage,
    offset: (pageNum - 1) * perPage,
    includeBankSecrets: true,
  });

  const pagination: PaginationMeta = {
    page: pageNum,
    per_page: perPage,
    total_pages: Math.ceil(total / perPage),
    total_count: total,
    next_cursor: null,
    prev_cursor: null,
  };

  res.json({ data: rows, pagination, meta: meta(req) });
}));

// POST /v1/vendors
// CONTRACT (MNE-001-1180): without `currency_code` (absent or blank) the vendor
// is created in the entity's functional currency; it used to be USD.
router.post('/', declararRiesgoRuta({ riesgo: 'escritura', escribe: "vendors; with no currency_code, in the entity's functional currency" }), requirePermission('bills:create'), requireEntityAccess, validateBody(createVendorSchema), asyncHandler(async (req: Request, res: Response) => {
  const vendor = await createVendor(
    { ...req.body, created_by: req.user!.user_id },
    { includeBankSecrets: true }
  );
  res.status(201).json({ data: vendor, meta: meta(req) });
}));

// GET /v1/vendors/:id
router.get('/:id', requirePermission('bills:read'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  const vendor = await getVendorById(req.params.id, entityScope(req.tenantId!, req.entityId!), { includeBankSecrets: true });
  if (!vendor) throw new NotFoundError('Vendor', req.params.id);
  res.json({ data: vendor, meta: meta(req) });
}));

// PATCH /v1/vendors/:id
router.patch('/:id', declararRiesgoRuta({ riesgo: 'escritura', escribe: 'vendors' }), requirePermission('bills:create'), requireEntityAccess, validateBody(updateVendorSchema), asyncHandler(async (req: Request, res: Response) => {
  const patch = Object.fromEntries(
    VENDOR_UPDATABLE_FIELDS.filter((f) => req.body[f] !== undefined).map((f) => [f, req.body[f]])
  );
  const vendor = await updateVendor(
    req.params.id,
    entityScope(req.tenantId!, req.entityId!),
    patch,
    { userId: req.user!.user_id, tenantId: req.tenantId },
    { includeBankSecrets: true }
  );
  res.json({ data: vendor, meta: meta(req) });
}));

export default router;
