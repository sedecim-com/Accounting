#!/usr/bin/env tsx
import 'dotenv/config';
import { enterTenant, closeDatabase } from '../src/database/connection.js';
import {
  censarEntidadesSinRoles,
  rellenarRoles,
  actoresPorInquilino,
  censusMissingRole,
  addMissingRoles,
  censusRolesOnParentAccounts,
  repointRolesToLeaves,
  censusRootRoleAccounts,
  rehangRootRoleAccounts,
} from '../src/services/accounting/account-roles-backfill.js';
import type { AccountRole } from '../src/services/xml-ingestion/cfdi-taxonomy.js';
import { logOperatorError } from '../src/utils/safe-error-log.js';
import { t } from '../src/i18n/index.js';
import type { KeyedText } from '../src/utils/errors.js';

// ============================================================
// Envoltorio de línea de comandos sobre
// services/accounting/account-roles-backfill.
//
// Por omisión NO escribe: censa y lo imprime.
//
// Seven passes, all idempotent: entities with no roles at all get the whole
// seed; seeded entities get each role the seed gained after they were seeded,
// `efectivo` (BAN-1, #324) and, on Mexican books, `ieps_trasladado_no_cobrado`
// with its account 2181, created where the chart lacks it (#699), and
// `cxc_terceros` with its account 1175 and grouping code 107.05 (MNE-001-1003);
// `iva_por_pagar`, `iva_a_favor` and `isr_pagos_provisionales` with 2122, 1131
// and 1147 (MNE-001-915); `iva_retenido_por_acreditar` with its 1137 and 119.01
// (MNE-001-909); and default roles seeded onto a parent account
// (`banco` → 1110) move to the leaf the seed now uses (BAN-1). The order
// matters: `efectivo` has to anchor cash on
// 1110 before `banco` leaves it, or the cash-flow statement of an entity would
// shrink to 1111 in between. A role already mapped, by hand or by the seed, is
// never moved by the late-role passes.
//
// The last pass, so every role already sits on its leaf (MNE-001-673,
// #778): each role account a seed older than MNE-001-482 left at the root
// hangs from the header the seed now gives it (1135 → 1100, 2125 → 2100),
// with an audit row. One that is no longer the seed's own row, or whose
// header is missing or takes entries, is reported and left. Only the tree
// changes, so the Anexo 24 chart is sent again afterwards.
//
//   npx tsx scripts/rellenar-roles-de-cuenta.ts [--tenant <uuid>]
//   npx tsx scripts/rellenar-roles-de-cuenta.ts [--tenant <uuid>] --aplicar
// ============================================================

function arg(nombre: string): string | undefined {
  const i = process.argv.indexOf(`--${nombre}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

/** A failure as the service wrote it, or by key in the reader's language (#1373). */
const shown = (f: string | KeyedText): string => (typeof f === 'string' ? f : t(f.key, f.params));

async function main(): Promise<void> {
  const tenantId = arg('tenant');
  const aplicar = process.argv.includes('--aplicar');
  if (tenantId) enterTenant(tenantId);

  await seedMissingRoles(tenantId, aplicar);
  await addLateRole('efectivo', tenantId, aplicar);
  await addLateRole('ieps_trasladado_no_cobrado', tenantId, aplicar);
  await addLateRole('cxc_terceros', tenantId, aplicar);
  // MNE-001-915: the month's determination and the provisional ISR, with 2122, 1131 and 1147 created where missing.
  await addLateRole('iva_por_pagar', tenantId, aplicar);
  await addLateRole('iva_a_favor', tenantId, aplicar);
  await addLateRole('isr_pagos_provisionales', tenantId, aplicar);
  await addLateRole('iva_retenido_por_acreditar', tenantId, aplicar);
  await repointParentRoles(tenantId, aplicar);
  await rehangRootAccounts(tenantId, aplicar);
}

async function rehangRootAccounts(tenantId: string | undefined, apply: boolean): Promise<void> {
  const census = await censusRootRoleAccounts(tenantId);
  console.log(`\nCuentas de rol que una siembra anterior dejó en la raíz\n${'─'.repeat(64)}`);
  for (const r of census.fixable) {
    console.log(`  ${r.entityName.padEnd(34)} ${r.code} → ${r.parentCode}`);
  }
  if (census.leftAlone.length > 0) {
    console.log(`  ${census.leftAlone.length} más que se quedan en la raíz (revísalas a mano):`);
    for (const u of census.leftAlone.slice(0, 20)) {
      console.log(`    ${u.entityName}: ${u.code} (${u.why})`);
    }
  }
  if (census.fixable.length === 0) {
    console.log('  Ninguna cuenta que colgar.');
    return;
  }
  if (!apply) {
    console.log('Censo, sin escribir nada. Para colgarlas de su cabecera: --aplicar');
    return;
  }
  const actors = await actoresPorInquilino([...new Set(census.fixable.map((r) => r.tenantId))]);
  const r = await rehangRootRoleAccounts(census.fixable, actors);
  console.log(`${r.rehung} cuentas colgadas de su cabecera`);
  if (r.rehung > 0) console.log('Cambió el padre y el nivel de esas cuentas: vuelve a enviar el catálogo del Anexo 24.');
  for (const f of r.failures) console.log(`  ✗ ${shown(f)}`);
  if (r.failures.length > 0) process.exitCode = 1;
}

async function repointParentRoles(tenantId: string | undefined, apply: boolean): Promise<void> {
  const census = await censusRolesOnParentAccounts(tenantId);
  console.log(`\nRoles sobre una cuenta con subcuentas\n${'─'.repeat(64)}`);
  for (const r of census.fixable) {
    console.log(`  ${r.entityName.padEnd(34)} ${r.role}: ${r.fromCode} → ${r.toCode}`);
  }
  if (census.unfixable.length > 0) {
    console.log(`  ${census.unfixable.length} más que la semilla no puede reapuntar sola (revísalos con role set):`);
    for (const u of census.unfixable.slice(0, 20)) {
      console.log(`    ${u.entityName}: ${u.role} → ${u.code} (${u.why})`);
    }
  }
  if (census.fixable.length === 0) {
    console.log('  Ningún rol que reapuntar.');
    return;
  }
  if (!apply) {
    console.log('Censo, sin escribir nada. Para reapuntarlos: --aplicar');
    return;
  }
  const actors = await actoresPorInquilino([...new Set(census.fixable.map((r) => r.tenantId))]);
  const r = await repointRolesToLeaves(census.fixable, actors);
  console.log(`${r.repointed} roles reapuntados a su hoja`);
  for (const f of r.failures) console.log(`  ✗ ${shown(f)}`);
  if (r.failures.length > 0) process.exitCode = 1;
}

async function addLateRole(role: AccountRole, tenantId: string | undefined, apply: boolean): Promise<void> {
  const census = await censusMissingRole(role, tenantId);
  console.log(`\nEntidades sembradas sin el rol «${role}»\n${'─'.repeat(64)}`);
  for (const m of census.missing) {
    console.log(`  ${m.entityName.padEnd(34)} ${role} → ${m.code}${m.create ? ` (se crea ${m.code} ${m.create.name})` : ''}`);
  }
  for (const u of census.unmappable) {
    console.log(`  ${u.entityName.padEnd(34)} ${u.why ?? `sin la cuenta ${u.code}`}: mapéalo con account role set`);
  }
  if (census.missing.length === 0) {
    console.log('  Ninguna entidad que completar.');
    return;
  }
  if (!apply) {
    console.log('Censo, sin escribir nada. Para añadirlo: --aplicar');
    return;
  }
  const actors = await actoresPorInquilino([...new Set(census.missing.map((m) => m.tenantId))]);
  const r = await addMissingRoles(census.missing, actors);
  console.log(`${r.added} entidades con el rol «${role}» añadido`);
  for (const f of r.failures) console.log(`  ✗ ${shown(f)}`);
  if (r.failures.length > 0) process.exitCode = 1;
}

async function seedMissingRoles(tenantId: string | undefined, apply: boolean): Promise<void> {
  const entidades = await censarEntidadesSinRoles(tenantId);
  if (entidades.length === 0) {
    console.log('Todas las entidades activas tienen su capa semántica sembrada. Nada que rellenar.');
    return;
  }

  console.log(`\nEntidades sin roles de cuenta\n${'─'.repeat(64)}`);
  for (const e of entidades) {
    console.log(
      `  ${e.entity_name.padEnd(34)} ${String(e.cuentas_actuales).padStart(4)} cuentas · ` +
        `${e.roles_actuales} roles`
    );
  }
  console.log(`\n${entidades.length} entidades. Sin roles, la ingesta de CFDI y los pagos`);
  console.log('mueren con MISSING_ROLE_ACCOUNT en cuanto se use el sistema.');

  if (!apply) {
    console.log(`\n${'─'.repeat(64)}`);
    console.log('Censo, sin escribir nada. Para sembrarlas: --aplicar');
    return;
  }

  const actores = await actoresPorInquilino([...new Set(entidades.map((e) => e.tenant_id))]);
  const r = await rellenarRoles(entidades, actores);

  console.log(`\n${'─'.repeat(64)}`);
  console.log(
    `${r.sembradas} entidades sembradas · ${r.cuentasCreadas} cuentas creadas · ` +
      `${r.rolesMapeados} roles mapeados`
  );
  if (r.sinMapear.length > 0) {
    console.log(`\n${r.sinMapear.length} roles sin cuenta en el catálogo (revísalos con mnemosine doctor):`);
    for (const u of r.sinMapear.slice(0, 20)) {
      console.log(`  ${u.entidad}: ${u.role} → ${u.code}`);
    }
  }
  for (const f of r.fallos) console.log(`  ✗ ${shown(f)}`);
  if (r.fallos.length > 0) process.exitCode = 1;
}

main()
  .catch((e) => {
    logOperatorError(e);
    process.exitCode = 1;
  })
  .finally(() => closeDatabase());
