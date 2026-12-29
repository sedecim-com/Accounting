import * as readline from 'node:readline/promises';
import { cashFindingMessage, withCashFindingMessage } from '../i18n/cash-finding-text.js';
import { getLanguage } from '../i18n/index.js';
import type { Command } from 'commander';
import { BillStatus } from '../types/index.js';
import { query } from '../database/connection.js';
import { NotFoundError, textIn } from '../utils/errors.js';
import { bootstrapTenant } from '../ai/context.js';
import { resolveReviewer } from '../ai/draft-service.js';
import { attestEntryAsync } from '../services/accounting/posting.js';
import { resolveBill } from '../services/ap/bill-service.js';
import { resolverCuentaBancaria } from '../services/banking/bank-statement-service.js';
import {
  recordVendorPayment,
  applyVendorPayment,
  unapplyVendorPayment,
  reverseVendorPayment,
  type VendorUnapplyResult,
  type VendorReverseResult,
  type EntradaPago,
  type ResultadoPago,
  type ResultadoAplicacionProveedor,
} from '../services/payments/payment-service.js';
import type { Palette } from './palette.js';
import {
  declareRisk,
  gateMutation,
  render,
  withContext,
  withOutput,
  resolveActiveEntity,
  requireExplicitEntity,
  blockedByState,
  abortedByUser,
  usageError,
  exitCodeFor,
} from './kernel/index.js';
import { confirmarConReintento, noEntendi, yesNoPrompt } from './kernel/confirmacion.js';
import { conLlave, mirarLlave, hashDeCarga, cargaDelOperador } from '../services/idempotency/idempotency-store.js';
import { todayFor } from '../services/policy/today.js';
import { terminalText } from '../utils/printable-text.js';
import { getVendorPayment, type VendorPaymentDetail } from '../services/payments/vendor-payment-detail.js';
import { completePaymentTrace } from '../services/payments/payment-trace-service.js';
import { VENDOR_PAYMENT_METHODS } from '../services/payments/payment-method.js';
import { statedMethod, type AskText } from './payment-method-option.js';
import { listedTraceFields, sayOwnAccount, warnUntracedPayment, writeTraceCompletion } from './trace-completion-output.js';
import { argumentByKey, describeCommand, optionByKey } from './kernel/index.js';
import { t } from '../i18n/index.js';
import { FOREIGN_BANK_CODE } from '../services/sat/anexo24/official-enumerations.js';

// ============================================================
// mnemosine payment
//
// El dinero que sale (`payment`, a proveedores), sobre
// services/payments/payment-service.ts — el mismo camino que toma la API.
// El que entra vive en receipt-command.ts (F03): el cobro dejó de ser una
// sola hoja y se llevó su familia entera.
//
// POR QUÉ EXISTEN. Registrar el cobro o el pago no es papeleo: es el acto que
// RECONOCE EL IVA de un CFDI a crédito. Bajo PPD el IVA acreditable espera en
// la 1135 hasta que se paga, y el trasladado espera en la 2125 hasta que se
// cobra. Hasta ahora esas dos funciones sólo se invocaban desde dos rutas
// REST, así que quien operaba por terminal —que es la tesis del producto—
// dejaba ambos impuestos aparcados para siempre.
//
// LOS NOMBRES SALEN DEL CATÁLOGO, no de la comodidad: `payment create` y
// `receipt record` son las filas que docs/cli-command-catalog.md ya tenía
// reservadas, y sus verbos están en la lista cerrada del núcleo. Se evitó a
// propósito llamarlo `pay` o `collect`: mnemosine no paga ni cobra nada —no
// tiene conexión con ningún banco—, registra que alguien lo hizo. El endpoint
// que decía programar pagos se retiró justamente por prometer un acto que no
// ejecutaba.
// ============================================================

export interface PaymentCommandDeps {
  palette: Palette;
  shutdown: (code: number) => Promise<void> | void;
  reportError: (err: unknown) => void;
  home?: string;
  /** Costura de prueba para la confirmación. */
  confirm?: (question: string) => Promise<boolean>;
  /** Test seam of the question for `--method`. */
  askMethod?: AskText;
}

interface CommonOpts {
  entity?: string;
  tenant?: string;
  user?: string;
  json?: boolean;
  yes?: boolean;
  dryRun?: boolean;
  /** El núcleo la inyecta en toda hoja irreversible; aquí se LEE (T3). */
  idempotencyKey?: string;
}

interface ShowOpts extends CommonOpts {
  format?: string;
  output?: string;
  fields?: string | boolean;
  quiet?: boolean;
}

interface MontoOpts extends CommonOpts {
  amount: string;
  date?: string;
  /** Never assumed: `statedMethod` fills it before anything is read. */
  method?: string;
  bank?: string;
  reference?: string;
  memo?: string;
  discount?: string;
  /** F07d · el rastro que la póliza del Anexo 24 declara. Ver `rastroFlags`. */
  checkNumber?: string;
  toAccount?: string;
  toBank?: string;
  toForeignBank?: string;
  /** MNE-001-955 · what the bank took, through an account in another currency. */
  bankAmount?: string;
}

interface AplicarOpts extends CommonOpts {
  bill?: string[];
  amount?: string[];
  discount?: string[];
  mode?: string;
  shortPayReason?: string;
  date?: string;
}

/** `--bill A --amount 100 --bill B --amount 50` se lee por posición. */
const acumular = (valor: string, previo: unknown): string[] => [...((previo as string[] | undefined) ?? []), valor];

/** Un gasto se paga cuando su pasivo ya está en el mayor. */
const PAGABLES = ['approved', 'posted', 'partially_paid'] as const;

// ============================================================
// EJEMPLOS · invocaciones copiables, con datos mexicanos
//
// Los dos folios de esta familia NO son el mismo: un gasto es BILL-AAAA-NNNNN
// y un pago a proveedor es VPMT-AAAA-NNNNN (`PMT-` es el cobro del cliente,
// otra familia). Confundirlos es el error que más cuesta aquí, así que cada
// ejemplo escribe el suyo entero.
//
// `--bill` y `--amount` de `payment apply` se leen POR POSICIÓN: el primer
// --amount es del primer --bill. Prosa en inglés (idioma del nodo), datos
// mexicanos.
// ============================================================
const EJEMPLOS = {
  create: `
Examples:
  # Record a transfer that already left the bank, against one approved bill.
  mnemosine payment create BILL-2026-00007 --amount 16820.00 --date 2026-07-31 --method spei
  # Pay early and take the discount the terms allow: 820.00 of liability that no cash extinguishes.
  mnemosine payment create BILL-2026-00007 --amount 16000.00 --method spei --discount 820.00 --memo "Pronto pago 2/10 Net 30"
  # A cheque: the IVA of the bill waits until the bank cashes it.
  mnemosine payment create BILL-2026-00007 --amount 16820.00 --method check --check-number 0001234
  # See the effect on the bill and on the ledger, writing nothing.
  mnemosine payment create BILL-2026-00007 --amount 16820.00 --method spei --dry-run
`,
  apply: `
Examples:
  # Split one transfer across two open bills. --bill and --amount pair up IN ORDER.
  mnemosine payment apply VPMT-2026-00019 --bill BILL-2026-00007 --amount 12000.00 --bill BILL-2026-00011 --amount 8500.00
  # Apply less than the balance and leave the bill open for the rest.
  mnemosine payment apply VPMT-2026-00019 --bill BILL-2026-00007 --amount 9000.00 --mode partial
  # Close a bill short: what is unpaid stops being owed, so it needs a written reason.
  mnemosine payment apply VPMT-2026-00019 --bill BILL-2026-00007 --amount 15900.00 --mode residual --short-pay-reason "Nota de credito que el proveedor nunca emitio"
  # Dated: the entry, the application and the bill's last payment carry May 10, and so does the IVA it credits.
  mnemosine payment apply VPMT-2026-00019 --bill BILL-2026-00007 --amount 12000.00 --date 2026-05-10
`,
  unapply: `
Examples:
  # A duplicated transfer landed on the wrong bill: undo it today, the bill is owed again.
  mnemosine payment unapply VPMT-2026-00020 --bill BILL-2026-00007 --reason "Duplicate SPEI transfer"
  # Date it inside the month still being closed, and look first.
  mnemosine payment unapply VPMT-2026-00020 --bill BILL-2026-00007 --reason "Duplicate SPEI transfer" --date 2026-07-31 --dry-run
`,
  reverse: `
Examples:
  # The duplicated transfer came back: look first, then undo the payment on the day it returned.
  mnemosine payment reverse VPMT-2026-00020 --reason "Duplicate SPEI transfer returned" --date 2026-07-31 --dry-run
  mnemosine payment reverse VPMT-2026-00020 --reason "Duplicate SPEI transfer returned" --date 2026-07-31
`,
} as const;

export function registerPaymentCommands(program: Command, deps: PaymentCommandDeps): void {
  const run = async (fn: () => Promise<void>): Promise<void> => {
    try {
      await fn();
      await deps.shutdown(0);
    } catch (err) {
      deps.reportError(err);
      await deps.shutdown(exitCodeFor(err));
    }
  };

  const writeEntityOf = async (opts: CommonOpts) => {
    bootstrapTenant(opts.tenant);
    return requireExplicitEntity(
      { entity: opts.entity },
      { home: deps.home, warn: (m) => process.stderr.write(deps.palette.yellow(`${m}\n`)) }
    );
  };

  const confirmOrAbort = async (opts: CommonOpts, question: string): Promise<void> => {
    if (opts.yes) return;
    if (deps.confirm) {
      if (await deps.confirm(question)) return;
      throw abortedByUser();
    }
    if (!process.stdin.isTTY) {
      throw abortedByUser({ key: 'ap.payment.confirm.no_terminal', params: { question } });
    }
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
    try {
      const veredicto = await confirmarConReintento(
        (p) => rl.question(p).catch(() => null),
        yesNoPrompt(question)
      );
      if (veredicto.si) return;
      throw abortedByUser(
        veredicto.incomprendida !== undefined
          ? { key: 'bank.confirm.taken_as_no', params: { reason: noEntendi(veredicto.incomprendida) } }
          : undefined
      );
    } finally {
      rl.close();
    }
  };

  const montoFlags = (cmd: Command): Command => {
    optionByKey(cmd, '--amount <amount>', 'help.payment.create.option.amount', { mandatory: true });
    optionByKey(cmd, '--date <date>', 'help.payment.create.option.date');
    optionByKey(cmd, '--method <method>', 'help.payment.create.option.method');
    optionByKey(cmd, '--bank <account>', 'help.payment.create.option.bank');
    return optionByKey(cmd, '--json', 'help.payment.create.option.json');
  };

  // EL RASTRO DE PAGO (F07d). Cuatro banderas que no cambian ni un asiento y
  // sin las cuales la póliza del Anexo 24 no se puede emitir: el nodo de pago
  // exige de dónde salió el dinero y a dónde fue.
  //
  // SE CAPTURA AQUÍ, EN EL MISMO ACTO EN QUE SE REGISTRA EL PAGO, y no en una
  // pantalla posterior de «completar datos fiscales». La razón es práctica:
  // dentro de tres meses, cuando toque emitir las pólizas del periodo, nadie
  // se acuerda de a qué cuenta se transfirió; hoy el que teclea tiene el
  // comprobante del banco delante. Un dato fiscal que se pide tarde se
  // inventa o se deja vacío.
  //
  // `--check-number` es la grafía que el catálogo ya reserva (fila
  // `entry support add`, docs/cli-command-catalog.md:459); las otras tres son
  // altas al diccionario de §3 y se proponen como tales en el informe. La
  // cuenta de ORIGEN no lleva bandera propia: es `--bank`, que ya existe, y
  // de ella salen CtaOri y BancoOriNal (bank_accounts.sat_bank_code, F05).
  const rastroFlags = (cmd: Command): Command => {
    optionByKey(cmd, '--check-number <number>', 'help.payment.create.option.check_number');
    optionByKey(cmd, '--to-account <number>', 'help.payment.create.option.to_account');
    optionByKey(cmd, '--to-bank <code>', 'help.payment.create.option.to_bank');
    return optionByKey(cmd, '--to-foreign-bank <name>', 'help.payment.create.option.to_foreign_bank');
  };

  // ============================================================
  // payment · lo que sale
  // ============================================================
  const payment = describeCommand(program.command('payment').alias('pago'), 'help.payment.description');

  const create = describeCommand(payment.command('create').alias('crear'), 'help.payment.create.description');
  argumentByKey(create, '<bill>', 'help.payment.create.argument.bill');
  rastroFlags(montoFlags(create));
  optionByKey(create, '--discount <amount>', 'help.payment.create.option.discount');
  optionByKey(create, '--memo <text>', 'help.payment.create.option.memo');
  // MNE-001-955: what the bank took, for a payment through an account in another currency.
  optionByKey(create, '--bank-amount <amount>', 'help.payment.create.option.bank_amount');
  withContext(create);
  // Mueve saldo y postea al mayor: el núcleo añade --dry-run, --yes e
  // --idempotency-key, y se niega a que la IA lo invoque.
  declareRisk(create, {
    risk: 'irreversible',
    llave: { scope: 'payment create' },
    agent: false,
    writes:
      'vendor_payments (with check_number and the destination account), payment_applications, ' +
      'bills.amount_due, journal_entries',
  });
  create.addHelpText('after', EJEMPLOS.create);
  create.action((ref: string, opts: MontoOpts) =>
    run(async () => {
      // On the options, so the idempotency key covers the method that was answered (MNE-001-1333).
      const method = (opts.method = await statedMethod(opts, VENDOR_PAYMENT_METHODS, deps.askMethod));
      const ctx = await writeEntityOf(opts);
      const target = await resolveBill(ctx.entityId, ref);

      if (!PAGABLES.includes(target.status as (typeof PAGABLES)[number])) {
        throw blockedByState({
          key: 'ap.payment.create.not_payable',
          params: {
            bill: target.bill_number,
            status: target.status,
            reason:
              target.status === BillStatus.PAID
                ? 'paid'
                : target.status === BillStatus.DRAFT || target.status === BillStatus.PENDING_APPROVAL
                  ? 'unapproved'
                  : 'other',
            payable: PAGABLES.join(', '),
          },
        });
      }

      const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
      // By name or id, scoped to the entity in the SQL (#327): a raw name used to
      // reach the INSERT and surface Postgres' uuid syntax error. The name is
      // echoed because a fragment may match an account the operator did not mean.
      const bank = opts.bank ? await resolverCuentaBancaria(ctx.entityId, opts.bank) : null;
      if (bank) process.stderr.write(deps.palette.dim(`${t('ap.payment.bank_account', { name: bank.account_name })}\n`));
      const entrada: EntradaPago = {
        entityId: ctx.entityId,
        paymentAmount: opts.amount,
        paymentDate: opts.date ?? (await hoy(ctx)),
        paymentMethod: method,
        bankAccountId: bank?.id ?? null,
        ...(opts.bankAmount === undefined ? {} : { bankAmount: opts.bankAmount }),
        memo: opts.memo ?? null,
        checkNumber: opts.checkNumber ?? null,
        cuentaDestino: opts.toAccount ?? null,
        bancoDestinoSat: opts.toBank ?? null,
        bancoDestinoExtranjero: opts.toForeignBank ?? null,
        applications: [
          { documentId: target.id, amountApplied: opts.amount, discountAmount: opts.discount },
        ],
      };

      await ejecutar({
        opts, deps, entrada, reviewer: reviewer.userId, ctx,
        // La carga es el PAGO ENTERO, no sólo el importe: pagar 3,000 por
        // SPEI a una cuenta y 3,000 en cheque a otra son actos distintos, y
        // devolverle al segundo el resultado del primero escondería un pago
        // tras una llave reutilizada. Con la carga completa, `conLlave` acusa
        // el reuso (salida 6) en vez de callar.
        llave: {
          scope: 'payment create',
          // LA CARGA ES TODO LO QUE TECLEÓ EL OPERADOR, no una lista a mano.
          // Enumerarla campo a campo dejaba fuera `memo`, `--to-bank` y
          // `--to-foreign-bank`, que SÍ se persisten: dos pagos con la misma
          // llave y distinto banco destino compartían hash, y al segundo se le
          // devolvía el resultado del primero — un pago escondido tras una
          // llave reutilizada. `cargaDelOperador` recorre las banderas y
          // excluye sólo el contexto, así que una bandera nueva entra sola.
          payloadHash: hashDeCarga(target.id, cargaDelOperador(opts as unknown as Record<string, unknown>)),
        },
        registrar: recordVendorPayment,
        etiqueta: target.bill_number,
        moneda: target.currency_code,
        pregunta: (d, account) =>
          t('ap.payment.create.confirm', {
            amount: opts.amount,
            currency: target.currency_code,
            bill: target.bill_number,
            before: d.saldoAnterior,
            after: d.saldoNuevo,
            bank: account ? 'given' : 'none',
            bankName: account ?? '',
            entity: ctx.entityName,
          }),
        confirmOrAbort,
      });
    })
  );

  // ---- payment apply ------------------------------------------------
  //
  // La fila que faltaba, y por qué faltaba. Hasta hoy el único instante en que
  // un pago podía tocar un gasto era el de registrarlo: `payment create` nace
  // ya apuntando a una factura. Pero una tesorería real transfiere PRIMERO
  // —un importe global al proveedor, cerrando la semana— y decide DESPUÉS
  // contra cuáles de sus seis facturas abiertas iba. Ese dinero quedaba como
  // anticipo a proveedores (1150) sin forma de repartirlo nunca.
  //
  // Los tres repartos que el catálogo promete:
  //   · PARCIAL     — se aplica de menos y el gasto sigue abierto por el resto.
  //   · DESCUENTO   — el pronto pago extingue más pasivo que el efectivo.
  //   · PAGO CORTO  — `--mode residual`: el gasto se CIERRA pagando de menos y
  //                   lo que falta deja de deberse. Exige motivo escrito, y la
  //                   cuenta a la que va ese saldo la decide el panel
  //                   (`pago_corto_residual`), no este comando.
  const apply = describeCommand(payment.command('apply').alias('aplicar'), 'help.payment.apply.description');
  argumentByKey(apply, '<payment>', 'help.payment.apply.argument.payment');
  optionByKey(apply, '--bill <ref...>', 'help.payment.apply.option.bill', { parser: acumular });
  optionByKey(apply, '--amount <amount...>', 'help.payment.apply.option.amount', { parser: acumular });
  optionByKey(apply, '--discount <amount...>', 'help.payment.apply.option.discount', { parser: acumular });
  optionByKey(apply, '--mode <mode>', 'help.payment.apply.option.mode', { defaultValue: 'partial' });
  optionByKey(apply, '--short-pay-reason <text>', 'help.payment.apply.option.short_pay_reason');
  optionByKey(apply, '--date <date>', 'help.payment.apply.option.date');
  optionByKey(apply, '--json', 'help.payment.apply.option.json');
  withContext(apply);
  declareRisk(apply, {
    risk: 'irreversible',
    llave: { sinLlave: { key: 'ap.payment.apply.retry_reapplies' } },
    agent: false,
    writes: 'payment_applications, bills.amount_due, journal_entries',
  });
  apply.addHelpText('after', EJEMPLOS.apply);
  apply.action((ref: string, opts: AplicarOpts) =>
    run(async () => {
      const { dryRun } = gateMutation(apply, opts as unknown as Record<string, unknown>);
      const p = deps.palette;
      const bills = opts.bill ?? [];
      const amounts = opts.amount ?? [];
      if (bills.length === 0) {
        throw usageError({ key: 'ap.payment.apply.bill_missing' });
      }
      // El emparejamiento es POSICIONAL, así que un descuadre de longitudes no
      // se puede adivinar: aplicar 100 al gasto equivocado es peor que fallar.
      if (bills.length !== amounts.length) {
        throw usageError({ key: 'ap.payment.apply.pairs_mismatch', params: { bills: bills.length, amounts: amounts.length } });
      }
      if (opts.discount && opts.discount.length > bills.length) {
        throw usageError({
          key: 'ap.payment.apply.discounts_excess',
          params: { discounts: opts.discount.length, bills: bills.length },
        });
      }
      if (opts.mode !== 'partial' && opts.mode !== 'residual') {
        throw usageError({ key: 'ap.payment.apply.mode_invalid', params: { mode: String(opts.mode) } });
      }
      // Se traduce a la unión en vez de afirmarla con `as`.
      //
      // Commander entrega `string`, y descartar dos literales de `string`
      // sigue dejando `string`: el rechazo de arriba no estrecha nada que el
      // compilador pueda usar. Un `as 'partial' | 'residual'` habría callado
      // al compilador tapando justo eso — el día que alguien borrara el
      // guardia, la aserción seguiría compilando y el modo inválido llegaría
      // vivo al servicio. Esta línea no puede producir un valor que la unión
      // no admita, con guardia o sin él.
      const modo: 'partial' | 'residual' = opts.mode === 'residual' ? 'residual' : 'partial';

      const ctx = await writeEntityOf(opts);
      // MNE-001-678: resolved once, so the preview and the write cannot disagree at midnight.
      const date = opts.date ?? (await hoy(ctx));
      const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
      const pago = await resolveVendorPayment(ctx.entityId, ref);

      const aplicaciones = [];
      for (let i = 0; i < bills.length; i++) {
        const target = await resolveBill(ctx.entityId, bills[i]);
        if (!PAGABLES.includes(target.status as (typeof PAGABLES)[number])) {
          throw blockedByState({
            key: 'ap.payment.apply.not_applicable',
            params: { bill: target.bill_number, status: target.status, payable: PAGABLES.join(', ') },
          });
        }
        aplicaciones.push({
          documentId: target.id,
          amountApplied: amounts[i],
          discountAmount: opts.discount?.[i],
        });
      }

      // Sin aserción de tipo: el rechazo de arriba ya estrechó `opts.mode` a
      // las dos grafías válidas, y el linter lo demuestra marcando el `as`
      // como innecesario. Un `as` aquí habría escondido el día en que alguien
      // borrara ese guardia.
      const opciones = { modo, shortPayReason: opts.shortPayReason, date };

      // La vista previa recorre EL MISMO código y revierte: lo que el motor
      // rechazaría se rechaza antes de preguntar nada.
      const previo = await applyVendorPayment(ctx.entityId, pago.id, aplicaciones, reviewer.userId, {
        ...opciones,
        dryRun: true,
      });
      if (dryRun) {
        imprimirAplicacion(previo, p, true, opts.json === true);
        process.stderr.write(p.dim(`${t('ap.payment.dry_run')}\n`));
        return;
      }

      await confirmOrAbort(
        opts,
        t('ap.payment.apply.confirm', {
          count: previo.documentos.length,
          payment: pago.payment_number,
          date: previo.date,
          entity: ctx.entityName,
          writeOff: previo.condonado !== '0.00' ? 'yes' : 'none',
          amount: previo.condonado,
        })
      );

      const result = await applyVendorPayment(
        ctx.entityId, pago.id, aplicaciones, reviewer.userId, opciones
      );
      if (result.attestation) {
        attestEntryAsync(ctx.tenantId, result.attestation.entityId, result.attestation.entryId);
      }
      imprimirAplicacion(result, p, false, opts.json === true);
    })
  );

  // ---- payment unapply ----------------------------------------------
  //
  // The way back from `apply` (#98): a duplicated transfer applied to a bill
  // left it 'paid' for ever. Unapplying is a NEW dated event, never a DELETE:
  // the bill is owed again and the cash goes back on account.
  const unapply = describeCommand(
    payment.command('unapply').alias('desaplicar'),
    'help.payment.unapply.description'
  );
  argumentByKey(unapply, '<payment>', 'help.payment.unapply.argument.payment');
  optionByKey(unapply, '--bill <ref>', 'help.payment.unapply.option.bill', { mandatory: true });
  optionByKey(unapply, '--reason <text>', 'help.payment.unapply.option.reason', { mandatory: true });
  optionByKey(unapply, '--date <date>', 'help.payment.unapply.option.date');
  optionByKey(unapply, '--json', 'help.payment.unapply.option.json');
  withContext(unapply);
  declareRisk(unapply, {
    risk: 'irreversible',
    llave: { scope: 'payment unapply' },
    agent: false,
    writes: 'payment_applications (closure), bills.amount_due, journal_entries',
  });
  unapply.addHelpText('after', EJEMPLOS.unapply);
  unapply.action((ref: string, opts: CommonOpts & { bill: string; reason: string; date?: string }) =>
    run(async () => {
      const { dryRun } = gateMutation(unapply, opts as unknown as Record<string, unknown>);
      const p = deps.palette;
      const ctx = await writeEntityOf(opts);
      const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
      const vp = await resolveVendorPayment(ctx.entityId, ref);
      const bill = await resolveBill(ctx.entityId, opts.bill);
      // MNE-001-678: resolved once, as `payment apply` does.
      const args = { billId: bill.id, reason: opts.reason, date: opts.date ?? (await hoy(ctx)) };
      // The key is looked at BEFORE the preview: after the first unapply there
      // is no live application left, so a retry would die in the preview and
      // never reach the recorded result.
      const key = {
        scope: 'payment unapply',
        clave: dryRun ? undefined : opts.idempotencyKey,
        payloadHash: hashDeCarga(vp.id, cargaDelOperador(opts as unknown as Record<string, unknown>)),
      };
      const recorded = await mirarLlave<{ result: VendorUnapplyResult }>({ tenantId: ctx.tenantId }, key);

      let result: VendorUnapplyResult;
      if (recorded) {
        result = recorded.result;
      } else {
        const preview = await unapplyVendorPayment(ctx.entityId, vp.id, args, reviewer.userId, { dryRun: true });
        if (!dryRun) {
          await confirmOrAbort(
            opts,
            t('ap.payment.unapply.confirm', {
              amount: preview.unapplied,
              payment: vp.payment_number,
              bill: preview.document.numero,
              date: preview.date,
              before: preview.document.saldoAnterior,
              after: preview.document.saldoNuevo,
            })
          );
        }
        const act = dryRun
          ? { repetido: false, resultado: { result: preview } }
          : await conLlave({ tenantId: ctx.tenantId, entityId: ctx.entityId }, key, async () => ({
              result: await unapplyVendorPayment(ctx.entityId, vp.id, args, reviewer.userId),
            }));
        result = act.resultado.result;
        if (!dryRun && !act.repetido) {
          attestEntryAsync(ctx.tenantId, result.attestation.entityId, result.attestation.entryId);
        }
      }
      if (recorded) {
        process.stderr.write(p.yellow(`${t('ap.payment.unapply.idempotency_hit', { key: opts.idempotencyKey ?? '' })}\n`));
      }

      if (opts.json) {
        render([{
          payment_number: result.paymentNumber, bill: result.document.numero, date: result.date,
          unapplied: result.unapplied, discount_returned: result.discountReturned,
          iva_reparked: result.ivaReparked, on_account_after: result.remainingOnAccount,
          journal_entry: dryRun ? null : result.journalEntry.entry_number, dry_run: dryRun,
        }], { json: true });
      } else {
        const head = t('ap.payment.unapply.result', {
          mode: dryRun ? 'dry_run' : 'done',
          payment: p.bold(result.paymentNumber),
          bill: p.bold(result.document.numero),
        });
        const detail = t('ap.payment.unapply.detail', {
          before: result.document.saldoAnterior,
          after: result.document.saldoNuevo,
          onAccount: result.remainingOnAccount,
        });
        process.stdout.write(
          (dryRun ? head : `${p.green('✔')} ${head}`) + ' ' +
            p.dim(detail + (dryRun ? '' : ` · ${t('ap.payment.entry', { entry: result.journalEntry.entry_number })}`)) + '\n'
        );
      }
      if (dryRun) process.stderr.write(p.dim(`${t('ap.payment.dry_run')}\n`));
    })
  );

  // ---- payment reverse ----------------------------------------------
  //
  // The transfer came back (#98 · MNE-001-128): the payment itself is undone,
  // not only its applications. Every entry it posted gets a dated mirror, the
  // bills it settled are owed again and the payment turns 'reversed'.
  const reverse = describeCommand(payment.command('reverse').alias('reversar'), 'help.payment.reverse.description');
  argumentByKey(reverse, '<payment>', 'help.payment.reverse.argument.payment');
  optionByKey(reverse, '--reason <text>', 'help.payment.reverse.option.reason', { mandatory: true });
  optionByKey(reverse, '--date <date>', 'help.payment.reverse.option.date');
  optionByKey(reverse, '--json', 'help.payment.reverse.option.json');
  withContext(reverse);
  declareRisk(reverse, {
    risk: 'irreversible',
    llave: { scope: 'payment reverse' },
    agent: false,
    writes: 'vendor_payments.status, payment_applications (closure), bills.amount_due, reversing journal_entries',
  });
  reverse.addHelpText('after', EJEMPLOS.reverse);
  reverse.action((ref: string, opts: CommonOpts & { reason: string; date?: string }) =>
    run(async () => {
      const { dryRun } = gateMutation(reverse, opts as unknown as Record<string, unknown>);
      const p = deps.palette;
      const ctx = await writeEntityOf(opts);
      const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
      const vp = await resolveVendorPayment(ctx.entityId, ref);
      // MNE-001-745: resolved once, as `payment unapply` does, so midnight cannot split preview and write.
      const args = { reason: opts.reason, date: opts.date ?? (await hoy(ctx)) };
      // Looked at BEFORE the preview, as in `payment unapply`: once reversed
      // the payment admits no event, so a retry would die in the preview.
      const key = {
        scope: 'payment reverse',
        clave: dryRun ? undefined : opts.idempotencyKey,
        payloadHash: hashDeCarga(vp.id, cargaDelOperador(opts as unknown as Record<string, unknown>)),
      };
      const recorded = await mirarLlave<{ result: VendorReverseResult }>({ tenantId: ctx.tenantId }, key);

      let result: VendorReverseResult;
      if (recorded) {
        result = recorded.result;
        process.stderr.write(p.yellow(`${t('ap.payment.reverse.idempotency_hit', { key: opts.idempotencyKey ?? '' })}\n`));
      } else {
        const preview = await reverseVendorPayment(ctx.entityId, vp.id, args, reviewer.userId, { dryRun: true });
        if (!dryRun) {
          await confirmOrAbort(
            opts,
            t('ap.payment.reverse.confirm', {
              payment: vp.payment_number,
              date: preview.date,
              entries: preview.reversals.length,
              bills: preview.documents.length,
            })
          );
        }
        const act = dryRun
          ? { repetido: false, resultado: { result: preview } }
          : await conLlave({ tenantId: ctx.tenantId, entityId: ctx.entityId }, key, async () => ({
              result: await reverseVendorPayment(ctx.entityId, vp.id, args, reviewer.userId),
            }));
        result = act.resultado.result;
        if (!dryRun && !act.repetido) {
          for (const a of result.attestations) attestEntryAsync(ctx.tenantId, a.entityId, a.entryId);
        }
      }

      if (opts.json) {
        render([{
          payment_number: result.paymentNumber, date: result.date,
          entries_reversed: result.reversals.map((r) => r.of).join(', '),
          reversing_entries: dryRun ? null : result.reversals.map((r) => r.entryNumber).join(', '),
          bills_reopened: result.documents.map((d) => d.numero).join(', '), dry_run: dryRun,
        }], { json: true });
      } else {
        const head = t('ap.payment.reverse.result', { mode: dryRun ? 'dry_run' : 'done', payment: p.bold(result.paymentNumber) });
        const detail = t('ap.payment.reverse.detail', {
          date: result.date,
          entries: result.reversals.map((r) => (dryRun ? r.of : `${r.of}→${r.entryNumber}`)).join(', '),
        });
        process.stdout.write((dryRun ? head : `${p.green('✔')} ${head}`) + p.dim(` ${detail}`) + '\n');
        for (const d of result.documents) {
          process.stdout.write(p.dim(`  ${d.numero} ${d.saldoAnterior} → ${d.saldoNuevo} (${d.estado})\n`));
        }
      }
      if (dryRun) process.stderr.write(p.dim(`${t('ap.payment.dry_run')}\n`));
    })
  );

  // ---- payment show (MNE-001-744) -------------------------------------
  const show = describeCommand(payment.command('show').alias('ver'), 'help.payment.show.description');
  argumentByKey(show, '<payment>', 'help.payment.show.argument.payment');
  withOutput(withContext(show));
  declareRisk(show, { risk: 'lectura', agent: true, remote: 'server', fileOutputs: ['output'] });
  show.addHelpText('after', () => `\n${t('help.payment.show.footer')}\n`);
  show.action((ref: string, opts: ShowOpts) =>
    run(async () => {
      bootstrapTenant(opts.tenant);
      const { ctx } = await resolveActiveEntity(
        { entity: opts.entity },
        { home: deps.home, warn: (m) => process.stderr.write(deps.palette.yellow(`${m}\n`)) }
      );
      const vp = await getVendorPayment(ctx.entityId, ref);
      // --format defaults to 'table', so it is compared and not tested for presence, as in `receipt show`.
      if (opts.json || opts.output || opts.fields || opts.quiet || (opts.format && opts.format !== 'table')) {
        render([vp as unknown as Record<string, unknown>], { ...opts, idField: 'payment_number', numeric: ['payment_amount'] });
        return;
      }
      printVendorPayment(vp, deps.palette);
    })
  );

  registerTraceRecord(payment, { run, writeEntityOf, confirmOrAbort, palette: deps.palette });
}

// ---- payment trace record (MNE-001-568, #612) -----------------------
//
// The trace of a payment already registered, completed from its evidence:
// only empty fields, and a check number longer than the SAT node admits
// (MNE-001-1379), with a reason, posting nothing (see
// payment-trace-service.ts). `trace` qualifies `payment` as `cause` qualifies
// `receipt`; the flags are the capture's own spellings in `payment create`.
const TRACE_RECORD_EXAMPLES = `
Examples:
  # A SPEI recorded without its destination: complete it from the transfer receipt.
  mnemosine payment trace record VPMT-2026-00001 --to-account 002180001122334455 --to-bank 002 --reason "SPEI receipt OP-0511"
  # A cheque recorded without its number: look first, then complete it from the stub.
  mnemosine payment trace record VPMT-2026-00002 --check-number 000123 --dry-run
  mnemosine payment trace record VPMT-2026-00002 --check-number 000123 --reason "Cheque stub on file"
  # A cheque stored with more than 20 characters, which blocks the vouchers file: its real number replaces it.
  mnemosine payment trace record VPMT-2026-00004 --check-number 4123456 --reason "Cheque stub on file"
  # Paid without --bank: link the account it went out of; it must post to the ledger account the entry moved.
  mnemosine payment trace record VPMT-2026-00003 --bank "Operativa BBVA" --reason "November bank statement"
`;

interface TraceOpts extends CommonOpts {
  checkNumber?: string;
  toAccount?: string;
  toBank?: string;
  toForeignBank?: string;
  bank?: string;
  reason?: string;
}

function registerTraceRecord(
  payment: Command,
  k: {
    run: (fn: () => Promise<void>) => Promise<void>;
    writeEntityOf: (opts: CommonOpts) => ReturnType<typeof requireExplicitEntity>;
    confirmOrAbort: (opts: CommonOpts, question: string) => Promise<void>;
    palette: Palette;
  }
): void {
  const trace = describeCommand(payment.command('trace').alias('rastro'), 'help.payment.trace.description');
  const record = describeCommand(trace.command('record').alias('registrar'), 'help.payment.trace.record.description');
  argumentByKey(record, '<payment>', 'help.payment.trace.record.argument.payment');
  withContext(record);
  optionByKey(record, '--check-number <number>', 'help.payment.trace.record.option.check_number');
  optionByKey(record, '--to-account <number>', 'help.payment.trace.record.option.to_account');
  optionByKey(record, '--to-bank <code>', 'help.payment.trace.record.option.to_bank');
  optionByKey(record, '--to-foreign-bank <name>', 'help.payment.trace.record.option.to_foreign_bank');
  // MNE-001-569 · the spelling `payment create` uses; checked against the entry's lines by the service.
  optionByKey(record, '--bank <account>', 'help.payment.trace.record.option.bank');
  // `record` is not an undo verb, so the kernel does not inject --reason: the leaf declares it.
  optionByKey(record, '--reason <text>', 'cli.flag.reason');
  optionByKey(record, '--json', 'help.payment.trace.record.option.json');
  declareRisk(record, {
    risk: 'irreversible',
    llave: { innecesaria: t('payment.trace.key_unneeded') },
    agent: false,
    writes: 'vendor_payments: its empty trace columns (the cheque number, the destination account and bank, the bank account), and a cheque number of more than 20 characters',
  });
  record.addHelpText('after', TRACE_RECORD_EXAMPLES);
  record.action((ref: string, opts: TraceOpts) =>
    k.run(async () => {
      const given = [opts.checkNumber, opts.toAccount, opts.toBank, opts.toForeignBank, opts.bank];
      if (given.every((v) => (v ?? '').trim() === '')) {
        throw usageError({ key: 'payment.trace.nothing_given' });
      }
      const { dryRun, reason } = gateMutation(record, opts as unknown as Record<string, unknown>);
      if (!reason?.trim() && !dryRun) throw usageError({ key: 'payment.trace.reason_required' });
      const ctx = await k.writeEntityOf(opts);
      const p = k.palette;
      const vp = await resolveVendorPayment(ctx.entityId, ref);
      const bank = (opts.bank ?? '').trim() === '' ? null : await resolverCuentaBancaria(ctx.entityId, (opts.bank as string).trim());
      const fields = {
        checkNumber: opts.checkNumber, toAccount: opts.toAccount, toBank: opts.toBank, toForeignBank: opts.toForeignBank,
        bankAccountId: bank?.id ?? null,
      };
      const reviewer = await resolveReviewer(ctx.tenantId, opts.user);
      const why = reason?.trim() ?? '';

      const preview = await completePaymentTrace(ctx.entityId, 'vendor', vp.id, fields, why, reviewer.userId, { dryRun: true });
      let result = preview;
      if (!dryRun && preview.filled.length > 0) {
        await k.confirmOrAbort(opts, t('payment.trace.confirm', { number: preview.paymentNumber, fields: listedTraceFields(preview.filled) }));
        result = await completePaymentTrace(ctx.entityId, 'vendor', vp.id, fields, why, reviewer.userId);
      }
      writeTraceCompletion(result, { dryRun, json: opts.json, palette: p });
      // MNE-001-571 · a finding names one gap at a time: say the next one now.
      if (!dryRun && result.filled.length > 0) {
        await warnUntracedPayment('vendor', ctx.entityId, vp.id, { json: opts.json === true, palette: p });
      }
    })
  );
}

// Today in the entity's zona_horaria, never the process clock (a UTC server reads tomorrow at night).
const hoy = (ctx: { tenantId: string; entityId: string }): Promise<string> =>
  todayFor({ tenantId: ctx.tenantId, entityId: ctx.entityId });

/**
 * El camino común de los dos comandos: ensayo, confirmación, escritura.
 *
 * La vista previa recorre EL MISMO código y revierte, así que lo que el motor
 * rechazaría —un periodo cerrado, un rol sin cuenta, un importe mayor al
 * saldo— se rechaza antes de preguntarle nada a nadie.
 */
async function ejecutar(a: {
  opts: MontoOpts;
  deps: PaymentCommandDeps;
  entrada: EntradaPago;
  reviewer: string;
  ctx: { tenantId: string; entityId: string; entityName: string };
  /** El ámbito bajo el que esta hoja consuma `--idempotency-key`. */
  llave: { scope: string; payloadHash: string };
  registrar: (e: EntradaPago, u: string, o?: { dryRun?: boolean }) => Promise<ResultadoPago>;
  etiqueta: string;
  moneda: string;
  pregunta: (d: ResultadoPago['documentos'][number], bankAccount: string | undefined) => string;
  confirmOrAbort: (opts: CommonOpts, question: string) => Promise<void>;
}): Promise<void> {
  const p = a.deps.palette;

  // ============================================================
  // LA LLAVE SE MIRA ANTES DE TRABAJAR.
  //
  // El ensayo de abajo depende del SALDO, y el primer pago ya lo bajó: el
  // reintento idéntico moría ahí sin llegar nunca al almacén, de modo que la
  // promesa que la propia bandera publica —«a retry with the same key and
  // payload returns the recorded result»— era falsa justo en el caso más
  // frecuente, pagar el documento entero.
  //
  // Mirar es una lectura: no consuma la llave ni arbitra carreras —de eso
  // sigue encargándose `conLlave` con su restricción única, allá abajo—.
  // ============================================================
  if (a.opts.idempotencyKey && !a.opts.dryRun) {
    const grabado = await mirarLlave<{ pago: ResultadoPago }>(
      { tenantId: a.ctx.tenantId },
      { scope: a.llave.scope, clave: a.opts.idempotencyKey, payloadHash: a.llave.payloadHash }
    );
    if (grabado) {
      process.stderr.write(
        p.yellow(
          `${t('ap.payment.create.idempotency_hit', { key: a.opts.idempotencyKey, number: grabado.pago.paymentNumber })}\n`
        )
      );
      imprimir(grabado.pago, p, a.etiqueta, false, a.opts.json === true);
      return;
    }
  }

  const previo = await a.registrar(a.entrada, a.reviewer, { dryRun: true });
  const doc = previo.documentos[0];
  if (!a.entrada.bankAccountId) sayOwnAccount(previo, p);

  if (a.opts.dryRun) {
    imprimir(previo, p, a.etiqueta, true, a.opts.json === true);
    avisarRastroIncompleto(a.entrada, p, a.opts.json === true);
    process.stderr.write(p.dim(`${t('ap.payment.dry_run')}\n`));
    return;
  }

  // Before the question, not only after the posting (MNE-001-345).
  for (const w of previo.deductibilityFindings ?? []) process.stderr.write(p.yellow(`${cashFindingMessage(w, getLanguage())}\n`));
  await a.confirmOrAbort(a.opts, a.pregunta(doc, previo.bankAccount?.name));

  // ============================================================
  // LA LLAVE, HONRADA. (T3)
  //
  // Aquí se aceptaba y se TIRABA. Medido contra Postgres: `payment create
  // BILL-2026-00001 --amount 3000 --idempotency-key k` repetido dejaba DOS
  // vendor_payments (VPMT-…-00001 y 00002), DOS payment_applications, el
  // saldo del gasto en 3,280 en vez de 6,280 — y `idempotency_keys` VACÍA.
  //
  // Va DESPUÉS de la confirmación y nunca en `--dry-run` (el ensayo sale por
  // su `return` de arriba): una llave consumada por un acto que no escribió
  // haría que el reintento de verdad contestara con el informe del ensayo.
  // El patrón es el de entry-command.ts, no uno nuevo.
  // ============================================================
  const acto = await conLlave(
    { tenantId: a.ctx.tenantId, entityId: a.ctx.entityId },
    { scope: a.llave.scope, clave: a.opts.idempotencyKey, payloadHash: a.llave.payloadHash },
    // The account the rehearsal resolved and the question named is the one written (MNE-001-1332).
    async () => ({ pago: await a.registrar({ ...a.entrada, bankAccountId: previo.bankAccount?.id ?? null }, a.reviewer) })
  );
  const result = acto.resultado.pago;
  if (acto.repetido) {
    process.stderr.write(
      p.yellow(
        `${t('ap.payment.create.idempotency_race', { key: a.opts.idempotencyKey ?? '', number: result.paymentNumber })}\n`
      )
    );
  } else if (result.attestation) {
    attestEntryAsync(a.ctx.tenantId, result.attestation.entityId, result.attestation.entryId);
  }
  imprimir(result, p, a.etiqueta, false, a.opts.json === true);
  avisarRastroIncompleto(a.entrada, p, a.opts.json === true);
  // MNE-001-571 · what its voucher will lack, in the generator's own words.
  await warnUntracedPayment('vendor', a.ctx.entityId, result.paymentId, { json: a.opts.json === true, palette: p });
}

/**
 * The account where creditable IVA waits until the bill is paid (PPD), named
 * in the short-payment note as a parameter of the catalogue, never as text.
 */
const CREDITABLE_IVA_PARKING = '1135';

/** Métodos que mueven dinero por un banco: sólo ellos llevan un nodo con clave de banco. */
const POR_BANCO = ['check', 'ach', 'wire', 'spei'] as const;

/**
 * THE CAPTURE HOOK FOR WHAT THE INPUT ALONE SHOWS (MNE-001-571, #612).
 *
 * What the vouchers file will lack is no longer listed here by hand: once the
 * payment is written, `warnUntracedPayment` asks the generator for its
 * voucher's finding, so capture and file cannot disagree. This hook stays for
 * a capture invariant that is not a cause of `rastroDePago` and can be told
 * from the flags before anything is written, in the dry run too: the bare
 * `--to-bank 999` line of MNE-001-401 lives here. It goes to stderr and says
 * nothing under `--json`.
 */
export function avisarRastroIncompleto(entrada: EntradaPago, p: Palette, json: boolean): void {
  if (json) return;
  // `some` y no `includes(x as ...)`: Commander entrega `string`, y una
  // aserción aquí sólo callaría al compilador. Es la misma lección que la
  // cabecera de `payment apply` deja escrita sobre `--mode`.
  if (!POR_BANCO.some((m) => m === entrada.paymentMethod)) return;
  // MNE-001-401 (#532): a bare 999 is a valid node with a warning on its voucher.
  if ((entrada.bancoDestinoSat ?? '').trim() === FOREIGN_BANK_CODE && (entrada.bancoDestinoExtranjero ?? '').trim() === '') {
    process.stderr.write(p.yellow(`${t('payment.capture.foreign_code_without_name')}\n`));
  }
}

function imprimir(
  result: ResultadoPago,
  p: Palette,
  etiqueta: string,
  ensayo: boolean,
  json: boolean
): void {
  const doc = result.documentos[0];
  // LISR 27-III (MNE-001-345): shown in both modes and in the dry run, on stderr
  // so the --json on stdout stays a machine contract.
  const findings = result.deductibilityFindings ?? [];
  for (const w of findings) process.stderr.write(p.yellow(`${cashFindingMessage(w, getLanguage())}\n`));
  if (json) {
    render(
      [
        {
          payment_number: result.paymentNumber,
          // A pure advance settles no document.
          document: doc?.numero ?? null,
          amount_due_before: doc?.saldoAnterior ?? null,
          amount_due_after: doc?.saldoNuevo ?? null,
          document_status: doc?.estado ?? null,
          journal_entry: result.journalEntry?.entry_number ?? null,
          bank_account: result.bankAccount?.name ?? null,
          warnings: (result.warnings ?? []).map((w) => textIn(w, getLanguage())),
          dry_run: ensayo,
          deductibility_findings: findings.map((f) => withCashFindingMessage(f, getLanguage())),
        },
      ],
      { json: true }
    );
    return;
  }
  process.stdout.write(
    (ensayo
      ? `${p.bold(t('ap.payment.create.would_record', { before: doc.saldoAnterior, after: doc.saldoNuevo, bill: etiqueta }))}`
      : `${p.green('✔')} ${p.bold(result.paymentNumber)} · ${p.bold(etiqueta)}` +
        p.dim(` ${doc.saldoAnterior} → ${doc.saldoNuevo} (${doc.estado})`)) +
      (result.journalEntry ? p.dim(` · ${t('ap.payment.entry', { entry: result.journalEntry.entry_number })}`) : '') +
      '\n'
  );
  // La descripción del asiento nombra los documentos cuyo IVA se liberó: es
  // la señal de que el reconocimiento ocurrió, no sólo el movimiento de caja.
  if (result.journalEntry?.description?.includes('IVA')) {
    process.stderr.write(p.dim(`${result.journalEntry.description}\n`));
  }
}

/**
 * El pago por número o por id, ACOTADO POR ENTIDAD.
 *
 * `resolveBill` hace lo propio para los gastos y vive en su servicio; aquí no
 * hay un `resolveVendorPayment` equivalente porque hasta F04 nadie necesitaba
 * referirse a un pago YA HECHO: `payment create` lo crea y lo aplica en el
 * mismo acto. La búsqueda por número va primero porque es lo que el operador
 * tiene a mano —lo imprimió `payment create`—, y el id sólo se intenta cuando
 * la cadena de verdad puede ser un UUID.
 */
async function resolveVendorPayment(
  entityId: string,
  ref: string
): Promise<{ id: string; payment_number: string; payment_amount: string; currency_code: string }> {
  type Fila = { id: string; payment_number: string; payment_amount: string; currency_code: string };
  const porNumero = await query<Fila>(
    `SELECT id, payment_number, payment_amount, currency_code
       FROM vendor_payments WHERE entity_id = $1 AND payment_number = $2`,
    [entityId, ref]
  );
  if (porNumero.rows.length > 0) return porNumero.rows[0];

  if (UUID_RE.test(ref)) {
    const porId = await query<Fila>(
      `SELECT id, payment_number, payment_amount, currency_code
         FROM vendor_payments WHERE entity_id = $1 AND id = $2`,
      [entityId, ref]
    );
    if (porId.rows.length > 0) return porId.rows[0];
  }
  throw new NotFoundError('Vendor payment', ref);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The detail of `payment show` on a terminal: its facts, its applications and what its bills withheld. */
function printVendorPayment(vp: VendorPaymentDetail, p: Palette): void {
  const out = process.stdout;
  const facts: [string, string | null][] = [
    [t('ap.payment.show.date'), vp.payment_date],
    [t('ap.payment.show.amount'), `${vp.payment_amount} ${vp.currency_code}`],
    [t('ap.payment.show.method'), vp.payment_method],
    [t('ap.payment.show.reference'), vp.reference_number],
    [t('ap.payment.show.check_number'), vp.check_number],
    [t('ap.payment.show.bank_account'), vp.bank_account],
    [t('receipt.cheque.cashed_label'), vp.check_cleared_date &&
      t('receipt.cheque.cashed', { date: vp.check_cleared_date, transaction: vp.check_cleared_tx_id ?? '' })],
    [t('ap.payment.show.entry'), vp.journal_entry_number],
    [t('ap.payment.show.reversed'), vp.reversed_on],
  ];
  const width = Math.max(...facts.map(([label]) => label.length)) + 2;
  out.write(`\n${p.bold(vp.payment_number)} ${p.dim(vp.status)}  ${terminalText(vp.vendor_name ?? '')}\n`);
  for (const [label, value] of facts) if (value) out.write(`  ${p.dim(label.padEnd(width))}${terminalText(value)}\n`);

  out.write(`\n${p.bold(t('ap.payment.show.applications'))} ${p.dim(`(${vp.applications.length})`)}\n`);
  if (vp.applications.length > 0) {
    render(
      vp.applications.map((a) => ({
        bill: a.bill_number, applied_on: a.applied_on, applied: a.amount_applied, discount: a.discount_amount,
        vat_withheld_parked: a.vat_withheld_parked ?? '', live: a.live ? 'yes' : 'no',
        unapplied_on: a.unapplied_on ?? '', unapplied_reason: a.unapply_reason ?? '',
      })),
      { format: 'table', numeric: ['applied', 'discount', 'vat_withheld_parked'] }
    );
  }
  for (const r of vp.refunds) {
    out.write(`  ${t('ap.payment.show.refund', { amount: r.amount, date: r.date, entry: r.entry_number, live: r.reversed_on === null ? 'yes' : 'no', reversed: r.reversed_on ?? '' })}\n`);
  }
  if (vp.withholdings.length > 0) {
    out.write(`\n${p.bold(t('ap.payment.show.withholdings'))} ${p.dim(`(${vp.withholdings.length})`)}\n`);
    render(
      vp.withholdings.map((w) => ({
        bill: w.bill_number, account: w.account_code, account_name: w.account_name, withheld: w.amount, currency: w.currency_code,
      })),
      { format: 'table', numeric: ['withheld'] }
    );
    process.stderr.write(p.dim(`${t('ap.payment.show.withholdings_whole')}\n`));
  }
  if (vp.withholdings_not_located.length > 0) {
    process.stderr.write(p.yellow(`${t('ap.payment.show.withholdings_not_located', { bills: vp.withholdings_not_located.join(', ') })}\n`));
  }
  out.write('\n');
}

function imprimirAplicacion(
  result: ResultadoAplicacionProveedor,
  p: Palette,
  ensayo: boolean,
  json: boolean
): void {
  if (json) {
    render(
      [
        {
          payment_number: result.paymentNumber,
          date: result.date,
          documents: result.documentos.map((d) => ({
            document: d.numero,
            amount_due_before: d.saldoAnterior,
            amount_due_after: d.saldoNuevo,
            document_status: d.estado,
          })),
          on_account_before: result.remanenteAnterior,
          on_account_after: result.remanenteNuevo,
          written_off: result.condonado,
          discounts_outside_terms: result.descuentosFueraDeTerminos,
          write_off_account: result.cuentaCondonacion,
          non_creditable_iva: result.ivaNoAcreditable,
          journal_entry: result.journalEntry?.entry_number ?? null,
          dry_run: ensayo,
        },
      ],
      { json: true }
    );
    return;
  }

  process.stdout.write(
    (ensayo
      ? p.bold(t('ap.payment.apply.would', { payment: result.paymentNumber }))
      : `${p.green('✔')} ${p.bold(result.paymentNumber)}`) +
      p.dim(
        ` · ${t('ap.payment.apply.on_account', { before: result.remanenteAnterior, after: result.remanenteNuevo, date: result.date })}` +
          (result.journalEntry ? ` · ${t('ap.payment.entry', { entry: result.journalEntry.entry_number })}` : '')
      ) +
      '\n'
  );
  for (const d of result.documentos) {
    process.stdout.write(
      `  ${d.numero} ${p.dim(`${d.saldoAnterior} → ${d.saldoNuevo} (${d.estado})`)}\n`
    );
  }

  // Un descuento que las condiciones no otorgaban es admisible, pero es OTRA
  // COSA que un 2/10 ejercido en plazo. Se nombra.
  if (result.descuentosFueraDeTerminos.length > 0) {
    process.stderr.write(
      p.yellow(
        `  ${t('ap.payment.apply.discount_outside_terms', { bills: result.descuentosFueraDeTerminos.join(', ') })}`
      ) + p.dim(`: ${t('ap.payment.apply.discount_outside_terms_why')}\n`)
    );
  }

  // EL PAGO CORTO SE DICE EN VOZ ALTA. Un pasivo que desaparece sin pagarse es
  // lo que un auditor persigue; enterrarlo en el JSON sería esconderlo.
  if (result.condonado !== '0.00') {
    process.stderr.write(
      p.yellow(`  ${t('ap.payment.apply.written_off', { amount: result.condonado })}`) +
        p.dim(` → ${result.cuentaCondonacion}\n`) +
        (result.politicaDefinida ? '' : p.dim(`  ${t('ap.payment.apply.write_off_default')}\n`))
    );
    if (result.ivaNoAcreditable !== '0.00') {
      process.stderr.write(
        p.dim(
          `  ${t('ap.payment.apply.iva_not_credited', { amount: result.ivaNoAcreditable, account: CREDITABLE_IVA_PARKING })}\n`
        )
      );
    }
  }
}
