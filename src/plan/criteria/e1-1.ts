import * as path from 'node:path';
import {
  codigoDe,
  type Criterio,
  crudoDe,
  dondeAparece,
  existe,
  falla,
  fuentes,
  noEvaluable,
  ok,
  RAIZ,
  sinComentarios,
  spanishJurisdictionPaths,
} from './shared.js';

// ============================================================
// THE E1.1 CRITERIA
//
// Moved verbatim from `src/plan/criterios.ts` (#294), in the board's order.
// The index concatenates the packages back into `CRITERIOS`.
// ============================================================
export const E1_1: Criterio[] = [
  {
    paquete: 'E1.1',
    id: 'law-is-read-by-date-and-fails-closed',
    enunciado: 'La ley se lee por la fecha del hecho, y sin vigencia falla en vez de devolver cero',
    evaluar: () => {
      // POR QUÉ NACE (J0.2, issue #123). La ley vivía quemada en el código o en
      // `tax_parameters`, que la guarda POR AÑO aunque la UMA cambie el 1 de
      // febrero. Y donde faltaba la fila, el sistema no se detenía: el IMSS
      // dejaba las tasas en CERO y el INFONAVIT aplicaba un 5 % quemado. Una
      // cifra inventada que cuadra es peor que un error, porque nadie la busca.
      //
      // Este criterio vigila las tres propiedades que hacen que la tabla no
      // nazca huérfana ni mienta: que se lea por FECHA, que falle CERRADO, y
      // que la columna del panel tenga quien la lea.
      const lector = codigoDe('src/services/jurisdiction/legal-parameters.ts');
      const panel = codigoDe('src/services/policy/policy-service.ts');

      // (a) POR LA FECHA DEL HECHO. Un recálculo de mayo tiene que leer la ley
      // de mayo. Sin `effective_from <= fecha` ordenado descendente, la lectura
      // devolvería la más reciente y reexpediría el pasado con la ley de hoy.
      if (!/AND effective_from <= \$3::date/.test(lector) || !/ORDER BY[^;]*effective_from DESC/i.test(lector)) {
        return falla(
          'el lector de la ley no elige por fecha del hecho: o no compara effective_from, o no toma la ' +
            'más reciente que la precede'
        );
      }

      // (b) FALLA CERRADO. Es el corazón del tramo: sin vigencia, LANZA.
      if (!/'never_loaded',/.test(lector) || !/if \(row === null\) \{/.test(lector)) {
        return falla(
          'el lector no lanza cuando no hay vigencia: si devuelve cero o un valor por omisión, repite el ' +
            'defecto del IMSS en cero que J0 viene a cerrar'
        );
      }

      // (c) LA COLUMNA TIENE LECTOR. Una columna que nadie selecciona es
      // capacidad huérfana, y `doctor` la acusa.
      if (!/jurisdiction/.test(panel)) {
        return falla('policy_decisions.jurisdiction no tiene lector en el servicio de políticas: nace muerta');
      }

      return ok(
        'la ley se lee por la fecha del hecho, falla cerrado sin vigencia, y la jurisdicción del panel ' +
          'tiene quien la lea'
      );
    },
    mutantes: [
      {
        archivo: 'src/services/jurisdiction/legal-parameters.ts',
        de: "        'never_loaded',",
        a: "        'ninguno', // el hueco deja de nombrarse",
        porque:
          'el lector deja de fallar cerrado: una clave sin vigencia pasaría a devolver un hueco en vez de ' +
          'detener el cálculo, que es exactamente cómo el IMSS acabó cotizando en cero',
      },
      {
        archivo: 'src/services/jurisdiction/legal-parameters.ts',
        de: 'AND effective_from <= $3::date',
        a: 'AND effective_from >= $3::date',
        porque:
          'invierte la fecha: la lectura devolvería la PRIMERA vigencia posterior al hecho en vez de la que ' +
          'regía, y un recálculo de mayo se haría con la ley que entró en junio',
      },
    ],
  },

  // ---- E1.1 · Roles de cuenta ----

  {
    paquete: 'E1.1',
    // La identidad la exige I0, que entró en main mientras este tramo
    // esperaba revisión: sin `id`, el piso no puede protegerlo y traducir su
    // enunciado lo daría de baja sin tocar el instrumento.
    id: 'single-jurisdiction-switch',
    enunciado:
      'La jurisdicción de una entidad se contesta en un solo sitio, y en SQL dice lo mismo que en TypeScript',
    evaluar: () => {
      // POR QUÉ NACE (J0.1, issue #123, docs/jurisdicciones.md §3.1).
      //
      // «¿Esta entidad lleva contabilidad mexicana?» tenía una respuesta
      // canónica y CUATRO copias que no la usaban. No difieren en el estilo:
      // difieren en la RESPUESTA. Con el país en minúsculas, o con un tercer
      // país, la entidad entraba en el estrato fiscal mexicano para el
      // sembrador y quedaba fuera para el censo de IVA y para el doctor. Es la
      // peor clase de convención: la que parece una y son varias.
      //
      // Y la mitad de SQL pesa tanto como la de TypeScript. El censo de IVA
      // PPD alimenta a `reclasificar`, que ESCRIBE asientos: si el predicado se
      // muda a JavaScript, la consulta se trae filas de más y la frontera sale
      // del SQL, que es donde este proyecto la exige.
      const p = 'src/services/jurisdiction/jurisdiction.ts';
      if (!existe(p)) {
        return falla('no hay conmutador de jurisdicción: la pregunta vuelve a contestarse en cada sitio');
      }
      const j = codigoDe(p);
      // Los DOS campos, anclados en su declaración y no en su nombre suelto:
      // `books` aparece también como variable local tres líneas más abajo, y
      // con el ancla floja un mutante que renombrara el campo de la interfaz
      // seguía encontrando la palabra y sobrevivía. Medir presencia donde hay
      // gemelos textuales es exactamente lo que este arnés castiga.
      if (!/^\s*fiscal: JurisdictionCode;$/m.test(j) || !/^\s*books: AccountingStandard;$/m.test(j)) {
        return falla(
          'el conmutador volvió a colapsar las dos preguntas: qué autoridad fiscal gobierna a la ' +
            'entidad y bajo qué norma lleva los libros no son la misma, y una filial extranjera con ' +
            'libros en NIF necesita las dos por separado'
        );
      }
      if (!/export function sqlKeepsMexicanBooks/.test(j)) {
        return falla(
          'el conmutador no publica su gemelo en SQL: la próxima consulta que acote por jurisdicción ' +
            'lo escribirá a mano, que es exactamente como nacieron las cuatro copias'
        );
      }
      const copias = dondeAparece(
        /(incorporation_country|accounting_standard)\s*(===|!==|==|=)\s*'/,
        ['src'],
        true
      ).filter((f) => !f.includes(path.join('services', 'jurisdiction')));
      return copias.length === 0
        ? ok('un solo conmutador, con su gemelo en SQL, y ninguna copia que compare la columna a mano')
        : falla(
            `${copias.length} archivo(s) vuelven a comparar la columna a mano: ${copias.join(', ')}`
          );
    },
    mutantes: [
      {
        archivo: 'src/services/accounting/iva-ppd-reclass.ts',
        de: "${sqlKeepsMexicanBooks('le')}",
        a: "le.incorporation_country = 'MX'",
        porque:
          'la copia inline renace dentro del SQL del censo, con el borde al revés: el mes de una ' +
          'entidad con el país en minúsculas deja de reclasificarse y nadie lo dice',
      },
      {
        archivo: 'src/ai/doctor-service.ts',
        de: "${sqlKeepsMexicanBooks('e')}",
        a: "e.incorporation_country = 'MX'",
        porque:
          'el doctor vuelve a preguntar por el país a secas y deja de revisar los roles de IVA que el ' +
          'sembrador sí creó: el diagnóstico deja de comprobar lo que la semilla hizo',
      },
      {
        archivo: 'src/services/jurisdiction/jurisdiction.ts',
        de: 'books: AccountingStandard;',
        a: 'booksNobodyReads: AccountingStandard;',
        porque:
          'el conmutador vuelve a ser un booleano con otro nombre: sin `books` no hay forma de decir ' +
          'que una filial de Delaware lleva libros en NIF, que es la mitad que el booleano colapsaba',
      },
    ],
  },
  {
    paquete: 'E1.1',
    id: 'fiscal-year-start-has-reader',
    enunciado:
      "An entity's fiscal year starts in the month it declares, and a Mexican entity is held to January (CFF art. 11) at the door and in the calendar (J0.6, #123, MNE-001-330)",
    evaluar: () => {
      // WHY IT EXISTS (J0.6, docs/jurisdicciones.md §3.6). The column
      // `legal_entities.fiscal_year_start_month` existed since 001 with no
      // writer and no reader: every year was January to December, whatever
      // the entity was. A US entity may keep a fiscal year (IRC §441); a
      // Mexican one may not (CFF art. 11). Three places carry that: the
      // calendar reads the month, the door writes it, and the package of each
      // fiscal authority says whether the month is the law's.
      const calendar = codigoDe('src/services/accounting/fiscal-calendar-service.ts');
      const door = codigoDe('src/services/entity/entity-service.ts');
      const pkg = codigoDe('src/services/jurisdiction/jurisdiction.ts');
      if (
        !/le\.fiscal_year_start_month/.test(calendar) ||
        !/fiscalYearStartMonth\(fiscal, entity\.fiscal_year_start_month\)/.test(calendar)
      ) {
        return falla(
          'ensureFiscalYear does not read fiscal_year_start_month: every year is January to December again, ' +
            'and a US entity whose year starts in July gets a calendar year'
        );
      }
      if (!/fiscal_year_start_month, tax_regime/.test(door) || !/minimumWageZone, fiscalYearStart, taxRegime/.test(door)) {
        return falla('the entity door does not write the month it was given: the column keeps its default of January');
      }
      if (!/fixedStart: Object\.freeze\(\{ month: 1, law: 'CFF art\. 11' \}\)/.test(pkg)) {
        return falla('the Mexican package does not fix January: a Mexican entity starting in July is accepted against CFF art. 11');
      }
      return ok('the calendar reads the month, the door writes it, and the Mexican package fixes January (CFF art. 11)');
    },
    mutantes: [
      {
        archivo: 'src/services/accounting/fiscal-calendar-service.ts',
        de: 'fiscalYearStartMonth(fiscal, entity.fiscal_year_start_month)',
        a: 'fiscalYearStartMonth(fiscal, 1)',
        porque:
          'the calendar stops reading the column: a US entity whose year starts in July gets January to December',
      },
      {
        archivo: 'src/services/entity/entity-service.ts',
        de: 'minimumWageZone, fiscalYearStart, taxRegime, taxPostalCode,',
        a: 'minimumWageZone, 1, taxRegime, taxPostalCode,',
        porque: 'the door accepts --fiscal-year-start 7 and writes January: the month is lost when the entity is born',
      },
      {
        archivo: 'src/services/jurisdiction/jurisdiction.ts',
        de: "fixedStart: Object.freeze({ month: 1, law: 'CFF art. 11' })",
        a: 'fixedStart: null',
        porque: 'Mexico stops fixing January: a Mexican entity starting in July is created against CFF art. 11',
      },
    ],
  },
  {
    paquete: 'E1.1',
    id: 'us-fiscal-stratum-seeded',
    enunciado:
      'A US entity is seeded with its own fiscal stratum (sales tax payable, federal and state income tax payable, the income-tax expense in `tax`, no IVA), and a Mexican one with the Mexican chart unchanged (J0.5, #123, MNE-001-329)',
    evaluar: () => {
      // WHY IT EXISTS (J0.5, docs/jurisdicciones.md §3.5). Every non-Mexican
      // entity was seeded with the same neutral stratum: a US company had no
      // account for its income tax. Three places carry the fix: the chart
      // chooses by jurisdiction, the US stratum holds the accounts, and the
      // door hands the chart the entity's jurisdiction instead of a boolean.
      const chart = codigoDe('src/services/accounting/chart-seed.ts');
      const door = codigoDe('src/services/accounting/entity-accounting.ts');
      const stratum = /export const US_FISCAL_STRATUM\b[^=]*=\s*\[([\s\S]*?)\n\];/.exec(chart)?.[1] ?? '';
      if (!/case 'MX': return BASE_CHART_MX;/.test(chart) || !/case 'US': return \[[^\]]*\bUS_FISCAL_STRATUM\b/.test(chart)) {
        return falla('catalogoBasePara does not give each jurisdiction its stratum: a US entity is seeded neutral, or a Mexican one loses its chart');
      }
      const missing = [
        /code: '2131', name: '[^']+', type: 'liability'/,
        /code: '2132', name: '[^']+', type: 'liability'/,
        /code: '6420', name: '[^']+', type: 'expense', sub: '[^']+', fs: 'tax'/,
      ].filter((re) => !re.test(stratum));
      if (missing.length > 0 || /IVA/.test(stratum)) {
        return falla('US_FISCAL_STRATUM lacks the income-tax payables or the `tax` expense, or names an IVA account');
      }
      if (!/ensureBaseChart\(client, entityId, createdBy, jurisdiction\)/.test(door)) {
        return falla('ensureEntityAccounting does not hand the chart the jurisdiction: every entity is seeded Mexican');
      }
      return ok('the chart chooses by jurisdiction, the US stratum has 2131, 2132 and 6420 (`tax`), and the door passes the jurisdiction');
    },
    mutantes: [
      {
        archivo: 'src/services/accounting/chart-seed.ts',
        de: "case 'US': return [...CATALOGO_UNIVERSAL, ...US_FISCAL_STRATUM, ...US_PURCHASE_TAX_UNTIL_988];",
        a: "case 'US': return [...CATALOGO_UNIVERSAL, ...ESTRATO_FISCAL_NEUTRO];",
        porque: 'a US entity is seeded neutral again: no account for its federal or state income tax',
      },
      {
        archivo: 'src/services/accounting/chart-seed.ts',
        de: "name: 'Income Tax Expense', type: 'expense', sub: 'other_expense', fs: 'tax'",
        a: "name: 'Income Tax Expense', type: 'expense', sub: 'other_expense', fs: 'operating_expenses'",
        porque: 'the income tax is shown as an operating expense: no statement can show the result before tax',
      },
      {
        archivo: 'src/services/accounting/entity-accounting.ts',
        de: 'ensureBaseChart(client, entityId, createdBy, jurisdiction)',
        a: 'ensureBaseChart(client, entityId, createdBy)',
        porque: 'the door stops passing the jurisdiction: a US entity is born with IVA, ISR and a peso bank account',
      },
    ],
  },
  {
    paquete: 'E1.1',
    id: 'jurisdiction-module-born-english',
    // I5 (issue #147). J0.1 se renombró al inglés EN SU PROPIA RAMA antes de
    // fusionar, a petición del revisor (WIT-140-01), y ése fue el punto: el
    // módulo tenía diez consumidores y CERO criterios por ruta, así que
    // renombrarlo antes costó S y después habría entrado a la línea base y
    // costado un tramo entero de I14.
    //
    // Lo que queda de aquel tramo es esto: la guarda de que no vuelva. Un
    // renombrado sin criterio es una decisión que dura hasta el primer
    // `git revert` o el primer archivo nuevo que copie el nombre de al lado.
    //
    // TRES AFIRMACIONES, y la tercera es la que hace que el tramo valga:
    // entrar sin deuda es distinto de entrar traducido. Un módulo puede estar
    // en inglés y aun así pesar en un carril; si pesa, el trinquete lo protege
    // y renombrarlo deja de ser gratis.
    enunciado:
      'El módulo de la jurisdicción no conserva un nombre español, ni pesa en un carril exigido del idioma',
    evaluar: () => {
      // 1 · LOS NOMBRES VIEJOS, TODOS. No sólo `esContabilidadMexicana`, que
      // es el que la issue nombra: los siete exportados y el directorio. Un
      // criterio que vigila uno de siete deja seis puertas abiertas, y el
      // `git revert` que las abriría las abre todas a la vez.
      const OLD_NAMES = [
        'jurisdiccionDe',
        'CodigoJurisdiccion',
        'NormaContable',
        'EntidadConJurisdiccion',
        'esContabilidadMexicana',
        'sqlEsContabilidadMexicana',
        // `Jurisdiccion` va al final y con frontera de palabra: es subcadena de
        // los dos anteriores, y sin `\b` se contaría tres veces cada aparición.
        'Jurisdiccion',
      ];
      const revived: string[] = [];
      for (const name of OLD_NAMES) {
        const hits = dondeAparece(new RegExp(`\\b${name}\\b`), ['src'], true);
        if (hits.length) revived.push(`${name} (${hits.length} archivo(s): ${hits[0]})`);
      }

      // 2 · NI EL DIRECTORIO. El renombrado de la carpeta es la mitad que un
      // codemod de identificadores no hace, y la que rompe diez imports.
      const oldFolder = spanishJurisdictionPaths(RAIZ);

      // 3 · NO ENTRY IN A REQUIRED LANE.
      //
      // «No entry» alone would be false, and would turn this criterion red over
      // something the epic blesses: the module DOES have Spanish comment lines
      // (176 in jurisdiction.ts when I5 merged). Comments are I20's tranche
      // (#162), not I5's. What I5 promises is that the module weighs nothing
      // where names are judged: identifiers, file names, plan anchors.
      //
      // So two kinds of lane are exempt. An informational lane is read from
      // where it is declared, so that adding or removing one cannot leave this
      // criterion lying. The comment lane stopped being informational with
      // MNE-001-187, which made it a per-file ratchet; it stays exempt BY NAME,
      // with its reason, and only while a lane file still declares it, so a
      // renamed lane cannot leave an exemption that exempts nothing.
      const NOT_I5: Record<string, string> = {
        'src-spanish-comment-lines':
          'comments are I20 (#162): the per-file ratchet keeps them from rising, and translating them is not I5',
      };
      const declared = new Set<string>();
      const exempt = new Set<string>();
      for (const file of ['scripts/language/lanes/docs.ts', 'scripts/language/lanes/code.ts', 'scripts/language/lanes/plan.ts']) {
        if (!existe(file)) continue;
        const text = crudoDe(file);
        for (const m of text.matchAll(/\bid:\s*'([^']+)'/g)) declared.add(m[1]);
        for (const m of text.matchAll(/informational:\s*true/g)) {
          const before = text.slice(0, m.index ?? 0);
          const id = [...before.matchAll(/\bid:\s*'([^']+)'/g)].pop();
          if (id) exempt.add(id[1]);
        }
      }
      for (const lane of Object.keys(NOT_I5)) {
        if (!declared.has(lane)) {
          return noEvaluable(
            `the exemption names «${lane}», which no lane file declares: without it this criterion ` +
              'would require zero Spanish comments in the jurisdiction module, which is I20 and not I5'
          );
        }
        exempt.add(lane);
      }

      const rel = 'docs/language-baseline.json';
      if (!existe(rel)) return noEvaluable(`no existe ${rel}: el metro de I2 todavía no está en este árbol`);
      let baseline: { perFile?: Record<string, Record<string, number>> };
      try {
        baseline = JSON.parse(crudoDe(rel)) as typeof baseline;
      } catch {
        return falla(`${rel} no es JSON válido`);
      }
      // EXIGIR EL DESGLOSE ANTES DE AFIRMAR NADA SOBRE ÉL. Sin esto, una línea
      // base sin `perFile` —o con el desglose vacío— hacía que la tercera
      // afirmación pasara MIDIENDO CERO ARCHIVOS y el criterio cantara
      // victoria. Es «el cero que parece una victoria» que el propio metro
      // tiene escrito en scripts/language/lanes/plan.ts, y lo encontré
      // atacando este criterio con el desglose vaciado a mano.
      const breakdown = baseline.perFile ?? {};
      if (Object.keys(breakdown).length < 5) {
        return noEvaluable(
          `${rel} trae ${Object.keys(breakdown).length} carril(es) con breakdown por archivo: ` +
            'sin él la tercera afirmación pasaría sin mirar un solo archivo'
        );
      }
      const weighs: string[] = [];
      for (const [lane, perFile] of Object.entries(breakdown)) {
        if (exempt.has(lane)) continue;
        for (const [file, n] of Object.entries(perFile)) {
          // LAS DOS GRAFÍAS. `jurisdicci?on` casa «jurisdiccion» y NO casa
          // «jurisdiction»: le falta la `t`. Lo cazó el arnés de mutación en
          // la primera corrida —el mutante que mete el módulo en un carril
          // exigido sobrevivía— y es el error exacto que este criterio existe
          // para impedir: vigilar sólo el nombre viejo y quedarse ciego ante
          // el nuevo, que es el que hoy puede coger deuda.
          if (/(^|\/)jurisdic(?:c?ion|tion)(\/|$|\.)/i.test(file) && n > 0) {
            weighs.push(`${lane} · ${file} = ${n}`);
          }
        }
      }

      const problems: string[] = [];
      if (revived.length) {
        problems.push(
          `${revived.length} nombre(s) español(es) de vuelta en src/: ${revived.slice(0, 3).join(', ')}`
        );
      }
      if (oldFolder.length) {
        problems.push(`la carpeta \`jurisdiccion\` reapareció en ${oldFolder.length} ruta(s) de src/`);
      }
      if (weighs.length) {
        problems.push(
          `el módulo pesa en ${weighs.length} carril(es) EXIGIDO(s) (${weighs.slice(0, 2).join(' · ')}): ` +
            'dejó de entrar sin deuda, y renombrarlo ya no es gratis'
        );
      }
      if (problems.length) return falla(problems.join(' · '));

      return ok(
        `los ${OLD_NAMES.length} nombres viejos y la carpeta siguen en cero, y el módulo no pesa en ` +
          `ninguno de los carriles exigidos (exempt: ${[...exempt].map((l) => `${l}, ${NOT_I5[l] ?? 'informational'}`).join('; ')})`
      );
    },
    mutantes: [
      {
        archivo: 'src/services/jurisdiction/jurisdiction.ts',
        de: 'export function keepsMexicanBooks(',
        a: 'export function esContabilidadMexicana(',
        porque:
          'el revert del renombrado: vuelve el nombre que la issue nombra, y con él los otros seis por el mismo camino',
      },
      {
        archivo: 'docs/language-baseline.json',
        de: '"src/ai/agent-events.ts": 4',
        a: '"src/services/jurisdiction/jurisdiction.ts": 4',
        porque:
          'el módulo entra a la línea base de un carril EXIGIDO: sigue en inglés y ya no es gratis renombrarlo',
      },
    ],
  },
  {
    paquete: 'E1.1',
    id: 'entity-creation-seeds-accounting',
    enunciado: 'Toda ruta de alta de entidad siembra los roles, no sólo el asistente',
    evaluar: () => {
      if (!existe('src/services/entity/entity-service.ts')) {
        return falla('crear una entidad sigue siendo privado del asistente init');
      }
      const s = codigoDe('src/services/entity/entity-service.ts');
      return /ensureEntityAccounting/.test(s)
        ? ok('el servicio de alta siembra catálogo y roles')
        : falla('entity-service no siembra la contabilidad de la entidad');
    },
  },
  {
    paquete: 'E1.1',
    id: 'iva-accounts-seeded-mexican-entities',
    enunciado:
      'Las cuatro cuentas de IVA se siembran en toda entidad MEXICANA, también sobre catálogo importado',
    mutantes: [
      {
        archivo: 'src/services/xml-ingestion/account-roles-seed.ts',
        de: "code: '1135', name: 'IVA Pendiente de Acreditar'",
        a: "code: '1136', name: 'IVA Pendiente de Acreditar'",
        porque:
          'el IVA de una factura PPD se queda sin cuenta donde esperar al pago; el mutante ' +
          'renumera en vez de borrar porque borrar el renglón entero también movería otras ' +
          'anclas, y un espejo debe fallar por la razón que dice',
      },
    ],
    evaluar: async () => {
      // El enunciado decía «siempre» y se volvió falso el día que la siembra
      // empezó a ramificar por país: una entidad estadounidense ya no recibe
      // cuentas de IVA, y debe ser así. Pero el criterio no se relaja, se
      // AFINA — lo que protegía sigue protegido y ahora además se comprueba
      // que la ramificación no se lleve por delante el caso mexicano, que es
      // el 100% de los clientes de este producto.
      const s = codigoDe('src/services/xml-ingestion/account-roles-seed.ts');
      const faltan = ['1130', '1135', '2120', '2125'].filter(
        (c) => !new RegExp(`code:\\s*'${c}'`).test(s)
      );
      if (faltan.length > 0) {
        return falla(
          `no se siembran: ${faltan.join(', ')} — una entidad onboardeada revienta con MISSING_ROLE_ACCOUNT`
        );
      }
      // Y que sigan llegando a una entidad mexicana pese al filtro por país.
      // Sin esto, marcar los cuatro códigos como fiscales-mexicanos-y-fuera
      // dejaría el criterio en verde con las cuentas fuera del catálogo.
      const { cuentasRequeridasPara } = await import(
        '../../services/xml-ingestion/account-roles-seed.js'
      );
      const mexicanas = new Set(cuentasRequeridasPara(true).map((a) => a.code));
      const perdidas = ['1130', '1135', '2120', '2125'].filter((c) => !mexicanas.has(c));
      return perdidas.length === 0
        ? ok('1130, 1135, 2120 y 2125 declaradas y entregadas a toda entidad mexicana')
        : falla(
            `${perdidas.join(', ')} están declaradas pero el filtro por país no se las entrega ` +
              'a una entidad mexicana: el IVA dejaría de acreditarse'
          );
    },
  },

  {
    paquete: 'E1.1',
    id: 'posting-roles-point-to-leaf-accounts',
    enunciado: 'Ningún rol de posteo sembrado apunta a una cuenta con hijas',
    mutantes: [
      {
        archivo: 'src/services/xml-ingestion/account-roles-seed.ts',
        de: "  banco: '1111',",
        a: "  banco: '1110',",
        porque:
          'the defect of #324: every collection and payment posted to 1110 «Caja y Bancos», the ' +
          'parent of the bank accounts, so the parent carried a balance of its own',
      },
      {
        archivo: 'src/services/xml-ingestion/account-roles-seed.ts',
        de: "  banco: '1115',",
        a: "  banco: '1110',",
        porque:
          'the same defect on the non-Mexican chart, which has its own bank leaf: a check that ' +
          'only read ROLE_MAP would bless it',
      },
      {
        archivo: 'src/services/xml-ingestion/account-roles-seed.ts',
        de: "NON_POSTING_ROLES: readonly AccountRole[] = ['efectivo'];",
        a: "NON_POSTING_ROLES: readonly AccountRole[] = ['efectivo', 'banco'];",
        porque:
          'the exemption turned into a way around the rule: `banco` is where money lands, and ' +
          'declaring it non-posting would let it sit on any parent without a word',
      },
    ],
    evaluar: () => {
      // BAN-1 (#324). A role is where AUTOMATIC posting lands, and nobody
      // looks at the account it picks. When that account has children the
      // parent ends up with a balance of its own on top of the sum of its
      // children, and every roll-up of the trial balance counts it twice
      // (#323, #100). Read from the source, not from the imported module, so
      // the in-memory mirrors above can reach it.
      const seed = codigoDe('src/services/xml-ingestion/account-roles-seed.ts');
      const parents = new Set(
        [...codigoDe('src/services/accounting/chart-seed.ts').matchAll(/parent:\s*'(\d+)'/g)].map(
          (m) => m[1]
        )
      );
      const pairsOf = (src: string, names: string[]): Array<[string, string, string]> =>
        names.flatMap((name) => {
          const block = new RegExp(`const ${name}\\b[^=]*=\\s*\\{([\\s\\S]*?)\\n\\};`).exec(src);
          return block
            ? [...block[1].matchAll(/^\s*(\w+):\s*'(\d+)'/gm)].map(
                (m): [string, string, string] => [name, m[1], m[2]]
              )
            : [];
        });
      const roles = pairsOf(seed, ['ROLE_MAP', 'ROLES_NEUTROS']);
      const buckets = pairsOf(codigoDe('src/services/payroll/common/payroll-account-mapping-seed.ts'), [
        'MX_BUCKET_MAP',
        'US_BUCKET_MAP',
      ]);
      // FAILS CLOSED: if a map changes shape the check has nothing to read
      // and would stay green over any mapping at all.
      if (parents.size === 0 || !roles.some(([, role]) => role === 'banco') || buckets.length === 0) {
        return falla(
          'no se pudieron leer el catálogo base, los roles o los buckets de nómina: el chequeo ' +
            'se quedaría sin nada que medir'
        );
      }

      // A role that only NAMES an account to read (`efectivo`, the anchor of
      // cash) may sit on a parent. The exemption is earned, not declared: a
      // role on that list that a CFDI case or a posting path uses is a
      // posting role in disguise.
      const declared = /NON_POSTING_ROLES\b[^=]*=\s*\[([^\]]*)\]/.exec(seed);
      const nonPosting = new Set(declared ? [...declared[1].matchAll(/'(\w+)'/g)].map((m) => m[1]) : []);
      const taxonomy = codigoDe('src/services/xml-ingestion/cfdi-taxonomy.ts');
      const disguised = [...nonPosting].filter(
        (role) =>
          new RegExp(`role:\\s*'${role}'`).test(taxonomy) ||
          dondeAparece(
            new RegExp(`(requireRole|roleAccounts|accountsOf)\\([^)]*'${role}'`),
            ['src/services'],
            true
          ).length > 0
      );
      if (disguised.length > 0) {
        return falla(
          `${disguised.join(', ')} figura como rol que no postea, y hay un caso del CFDI o un camino ` +
            'de posteo que lo usa: la excepción de la regla de las hojas no se puede ganar así'
        );
      }

      // NOTE: `gasto` and `impuestos_locales_gasto` land on 6100 «Gastos de
      // Administración», which is also a parent (of 6110, 6120, ...). #324
      // settles the bank role only; which leaf the generic expense uses is
      // another task (owner's decision on #324, 2026-09-28). They are named
      // here so they stay visible, and each one must still be true: once one
      // is fixed, its line has to go.
      const tolerated = new Map([
        ['gasto', '6100'],
        ['impuestos_locales_gasto', '6100'],
      ]);
      const stale = [...tolerated].filter(
        ([role, code]) => !roles.some(([map, r, c]) => map === 'ROLE_MAP' && r === role && c === code)
      );
      if (stale.length > 0) {
        return falla(
          `la excepción ${stale.map(([r, c]) => `${r} → ${c}`).join(', ')} ya no es cierta: quítala del criterio`
        );
      }
      const onParent = [...roles, ...buckets].filter(
        ([, role, code]) => parents.has(code) && !nonPosting.has(role) && tolerated.get(role) !== code
      );
      return onParent.length === 0
        ? ok(
            `${roles.length} roles y ${buckets.length} buckets de nómina postean en cuentas sin hijas ` +
              `(banco en ${roles.filter(([, r]) => r === 'banco').map(([, , c]) => c).join('/')}; ` +
              `sin postear: ${[...nonPosting].join(', ')}); ` +
              `pendiente: ${[...tolerated].map(([r, c]) => `${r} → ${c}`).join(', ')}`
          )
        : falla(
            `posteo sobre una cuenta con hijas: ${onParent.map(([m, r, c]) => `${m}.${r} → ${c}`).join(', ')}`
          );
    },
  },

  {
    paquete: 'E1.1',
    id: 'account-code-single-name',
    enunciado: 'Un código de cuenta significa UNA cuenta en todas las semillas',
    mutantes: [
      {
        archivo: 'src/services/payroll/common/payroll-account-mapping-seed.ts',
        de: "code: '6110', name: 'Sueldos y Salarios'",
        a: "code: '5200', name: 'Sueldos y Salarios'",
        porque:
          'devolver la nómina al código de las devoluciones sobre compras es EL fallo que ' +
          'este criterio vino a impedir: el sueldo bruto cargado a un contra-costo acreedor',
      },
      {
        archivo: 'src/services/accounting/chart-seed.ts',
        de: "code: '6110', name: 'Sueldos y Salarios'",
        a: "code: '6110', name: 'Nomina'",
        porque:
          'la colisión tiene dos lados y el criterio debe morder por los dos: renombrar la ' +
          'cuenta del catálogo base sin tocar las otras semillas es la mitad que un espejo ' +
          'de un solo sentido bendeciría',
      },
    ],
    evaluar: () => {
      // EL FALLO QUE ESTE CRITERIO PERSIGUE. Cuatro semillas escriben en el
      // catálogo de la MISMA entidad —el catálogo base, los roles del CFDI, el
      // mapeo de nómina y el sembrador de `npm run seed`— y las tres que
      // corren después se guardan de pisar a la anterior COMPARANDO CÓDIGOS:
      // `if (byCode.has(spec.code)) continue`. La guarda funciona; lo que no
      // vigila nadie es que dos semillas llamen cosas distintas al mismo
      // número. Cuando pasa, la segunda no crea su cuenta, hereda la ajena, y
      // el error es de SIGNIFICADO: no hay excepción, no hay fila de más, y
      // UNIQUE(code, entity_id) tampoco puede acusarlo porque desde la base
      // sólo hay una cuenta con ese código, que es justo lo que exige.
      //
      // Ocurrió con seis códigos a la vez: 5200 mandaba el sueldo bruto a
      // «Devoluciones y Descuentos sobre Compras», y 2150/2160/2170/2180
      // repartían los pasivos de nómina entre anticipos de clientes, sueldos
      // por pagar e IEPS.
      //
      // El criterio DESCUBRE los catálogos en vez de enumerarlos: la lección
      // que este archivo ya pagó una vez es que un detector de clases
      // enumeradas sólo ve las clases que enumeró, y una quinta semilla
      // añadida mañana tiene que quedar vigilada sin tocar esto.
      const decl = /code:\s*'([^']+)'\s*,\s*name:\s*'([^']*)'/g;
      const porCodigo = new Map<string, Map<string, string[]>>();
      for (const f of fuentes('src')) {
        // Por el seam (crudoDe) y no por fs directo: una lectura que lo rodea
        // deja el criterio fuera del arnés de mutación, y un criterio que
        // ningún mutante puede matar es prosa con forma de compuerta.
        const rel = path.relative(RAIZ, f);
        const texto = sinComentarios(crudoDe(rel));
        decl.lastIndex = 0;
        for (const m of texto.matchAll(decl)) {
          const [, codigo, nombre] = m;
          const nombres = porCodigo.get(codigo) ?? new Map<string, string[]>();
          nombres.set(nombre, [...(nombres.get(nombre) ?? []), rel]);
          porCodigo.set(codigo, nombres);
        }
      }
      if (porCodigo.size === 0) {
        return noEvaluable('ninguna fuente declara pares código/nombre de cuenta');
      }

      // La comparación es TOTAL, también entre el catálogo mexicano y el
      // estadounidense, que hoy no coexisten en una misma entidad. Es a
      // propósito y tiene precio: obliga a que MX y EE. UU. no compartan
      // número aunque podrían. A cambio, el criterio no necesita un modelo de
      // qué semillas son mutuamente excluyentes —el modelo que estaba mal era
      // justamente ése: `ensureEntityAccounting` siembra el catálogo base
      // mexicano en TODA entidad, país incluido o no— y la regla que enuncia
      // se puede leer sin saberse el pipeline: un número, un nombre.
      const choques = [...porCodigo.entries()]
        .filter(([, nombres]) => nombres.size > 1)
        .map(([codigo, nombres]) => {
          const partes = [...nombres.entries()].map(
            ([nombre, archivos]) => `«${nombre}» (${[...new Set(archivos)].join(', ')})`
          );
          return `${codigo}: ${partes.join(' vs ')}`;
        });

      return choques.length === 0
        ? ok(`${porCodigo.size} códigos de cuenta declarados, cada uno con un solo nombre`)
        : falla(
            `${choques.length} código(s) con dos significados — la semilla que corre después ` +
              `no crea su cuenta y hereda la ajena, sin error: ${choques.join(' · ')}`
          );
    },
  },
];
