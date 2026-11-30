-- ============================================================
-- 349 · THE MEAN WORK-RISK PREMIUM OF CLASS IV IS 4.65325 % (#1076, MNE-001-926)
--
-- LSS art. 73 sets the mean premium a firm pays when it registers, by class,
-- in per cent: I 0.54355, II 1.13065, III 2.59840, IV 4.65325, V 7.58875
-- (text of the Chamber of Deputies, last reform DOF 15-01-2026, read
-- 2026-11-27; quoted with its source in src/ai/docs/payroll.md). Migration
-- 009 seeded `imss_employer.riesgo_trabajo_clase_4` as 0.046325: the other
-- four classes match the table to the last digit, and class IV lost one, the
-- 5 between the 6 and the 3. The employer quota reads that value for every
-- employee whose `riesgo_puesto` is '04' (imss-calculator.ts), so each
-- contribution day of a class IV worker paid 0.02075 % of the SBC too little:
-- an SBC of 874.42 for 15 days owes 610.33 and paid 607.61.
--
-- WHY A NEW MIGRATION: the value is data already applied. `public.migrations`
-- keeps a file by its name, so editing 009 would fix only who installs
-- tomorrow. This corrects every Mexican window of `tax_parameters`: migration
-- 074 split 2026 in two, and a firm may have loaded windows of its own, which
-- carry the seeded value if they were copied from it.
--
-- THE THREE BRANCHES, as migration 070 has them:
--   · a row with the known seeded value, 0.046325, is corrected to 0.0465325,
--     compared as a number (jsonb does not keep how a number was written);
--   · if one still holds it afterwards, the migration stops and is not
--     recorded: something kept the UPDATE from the row;
--   · a row with any other value is not touched and is named in a WARNING: it
--     may be a firm's deliberate correction, and it is not this file's to judge.
-- A row without the `imss_employer` block (the US jurisdictions) is not read.
--
-- NO PAYCHECK IS RECALCULATED. What was paid short on receipts already
-- approved is listed by `npm run census:class-iv-risk-premium`, read-only;
-- how it is paid to the IMSS is a person's decision.
--
-- CONTRACT: data, compatible. One number changes in a shared reference
-- table; no column, no constraint. `tax_parameters` has no tenant_id and is
-- outside row-level security (rls-policies.sql: global), so the UPDATE cannot
-- touch zero rows by silent filtering, and there is no loop by tenant.
-- ============================================================

DO $premium$
DECLARE
    corrected integer;
    stubborn  integer;
    r         record;
BEGIN
    UPDATE tax_parameters
       SET params = jsonb_set(params, '{imss_employer,riesgo_trabajo_clase_4}', to_jsonb(0.0465325::numeric))
     WHERE jurisdiction = 'MX'
       AND params #> '{imss_employer}' IS NOT NULL
       AND (params #>> '{imss_employer,riesgo_trabajo_clase_4}')::numeric = 0.046325;
    GET DIAGNOSTICS corrected = ROW_COUNT;

    SELECT count(*) INTO stubborn
      FROM tax_parameters
     WHERE jurisdiction = 'MX'
       AND (params #>> '{imss_employer,riesgo_trabajo_clase_4}')::numeric = 0.046325;
    IF stubborn > 0 THEN
        RAISE EXCEPTION 'The mean work-risk premium of class IV is still 0.046325 in % row(s) of tax_parameters', stubborn
          USING HINT = 'The UPDATE of this migration did not reach them: look into it before taking the upgrade as done.';
    END IF;

    FOR r IN
        SELECT tax_year, effective_from, params #>> '{imss_employer,riesgo_trabajo_clase_4}' AS v
          FROM tax_parameters
         WHERE jurisdiction = 'MX'
           AND params #> '{imss_employer}' IS NOT NULL
           AND (params #>> '{imss_employer,riesgo_trabajo_clase_4}')::numeric IS DISTINCT FROM 0.0465325
         ORDER BY effective_from
    LOOP
        RAISE WARNING 'tax_parameters MX/% from % has the mean work-risk premium of class IV at % (LSS art. 73 says 0.0465325): it is not touched, but it should be explained',
            r.tax_year, r.effective_from, COALESCE(r.v, 'no value');
    END LOOP;

    RAISE NOTICE 'Mean work-risk premium of class IV corrected to 0.0465325 in % window(s) of tax_parameters', corrected;
END
$premium$;
