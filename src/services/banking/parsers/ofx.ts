import Decimal from 'decimal.js';
import type { TranslationKey } from '../../../i18n/index.js';
import { textIn, ValidationError } from '../../../utils/errors.js';
import { crearAvisos, type ColectorAvisos } from './avisos.js';
import { analizarFecha } from './fecha.js';
import { analizarImporte } from './importe.js';
import { decodificar, type Codificacion } from './texto.js';
import type { ExtractoLeido, LineaLeida } from './tipos.js';

// ============================================================
// OFX AND QFX: WHAT A US BANK HANDS ITS CUSTOMER (MNE-001-340, #124 J1·13)
//
// Two grammars, one reader. OFX 1.x is SGML: aggregates close (`</STMTTRN>`),
// elements do not (`<TRNAMT>-12.00` and the next line starts another tag).
// OFX 2.x is XML: everything closes. QFX is OFX with Intuit's `INTU.*`
// elements in the signon, read by the same grammar. fast-xml-parser cannot
// read SGML, so one small tokenizer builds the tree for both, and no
// dependency is added.
//
// WHAT MAKES IT A STATEMENT, AND WHAT IT LACKS. `STMTRS` brings the account
// (`ACCTID`), the currency (`CURDEF`), the period (`DTSTART`/`DTEND`) and the
// ledger balance at the end (`LEDGERBAL`). It brings NO opening balance: the
// reader does not invent one, and `normalizarExtracto` derives it saying so.
//
// A CREDIT CARD IS READ IN THE CARD'S FRAME (MNE-001-1154). `CCSTMTRS` is the
// same statement with the card account (`CCACCTFROM`). OFX writes it from the
// holder's view, a purchase negative and the debt negative (unverified against
// the specification); the card is a liability, and its statement is stored as
// the card prints it, debt positive, which is what the reconciliation reads
// (`enMarcoDelMayor`). So every amount and the balance are negated: a charge
// raises the debt. The line's type is the holder's direction, because the
// importer's fallback reads the sign and the sign is now the card's. The
// statement says `accountType: 'credit-card'`, and the importer refuses it
// against any other account.
//
// FITID IS THE POINT. Every transaction carries the bank's unique id, the one
// Quicken itself dedupes by. It goes out as the line's native reference, which
// the importer promotes to `bank_transaction_id`: a new download of days
// already imported skips them by name instead of entering them twice.
//
// THE DATE IS THE BANK'S DAY. `20261031200000[-5:EST]` is 31 October in the
// bank's books; converting it to UTC would move it to November and to another
// period. Only the first eight digits are read.
//
// A CORRECTION IS NOT A MOVEMENT. `CORRECTACTION` REPLACE or DELETE names
// with `CORRECTFITID` the FITID it corrects; the line carries it as
// `correction` and the importer applies it to that movement (MNE-001-1155).
//
// A CUT FILE IS REFUSED. A statement truncated in the middle still parses up
// to the cut, and would enter with half its lines and the bank's whole
// balance. A closing tag with nothing open, or an aggregate still open at the
// end, refuses the file, as camt.053 refuses XML that is not well formed.
// ============================================================

export interface OfxOptions {
  /** The format asked for, or sniffed; it is what `bank_statements.source_format` records. */
  format: 'ofx' | 'qfx';
  encoding?: Codificacion;
  maxWarnings?: number;
}

interface OfxNode {
  name: string;
  /** The element's text; undefined for an aggregate. */
  value?: string;
  children: OfxNode[];
  /** 1-based line of its opening tag, for the warnings. */
  line: number;
}

const TOKEN = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<(\/?)([A-Za-z][\w.]*)\s*(\/?)>/g;

export function readOfx(input: string | Buffer, options: OfxOptions): ExtractoLeido {
  const warnings = crearAvisos(options.maxWarnings);
  const decoded = decodificar(input, options.encoding ?? 'auto');
  decoded.avisos.forEach((a) => warnings.agregar(a));
  if (decoded.texto.trim() === '') throw refusal('empty');

  const ofx = parseTree(decoded.texto);
  const statements = descendants(ofx, 'STMTRS', 'CCSTMTRS');
  if (statements.length === 0) {
    const status = child(descendants(ofx, 'STMTTRNRS')[0], 'STATUS') ?? descendants(ofx, 'STATUS')[0];
    throw refusal('no_statement', {
      code: textOf(status, 'CODE') ?? 'none',
      message: textOf(status, 'MESSAGE') ?? 'none',
    });
  }
  if (statements.length > 1) {
    warn(warnings, 'bank.ofx.several_statements', { count: statements.length });
  }

  const statement = statements[0];
  const card = statement.name === 'CCSTMTRS';
  const result: ExtractoLeido = { formato: options.format, lineas: [], avisos: [] };
  if (card) result.accountType = 'credit-card';
  const currency = textOf(statement, 'CURDEF');
  if (currency) result.moneda = currency.toUpperCase();
  const account = textOf(child(statement, card ? 'CCACCTFROM' : 'BANKACCTFROM'), 'ACCTID');
  if (account) result.cuentaDeclarada = account;

  const list = child(statement, 'BANKTRANLIST');
  const start = dateOf(textOf(list, 'DTSTART'));
  const end = dateOf(textOf(list, 'DTEND'));
  if (start) result.periodoInicio = start;
  if (end) result.periodoFin = end;

  const ledger = child(statement, 'LEDGERBAL');
  const balance = amountOf(textOf(ledger, 'BALAMT'));
  if (balance.ok) {
    result.saldoFinal = card ? negate(balance.value) : balance.value;
    const asOf = dateOf(textOf(ledger, 'DTASOF'));
    if (asOf && end && asOf !== end) warn(warnings, 'bank.ofx.balance_date', { asOf, end });
  } else {
    warn(warnings, 'bank.ofx.no_ledger_balance');
  }

  for (const node of list?.children ?? []) {
    if (node.name !== 'STMTTRN') continue;
    const line = readTransaction(node, warnings);
    if (line) result.lineas.push(card ? inCardFrame(line) : line);
  }

  const seen = new Map<string, number>();
  for (const l of result.lineas) if (l.referencia) seen.set(l.referencia, (seen.get(l.referencia) ?? 0) + 1);
  for (const [fitid, count] of seen) if (count > 1) warn(warnings, 'bank.ofx.repeated_fitid', { fitid, count });

  result.avisos = warnings.listar();
  return result;
}

function readTransaction(node: OfxNode, warnings: ColectorAvisos): LineaLeida | null {
  const posted = textOf(node, 'DTPOSTED');
  const date = dateOf(posted);
  if (!date) {
    warn(warnings, 'bank.ofx.line_skipped', { line: node.line, field: 'DTPOSTED', value: posted ?? '' });
    return null;
  }
  const rawAmount = textOf(node, 'TRNAMT');
  const amount = amountOf(rawAmount);
  if (!amount.ok) {
    warn(warnings, 'bank.ofx.line_skipped', { line: node.line, field: 'TRNAMT', value: rawAmount ?? '' });
    return null;
  }

  const fitid = textOf(node, 'FITID');
  if (!fitid) warn(warnings, 'bank.ofx.missing_fitid', { line: node.line });
  const correction = correctionOf(node, warnings);

  const name = textOf(node, 'NAME') ?? textOf(child(node, 'PAYEE'), 'NAME');
  const memo = textOf(node, 'MEMO');
  const availableOn = dateOf(textOf(node, 'DTAVAIL'));
  const type = textOf(node, 'TRNTYPE');
  return {
    fecha: date,
    ...(availableOn ? { fechaValor: availableOn } : {}),
    importe: amount.value,
    descripcion: [name, memo === name ? undefined : memo].filter(Boolean).join(' '),
    ...(fitid ? { referencia: fitid } : {}),
    ...(type ? { tipo: type } : {}),
    crudo: { __line: node.line, ...asRecord(node) },
    ...(correction ? { correction } : {}),
  };
}

/**
 * A REPLACE or DELETE that names the FITID it corrects goes to the importer,
 * which applies it (MNE-001-1155). Anything else that looks like a correction
 * cannot be applied: it stays a line of its own, warned.
 */
function correctionOf(node: OfxNode, warnings: ColectorAvisos): LineaLeida['correction'] {
  const action = textOf(node, 'CORRECTACTION')?.toUpperCase();
  const target = textOf(node, 'CORRECTFITID');
  if ((action === 'REPLACE' || action === 'DELETE') && target) return { action, target };
  if (action || target) {
    warn(warnings, 'bank.ofx.correction', { line: node.line, action: action ?? 'none', target: target ?? 'none' });
  }
  return undefined;
}

/**
 * The tree of both grammars. An open tag followed by text is an element (its
 * XML closing tag, if any, is consumed); followed by another tag it is an
 * aggregate. A closing tag closes up to its aggregate: anything still open in
 * between was an SGML element written with no value, and its supposed
 * children go back to its parent, so an empty `<MEMO>` swallows nothing.
 */
function parseTree(text: string): OfxNode {
  const start = text.search(/<OFX>/i);
  if (start < 0) throw refusal('not_ofx');

  const root: OfxNode = { name: '#root', children: [], line: 0 };
  const stack: OfxNode[] = [root];
  let line = 1 + newlines(text.slice(0, start));
  let cursor = start;
  let undecided: OfxNode | null = null;

  /** The text before a tag gives its value to the tag just opened, if any. */
  const settle = (between: string): OfxNode | null => {
    const value = between.trim();
    if (!undecided || value === '') return null;
    const element = undecided;
    element.value = decodeEntities(value);
    stack.pop();
    return element;
  };

  TOKEN.lastIndex = start;
  for (let m = TOKEN.exec(text); m !== null; m = TOKEN.exec(text)) {
    const between = text.slice(cursor, m.index);
    line += newlines(between);
    cursor = TOKEN.lastIndex;
    const tagLine = line;
    line += newlines(m[0]);
    if (m[2] === undefined) continue; // a comment or a processing instruction

    const settled = settle(between);
    undecided = null;
    const name = m[2].toUpperCase();
    const top = stack[stack.length - 1];

    if (m[1] === '/') {
      if (settled?.name === name) continue; // XML: `<CODE>0</CODE>`
      const index = stack.map((n) => n.name).lastIndexOf(name);
      if (index < 1) throw refusal('malformed', { tag: name, line: tagLine });
      for (let j = stack.length - 1; j > index; j--) {
        const empty = stack[j];
        const parent = stack[j - 1];
        empty.value ??= '';
        parent.children.splice(parent.children.indexOf(empty) + 1, 0, ...empty.children);
        empty.children = [];
      }
      stack.length = index;
      continue;
    }

    const node: OfxNode = { name, children: [], line: tagLine };
    top.children.push(node);
    if (m[3] === '/') {
      node.value = '';
      continue;
    }
    stack.push(node);
    undecided = node;
  }
  settle(text.slice(cursor));

  if (stack.length > 1) throw refusal('truncated', { tag: stack[stack.length - 1].name });
  return root.children[0];
}

function child(node: OfxNode | undefined, name: string): OfxNode | undefined {
  return node?.children.find((c) => c.name === name);
}

/** Every node of any of the names, in file order. */
function descendants(node: OfxNode | undefined, ...names: string[]): OfxNode[] {
  if (!node) return [];
  return node.children.flatMap((c) => (names.includes(c.name) ? [c] : descendants(c, ...names)));
}

/** A card line as the card prints it: a charge (negative for the holder) raises the debt. */
function inCardFrame(line: LineaLeida): LineaLeida {
  const holder = new Decimal(line.importe);
  return {
    ...line,
    importe: negate(line.importe),
    ...(holder.isZero() ? {} : { tipo: holder.isNegative() ? 'debit' : 'credit' }),
  };
}

/** The same figure with the other sign, written with the decimals it came with. */
function negate(amount: string): string {
  return amount.startsWith('-') ? amount.slice(1) : new Decimal(amount).isZero() ? amount : `-${amount}`;
}

function textOf(node: OfxNode | undefined, name: string): string | undefined {
  const value = child(node, name)?.value?.trim();
  return value === undefined || value === '' ? undefined : value;
}

function asRecord(node: OfxNode): Record<string, unknown> {
  const record: Record<string, unknown> = {};
  for (const c of node.children) record[c.name] = c.value ?? asRecord(c);
  return record;
}

/** `YYYYMMDD[HHMMSS[.XXX]][[offset:TZ]]`, read as the bank's own day. */
function dateOf(raw: string | undefined): string | undefined {
  if (!raw || !/^\d{8}/.test(raw)) return undefined;
  const date = analizarFecha(raw.slice(0, 8), 'YYYYMMDD');
  return date.ok ? date.valor : undefined;
}

/** Signed from the account holder's view; the specification allows a decimal comma and no grouping. */
function amountOf(raw: string | undefined): { ok: true; value: string } | { ok: false } {
  if (!raw) return { ok: false };
  const decimalComma = raw.includes(',') && !raw.includes('.');
  const read = analizarImporte(raw, { separadorDecimal: decimalComma ? ',' : '.', parentesisNegativo: false });
  return read.ok ? { ok: true, value: read.valor } : { ok: false };
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) return String.fromCodePoint(parseInt(entity.slice(2), 16));
    if (entity.startsWith('#')) return String.fromCodePoint(parseInt(entity.slice(1), 10));
    return ENTITIES[entity.toLowerCase()] ?? whole;
  });
}

function newlines(text: string): number {
  let count = 0;
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) count++;
  return count;
}

type OfxRefusal = 'empty' | 'not_ofx' | 'malformed' | 'truncated' | 'no_statement';

function refusal(reason: OfxRefusal, params: Record<string, string | number> = {}): ValidationError {
  return new ValidationError({ key: `error.VALIDATION_ERROR.bank_ofx.${reason}`, params });
}

/**
 * NOTE: a warning is rendered here, in English, as an AppError pins its
 * message in English at construction: the warnings of a read statement are
 * prose, and no service may read the reader's language (E4.2). The key and its Spanish twin
 * are in the catalog for the day the warnings travel keyed to the surface, as
 * `BankAccountWarning` already does for an account.
 */
function warn(warnings: ColectorAvisos, key: TranslationKey, params: Record<string, string | number> = {}): void {
  warnings.agregar(textIn({ key, params }, 'en'));
}
