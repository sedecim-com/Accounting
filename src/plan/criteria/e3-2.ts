import { codigoDe, crudoDe, type Criterio, existe, falla, ok, sinProsa } from './shared.js';

// ============================================================
// THE E3.2 CRITERIA
//
// Moved verbatim from `src/plan/criterios.ts` (#294), in the board's order.
// The index concatenates the packages back into `CRITERIOS`.
// ============================================================
export const E3_2: Criterio[] = [

  // ---- E3.2 · Descarga del SAT ----
  // sat-bulk-cfdi-download is a behaviour criterion now: it runs the engine
  // against a simulated SAT on an ephemeral database (src/plan/conducta.ts).

  // ---- MNE-001-076 (#313) · the e.firma consent and the SAT cancellation ----
  {
    paquete: 'E3.2',
    id: 'efirma-consent-states-actual-uses',
    enunciado: 'El consentimiento de la e.firma dice lo que el sistema hace con ella, sube de versión y no reescribe los anteriores',
    mutantes: [
      {
        archivo: 'src/services/fiscal-credentials/service.ts',
        de: "export const CONSENT_VERSION = '2026-09-1';",
        a: "export const CONSENT_VERSION = '2026-08-1';",
        porque: 'the text changes and the version does not: a consent recorded as 2026-08-1 could mean either text',
      },
      {
        archivo: 'src/services/fiscal-credentials/service.ts',
        de: 'efirma_sellado_contabilidad_electronica = sellar_con_custodia',
        a: 'efirma_sellado_contabilidad_electronica = anything',
        porque: 'the text stops tying the sealing to sellar_con_custodia: the taxpayer is told the system seals whatever the firm declared',
      },
      {
        archivo: 'src/services/fiscal-credentials/service.ts',
        de: 'vault_version = EXCLUDED.vault_version,',
        a: 'vault_version = EXCLUDED.vault_version, consent_version = EXCLUDED.consent_version,',
        porque: 'storing again rewrites the version an earlier consent was given under',
      },
    ],
    evaluar: () => {
      // The owner's scope decision MNE-001-140 (#312): the e.firma downloads
      // CFDI and metadata from the SAT and seals the Anexo 24 files only under
      // sellar_con_custodia; filing stays manual. Version 2026-08-1 promised
      // «nothing else, we will not sign», which stopped being true.
      const s = codigoDe('src/services/fiscal-credentials/service.ts');
      const version = /export const CONSENT_VERSION = '([^']+)'/.exec(s)?.[1];
      if (!version || version <= '2026-08-1') {
        return falla(`CONSENT_VERSION es ${version ?? 'inexistente'}: el texto cambió y la versión no, así que un consentimiento guardado no dice qué texto se aceptó`);
      }
      const i = s.indexOf('export const CONSENT_TEXT');
      const text = i >= 0 ? s.slice(i, s.indexOf('`.trim()', i)) : '';
      if (!/metadata/.test(text) || !/download/.test(text)) {
        return falla('el consentimiento no nombra la descarga de CFDI y metadatos, que es el uso para el que se entrega la e.firma');
      }
      if (!/Anexo 24/.test(text) || !/efirma_sellado_contabilidad_electronica = sellar_con_custodia/.test(text)) {
        return falla('el consentimiento no ata el sellado del Anexo 24 a sellar_con_custodia: el contribuyente no sabe cuándo se firma con su e.firma');
      }
      if (!/SAT portal/.test(text) || /We will not sign/i.test(text)) {
        return falla('el consentimiento no dice que la presentación queda manual en el portal del SAT, o sigue prometiendo que nunca se firma');
      }
      return /consent_version\s*=/.test(s)
        ? falla('el servicio reescribe consent_version: un consentimiento anterior perdería la versión con la que se dio')
        : ok(`consentimiento ${version}: descarga, sellado sólo con sellar_con_custodia y presentación manual; los anteriores conservan su versión`);
    },
  },
  {
    paquete: 'E3.2',
    id: 'sat-cancellation-reaches-invoice',
    enunciado: 'Un CFDI que el SAT reporta cancelado marca la factura como cancelada, con UPDATE guardado, y enciende el control de CxC',
    mutantes: [
      {
        archivo: 'src/services/sat/cfdi-status.ts',
        de: 'resumen.invoices_cancelled += await markInvoiceCfdiCancelled(ctx.entityId, fila.cfdi_uuid);',
        a: 'resumen.invoices_cancelled += 0;',
        porque: 'the sweep writes sat_estado and never tells the invoice: the control stays quiet over a cancelled CFDI',
      },
      {
        archivo: 'src/services/xml-ingestion/sat-validation.ts',
        de: 'await markInvoiceCfdiCancelled(d.entity_id, d.cfdi_uuid);',
        a: 'void d;',
        porque: 'the single-document path writes sat_estado and forgets the invoice',
      },
      {
        archivo: 'src/services/sat/cfdi-status.ts',
        de: 'WHERE entity_id = $1',
        a: 'WHERE $1::uuid IS NOT NULL',
        porque: 'the bridge loses its entity scope: another entity carrying the same UUID is marked cancelled',
      },
      {
        archivo: 'src/services/sat/cfdi-status.ts',
        de: "AND cfdi_status = 'stamped'",
        a: '',
        porque: 'the bridge loses its state predicate: a draft or failed CFDI could be marked cancelled',
      },
      {
        archivo: 'src/services/ar/ar-controls.ts',
        de: "cfdi_status = 'cancelled' AND amount_due > 0",
        a: "cfdi_status = 'voided' AND amount_due > 0",
        porque: 'the control reads a value the bridge never writes: it never fires',
      },
    ],
    evaluar: () => {
      // Before MNE-001-076 only xml_documents.sat_estado learned the SAT's
      // «Cancelado»; ar-controls reads invoices.cfdi_status and never fired.
      // EFIRMA-3 (#441) reuses this bridge instead of writing a second one.
      const status = codigoDe('src/services/sat/cfdi-status.ts');
      const i = status.indexOf('export async function markInvoiceCfdiCancelled');
      const bridge = i >= 0 ? status.slice(i, status.indexOf('\n}', i)) : '';
      if (!bridge) return falla('no existe markInvoiceCfdiCancelled: el estado del SAT no llega a la factura');
      if (!/SET cfdi_status = 'cancelled'/.test(bridge) ||
          !/WHERE entity_id = \$1\s+AND UPPER\(cfdi_uuid\) = UPPER\(\$2\)\s+AND cfdi_status = 'stamped'/.test(bridge) ||
          !/rowCount/.test(bridge)) {
        return falla('el puente perdió su guarda (estado stamped, alcance de entidad o rowCount): invariante 3');
      }
      const j = status.indexOf('export async function revalidateEntityCfdis');
      const sweep = j >= 0 ? status.slice(j) : '';
      if (!/if \(vs === 'cancelled'\) \{\s+resumen\.invoices_cancelled \+= await markInvoiceCfdiCancelled\(ctx\.entityId, fila\.cfdi_uuid\)/.test(sweep)) {
        return falla('el barrido escribe sat_estado y no llama al puente: el control nunca se enciende');
      }
      const single = codigoDe('src/services/xml-ingestion/sat-validation.ts');
      if (!/if \(result\.status === 'cancelled'\) \{\s+await markInvoiceCfdiCancelled\(d\.entity_id, d\.cfdi_uuid\)/.test(single)) {
        return falla('la consulta de un solo CFDI escribe sat_estado y no llama al puente');
      }
      return /cfdi_status = 'cancelled' AND amount_due > 0/.test(codigoDe('src/services/ar/ar-controls.ts'))
        ? ok('el SAT cancelado llega a invoices.cfdi_status por un UPDATE guardado desde los dos escritores, y el control de CxC lo lee')
        : falla('el control de CxC dejó de leer cfdi_status = cancelled: el puente escribe algo que nadie mira');
    },
  },

  // ---- EFIRMA-3 1/3 · MNE-001-144 (#441) · the census's cancellations reach the mirror and the invoice ----
  {
    paquete: 'E3.2',
    id: 'sat-metadata-cancellation-reaches-invoice',
    enunciado: 'Una cancelación que entra al censo del SAT marca el espejo y, por el puente de #313, la factura, con UPDATE guardados; el ciclo de una entidad la trae pidiendo sólo metadatos, y sin nadie presente es del scheduler; sat download sync corre ese ciclo por cada entidad',
    mutantes: [
      {
        archivo: 'src/services/sat-census/cancellations.ts',
        de: 'invoices += await markInvoiceCfdiCancelled(scope.entityId, row.u);',
        a: 'invoices += 0;',
        porque: 'the mirror learns the cancellation and the invoice never does: the AR control stays quiet over a cancelled CFDI',
      },
      {
        archivo: 'src/services/sat-census/cancellations.ts',
        de: "AND xd.sat_validation_status IS DISTINCT FROM 'cancelled'",
        a: 'AND TRUE',
        porque: 'the mirror UPDATE loses its state predicate: a row already cancelled is rewritten on every load',
      },
      {
        archivo: 'src/cli/ingest-census.ts',
        de: 'const marked = await markCensusCancellations(opts.scope, ...span);',
        a: 'const marked = { mirror: 0, invoices: 0 };',
        porque: 'runCensus loads the cancellation into the census and never runs the marks: the mirror and the invoice keep saying current',
      },
      {
        archivo: 'src/services/sat-download/sync.ts',
        de: 'run.marks = await markCensusCancellations(scope, window.from, window.to);',
        a: '',
        porque: 'the sync loads the metadata and never runs the marks: a cancellation the SAT reported stays in the census',
      },
      {
        archivo: 'src/services/sat-download/sync.ts',
        de: "ctx, { direction, requestType: 'Metadata', ...periodOf(opts.window), askClaim }, opts.sat",
        a: "ctx, { direction, requestType: 'CFDI', ...periodOf(opts.window), askClaim }, opts.sat",
        porque: 'the sync asks for XML: a scheduled run spends one of the two requests the SAT allows for life, and no approval names it',
      },
      {
        archivo: 'src/services/sat-download/sync.ts',
        de: "actor: 'scheduler', unattended: true, operation: SYNC_OPERATION",
        a: "actor: 'scheduler', unattended: false, operation: SYNC_OPERATION",
        porque: 'a run with nobody present says a person is there: the gate asks for no approval and the log says it was attended',
      },
      {
        archivo: 'src/cli/sat-sync-command.ts',
        de: 'const run = await syncEntity(entityScope(x.tenantId, x.entityId), { window, person, sat: io.sat });',
        a: "const run = { status: 'done' } as SyncResult;",
        porque: 'the leaf reports every entity as synced and never runs the cycle: the cron exits 0 and no cancellation arrives',
      },
    ],
    evaluar: () => {
      // Before MNE-001-144 the SAT's metadata status stayed in sat_cfdi_census:
      // only the one-by-one status query told the mirror and, through the
      // #313 bridge, the invoice. The marks reuse that bridge; they never
      // write invoices themselves.
      const file = 'src/services/sat-census/cancellations.ts';
      if (!existe(file)) return falla('no existen las marcas de cancelación sobre el censo');
      const src = codigoDe(file);
      const i = src.indexOf('export async function markCensusCancellations');
      const marks = i >= 0 ? src.slice(i, src.indexOf('\n}', i)) : '';
      if (!marks) return falla('no existe markCensusCancellations: el Estatus 0 del SAT se queda en el censo');
      const u = marks.indexOf('UPDATE xml_documents xd');
      const update = u >= 0 ? marks.slice(u, marks.indexOf('args\n', u)) : '';
      if (!/SET sat_validation_status = 'cancelled', sat_estado = 'Cancelado'/.test(update)) {
        return falla('el espejo no recibe la cancelación del censo');
      }
      if (!/FROM \(\$\{CANCELLED_OF_WINDOW\}\) k/.test(update) || !/JOIN legal_entities le ON le\.id = c\.entity_id AND le\.tenant_id = \$2/.test(src) ||
          !/xd\.entity_id = \$1/.test(update) ||
          !/AND xd\.sat_validation_status IS DISTINCT FROM 'cancelled'/.test(update) ||
          !/if \(marked\.rowCount !== expected\.rows\.length\)/.test(marks)) {
        return falla('el UPDATE del espejo perdió su guarda (entidad y tenant en el SQL, el predicado de estado o el rowCount): invariante 3');
      }
      if (!/invoices \+= await markInvoiceCfdiCancelled\(scope\.entityId, row\.u\)/.test(marks) ||
          !/import \{ markInvoiceCfdiCancelled \} from '\.\.\/sat\/cfdi-status\.js'/.test(src)) {
        return falla('las marcas no llaman al puente de #313: el espejo sabe que el CFDI se canceló y la factura no');
      }
      if (/UPDATE\s+invoices/i.test(src)) {
        return falla('las marcas escriben invoices por su cuenta: un segundo puente que no lleva la guarda del de #313');
      }
      const cli = codigoDe('src/cli/ingest-census.ts');
      const r = cli.indexOf('export async function runCensus');
      const run = r >= 0 ? cli.slice(r, cli.indexOf('\n}\n', r)) : '';
      const load = run.indexOf('await loadCensus(');
      const mark = run.indexOf('await markCensusCancellations(opts.scope, ...span)');
      if (load < 0 || mark < load) {
        return falla('runCensus no corre las marcas tras cada carga: ingest --kind metadata y sat package download --import dejan la cancelación en el censo');
      }
      if (!/await cancelledCfdiFindings\(opts\.scope/.test(run)) {
        return falla('runCensus marca y no nombra los documentos contabilizados que aún llevan un CFDI cancelado');
      }
      // MNE-001-429: the sync brings the metadata on its own, with nobody present.
      const cycleFile = 'src/services/sat-download/sync.ts';
      if (!existe(cycleFile)) return falla('no existe el ciclo que trae los metadatos del SAT');
      const cycle = codigoDe(cycleFile);
      const s = cycle.indexOf('export async function syncEntity');
      const entity = s >= 0 ? cycle.slice(s, cycle.indexOf('\n}\n', s)) : '';
      const steps = ['await skipReason(', 'await underSyncLock(', 'await collect(', 'await ask(', 'run.marks = await markCensusCancellations(', 'run.findings = await cancelledCfdiFindings(']
        .map((step) => entity.indexOf(step));
      if (steps.some((at, n) => at < 0 || (n > 0 && at < steps[n - 1]))) {
        return falla('el ciclo no hace, en orden, lo que promete: saltar sin aprobación, candado, recoger, pedir, marcar y nombrar los hallazgos');
      }
      if (/'CFDI'/.test(cycle) || !/requestDownload\(\s*ctx, \{ direction, requestType: 'Metadata',/.test(cycle)) {
        return falla('el ciclo pide XML: gasta una de las dos solicitudes de por vida del SAT sin que nadie lo apruebe');
      }
      if (!/actor: 'scheduler', unattended: true, operation: SYNC_OPERATION/.test(cycle) || /actor: 'scheduler', unattended: false/.test(cycle)) {
        return falla('una corrida sin persona no se declara desatendida: la compuerta de la e.firma no pide aprobación');
      }
      if (!/pg_try_advisory_xact_lock/.test(cycle)) return falla('dos corridas de la misma entidad pueden pedir la misma ventana');
      const leaf = 'src/cli/sat-sync-command.ts';
      return existe(leaf) && /const run = await syncEntity\(entityScope\(x\.tenantId, x\.entityId\), \{ window, person, sat: io\.sat \}\);/.test(codigoDe(leaf))
        ? ok('cada carga del censo marca el espejo con un UPDATE guardado y la factura por el puente de #313, y nombra cada documento contabilizado que aún lleva un CFDI cancelado; el ciclo de una entidad pide sólo metadatos, bajo candado y como scheduler cuando no hay nadie, y sat download sync lo corre')
        : falla('sat download sync no corre el ciclo: el cron sale con 0 y ninguna cancelación llega');
    },
  },

  // ---- MNE-001-431 (#643) · a received CFDI the SAT cancelled marks its bill ----
  {
    paquete: 'E3.2',
    id: 'sat-cancellation-reaches-bill',
    enunciado: 'Un CFDI que el SAT reporta cancelado marca el bill de la entidad que lo lleva, con UPDATE guardado, por cada camino que marca el espejo o el censo',
    mutantes: [
      {
        archivo: 'src/services/sat/cfdi-status.ts',
        de: 'resumen.bills_marked += await markBillCfdiCancelled(ctx.entityId, fila.cfdi_uuid);',
        a: 'resumen.bills_marked += 0;',
        porque: 'cfdi status sync marks the mirror and the invoice and never the bill: a cancelled received CFDI stays payable with no mark',
      },
      {
        archivo: 'src/services/xml-ingestion/sat-validation.ts',
        de: 'result.billsMarked = await markBillCfdiCancelled(d.entity_id, d.cfdi_uuid);',
        a: 'result.billsMarked = 0;',
        porque: 'the ingest check and cfdi status show --refresh learn the cancellation and forget the bill',
      },
      {
        archivo: 'src/services/sat-census/cancellations.ts',
        de: 'bills += await markBillCfdiCancelled(scope.entityId, row.u);',
        a: 'bills += 0;',
        porque: 'the census marks skip the bill: one with no mirror row, such as an opening bill, is never reached',
      },
      {
        archivo: 'src/services/ap/bill-cfdi-cancellation.ts',
        de: 'WHERE entity_id = $1',
        a: 'WHERE $1::uuid IS NOT NULL',
        porque: 'the bridge loses its entity scope: another entity carrying the same UUID is marked',
      },
      {
        archivo: 'src/services/ap/bill-cfdi-cancellation.ts',
        de: 'AND cfdi_cancellation_noted_at IS NULL',
        a: '',
        porque: 'the bridge loses its predicate: the same cancellation rewrites the mark and the count reports bills that did not move',
      },
      {
        archivo: 'src/database/migrations/340_a_bill_notes_its_cancelled_cfdi.sql',
        de: 'x.entity_id = b.entity_id',
        a: 'x.entity_id IS NOT NULL',
        porque: 'the backfill matches the mirror across entities: a bill of a sister entity with the same UUID is marked',
      },
    ],
    evaluar: () => {
      // Before MNE-001-431 a received CFDI the SAT cancelled reached the
      // mirror and, as a finding, the screen; the bill itself carried nothing.
      // One bridge writes the mark, called after the #313 invoice bridge by
      // each path that marks the mirror or the census.
      const file = 'src/services/ap/bill-cfdi-cancellation.ts';
      if (!existe(file)) return falla('no existe el puente del bill: el SAT cancelado nunca llega a la factura de proveedor');
      const src = codigoDe(file);
      const i = src.indexOf('export async function markBillCfdiCancelled');
      const bridge = i >= 0 ? src.slice(i, src.indexOf('\n}', i)) : '';
      const set = /SET ([^\n]*)/.exec(bridge)?.[1] ?? '';
      if (!/cfdi_cancellation_noted_at = NOW\(\)/.test(set) || /status|amount_due|amount_paid|journal_entry_id/.test(set) ||
          !/WHERE entity_id = \$1\s+AND lower\(cfdi_uuid\) = lower\(\$2\)\s+AND cfdi_cancellation_noted_at IS NULL/.test(bridge) ||
          !/rowCount/.test(bridge)) {
        return falla('el puente del bill perdió su guarda (sólo la marca, alcance de entidad, predicado o rowCount): invariante 3');
      }
      const status = codigoDe('src/services/sat/cfdi-status.ts');
      const sweep = status.slice(Math.max(0, status.indexOf('export async function revalidateEntityCfdis')));
      if (!/if \(vs === 'cancelled'\) \{\s+resumen\.invoices_cancelled \+= await markInvoiceCfdiCancelled\([^)]*\);\s+resumen\.bills_marked \+= await markBillCfdiCancelled\(ctx\.entityId, fila\.cfdi_uuid\)/.test(sweep)) {
        return falla('cfdi status sync no marca el bill tras la factura');
      }
      const single = codigoDe('src/services/xml-ingestion/sat-validation.ts');
      if (!/if \(result\.status === 'cancelled'\) \{\s+await markInvoiceCfdiCancelled\([^)]*\);\s+result\.billsMarked = await markBillCfdiCancelled\(d\.entity_id, d\.cfdi_uuid\)/.test(single)) {
        return falla('la consulta de un solo CFDI no marca el bill tras la factura');
      }
      const census = codigoDe('src/services/sat-census/cancellations.ts');
      const m = census.indexOf('export async function markCensusCancellations');
      const marks = m >= 0 ? census.slice(m, census.indexOf('\n}', m)) : '';
      if (!/for \(const row of cancelled\.rows\) \{\s+bills \+= await markBillCfdiCancelled\(scope\.entityId, row\.u\)/.test(marks) ||
          !/const cancelled = await query<\{ u: string \}>\(`\$\{CANCELLED_OF_WINDOW\} ORDER BY c\.cfdi_uuid`, args\)/.test(marks)) {
        return falla('las marcas del censo no llevan cada CFDI cancelado de la ventana al bill');
      }
      if ([status, single, census].some((x) => /UPDATE\s+bills/i.test(x))) {
        return falla('un camino escribe bills por su cuenta: un segundo escritor que no lleva la guarda del puente');
      }
      const migration = 'src/database/migrations/340_a_bill_notes_its_cancelled_cfdi.sql';
      if (!existe(migration)) return falla('no existe la migración 340: la columna de la marca no existe');
      const sql = sinProsa(crudoDe(migration));
      const optIn = sql.indexOf('SET LOCAL row_security = on;');
      const loop = sql.indexOf("PERFORM set_config('app.current_tenant', t.id::text, true);");
      return /ADD COLUMN IF NOT EXISTS cfdi_cancellation_noted_at TIMESTAMPTZ/.test(sql) && optIn >= 0 && loop > optIn &&
        /le\.tenant_id = t\.id/.test(sql) && /x\.entity_id = b\.entity_id/.test(sql) && /c\.entity_id = b\.entity_id/.test(sql) &&
        /AND b\.cfdi_cancellation_noted_at IS NULL/.test(sql)
        ? ok('el SAT cancelado llega al bill por un UPDATE guardado desde el censo, el barrido y la consulta de un CFDI, y la 340 rellena bajo RLS los ya cancelados dentro de su entidad')
        : falla('la 340 no rellena bajo RLS, dentro de su entidad y su inquilino, los bills cuyo CFDI ya consta cancelado');
    },
  },

  // ---- MNE-001-609 (#643) · a bill born from a CFDI already cancelled ----
  {
    paquete: 'E3.2',
    id: 'cancelled-cfdi-noted-at-bill-birth',
    enunciado: 'Un bill que nace de un CFDI que su entidad ya sabe cancelado lleva la marca desde su alta, por un UPDATE guardado en la misma transacción, y tomar un bill de apertura no le deja la marca de un UUID que ya no lleva',
    mutantes: [
      {
        archivo: 'src/services/xml-ingestion/pre-registration-service.ts',
        de: 'await noteBillCfdiAlreadyCancelled(db, preReg.entity_id as string, billId);',
        a: '',
        porque: 'bill inbox run and the AI-draft approval write a bill on a CFDI already known cancelled, and it waits unmarked for the next sweep',
      },
      {
        archivo: 'src/services/ap/opening-bills.ts',
        de: 'await noteBillCfdiAlreadyCancelled(client, entityId, billId);',
        a: '',
        porque: 'an opening bill, new or taken over, whose UUID the census already reports cancelled is born unmarked',
      },
      {
        archivo: 'src/services/ap/bill-cfdi-cancellation.ts',
        de: 'AND b.entity_id = $1',
        a: 'AND $1::uuid IS NOT NULL',
        porque: 'the birth mark loses its entity scope: the statement no longer says whose bill it may touch',
      },
      {
        archivo: 'src/services/ap/bill-cfdi-cancellation.ts',
        de: 'x.entity_id = b.entity_id',
        a: 'x.entity_id IS NOT NULL',
        porque: 'the birth mark reads the mirror across entities: a sister entity that cancelled the same UUID marks this bill',
      },
      {
        archivo: 'src/services/ap/bill-cfdi-cancellation.ts',
        de: 'c.entity_id = b.entity_id',
        a: 'c.entity_id IS NOT NULL',
        porque: 'the birth mark reads the census across entities: another entity\'s metadata marks this bill',
      },
      {
        archivo: 'src/services/ap/bill-cfdi-cancellation.ts',
        de: 'AND b.cfdi_cancellation_noted_at IS NULL',
        a: '',
        porque: 'the birth mark loses its predicate: measuring a bill again rewrites the moment the system first learned it',
      },
      {
        archivo: 'src/services/ap/opening-bills.ts',
        de: '                cfdi_cancellation_noted_at = CASE WHEN lower(cfdi_uuid) IS NOT DISTINCT FROM lower($12::text)\n                                                  THEN cfdi_cancellation_noted_at END,\n',
        a: '',
        porque: 'the takeover rewrites cfdi_uuid and keeps the old UUID\'s mark: ap check names a bill for a CFDI it no longer carries',
      },
      {
        archivo: 'src/services/ap/opening-bills.ts',
        de: 'lower($12::text)',
        a: 'lower(cfdi_uuid)',
        porque: 'the takeover compares the old UUID with itself, so it always keeps the mark, whatever UUID the bill now carries',
      },
    ],
    evaluar: () => {
      // MNE-001-601 (#888): the bridge of 431 marks a bill that exists when
      // the cancellation arrives. A bill born after the mirror or the census of
      // its entity already says cancelled is marked by noteBillCfdiAlreadyCancelled,
      // on the bill's own transaction, from the two writers that give a bill a
      // cfdi_uuid. The takeover of an opening bill drops the mark of a UUID it
      // no longer carries before that measure runs.
      const file = 'src/services/ap/bill-cfdi-cancellation.ts';
      if (!existe(file)) return falla('no existe el puente del bill: ningún bill nace marcado');
      const src = codigoDe(file);
      const n = src.indexOf('export async function noteBillCfdiAlreadyCancelled');
      const note = n >= 0 ? src.slice(n, src.indexOf('\n}', n)) : '';
      if (!note) return falla('no existe noteBillCfdiAlreadyCancelled: un bill que nace de un CFDI ya cancelado espera sin marca al siguiente barrido');
      const set = /SET ([^\n]*)/.exec(note)?.[1] ?? '';
      if (!/^cfdi_cancellation_noted_at = NOW\(\)\s*$/.test(set)) {
        return falla('la marca al nacer escribe algo más que la marca (status, saldo, póliza o updated_at): el alta no es una edición del bill');
      }
      if (!/WHERE b\.id = \$2\s+AND b\.entity_id = \$1\s+AND b\.cfdi_cancellation_noted_at IS NULL/.test(note)) {
        return falla('la marca al nacer perdió su guarda (el bill, su entidad o el predicado del bill ya marcado): invariante 3');
      }
      if (!/FROM xml_documents x\s+WHERE x\.entity_id = b\.entity_id/.test(note) ||
          !/FROM sat_cfdi_census c\s+WHERE c\.entity_id = b\.entity_id/.test(note)) {
        return falla('la marca al nacer lee el espejo o el censo de otra entidad: invariante 4');
      }
      if (!/const moved = r\.rowCount \?\? 0;\s+if \(moved > 1\) throw/.test(note)) {
        return falla('la marca al nacer no comprueba su rowCount: por id mueve cero o una fila');
      }

      // The one core of `bill inbox run` and of the AI-draft approval.
      const pre = codigoDe('src/services/xml-ingestion/pre-registration-service.ts');
      const c = pre.indexOf('async function insertarFacturaDePreRegistro(');
      const core = c >= 0 ? pre.slice(c, pre.indexOf('\n}\n', c)) : '';
      const born = core.indexOf('INSERT INTO bills (');
      const preCall = core.indexOf('await noteBillCfdiAlreadyCancelled(db, preReg.entity_id as string, billId);');
      if (!core || born < 0 || preCall < born || preCall > core.indexOf('return { billId')) {
        return falla('insertarFacturaDePreRegistro no mide el bill tras escribirlo, en su transacción: bill inbox run y la aprobación de un borrador del agente lo dejan sin marca');
      }
      const body = (head: string, end: string): string => {
        const i = pre.indexOf(head);
        return i < 0 ? '' : pre.slice(i, pre.indexOf(end, i));
      };
      if (!body('private async createBillFromPreReg(', '\n  }\n').includes('await insertarFacturaDePreRegistro(') ||
          !body('export async function registrarFacturaDeBorradorAprobado(', '\n}\n').includes('await insertarFacturaDePreRegistro(')) {
        return falla('bill inbox run o la aprobación de un borrador ya no pasan por insertarFacturaDePreRegistro: un camino escribe el bill sin medirlo');
      }

      // The opening bills: both branches, then the measure.
      const op = codigoDe('src/services/ap/opening-bills.ts');
      const w = op.indexOf('export async function writeOpeningBills(');
      const write = w >= 0 ? op.slice(w, op.indexOf('\n}\n', w)) : '';
      const takeover = write.indexOf('billId = d.replacesId;');
      const inserted = write.indexOf('billId = inserted.rows[0].id;');
      const opCall = write.indexOf('await noteBillCfdiAlreadyCancelled(client, entityId, billId);');
      if (!write || takeover < 0 || inserted < 0 || opCall < Math.max(takeover, inserted)) {
        return falla('writeOpeningBills no mide cada bill de apertura, nuevo o tomado, contra el UUID que ya lleva');
      }
      const u = write.indexOf('UPDATE bills');
      const update = u >= 0 && u < takeover ? write.slice(u, write.indexOf('`', u)) : '';
      const kase = /cfdi_cancellation_noted_at = CASE WHEN lower\(cfdi_uuid\) IS NOT DISTINCT FROM lower\(\$12::text\)\s+THEN cfdi_cancellation_noted_at END,/.exec(update)?.[0];
      return /cfdi_uuid = \$6,/.test(update) && kase !== undefined && !/\bELSE\b/.test(kase) &&
        // $11 and $12 as the CASE reads them; MNE-001-865 appends the bill's rate after them.
        /\[\.\.\.values, d\.replacesId, d\.cfdiUuid[\],]/.test(write.slice(u, takeover))
        ? ok('el bill que nace de un CFDI que su entidad ya sabe cancelado lleva la marca en su alta desde la bandeja, el borrador aprobado y la apertura, y la toma de un bill de apertura suelta la marca de un UUID que ya no lleva')
        : falla('la toma de un bill de apertura reescribe cfdi_uuid y conserva la marca de un UUID distinto');
    },
  },

  // ---- MNE-001-432 (#643) · the AP control names the marked open bill ----
  {
    paquete: 'E3.2',
    id: 'cancelled-received-cfdi-open-named',
    enunciado: 'El control de CxP nombra cada bill abierto con saldo cuyo CFDI recibido el SAT canceló, leyendo la marca que escribe su puente',
    mutantes: [
      {
        archivo: 'src/services/ap/ap-checks.ts',
        de: 'AND b.cfdi_cancellation_noted_at IS NOT NULL',
        a: "AND b.status = 'cancelled'",
        porque: 'the control reads a value the mark never writes: every marked bill with a balance goes unnamed',
      },
      {
        archivo: 'src/services/ap/ap-checks.ts',
        de: 'AND b.status = ANY($2::text[])',
        a: 'AND $2::text[] IS NOT NULL',
        porque: 'the control forgets the open set: a void or draft bill is named as owed',
      },
      {
        archivo: 'src/services/ap/ap-checks.ts',
        de: 'AND b.amount_due > 0',
        a: '',
        porque: 'the control forgets the balance: a bill with nothing left to pay is named as owed',
      },
      {
        archivo: 'src/services/ap/ap-checks.ts',
        de: 'WHERE b.entity_id = $1',
        a: 'WHERE $1::uuid IS NOT NULL',
        porque: 'the control loses its entity scope: a sister entity with the same UUID shows its bill here',
      },
    ],
    evaluar: () => {
      // MNE-001-431 wrote the mark and nothing read it. The control must read
      // the very column the bridge writes, so it takes the name from the
      // bridge's SET rather than from a copy here.
      const bridgeFile = 'src/services/ap/bill-cfdi-cancellation.ts';
      const file = 'src/services/ap/ap-checks.ts';
      if (!existe(bridgeFile)) return falla('no existe el puente del bill: no hay marca que el control pueda leer');
      if (!existe(file)) return falla('no existe ap-checks.ts: ningún control de CxP lee la marca del CFDI cancelado');
      const column = /SET (\w+) = NOW\(\)/.exec(codigoDe(bridgeFile))?.[1];
      if (!column) return falla('el puente del bill no escribe una marca con fecha');
      const src = codigoDe(file);
      const i = src.indexOf("name: 'cancelled-cfdi-open'");
      const probe = i >= 0 ? src.slice(i, src.indexOf('\n  },', i)) : '';
      if (!probe) return falla('ap check no tiene la sonda cancelled-cfdi-open');
      if (!probe.includes(`AND b.${column} IS NOT NULL`)) {
        return falla(`la sonda no lee b.${column}, la marca que escribe el puente: lee un valor que la marca nunca escribe`);
      }
      if (!/WHERE b\.entity_id = \$1\b/.test(probe)) return falla('la sonda perdió el alcance de la entidad: invariante 4');
      if (!/AND b\.status = ANY\(\$2::text\[\]\)/.test(probe) || !/\[entityId, \[\.\.\.PAYABLE_OPEN_STATUSES\]\]/.test(probe)) {
        return falla('la sonda no filtra por PAYABLE_OPEN_STATUSES: nombra bills que no están abiertos');
      }
      if (!/AND b\.amount_due > 0/.test(probe)) return falla('la sonda nombra bills sin saldo por pagar');
      return /\bLIMIT\b/.test(probe)
        ? falla('la sonda recorta el listado: la aceptación pide cada bill')
        : ok('ap check nombra cada bill abierto de la entidad con saldo cuyo CFDI recibido el SAT canceló, por la marca que escribe su puente');
    },
  },

  // ---- MNE-001-610 (#643) · the AP control names the marked paid bill ----
  {
    paquete: 'E3.2',
    id: 'cancelled-received-cfdi-paid-named',
    enunciado: 'El control de CxP nombra cada bill pagado y sin saldo cuyo CFDI recibido el SAT canceló, con lo pagado, leyendo la marca que escribe su puente',
    mutantes: [
      {
        archivo: 'src/services/ap/ap-checks.ts',
        de: 'WHERE b.cfdi_cancellation_noted_at IS NOT NULL',
        a: "WHERE b.status = 'cancelled'",
        porque: 'the paid probe reads a value the mark never writes: every paid bill on a cancelled CFDI goes unnamed',
      },
      {
        archivo: 'src/services/ap/ap-checks.ts',
        de: 'AND b.entity_id = $1',
        a: 'AND $1::uuid IS NOT NULL',
        porque: 'the paid probe loses its entity scope: a sister entity with the same UUID shows its paid bill here',
      },
      {
        archivo: 'src/services/ap/ap-checks.ts',
        de: "AND b.status = 'paid'",
        a: 'AND b.status IS NOT NULL',
        porque: 'the paid probe forgets the status: a void bill with nothing due is named as paid',
      },
    ],
    evaluar: () => {
      // The second reader of the mark of MNE-001-431. Like 432's criterion, it
      // takes the column from the bridge's SET rather than from a copy here.
      const bridgeFile = 'src/services/ap/bill-cfdi-cancellation.ts';
      const file = 'src/services/ap/ap-checks.ts';
      if (!existe(bridgeFile)) return falla('no existe el puente del bill: no hay marca que el control pueda leer');
      if (!existe(file)) return falla('no existe ap-checks.ts: ningún control de CxP lee la marca del CFDI cancelado');
      const column = /SET (\w+) = NOW\(\)/.exec(codigoDe(bridgeFile))?.[1];
      if (!column) return falla('el puente del bill no escribe una marca con fecha');
      const src = codigoDe(file);
      const i = src.indexOf("name: 'cancelled-cfdi-paid'");
      const probe = i >= 0 ? src.slice(i, src.indexOf('\n  },', i)) : '';
      if (!probe) return falla('ap check no tiene la sonda cancelled-cfdi-paid');
      if (!probe.includes(`WHERE b.${column} IS NOT NULL`)) {
        return falla(`la sonda de pagados no lee b.${column}, la marca que escribe el puente: lee un valor que la marca nunca escribe`);
      }
      if (!/AND b\.entity_id = \$1\b/.test(probe)) return falla('la sonda de pagados perdió el alcance de la entidad: invariante 4');
      if (!/AND b\.status = 'paid'/.test(probe) || !/AND b\.amount_due = 0\b/.test(probe)) {
        return falla('la sonda de pagados no se limita a los bills pagados y sin saldo');
      }
      if (!/b\.amount_paid\b/.test(probe)) return falla('la sonda de pagados no dice lo pagado');
      return /\bLIMIT\b/.test(probe)
        ? falla('la sonda de pagados recorta el listado: la aceptación pide cada bill')
        : ok('ap check nombra cada bill pagado y sin saldo de la entidad cuyo CFDI recibido el SAT canceló, con lo pagado, por la marca que escribe su puente');
    },
  },

  // ---- EFIRMA-1 · MNE-001-141 (#439) · the SAT authentication signs through withCredential ----
  {
    paquete: 'E3.2',
    id: 'sat-auth-signs-through-withcredential',
    enunciado: 'La autenticación con el SAT firma con la e.firma sólo dentro de withCredential, con purpose sat_auth, y cada uso deja su fila en la bitácora; sin nadie presente sólo se abre con la aprobación vigente de una persona, para esa entidad, esa e.firma y esa operación',
    mutantes: [
      {
        archivo: 'src/services/sat-download/authentication.ts',
        de: "import { withCredential } from '../fiscal-credentials/service.js';",
        a: "import { withCredential } from '../fiscal-credentials/service.js';\nimport { getVault } from '../vault/index.js';",
        porque: 'the client reaches the vault itself: the key is decrypted outside withCredential, with no log row and no daily cap',
      },
      {
        archivo: 'src/services/sat-download/authentication.ts',
        de: 'await withCredential(',
        a: 'await signWithoutCredential(',
        porque: 'the signing runs through another path: the cap, the anomaly policy and the log are skipped',
      },
      {
        archivo: 'src/services/sat-download/authentication.ts',
        de: "purpose: 'sat_auth'",
        a: "purpose: 'healthcheck'",
        porque: 'the log row calls an authentication with the SAT a healthcheck: the use is not auditable as what it was',
      },
      {
        archivo: 'src/services/fiscal-credentials/service.ts',
        de: "await logAccess(row, opts, 'success', { grantId });",
        a: 'void row;',
        porque: 'a successful use of the e.firma leaves no row in the log',
      },
      {
        archivo: 'src/services/fiscal-credentials/service.ts',
        de: "await logAccess(row, opts, 'error',",
        a: 'void (',
        porque: 'a refusal from the SAT leaves no error row in the log',
      },
      {
        archivo: 'src/services/fiscal-credentials/service.ts',
        de: 'if (live?.credentialId !== row.id) {',
        a: 'if (false) {',
        porque: 'the gate stops asking for the approval: any scheduled run opens the e.firma nobody approved',
      },
      {
        archivo: 'src/services/fiscal-credentials/service.ts',
        de: "const live = opts.purpose === 'sat_auth' && opts.operation",
        a: 'const live = opts.operation',
        porque: 'an approval of the metadata sync also opens the e.firma to seal or export it',
      },
      {
        archivo: 'src/services/fiscal-credentials/service.ts',
        de: "if (accion.value === 'alertar' && !opts.unattended) {",
        a: "if (accion.value === 'alertar') {",
        porque: 'with nobody present the alert is read by nobody and the daily cap stops bounding the run',
      },
      {
        archivo: 'src/services/fiscal-credentials/service.ts',
        de: 'await endGrants(client, entityScope(input.tenantId, input.entityId), {',
        a: 'void ({',
        porque: 'storing the same certificate again keeps its row, and the approval given for the earlier e.firma stays live',
      },
      {
        archivo: 'src/services/fiscal-credentials/service.ts',
        de: "await endGrants(client, entityScope(tenantId, entityId), { by: revokedBy, reason: 'the e.firma was revoked' });",
        a: '',
        porque: 'revoking the e.firma leaves its approval standing: storing the same certificate again brings it back to life',
      },
      {
        archivo: 'src/services/fiscal-credentials/unattended-grants.ts',
        de: 'AND g.expires_at > NOW()',
        a: '',
        porque: 'an approval never lapses: a once of last year still opens the e.firma',
      },
      {
        archivo: 'src/services/fiscal-credentials/unattended-grants.ts',
        de: 'WHERE g.tenant_id = $2 AND g.entity_id = $3`;',
        a: 'WHERE g.tenant_id = $2 AND $3::uuid IS NOT NULL`;',
        porque: 'the approval of one entity opens the e.firma of another of the same firm',
      },
      {
        archivo: 'src/services/sat-download/authentication.ts',
        de: '?.credentialId === row.id;',
        a: '?.credentialId !== null;',
        porque: 'the token cache serves a run whose approval was withdrawn: it signs nothing and still enters the SAT',
      },
      {
        archivo: 'src/database/migrations/416_a_person_approves_unattended_efirma_use.sql',
        de: 'AND OLD.revoked_at IS NULL',
        a: '',
        porque: 'the database lets a withdrawal be undone: a withdrawn approval comes back to life with no trace',
      },
    ],
    evaluar: () => {
      // The owner's decision MNE-001-140 (#312) makes this the first
      // production caller of the vault. The key may be decrypted only inside
      // withCredential, which is what logs, caps and applies
      // efirma_accion_anomalia before the network is touched.
      const file = 'src/services/sat-download/authentication.ts';
      if (!existe(file)) return falla('no existe el cliente de autenticación con el SAT');
      const auth = codigoDe(file);
      const signer = codigoDe('src/services/sat-download/ws-security.ts');
      const direct = /\b(getVault|deserializeMaterial|privateKeyToPem)\b|vault\/index/;
      if (direct.test(auth) || direct.test(signer)) {
        return falla('el cliente del SAT toca la bóveda o descifra por su cuenta: la llave sale sin bitácora ni tope diario');
      }
      const i = auth.indexOf('await withCredential(');
      if (i < 0 || auth.slice(0, i).includes('buildSignedAutentica(')) {
        return falla('la firma del Autentica no corre dentro de withCredential');
      }
      if (!/purpose: 'sat_auth'/.test(auth.slice(i)) || !/buildSignedAutentica\(material/.test(auth.slice(i))) {
        return falla('withCredential no se llama con purpose sat_auth, o la firma no usa el material que entrega');
      }
      const svc = codigoDe('src/services/fiscal-credentials/service.ts');
      const j = svc.indexOf('export async function withCredential');
      const body = j >= 0 ? svc.slice(j, svc.indexOf('\nasync function logAccess', j)) : '';
      if (!body.includes("await logAccess(row, opts, 'success', { grantId });") || !body.includes("await logAccess(row, opts, 'error',")) {
        return falla('withCredential dejó de escribir la bitácora en el éxito o en el error: un uso de la e.firma queda sin rastro');
      }
      // MNE-001-429 (#441), nobody present:
      // The owner's decision on #441 (15 Nov and 12 Dec 2026): the person
      // decides, once or always, and nothing else opens the credential with
      // nobody present. The behaviour is measured by
      // tests/integration/efirma-3-unattended-approval.int.spec.ts; this reads
      // that each gate is still in its place, before the vault.
      const gate = body.slice(0, body.indexOf('vault.get('));
      const asked = /if \(opts\.unattended\) \{\s+const live = opts\.purpose === 'sat_auth' && opts\.operation\s+\? await liveGrant\(entityScope\(row\.tenant_id, row\.entity_id\), opts\.operation\)\s+: null;\s+if \(live\?\.credentialId !== row\.id\) \{\s+return deny\(/;
      if (!asked.test(gate)) {
        return falla('withCredential abre la bóveda sin pedir la aprobación vigente de esa e.firma, esa operación y ese propósito');
      }
      if (!/if \(accion\.value === 'alertar' && !opts\.unattended\) \{/.test(gate)) {
        return falla('al tope diario, un uso desatendido pasa con un aviso que nadie está para leer');
      }
      const functionOf = (head: string): string => {
        const at = svc.indexOf(head);
        return at < 0 ? '' : svc.slice(at, svc.indexOf('\n}\n', at));
      };
      if (!/await endGrants\(client, entityScope\(input\.tenantId, input\.entityId\), \{\s+by: input\.consentBy, reason: '[^']+',/.test(functionOf('export async function storeCredential'))) {
        return falla('guardar de nuevo la e.firma no termina su aprobación: el mismo certificado conserva su renglón y la aprobación vieja revive');
      }
      if (!/await endGrants\(client, entityScope\(tenantId, entityId\), \{ by: revokedBy, reason: '[^']+' \}\)/.test(functionOf('export async function revokeCredential'))) {
        return falla('revocar la e.firma no termina su aprobación');
      }
      const grants = codigoDe('src/services/fiscal-credentials/unattended-grants.ts');
      if (!/g\.revoked_at IS NULL AND g\.expires_at > NOW\(\)\s+AND \(g\.mode = 'once' OR g\.consent_version = \$1\)\s+AND c\.status = 'active' AND c\.valid_to > NOW\(\) AND c\.unattended_access/.test(grants)) {
        return falla('una aprobación retirada, vencida, de otro texto o de una e.firma que ya no está activa cuenta como vigente');
      }
      if (!/WHERE g\.tenant_id = \$2 AND g\.entity_id = \$3`/.test(grants)) {
        return falla('la aprobación vigente se lee sin el inquilino o la entidad en el SQL: invariante 4');
      }
      if (!/if \(!row\.unattended_access \|\| !ctx\.operation\) return false;\s+return \(await liveGrant\(entityScope\(ctx\.tenantId, ctx\.entityId\), ctx\.operation\)\)\?\.credentialId === row\.id;/.test(auth)) {
        return falla('el token guardado en memoria se sirve a una corrida desatendida sin su aprobación vigente');
      }
      const migration = 'src/database/migrations/416_a_person_approves_unattended_efirma_use.sql';
      if (!existe(migration)) return falla('no existe la tabla de aprobaciones');
      const sql = sinProsa(crudoDe(migration));
      return /to_jsonb\(NEW\) - settable = to_jsonb\(OLD\) - settable\s+AND OLD\.revoked_at IS NULL/.test(sql) &&
        /BEFORE UPDATE OR DELETE ON public\.fiscal_credential_unattended_grants/.test(sql) &&
        /ENABLE ALWAYS TRIGGER unattended_grants_keep_the_approval/.test(sql)
        ? ok('el Autentica se firma sólo dentro de withCredential con purpose sat_auth, y el éxito y el error dejan su fila; sin nadie presente la e.firma sólo se abre con una aprobación vigente, que termina con su e.firma y que la base no deja reescribir')
        : falla('la base deja reescribir, revivir o borrar una aprobación');
    },
  },
  // ---- MNE-001-119 (#312) · the SAT census against the books ----
  {
    paquete: 'E3.2',
    id: 'sat-census-reconcile-weighs-by-direction',
    enunciado: 'El censo del SAT se lee contra lo contabilizado, lista lo que falta y lo que sobra, y un emitido faltante pesa distinto al cierre que un recibido',
    mutantes: [
      {
        archivo: 'src/services/sat-census/reconcile.ts',
        de: "if (policyValue === 'issued_blocks' && direction === 'issued') return 'blocking';",
        a: "if (policyValue === 'issued_blocks' && direction === 'received') return 'blocking';",
        porque: 'the weights are swapped: a missing received CFDI stops the close and a missing issued one only warns',
      },
      {
        archivo: 'src/services/sat-census/reconcile.ts',
        de: 'out.surplus = surplus.rows.filter((s) => covered[s.direction]);',
        a: 'out.surplus = surplus.rows;',
        porque: 'a direction nobody loaded reads as «everything the books carry is surplus»',
      },
      {
        archivo: 'src/services/sat-census/reconcile.ts',
        de: 'else (fetched ? out.toPost : out.toFetch).push(item);',
        a: 'else out.toFetch.push(item);',
        porque: 'a CFDI already brought in but not posted is asked for again instead of being posted',
      },
      {
        archivo: 'src/services/sat-census/reconcile.ts',
        de: "AND i.cfdi_uuid IS NOT NULL AND i.status NOT IN ('void', 'cancelled')",
        a: 'AND i.cfdi_uuid IS NOT NULL',
        porque: 'a voided invoice still counts as the CFDI being in the books',
      },
      {
        archivo: 'src/services/accounting/period-close.ts',
        de: 'if (census.hasLoads) {',
        a: 'if (false) {',
        porque: 'the close never asks for the census: a month closes with CFDI the SAT lists and the books lack',
      },
    ],
    evaluar: () => {
      const r = codigoDe('src/services/sat-census/reconcile.ts');
      if (!/issued_blocks' && direction === 'issued'\) return 'blocking'/.test(r) || !/both_block/.test(r)) {
        return falla('el peso de un faltante ya no depende de la dirección: un emitido y un recibido pesan igual al cierre');
      }
      if (!/covered\[s\.direction\]/.test(r) || !/l\.first_issued_at < /.test(r)) {
        return falla('el sobrante no mira la cobertura de las cargas: «no se cargó» se lee como «sobra todo»');
      }
      if (!/fetched \? out\.toPost : out\.toFetch/.test(r) || !/je\.status = 'posted'/.test(r)) {
        return falla('la conciliación no distingue lo que falta traer de lo que falta contabilizar, o cuenta asientos no posteados');
      }
      if (!/i\.cfdi_uuid IS NOT NULL AND i\.status NOT IN \('void', 'cancelled'\)/.test(r)) {
        return falla('una factura anulada cuenta como el CFDI ya contabilizado: el censo dejaría de pedir el que sí falta');
      }
      const close = codigoDe('src/services/accounting/period-close.ts');
      if (!/if \(census\.hasLoads\) \{[\s\S]*?censusBox\(census, await censusGapPolicy/.test(close)) {
        return falla('el cierre no lee el censo contra lo contabilizado');
      }
      const cli = codigoDe('src/cli/sat-census-command.ts');
      return /ExitCode\.VALIDATION/.test(cli) && /reconcileCensus\(/.test(cli)
        ? ok('sat download reconcile lista lo que falta traer, contabilizar, cancelar y lo que sobra; el cierre pesa emitido y recibido por la política census_missing_at_close')
        : falla('sat download reconcile no sale con 4 cuando el mes no está completo');
    },
  },
  // ---- MNE-001-969 (#1292) · the production vault on the firm's own machine ----
  {
    paquete: 'E3.2',
    id: 'production-vault-refuses-unsafe-key',
    enunciado: 'La bóveda del equipo se niega si su llave comparte carpeta con los datos o la puede leer otro usuario, y producción sin backend nunca cae a local-dev',
    mutantes: [
      {
        archivo: 'src/services/vault/key-file.ts',
        de: 'assertOutsideDataDir(path.dirname(real), opts.dataDir, opts.keyFile);',
        a: 'void opts.dataDir;',
        porque: 'the key may live in the vault folder: whoever copies the folder takes the key with it',
      },
      {
        archivo: 'src/services/vault/key-file.ts',
        de: 'if ((st.mode & 0o077) !== 0) {',
        a: 'if (false) {',
        porque: 'a key any user of the machine can read is accepted',
      },
      {
        archivo: 'src/services/vault/index.ts',
        de: "(process.env.NODE_ENV === 'production' ? '' : 'local-dev')",
        a: "'local-dev'",
        porque: 'production with no backend asks for the development vault, which keeps its key beside the data',
      },
    ],
    evaluar: () => {
      // Decision D-06: the key is outside the data folder or the vault does not
      // start. That the refusals work is proven by tests/vault and by the
      // integration spec of MNE-001-969; this keeps them in the path every read
      // of the key takes.
      const file = 'src/services/vault/key-file.ts';
      if (!existe(file)) return falla('no existe key-file.ts: nadie comprueba la llave de la bóveda');
      const src = codigoDe(file);
      const i = src.indexOf('export function readKeyFile');
      const read = i >= 0 ? src.slice(i, src.indexOf('fs.readSync(', i)) : '';
      if (!read.includes('assertOutsideDataDir(path.dirname(real), opts.dataDir, opts.keyFile);') ||
          !src.includes('if (within(keyDir, data) || within(data, keyDir)) {')) {
        return falla('la llave se lee sin comprobar que vive fuera de la carpeta de los datos: una copia de la carpeta se la lleva');
      }
      if (!/if \(\(st\.mode & 0o077\) !== 0\) \{\s+throw new VaultKeyError\(\s+'permissions'/.test(read)) {
        return falla('la llave se lee aunque otros usuarios puedan leerla');
      }
      const vault = codigoDe('src/services/vault/local-file.ts');
      if (!vault.includes('readKeyFile({ keyFile: this.opts.keyFile, dataDir: this.opts.dir })')) {
        return falla('la bóveda local-file no toma su llave por readKeyFile: se salta las negativas');
      }
      const factory = codigoDe('src/services/vault/index.ts');
      return factory.includes("process.env.VAULT_BACKEND || (process.env.NODE_ENV === 'production' ? '' : 'local-dev')") &&
        /case '':\s+throw new SecretVaultError\(/.test(factory)
        ? ok('la llave se comprueba antes de leerse (fuera de la carpeta de los datos y sólo del usuario), y producción sin VAULT_BACKEND se niega')
        : falla('producción sin VAULT_BACKEND cae a la bóveda de desarrollo, que guarda su llave junto a los datos');
    },
  },

];
