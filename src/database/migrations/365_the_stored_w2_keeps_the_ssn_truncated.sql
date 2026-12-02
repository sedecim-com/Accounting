-- ============================================================
-- 365 · THE STORED W-2 KEEPS THE SSN TRUNCATED (#96, MNE-001-282)
--
-- generateW2 (w2-generator.ts) used to store the employee's decrypted SSN in
-- tax_form_filings.data. From this change it stores the truncated form, and the
-- full SSN is decrypted from employees.ssn_encrypted at the moment a W-2 is
-- served (GET /payroll/me/w2/:tax_year); the W-3 sums the boxes only. This file
-- masks the W-2 rows written before, with the rule of maskSsn: «XXX-XX-» and the
-- last four digits, or '' when the value holds fewer than four digits.
--
-- Source: General Instructions for Forms W-2 and W-3 (2026),
-- https://www.irs.gov/pub/irs-pdf/iw2w3.pdf, read on irs.gov on 2026-12-02: «To
-- truncate where allowed, replace the first five digits of the nine-digit number
-- with asterisks (*) or Xs (for example, an SSN xxx-xx-1234 would appear on the
-- employee copies as ***-**-1234 or XXX-XX-1234).» The same text forbids it on
-- Copy A, so what files with the SSA reads the SSN from employees.ssn_encrypted.
--
-- MASKED, NOT RE-ENCRYPTED. The full SSN already lives encrypted in
-- employees.ssn_encrypted (AES-256-GCM, src/utils/encryption.ts); a second
-- ciphertext in the form data would be one more copy of the number and would
-- need the application key here. Masking is pure SQL: no key in this file.
--
-- WHAT IT DOES TO EXISTING DATA: in rows with form_type 'w2' whose
-- data->'employee'->>'ssn' is neither empty nor already «XXX-XX-dddd», that one
-- value is replaced by its mask. Every other key of data (the boxes, the names,
-- the employer) and every other column stay as they were; no row is inserted or
-- deleted, and other form types are not read. The clear digits are not kept
-- anywhere by this file: the full SSN remains in employees.ssn_encrypted. A
-- second run matches no row.
--
-- UNDER RLS. tax_form_filings is under FORCE ROW LEVEL SECURITY and migrate.ts
-- sets the row_security = off floor, so the sanctioned pattern of
-- docs/migraciones.md: the opt-in, and a loop that sets the tenant. The explicit
-- tenant_id keeps each pass on its own tenant where RLS filters nothing (a
-- superuser), and is the leading column of idx_tax_filings_tenant (008).
--
-- CONTRACT: data only, compatible; the shape of data does not change. No DDL,
-- no row-level-security change.
-- ============================================================

SET LOCAL row_security = on;
DO $mask$
DECLARE t record;
BEGIN
  FOR t IN SELECT id FROM tenants LOOP
    PERFORM set_config('app.current_tenant', t.id::text, true);

    UPDATE tax_form_filings f
       SET data = jsonb_set(
             f.data, '{employee,ssn}',
             to_jsonb(CASE
               WHEN length(regexp_replace(f.data->'employee'->>'ssn', '[^0-9]', '', 'g')) >= 4
               THEN 'XXX-XX-' || right(regexp_replace(f.data->'employee'->>'ssn', '[^0-9]', '', 'g'), 4)
               ELSE ''
             END))
     WHERE f.tenant_id = t.id
       AND f.form_type = 'w2'
       AND f.data->'employee'->>'ssn' <> ''
       AND f.data->'employee'->>'ssn' !~ '^XXX-XX-[0-9]{4}$';
  END LOOP;
  PERFORM set_config('app.current_tenant', '', true);
END
$mask$;
