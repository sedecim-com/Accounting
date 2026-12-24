// ============================================================
// VOCABULARY — the closed verb list (rulebook R3, R4, R8)
//
// Generated from the command registry (docs/cli-command-registry.md).
// Two properties this table exists to guarantee, both checked by
// the consistency test:
//
//   1. CLOSED. A command whose final token is not in this list is
//      rejected. Without a closed list, `list`/`ls`/`show`/`get`
//      all appear and the surface stops being learnable.
//   2. A BIJECTION. Exactly one Spanish word per English verb, and
//      no Spanish word serving two English verbs. Spanish is an
//      alias layer, never a second surface — and an alias claimed
//      by two commands is a hard failure of the bilingual matrix,
//      not a style question.
//
// Adding a verb is a deliberate act: add the row here, with its
// Spanish counterpart, and the test will accept it everywhere.
// ============================================================

/** English verb → its one canonical Spanish alias. */
export const VERBS: Readonly<Record<string, string>> = Object.freeze({
  'accrue'     : 'devengar',
  'add'        : 'agregar',
  // Deliberate amendment (2026-11-23, MNE-001-453 · #646): `jobs adopt` and
  // `jobs unadopt` record, under the operator's own home, which jobs their
  // `jobs run-due` spends their credential on. No verb absorbs it: `set` is a
  // mapping and `add`/`remove` a member of a collection the system owns, and
  // this is a choice the operator owns. The /confirmar on #646 names the leaves.
  'adopt'      : 'adoptar',
  'allocate'   : 'prorratear',
  'answer'     : 'responder',
  'apply'      : 'aplicar',
  'approve'    : 'aprobar',
  'archive'    : 'archivar',
  'assign'     : 'asignar',
  'calculate'  : 'calcular',
  'cancel'     : 'cancelar',
  'check'      : 'verificar',
  'clone'      : 'clonar',
  'close'      : 'cerrar',
  'compact'    : 'compactar',
  'correct'    : 'corregir',
  'create'     : 'crear',
  // Deliberate amendment (2026-12-22, MNE-001-654): `backup decrypt` turns a
  // sealed export back into a file its recipient can read. `restore` puts data
  // into a database and an export has no such way back; `export` writes data
  // out of the database; `open` moves a period or a session.
  'decrypt'    : 'descifrar',
  'delete'     : 'eliminar',
  'diff'       : 'comparar',
  'disable'    : 'desactivar',
  'dismiss'    : 'descartar',
  // Deliberate amendment (2026-11-30, MNE-001-879 · #1069): `asset dispose`
  // takes an asset off the books with an entry for its gain or loss. `retire`
  // only takes it out of use and keeps it on the books; `void` and `cancel`
  // end a document, and `delete` erases. The task's acceptance names the leaf.
  'dispose'    : 'dar-de-baja',
  'download'   : 'descargar',
  'edit'       : 'editar',
  'enable'     : 'activar',
  'explain'    : 'explicar',
  'export'     : 'exportar',
  'file'       : 'presentar',
  'generate'   : 'generar',
  'grant'      : 'otorgar',
  'history'    : 'historial',
  'import'     : 'importar',
  'install'    : 'instalar',
  'issue'      : 'emitir',
  'list'       : 'listar',
  'lock'       : 'bloquear',
  'match'      : 'cotejar',
  // Deliberate amendment (2026-12-02, MNE-001-991 part 2 · #124): `vendor 1099
  // mark-filed` records that a person filed a ready 1099-NEC elsewhere (IRIS,
  // FIRE, paper). `file` is the act of transmitting, which this binary does not
  // do; `record` writes a document the person brings. The task's acceptance
  // names the leaf.
  'mark-filed' : 'marcar-presentado',
  // Deliberate amendment (2026-08-25): three commands — account/customer/vendor
  // merge — fold one record's history into another and emit a source→target
  // journal so the fold can be undone by hand. No verb in the original list
  // absorbs it: `apply` is idempotent, `import` reads from outside, `correct`
  // amends one record rather than collapsing two.
  'merge'      : 'fusionar',
  'open'       : 'abrir',
  'post'       : 'contabilizar',
  'prepare'    : 'preparar',
  'preview'    : 'previsualizar',
  'reconcile'  : 'conciliar',
  // Deliberate amendment (2026-09-28, MNE-001-040 · #95): `bank transaction
  // reclassify` changes what KIND of thing a record is, keeping its amount,
  // date and identity. `correct` amends a record's content, `edit` its free
  // fields, `set` a mapping; none says «this charge is a fee». The owner's
  // /confirmar on #95 names the leaf.
  'reclassify' : 'reclasificar',
  'record'     : 'registrar',
  'recover'    : 'recuperar',
  'reject'     : 'rechazar',
  'remit'      : 'enterar',
  'remove'     : 'quitar',
  'reopen'     : 'reabrir',
  'restore'    : 'restaurar',
  'resume'     : 'reanudar',
  // Deliberate amendment (2026-11-27, MNE-001-880 · #1069): `asset retire`
  // stops an asset from depreciating as of a day, keeps it in the register
  // and can be undone. `archive` hides master data from use and has no date;
  // the disposal to come takes the cost out of the books with its gain or
  // loss; `cancel` ends a document. The task's acceptance names the leaf.
  'retire'     : 'retirar',
  'retry'      : 'reintentar',
  // G4b · el barrido de las entregas salientes vencidas. NO es `retry`, que
  // ya existe y reintenta UNA entrega nombrada: `sweep` recorre todas las que
  // vencieron. Dos actos distintos merecen dos verbos distintos, y la lista
  // es cerrada precisamente para que esa distinción se tome a propósito.
  'sweep'      : 'barrer',
  // Deliberate amendment (2026-09-30, MNE-001-083 · #305): `closing fx
  // revalue` measures a balance again at a new rate and posts the gap. `run`
  // would name the engine, not the act; `correct` amends a record, and a
  // revaluation corrects nothing. The owner's /confirmar on #305 names the leaf.
  'revalue'    : 'revaluar',
  'reverse'    : 'reversar',
  'review'     : 'revisar',
  'revoke'     : 'revocar',
  'rotate'     : 'rotar',
  'run'        : 'ejecutar',
  // EFIRMA-4 (#442): the e.firma seal on an Anexo 24 file. Not `stamp` (a
  // PAC or authority seal) and not `file` (a transmission): it is the
  // taxpayer's own signature, and nothing leaves the firm.
  'seal'       : 'sellar',
  'search'     : 'buscar',
  'seed'       : 'sembrar',
  'send'       : 'entregar',
  'set'        : 'fijar',
  'show'       : 'ver',
  'stamp'      : 'timbrar',
  'start'      : 'iniciar',
  // Deliberate amendment (2026-08-31, A2): `ai stats` es el informe de
  // calibración del agente comprometido por el plan maestro y la auditoría
  // integral — el nombre embarcado gana (lección S0.1). Sustantivo-como-verbo
  // con el mismo precedente que 'status'→'estado' e 'history'→'historial'.
  'stats'      : 'estadisticas',
  'status'     : 'estado',
  'stop'       : 'detener',
  'submit'     : 'enviar',
  'sync'       : 'sincronizar',
  'test'       : 'probar',
  'trace'      : 'rastrear',
  // MNE-001-453 · #646: the inverse of `adopt`, named by the same /confirmar.
  'unadopt'    : 'desadoptar',
  'unapply'    : 'desaplicar',
  'unlock'     : 'desbloquear',
  'unset'      : 'limpiar',
  'upgrade'    : 'actualizar',
  'upload'     : 'subir',
  'use'        : 'usar',
  'verify'     : 'comprobar',
  'void'       : 'anular',
  'watch'      : 'observar',
  // MNE-001-429 · #441: a person takes back an approval they gave. Not
  // `revoke`: `sat cred revoke` destroys the credential, and the two must not
  // read alike under the same noun. 'retirar' is already the word of `retire`.
  // The approved plan on #441 names the leaf.
  'withdraw'   : 'desautorizar',
});

export type Verb = keyof typeof VERBS;

export function isVerb(token: string): boolean {
  return Object.prototype.hasOwnProperty.call(VERBS, token);
}

/**
 * Root-level commands that legitimately have no object. A closed,
 * short list: every new top-level word costs a name that can never
 * be a noun again (rulebook R1, R10).
 */
export const OBJECTLESS_COMMANDS: readonly string[] = Object.freeze([
  'chat', 'ask', 'init', 'doctor', 'status', 'review', 'close', 'ingest',
  'onboard', 'pending', 'login', 'logout', 'whoami', 'help', 'completion',
  'version', 'upgrade', 'lang',
  // MNE-001-1264 (#1348): the first screen of a firm, over every client.
  'portfolio',
]);

/**
 * Domain-standard abbreviations allowed as nouns: the closed list of the
 * command registry (docs/cli-command-registry.md, amendment row 33). They are
 * acronyms, not plurals, so R2 does not read a final `s` as a plural in them
 * (`imss` is the Instituto Mexicano del Seguro Social, not many `ims`).
 * Adding one is an amendment to the registry first.
 */
export const ABBREVIATION_NOUNS: readonly string[] = Object.freeze([
  'cfdi', 'sat', 'rfc', 'iva', 'isr', 'isn', 'diot', 'gl', 'ap', 'ar', 'fx',
  'imss', 'ptu', 'sbc', 'ssn', 'sui', 'pac', 'rep', 'pbc', 'grni', 'kpi', 'utp',
  'fbar', 'xbrl', 'sod', 'w2', 'w3', 'w4', 'w8', 'w9', 'efw2', 'inpc',
]);

/**
 * Nouns whose plural spelling is the shipped name and stays for
 * compatibility, each aliased from its singular. Nothing new joins
 * this list: R2 makes nouns singular.
 */
export const LEGACY_PLURALS: readonly string[] = Object.freeze([
  'entities', 'drafts', 'providers', 'questions', 'sessions',
  'jobs', 'skills', 'webhooks', 'approvals',
]);
