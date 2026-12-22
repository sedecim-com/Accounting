-- ============================================================
-- 415 · THE ENTITY KEEPS ITS OWN CURP (#1340, MNE-001-1229)
--
-- The payroll CFDI of an employer that is a natural person states the
-- employer's own CURP: the SAT's error matrix of the payroll complement 1.2,
-- revision C, NOM6: «Si el atributo Comprobante.Emisor.Rfc tiene longitud 13,
-- el atributo Nomina12:Emisor:Curp, debe existir.» (NOM5 forbids it to a legal
-- person; both quoted in src/ai/docs/payroll.md). The entity had no place for
-- it, so since MNE-001-1039 every payroll receipt of such an employer was
-- refused before the PAC and no command could settle it.
--
-- legal_entities.curp holds it: 18 characters, NULL while nobody has recorded
-- it. The CHECK is the pattern the SAT's type schema (tdCFDI.xsd, t_CURP)
-- gives, the one `employee edit` already holds an employee's to. That only a
-- natural person has one is the service's rule, not a CHECK here: it is read
-- from the length of tax_id, which `entity create` and `entity edit` judge
-- by key, and the generator writes the CURP for such an issuer only.
--
-- SECURITY: it is personal data, as employees.curp (008) is, and is kept the
-- same way: read from a file and never from the command line, shown and
-- audited by its last three characters.
--
-- ADDITIVE. One nullable column with no default and one CHECK that every
-- existing row satisfies, since NULL passes it. No row is read or rewritten,
-- and legal_entities keeps its row-level-security policy: rls-policies.sql
-- does not change. Rollback: drop the constraint, then the column; the CURPs
-- recorded since are lost with it.
--
-- CONTRACT: schema, compatible. One nullable column.
-- ============================================================

ALTER TABLE legal_entities
    ADD COLUMN curp VARCHAR(18)
        CONSTRAINT legal_entities_curp_shape
        CHECK (curp IS NULL OR curp ~ '^[A-Z][AEIOUX][A-Z]{2}[0-9]{2}(0[1-9]|1[012])(0[1-9]|[12][0-9]|3[01])[MHX]([ABCMTZ]S|[BCJMOT]C|[CNPST]L|[GNQ]T|[GQS]R|C[MH]|[MY]N|[DH]G|NE|VZ|DF|SP)[BCDFGHJ-NP-TV-Z]{3}[0-9A-Z][0-9]$');

COMMENT ON COLUMN legal_entities.curp IS
  'CURP of an entity that is a natural person (an RFC of 13 characters), the Curp of the payroll complement''s Emisor (SAT error matrix, NOM6). NULL = not recorded, or a legal person, which has none. Personal data: shown and audited by its last three characters.';
