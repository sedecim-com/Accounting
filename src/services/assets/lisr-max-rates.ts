// ============================================================
// THE LISR MAXIMUM RATES AN ASSET CLASS CAN CARRY (MNE-001-887, MNE-001-1231, #1069)
//
// The fractions of LISR arts. 33, 34 and 35 that are a dated figure in
// `legal_parameters` (088, 392, 416), each under the name `asset category
// create --lisr-rate` takes. Art. 33 fr. IV, a concession, is one over its
// years and is not loaded. Which fraction fits an outlay, a good or the
// activity a machine is used in is the administrator's reading of the law, so
// it is named by a person, never inferred. This file holds no figure.
// ============================================================

export interface LisrMaxRate {
  article: 33 | 34 | 35;
  /** Its key in `legal_parameters`. */
  key: string;
  /** What the class stores as its legal basis. */
  basis: string;
}

type Fraction = readonly [name: string, fraction: string];

/** Art. 34: by kind of good. */
const ART_34: readonly Fraction[] = [
  ['historic_buildings', 'fr. I, a)'],
  ['buildings', 'fr. I, b)'],
  ['train_fuel_pumps', 'fr. II, a)'],
  ['railway_tracks', 'fr. II, b)'],
  ['rolling_stock', 'fr. II, c)'],
  ['track_machinery', 'fr. II, d)'],
  ['railway_signalling', 'fr. II, e)'],
  ['office_furniture', 'fr. III'],
  ['vessels', 'fr. IV'],
  ['crop_dusting_aircraft', 'fr. V, a)'],
  ['aircraft', 'fr. V, b)'],
  ['vehicles', 'fr. VI'],
  ['computers', 'fr. VII'],
  ['dies_and_tools', 'fr. VIII'],
  ['livestock_and_plants', 'fr. IX'],
  ['telephone_towers_and_cables', 'fr. X, a)'],
  ['telephone_radio_systems', 'fr. X, b)'],
  ['telephone_transmission', 'fr. X, c)'],
  ['telephone_switching', 'fr. X, d)'],
  ['telephone_other', 'fr. X, e)'],
  ['satellite_space_segment', 'fr. XI, a)'],
  ['satellite_ground_equipment', 'fr. XI, b)'],
  ['accessibility_adaptations', 'fr. XII'],
  ['renewable_energy', 'fr. XIII'],
  ['bicycles_and_electric_motorcycles', 'fr. XIV'],
  ['real_estate_usufruct', 'fr. XV'],
];

/** Art. 35: machinery and equipment other than those of art. 34, by the activity they are used in. */
const ART_35: readonly Fraction[] = [
  ['machinery_electricity_and_milling', 'fr. I'],
  ['machinery_primary_metal_and_tobacco', 'fr. II'],
  ['machinery_paper', 'fr. III'],
  ['machinery_metal_products_and_food', 'fr. IV'],
  ['machinery_leather_and_chemicals', 'fr. V'],
  ['machinery_electric_transport_and_oil', 'fr. VI'],
  ['machinery_textiles', 'fr. VII'],
  ['machinery_mining_and_road_transport', 'fr. VIII'],
  ['machinery_air_transport_and_broadcasting', 'fr. IX'],
  ['machinery_restaurants', 'fr. X'],
  ['machinery_construction_and_farming', 'fr. XI'],
  ['machinery_research', 'fr. XII'],
  ['machinery_computer_components', 'fr. XIII'],
  ['machinery_other', 'fr. XIV'],
];

const DEPRECIATION = 'income_tax.depreciation_max_rate.';
const byArticle = (article: 34 | 35, fractions: readonly Fraction[]): [string, LisrMaxRate][] =>
  fractions.map(([name, fraction]) => [name, { article, key: `${DEPRECIATION}${name}`, basis: `LISR art. ${article}, ${fraction}` }]);

export const LISR_MAX_RATES: ReadonlyMap<string, LisrMaxRate> = new Map<string, LisrMaxRate>([
  ['deferred_charges', {
    article: 33,
    key: 'income_tax.amortization_max_rate.deferred_charges',
    basis: 'LISR art. 33, fr. I: deferred charges',
  }],
  ['preoperative_expenses', {
    article: 33,
    key: 'income_tax.amortization_max_rate.preoperative_expenses',
    basis: 'LISR art. 33, fr. II: outlays of preoperative periods',
  }],
  ['deferred_expenses', {
    article: 33,
    key: 'income_tax.amortization_max_rate.deferred_expenses',
    basis: 'LISR art. 33, fr. III: royalties, technical assistance and other deferred expenses',
  }],
  ...byArticle(34, ART_34),
  ...byArticle(35, ART_35),
]);

/** Every name `--lisr-rate` takes, in the order of the law. */
export const LISR_RATE_NAMES: readonly string[] = [...LISR_MAX_RATES.keys()];
