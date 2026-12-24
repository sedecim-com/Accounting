-- ============================================================
-- 429 · EVERY FILED RETURN IS KEPT WITH ITS OWN PERIOD (#1331 · MNE-001-1266)
--
-- The record of filed returns (337, 408) admits the six monthly returns to the
-- SAT, and every row covers one month. An employer also pays the IMSS, the
-- INFONAVIT and the payroll tax of each state where it has workers, and a
-- company files its annual ISR; none of those had a row, and three of them do
-- not cover a month.
--
--   obligation            period_months   where the period comes from
--   imss_fees             1               LSS art. 39: by months ended
--   imss_retirement_fees  2               LSS, 27th transitory article of 1995:
--                                         retirement, severance and old age stay
--                                         by two-month periods
--   infonavit             2               LINFONAVIT, 6th transitory article of
--                                         1997: also by two-month periods
--   state_payroll_tax     1, 2 or 3       the law of the state in state_code
--   isr_annual            12              LISR art. 9, CFF art. 11
--
--   · period stays the FIRST DAY of the period, and period_months says how many
--     months it covers. A period starts where its length says (a two-month one
--     in January, March, May...), so one period has one way to be written.
--   · state_code says which state the payroll tax was paid to, with the key of
--     the SAT's catalogue of states, as mx_isn_tasas_estatales and
--     employees.work_state hold it. Only the payroll tax has one, and it always
--     does: two states of one month are two returns.
--   · THE ONE ORIGINAL PER PERIOD and THE NUMBER TAKEN ONCE now look at the state
--     too: each state numbers its own receipts. NULLS NOT DISTINCT keeps both
--     as strict as before where there is no state. An amendment keeps the state
--     and the length of what it replaces (a second foreign key).
--   · An amount in favour is not refused here for the new ones: LSS art. 299
--     and the annual ISR have it.
--
-- THIS CHANGES CLOSED LISTS AND UNIQUE GUARDS OF AN APPEND-ONLY TABLE,
-- AUTHORIZED BY THE OWNER ON 23 DEC 2026 on the condition that a migration
-- which finds rows that do not comply stops, names them and changes nothing.
-- Every row the constraints of 337 and 408 let in complies; one that does not
-- got in with a constraint replaced by hand.
--
-- UNDER RLS. The table has row security forced and migrations run as its owner,
-- which does not bypass it: the count opts in with SET LOCAL and reads one
-- tenant at a time, naming it in the WHERE so that a superuser reads each row
-- once. The constraints read every row, whatever the policies say.
--
-- CONTRACT: schema, compatible. No row is updated: period_months enters with a
-- constant default, which Postgres does not write into the rows, and state_code
-- reads NULL. The append-only triggers, the privileges and the tenant_isolation
-- policy stay as they are, and rls-policies.sql does not change. `filing
-- record` and `filing correct` gain `--form imss | rcv | infonavit | isn |
-- isr-annual` and `--state`.
-- ROLLBACK, while no row has one of the new obligations: drop
-- filed_tax_return_replaces_its_own_state, filed_tax_return_state_key, the
-- three new CHECKs and the two columns, and put back the obligation CHECK and
-- the UNIQUE of 408, and filed_tax_return_filed_after_its_period and
-- filed_tax_return_one_original of 337. After that the table keeps what
-- this file admits: it is append-only.
-- ============================================================

SET LOCAL row_security = on;

DO $unfit$
DECLARE
  t record;
  found text[];
  named text[] := '{}';
BEGIN
  FOR t IN SELECT id FROM tenants ORDER BY id LOOP
    PERFORM set_config('app.current_tenant', t.id::text, true);
    SELECT array_agg(format('%s (entity %s, %s, period %s, filed %s, number %s)',
                            x.id, x.entity_id, x.obligation, x.period, x.filed_on, x.acknowledgement_number) ORDER BY x.seq)
      INTO found
      FROM (SELECT r.*,
                   count(*) FILTER (WHERE r.return_type = 'original')
                     OVER (PARTITION BY r.entity_id, r.obligation, r.period) AS originals,
                   count(*) OVER (PARTITION BY r.entity_id, r.obligation, r.acknowledgement_number) AS holders
              FROM filed_tax_returns r
              JOIN legal_entities le ON le.id = r.entity_id
             WHERE le.tenant_id = t.id) x
     WHERE x.obligation NOT IN ('iva_monthly', 'isr_provisional', 'withholdings', 'ieps_monthly', 'diot', 'e_accounting')
        OR extract(day FROM x.period) <> 1
        OR x.filed_on < (x.period + interval '1 month')::date
        OR (x.return_type = 'original' AND x.originals > 1)
        OR x.holders > 1;
    named := named || COALESCE(found, '{}');
  END LOOP;
  PERFORM set_config('app.current_tenant', '', true);

  IF cardinality(named) > 0 THEN
    RAISE EXCEPTION 'filed_tax_returns holds % row(s) the record does not admit (an unknown obligation, a period that is not a month, a filing before its period ended, a second original or a repeated number): %. Nothing was changed. A constraint of migration 337 or 408 was replaced by hand in this installation: a person decides what those rows are, and then the migrations run again.',
      cardinality(named),
      array_to_string(named[1:10], '; ') || CASE WHEN cardinality(named) > 10 THEN '; …' ELSE '' END
      USING ERRCODE = 'check_violation';
  END IF;
END
$unfit$;

ALTER TABLE filed_tax_returns
    ADD COLUMN period_months SMALLINT NOT NULL DEFAULT 1,
    ADD COLUMN state_code VARCHAR(3);

-- Without IF EXISTS on purpose: where one of these has another name, this must
-- fail here and not leave the narrow rule in place beside the new one.
ALTER TABLE filed_tax_returns
    DROP CONSTRAINT filed_tax_returns_obligation_check,
    ADD CONSTRAINT filed_tax_returns_obligation_check
        CHECK (obligation IN ('iva_monthly', 'isr_provisional', 'withholdings', 'ieps_monthly', 'diot', 'e_accounting',
                              'isr_annual', 'imss_fees', 'imss_retirement_fees', 'infonavit', 'state_payroll_tax')),
    ADD CONSTRAINT filed_tax_return_period_is_its_obligations
        CHECK (CASE obligation
                 WHEN 'state_payroll_tax' THEN period_months IN (1, 2, 3)
                 WHEN 'imss_retirement_fees' THEN period_months = 2
                 WHEN 'infonavit' THEN period_months = 2
                 WHEN 'isr_annual' THEN period_months = 12
                 ELSE period_months = 1 END),
    ADD CONSTRAINT filed_tax_return_period_starts_where_it_can
        CHECK ((extract(month FROM period)::int - 1) % period_months = 0),
    ADD CONSTRAINT filed_tax_return_state_is_the_payroll_taxes
        CHECK (CASE WHEN obligation = 'state_payroll_tax'
                    THEN state_code IS NOT NULL AND state_code ~ '^[A-Z]{3}$'
                    ELSE state_code IS NULL END),
    DROP CONSTRAINT filed_tax_return_filed_after_its_period,
    ADD CONSTRAINT filed_tax_return_filed_after_its_period
        CHECK (filed_on >= (period + make_interval(months => period_months))::date),
    DROP CONSTRAINT filed_tax_return_acknowledgement_once,
    ADD CONSTRAINT filed_tax_return_acknowledgement_once
        UNIQUE NULLS NOT DISTINCT (entity_id, obligation, acknowledgement_number, state_code),
    -- An amendment without a state is held by filed_tax_return_replaces_its_own_period alone, as before.
    ADD CONSTRAINT filed_tax_return_state_key UNIQUE (id, state_code, period_months),
    ADD CONSTRAINT filed_tax_return_replaces_its_own_state
        FOREIGN KEY (replaces_return_id, state_code, period_months)
        REFERENCES filed_tax_returns (id, state_code, period_months);

DROP INDEX filed_tax_return_one_original;
CREATE UNIQUE INDEX filed_tax_return_one_original
    ON filed_tax_returns (entity_id, obligation, period, state_code) NULLS NOT DISTINCT
    WHERE return_type = 'original';

COMMENT ON COLUMN filed_tax_returns.obligation IS
  'iva_monthly: the monthly IVA (LIVA art. 5-D). isr_provisional: the provisional ISR payment (LISR art. 14). withholdings: the month''s remittance of the ISR and IVA withheld (LIVA art. 1-A). ieps_monthly: the monthly IEPS (LIEPS art. 5). diot: the monthly information on suppliers (LIVA art. 32 fr. VIII). e_accounting: the month''s trial balance (CFF art. 28 fr. IV). isr_annual: the annual ISR (LISR art. 9). imss_fees: the monthly fees of the IMSS (LSS art. 39). imss_retirement_fees: retirement, severance and old age («RCV»), every two months. infonavit: the housing contribution and the loans withheld, every two months (LINFONAVIT art. 35). state_payroll_tax: the payroll tax of the state in state_code («ISN»).';
COMMENT ON COLUMN filed_tax_returns.period IS
  'The first day of the period the return covers; period_months says how long it is.';
COMMENT ON COLUMN filed_tax_returns.period_months IS
  'How many months the period covers: 1, 2 or 3 for the payroll tax of a state, 2 for imss_retirement_fees and infonavit, 12 for isr_annual, 1 for the rest.';
COMMENT ON COLUMN filed_tax_returns.state_code IS
  'state_payroll_tax only: the state it was paid to, with its key in the SAT''s catalogue of states (JAL, CMX). NULL on any other return.';
COMMENT ON COLUMN filed_tax_returns.acknowledgement_number IS
  'The operation number on the acknowledgement («número de operación del acuse»), or the folio of the payment receipt. Once per entity, obligation and state: one submission may declare several.';
