-- ============================================================
-- 430 · A RETURN THAT LEAVES AN OBLIGATION WITHOUT EFFECT IS KEPT (#1405 · MNE-001-748)
--
-- Rule 2.8.3.3 of the RMF 2026 (DOF 28-12-2025) names three complementary
-- returns. The record (337) keeps the first, which modifies an obligation, and
-- the third, for an obligation not filed. The second had no row: «Declaración
-- complementaria de “Dejar sin efecto obligación”. Se deberá presentar para
-- dejar sin efectos obligaciones con errores relativos al periodo de pago o
-- concepto de impuesto declarado.»
--
--   · return_type takes `no_effect`: a return that replaces the one in force,
--     as an amendment does (CFF art. 32), and leaves the obligation as if it
--     had not been filed. It is the last link of its chain until the
--     obligation is filed again, and that return replaces it.
--   · It declares nothing: no amount payable, no balance in favour, no capture
--     line and no payment. What the return it leaves without effect paid stays
--     in that return's own row.
--   · Only the returns of the rule have one: provisional, definitive and
--     annual payments to the SAT. The informative ones, the IMSS, the
--     INFONAVIT and the payroll tax of a state do not.
--
-- THIS CHANGES A CLOSED LIST OF AN APPEND-ONLY TABLE, AUTHORIZED BY THE OWNER
-- ON 23 DEC 2026 on the condition that a migration which finds rows that do not
-- comply stops, names them and changes nothing. Every row the constraints of
-- 337 let in complies; one that does not got in with a constraint replaced by
-- hand.
--
-- UNDER RLS. As in the migration before: the count opts in with SET LOCAL and
-- reads one tenant at a time, naming it in the WHERE. The constraints read
-- every row, whatever the policies say.
--
-- CONTRACT: schema, compatible. No row is read into another shape or updated.
-- The append-only triggers, the privileges and the tenant_isolation policy stay
-- as they are, and rls-policies.sql does not change. `filing correct` gains
-- `--without-effect`.
-- ROLLBACK, while no row is `no_effect`: drop
-- filed_tax_return_without_effect_declares_nothing and put back the return_type
-- CHECK and filed_tax_return_amendment_names_what_it_replaces of 337. After
-- that the table keeps what this file admits: it is append-only.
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
    SELECT array_agg(format('%s (entity %s, %s, period %s, type %s, number %s)',
                            r.id, r.entity_id, r.obligation, r.period, r.return_type, r.acknowledgement_number) ORDER BY r.seq)
      INTO found
      FROM filed_tax_returns r
      JOIN legal_entities le ON le.id = r.entity_id
     WHERE le.tenant_id = t.id
       AND (r.return_type NOT IN ('original', 'amended')
            OR (r.return_type = 'amended') <> (r.replaces_return_id IS NOT NULL)
            OR r.replaces_return_id = r.id);
    named := named || COALESCE(found, '{}');
  END LOOP;
  PERFORM set_config('app.current_tenant', '', true);

  IF cardinality(named) > 0 THEN
    RAISE EXCEPTION 'filed_tax_returns holds % row(s) the record does not admit (a type that is neither original nor amended, an amendment that names no return or an original that names one): %. Nothing was changed. A constraint of migration 337 was replaced by hand in this installation: a person decides what those rows are, and then the migrations run again.',
      cardinality(named),
      array_to_string(named[1:10], '; ') || CASE WHEN cardinality(named) > 10 THEN '; …' ELSE '' END
      USING ERRCODE = 'check_violation';
  END IF;
END
$unfit$;

-- Without IF EXISTS on purpose: where one of these has another name, this must
-- fail here and not leave the narrow rule in place beside the new one.
ALTER TABLE filed_tax_returns
    DROP CONSTRAINT filed_tax_returns_return_type_check,
    ADD CONSTRAINT filed_tax_returns_return_type_check
        CHECK (return_type IN ('original', 'amended', 'no_effect')),
    DROP CONSTRAINT filed_tax_return_amendment_names_what_it_replaces,
    ADD CONSTRAINT filed_tax_return_amendment_names_what_it_replaces
        CHECK ((return_type IN ('amended', 'no_effect')) = (replaces_return_id IS NOT NULL)
               AND replaces_return_id IS DISTINCT FROM id),
    ADD CONSTRAINT filed_tax_return_without_effect_declares_nothing
        CHECK (return_type <> 'no_effect'
               OR (obligation IN ('iva_monthly', 'isr_provisional', 'withholdings', 'ieps_monthly', 'isr_annual')
                   AND amount_payable = 0 AND balance_in_favor = 0
                   AND capture_line IS NULL AND amount_paid IS NULL));

COMMENT ON COLUMN filed_tax_returns.return_type IS
  'original: the first return of the period. amended: a complementary return that replaces the one in force, or files again an obligation left without effect (RMF 2026 rule 2.8.3.3 fr. I and III). no_effect: a complementary return that leaves the obligation without effect (fr. II): from it on, neither it nor what it replaced is the return of the period.';
