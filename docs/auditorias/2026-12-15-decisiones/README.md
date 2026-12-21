# Decision review against the norm — 15 Dec 2026

The owner asked, on 12 Dec 2026, for every decision the system takes to be compared with the regulations, standards and best accounting practice. Where the norm leaves room to choose, the choice was to become configurable, and each chapter was to get a wizard to calibrate it.

On 15 Dec 2026 the owner added a rule: **those choices belong to the administrator who configures the system for each entity** (a role with `settings:manage`), not to the people who build the product. See the amendment to [ADR-0006](../../adr/0006-configurable-options-best-practice-default.md) and #1485.

## Method

1. **Sources.** Every decision the repository records was gathered: panel keys, legal parameters, the backlog's acceptances, ADRs, issue and PR decisions, and the agent manuals. Each was mapped to one of 18 chapters.
2. **Inventory.** For each chapter, the code on `develop` was read. Every decision the system takes was recorded with its mechanism (panel key, legal parameter, entity setting, CLI flag, process rule, hard-coded) and the file and line where it lives.
3. **Comparison with the norm.** Each decision was compared with the text of the law as published: LISR, LIVA, LIEPS, CFF, LFT, LSS, LINFONAVIT, Código de Comercio, LGSM, LIF 2026, RLISR, RLIVA, RCFF, RLSS, the RMF and SAT guides, and IRS publications. The law texts were the Cámara de Diputados and DOF publications in force on 13 Nov 2026.
4. **Adversarial verification.** A second reader tried to refute each finding. Of 1,203 actionable findings, 1,011 were confirmed, 181 amended and 11 refuted.
5. **Triage.** Duplicates were merged. Each finding was checked against the backlog (`docs/backlog/PRD-001.json`) and open issues and PRs, and checked again on `develop`. A release was set: **1.0** only when today's behaviour gives a wrong figure, posting or filing.

## Results

- 1685 decisions recorded.
- Status:
  - 323 comply;
  - 327 are sound systems choices;
  - 49 are configurable as they should be;
  - 405 deviate from the norm;
  - 163 are configurable but miss an option or a sound default;
  - 137 are fixed where the norm leaves a choice;
  - the rest are parameters, documentation or unverifiable.
- Actions (refuted findings excluded):
  - 460 fixes;
  - 104 new panel keys and 110 amended keys;
  - 18 entity settings;
  - 55 legal-parameter changes;
  - 180 documentation items;
  - 35 questions. Under the owner's rule of 15 Dec, those became administrator settings, system decisions, or scope questions for the owner.

| Chapter | Decisions | Fixes | Settings (new / amended keys, entity settings) | 1.0 issue | Wizard basis (1.1) |
|---|---:|---:|---:|---|---|
| Entity, jurisdiction, reporting framework and chart of accounts | 95 | 29 | 10 | #1503 | #1520 |
| Foreign currency: rates, conversion and revaluation | 62 | 20 | 7 | #1506 | #1523 |
| Receivables, revenue and issued CFDI | 99 | 27 | 15 | #1513 | #1531 |
| Payables, expenses and received CFDI | 97 | 32 | 13 | #1511 | #1528 |
| Payments, collections, advances and the payment complement (REP) | 107 | 29 | 14 | #1512 | #1529 |
| Banks, statements and reconciliation | 100 | 20 | 12 | #1501 | #1518 |
| VAT (cash basis), IEPS and the DIOT | 99 | 27 | 16 | #1516 | #1534 |
| Income tax, withholdings on third parties and deductibility | 93 | 32 | 8 | #1507 | #1524 |
| Mexican payroll: ISR, employment subsidy, IMSS, INFONAVIT, ISN and settlements | 125 | 39 | 23 | #1509 | #1526 |
| Employee benefits and payroll accruals | 71 | 24 | 9 | #1502 | #1519 |
| United States payroll, information returns and US tax | 155 | 51 | 11 | #1515 | #1533 |
| Fixed assets, depreciation, prepayments and deferred revenue | 88 | 29 | 8 | #1505 | #1522 |
| Inventory and cost of sales | 40 | 12 | 10 | #1508 | #1525 |
| Period close, year end and closed periods | 82 | 12 | 24 | — | #1530 |
| Financial statements and reports | 65 | 23 | 5 | #1504 | #1521 |
| SAT electronic accounting (Anexo 24), CFDI census and e.firma | 102 | 14 | 14 | #1514 | #1532 |
| Migration and opening balances | 78 | 20 | 15 | #1510 | #1527 |
| The agent, human review and internal controls | 127 | 20 | 18 | #1500 | #1517 |

## Files

- `decisiones.json`: one row per decision, with these fields:
  - id, chapter, title and mechanism, plus the panel key if any;
  - the status against the norm and the action;
  - the verification verdict and the norm references;
  - the release, the task or PR that already covers it, and the issue that carries it.

## How to use it

- **Builders:** a fix is built from its issue, one item per PR.
- **Wizard slices (#1485):** each slice takes its chapter's 1.1 issue as its normative basis.
- **New panel keys:** each one follows ADR-0006 as amended. It has a conservative default whose rationale cites the norm, and the entity's administrator answers it.
