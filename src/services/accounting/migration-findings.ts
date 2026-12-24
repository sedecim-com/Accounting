import type { MessageParams, TranslationKey } from '../../i18n/index.js';
import type { CatalogReadFinding } from '../sat/anexo24/catalog-reader.js';

// ============================================================
// THE TEXTS OF THE ANEXO 24 MIGRATION, BY KEY (MNE-001-456, #1373)
//
// The two layers of the migration (`opening-balance.ts`, `sat-chart-import.ts`)
// write their findings and reports by key. No service reads the language
// (E4.2): the surface that prints them hands over its own `t()`.
// ============================================================

/** A text of the catalog, not yet rendered. */
export interface FindingText {
  key: TranslationKey;
  params: MessageParams;
  /** Params that are lists of texts by key, each rendered with its frame and joined with `join`. */
  lists?: Readonly<Record<string, readonly FindingText[]>>;
  /** `; ` when the text does not say. */
  join?: string;
}

/**
 * A finding of either layer. Written by key it carries the key instead of
 * prose; until a surface renders it, its message holds the key and its
 * parameters, which is language-neutral and still says everything. The
 * findings of the two file readers (`LEC-*`) are still prose.
 */
export type MigrationFinding = CatalogReadFinding & {
  /** The whole message, by key. */
  messageKey?: FindingText;
  /** A sentence by key that follows the message. */
  hintKey?: FindingText;
};

/** `t()` as the surface hands it over: the CLI's, with its own language. */
export type Translate = (key: TranslationKey, params: MessageParams) => string;

/** What a keyed text reads as before a surface renders it. */
export const unrendered: Translate = (key, params) => `${key} ${JSON.stringify(params)}`;

/** A text with its lists, in the language of `translate`. */
export function rendered(text: FindingText, translate: Translate): string {
  const lists = Object.entries(text.lists ?? {}).map(([name, items]) => [
    name,
    items.map((item) => rendered(item, translate)).join(text.join ?? '; '),
  ]);
  return translate(text.key, { ...text.params, ...(Object.fromEntries(lists) as MessageParams) });
}

/** A finding whose whole message is written by key. */
export function keyedFinding(
  rule: string,
  severity: 'bloquea' | 'aviso',
  account: string | undefined,
  key: TranslationKey,
  params: MessageParams,
  row?: number,
  lists?: FindingText['lists'],
  join?: string
): MigrationFinding {
  const messageKey: FindingText = {
    key, params, ...(lists === undefined ? {} : { lists }), ...(join === undefined ? {} : { join }),
  };
  return {
    regla: rule,
    severidad: severity,
    ...(row === undefined ? {} : { fila: row }),
    ...(account === undefined ? {} : { numCta: account }),
    mensaje: rendered(messageKey, unrendered),
    messageKey,
  };
}

/** The findings with their message in the language of `translate`; one that is prose stays as written. */
export function localizeFindings(findings: readonly MigrationFinding[], translate: Translate): MigrationFinding[] {
  return findings.map((f) => {
    const text = f.messageKey === undefined ? f.mensaje : rendered(f.messageKey, translate);
    return { ...f, mensaje: f.hintKey === undefined ? text : `${text} ${rendered(f.hintKey, translate)}` };
  });
}

/** The findings of a report, one per line under their header. They come already rendered. */
export function findingLines(findings: readonly MigrationFinding[], translate: Translate, withAccount: boolean): string[] {
  if (findings.length === 0) return [];
  return [
    `  ${translate('migration.report.findings_header', {})}`,
    ...findings.map((f) => {
      const params = {
        severity: f.severidad,
        rule: f.regla,
        row: String(f.fila ?? 'none'),
        account: withAccount && f.numCta !== undefined ? ` ${f.numCta}` : '',
        text: f.mensaje,
      };
      return `    ${translate('migration.report.finding', params)}`;
    }),
  ];
}
