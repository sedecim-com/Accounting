#!/usr/bin/env tsx
import dotenv from 'dotenv';
// No `import 'dotenv/config'`: esa forma no acepta opciones y desde dotenv 17
// imprime su anuncio en stdout, que aquí es la salida del guion.
dotenv.config({ quiet: true });
import Decimal from 'decimal.js';
import { query, enterTenant, closeDatabase } from '../src/database/connection.js';
import { entityScope } from '../src/database/scope.js';
import {
  censarIvaPpd,
  censusUnpaidLegacyPue,
  reclasificarIvaPpd,
  type HallazgoIvaPpd,
  type ResultadoReclasificacion,
} from '../src/services/accounting/iva-ppd-reclass.js';
import { AppError } from '../src/utils/errors.js';
import { t } from '../src/i18n/index.js';
import { drainAttestations } from '../src/services/accounting/posting.js';
import { logOperatorError } from '../src/utils/safe-error-log.js';

// ============================================================
// Envoltorio de línea de comandos sobre services/accounting/iva-ppd-reclass.
// La lógica vive allí para que la cubran pruebas de integración; aquí sólo
// hay lectura de argumentos y presentación.
//
// Por omisión NO escribe nada: hace el censo y lo imprime.
//
//   npx tsx scripts/reclasificar-iva-ppd.ts --tenant <uuid>
//   npx tsx scripts/reclasificar-iva-ppd.ts --tenant <uuid> --aplicar
//   npx tsx scripts/reclasificar-iva-ppd.ts --tenant <uuid> --aplicar --reabrir
//
// MNE-001-681 (#854): `--pue` runs the same remedy for the received PUE bills
// posted before MNE-001-492, one entity and one month at a time. The dry run
// lists each bill and the VAT it would move; a month whose VAT return is kept
// as filed is refused by key. A person runs it: no agent tool reaches it.
//
//   npx tsx scripts/reclasificar-iva-ppd.ts --tenant <uuid> --pue --entity <uuid> --month 2026-03
//   npx tsx scripts/reclasificar-iva-ppd.ts --tenant <uuid> --pue --entity <uuid> --month 2026-03 --aplicar
// ============================================================

function arg(nombre: string): string | undefined {
  const i = process.argv.indexOf(`--${nombre}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const tiene = (n: string): boolean => process.argv.includes(`--${n}`);

const dinero = (n: string | number): string =>
  Number(n).toLocaleString('es-MX', { style: 'currency', currency: 'MXN' });

function imprimirCenso(hallazgos: HallazgoIvaPpd[]): void {
  const total = hallazgos.reduce((s, h) => s + Number(h.importe), 0);
  const porPeriodo = new Map<string, { nombre: string; estado: string; n: number; monto: number }>();
  for (const h of hallazgos) {
    const p = porPeriodo.get(h.period_id) ?? {
      nombre: h.period_name, estado: h.period_status, n: 0, monto: 0,
    };
    p.n += 1;
    p.monto += Number(h.importe);
    porPeriodo.set(h.period_id, p);
  }

  console.log(`\nIVA de CFDI PPD acreditado antes de tiempo\n${'─'.repeat(64)}`);
  console.log(`${hallazgos.length} asientos · ${dinero(total)} en total\n`);
  for (const [, p] of porPeriodo) {
    const marca = p.estado === 'open' ? '' : `  ← ${p.estado}`;
    console.log(
      `  ${p.nombre.padEnd(24)} ${String(p.n).padStart(4)} asientos ${dinero(p.monto).padStart(16)}${marca}`
    );
  }

  const sinCuenta = hallazgos.filter((h) => !h.cuenta_pendiente_id);
  if (sinCuenta.length > 0) {
    const entidades = [...new Set(sinCuenta.map((h) => h.entity_name))];
    console.log(
      `\n⚠ ${sinCuenta.length} asientos de ${entidades.join(', ')} no tienen cuenta ` +
        '«IVA Pendiente de Acreditar» (1135). Siémbrala con: mnemosine init --section identity'
    );
  }
}

function printLegacyPue(findings: HallazgoIvaPpd[], month: string): void {
  const total = findings.reduce((sum, h) => sum.plus(h.unpaid_vat), new Decimal(0));
  console.log(`\nUnpaid PUE bills of ${month} whose VAT went to 1130 before MNE-001-492\n${'─'.repeat(64)}`);
  for (const h of findings) {
    const status = h.period_status === 'open' ? '' : `  ← ${h.period_status}`;
    console.log(
      `  ${(h.bill_number ?? h.entry_number).padEnd(20)} CFDI ${h.cfdi_uuid}  entry ${h.entry_number}` +
        `  VAT on 1130 ${dinero(h.importe)}  moves ${dinero(h.unpaid_vat)}${status}`
    );
  }
  console.log(`${findings.length} bills · ${dinero(total.toNumber())} to move to 1135`);
  const noAccount = findings.filter((h) => !h.cuenta_pendiente_id).length;
  if (noAccount > 0) console.log(`⚠ ${noAccount} bills have no pending-VAT account (1135): mnemosine init --section identity`);
}

function printResult(r: ResultadoReclasificacion): void {
  console.log(`\n${'─'.repeat(64)}`);
  console.log(
    `${r.reclasificados} reclasificados (${dinero(r.montoReclasificado)}) · ` +
      `${r.omitidos.length} omitidos · ${r.fallos.length} con fallo`
  );
  const motivos = new Map<string, number>();
  for (const h of r.omitidos) {
    const why = r.motivosOmision.get(h.entry_id);
    const m = why ? t(why.key, why.params) : 'sin motivo';
    motivos.set(m, (motivos.get(m) ?? 0) + 1);
  }
  for (const [m, n] of motivos) console.log(`  · ${n} — ${m}`);
  for (const f of r.fallos) console.log(`  ✗ ${typeof f === 'string' ? f : t(f.key, f.params)}`);
  if (r.fallos.length > 0) process.exitCode = 1;
}

/** `--pue`: one entity, one month; a dry run unless `--aplicar`. */
async function runLegacyPue(
  tenantId: string, entityId: string | null, actor: string, apply: boolean, reopen: boolean
): Promise<void> {
  const month = arg('month');
  if (!entityId || !month) {
    console.error('--pue needs --entity <uuid> and --month YYYY-MM: the filed-return check is per entity and month.');
    process.exit(2);
  }
  let findings: HallazgoIvaPpd[];
  try {
    findings = await censusUnpaidLegacyPue(entityScope(tenantId, entityId), month);
  } catch (e) {
    if (!(e instanceof AppError)) throw e;
    console.error(e.localized());
    process.exitCode = 1;
    return;
  }
  if (findings.length === 0) {
    console.log(`No unpaid PUE of ${month} has its VAT in 1130. Nothing to reclassify.`);
    return;
  }
  printLegacyPue(findings, month);
  if (!apply) {
    console.log('\nDry run, nothing written. Re-run with --aplicar to write it (and --reabrir for a closed period).');
    return;
  }
  printResult(await reclasificarIvaPpd(findings, actor, { reabrirCerrados: reopen }));
}

async function main(): Promise<void> {
  const tenantId = arg('tenant');
  const entityId = arg('entity') ?? null;
  const aplicar = tiene('aplicar');
  const reabrir = tiene('reabrir');

  if (!tenantId) {
    console.error('Falta --tenant <uuid>. Sin inquilino no hay nada que acotar.');
    process.exit(2);
  }
  enterTenant(tenantId);

  const actor = arg('usuario') ?? (await primerUsuario(tenantId));
  if (!actor) {
    console.error('No se encontró un usuario activo del inquilino para firmar los asientos. Pasa --usuario <uuid>.');
    process.exit(2);
  }

  if (tiene('pue')) {
    await runLegacyPue(tenantId, entityId, actor, aplicar, reabrir);
    return;
  }

  const hallazgos = await censarIvaPpd(tenantId, entityId);
  if (hallazgos.length === 0) {
    console.log('No hay IVA de CFDI PPD acreditado por adelantado. Nada que reclasificar.');
    return;
  }

  imprimirCenso(hallazgos);
  const cerrados = hallazgos.filter((h) => h.period_status !== 'open');

  if (!aplicar) {
    console.log(`\n${'─'.repeat(64)}`);
    console.log('Censo, sin escribir nada. Para aplicar:');
    console.log('  --aplicar            reclasifica lo que está en periodos abiertos');
    if (cerrados.length > 0) {
      console.log(`  --aplicar --reabrir  incluye ${cerrados.length} asientos en periodos cerrados`);
    }
    return;
  }

  printResult(await reclasificarIvaPpd(hallazgos, actor, { reabrirCerrados: reabrir }));
}

async function primerUsuario(tenantId: string): Promise<string | null> {
  const r = await query<{ id: string }>(
    `SELECT id FROM users WHERE tenant_id = $1 AND is_active = true ORDER BY created_at LIMIT 1`,
    [tenantId]
  );
  return r.rows[0]?.id ?? null;
}

main()
  .catch((e) => {
    logOperatorError(e);
    process.exitCode = 1;
  })
  // Las atestaciones de los asientos de reclasificación son dispara-y-olvida:
  // sin drenarlas, `closeDatabase()` las mata y cada corrida deja asientos
  // posteados sin hash — y con ellos, periodos que ya no se pueden sellar.
  .finally(async () => {
    await drainAttestations(5000).catch(() => undefined);
    await closeDatabase();
  });
