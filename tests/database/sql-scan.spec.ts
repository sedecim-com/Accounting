import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { columnasCalificadas, escanearArchivo } from '../integration/helpers/sql-scan.js';

// ============================================================
// El escáner es la guarda que impide que una consulta nombre una columna que
// el esquema no tiene. Tenía un punto ciego declarado: sólo miraba SELECTs de
// UNA tabla sin alias ni JOIN. Dentro de ese punto ciego vivía
// `p.futa_employer` en el generador de la forma 940 — cinco referencias a una
// columna inexistente, con el contrato de esquema en verde, y la forma
// reventando en su primera invocación.
//
// La generalización que lo cierra: un alias ATA la columna a su tabla, así que
// `p.futa` es resoluble aunque la consulta tenga cuatro JOINs. Estas pruebas
// corren sin base de datos porque prueban la resolución, no el esquema.
// ============================================================

const sinCtes = new Set<string>();

/** Lo que devuelve el extractor, como mapa tabla → columnas, para aserciones. */
function mapa(sql: string, ctes = sinCtes): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const r of columnasCalificadas(sql, ctes)) out[r.tabla] = r.columnas.sort();
  return out;
}

/** What the scanner reports for a source file with the given text. */
function scanSource(source: string): ReturnType<typeof escanearArchivo> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sql-scan-'));
  const file = path.join(dir, 'source.ts');
  fs.writeFileSync(file, source);
  try {
    return escanearArchivo(file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** The tables the scanner reports for a source file holding one SQL literal. */
const tablesIn = (sql: string): string[] => scanSource(`export const sql = \`${sql}\`;\n`).tablas.map((t) => t.tabla);

describe('columnasCalificadas — el caso que dejó pasar la forma 940', () => {
  it('resuelve una columna por su alias AUNQUE la consulta tenga JOIN', () => {
    const sql = `SELECT COALESCE(SUM(p.futa), 0) AS futa_tax
                 FROM paychecks p
                 JOIN pay_periods pp ON pp.id = p.pay_period_id
                 WHERE pp.entity_id = $1`;
    expect(mapa(sql)).toEqual({
      paychecks: ['futa', 'pay_period_id'],
      pay_periods: ['entity_id', 'id'],
    });
  });

  it('habría delatado futa_employer, que no existe en paychecks', () => {
    const sql = `SELECT SUM(p.futa_employer) FROM paychecks p JOIN pay_periods pp ON pp.id = p.pay_period_id`;
    expect(mapa(sql).paychecks).toContain('futa_employer');
  });

  it('acepta el alias con AS explícito', () => {
    expect(mapa('SELECT a.code FROM accounts AS a')).toEqual({ accounts: ['code'] });
  });

  it('resuelve también una calificación por el nombre de la tabla', () => {
    expect(mapa('SELECT accounts.code FROM accounts')).toEqual({ accounts: ['code'] });
  });

  it('acumula las columnas de una misma tabla en un solo registro', () => {
    const sql = `SELECT p.futa, p.suta, p.net_pay FROM paychecks p`;
    expect(mapa(sql).paychecks).toEqual(['futa', 'net_pay', 'suta']);
  });
});

describe('lo que NO debe afirmar', () => {
  it('ignora el esquema: public no es un alias', () => {
    expect(mapa('SELECT public.users.email FROM public.users')).not.toHaveProperty('public');
  });

  it('descarta un CTE, cuya forma la define la consulta y no el esquema', () => {
    const sql = `WITH reciente AS (SELECT id FROM invoices)
                 SELECT reciente.columna_inventada FROM reciente`;
    expect(mapa(sql, new Set(['reciente']))).not.toHaveProperty('reciente');
  });

  it('ignora un calificador que no corresponde a ninguna fuente declarada', () => {
    // Sin FROM que lo declare, `x.y` no se puede atribuir a nada.
    expect(mapa('SELECT x.y FROM accounts a')).not.toHaveProperty('x');
  });

  it('no confunde una palabra reservada tras el punto con una columna', () => {
    const sql = `SELECT a.code FROM accounts a ORDER BY a.code`;
    expect(mapa(sql).accounts).toEqual(['code']);
  });

  it('devuelve vacío cuando la consulta no declara ninguna fuente', () => {
    expect(mapa('SELECT 1')).toEqual({});
  });
});

describe('las formas que aparecen en el repositorio', () => {
  it('resuelve el UPDATE con alias', () => {
    expect(mapa('UPDATE invoices i SET i.status = $1')).toEqual({ invoices: ['status'] });
  });

  it('resuelve varias fuentes en la misma consulta, cada una a su tabla', () => {
    const sql = `SELECT jel.debit_amount, je.status, a.normal_balance
                 FROM journal_entry_lines jel
                 JOIN journal_entries je ON je.id = jel.journal_entry_id
                 JOIN accounts a ON a.id = jel.account_id`;
    const m = mapa(sql);
    expect(m.journal_entry_lines).toContain('debit_amount');
    expect(m.journal_entries).toContain('status');
    expect(m.accounts).toContain('normal_balance');
    // Y no mezcla: `status` pertenece al asiento, no a la cuenta.
    expect(m.accounts).not.toContain('status');
  });
});

// MNE-001-659: `FOR NO KEY UPDATE OF pay_periods` was read as an UPDATE of a
// table named «of». The scanner already knew `FOR UPDATE OF`; the other lock
// strength that carries the word is the same clause, not a statement.
describe('a row lock clause is not an UPDATE statement', () => {
  const locked = (clause: string) =>
    `SELECT pp.tax_year FROM pay_periods pp WHERE pp.id = $1 AND pp.tenant_id = $2\n          ${clause} OF pp`;

  it.each(['FOR UPDATE', 'FOR NO KEY UPDATE', 'FOR NO  KEY\n UPDATE'])('%s OF <alias> names no table', (clause) => {
    expect(tablesIn(locked(clause))).toEqual(['pay_periods']);
    expect(mapa(locked(clause))).toEqual({ pay_periods: ['id', 'tax_year', 'tenant_id'] });
  });

  it('FOR NO KEY UPDATE OF <table>, with no alias, leaves the table to be checked', () => {
    const sql = 'SELECT tax_year FROM pay_periods WHERE id = $1\n FOR NO KEY UPDATE OF pay_periods';
    expect(tablesIn(sql)).toEqual(['pay_periods']);
  });

  it('an UPDATE statement is still read, also after a lock clause in the same literal', () => {
    expect(tablesIn('UPDATE no_such_table SET a = 1')).toEqual(['no_such_table']);
    expect(mapa('UPDATE invoices i SET i.status = $1')).toEqual({ invoices: ['status'] });
  });
});

// MNE-001-1102: the first head of PR #1182 (MNE-001-978) failed the schema
// contract on `EXTRACT(YEAR FROM t.pay_date)`. The scanner took the word after
// FROM for a table, and «t» was a derived table declared in another literal
// (THIS_RUN in ytd-service.ts), which the scanner does not see.
describe('the FROM of EXTRACT, SUBSTRING and TRIM names no table', () => {
  const ytd978 = [
    'const THIS_RUN = `',
    '       FROM (SELECT r.id, r.created_at, pp.pay_date',
    '               FROM pay_runs r JOIN pay_periods pp ON pp.id = r.pay_period_id',
    '              WHERE r.id = $2) t`;',
    'export const sql = `SELECT EXTRACT(YEAR FROM t.pay_date)::int AS year, s.*',
    '       ${THIS_RUN.trim()}',
    '      CROSS JOIN LATERAL (',
    '     SELECT COALESCE(SUM(p.gross_earnings), 0) AS gross',
    '       FROM paychecks p WHERE p.employee_id = $1',
    '      ) s`;',
    '',
  ].join('\n');

  it('MNE-001-978: EXTRACT(YEAR FROM t.pay_date), t declared in another literal, is not a table «t»', () => {
    const scan = scanSource(ytd978);
    expect(scan.tablas.map((t) => t.tabla)).toEqual(['paychecks']);
    expect(scan.selects.map((s) => s.tabla)).toEqual(['paychecks']);
  });

  it.each([
    'SELECT EXTRACT(YEAR FROM pay_date) AS y FROM pay_periods',
    'SELECT EXTRACT ( EPOCH FROM (now() - created_at)) FROM pay_periods',
    'SELECT SUBSTRING(rfc FROM 1 FOR 4) FROM pay_periods',
    "SELECT TRIM(BOTH ' ' FROM name) FROM pay_periods",
    "SELECT trim(leading '0' from lower(code)) FROM pay_periods",
    "SELECT TRIM(LEADING '0' FROM COALESCE(a, b)) FROM pay_periods",
  ])('%s reads only pay_periods', (sql) => {
    expect(tablesIn(sql)).toEqual(['pay_periods']);
  });

  it('a name followed by a dot is a qualifier, not a table, also after a FROM the list does not name', () => {
    expect(tablesIn('SELECT OVERLAY(name PLACING $1 FROM t.start) FROM pay_periods')).toEqual(['pay_periods']);
  });

  it('an alias stays tied to its table when EXTRACT reads one of its columns after FROM', () => {
    const sql = 'SELECT p.id FROM pay_periods p WHERE EXTRACT(YEAR FROM p.pay_date) = $1';
    expect(mapa(sql)).toEqual({ pay_periods: ['id', 'pay_date'] });
  });

  // The negative case: the fix must not stop catching a table or a column
  // that does not exist.
  it.each([
    'SELECT EXTRACT(YEAR FROM t.pay_date) FROM no_such_table t',
    'SELECT TRIM(a.name) FROM no_such_table a',
    'SELECT SUBSTRING(x FROM 2) AS y FROM no_such_table',
    'SELECT EXTRACT(YEAR FROM (SELECT max(pay_date) FROM no_such_table))',
    'SELECT 1 FROM public.no_such_table',
    'UPDATE no_such_table SET d = EXTRACT(YEAR FROM now())',
  ])('%s still reports no_such_table', (sql) => {
    expect(tablesIn(sql)).toContain('no_such_table');
  });

  it('a column that does not exist is still reported inside EXTRACT', () => {
    expect(mapa('SELECT EXTRACT(YEAR FROM p.no_such_column) FROM pay_periods p')).toEqual({
      pay_periods: ['no_such_column'],
    });
  });
});

// Seen on PR #1619: one literal used `pr` for pay_runs inside a CTE and again
// for the CTE itself (`LEFT JOIN prior pr`). The scanner kept pr → pay_runs
// and read pr.prior as a pay_runs column. An alias bound to a table and to a
// CTE in one literal cannot be resolved without scopes, so it is left
// unchecked.
describe('an alias reused for a table and a CTE in one literal', () => {
  const reused = `WITH prior AS (
      SELECT p.employee_id, SUM(p.gross_earnings) AS prior
        FROM paychecks p JOIN pay_runs pr ON pr.id = p.pay_run_id
       WHERE pr.status = 'paid' GROUP BY p.employee_id)
    SELECT e.id, pr.prior
      FROM employees e LEFT JOIN prior pr ON pr.employee_id = e.id`;

  it('is not tied to the first table', () => {
    const m = mapa(reused, new Set(['prior']));
    expect(m).not.toHaveProperty('pay_runs');
    expect(m).toEqual({
      paychecks: ['employee_id', 'gross_earnings', 'pay_run_id'],
      employees: ['id'],
    });
  });

  it('an alias reused for the same table is still resolved', () => {
    const sql = `SELECT pp.pay_date FROM pay_periods pp
                  WHERE EXISTS (SELECT 1 FROM pay_periods pp WHERE pp.no_such_column = 1)`;
    expect(mapa(sql)).toEqual({ pay_periods: ['no_such_column', 'pay_date'] });
  });
});
