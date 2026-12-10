-- ============================================================
-- 351 · THE CASH LIMIT AND THE RESTAURANT RATE OF THE LISR COME WITH THE SCHEMA (#123, MNE-001-326)
--
-- The CFDI classifier reads LISR art. 27 fr. III (income_tax.cash_payment_deduction_limit)
-- and art. 28 fr. XX (income_tax.restaurant_deductible_rate) from legal_parameters on the
-- CFDI's date, and refuses a CFDI that needs one of them on a date with no row in force
-- (LEGAL_PARAMETER_NOT_IN_FORCE). Until this migration both rows lived only in the demo
-- seed (legal-parameters-seed.ts), so a real install had neither and would refuse every
-- received cash CFDI and every unanswered restaurant CFDI.
--
-- Values, dates and source are the seed's, verified in the audited report
-- (docs/investigacion/2026-09-06-normas-y-motores/normas/fiscal-mx.md, source 1 and its
-- rows of LISR 27-III and 28-XX): the LISR published in the DOF on 11-12-2013, in force
-- since 2014-01-01.
--
-- No backfill and no NULL to reason about: two whole rows. A base that already ran the
-- seed keeps its rows untouched (the unique key of 080 and DO NOTHING); nothing else is
-- read or written.
--
-- CONTRACT: schema data, compatible. Additive: two rows of a global reference table. No
-- row-level-security change: legal_parameters has no tenant by design (080).
-- ============================================================

INSERT INTO legal_parameters (jurisdiction, key, effective_from, value, unit, source_url, source_note)
VALUES
  ('MX', 'income_tax.cash_payment_deduction_limit', '2014-01-01', '2000.0000', 'MXN',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'LISR art. 27 fr. III: payments over $2,000.00 are deductible only by transfer, nominative cheque, card or e-wallet. Law published in the DOF on 11-12-2013, in force since 1 January 2014. The fuel exception —which applies even below that amount— is a RULE, not a parameter, and does not fit in this table.'),
  ('MX', 'income_tax.restaurant_deductible_rate', '2014-01-01', '0.0850', 'rate',
   'https://www.diputados.gob.mx/LeyesBiblio/pdf/LISR.pdf',
   'LISR art. 28 fr. XX: 91.5 % of restaurant consumption is not deductible, so the deductible share is 8.5 %, and only when paid by card, nominative cheque or e-wallet. Law in force since 1 January 2014.')
ON CONFLICT (jurisdiction, key, effective_from) DO NOTHING;
