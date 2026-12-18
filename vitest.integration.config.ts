import { defineConfig } from 'vitest/config';

/** Suite de INTEGRACIÓN: base efímera creada y destruida por corrida.
 *  En serie a propósito: comparten base y varias pruebas cuentan filas. */
export default defineConfig({
  test: {
    include: ['tests/integration/**/*.int.spec.ts'],
    globalSetup: ['tests/integration/global-setup.ts'],
    // Corre dentro de CADA archivo y vigila que ninguno deje sucio un catálogo
    // global — las tablas sin tenant_id ni entity_id que comparte toda la
    // corrida. El porqué, en tests/integration/helpers/catalogos-globales.ts.
    // The second one fails the spec file that leaves a file under src/
    // changed (MNE-001-1182): a suite running beside it in the same worktree
    // would import it. Why, in tests/integration/helpers/src-fingerprint.ts.
    setupFiles: ['tests/integration/vigilante-catalogos.ts', 'tests/integration/src-guard.ts'],
    environment: 'node',
    testTimeout: 30_000,
    hookTimeout: 60_000,
    pool: 'forks',
    poolOptions: { forks: { singleFork: true } },
    fileParallelism: false,
    // ============================================================
    // EL LOCALE TAMBIÉN SE FIJA AQUÍ, NO LO PONE QUIEN LA CORRE (I6)
    //
    // vitest.config.ts pinned the unit suite and this one was left unpinned,
    // which is the wrong order: the unit suite mocks `query` and this one runs
    // against a real Postgres, so it pays the most when two machines do not
    // run the same thing. The resolver takes, in order, `--locale` >
    // MNEMOSINE_LOCALE (permanent alias MNEMOSINE_LANG) > the user's
    // configuration > the folder's > the legacy `language` key > the entity's
    // language > `DEFAULT_LOCALE`. The tests pass no flags, so without this
    // line MNEMOSINE_LOCALE is decided by the shell profile of whoever runs
    // them. The ugly case is not the red: it is the local green that fails
    // only in CI, or vice versa.
    //
    // LO QUE ESTA LÍNEA SÍ ARREGLA Y LO QUE NO — medido, no supuesto:
    //
    //  · HOY NINGUNA ASERCIÓN DE ESTA SUITE DEPENDE DEL LOCALE. Se buscó:
    //    ningún archivo de tests/integration/ importa `src/i18n/`, ni llama a
    //    `resolveLanguage`, `resolveLocale` ni `describeLocale`, ni monta el
    //    prompt del sistema. Esto es un blindaje puesto ANTES de que exista la
    //    primera aserción que lo necesite, no la reparación de una prueba roja.
    //    Se pone igual porque el día que llegue esa aserción nadie va a
    //    acordarse de venir aquí, y porque no cuesta una prueba nueva.
    //  · NO HACE DETERMINISTA EL FORMATO DEL DINERO, y decirlo importa porque
    //    es lo que parece. `formatMoney` (src/i18n/format.ts) NO lee esta
    //    variable: el separador de miles, el símbolo y el orden de la fecha
    //    salen de la JURISDICCIÓN de la entidad —FORMAT_LOCALES, MX→es-MX,
    //    US→en-US— y de `DEFAULT_FORMAT_LOCALE` cuando no hay entidad. Un
    //    importe de una entidad mexicana se imprime igual con esta línea y sin
    //    ella. Lo que esta variable gobierna es el IDIOMA: el catálogo de
    //    cadenas del CLI y la lengua en la que contesta el agente.
    //
    // Y SE FIJA EN en-US POR LA MISMA RAZÓN QUE ALLÁ: es-MX es el último
    // escalón del resolutor, así que fijarlo aquí haría indistinguibles «el
    // resolutor eligió» y «no eligió nadie». MNEMOSINE_LANG no se fija: es el
    // alias permanente del mismo dato, y ponerlas las dos enterraría cuál manda.
    //
    // REVERIFICADO EN I7, cuando el CLI empezó a rendirse por clave en dos
    // idiomas. Se volvió a correr la misma medición sobre TODOS los archivos de
    // tests/integration/ —96 al escribir esto, y el número sube con cada suite
    // nueva, así que se cuenta y no se cita—: cero importaciones de `src/i18n/`,
    // cero llamadas a `resolveLocale` / `describeLocale` / `languageOfLocale`,
    // y ningún hijo
    // que lance `src/cli/mnemosine.ts` (los `spawnSync` de esta suite lanzan
    // `src/plan/conducta.ts`, `src/plan/status.ts`, `scripts/mutantes.ts` y el
    // migrador). Sigue siendo un blindaje, no una reparación.
    //
    // Y NO ESTORBA AL CRITERIO QUE SÍ NECESITA EL OTRO IDIOMA. Los hijos de
    // esta suite heredan esta variable, así que una comprobación de conducta
    // que quiera español tiene que pedirlo con `--locale es-MX`; puede, porque
    // la bandera es el escalón POR ENCIMA de la variable —`--locale` >
    // MNEMOSINE_LOCALE— y no al revés. Un locale fijado aquí no le cierra la
    // puerta a nadie: sólo le quita el voto al perfil de shell.
    // ============================================================
    env: {
      MNEMOSINE_LOCALE: 'en-US',
    },
    // ============================================================
    // LA COBERTURA QUE ESTA SUITE SÍ MIDE (S4a)
    //
    // Durante toda la vida del proyecto este archivo NO declaró cobertura, y
    // la consecuencia era exactamente la contraria a la que parece: las 984
    // pruebas que ejercitan el dinero contra un Postgres de verdad no contaban
    // para ninguna medida, y las decisiones sobre umbrales se tomaban mirando
    // sólo la suite unitaria — la que mockea `query`.
    //
    // Se ve en los dos archivos que vitest.config.ts se niega, con razón, a
    // ratchetear: period-close.ts mide 14.6% en unitarias y 90.15% aquí;
    // ledger-checks.ts, 4.05% allá y 90.54% aquí. No era cobertura ausente:
    // era cobertura que nadie contaba. Ponerles un umbral en el proyecto
    // unitario habría obligado a duplicar con mocks lo que ya se prueba contra
    // Postgres; ponérselo AQUÍ no cuesta una prueba nueva.
    //
    // LOS NÚMEROS SALEN DE UNA MEDICIÓN, NO DE UNA ASPIRACIÓN. Corrida
    // completa del 2026-09-02 (75 archivos, 984 pruebas, todas en verde):
    // global 79.67 / 70.32 / 84.61 / 81.04 sobre estos dos árboles. Cada
    // umbral de abajo es el ENTERO INFERIOR de lo medido en ese archivo: un
    // umbral por debajo de lo alcanzado no protege nada, y uno por encima es
    // trabajo pendiente disfrazado de configuración.
    //
    // POR QUÉ NO HAY UMBRAL GLOBAL, ni siquiera aquí: un global es un promedio
    // y deja caer una pieza crítica mientras otra sube (el mismo argumento que
    // vitest.config.ts hace desde G1a). Los umbrales son por archivo y sólo
    // sobre los que sostienen dinero o cierre.
    //
    // EL DIRECTORIO NO PUEDE SER `coverage/`, y no es cosmética: la corrida
    // unitaria LIMPIA ese directorio al arrancar, así que una integración
    // midiendo dentro de él muere con «Something removed the coverage
    // directory» en cuanto las dos corren a la vez. Se comprobó en esta
    // máquina con dos sesiones en paralelo.
    // ============================================================
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json-summary'],
      reportsDirectory: 'coverage-integration',
      include: [
        'src/services/accounting/**',
        'src/services/reporting/**',
        // D1 · EL MOTOR DE PROVISIONES ENTRA POR UN ARCHIVO, no por la carpeta.
        // `provisions-run.ts` habla con Postgres de principio a fin —lee la
        // nómina, resuelve las cuentas por rol y postea—, así que en la suite
        // unitaria mediría casi cero y aquí mide lo que de verdad se ejercita.
        // Su gemelo puro, `provisions-math.ts`, va al revés: vive en
        // vitest.config.ts con umbral 100 y aquí no pinta nada.
        'src/services/accruals/provisions-run.ts',
      ],
      thresholds: {
        // Los dos que sólo esta suite puede medir: aquí nacen sus trinquetes.
        // Medidos: 90.15 / 81.05 / 96.77 / 89.69.
        'src/services/accounting/period-close.ts': {
          statements: 90, branches: 81, functions: 96, lines: 89,
        },
        // Medidos: 90.54 / 86.84 / 75 / 92.64.
        'src/services/accounting/ledger-checks.ts': {
          statements: 90, branches: 86, functions: 75, lines: 92,
        },
        // Las tres puertas al mayor, medidas contra un mayor de verdad. Sus
        // umbrales unitarios son más altos y NO se contradicen con éstos:
        // miden suites distintas, y ninguna sustituye a la otra.
        // Medidos: 91.9 / 86.61 / 96 / 91.35.
        'src/services/accounting/posting.ts': {
          statements: 91, branches: 86, functions: 96, lines: 91,
        },
        // Medidos: 87.36 / 75.72 / 96.55 / 91.49.
        'src/services/accounting/ar-ap-posting.ts': {
          statements: 87, branches: 75, functions: 96, lines: 91,
        },
        // ============================================================
        // A6 · EL CONDUCTOR DEL CIERRE Y SU EXPEDIENTE
        //
        // Nacen con su trinquete el mismo día que nacen, que es la regla que
        // D1 escribió aquí al lado: un archivo nuevo sin umbral puede perder
        // cobertura en cualquier commit posterior sin que ninguna compuerta se
        // mueva. Y son de los que no admiten eso — uno conduce un cierre que
        // postea al mayor inmutable, y el otro sella las cifras que el despacho
        // entrega a un tercero.
        //
        // Los dos miden CASI CERO en la suite unitaria y no llevan umbral allí,
        // por lo mismo que period-close.ts: sus caminos son de base de datos, y
        // ponerles un piso unitario obligaría a duplicar con mocks lo que ya se
        // prueba contra Postgres.
        //
        // Nacieron en 90/72/90/91 y 87/75/100/90, y se apretaron en la fusión
        // que siguió a la corrección de la revisión adversaria, medidos con la
        // suite entera en verde (113 archivos, 1 436 pruebas; 27 de la de A6):
        // conductor 95.04 / 77.77 / 95.23 / 95.72; expediente 89.56 / 77.38 / 100 / 91.5.
        'src/services/accounting/closing-conductor.ts': {
          statements: 95, branches: 77, functions: 95, lines: 95,
        },
        'src/services/accounting/closing-pack.ts': {
          statements: 89, branches: 77, functions: 100, lines: 91,
        },
        // Medidos: 86.99 / 78.16 / 100 / 88.49.
        'src/services/accounting/validation.ts': {
          statements: 86, branches: 78, functions: 100, lines: 88,
        },
        // El IVA de flujo: es el módulo que decide cuándo un impuesto se
        // vuelve exigible, y sus pruebas son casi todas de integración.
        // Medidos: 96.52 / 84.15 / 100 / 98.98.
        'src/services/accounting/iva-cash-basis.ts': {
          statements: 96, branches: 84, functions: 100, lines: 98,
        },
        // Las cifras que se firman. El 88% unitario de report-service se gana
        // con `query` mockeado —G1a documentó que con ese arnés invertir el
        // signo de las sumas pasaba en verde—; ESTE 84% se gana leyendo un
        // ejercicio cerrado de verdad. Por eso el número menor vale más.
        // Medidos: 84.35 / 75 / 77.96 / 86.84.
        'src/services/reporting/report-service.ts': {
          statements: 84, branches: 75, functions: 77, lines: 86,
        },
        // Medidos: 91.89 / 80 / 85.71 / 91.66.
        'src/services/reporting/criterio-cierre.ts': {
          statements: 91, branches: 80, functions: 85, lines: 91,
        },
        // Measured after MNE-001-052 moved its two ledger reads into
        // report-service: 95.9 / 93.61 / 97.05 / 96.26.
        'src/services/reporting/cash-flow-service.ts': {
          statements: 95, branches: 90, functions: 96, lines: 95,
        },
        // D1 · EL MOTOR DE PROVISIONES. Es dinero que se calcula por trabajador
        // y por mes y se postea a un mayor inmutable (041), así que nace con
        // trinquete el mismo día que nace el motor: un archivo nuevo sin
        // umbral puede perderlo en un commit posterior sin que ninguna
        // compuerta se mueva. El suelo es el ENTERO INFERIOR de lo medido por
        // su propia suite (d1-provisiones.int.spec.ts, 14 pruebas en verde),
        // no una aspiración. Nació en 95 / 78 / 100 / 95.
        //
        // D1·puerta LO APRIETA a 96 / 86 / 100 / 95 en el mismo commit que gana
        // el terreno, que es la regla de la casa. Lo que ganó las ocho décimas
        // de rama no fue una prueba más del motor: fue la HOJA. `payroll
        // accrue` calcula la cédula con `planMonthlyProvisions` antes de
        // postear y después corre, así que un solo mes tecleado recorre el
        // camino de la previa y el de la escritura — y su ensayo, la mitad que
        // no escribe. Medidos con la suite entera: 96.03 / 86 / 100 / 95.78.
        'src/services/accruals/provisions-run.ts': {
          statements: 96, branches: 86, functions: 100, lines: 95,
        },
        // La consulta del periodo acotada por entidad, que desde D1 comparten
        // los TRES motores periódicos —depreciación, amortización y
        // provisiones—. Un solo sitio significa que una regresión aquí las
        // rompe a las tres, y por eso lleva umbral aunque sean treinta líneas.
        // Medidos: 87.5 / 75 / 100 / 100.
        'src/services/accounting/periodo-de-corrida.ts': {
          statements: 87, branches: 75, functions: 100, lines: 100,
        },
      },
    },
  },
});
