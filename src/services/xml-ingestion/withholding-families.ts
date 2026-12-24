// ============================================================
// WHAT EACH PRODUCT KEY IS TO THE VAT WITHHOLDING (#1524, MNE-001-1313)
//
// LIVA art. 1o.-A fr. II names four operations a legal entity withholds VAT
// on. A CFDI says which one a concept is only through its c_ClaveProdServ, so
// the families are data: the key, or the digits a whole class shares, with the
// description the SAT gives it.
//
// SOURCE: the SAT's own workbook, sheet c_ClaveProdServ, versions
// catCFDI_V_4_20261120.xls and catCFDI_V_4_20261204.xls (omawww.sat.gob.mx,
// read on 2026-12-24). Every row was looked up in both: the description is the
// one of the key, or of the class (the prefix padded with 00), and none has an
// end date.
//
// WHAT IS LEFT OUT, because a missed key books the CFDI as declared, as before,
// while a wrong one holds a good invoice:
// - keys that join a lease with maintenance (72154101), with construction
//   (83111803) or with a fee (85161505): the key does not say which it is;
// - software licences, satellite segments and leased lines: LIVA art. 19 speaks
//   of the use of TANGIBLE goods;
// - brokers and intermediaries (80131601, 71161602, 80141706): LIVA art. 14
//   fr. IV lists the commission apart from mediation, agency and brokerage, and
//   art. 1o.-A fr. II d) withholds on the commission agent alone;
// - waste of food, of leather and hazardous waste (111417, 11141610, 11141608):
//   RMF 2026 rule 4.1.2, which defines waste for this withholding, does not name
//   them, and NOM-161-SEMARNAT-2011, the list it refers to, only has organic
//   waste of certain large generators, which the key does not tell.
// ============================================================

/** The operations of LIVA art. 1o.-A fr. II a CFDI's key can tell, with the lease of real estate apart for its ISR. */
export type KeyedOperation = 'land_freight' | 'real_estate_lease' | 'movable_lease' | 'commission' | 'scrap';

export interface ProductKeyFamily {
  operation: KeyedOperation;
  /** The key, or the leading digits its whole class shares. */
  prefix: string;
  /** The SAT's description of the key or class, verbatim. */
  satDescription: string;
}

export const PRODUCT_KEY_FAMILIES: readonly ProductKeyFamily[] = [
  // Fr. II c), RLIVA art. 3 fr. II.
  { operation: 'land_freight', prefix: '781018', satDescription: 'Transporte de carga por carretera' },
  // Fr. II a): the use of goods. LISR art. 116 withholds ISR on real estate only.
  { operation: 'real_estate_lease', prefix: '801315', satDescription: 'Alquiler y arrendamiento de propiedades o edificaciones' },
  // Fr. II a), RLIVA art. 3 fr. I c). The longest prefix wins: a trailer or a portable office is a movable good.
  { operation: 'movable_lease', prefix: '71101710', satDescription: 'Servicio de alquiler o leasing de maquinaria para minería' },
  { operation: 'movable_lease', prefix: '71121310', satDescription: 'Alquiler de armadura de urgencia bop' },
  { operation: 'movable_lease', prefix: '71121639', satDescription: 'Servicio de alquiler de tubería de perforación en el fondo del pozo' },
  { operation: 'movable_lease', prefix: '72101518', satDescription: 'Servicio de alquiler de generadores portátiles' },
  { operation: 'movable_lease', prefix: '721417', satDescription: 'Servicios de alquiler o arrendamiento de equipo y maquinaria de construcción' },
  { operation: 'movable_lease', prefix: '72154057', satDescription: 'Servicio de alquiler de tanques de almacenamiento' },
  { operation: 'movable_lease', prefix: '72154064', satDescription: 'Servicio de alquiler de equipos portátiles para iluminación' },
  { operation: 'movable_lease', prefix: '72154503', satDescription: 'Servicio de alquiler de grúas' },
  { operation: 'movable_lease', prefix: '78101605', satDescription: 'Servicio de alquiler de carrotanques de ferrocarril' },
  { operation: 'movable_lease', prefix: '78101606', satDescription: 'Servicio de alquiler de furgones de ferrocarril o carros de carga' },
  { operation: 'movable_lease', prefix: '78101805', satDescription: 'Servicio de alquiler de remolques o camiones cisterna' },
  { operation: 'movable_lease', prefix: '78111505', satDescription: 'Servicio de alquiler o arrendamiento de aeronaves de pasajeros' },
  { operation: 'movable_lease', prefix: '78111704', satDescription: 'Servicio de alquiler o leasing de embarcaciones marinas' },
  { operation: 'movable_lease', prefix: '78111808', satDescription: 'Alquiler de vehículos' },
  { operation: 'movable_lease', prefix: '78111809', satDescription: 'Leasing de vehículos sedán, cupé o camioneta' },
  { operation: 'movable_lease', prefix: '78111811', satDescription: 'Alquiler de vehículos de camión ligero y vehículos de utilidad deportiva' },
  { operation: 'movable_lease', prefix: '78111812', satDescription: 'Leasing de vehículos  de van o minivans para pasajeros' },
  { operation: 'movable_lease', prefix: '78121604', satDescription: 'Servicio de arriendo o leasing de montacargas' },
  { operation: 'movable_lease', prefix: '781419', satDescription: 'Servicios de alquiler de contenedores de transporte' },
  { operation: 'movable_lease', prefix: '80131505', satDescription: 'Servicio de arrendamiento de oficinas portátiles o modulares' },
  { operation: 'movable_lease', prefix: '80131506', satDescription: 'Servicio de arrendamiento de baños portátiles' },
  { operation: 'movable_lease', prefix: '801618', satDescription: 'Servicios de alquiler o arrendamiento de equipo de oficina' },
  { operation: 'movable_lease', prefix: '811124', satDescription: 'Servicios de alquiler o arrendamiento de hardware de computador' },
  { operation: 'movable_lease', prefix: '911018', satDescription: 'Alquiler de ropa' },
  { operation: 'movable_lease', prefix: '91111501', satDescription: 'Alquiler de uniformes' },
  { operation: 'movable_lease', prefix: '91111803', satDescription: 'Alquiler de casilleros' },
  { operation: 'movable_lease', prefix: '92121503', satDescription: 'Alquiler de perros guardianes' },
  // Fr. II d), RLIVA art. 3 fr. I b).
  { operation: 'commission', prefix: '80141628', satDescription: 'Servicio de distribuidores por comisión' },
  // Fr. II b), waste as RMF 2026 rule 4.1.2 defines it. RLIVA art. 3 does not reduce it.
  { operation: 'scrap', prefix: '11141600', satDescription: 'Desechos no metálicos y chatarra' },
  { operation: 'scrap', prefix: '11141601', satDescription: 'Desecho o desperdicio textil' },
  { operation: 'scrap', prefix: '11141602', satDescription: 'Desecho o desperdicio plástico' },
  { operation: 'scrap', prefix: '11141603', satDescription: 'Desechos de aceite' },
  { operation: 'scrap', prefix: '11141604', satDescription: 'Desechos de papel' },
  { operation: 'scrap', prefix: '11141605', satDescription: 'Desecho o desperdicios de vidrio' },
  { operation: 'scrap', prefix: '11141606', satDescription: 'Desecho o desperdicios de madera' },
  { operation: 'scrap', prefix: '11141607', satDescription: 'Desecho o desperdicios de caucho' },
  { operation: 'scrap', prefix: '111916', satDescription: 'Chatarra' },
  { operation: 'scrap', prefix: '111917', satDescription: 'Virutas' },
];

/** The operation a product key names, by its longest matching family; null when none does. */
export function keyedOperationOf(productKey: string): KeyedOperation | null {
  let found: ProductKeyFamily | null = null;
  for (const family of PRODUCT_KEY_FAMILIES) {
    if (productKey.startsWith(family.prefix) && family.prefix.length > (found?.prefix.length ?? 0)) found = family;
  }
  return found?.operation ?? null;
}

/**
 * Whether the key is a service: segments 70 to 94 of the catalogue. The rest are goods, land and
 * buildings (95), or 01010101, the key of what the catalogue does not have, which says nothing.
 */
export function isServiceKey(productKey: string): boolean {
  const segment = productKey.slice(0, 2);
  return segment >= '70' && segment <= '94';
}
