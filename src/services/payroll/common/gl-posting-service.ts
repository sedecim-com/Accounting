import type pg from 'pg';
import Decimal from 'decimal.js';
import { ConflictError, NotFoundError, ValidationError } from '../../../utils/errors.js';
import { withTransaction } from '../../../database/connection.js';
import { attestEntryAsync, createJournalEntry } from '../../accounting/posting.js';
import { JournalEntryType } from '../../../types/index.js';
import { toCalendarDate } from '../../../utils/calendar-date.js';
import { createDraft, type DraftPayload } from '../../../ai/draft-service.js';
import { leerRegistroDelSubsidio } from '../mx/subsidio-entregado.js';
import { payrollDataGap } from '../tax-engine/tax-tables.js';
import { getPolicy } from '../../policy/policy-service.js';
import { assertPaymentMethod, PAYROLL_PAYMENT_METHODS } from '../../payments/payment-method.js';
import {
  PAYROLL_DRAFT_PRODUCER,
  PAY_RUN_PAYMENT_SOURCE,
  linkPayRunEntry,
  payRunPaymentReference,
  payRunReference,
  referenceKey,
  referenceKeySql,
} from './pay-run-entry-link.js';
import { provisionChargesOfRun } from './benefit-payment.js';
import { ptuChargeOfRun } from '../mx/ptu-run.js';

export { payRunReference };

// ============================================================
// PAYROLL → GL POSTING
// Builds the compound journal entry of a pay run and takes it to the ledger
// by one of two roads (MNE-001-069, #306):
//
//   · `draftPayRunEntry` leaves it as a draft in `ai_drafts` for the
//     `mnemosine review` that already exists: the default of `pay-run post`;
//   · `postPayRunToGL` posts it directly: `pay-run post --post` and the REST
//     route `POST /pay-runs/:id/post-to-gl`.
//
// `previewPayRunEntry` is the dry run of both: the same checks and the same
// lines, nothing written.
//
// All three refuse the same things, read under a row lock on the run: a run
// that is not approved (or paid), a run that already has its entry, and a run
// with a live draft (pending or approved). One pay run, one entry, and the
// same entry on both roads: typed PAYROLL, sourced `pay_run`, referenced
// `pay-run:<id>` and linked from `pay_runs.journal_entry_id` (approveDraft
// closes the link for the review road, see pay-run-entry-link.ts).
// Uses payroll_account_mapping table to resolve semantic buckets → GL accounts.
//
// WHEN THE NET IS OWED, AND THE ISN (MNE-001-941, #1330). NIF D-3 books the
// payroll as it is earned: wages and the employer's burden, the state payroll
// tax among it, against wages payable (D-3 in the NIF manual of the corpus).
// The panel key `payroll_wages_recognition` says when the net is owed:
//   · accrue_at_period_end (default): the run's entry is dated on the period
//     end and credits the net to wages payable; a second entry, the PAYMENT,
//     dated on the pay date, debits wages payable against the bank;
//   · on_payment_date: one entry on the pay date, net to the bank, as before.
// Either way the entry carries the ISN the approval accrued for the run, one
// debit to its expense and one credit to its liability per state, read from
// employer_tax_liabilities: the very rows `tax-deposit list` shows. The
// remittance to the state is not booked here.
// ============================================================

/** The panel key of when the net pay is owed, and its answers. */
export const WAGES_RECOGNITION_KEY = 'payroll_wages_recognition';
export type WagesRecognition = 'accrue_at_period_end' | 'on_payment_date';
const WAGES_RECOGNITIONS: readonly WagesRecognition[] = ['accrue_at_period_end', 'on_payment_date'];

/**
 * The answer, read closed: `pending define` accepts free text, and applying the
 * default to an answer the engine does not know would sign it as the firm's.
 */
export function wagesRecognitionOf(value: string): WagesRecognition {
  const known = WAGES_RECOGNITIONS.find((w) => w === value);
  if (known) return known;
  throw new ValidationError(
    {
      key: 'error.VALIDATION_ERROR.payroll.policy.payroll_wages_recognition',
      params: { value, known: WAGES_RECOGNITIONS.join(', '), choices: WAGES_RECOGNITIONS.join('|') },
    },
    WAGES_RECOGNITION_KEY
  );
}

/**
 * A reversed run entry still blocks the run: nothing clears the link or the
 * approved draft yet. A run that is not paid is voided and made again
 * (MNE-001-1099). The refusal says both, so the operator knows the next step.
 */
const REVERSED_ENTRY_NOTE =
  'If that entry was reversed, the run is not booked again: while it is not paid, void it with ' +
  '`mnemosine pay-run void` and make a new one; for a paid run no command clears the link yet ' +
  '(catalog row `pay-run reverse`, pending)';

interface MappedAccount {
  id: string;
  code: string;
}

async function resolveAccounts(client: pg.PoolClient, entityId: string): Promise<Record<string, MappedAccount>> {
  const result = await client.query<{ bucket: string; account_id: string; code: string }>(
    `SELECT m.bucket, m.account_id, a.code
       FROM payroll_account_mapping m
       JOIN accounts a ON a.id = m.account_id AND a.entity_id = m.entity_id
      WHERE m.entity_id = $1`,
    [entityId]
  );
  const map: Record<string, MappedAccount> = {};
  for (const r of result.rows) map[r.bucket] = { id: r.account_id, code: r.code };
  return map;
}

export interface PayRunEntryLine {
  account_id: string;
  account_code: string;
  debit_amount: string | null;
  credit_amount: string | null;
  description: string;
}

/** The entry that pays the net owed by the run's entry, on the pay date. */
export interface PayRunPayment {
  entryDate: string;
  description: string;
  reference: string;
  lines: PayRunEntryLine[];
  total: string;
}

/** The entry of a pay run, as it would post. */
export interface PayRunEntry {
  payRunId: string;
  entityId: string;
  /** The period end under accrue_at_period_end, else the pay date; YYYY-MM-DD. */
  entryDate: string;
  description: string;
  reference: string;
  lines: PayRunEntryLine[];
  totalDebits: string;
  totalCredits: string;
  wagesRecognition: WagesRecognition;
  /** Null when the net is not owed apart: on_payment_date, or a run with no net to pay. */
  payment: PayRunPayment | null;
}

/**
 * EL INQUILINO ES UN PARÁMETRO, NO UNA COLUMNA QUE SE LEE DESPUÉS.
 *
 * Las dos consultas de abajo buscaban por `pr.id = $1` y `pay_run_id = $1` a
 * secas. RLS las tapaba en la API, pero el agregado del que sale la póliza
 * —`SUM(...) FROM paychecks WHERE pay_run_id = $1`— sumaba cualquier recibo
 * colgado de esa corrida viniera de donde viniera: un verificador de F08a lo
 * midió metiendo un recibo de 9 000 de otro inquilino en una corrida ajena y
 * viéndolo entrar en la póliza de nómina del vecino. La puerta de entrada ya
 * se cerró en `calculatePaycheck`; ésta es la otra mitad, y va DENTRO del SQL
 * porque cualquier escritor futuro de `paychecks` vuelve a abrirla si no.
 */
async function buildPayRunEntry(
  client: pg.PoolClient,
  payRunId: string,
  tenantId: string,
  entityId: string
): Promise<PayRunEntry> {
  // Load pay run + totals, and LOCK it: two posts of the same run (two
  // terminals, a terminal and the API, a draft and a --post) serialize here,
  // so the second one sees the first one's entry or draft and refuses.
  const prResult = await client.query<{
    id: string;
    tenant_id: string;
    status: string;
    journal_entry_id: string | null;
    pay_period_id: string;
    entity_id: string;
    tax_year_used: number;
    pay_date: string;
    period_end: string;
    totals_gross: string;
    totals_pretax: string;
    totals_net: string;
    totals_ee_taxes: string;
    totals_er_taxes: string;
    totals_post: string;
  }>(
    `SELECT pr.id, pr.tenant_id, pr.status, pr.journal_entry_id, pr.pay_period_id, ps.entity_id, pr.tax_year_used,
            pp.pay_date, pp.period_end,
            pr.total_gross AS totals_gross,
            pr.total_pre_tax_deductions AS totals_pretax,
            pr.total_net_pay AS totals_net,
            pr.total_employee_taxes AS totals_ee_taxes,
            pr.total_employer_taxes AS totals_er_taxes,
            pr.total_post_tax_deductions AS totals_post
     FROM pay_runs pr
     JOIN pay_periods pp ON pp.id = pr.pay_period_id
     JOIN pay_schedules ps ON ps.id = pp.pay_schedule_id
     WHERE pr.id = $1 AND pr.tenant_id = $2 AND ps.entity_id = $3
       FOR UPDATE OF pr`,
    [payRunId, tenantId, entityId]
  );
  // T9 (#96): LA ENTIDAD LA DECIDE EL TOKEN, NO EL ID QUE SE MANDA.
  //
  // Este SELECT filtraba sólo por `pr.tenant_id` y sacaba `ps.entity_id` del
  // JOIN, así que la entidad del asiento salía de la FILA. Medido: un contador
  // con acceso sólo a la sociedad A mandaba `POST /pay-runs/<corrida de B>/
  // post-to-gl`, recibía 200, y a B le quedaba una póliza POSTEADA de 10 029.92
  // en su mayor — cambiando su balanza, su estado de resultados y el ISR e IMSS
  // que de ahí se reportan. Y como el asiento está posteado, sólo se deshace
  // con una reversa que también queda en libros.
  //
  // El filtro va DENTRO del SQL y no en una comprobación previa a propósito:
  // este servicio es quien llama a `createJournalEntry(pr.entity_id, …)`, y
  // comprobar antes en la ruta deja una ventana entre mirar y escribir.
  //
  // No encuentra = no existe: el llamador no puede distinguir la corrida ajena
  // de una inventada, que es lo que impide usar esta puerta para descubrir qué
  // sociedades hay.
  if (prResult.rows.length === 0) throw new NotFoundError('Pay run', payRunId);
  const pr = prResult.rows[0];

  // ONLY A SEALED RUN REACHES THE LEDGER. This used to post a `draft` or a
  // `calculated` run, whose paychecks can still be recalculated: the ledger
  // would carry figures the run itself no longer has.
  if (pr.status !== 'approved' && pr.status !== 'paid') {
    throw new ConflictError(
      `Pay run ${payRunId} is ${pr.status}; only an approved or paid run is posted (approve it first)`
    );
  }
  // ONE RUN, ONE ENTRY. A second post used to write a second posted entry
  // and overwrite the link to the first one.
  if (pr.journal_entry_id !== null) {
    throw new ConflictError(
      `Pay run ${payRunId} is already posted as entry ${pr.journal_entry_id}. ${REVERSED_ENTRY_NOTE}`
    );
  }
  // A draft waiting for review is the run's entry too: posting another one
  // would book the payroll twice. Only the payroll engine's own drafts count:
  // the reference is free text an AI-authored draft can carry, the producer
  // is not. (An approved one has already linked the run, above; it is still
  // read here for a draft approved before that link existed.)
  // The draft of its payment counts too (MNE-001-941): both are made together.
  const live = await client.query<{ id: string; status: string }>(
    `SELECT id, status FROM ai_drafts
      WHERE tenant_id = $1 AND entity_id = $2 AND ${referenceKeySql("payload->>'reference'")} = ANY($3::text[])
        AND ai_model = $4 AND status IN ('pending_review', 'approved')
      ORDER BY created_at, id
      LIMIT 1`,
    [tenantId, entityId, [payRunReference(pr.id), payRunPaymentReference(pr.id)].map(referenceKey), PAYROLL_DRAFT_PRODUCER]
  );
  if (live.rows.length > 0) {
    const d = live.rows[0];
    throw new ConflictError(
      d.status === 'pending_review'
        ? `Pay run ${payRunId} already has draft ${d.id} awaiting \`mnemosine review\`; approve or reject it there`
        : `Pay run ${payRunId} was already posted through review (draft ${d.id}). ${REVERSED_ENTRY_NOTE}`
    );
  }

  // Aggregate tax breakdown across all paychecks
  const breakdownResult = await client.query<{
    fit: string; fica_ss_ee: string; fica_med_ee: string; addl_med: string; sit: string; sdi: string;
    local_tax: string;
    fica_ss_er: string; fica_med_er: string; futa: string; suta: string;
    isr: string; imss_ee: string; infonavit_ee: string; imss_er: string; infonavit_er: string;
    benefits_pretax: string; benefits_posttax: string;
  }>(
    `SELECT
       COALESCE(SUM(fit_withheld), 0) AS fit,
       COALESCE(SUM(fica_ss_withheld), 0) AS fica_ss_ee,
       COALESCE(SUM(fica_medicare_withheld), 0) AS fica_med_ee,
       COALESCE(SUM(additional_medicare_withheld), 0) AS addl_med,
       COALESCE(SUM(state_tax_withheld), 0) AS sit,
       COALESCE(SUM(sdi_withheld), 0) AS sdi,
       COALESCE(SUM(local_tax_withheld), 0) AS local_tax,
       COALESCE(SUM(fica_ss_employer), 0) AS fica_ss_er,
       COALESCE(SUM(fica_medicare_employer), 0) AS fica_med_er,
       COALESCE(SUM(futa), 0) AS futa,
       COALESCE(SUM(suta), 0) AS suta,
       COALESCE(SUM(GREATEST(isr_withheld - subsidio_empleo, 0) - subsidio_entregado_efectivo), 0) AS isr,
       COALESCE(SUM(imss_employee), 0) AS imss_ee,
       COALESCE(SUM(infonavit_withheld), 0) AS infonavit_ee,
       COALESCE(SUM(imss_employer), 0) AS imss_er,
       COALESCE(SUM(infonavit_employer), 0) AS infonavit_er,
       COALESCE(SUM(pre_tax_deductions), 0) AS benefits_pretax,
       COALESCE(SUM(post_tax_deductions), 0) AS benefits_posttax
     FROM paychecks WHERE pay_run_id = $1 AND tenant_id = $2`,
    [payRunId, tenantId]
  );
  const b = breakdownResult.rows[0];

  const accounts = await resolveAccounts(client, pr.entity_id);
  const required = ['wages_expense', 'payroll_tax_expense', 'cash_payroll'];
  for (const k of required) {
    if (!accounts[k]) {
      throw payrollDataGap('PAYROLL_ACCOUNT_MAPPING_MISSING', {
        key: 'error.PAYROLL_ACCOUNT_MAPPING_MISSING.required_bucket', params: { bucket: k },
      });
    }
  }
  const recognition = wagesRecognitionOf(
    (await getPolicy({ tenantId, entityId: pr.entity_id }, WAGES_RECOGNITION_KEY, client)).value
  );
  const accrued = recognition === 'accrue_at_period_end';
  const payDate = toCalendarDate(pr.pay_date);
  const entryDate = accrued ? toCalendarDate(pr.period_end) : payDate;
  if (accrued && !accounts.wages_payable) {
    throw payrollDataGap('PAYROLL_ACCOUNT_MAPPING_MISSING', {
      key: 'error.PAYROLL_ACCOUNT_MAPPING_MISSING.wages_payable',
      params: { bucket: 'wages_payable', policy: WAGES_RECOGNITION_KEY, value: recognition },
    });
  }

  const lines: PayRunEntryLine[] = [];
  const debit = (a: MappedAccount, amount: string, description: string): void => {
    lines.push({ account_id: a.id, account_code: a.code, debit_amount: amount, credit_amount: null, description });
  };
  const credit = (a: MappedAccount, amount: string, description: string): void => {
    lines.push({ account_id: a.id, account_code: a.code, debit_amount: null, credit_amount: amount, description });
  };

  const n = (s: string): number => parseFloat(s);
  const totalNet = parseFloat(pr.totals_net);
  const totalErTaxes = parseFloat(pr.totals_er_taxes);

  // DR: Wages expense (gross), less what the run pays of a benefit its
  // provision already carries (MNE-001-878): that part is debited to the
  // provision, or the benefit would be expensed at the close and again here.
  // What the provision could not take is wages too, in a line of its own
  // that the accrual of the month reads back.
  // Measured on the entry's own date, the month its wages are expensed in.
  const provisionCharges = await provisionChargesOfRun(client, {
    payRunId,
    tenantId,
    entityId: pr.entity_id,
    payDate: entryDate,
  });
  // The PTU of a PTU run is all provision (MNE-001-943), or the run is refused.
  provisionCharges.push(...(await ptuChargeOfRun(client, tenantId, payRunId)));
  const wages = provisionCharges.reduce((left, c) => left.minus(c.amount), new Decimal(pr.totals_gross));
  const wagesLine = `Gross wages for pay run ${payRunId.slice(0, 8)}`;
  if (wages.greaterThan(0)) debit(accounts.wages_expense, wages.toFixed(2), wagesLine);
  // Negative earnings left the gross under the benefits paid: they reduce the expense.
  else if (wages.lessThan(0)) credit(accounts.wages_expense, wages.abs().toFixed(2), wagesLine);
  for (const c of provisionCharges) {
    const account = c.accountId === null ? accounts.wages_expense : { id: c.accountId, code: c.accountCode as string };
    debit(account, c.amount.toFixed(2), c.description);
  }

  // DR: Payroll tax expense (employer-only taxes)
  if (totalErTaxes > 0) {
    debit(accounts.payroll_tax_expense, totalErTaxes.toFixed(2), 'Employer payroll taxes');
  }

  // CR: the net pay, owed until the pay date or paid on it.
  if (accrued) credit(accounts.wages_payable, totalNet.toFixed(2), 'Net pay payable');
  else credit(accounts.cash_payroll, totalNet.toFixed(2), 'Net pay disbursement');

  // The ISN the approval accrued, by state. All its rows count, deposited or
  // not: a deposit settles the liability, it does not undo the expense.
  const isn = await client.query<{ jurisdiction: string; amount: string }>(
    `SELECT jurisdiction, SUM(amount)::text AS amount
       FROM employer_tax_liabilities
      WHERE tenant_id = $1 AND entity_id = $2 AND pay_run_id = $3 AND tax_type = 'isn'
      GROUP BY jurisdiction
     HAVING SUM(amount) <> 0
      ORDER BY jurisdiction COLLATE "C"`,
    [tenantId, pr.entity_id, payRunId]
  );
  for (const r of isn.rows) {
    const amount = new Decimal(r.amount).toFixed(2);
    for (const bucket of ['isn_expense', 'isn_payable'] as const) {
      if (!accounts[bucket]) {
        throw payrollDataGap('PAYROLL_ACCOUNT_MAPPING_MISSING', {
          key: 'error.PAYROLL_ACCOUNT_MAPPING_MISSING.isn',
          params: { bucket, amount, state: r.jurisdiction },
        });
      }
    }
    debit(accounts.isn_expense, amount, `ISN ${r.jurisdiction}`);
    credit(accounts.isn_payable, amount, `ISN ${r.jurisdiction}`);
  }

  const creditIfPresent = (bucket: string, amount: number, desc: string) => {
    if (amount <= 0) return;
    const acct = accounts[bucket];
    if (!acct) return;
    credit(acct, amount.toFixed(2), desc);
  };

  // Employee withholding payables
  creditIfPresent('fit_payable', n(b.fit), 'FIT withheld');
  creditIfPresent('fica_payable', n(b.fica_ss_ee) + n(b.fica_med_ee) + n(b.addl_med) + n(b.fica_ss_er) + n(b.fica_med_er), 'FICA EE+ER');
  creditIfPresent('futa_payable', n(b.futa), 'FUTA');
  creditIfPresent('suta_payable', n(b.suta), 'SUTA');
  // EL IMPUESTO LOCAL ENTRA AQUÍ, Y SU AUSENCIA IMPEDÍA POSTEAR (T20 · #127).
  //
  // `local_tax_withheld` se calcula y SE PERSISTE en el recibo desde F08a, así
  // que el neto del trabajador ya lo descuenta — pero este agregado no lo
  // sumaba, de modo que al asiento le faltaba ese abono y los débitos dejaban
  // de igualar a los créditos: `Payroll GL entry unbalanced`, y la corrida
  // entera no llegaba al mayor. Cualquier recibo con impuesto local > 0
  // bloqueaba el posteo de su nómina.
  //
  // Va a la misma cubeta que el estatal porque la cuenta se llama así: 2154
  // «State and Local Tax Payable». No hace falta cuenta nueva ni semilla
  // nueva; hacía falta mandarle el importe.
  creditIfPresent('state_tax_payable', n(b.sit) + n(b.sdi) + n(b.local_tax), 'State + local tax + SDI');
  // EL ISR PUEDE SER NEGATIVO, Y ENTONCES NO ES UN ABONO QUE SE DESCARTA.
  //
  // `b.isr` is, summed over the run, the ISR each paycheck withheld (never
  // below zero) less the subsidy that paycheck handed over IN CASH. It follows
  // what the paycheck stored and has no date of its own (#600): a subsidy in
  // excess of the ISR that was not handed over is not money and never reaches
  // the entry, and it does not reduce the ISR withheld from another worker;
  // a paycheck that did hand it over, under the law before 1 May 2024 or
  // calculated before that rule was read, posts as it was paid. For every
  // such paycheck the cash IS the excess, so the figure is the
  // SUM(isr_withheld − subsidio_empleo) this line used to be, to the cent.
  //
  // Cuando el efectivo entregado de la corrida supera al ISR
  // retenido, ese importe es dinero que el patrón ENTREGÓ en efectivo a sus
  // trabajadores, y va al DEBE. Pasaba por `creditIfPresent`, que descarta lo
  // que no es positivo, así que la póliza quedaba descuadrada por exactamente
  // esa cifra y la corrida entera no se podía postear — el trabajador cobraba
  // (desde F08a) y la contabilidad se negaba a registrarlo.
  //
  // A qué cuenta va lo decide el despacho, no este archivo.
  const isrDeLaCorrida = new Decimal(b.isr);
  if (isrDeLaCorrida.greaterThan(0)) {
    creditIfPresent('isr_payable', isrDeLaCorrida.toNumber(), 'ISR withheld (net of subsidio)');
  } else if (isrDeLaCorrida.lessThan(0)) {
    const entregado = isrDeLaCorrida.abs();
    const registro = await leerRegistroDelSubsidio({ tenantId, entityId: pr.entity_id });
    const cubeta =
      registro.valor === 'cuenta_por_cobrar_fisco' ? 'isr_payable' : 'subsidio_empleo_expense';
    const cuenta = accounts[cubeta];
    if (!cuenta) {
      throw payrollDataGap('PAYROLL_ACCOUNT_MAPPING_MISSING', {
        key: 'error.PAYROLL_ACCOUNT_MAPPING_MISSING.subsidy_in_cash',
        params: { bucket: cubeta, amount: entregado.toFixed(2), value: registro.valor },
      });
    }
    debit(
      cuenta,
      entregado.toFixed(2),
      registro.valor === 'cuenta_por_cobrar_fisco'
        ? 'Subsidio al empleo entregado en efectivo (acreditable contra ISR retenido)'
        : 'Subsidio al empleo entregado en efectivo (absorbido por el patrón)'
    );
  }
  creditIfPresent('imss_payable', n(b.imss_ee) + n(b.imss_er), 'IMSS EE+ER');
  creditIfPresent('infonavit_payable', n(b.infonavit_ee) + n(b.infonavit_er), 'INFONAVIT');

  const benefitsPre = n(b.benefits_pretax);
  if (benefitsPre > 0 && accounts['benefits_payable']) {
    creditIfPresent('benefits_payable', benefitsPre, 'Pre-tax benefit withholding');
  }
  // A leave the employer discounts (006, MNE-001-1258) is wages the worker did
  // not earn: the gross carries them whole, so the discount comes back to the
  // wages expense. It was credited with the garnishments, a debt to nobody.
  const leaveDiscount = new Decimal((await client.query<{ total: string }>(
    `SELECT COALESCE(SUM(d.amount), 0)::text AS total
       FROM paycheck_deductions d
       JOIN paychecks p ON p.id = d.paycheck_id
      WHERE p.pay_run_id = $1 AND p.tenant_id = $2
        AND d.disability_type IS NOT NULL AND NOT d.is_employer_contribution`,
    [payRunId, tenantId]
  )).rows[0]?.total ?? 0);
  creditIfPresent('wages_expense', leaveDiscount.toNumber(), 'Disability leave discounted from wages');
  const benefitsPost = new Decimal(b.benefits_posttax).minus(leaveDiscount).toNumber();
  if (benefitsPost > 0 && accounts['garnishment_payable']) {
    creditIfPresent('garnishment_payable', benefitsPost, 'Post-tax deductions/garnishments');
  }

  // Verify debits = credits, EXACTLY. The one-cent tolerance this used to keep
  // was dead: the engine (validation.ts balanceRule) and the DB CHECK both
  // require equality, so a one-cent entry passed here, was printed by the dry
  // run as balanced, and then failed on both roads with a generic error. Now
  // the dry run and both roads refuse the same entry, with the same message.
  const totalDebits = lines
    .filter((l) => l.debit_amount)
    .reduce((a, l) => a.plus(l.debit_amount!), new Decimal(0));
  const totalCredits = lines
    .filter((l) => l.credit_amount)
    .reduce((a, l) => a.plus(l.credit_amount!), new Decimal(0));
  const diff = totalDebits.minus(totalCredits).abs();
  if (!diff.isZero()) {
    throw new Error(
      `Payroll GL entry unbalanced: debits ${totalDebits.toFixed(2)} credits ${totalCredits.toFixed(2)} diff ${diff.toFixed(2)}`
    );
  }

  const net = new Decimal(pr.totals_net).toFixed(2);
  const payment: PayRunPayment | null =
    accrued && new Decimal(net).greaterThan(0)
      ? {
          entryDate: payDate,
          description: `Payment of payroll run ${payRunId.slice(0, 8)}`,
          // The id as the database writes it, not as it was typed (MNE-001-1099).
          reference: payRunPaymentReference(pr.id),
          lines: [
            { account_id: accounts.wages_payable.id, account_code: accounts.wages_payable.code, debit_amount: net, credit_amount: null, description: 'Net pay payable, paid' },
            { account_id: accounts.cash_payroll.id, account_code: accounts.cash_payroll.code, debit_amount: null, credit_amount: net, description: 'Net pay disbursement' },
          ],
          total: net,
        }
      : null;

  return {
    payRunId,
    entityId: pr.entity_id,
    entryDate,
    description: `Payroll run ${payRunId.slice(0, 8)}`,
    reference: payRunReference(pr.id),
    lines,
    totalDebits: totalDebits.toFixed(2),
    totalCredits: totalCredits.toFixed(2),
    wagesRecognition: recognition,
    payment,
  };
}

/** A draft payload of the run's entry or of its payment. */
function draftPayloadOf(e: { entryDate: string; description: string; reference: string; lines: PayRunEntryLine[] }): DraftPayload {
  return {
    entry_date: e.entryDate,
    description: e.description,
    reference: e.reference,
    lines: e.lines.map((l) => ({
      account_code: l.account_code,
      ...(l.debit_amount !== null ? { debit: Number(l.debit_amount) } : { credit: Number(l.credit_amount) }),
      description: l.description,
    })),
  };
}

/**
 * THE DRY RUN of `pay-run post`: the same lock, the same refusals and the same
 * lines as the two roads below, in a transaction that only reads.
 */
export async function previewPayRunEntry(
  payRunId: string,
  tenantId: string,
  entityId: string
): Promise<PayRunEntry> {
  return withTransaction((client) => buildPayRunEntry(client, payRunId, tenantId, entityId));
}

/**
 * MNE-001-1333 · How the net pay of the run moves, stated by the person who
 * books it and kept on its paychecks. One already in a direct deposit file
 * says so itself, and keeps it.
 */
async function statePaymentMethod(
  client: pg.PoolClient, payRunId: string, tenantId: string, entityId: string, paymentMethod: string
): Promise<void> {
  await client.query(
    `UPDATE paychecks pc SET payment_method = $4
       FROM employees e
      WHERE pc.pay_run_id = $1 AND pc.tenant_id = $2 AND e.id = pc.employee_id AND e.entity_id = $3
        AND pc.direct_deposit_batch_id IS NULL`,
    [payRunId, tenantId, entityId, assertPaymentMethod(paymentMethod, PAYROLL_PAYMENT_METHODS)]
  );
}

/**
 * THE DEFAULT ROAD: the entry becomes a draft for `mnemosine review`, which
 * validates it again and posts it under the reviewer's name. The draft is
 * inserted under the run's lock, so no second draft and no direct post can
 * slip in between the check and the insert.
 */
export async function draftPayRunEntry(
  payRunId: string,
  tenantId: string,
  entityId: string,
  paymentMethod: string
): Promise<{ draftId: string; paymentDraftId: string | null; entry: PayRunEntry }> {
  return withTransaction(async (client) => {
    const entry = await buildPayRunEntry(client, payRunId, tenantId, entityId);
    await statePaymentMethod(client, payRunId, tenantId, entityId, paymentMethod);
    const draft = await createDraft(
      { tenantId, entityId: entry.entityId },
      {
        payload: draftPayloadOf(entry),
        // The figures are the engine's and the accounts the firm's mapping:
        // nothing here is a guess. What the review adds is a person's yes.
        confidence: 1,
        reasoning:
          `Journal entry of approved pay run ${payRunId}: gross wages and employer taxes against net pay ` +
          'and each withholding payable, from payroll_account_mapping.',
        model: PAYROLL_DRAFT_PRODUCER,
      },
      client
    );
    // The payment waits in review next to the entry whose net it pays.
    const payment = entry.payment
      ? await createDraft(
          { tenantId, entityId: entry.entityId },
          {
            payload: draftPayloadOf(entry.payment),
            confidence: 1,
            reasoning:
              `Payment of approved pay run ${payRunId} on its pay date: the net its entry owes in wages ` +
              `payable (${WAGES_RECOGNITION_KEY} = accrue_at_period_end), against the bank.`,
            model: PAYROLL_DRAFT_PRODUCER,
          },
          client
        )
      : null;
    return { draftId: draft.id, paymentDraftId: payment?.id ?? null, entry };
  });
}

/**
 * THE ESCAPE: posts the entry directly (`pay-run post --post`, and the REST
 * route). The entry and the link on the run commit together or not at all.
 */
export async function postPayRunToGL(
  payRunId: string,
  userId: string,
  tenantId: string,
  entityId: string,
  paymentMethod: string
): Promise<string> {
  return (await postPayRunEntry(payRunId, userId, tenantId, entityId, paymentMethod)).journalEntryId;
}

/** `postPayRunToGL` with the entry and its number, for a caller that prints them. */
export async function postPayRunEntry(
  payRunId: string,
  userId: string,
  tenantId: string,
  entityId: string,
  paymentMethod: string
): Promise<{ journalEntryId: string; entryNumber: string; paymentEntryId: string | null; entry: PayRunEntry }> {
  const result = await withTransaction(async (client) => {
    const entry = await buildPayRunEntry(client, payRunId, tenantId, entityId);
    await statePaymentMethod(client, payRunId, tenantId, entityId, paymentMethod);
    const je = await createJournalEntry(
      entry.entityId,
      entry.entryDate,
      JournalEntryType.PAYROLL,
      entry.description,
      entry.lines.map(({ account_id, debit_amount, credit_amount, description }) => ({
        account_id,
        debit_amount,
        credit_amount,
        description,
      })),
      userId,
      { sourceType: 'pay_run', sourceId: payRunId, reference: entry.reference, autoPost: true, client }
    );
    await linkPayRunEntry(client, { payRunId, tenantId, entityId: entry.entityId, journalEntryId: je.id });
    const paid = entry.payment
      ? await createJournalEntry(
          entry.entityId,
          entry.payment.entryDate,
          JournalEntryType.PAYROLL,
          entry.payment.description,
          entry.payment.lines.map(({ account_id, debit_amount, credit_amount, description }) => ({
            account_id,
            debit_amount,
            credit_amount,
            description,
          })),
          userId,
          { sourceType: PAY_RUN_PAYMENT_SOURCE, sourceId: payRunId, reference: entry.payment.reference, autoPost: true, client }
        )
      : null;
    return { journalEntryId: je.id, entryNumber: je.entry_number, paymentEntryId: paid?.id ?? null, entry };
  });
  // The attestation reads the entry back, so it runs after the commit.
  attestEntryAsync(tenantId, result.entry.entityId, result.journalEntryId);
  if (result.paymentEntryId) attestEntryAsync(tenantId, result.entry.entityId, result.paymentEntryId);
  return result;
}
