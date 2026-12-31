import { Router, Response } from 'express';
import { z } from 'zod';
import { boundedString, emailString, integerNumber, uuidString } from '../../../utils/zod-compat.js';
import { keyedIssueParams, schemaMessage } from '../../../utils/zod-client-errors.js';
import { parseW4 } from '../../../services/payroll/usa/federal/w4.js';
import { INDIVIDUAL_TIN_RE } from '../../../services/ap/individual-tin.js';
import { query } from '../../../database/connection.js';
import { requirePermission, requireEntityAccess } from '../middleware/auth.js';
import { responseLanguage } from '../middleware/locale.js';
import { depositExclusionText } from '../../../i18n/deposit-exclusion-text.js';
import { t } from '../../../i18n/index.js';
import { asyncHandler, validateBody, type RouteRequest as Request } from '../middleware/async-handler.js';
import { AppError, NotFoundError, NotImplementedError, ValidationError } from '../../../utils/errors.js';
import { entityScope } from '../../../database/scope.js';
import { corridaEnEntidad } from '../../../services/payroll/common/alcance-nomina.js';
import {
  EMPLOYEE_POSITION,
  createEmployee,
  employeeOfUser,
  getEmployee,
  listEmployees,
  updateSalary,
  terminateEmployee,
  setEmployeeFiscalData,
} from '../../../services/payroll/common/employee-service.js';
import {
  createPaySchedule,
  generatePayPeriods,
} from '../../../services/payroll/common/pay-period-service.js';
import {
  createPayRun,
  calculatePayRun,
  approvePayRun,
  markPayRunPaid,
} from '../../../services/payroll/common/pay-run-service.js';
import { PAYROLL_PAYMENT_METHODS } from '../../../services/payments/payment-method.js';
import { postPayRunToGL } from '../../../services/payroll/common/gl-posting-service.js';
import { generateAndStampCfdiNomina } from '../../../services/payroll/mx/cfdi-nomina-generator.js';
import { generateSuaFile } from '../../../services/payroll/mx/sua-generator.js';
import { getPaycheck } from '../../../services/payroll/common/paycheck-read-service.js';
import { calculateFiniquito } from '../../../services/payroll/mx/finiquito-calculator.js';
import { generateW2, withEmployeeSsn, type W2Data } from '../../../services/payroll/usa/forms/w2-generator.js';
import { generateForm941 } from '../../../services/payroll/usa/forms/form-941-generator.js';
import { generateForm940 } from '../../../services/payroll/usa/forms/form-940-generator.js';
import { generateW3, efw2LayoutNotVerified } from '../../../services/payroll/usa/forms/w3-generator.js';
import {
  createBenefitPlan,
  electBenefit,
  listBenefitPlans,
  listEmployeeElections,
} from '../../../services/payroll/usa/benefits/benefits-service.js';
import { generateIdseBatch } from '../../../services/payroll/integrations/imss-idse-adapter.js';
import { generateNachaFile } from '../../../services/payroll/usa/nacha-generator.js';
import { nachaCompanySchema } from '../../../services/payroll/usa/nacha-company.js';
import { addOpeningYtd, listOpeningYtd, OPENING_YTD_BASES } from '../../../services/payroll/usa/opening-ytd.js';
import { MINIMUM_WAGE_ZONES, PAY_RUN_TYPES } from '../../../database/enums.js';
import { declararRiesgoRuta } from '../risk.js';

const router = Router();

const meta = (req: Request) => ({
  request_id: req.headers['x-request-id'],
  timestamp: new Date().toISOString(),
  version: 'v1',
});

// ─── Request schemas ───
/**
 * EL CUERPO DEL FINIQUITO, ESTRICTO (T6 · #93).
 *
 * `.strict()` y no el `.strip()` por omisión de zod, que también bastaría para
 * descartar el campo. La diferencia es lo que ve el cliente: un descarte mudo
 * empieza a pagar otra cantidad sobre un finiquito REAL sin que nadie se
 * entere, y aquí el campo retirado —`prima_vacacional_pct`— es justo el que
 * pagaba cien veces de más. Quien lo siga mandando recibe un 422 que lo
 * NOMBRA, y va a buscar el panel, que es donde esa decisión vive.
 */
/** The message of every calendar date field below, by key (MNE-001-588). */
const DATE_FORMAT = schemaMessage('error.VALIDATION_ERROR.schema.date_format');

const finiquitoSchema = z
  .object({
    employee_id: uuidString(),
    termination_date: z.string().regex(/^\d{4}-\d{2}-\d{2}/, DATE_FORMAT),
    last_paid_through: z.string().regex(/^\d{4}-\d{2}-\d{2}/, DATE_FORMAT),
    termination_reason: z.enum(['renuncia', 'despido', 'rescision_por_el_trabajador', 'muerte']),
    pending_vacation_days: z.number().optional(),
    // Decision review #1509: the settlement pays the proportional vacation of
    // the current service year less the days already taken, and each premium
    // unless it is stated paid. The shell refuses a negative count by key.
    pending_vacation_premium_paid: z.boolean().optional(),
    vacation_days_taken_current_year: z.number().optional(),
    taken_vacation_premium_paid: z.boolean().optional(),
    // Decision review #1502: the aguinaldo of the year already paid comes off
    // the proportional one. The posted payroll is read; this declares the
    // year's total as the firm knows it, with its source (the shell refuses
    // a negative figure or a missing source by key).
    aguinaldo_paid_declared: z.union([z.number(), z.string()]).optional(),
    aguinaldo_paid_declared_source: z.string().optional(),
  })
  .strict();

/**
 * A Form W-4 as the form holds it (MNE-001-976, #91): the reading of `parseW4`,
 * so a field the form does not have, or one that is not what the form holds,
 * is a 422 by key that names it, never a field dropped in silence.
 */
const w4Schema = z.record(z.string(), z.unknown()).superRefine((value, ctx) => {
  try {
    parseW4(value);
  } catch (err) {
    if (!(err instanceof AppError) || err.messageKey === undefined) throw err;
    ctx.addIssue({ code: 'custom', ...keyedIssueParams(err.messageKey) });
  }
});

const setW4Schema = z.object({ w4_data: w4Schema, reason: z.string().optional() }).strict();

// Wages paid before the system, per base (decision review #1515). The writer
// reads each field as `employee opening-ytd add` does and refuses by key: the
// state goes with `suta` only, the wages are an amount with two decimals.
const openingYtdSchema = z.object({
  calendar_year: integerNumber().min(2000).max(2200),
  base: z.enum(OPENING_YTD_BASES),
  state: boundedString({ min: 2, max: 2 }).optional(),
  wages: boundedString({ min: 1, max: 15 }),
  source: boundedString({ min: 1, max: 500 }),
  reason: boundedString({ min: 1, max: 500 }),
}).strict();

// `reason` is asked for with `replaces_batch_id`, by the service (MNE-001-1348).
const nachaSchema = z.object({
  pay_run_id: uuidString(),
  company_info: nachaCompanySchema,
  replaces_batch_id: uuidString().optional(),
  reason: boundedString({ max: 500 }).optional(),
});

const createEmployeeSchema = z.object({
  entity_id: uuidString().optional(),
  // NOT NULL in `employees` and required by `employee create`: unpublished, a body that followed the contract was a 500 (MNE-001-1122).
  employee_number: boundedString({ min: 1, max: 30 }),
  first_name: boundedString({ min: 1, max: 100 }),
  last_name: boundedString({ min: 1, max: 100 }),
  email: emailString().optional(),
  country_code: z.enum(['MX', 'US']),
  hire_date: z.string().regex(/^\d{4}-\d{2}-\d{2}/, DATE_FORMAT),
  // Country-specific (one of these blocks)
  rfc: z.string().optional(),
  curp: z.string().optional(),
  nss: z.string().optional(),
  sbc: z.union([z.string(), z.number()]).optional(),
  // A US employee's SSN in clear, as `employee create --file` takes it; the service encrypts it, and no
  // answer, log or audit row carries it (MNE-001-1122). It used to publish `ssn_encrypted`, which nothing read.
  ssn: z.string().regex(INDIVIDUAL_TIN_RE, schemaMessage('error.VALIDATION_ERROR.employee.ssn_malformed')).optional(),
  work_state: z.string().optional(),
  residence_state: z.string().optional(),
  work_city: z.string().optional(),
  w4_data: w4Schema.optional(),
  salary_type: z.enum(['salary', 'hourly']).optional(),
  annual_salary: z.union([z.string(), z.number()]).optional(),
  hourly_rate: z.union([z.string(), z.number()]).optional(),
  // MNE-001-377: the worker's own minimum-wage zone, when it is not the entity's.
  minimum_wage_zone: z.enum(MINIMUM_WAGE_ZONES).optional(),
  // CONTRACT (MNE-001-1375): the position held from `hire_date` on, by the rule the file of `employee create` follows.
  position: z.string().regex(EMPLOYEE_POSITION, schemaMessage('error.VALIDATION_ERROR.employee.position_text')).optional(),
}).passthrough()
  // CONTRACT: every answer names it `position`. A body that names it as the column does passed and lost it (MNE-001-1375).
  .refine((body) => !('puesto' in body), { path: ['puesto'], message: schemaMessage('error.VALIDATION_ERROR.employee.position_field') })
  // CONTRACT: a hire holds its position from `hire_date`. A body that said another day passed, and the position was recorded from the hire date.
  .refine((body) => !('position_from' in body), { path: ['position_from'], message: schemaMessage('error.VALIDATION_ERROR.employee.position_from_field') });

const compensationChangeSchema = z.object({
  effective_date: z.string().regex(/^\d{4}-\d{2}-\d{2}/),
  salary_type: z.enum(['salary', 'hourly']),
  annual_salary: z.union([z.string(), z.number()]).optional(),
  hourly_rate: z.union([z.string(), z.number()]).optional(),
  reason: z.string().optional(),
});

// CONTRACT (MNE-001-1333): how the net pay moves is stated, never assumed; it
// stays on the paychecks of the run.
const postPayRunSchema = z.object({
  payment_method: z.enum(PAYROLL_PAYMENT_METHODS),
}).strict();

const createPayRunSchema = z.object({
  pay_period_id: uuidString(),
  // El vocabulario sale de src/database/enums.ts, no de una copia a mano.
  // Aceptaba 'finiquito', que el CHECK no tiene: la petición pasaba la
  // validación y Postgres lanzaba 23514, o sea un 500 en vez de un 422.
  // El valor canónico de un finiquito es 'final'.
  run_type: z.enum(PAY_RUN_TYPES).default('regular'),
  notes: z.string().optional(),
}).passthrough();

const electBenefitSchema = z.object({
  employee_id: uuidString(),
  benefit_plan_id: uuidString(),
  election_type: z.enum(['percentage', 'fixed_amount']),
  election_value: z.union([z.string(), z.number()]),
  effective_date: z.string().regex(/^\d{4}-\d{2}-\d{2}/),
});

const createBenefitPlanSchema = z.object({
  entity_id: uuidString().optional(),
  plan_name: boundedString({ min: 1 }),
  plan_type: z.enum(['401k', 'roth_401k', 'hsa', 'fsa', 'dcfsa', 'health_insurance', 'dental', 'vision', 'life']),
  is_pre_tax: z.boolean().default(true),
  annual_limit: z.union([z.string(), z.number()]).optional(),
  employer_match_formula: z.record(z.string(), z.unknown()).nullable().optional(),
}).passthrough();

// ---------- Employees ----------
router.get('/employees', requirePermission('payroll:read'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  const entityId = (req.query.entity_id as string) || req.entityId!;
  const rows = await listEmployees(req.tenantId!, {
    entity_id: entityId,
    status: req.query.status as string | undefined,
    country: req.query.country as string | undefined,
  });
  res.json({ data: rows, meta: meta(req) });
}));

router.get('/employees/:id', requirePermission('payroll:read'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  const emp = await getEmployee(req.params.id, entityScope(req.tenantId!, req.entityId!));
  res.json({ data: emp, meta: meta(req) });
}));

router.post(
  '/employees',
  declararRiesgoRuta({ riesgo: 'escritura', escribe: 'employees (the SSN is stored encrypted and never returned)' }),
  requirePermission('payroll:create'),
  requireEntityAccess,
  validateBody(createEmployeeSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const id = await createEmployee({
      ...req.body,
      tenant_id: req.tenantId!,
      entity_id: req.body.entity_id || req.entityId!,
      created_by: req.user!.user_id,
    });
    res.status(201).json({ data: { id }, meta: meta(req) });
  })
);

router.post(
  '/employees/:id/compensation',
  declararRiesgoRuta({ riesgo: 'escritura', escribe: 'employees + el historial salarial' }),
  requirePermission('payroll:update'),
  requireEntityAccess,
  validateBody(compensationChangeSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const { effective_date, salary_type, annual_salary, hourly_rate, reason } = req.body;
    await updateSalary(
      req.params.id,
      { salary_type, annual_salary, hourly_rate },
      effective_date,
      reason || '',
      entityScope(req.tenantId!, req.entityId!),
      req.user!.user_id
    );
    res.json({ data: { ok: true }, meta: meta(req) });
  })
);

// A US employee's new Form W-4 (MNE-001-976): `employee edit --w4` over HTTP, the same writer.
router.put(
  '/employees/:id/w4',
  declararRiesgoRuta({ riesgo: 'escritura', escribe: 'employees.w4_data, employees.is_exempt_fit; audit_log' }),
  requirePermission('payroll:update'),
  requireEntityAccess,
  validateBody(setW4Schema),
  asyncHandler(async (req: Request, res: Response) => {
    const { w4_data, reason } = req.body as z.infer<typeof setW4Schema>;
    const written = await setEmployeeFiscalData(req.params.id, { w4_data }, entityScope(req.tenantId!, req.entityId!), {
      userId: req.user!.user_id,
      reason,
    });
    res.json({ data: written, meta: meta(req) });
  })
);

// `employee opening-ytd add | list` over HTTP, the same writer (decision review #1515).
router.get('/employees/:id/opening-ytd', requirePermission('payroll:read'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  const rows = await listOpeningYtd(req.params.id, entityScope(req.tenantId!, req.entityId!));
  res.json({ data: rows, meta: meta(req) });
}));

router.post(
  '/employees/:id/opening-ytd',
  declararRiesgoRuta({ riesgo: 'escritura', escribe: 'payroll_opening_ytd (insert only) and audit_log; no journal entry' }),
  requirePermission('payroll:update'),
  requireEntityAccess,
  validateBody(openingYtdSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const { calendar_year, ...rest } = req.body as z.infer<typeof openingYtdSchema>;
    const row = await addOpeningYtd(req.params.id, { year: calendar_year, ...rest }, entityScope(req.tenantId!, req.entityId!), {
      userId: req.user!.user_id,
    });
    res.status(201).json({ data: row, meta: meta(req) });
  })
);

router.post('/employees/:id/terminate', declararRiesgoRuta({ riesgo: 'escritura', escribe: 'employees.termination_date/status, and employees.puesto: the position held on that day; no journal entry' }), requirePermission('payroll:update'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  const { termination_date, termination_reason } = req.body;
  if (!termination_date) throw new ValidationError('termination_date required');
  await terminateEmployee(
    req.params.id,
    termination_date,
    termination_reason || '',
    entityScope(req.tenantId!, req.entityId!)
  );
  res.json({ data: { ok: true }, meta: meta(req) });
}));

// ---------- Pay schedules & periods ----------
router.post('/pay-schedules', declararRiesgoRuta({ riesgo: 'escritura', escribe: 'pay_schedules' }), requirePermission('payroll:create'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  const id = await createPaySchedule({
    ...req.body,
    tenant_id: req.tenantId!,
    entity_id: req.body.entity_id || req.entityId!,
  });
  res.status(201).json({ data: { id }, meta: meta(req) });
}));

/**
 * `count` had no bound: a loop of INSERTs as long as the caller liked. Four
 * years of weekly periods is 208; nothing legitimate asks for more in one call.
 */
const generatePeriodsSchema = z.object({ count: integerNumber().min(1).max(208).optional() });

router.post('/pay-schedules/:id/generate-periods', declararRiesgoRuta({ riesgo: 'escritura', escribe: 'pay_periods' }), requirePermission('payroll:create'), requireEntityAccess, validateBody(generatePeriodsSchema), asyncHandler(async (req: Request, res: Response) => {
  const { count = 24 } = req.body as { count?: number };
  // TEN-11 (#235): the guard validates the declared entity; handing it to the
  // service is what scopes the schedule. Both.
  const ids = await generatePayPeriods(entityScope(req.tenantId!, req.entityId!), req.params.id, count);
  res.json({ data: { period_ids: ids }, meta: meta(req) });
}));

router.get('/pay-periods', requirePermission('payroll:read'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  const entityId = (req.query.entity_id as string) || req.entityId!;
  const result = await query(
    `SELECT pp.* FROM pay_periods pp
     JOIN pay_schedules ps ON ps.id = pp.pay_schedule_id
     WHERE ps.entity_id = $1
     ORDER BY pp.period_start DESC LIMIT 100`,
    [entityId]
  );
  res.json({ data: result.rows, meta: meta(req) });
}));

// ---------- Pay runs ----------
router.post(
  '/pay-runs',
  declararRiesgoRuta({ riesgo: 'escritura', escribe: 'pay_runs (borrador)' }),
  requirePermission('payroll:create'),
  validateBody(createPayRunSchema),
  requireEntityAccess,
  asyncHandler(async (req: Request, res: Response) => {
    // T9c: the period the run is created on must belong to the active entity,
    // or the run was born with the caller's tenant and the victim's entity.
    // MNE-001-777: createPayRun checks it, with the same path predicate, in the
    // read that locks the period (MNE-001-068), and answers the same 404 for a
    // foreign period and a missing one; this route read it once more before.
    const id = await createPayRun({
      ...req.body,
      tenant_id: req.tenantId!,
      created_by: req.user!.user_id,
    }, entityScope(req.tenantId!, req.entityId!));
    res.status(201).json({ data: { id }, meta: meta(req) });
  })
);

router.post(
  '/pay-runs/:id/calculate',
  declararRiesgoRuta({ riesgo: 'escritura', escribe: 'paychecks calculados; ninguna poliza' }),
  requirePermission('payroll:create'),
  requireEntityAccess,
  asyncHandler(async (req: Request, res: Response) => {
    const { warnings } = await calculatePayRun(
      req.params.id,
      { ...req.body, tenant_id: req.tenantId!, created_by: req.user!.user_id },
      entityScope(req.tenantId!, req.entityId!)
    );
    const r = await query(`SELECT * FROM pay_runs WHERE id = $1`, [req.params.id]);
    // CONTRACT: `warnings` names each yearly parameter the pay date found without its new row (MNE-001-636),
    // and each disability leave whose quotas the reader has to look at, with its `reason` (MNE-001-1258),
    // and each worker whose deductions have no SAT key, which the payroll CFDI refuses (MNE-001-1322). The body's
    // lines take what the file of `pay-run calculate` takes, `disability_indemnity_due_by` (MNE-001-1273)
    // and `overtime_week` (MNE-001-1318) included.
    res.json({ data: { ...r.rows[0], warnings }, meta: meta(req) });
  })
);

router.post(
  '/pay-runs/:id/approve',
  declararRiesgoRuta({ riesgo: 'irreversible', escribe: 'pay_runs.status: la aprobacion que habilita el posteo y el pago' }),
  requirePermission('payroll:approve'),
  requireEntityAccess,
  asyncHandler(async (req: Request, res: Response) => {
    await approvePayRun(req.params.id, req.user!.user_id, entityScope(req.tenantId!, req.entityId!));
    res.json({ data: { ok: true }, meta: meta(req) });
  })
);

router.post(
  '/pay-runs/:id/post-to-gl',
  declararRiesgoRuta({ riesgo: 'irreversible', escribe: 'journal_entries POSTEADOS + account_balances + paychecks.payment_method' }),
  requirePermission('payroll:approve'),
  requireEntityAccess,
  validateBody(postPayRunSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const journalEntryId = await postPayRunToGL(
      req.params.id,
      req.user!.user_id,
      req.user!.tenant_id,
      req.entityId!,
      (req.body as z.infer<typeof postPayRunSchema>).payment_method
    );
    res.json({ data: { journal_entry_id: journalEntryId }, meta: meta(req) });
  })
);

router.post(
  '/pay-runs/:id/mark-paid',
  declararRiesgoRuta({ riesgo: 'irreversible', escribe: 'pay_runs.status = paid: afirma que el dinero salio' }),
  requirePermission('payroll:approve'),
  requireEntityAccess,
  asyncHandler(async (req: Request, res: Response) => {
    await markPayRunPaid(req.params.id, entityScope(req.tenantId!, req.entityId!));
    res.json({ data: { ok: true }, meta: meta(req) });
  })
);

router.get('/pay-runs/:id', requirePermission('payroll:read'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  // La frontera va DENTRO del SQL: RLS tapa hoy estas tres consultas, pero un
  // 404 que depende de una política de la base es un 404 que desaparece el día
  // que alguien las corra con otro rol. Y la serie TEN dice 404, no 403.
  // T9c: y la ENTIDAD también, que el inquilino no acota este eje. `pay_runs`
  // no tiene `entity_id`: se llega por periodo y calendario.
  const run = await query(
    `SELECT * FROM pay_runs WHERE id = $1 AND tenant_id = $2
        AND ${corridaEnEntidad('pay_runs.pay_period_id', 3)}`,
    [req.params.id, req.user!.tenant_id, req.entityId!]
  );
  if (run.rows.length === 0) throw new NotFoundError('PayRun', req.params.id);
  const paychecks = await query(`SELECT * FROM paychecks WHERE pay_run_id = $1 AND tenant_id = $2`, [req.params.id, req.user!.tenant_id]);
  res.json({ data: { ...run.rows[0], paychecks: paychecks.rows }, meta: meta(req) });
}));

// ---------- MX CFDI payroll (Nomina complement) ----------
router.post('/paychecks/:id/cfdi-nomina', declararRiesgoRuta({ riesgo: 'externo', escribe: 'TIMBRA el CFDI de nomina ante un PAC' }), requirePermission('payroll:approve'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  const result = await generateAndStampCfdiNomina(
    req.params.id,
    { tenantId: req.tenantId!, userId: req.user!.user_id },
    entityScope(req.tenantId!, req.entityId!)
  );
  res.json({ data: result, meta: meta(req) });
}));

// ---------- MX: the month's quota reconciliation sheet (not the SUA import file; MNE-001-929) ----------
router.post('/sua', declararRiesgoRuta({ riesgo: 'escritura', escribe: 'tax_form_filings + the quota reconciliation sheet, which the SUA does not import; nothing is sent' }), requirePermission('payroll:approve'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  const { entity_id, year, month } = req.body;
  if (!year || !month) throw new ValidationError('year, month required');
  const { filing: _filing, ...result } = await generateSuaFile(req.tenantId!, entity_id || req.entityId!, year, month);
  res.json({ data: result, meta: meta(req) });
}));

// ---------- MX Finiquito (severance settlement) ----------
// `requireEntityAccess` NO es adorno: D1a hizo que el finiquito se calcule
// con el contexto {tenantId, entityId} para poder leer el panel (los días de
// aguinaldo y la prima vacacional son de la entidad), y en cuanto una ruta
// acota su trabajo por la entidad de la PETICIÓN, la cabecera x-entity-id
// pasa a elegir sobre qué libros se opera. Sin la guarda bastaba con
// cambiarla para liquidar a alguien de otra entidad del mismo inquilino.
// Es la sexta vez que esta frontera aparece en el proyecto y la primera en
// nómina: la puerta la abrió el propio arreglo de este tramo.
// POST que calcula y contesta: el finiquito no se guarda en ninguna parte.
router.post('/finiquito', declararRiesgoRuta({ riesgo: 'lectura' }), requirePermission('payroll:create'), requireEntityAccess, validateBody(finiquitoSchema), asyncHandler(async (req: Request, res: Response) => {
  // El inquilino y la entidad viajan APARTE del cuerpo: el finiquito lee el
  // panel de políticas (`dias_aguinaldo`, `prima_vacacional_pct`) y acota el
  // empleado por inquilino dentro del SQL, y ninguna de las dos cosas puede
  // salir de un JSON que manda el cliente.
  //
  // El esquema va DESPUÉS de `requireEntityAccess` a propósito. Delante, un
  // cuerpo mal formado contestaría 422 antes de que la frontera de entidad
  // opine, y un 422 y un 404 dicen cosas distintas sobre si el recurso existe.
  const result = await calculateFiniquito(req.body, {
    tenantId: req.tenantId!,
    entityId: req.entityId,
  });
  // The note is a key (MNE-001-815): it reads in the language the request negotiated.
  const note = result.seniority_premium_note;
  res.json({
    data: { ...result, seniority_premium_note: t(note.key, note.params ?? {}, responseLanguage(res)) },
    meta: meta(req),
  });
}));

// ---------- USA W-2 ----------
router.post('/w2', declararRiesgoRuta({ riesgo: 'escritura', escribe: 'tax_form_filings' }), requirePermission('payroll:approve'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  const { employee_id, tax_year } = req.body;
  if (!employee_id || !tax_year) throw new ValidationError('employee_id, tax_year required');
  const result = await generateW2(employee_id, tax_year, entityScope(req.tenantId!, req.entityId!));
  res.json({ data: result, meta: meta(req) });
}));

// ---------- USA Form 941 ----------
router.post('/form-941', declararRiesgoRuta({ riesgo: 'escritura', escribe: 'tax_form_filings' }), requirePermission('payroll:approve'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  const { entity_id, tax_year, quarter } = req.body;
  if (!tax_year || !quarter) throw new ValidationError('tax_year, quarter required');
  const result = await generateForm941(req.tenantId!, entity_id || req.entityId!, tax_year, quarter);
  res.json({ data: result, meta: meta(req) });
}));

// ---------- USA Form 940 ----------
router.post('/form-940', declararRiesgoRuta({ riesgo: 'escritura', escribe: 'tax_form_filings' }), requirePermission('payroll:approve'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  const { entity_id, tax_year } = req.body;
  if (!tax_year) throw new ValidationError('tax_year required');
  const result = await generateForm940(req.tenantId!, entity_id || req.entityId!, tax_year);
  res.json({ data: result, meta: meta(req) });
}));

// ---------- USA NACHA ----------
// CONTRACT (MNE-001-1348): the record of the request keeps the summary, not the
// file, so `content` is only in the first answer to an Idempotency-Key.
const summaryOnly = (body: unknown): unknown => {
  const { data: { content: _file, ...summary }, ...rest } = body as { data: Record<string, unknown> };
  return { ...rest, data: summary };
};

const NACHA_WRITES =
  'direct_deposit_batches + paychecks.direct_deposit_batch_id + audit_log; produce la instruccion de pago que el banco ejecuta. ' +
  'With an Idempotency-Key, data.content is only in the first answer: the record of the request keeps the summary, not the file';

router.post('/nacha', declararRiesgoRuta({ riesgo: 'irreversible', recorded: summaryOnly, escribe: NACHA_WRITES }), requirePermission('payroll:approve'), requireEntityAccess, validateBody(nachaSchema), asyncHandler(async (req: Request, res: Response) => {
  const { pay_run_id, company_info, replaces_batch_id, reason } = req.body as z.infer<typeof nachaSchema>;
  const replaces = replaces_batch_id === undefined ? undefined : { batchId: replaces_batch_id, reason: reason ?? '' };
  // TEN-11 (#235): the file carries every employee's account DECRYPTED, and a
  // session of company A got company B's. The guard validates the declared
  // entity; handing it to the generator is what scopes the run. Both.
  const result = await generateNachaFile(entityScope(req.tenantId!, req.entityId!), pay_run_id, company_info, { userId: req.user!.user_id, replaces });
  // CONTRACT (MNE-001-1348): `excluded` names each paycheck the file does not
  // carry; its `message` says so in the language the request negotiated.
  const excluded = result.excluded.map((e) => ({ ...e, message: depositExclusionText(e, responseLanguage(res)) }));
  res.json({ data: { ...result, excluded }, meta: meta(req) });
}));

// ---------- USA W-3 / EFW2 ----------
router.post('/w3', declararRiesgoRuta({ riesgo: 'escritura', escribe: 'tax_form_filings' }), requirePermission('payroll:approve'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  const { entity_id, tax_year } = req.body;
  if (!tax_year) throw new ValidationError('tax_year required');
  const result = await generateW3(req.tenantId!, entity_id || req.entityId!, tax_year);
  res.json({ data: result, meta: meta(req) });
}));

// MNE-001-983 part 1 (#1084): refused by key until the layout follows SSA Pub
// 42-007, before the body is read and before any query: no SSN is read.
router.post('/efw2', declararRiesgoRuta({ riesgo: 'escritura', escribe: 'nothing: refused by key (EFW2_LAYOUT_NOT_VERIFIED) until the record layout follows SSA Pub 42-007' }), requirePermission('payroll:approve'), requireEntityAccess, asyncHandler(async () => {
  throw efw2LayoutNotVerified();
}));

// ---------- Benefits ----------
router.get('/benefit-plans', requirePermission('payroll:read'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  const entityId = (req.query.entity_id as string) || req.entityId!;
  const rows = await listBenefitPlans(entityId);
  res.json({ data: rows, meta: meta(req) });
}));

router.post(
  '/benefit-plans',
  declararRiesgoRuta({ riesgo: 'escritura', escribe: 'benefit_plans' }),
  requirePermission('payroll:create'),
  requireEntityAccess,
  validateBody(createBenefitPlanSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const id = await createBenefitPlan({
      ...req.body,
      tenant_id: req.tenantId!,
      entity_id: req.body.entity_id || req.entityId!,
    });
    res.status(201).json({ data: { id }, meta: meta(req) });
  })
);

router.get('/employees/:id/benefit-elections', requirePermission('payroll:read'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  // MNE-001-640: the guard validates the declared entity; handing it to the
  // service is what scopes the read, as the POST below does.
  const rows = await listEmployeeElections(entityScope(req.tenantId!, req.entityId!), req.params.id);
  res.json({ data: rows, meta: meta(req) });
}));

router.post(
  '/employees/:id/benefit-elections',
  declararRiesgoRuta({ riesgo: 'escritura', escribe: 'benefit_elections' }),
  requirePermission('payroll:update'),
  requireEntityAccess,
  validateBody(electBenefitSchema.partial({ employee_id: true })),
  asyncHandler(async (req: Request, res: Response) => {
    // TEN-11 (#235): the guard validates the declared entity; handing it to
    // the service is what scopes BOTH keys — the employee and the plan.
    const id = await electBenefit(entityScope(req.tenantId!, req.entityId!), {
      ...req.body,
      employee_id: req.params.id,
    });
    res.status(201).json({ data: { id }, meta: meta(req) });
  })
);

// ---------- MX: a draft of the IMSS affiliation movements (not the file the IDSE takes; MNE-001-1222) ----------
// Wrapped in asyncHandler, unlike its neighbours: this is the endpoint the
// 501 of /imss-idse/submit names, and it now refuses a
// malformed SBC with a ValidationError. Left as a bare `async` handler, that
// throw would be an unforwarded rejection under Express 4 — the request would
// hang instead of answering 422, which is a worse answer than the one we
// withdrew. The rest of this file has the same latent bug; see the note in
// the lane report.
router.post('/imss-idse/batch', declararRiesgoRuta({ riesgo: 'escritura', escribe: 'tax_form_filings + a draft of the affiliation movements, which is not in the official IDSE layout; nothing is sent' }), requirePermission('payroll:approve'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  const { entity_id, movements } = req.body;
  if (!Array.isArray(movements)) throw new ValidationError('movements[] required');
  const result = await generateIdseBatch(req.tenantId!, entity_id || req.entityId!, movements);
  res.json({ data: result, meta: meta(req) });
}));

// ============================================================
// WITHDRAWN TRANSMISSION ENDPOINTS
//
// These four answered 200 with a folio, a submission id and a
// status of 'accepted' or 'pending' while transmitting nothing to
// anyone. mnemosine holds no IMSS FIEL, no IRS MeF transmitter
// credentials and no SSA BSO account; there was no socket, no
// signature and no acknowledgement behind any of them.
//
// They now answer 501 and name the file to produce and the portal
// that accepts it. They are NOT deleted: a 404 would read as a
// wrong URL and invite a retry, and the whole hazard here was a
// caller who believed they had filed.
// ============================================================

router.post('/imss-idse/submit', declararRiesgoRuta({ riesgo: 'externo', escribe: 'nada: hoy 501. El acto que nombra es transmitir al IMSS.' }), requirePermission('payroll:approve'), asyncHandler(async () => {
  throw new NotImplementedError(
    'mnemosine does not transmit to IMSS, and POST /v1/payroll/imss-idse/batch gives a draft to check the ' +
      'movements against, not the file the IDSE takes. File the movements yourself at idse.imss.gob.mx with ' +
      'the patron FIEL, and record the IMSS acuse on the filing. Nothing was sent by this call.'
  );
}));

// ---------- IRS e-file (941/940) — WITHDRAWN ----------
router.post('/irs-efile/:filing_id', declararRiesgoRuta({ riesgo: 'externo', escribe: 'nada: hoy 501. El acto que nombra es transmitir al IRS.' }), requirePermission('payroll:approve'), asyncHandler(async () => {
  throw new NotImplementedError(
    'mnemosine does not transmit to the IRS. Produce the form with POST /v1/payroll/form-941 or ' +
      'POST /v1/payroll/form-940 and file it yourself — through an authorized e-file provider, or by ' +
      'mail — then record the confirmation number on the filing. Nothing was sent by this call.'
  );
}));

router.get('/irs-efile/status/:submission_id', requirePermission('payroll:read'), asyncHandler(async () => {
  throw new NotImplementedError(
    'mnemosine has no submission to ask the IRS about: it never transmitted one. Acknowledgements come ' +
      'from whoever filed on your behalf; record the result on the filing yourself.'
  );
}));

// ---------- SSA BSO (W-2 EFW2 bundle) — WITHDRAWN ----------
router.post('/ssa-bso/submit', declararRiesgoRuta({ riesgo: 'externo', escribe: 'nada: hoy 501. El acto que nombra es subir a la SSA.' }), requirePermission('payroll:approve'), requireEntityAccess, asyncHandler(async () => {
  throw new NotImplementedError(
    'mnemosine does not upload to the SSA, and POST /v1/payroll/efw2 does not produce the file until ' +
      'its layout follows SSA Pub 42-007. File the W-2s yourself through the SSA Business Services ' +
      'Online portal and record the WFID it returns on the filing. Nothing was uploaded by this call.'
  );
}));

// ---------- Employee self-service ----------
// CONTRACT (MNE-001-281): both routes ask for `payroll:read` and answer for the
// one employee `employeeOfUser` finds; an email on several of them is a 409.
router.get('/me/paychecks', requirePermission('payroll:read'), asyncHandler(async (req: Request, res: Response) => {
  const me = await employeeOfUser(req.user!.user_id, req.tenantId!);
  if (!me) return res.json({ data: [], meta: meta(req) });
  const paychecks = await query(
    `SELECT p.id, p.gross_earnings, p.net_pay, p.created_at, pp.pay_date, pp.period_start, pp.period_end
     FROM paychecks p
     JOIN pay_runs pr ON pr.id = p.pay_run_id AND pr.status IN ('approved', 'paid')
     JOIN pay_periods pp ON pp.id = pr.pay_period_id
     WHERE p.employee_id = $1 AND p.tenant_id = $2 ORDER BY pp.pay_date DESC LIMIT 100`,
    [me.id, req.tenantId!]
  );
  res.json({ data: paychecks.rows, meta: meta(req) });
}));

router.get('/me/w2/:tax_year', requirePermission('payroll:read'), asyncHandler(async (req: Request, res: Response) => {
  const me = await employeeOfUser(req.user!.user_id, req.tenantId!);
  if (!me) throw new NotFoundError('Employee', req.user!.user_id);
  const w2 = await query<{ data: W2Data }>(
    `SELECT data FROM tax_form_filings
     WHERE employee_id = $1 AND tenant_id = $3 AND form_type = 'w2' AND tax_year = $2 AND superseded_by IS NULL`,
    [me.id, parseInt(req.params.tax_year, 10), req.tenantId!]
  );
  if (w2.rows.length === 0) throw new NotFoundError('W-2', req.params.tax_year);
  // MNE-001-282: the row keeps the SSN truncated; the full one is decrypted here, as it is served.
  res.json({ data: { data: withEmployeeSsn(w2.rows[0].data, me.ssn_encrypted) }, meta: meta(req) });
}));

// ---------- Paychecks & filings ----------
router.get('/paychecks/:id', requirePermission('payroll:read'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  const data = await getPaycheck(req.params.id, entityScope(req.user!.tenant_id, req.entityId!));
  res.json({ data, meta: meta(req) });
}));

router.get('/tax-filings', requirePermission('payroll:read'), requireEntityAccess, asyncHandler(async (req: Request, res: Response) => {
  const entityId = (req.query.entity_id as string) || req.entityId!;
  const result = await query(
    `SELECT id, form_type, tax_year, period, status, filed_at, created_at
     FROM tax_form_filings WHERE entity_id = $1 ORDER BY created_at DESC LIMIT 200`,
    [entityId]
  );
  res.json({ data: result.rows, meta: meta(req) });
}));

export default router;
