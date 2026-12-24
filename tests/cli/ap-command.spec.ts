import { describe, it, expect, beforeAll } from 'vitest';
import { Command } from 'commander';
import { auditProgram, DEUDA_DE_LLAVES, esDeudaDeLlave } from '../../src/cli/kernel/audit.js';
import { registerVendorCommand } from '../../src/cli/vendor-command.js';
import { registerBillCommand, parseLineSpec, ivaCreditOf } from '../../src/cli/bill-command.js';
import { registerApCommand } from '../../src/cli/ap-command.js';
import { riskOf, declareRisk } from '../../src/cli/kernel/risk.js';
import { VERBS } from '../../src/cli/kernel/vocabulary.js';

// ============================================================
// The AP families against the rulebook, before the integrator
// wires them into mnemosine.ts. Building the program is enough:
// declareRisk throws at REGISTRATION time, and auditProgram walks
// the tree the same way the shipped CLI is walked.
// ============================================================

const deps = {
  palette: {
    dim: (s: string) => s, bold: (s: string) => s, cyan: (s: string) => s,
    red: (s: string) => s, green: (s: string) => s, yellow: (s: string) => s,
  },
  shutdown: () => undefined,
  reportError: () => undefined,
};

let program: Command;
let violations: ReturnType<typeof auditProgram>;
/**
 * Risk is snapshotted at registration time on purpose: the registry is a
 * module-level map that any suite may reset, so the honest thing to assert on
 * is what THIS program declared when it was built.
 *
 * Este comentario decía además que importar `auditProgram` desde el spec de
 * consistencia arrastraba aquella suite. Ya no: la función vive en
 * `src/cli/kernel/audit.ts`. Ese arrastre no era sólo ruido — la suite
 * arrastrada llama a `resetDeclarations()`, que vacía el registro para el
 * resto del proceso, y sus 20 pruebas corrían cinco veces, una por cada
 * archivo que la importaba.
 */
const risks = new Map<string, ReturnType<typeof riskOf>>();

const LEAVES = [
  'vendor list', 'vendor show', 'vendor create', 'vendor import', 'vendor edit', 'vendor terms set', 'vendor tax set',
  // MNE-001-991 part 2 (#124): the W-9 and the doors of the 1099-NEC.
  'vendor w9 record', 'vendor 1099 generate', 'vendor 1099 list', 'vendor 1099 mark-filed',
  'bill list', 'bill show', 'bill create', 'bill edit', 'bill line set', 'bill approve', 'bill void', 'bill support add',
  // F04: la bandeja de CFDI —por donde entra el mes— y el cuadre del subdiario
  // contra la cuenta de control, que es con lo que se cierra CxP.
  'bill inbox list', 'bill inbox edit', 'bill inbox run',
  // MNE-001-906 (#1075): the answer to a decision one held CFDI waits on.
  'bill inbox answer',
  // MNE-001-1249 (#1442): the way back from a rejection.
  'bill inbox restore',
  // ING-2 (#319, MNE-001-032): the firm's processing rules.
  'bill rule create', 'bill rule list',
  'ap reconcile',
  // MNE-001-432 (#643): the named payables checks.
  'ap check',
];

beforeAll(() => {
  program = new Command('mnemosine');
  registerVendorCommand(program, deps);
  registerBillCommand(program, deps);
  registerApCommand(program, deps);
  violations = auditProgram(program);
  for (const path of LEAVES) risks.set(path, riskOf(find(path)));
});

function find(path: string): Command {
  let node: Command = program;
  for (const token of path.split(' ')) {
    const next = node.commands.find((c) => c.name() === token);
    if (!next) throw new Error(`No command "${path}" (stuck at "${token}")`);
    node = next;
  }
  return node;
}

describe('the rulebook', () => {
  it('registers without declareRisk refusing anything', () => {
    expect(program.commands.map((c) => c.name()).sort()).toEqual(['ap', 'bill', 'vendor']);
  });

  it('passes the consistency audit, save for the key debt it declares', () => {
    // R11 dejó de comprobar las banderas que `declareRisk` inyecta y pasó a
    // comprobar que la hoja HONRE la llave. Las que todavía no la honran
    // están nombradas una a una en DEUDA_DE_LLAVES y la regla las acusa: es
    // deuda declarada, no una violación nueva. Todo lo demás sigue en cero.
    expect(violations.filter((v) => !esDeudaDeLlave(v))).toEqual([]);
    for (const v of violations.filter(esDeudaDeLlave)) {
      expect(DEUDA_DE_LLAVES, `${v.command} acusada y no declarada como deuda`).toContain(v.command);
    }
  });

  it('ends every leaf command in a verb from the closed list', () => {
    const leaves: string[] = [];
    const walk = (cmd: Command, prefix: string[]) => {
      const path = [...prefix, cmd.name()];
      if (cmd.commands.length === 0) leaves.push(path.join(' '));
      for (const child of cmd.commands) walk(child, path);
    };
    for (const child of program.commands) walk(child, []);
    for (const leaf of leaves) {
      const last = leaf.split(' ').pop()!;
      expect(Object.keys(VERBS), leaf).toContain(last);
    }
    expect(leaves.sort()).toEqual([...LEAVES].sort());
  });
});

describe('the bilingual surface', () => {
  const ALIASES: Record<string, string> = {
    vendor: 'proveedor',
    'vendor list': 'listar',
    'vendor show': 'ver',
    'vendor create': 'crear',
    'vendor import': 'importar',
    'vendor edit': 'editar',
    'vendor terms': 'terminos',
    'vendor terms set': 'fijar',
    'vendor tax': 'fiscal',
    'vendor tax set': 'fijar',
    'vendor w9 record': 'registrar',
    'vendor 1099 generate': 'generar',
    'vendor 1099 list': 'listar',
    'vendor 1099 mark-filed': 'marcar-presentado',
    bill: 'factura-proveedor',
    'bill list': 'listar',
    'bill show': 'ver',
    'bill create': 'crear',
    'bill edit': 'editar',
    'bill line': 'linea',
    'bill line set': 'fijar',
    'bill approve': 'aprobar',
    'bill void': 'anular',
    'bill support': 'soporte',
    'bill support add': 'agregar',
    'bill inbox': 'bandeja',
    'bill inbox list': 'listar',
    'bill inbox edit': 'editar',
    'bill inbox answer': 'responder',
    'bill inbox restore': 'restaurar',
    'bill inbox run': 'ejecutar',
    'bill rule': 'regla',
    'bill rule create': 'crear',
    'bill rule list': 'listar',
    ap: 'cxp',
    'ap reconcile': 'conciliar',
    'ap check': 'verificar',
  };

  it('gives every command exactly one Spanish alias', () => {
    for (const [path, alias] of Object.entries(ALIASES)) {
      expect(find(path).aliases(), path).toEqual([alias]);
    }
  });

  it('uses the vocabulary’s Spanish verb for every verb command', () => {
    for (const [path, alias] of Object.entries(ALIASES)) {
      const verb = path.split(' ').pop()!;
      if (VERBS[verb]) expect(alias, path).toBe(VERBS[verb]);
    }
  });

  it('never claims the plural `proveedores`, which the AI-model command already owns', () => {
    // The collision is real and deliberate: `mnemosine providers`·`proveedores`
    // lists MODEL providers. This family takes the singular only.
    const vendor = find('vendor');
    expect(vendor.aliases()).not.toContain('proveedores');
  });
});

describe('safety declarations', () => {
  it('lets the agent read and nothing else', () => {
    const agentAllowed = [
      'vendor list', 'vendor show', 'bill list', 'bill show', 'vendor 1099 list',
      // La bandeja se LEE sin riesgo; ejecutarla crea pasivos y contrapartes.
      'bill inbox list', 'ap reconcile', 'ap check',
    ];
    for (const path of agentAllowed) {
      expect(risks.get(path)?.risk, path).toBe('lectura');
      expect(risks.get(path)?.agentAllowed, path).toBe(true);
    }
    for (const path of [
      'vendor create', 'vendor import', 'vendor edit', 'vendor terms set', 'vendor tax set',
      'vendor w9 record', 'vendor 1099 generate', 'vendor 1099 mark-filed',
      'bill create', 'bill edit', 'bill line set', 'bill approve', 'bill void', 'bill support add',
      // `bill inbox run` contabiliza y puede dar de alta al emisor del CFDI:
      // es la fila que el catálogo marca IA ✗ por el hueco de control.
      'bill inbox run',
      // Who undoes a rejection is a person, never the agent.
      'bill inbox restore',
    ]) {
      expect(risks.get(path)?.agentAllowed, path).toBe(false);
    }
  });

  it('returns a rejected CFDI as a write that says where it runs, takes one id and no selection', () => {
    const back = find('bill inbox restore');
    expect(riskOf(back)).toMatchObject({ risk: 'escritura', remote: 'server' });
    const longs = back.options.map((o) => o.long);
    expect(longs).toContain('--reason');
    for (const batch of ['--bulk', '--query', '--action']) expect(longs).not.toContain(batch);
  });

  it('declares approval irreversible: it posts to the ledger', () => {
    expect(risks.get('bill approve')?.risk).toBe('irreversible');
  });

  it('declares the void irreversible, with the three flags, a required reason and a key it does not need', () => {
    expect(risks.get('bill void')?.risk).toBe('irreversible');
    const options = find('bill void').options;
    expect(options.map((o) => o.long)).toEqual(expect.arrayContaining(['--dry-run', '--yes', '--idempotency-key', '--reason', '--json']));
    const key = riskOf(find('bill void'))?.llave;
    expect(key !== undefined && 'innecesaria' in key).toBe(true);
    expect(DEUDA_DE_LLAVES).not.toContain('bill void');
  });

  it('declares the support of a bill irreversible, with the three flags and a key it does not need', () => {
    expect(risks.get('bill support add')?.risk).toBe('irreversible');
    const options = find('bill support add').options;
    expect(options.map((o) => o.long)).toEqual(expect.arrayContaining([
      '--dry-run', '--yes', '--idempotency-key', '--cfdi', '--customs-number', '--customs-date', '--customs-vat',
      '--foreign-receipt', '--receipt-date', '--receipt-vat', '--reopen', '--json',
    ]));
    const key = riskOf(find('bill support add'))?.llave;
    expect(key !== undefined && 'innecesaria' in key).toBe(true);
    expect(DEUDA_DE_LLAVES).not.toContain('bill support add');
  });

  it('says the truth about the key it accepts, and R11 does NOT accuse it', () => {
    // LA VERSIÓN ANTERIOR NO PODÍA FALLAR: comprobaba banderas que
    // `declareRisk` acaba de INYECTAR (risk.ts), o sea su propio efecto
    // secundario. Lo que sí puede fallar es qué hace la hoja con la llave.
    const longs = find('bill approve').options.map((o) => o.long);
    expect(longs).toEqual(expect.arrayContaining(['--dry-run', '--yes']));

    // Y LO QUE DICE ES QUE NO LE HACE FALTA, no que un reintento reescribe.
    // Esta prueba afirmaba lo segundo, y el propio fuente de la hoja lo
    // desmentía: `bill approve` ya escribe su aviso «--idempotency-key was not
    // needed: approval is idempotent behind the bill status and its
    // journal_entry_id». La aprobación es idempotente por el ESTADO de la
    // factura, así que un reintento no reconoce el pasivo dos veces.
    //
    // De ahí la tercera respuesta de `Llave`: `{ innecesaria }` mantiene la
    // bandera funcionando (el guion que ya la pasa sigue corriendo), la ayuda
    // dice que no hace falta en vez de prometer el resultado grabado, y R11 no
    // la acusa porque no hay de qué acusarla.
    const llave = riskOf(find('bill approve'))?.llave;
    expect(llave !== undefined && 'innecesaria' in llave, 'declara que no le hace falta').toBe(true);
    expect(DEUDA_DE_LLAVES).not.toContain('bill approve');
    const ayuda = find('bill approve').options.find((o) => o.long === '--idempotency-key')?.description;
    expect(ayuda).toContain('not needed');
    expect(ayuda).not.toContain('returns the recorded result');
  });

  it('would REFUSE to ship if someone let the agent approve a bill', () => {
    expect(() =>
      declareRisk(new Command('bill approve'), { risk: 'irreversible', agent: true })
    ).toThrow(/permission must never depend on the value of a flag/);
  });

  it('offers no way to set bank details anywhere in the vendor family', () => {
    // The bank-change gate needs a pending state, out-of-band verification and
    // a second approver. Until those exist, a flag that looks like the gate is
    // worse than no flag at all.
    const banky = /clabe|routing|bank/i;
    for (const cmd of [find('vendor create'), find('vendor import'), find('vendor edit'), find('vendor terms set'), find('vendor tax set'), find('vendor w9 record')]) {
      expect(cmd.options.filter((o) => banky.test(o.long ?? '')), cmd.name()).toEqual([]);
    }
  });
});

describe('list commands can be paged and formatted', () => {
  it('carries --limit and --format, so nothing truncates silently', () => {
    for (const path of ['vendor list', 'bill list']) {
      const longs = find(path).options.map((o) => o.long);
      expect(longs, path).toEqual(expect.arrayContaining(['--limit', '--format', '--json', '--offset']));
    }
  });

  it('reads bill dates as the DOCUMENT date by default', () => {
    const basis = find('bill list').options.find((o) => o.long === '--date-basis');
    expect(basis?.defaultValue).toBe('document');
  });

  it('applies that default to the PARSED value, not only to the help text', () => {
    // Commander copies an option's default into the parsed values when the
    // option is registered, so rewriting `defaultValue` afterwards changes
    // what `--help` prints and nothing else. Asserting on defaultValue alone
    // let `bill list --since` run on the posting date, which hides every
    // unapproved bill — the ones somebody still has to act on.
    expect(find('bill list').opts().dateBasis).toBe('document');
  });
});

describe('parseLineSpec', () => {
  it('reads the canonical ";" form (#327)', () => {
    expect(parseLineSpec('account=5100;qty=2;price=350.00;tax-amount=112')).toEqual({
      account: '5100', qty: '2', price: '350.00', 'tax-amount': '112',
    });
  });

  it('still reads the legacy comma form a person types', () => {
    expect(parseLineSpec('account=5100,qty=2,price=350.00,tax=112')).toEqual({
      account: '5100', qty: '2', price: '350.00', tax: '112',
    });
  });

  it('keeps an "=" inside a value', () => {
    expect(parseLineSpec('account=5100,description=a=b').description).toBe('a=b');
  });

  it('reads vat=, the regime the line states (decision review #1511)', () => {
    expect(parseLineSpec('account=6100;price=1000;vat=exento')).toEqual({ account: '6100', price: '1000', vat: 'exento' });
  });

  it('refuses a fragment that is not key=value rather than guessing', () => {
    expect(() => parseLineSpec('5100,2,350')).toThrow(/key=value/);
  });

  it('reads a line\'s own VAT destination, and empty follows the account (decision review #1516)', () => {
    expect(ivaCreditOf(parseLineSpec('account=6300;price=100;iva-credit=Exempt_Only')['iva-credit'])).toBe('exempt_only');
    expect(ivaCreditOf('')).toBeNull();
    expect(ivaCreditOf(undefined)).toBeNull();
    expect(() => ivaCreditOf('exempt')).toThrow(/taxed_only, exempt_only/);
  });
});
