import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// MNE-001-743 (#1308) · What NIF B-3 asks of the statement of comprehensive
// income enters the corpus as OUR summary, not as the CINIF's text (owner
// decision of 17 Dec 2026: the norm is sold, so it is not copied). A
// paragraph number is cited only where an open CINIF source was read; the
// rest says it was not verified.

const docs = path.resolve(__dirname, "../../src/ai/docs");
const read = (name: string): string =>
  fs.readFileSync(path.join(docs, name), "utf8");

function section(): string {
  const manual = read("nif-registro.md");
  const start = manual.indexOf(
    "## B-3 — Estado de resultado integral: presentación (resumen propio)",
  );
  expect(start, "nif-registro.md has the B-3 section").toBeGreaterThanOrEqual(
    0,
  );
  const next = manual.indexOf("\n## ", start + 3);
  return manual.slice(start, next === -1 ? undefined : next);
}

describe("the NIF B-3 presentation summary in the corpus (MNE-001-743)", () => {
  it("says it is our summary, not the CINIF text, and why", () => {
    const s = section();
    expect(s).toMatch(/Resumen propio, en nuestras palabras/);
    expect(s).toMatch(/no copia texto del CINIF/);
    expect(s).toMatch(/17-dic-2026/);
  });

  it("names the open source it read, its hash and the day, and that it is a project", () => {
    const s = section();
    expect(s).toContain(
      "https://www.cinif.org.mx/uploads/NIF_B-3_proyecto_auscultacion.pdf",
    );
    expect(s).toContain(
      "2b9c80cc15bdfb529529989437ff2716d026a06085451a5a63c489485eefe2e0",
    );
    expect(s).toMatch(/leído el 2026-12-17/);
    expect(s).toMatch(/proyecto para auscultación del 31-jul-2025/);
    expect(s).toMatch(/promulgado[^.]*no se verificó en fuente abierta/);
  });

  it("marks the B-3 in force as not verified, paragraph by paragraph", () => {
    const s = section();
    expect(s).toMatch(
      /Ningún número de párrafo de la B-3 vigente se verificó en\s+fuente abierta/,
    );
    expect(s).toMatch(
      /sus niveles mínimos[\s\S]*?no se verificó en\s+fuente abierta/,
    );
  });

  it("covers function and nature with the lines each asks, citing the paragraphs read", () => {
    const s = section();
    expect(s).toMatch(/Por función \(52\.2\.14-52\.2\.17\)/);
    expect(s).toMatch(
      /costo de ventas aparte de los demás costos y gastos generales[^\n]*\n?[^\n]*52\.2\.15/,
    );
    expect(s).toMatch(/Por naturaleza \(52\.2\.12-52\.2\.13\)/);
    expect(s).toMatch(/No presenta costo de ventas\*\* \(52\.2\.16\)/);
  });

  it("covers the levels, the ORI, one or two statements, and what changes in 2028", () => {
    const s = section();
    expect(s).toMatch(/Uno o dos estados \(51\.6\)/);
    expect(s).toMatch(/Subtotales y totales mínimos \(52\.7\.1\)/);
    expect(s).toMatch(/ORI \(53\.1-53\.14\)/);
    expect(s).toMatch(/Qué cambia en 2028/);
    expect(s).toMatch(/IN7-IN8/);
  });

  it("says what the system presents today and that received_credit_note_cost keeps citing no norm", () => {
    const s = section();
    expect(s).toMatch(/getIncomeStatement/);
    expect(s).toMatch(/MNE-001-870/);
    expect(s).toMatch(
      /received_credit_note_cost[^.]*sigue sin citar la NIF B-3/,
    );
  });
});
