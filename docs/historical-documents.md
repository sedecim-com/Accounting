# Historical documents

> Spanish twin: [`historical-documents.es.md`](historical-documents.es.md) (it carries the `source_sha` of the English it translates).

The audits, the research and the first plans of this project are dated records: each one says what was true on its day. On 2026-12-30 they left the tree, so that they are not taken for the living documents. Leaving did not change their text; a few had received dated notes before, and the commit below has them.

This page says where to read each one. The living documents are still in [`docs/`](.): start with [`SCOPE.md`](SCOPE.md), and [`HISTORY.md`](HISTORY.md) for what was delivered and when.

## How to read one

All of them are still present in one commit of `develop`: [`e19b150ee0d974e8c508afd616c356beff5a3e0d`](https://github.com/sedecim-com/accounting/tree/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs).

- **On GitHub:** follow the link of its row.
- **In your copy of the repository:** ask git for the file at that commit. The first command lists the files; the second one prints one of them.

```bash
git ls-tree -r --name-only e19b150ee0d974e8c508afd616c356beff5a3e0d docs
git show e19b150ee0d974e8c508afd616c356beff5a3e0d:docs/auditorias/F03.md
```

A comment in the code, an applied migration or an old issue may name one of these files by its path. The path is still good at that commit.

## Audits and reviews

| Date | Record | What it is |
|---|---|---|
| 2026-08-31 | [Full audit I](https://github.com/sedecim-com/accounting/tree/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/2026-08-31-integral) | Seven reviews of the whole tree, with their summary. |
| 2026-09-01 | [Full audit II](https://github.com/sedecim-com/accounting/tree/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/2026-09-01-integral-ii) | Twelve reviews of the whole tree. It holds the record of stages F01 and F02 ([plan against code](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/2026-09-01-integral-ii/maestro-vs-codigo.md)) and of A3-A4 ([what was delivered](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/2026-09-01-integral-ii/a3a4-entregado.md)). |
| 2026-09-01 | [Full audit III](https://github.com/sedecim-com/accounting/tree/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/2026-09-01-integral-iii) | The third set of reviews, with its verdicts and its proposed order of work. |
| 2026-09-01 | [Usability audit](https://github.com/sedecim-com/accounting/tree/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/2026-09-01-usabilidad) | How the command line reads and behaves for an accountant. |
| 2026-11-13 | [Review against the product goal](https://github.com/sedecim-com/accounting/tree/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/2026-11-13-contra-el-objetivo) | What existed and what was missing for the goal of PRD-003, with the findings as data. |
| 2026-12-15 | [Decision review](https://github.com/sedecim-com/accounting/tree/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/2026-12-15-decisiones) | Every accounting and tax decision of the system compared with the norm, with the decisions as data. |

## Audits of one stage

Each one audits a stage of the work as it was delivered. The letters and numbers are the stage's code.

| Date | Record | What it is |
|---|---|---|
| 2026-09-01 | [F03](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/F03.md) | Audit of stage F03: collecting from customers. |
| 2026-09-01 | [F04](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/F04.md) | Audit of stage F04: paying suppliers. |
| 2026-09-01 | [F05a](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/F05a.md) | Audit of stage F05a: the bank account and its statement. |
| 2026-09-01 | [F05b](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/F05b.md) | Audit of stage F05b: matching the bank with the books. |
| 2026-09-01 | [F05c](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/F05c.md) | Audit of stage F05c: the reconciliation session. |
| 2026-09-01 | [F05d](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/F05d.md) | Audit of stage F05d: signing a reconciliation. |
| 2026-09-02 | [D1a](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/D1a.md) | Audit of stage D1a: accruals. |
| 2026-09-02 | [F06a](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/F06a.md) | Audit of stage F06a: fixed assets and depreciation. |
| 2026-09-02 | [F06b](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/F06b.md) | Audit of stage F06b: the period close. |
| 2026-09-02 | [F06c](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/F06c.md) | Audit of stage F06c: applying an imported batch. |
| 2026-09-02 | [F07a](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/F07a.md) | Audit of stage F07a: the base of the electronic accounting files. |
| 2026-09-02 | [F07b](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/F07b.md) | Audit of stage F07b: the electronic accounting XML. |
| 2026-09-02 | [F07c](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/F07c.md) | Audit of stage F07c: the DIOT and the voucher file. |
| 2026-09-02 | [G0](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/G0.md) | Audit of stage G0: a list of small repairs. |
| 2026-09-02 | [G1a](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/G1a.md) | Audit of stage G1a: the financial statements. |
| 2026-09-02 | [G1b](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/G1b.md) | Audit of stage G1b: the statement of cash flows. |
| 2026-09-02 | [G3](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/G3.md) | Audit of stage G3. |
| 2026-09-02 | [G4a](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/G4a.md) | Audit of stage G4a: the API. |
| 2026-09-02 | [G4b](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/G4b.md) | Audit of stage G4b: the API contract. |
| 2026-09-02 | [R4](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/R4.md) | Audit of stage R4: foreign currency. |
| 2026-09-02 | [S4a](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/S4a.md) | Audit of stage S4a: the project's own measuring tools. |
| 2026-09-03 | [F08a](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/F08a.md) | Audit of stage F08a: employer payroll charges. |
| 2026-09-03 | [S4b](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/S4b.md) | Audit of stage S4b: the agent's manuals. |
| 2026-09-06 | [E1a](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/E1a.md) | Audit of stage E1a. |
| 2026-09-06 | [J0.1](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/J0.1.md) | Audit of stage J0.1: the jurisdiction of an entity. |
| 2026-09-06 | [T1](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/T1.md) | Audit of stage T1: upgrading an installed system. |
| 2026-09-06 | [T20-6](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/T20-6.md) | Audit of stage T20-6: one employee social security rate. |
| 2026-09-07 | [I4](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/I4.md) | Audit of stage I4: the English names of stored values. |
| 2026-09-07 | [T1b](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/T1b.md) | Audit of stage T1b: upgrading an installed system, second part. |
| 2026-09-07 | [T3a](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/T3a.md) | Audit of stage T3a. |
| 2026-09-07 | [T3b](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/T3b.md) | Audit of stage T3b. |
| 2026-09-07 | [T3c](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/T3c.md) | Audit of stage T3c. |
| 2026-09-07 | [T4a](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/T4a.md) | Audit of stage T4a: the income tax table of a payroll. |
| 2026-09-07 | [T13a](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/T13a.md) | Audit of stage T13a: the checks of the cash flow statement. |
| 2026-09-07 | [T13b](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/T13b.md) | Audit of stage T13b: a report that keeps its figures. |
| 2026-09-07 | [T20-6b](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/T20-6b.md) | Audit of stage T20-6b: the migration of that same rate. |
| 2026-09-08 | [I6](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/I6.md) | Audit of stage I6: the language setting and the text catalogue. |
| 2026-09-08 | [T4b](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/T4b.md) | Audit of stage T4b: a payroll benefit. |
| 2026-09-11 | [A6](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/A6.md) | Audit of stage A6: the closing guide and its file. |
| 2026-09-11 | [I7](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/I7.md) | Audit of stage I7: the language of the command line. |
| 2026-09-15 | [I9](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/I9.md) | Audit of stage I9: the language of the API errors. |
| 2026-09-15 | [I10](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/I10.md) | Audit of stage I10: the language of the decision panel. |
| 2026-09-16 | [I11](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/I11.md) | Audit of stage I11: report labels, first part. |
| 2026-09-16 | [I11-2](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/I11-2.md) | Audit of stage I11-2: report labels, second part. |
| 2026-09-16 | [I11-3](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/I11-3.md) | Audit of stage I11-3: report labels, third part. |
| 2026-09-16 | [I11-4](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/I11-4.md) | Audit of stage I11-4: report labels, fourth part. |
| 2026-09-16 | [W0](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/auditorias/W0.md) | Audit of stage W0: the web board. |

## Research

| Date | Record | What it is |
|---|---|---|
| 2026-09-02 | [Best practices](https://github.com/sedecim-com/accounting/tree/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/investigacion/2026-09-02-mejores-practicas) | Stamping providers, AI providers, onboarding, the web board and messaging channels. |
| 2026-09-06 | [Language inventory](https://github.com/sedecim-com/accounting/tree/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/investigacion/2026-09-06-idioma) | The language of every surface of the code, and the designs behind the language rule. |
| 2026-09-06 | [Standards and engines](https://github.com/sedecim-com/accounting/tree/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/investigacion/2026-09-06-normas-y-motores) | Accounting and tax rules of Mexico and the United States, and the engine that existed for each one. |
| 2026-11-27 | [Release review](https://github.com/sedecim-com/accounting/tree/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/investigacion/2026-11-27-revision-para-la-liberacion) | Reviews of the code before version 1.0, and the text of the issues that came out of them. |

## Plans and proposals

| Date | Record | What it is |
|---|---|---|
| 2026-08-24 | [Gap-closing plan](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/plan-cierre-brechas.md) | The first work plan: 15 packages and 147 tasks. |
| 2026-08-25 | [Harness best practices](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/harness-best-practices.md) | What was worth adopting from two other agents, with its [Spanish twin](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/harness-best-practices.es.md) and its [findings as data](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/research-harness-practices.json). |
| 2026-08-25 | [Proposal for a guided setup](https://github.com/sedecim-com/accounting/tree/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs) | A design from before the guided setup was built. It is in this folder, under the name that starts with `propuesta`. |
| 2026-08-26 | [Completion plan](https://github.com/sedecim-com/accounting/blob/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/completion-plan.md) | The first scope letter: what «finished» meant. |
| 2026-09-06 | [Archived plans](https://github.com/sedecim-com/accounting/tree/e19b150ee0d974e8c508afd616c356beff5a3e0d/docs/archive/claude-artifacts) | Four HTML plans and reviews written outside the repository, with a page that says what became of each one. |

## What comes next

A new audit or a new piece of research is filed in the tree, under `auditorias` or `investigacion` in `docs/`, and has no row here while it is there. A record that leaves the tree later gets its row, with the commit where it is read.
