import type { PolicyOption, PolicySpec } from './pending-catalog.js';
import type { JurisdictionCode } from '../jurisdiction/jurisdiction.js';

// ============================================================
// THE I18N KEYS OF THE POLICY PANEL (#152, owner decision 2026-09-26)
//
// The panel's texts are looked up by key, never by position: #238 fixed a
// prompt that mapped a typed number to the wrong option, and
// `prima_vacacional_pct = '1.00'` was stored as `'0.25'`. So an option's
// text key carries its VALUE, the persisted one, in Spanish until I23 (#166)
// renames it.
//
// A value is not always a valid key segment: `0.25` would read as two
// segments, and `America/Mexico_City` carries a slash and capitals. This is
// the ONE function that turns a value into its segment. It is not injective
// (`0.25` and `0_25` land on the same segment), so collisions are checked
// per policy by `optionSegmentCollisions`, both in the unit suite and in the
// plan criterion that walks the catalog.
// ============================================================

/** The i18n key segment of a persisted option value: lower snake case. */
export function optionKeySegment(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9_]/g, '_');
}

/**
 * The six prose fields of a `PolicySpec`, each with the segment its text
 * lives under: `policy.<textKey>.<segment>`. The segments are the ones the
 * issue fixed (#152); the field names are the spec's, which keep their
 * longer names until the readers render by key.
 */
export const POLICY_TEXT_FIELDS = [
  ['question', 'question'],
  ['impact', 'impact'],
  ['defaultRationale', 'rationale'],
  ['whyAsking', 'why'],
  ['whatIDo', 'what'],
  ['ifSkipped', 'if_skipped'],
] as const;

export type PolicyTextField = (typeof POLICY_TEXT_FIELDS)[number][1];

/**
 * `policy.<textKey>.<field>`: the key of one prose field of a policy. With a
 * jurisdiction it is the key of that field's override,
 * `policy.<textKey>.<mx|us>.<field>` (MNE-001-324).
 */
export function policyTextKey(textKey: string, field: PolicyTextField, jurisdiction?: JurisdictionCode): string {
  return jurisdiction
    ? `policy.${textKey}.${jurisdiction.toLowerCase()}.${field}`
    : `policy.${textKey}.${field}`;
}

/**
 * `policy.<textKey>.option.<segment>`: the key of one option's label. With a
 * jurisdiction, the key of an option that jurisdiction offers instead,
 * `policy.<textKey>.<mx|us>.option.<segment>` (MNE-001-325).
 */
export function policyOptionKey(textKey: string, value: string, jurisdiction?: JurisdictionCode): string {
  const scope = jurisdiction ? `${jurisdiction.toLowerCase()}.` : '';
  return `policy.${textKey}.${scope}option.${optionKeySegment(value)}`;
}

/**
 * The values of ONE policy that share a segment, as `a / b → segment`.
 * Empty when every value keeps its own key, which is what the panel needs:
 * two options under one key would print the same label for both.
 */
export function optionSegmentCollisions(values: readonly string[]): string[] {
  const bySegment = new Map<string, string[]>();
  for (const v of values) {
    const segment = optionKeySegment(v);
    bySegment.set(segment, [...(bySegment.get(segment) ?? []), v]);
  }
  return [...bySegment.entries()]
    .filter(([, vs]) => vs.length > 1)
    .map(([segment, vs]) => `${vs.join(' / ')} → ${segment}`);
}

/**
 * Looks a message up by key, already bound to a language. Built at the EDGE
 * (`panelTranslator` in src/i18n/panel-text.ts): no file under `src/services`
 * imports the language catalog, because a service can only resolve the
 * language of the PROCESS and the API negotiates it per request.
 */
export type PanelTranslate = (key: string) => string;

/** The wording of one catalog policy in one language, read by key. */
export interface SpecWording {
  question: string;
  impact: string;
  defaultRationale: string;
  whyAsking?: string;
  whatIDo?: string;
  ifSkipped?: string;
  options: PolicyOption[];
}

/**
 * The text of a catalog policy, read by key through `translate`.
 *
 * The spec's own prose stays as the English source the `en` catalog was
 * extracted from. Every reader that PAINTS a policy goes through here, so the
 * accountant reads the panel in their language while `policy_decisions`
 * (state, not wording) is never touched. An optional field the spec does not
 * carry stays absent instead of becoming a blank line.
 *
 * With a `jurisdiction`, a field that jurisdiction overrides in
 * `PolicySpec.jurisdictions` is read from the override's key, and so are the
 * options when it offers its own (MNE-001-325); every other field is the
 * universal one.
 */
export function specWording(
  spec: PolicySpec,
  translate: PanelTranslate,
  jurisdiction?: JurisdictionCode | null,
): SpecWording {
  const override = (jurisdiction && spec.jurisdictions?.[jurisdiction]) || undefined;
  const overridden = new Set<PolicyTextField>(
    POLICY_TEXT_FIELDS.filter(([field]) => override?.[field] !== undefined).map(([, segment]) => segment),
  );
  const text = (segment: PolicyTextField): string =>
    translate(policyTextKey(spec.textKey, segment, overridden.has(segment) ? jurisdiction ?? undefined : undefined));
  return {
    question: text('question'),
    impact: text('impact'),
    defaultRationale: text('rationale'),
    whyAsking: spec.whyAsking === undefined ? undefined : text('why'),
    whatIDo: spec.whatIDo === undefined ? undefined : text('what'),
    ifSkipped: spec.ifSkipped === undefined ? undefined : text('if_skipped'),
    options: (override?.options ?? spec.options).map((o) => ({
      value: o.value,
      label: translate(policyOptionKey(spec.textKey, o.value, override?.options ? jurisdiction ?? undefined : undefined)),
    })),
  };
}
