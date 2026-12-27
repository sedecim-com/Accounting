#!/usr/bin/env python3
"""Compile the Obsidian Mnemosine knowledge base + sedecim-com/Accounting
OpenAPI & CLI manifests into structured JSON assets for mnemosine-web.
"""
from __future__ import annotations

import argparse
import json
import re
from collections import defaultdict
from pathlib import Path
from typing import Any

DEFAULT_VAULT_CANDIDATES = [
    Path.home() / "Documents" / "Mnemosine",
    Path("/home/vm/.gemini/antigravity/brain/04e96564-f19d-4a1a-9646-b7fa9caf25ec/scratch/obsidian-mnemosine"),
]
DEFAULT_OPENAPI_CANDIDATES = [
    Path("/home/vm/.gemini/antigravity/brain/04e96564-f19d-4a1a-9646-b7fa9caf25ec/scratch/accounting-repo/docs/openapi.json"),
    Path("/home/vm/Applications/source/mnemosine/docs/openapi.json"),
]
DEFAULT_CLI_CANDIDATES = [
    Path("/home/vm/.gemini/antigravity/brain/04e96564-f19d-4a1a-9646-b7fa9caf25ec/scratch/accounting-repo/docs/command-manifest.json"),
    Path("/home/vm/Applications/source/mnemosine/docs/command-manifest.json"),
]

DOMAINS = [
    ("01", "Contabilidad", "contabilidad", "Ubicar una cifra en el mayor, preparar y registrar pólizas, y distinguir diagnosticar, cerrar y reabrir un período."),
    ("02", "Bancos y tesorería", "bancos-tesoreria", "Partir del estado de cuenta, cotejar contra libros y entender qué diferencia queda por conciliar."),
    ("03", "Clientes y cuentas por cobrar", "clientes-cxc", "Seguir la deuda del cliente desde factura de libros hasta cobro, aplicación o corrección."),
    ("04", "Proveedores y cuentas por pagar", "proveedores-cxp", "Seguir lo que se debe al proveedor: factura, aprobación, pago, aplicación y control del auxiliar."),
    ("05", "Fiscal y CFDI", "fiscal-cfdi", "Distinguir recibir y clasificar comprobantes, preparar un entregable y acreditar una obligación."),
    ("06", "Nómina", "nomina", "Identificar de dónde salen percepciones y deducciones y separar cálculo, aprobación, pago y contabilización."),
    ("07", "Activos fijos e inventario", "activos-inventario", "Seguir movimientos y valuación por activo o artículo; separar cálculo previo, contabilización y conciliación."),
    ("08", "Informes financieros", "informes-financieros", "Elegir el reporte según la pregunta, su fecha de corte y el criterio con que se construye; revisar si concilia con otras cifras."),
    ("09", "Administración y control interno", "administracion-control", "Dar contexto y acceso a los usuarios, supervisar el servicio, recuperar información y gobernar integraciones y políticas."),
    ("10", "Asistencia y revisión con IA", "asistencia-ia", "Separar consulta, propuesta, decisión humana y ejecución autorizada; distinguir trabajos configurados de ejecutados."),
]

DOMAIN_NAME_TO_CODE = {name: code for code, name, _, _ in DOMAINS}
# Also support slight naming variations used in Mapa funcional / Trazabilidad
DOMAIN_ALIASES = {
    "Fiscal y CFDI en México": "05",
    "Administración del despacho y control interno": "09",
}

# Verified 7 withdrawn / 501 NotImplementedError REST routes in sedecim-com/Accounting (af4ced9)
UNIMPLEMENTED_REST_REASONS: dict[str, str] = {
    "POST /v1/bank-accounts/reconciliations/{id}/complete": "Retirada (501): completar una conciliación exige aritmética verificada y firma humana vía `mnemosine bank reconciliation close <session>`.",
    "POST /v1/bills/{id}/schedule-payment": "Retirada (501): Mnemosine no programa pagos bancarios ni instruye bancos; paga en tu banco y registra el pago con `POST /v1/bills/payments`.",
    "POST /v1/invoices/{id}/cfdi/cancel": "Retirada (501): la cancelación ante el SAT exige flujo PAC, acuse archivado y reversa contable completa.",
    "POST /v1/payroll/imss-idse/submit": "Retirada (501): Mnemosine no transmite al IMSS; presenta los movimientos en idse.imss.gob.mx con la FIEL patronal y registra el acuse.",
    "POST /v1/payroll/irs-efile/{filing_id}": "Retirada (501): Mnemosine no transmite al IRS; genera el formulario 941/940, preséntalo por tu proveedor autorizado y registra la confirmación.",
    "GET /v1/payroll/irs-efile/status/{submission_id}": "Retirada (501): no existen transmisiones al IRS que consultar porque Mnemosine no transmite declaraciones.",
    "POST /v1/payroll/ssa-bso/submit": "Retirada (501): Mnemosine no carga archivos EFW2 a la SSA; presenta tus W-2 en SSA Business Services Online y registra el WFID.",
}

OPERATIVE_PROBE_DESCRIPTIONS: dict[str, str] = {
    "/metrics": "Métricas operativas de Prometheus del proceso Node.js (no es un informe financiero).",
    "/live": "Sonda liveness: confirma que el proceso HTTP está vivo y respondiendo.",
    "/ready": "Sonda readiness: evalúa si PostgreSQL y las dependencias críticas están listas para atender tráfico.",
    "/health": "Ruta de salud de compatibilidad para balanceadores y verificación rápida del servicio.",
}

WIKILINK_RE = re.compile(r"\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]")
INV_CLI_ROW_RE = re.compile(r"^\|\s*\[`mnemosine ([^`]+)`\]\([^)]+\)\s*\|\s*([^|]+?)\s*\|")
INV_REST_ROW_RE = re.compile(r"^\|\s*\[`(GET|POST|PUT|PATCH|DELETE) ([^`]+)`\]\([^)]+\)\s*\|\s*([^|]+?)\s*\|")
POLICY_ROW_RE = re.compile(r"^\|\s*\[`([^`]+)`\]\([^)]+\)\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*`?([^|`]+?)`?\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|")


def pick_existing(candidates: list[Path], override: str | None) -> Path:
    if override:
        p = Path(override).expanduser()
        if p.exists():
            return p
        raise SystemExit(f"Path not found: {p}")
    for c in candidates:
        if c.exists():
            return c
    raise SystemExit(f"None of candidate paths exist: {candidates}")


def parse_frontmatter(text: str) -> tuple[dict[str, str], str]:
    if not text.startswith("---\n"):
        return {}, text
    end = text.find("\n---\n", 4)
    if end == -1:
        return {}, text
    raw = text[4:end]
    meta: dict[str, str] = {}
    for line in raw.splitlines():
        if ":" in line and not line.startswith(" "):
            k, v = line.split(":", 1)
            meta[k.strip()] = v.strip().strip('"').strip("'")
    return meta, text[end + 5 :]


def first_excerpt(body: str, max_len: int = 220) -> str:
    for line in body.splitlines():
        s = line.strip()
        if not s or s.startswith("#") or s.startswith("[[") or s.startswith("|") or s.startswith("---") or s.startswith(">"):
            continue
        cleaned = re.sub(r"\[\[([^\]|]+)\|([^\]]+)\]\]", r"\2", s)
        cleaned = re.sub(r"\[\[([^\]]+)\]\]", r"\1", cleaned)
        cleaned = re.sub(r"\*\*([^*]+)\*\*", r"\1", cleaned)
        cleaned = re.sub(r"`([^`]+)`", r"\1", cleaned)
        if len(cleaned) > 25:
            return cleaned[:max_len] + ("…" if len(cleaned) > max_len else "")
    return ""


def slugify(text: str) -> str:
    s = text.lower()
    repl = {"á": "a", "é": "e", "í": "i", "ó": "o", "ú": "u", "ñ": "n", "ü": "u", "—": "-", "–": "-"}
    for a, b in repl.items():
        s = s.replace(a, b)
    s = re.sub(r"[^a-z0-9]+", "-", s).strip("-")
    return s


def resolve_domain_code(name: str) -> str:
    if name in DOMAIN_NAME_TO_CODE:
        return DOMAIN_NAME_TO_CODE[name]
    if name in DOMAIN_ALIASES:
        return DOMAIN_ALIASES[name]
    if name.isdigit():
        return name.zfill(2)
    return "09"


def schema_example(schema: Any, components: dict[str, Any], depth: int = 0) -> Any:
    if depth > 4 or not isinstance(schema, dict):
        return {}
    if "$ref" in schema:
        ref = schema["$ref"].split("/")[-1]
        return schema_example(components.get(ref, {}), components, depth + 1)
    if "example" in schema:
        return schema["example"]
    if "enum" in schema and schema["enum"]:
        return schema["enum"][0]
    t = schema.get("type")
    if t == "object" or "properties" in schema:
        props = schema.get("properties", {})
        out: dict[str, Any] = {}
        for k, v in list(props.items())[:14]:
            out[k] = schema_example(v, components, depth + 1)
        return out
    if t == "array":
        return [schema_example(schema.get("items", {}), components, depth + 1)]
    if t == "boolean":
        return False
    if t in ("integer", "number"):
        return 0
    fmt = schema.get("format", "")
    if fmt == "uuid":
        return "00000000-0000-4000-8000-000000000001"
    if fmt == "date":
        return "2026-12-26"
    if fmt == "date-time":
        return "2026-12-26T12:00:00Z"
    return ""


def classify_doc(rel_path: str, stem: str) -> tuple[str, str | None]:
    if stem == "Inicio":
        return "inicio", None
    if stem == "Mapa funcional":
        return "mapa", None
    if stem == "Cobertura del sistema":
        return "cobertura", None
    if stem == "Validación pendiente":
        return "validacion", None
    if stem == "Fichas funcionales":
        return "catalogo", None
    if stem == "Guías de operación":
        return "guia", None
    m = re.match(r"Guía (\d{2}) —", stem)
    if m:
        return "guia", m.group(1)
    m = re.match(r"Inventario (\d{2}) —", stem)
    if m:
        return "inventario", m.group(1)
    m = re.match(r"Fichas (\d{2}) —", stem)
    if m:
        return "catalogo", m.group(1)
    if "Referencias/" in rel_path:
        return "referencia", None
    return "otros", None


def parse_inventory_descriptions(vault: Path) -> tuple[dict[str, str], dict[str, str]]:
    """Extract authentic Spanish descriptions for all 378 CLI commands & 191 REST ops from Inventario 01..10."""
    cli_desc: dict[str, str] = {}
    rest_desc: dict[str, str] = {}
    inv_dir = vault / "Cobertura funcional" / "Dominios"
    if not inv_dir.exists():
        return cli_desc, rest_desc
    for md in sorted(inv_dir.glob("Inventario *.md")):
        for line in md.read_text(encoding="utf-8").splitlines():
            m_cli = INV_CLI_ROW_RE.match(line)
            if m_cli:
                cmd_path = m_cli.group(1).strip()
                desc = m_cli.group(2).strip()
                if cmd_path not in cli_desc:
                    cli_desc[cmd_path] = desc
                continue
            m_rest = INV_REST_ROW_RE.match(line)
            if m_rest:
                op_key = f"{m_rest.group(1).strip()} {m_rest.group(2).strip()}"
                desc = m_rest.group(3).strip()
                if op_key not in rest_desc:
                    rest_desc[op_key] = desc
    return cli_desc, rest_desc


def parse_policies_catalog(vault: Path) -> list[dict[str, Any]]:
    """Extract structured policy questions from Políticas y decisiones configurables.md."""
    pol_path = vault / "Cobertura funcional" / "Referencias" / "Políticas y decisiones configurables.md"
    if not pol_path.exists():
        return []
    policies: list[dict[str, Any]] = []
    current_section = "General"
    for line in pol_path.read_text(encoding="utf-8").splitlines():
        if line.startswith("## "):
            current_section = line[3:].strip()
            continue
        m = POLICY_ROW_RE.match(line)
        if m:
            key = m.group(1).strip()
            question = m.group(2).strip()
            impact = m.group(3).strip()
            default_val = m.group(4).strip().strip("`")
            options_raw = m.group(5).strip()
            options = [o.strip().strip("`") for o in options_raw.split(",") if o.strip()]
            scope = m.group(6).strip()
            policies.append({
                "key": key,
                "category": current_section,
                "question": question,
                "impact": impact,
                "defaultValue": default_val,
                "options": options,
                "scope": scope,
            })
    return policies


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--vault", default=None)
    parser.add_argument("--openapi", default=None)
    parser.add_argument("--cli-manifest", default=None)
    args = parser.parse_args()

    project_root = Path(__file__).resolve().parent.parent
    vault = pick_existing(DEFAULT_VAULT_CANDIDATES, args.vault)
    openapi_path = pick_existing(DEFAULT_OPENAPI_CANDIDATES, args.openapi)
    cli_path = pick_existing(DEFAULT_CLI_CANDIDATES, args.cli_manifest)

    registry = json.loads((vault / "Funciones" / "Registro de fichas.json").read_text(encoding="utf-8"))
    trazabilidad = json.loads((vault / "Cobertura funcional" / "Trazabilidad de cobertura.json").read_text(encoding="utf-8"))
    openapi = json.loads(openapi_path.read_text(encoding="utf-8"))
    cli_manifest = json.loads(cli_path.read_text(encoding="utf-8"))

    cli_desc_es, rest_desc_es = parse_inventory_descriptions(vault)
    policies_catalog = parse_policies_catalog(vault)

    fichas_by_nota: dict[str, dict[str, Any]] = {f["nota"]: f for f in registry["fichas"]}

    # Collect all markdown files in vault
    all_notes_raw: dict[str, dict[str, Any]] = {}
    note_lookup: dict[str, dict[str, str]] = {}

    ficha_md_by_id: dict[str, dict[str, Any]] = {}
    docs_full: dict[str, dict[str, Any]] = {}
    doc_entries: list[dict[str, Any]] = []

    for md_path in sorted(vault.rglob("*.md")):
        if ".obsidian" in md_path.parts:
            continue
        rel = md_path.relative_to(vault).as_posix()
        stem = md_path.stem
        content = md_path.read_text(encoding="utf-8")
        if not content.strip():
            continue
        fm, body = parse_frontmatter(content)
        links = list(dict.fromkeys(m.strip() for m in WIKILINK_RE.findall(body) if m.strip()))

        if stem in fichas_by_nota:
            reg = fichas_by_nota[stem]
            fid = reg["id"]
            dom_code = resolve_domain_code(reg["dominio"])
            ficha_md_by_id[fid] = {
                "id": fid,
                "nota": stem,
                "tarea": reg["tarea"],
                "dominio": reg["dominio"],
                "dominioCode": dom_code,
                "capacidad": reg["capacidad"],
                "tipo": reg["tipo"],
                "estado": reg.get("estado", "pendiente-de-validacion"),
                "disponibilidad": reg.get("disponibilidad", ""),
                "cli_principal": reg.get("cli_principal", []),
                "cli_variantes": reg.get("cli_variantes", []),
                "rest": reg.get("rest", []),
                "frontmatter": fm,
                "body": body,
                "links": links,
                "backlinks": [],
                "relPath": rel,
            }
            note_lookup[stem] = {"kind": "ficha", "id": fid, "title": f"{fid} — {reg['tarea']}"}
            note_lookup[fid] = {"kind": "ficha", "id": fid, "title": f"{fid} — {reg['tarea']}"}
            all_notes_raw[stem] = {"kind": "ficha", "id": fid, "links": links}
        else:
            cat, dom_code = classify_doc(rel, stem)
            doc_id = slugify(stem)
            docs_full[doc_id] = {
                "id": doc_id,
                "title": stem,
                "category": cat,
                "dominioCode": dom_code,
                "relPath": rel,
                "frontmatter": fm,
                "body": body,
                "links": links,
                "backlinks": [],
            }
            doc_entries.append({
                "id": doc_id,
                "title": stem,
                "category": cat,
                "dominioCode": dom_code,
                "relPath": rel,
                "excerpt": first_excerpt(body),
                "links": links,
                "backlinks": [],
            })
            note_lookup[stem] = {"kind": "doc", "id": doc_id, "title": stem}
            all_notes_raw[stem] = {"kind": "doc", "id": doc_id, "links": links}

    # Compute backlinks across all notes (just like Obsidian!)
    backlinks_map: dict[str, list[dict[str, str]]] = defaultdict(list)
    for src_title, info in all_notes_raw.items():
        for target_raw in info["links"]:
            target = note_lookup.get(target_raw)
            if not target:
                continue
            target_key = f"{target['kind']}:{target['id']}"
            src_meta = note_lookup.get(src_title)
            if src_meta and not any(b["id"] == src_meta["id"] and b["kind"] == src_meta["kind"] for b in backlinks_map[target_key]):
                backlinks_map[target_key].append({
                    "kind": src_meta["kind"],
                    "id": src_meta["id"],
                    "title": src_meta["title"],
                })

    # Attach backlinks & build index fichas
    fichas_index: list[dict[str, Any]] = []
    fichas_by_domain: dict[str, dict[str, Any]] = defaultdict(dict)
    rest_to_fichas: dict[str, list[str]] = defaultdict(list)
    cli_to_fichas: dict[str, list[str]] = defaultdict(list)
    capabilities_by_domain: dict[str, list[str]] = defaultdict(list)

    for reg in registry["fichas"]:
        fid = reg["id"]
        full = ficha_md_by_id[fid]
        bl = backlinks_map.get(f"ficha:{fid}", [])
        full["backlinks"] = bl
        dom_code = full["dominioCode"]
        if reg["capacidad"] not in capabilities_by_domain[dom_code]:
            capabilities_by_domain[dom_code].append(reg["capacidad"])

        for op in reg.get("rest", []):
            rest_to_fichas[op.strip()].append(fid)
        for cmd in reg.get("cli_principal", []):
            if isinstance(cmd, str):
                cli_to_fichas[cmd.strip()].append(fid)
        for v in reg.get("cli_variantes", []):
            if isinstance(v, str):
                cli_to_fichas[v.strip()].append(fid)
            elif isinstance(v, dict) and isinstance(v.get("ruta"), str):
                cli_to_fichas[v["ruta"].strip()].append(fid)

        fichas_by_domain[dom_code][fid] = full
        fichas_index.append({
            "id": fid,
            "tarea": reg["tarea"],
            "nota": reg["nota"],
            "dominio": reg["dominio"],
            "dominioCode": dom_code,
            "capacidad": reg["capacidad"],
            "tipo": reg["tipo"],
            "estado": reg.get("estado", "pendiente-de-validacion"),
            "disponibilidad": reg.get("disponibilidad", ""),
            "cli_principal": reg.get("cli_principal", []),
            "cli_variantes": reg.get("cli_variantes", []),
            "rest": reg.get("rest", []),
            "excerpt": first_excerpt(full["body"]),
            "backlinkCount": len(bl),
            "linkCount": len(full["links"]),
        })

    for d in doc_entries:
        bl = backlinks_map.get(f"doc:{d['id']}", [])
        d["backlinks"] = bl
        docs_full[d["id"]]["backlinks"] = bl

    # Domain stats + CLI/REST domain mapping from Trazabilidad de cobertura.json
    domain_cli_counts: dict[str, int] = defaultdict(int)
    domain_rest_counts: dict[str, int] = defaultdict(int)
    cli_domain_map: dict[str, str] = {}
    rest_domain_map: dict[str, str] = {}
    for g in trazabilidad.get("grupos", []):
        dc = resolve_domain_code(str(g.get("dominio", "")))
        for c in g.get("cli", []):
            domain_cli_counts[dc] += 1
            cli_domain_map[c] = dc
        for r in g.get("rest", []):
            domain_rest_counts[dc] += 1
            rest_domain_map[r] = dc

    # Build OpenAPI catalog (all 191 operations with full x-* extensions)
    components = openapi.get("components", {}).get("schemas", {})
    openapi_ops: list[dict[str, Any]] = []
    for path_str, methods in sorted(openapi.get("paths", {}).items()):
        for verb, spec in methods.items():
            if verb.lower() not in ("get", "post", "put", "patch", "delete"):
                continue
            method = verb.upper()
            op_key = f"{method} {path_str}"
            tag = (spec.get("tags") or ["general"])[0]

            raw_risk = spec.get("x-riesgo")
            if isinstance(raw_risk, dict):
                risk_level = str(raw_risk.get("riesgo", "escritura"))
                risk_writes = str(raw_risk.get("escribe", ""))
                risk_agent = bool(raw_risk.get("agente", False))
            else:
                risk_level = str(raw_risk) if raw_risk else ("lectura" if method == "GET" else "escritura")
                risk_writes = str(spec.get("x-escribe") or "")
                risk_agent = bool(spec.get("x-agente-permitido", method == "GET"))

            permissions = spec.get("x-permisos-requeridos") or []
            requires_dry_run = bool(spec.get("x-exige-marcha-seca", False))
            requires_live_gate = bool(spec.get("x-exige-compuerta-en-vivo", False))
            requires_idempotency = bool(spec.get("x-exige-llave-de-idempotencia", False))

            params = []
            for p in spec.get("parameters", []):
                params.append({
                    "name": p.get("name", ""),
                    "in": p.get("in", "query"),
                    "required": bool(p.get("required", False)),
                    "description": p.get("description", ""),
                    "type": (p.get("schema") or {}).get("type", "string"),
                })

            req_example = None
            if "requestBody" in spec:
                content_json = spec["requestBody"].get("content", {}).get("application/json", {})
                schema = content_json.get("schema")
                if schema:
                    req_example = schema_example(schema, components)

            unimplemented_reason = UNIMPLEMENTED_REST_REASONS.get(op_key)
            unimplemented = unimplemented_reason is not None or "501" in list(spec.get("responses", {}).keys())
            summary_es = rest_desc_es.get(op_key) or spec.get("summary") or spec.get("description") or f"{method} {path_str}"
            responses = list(spec.get("responses", {}).keys())

            openapi_ops.append({
                "id": slugify(f"{method}-{path_str}"),
                "method": method,
                "path": path_str,
                "key": op_key,
                "tag": tag,
                "dominioCode": rest_domain_map.get(op_key, "09"),
                "summary": summary_es[:260],
                "risk": risk_level,
                "writes": risk_writes,
                "agentAllowed": risk_agent,
                "permissions": permissions,
                "requiresDryRun": requires_dry_run,
                "requiresLiveGate": requires_live_gate,
                "requiresIdempotency": requires_idempotency,
                "unimplemented": unimplemented,
                "unimplementedReason": unimplemented_reason or "",
                "publicRoute": path_str.startswith("/public/"),
                "parameters": params,
                "requestBodyExample": req_example,
                "responses": responses,
                "linkedFichas": sorted(set(rest_to_fichas.get(op_key, []))),
            })

    # Build CLI catalog (all 378 leaf commands with real Spanish descriptions)
    cli_ops: list[dict[str, Any]] = []
    for cmd in cli_manifest.get("commands", []):
        cpath = cmd.get("path", "")
        linked = sorted(set(cli_to_fichas.get(cpath, [])))
        dom_code = cli_domain_map.get(cpath)
        if not dom_code and linked and linked[0] in ficha_md_by_id:
            dom_code = ficha_md_by_id[linked[0]]["dominioCode"]
        dom_code = dom_code or "09"
        cli_ops.append({
            "path": cpath,
            "aliases": cmd.get("aliases", []),
            "risk": cmd.get("risk", "lectura"),
            "agent": bool(cmd.get("agent", False)),
            "draft_only": bool(cmd.get("draft_only", False)),
            "arguments": cmd.get("arguments", []),
            "options": cmd.get("options", []),
            "description": cli_desc_es.get(cpath) or cmd.get("description") or "",
            "linkedFichas": linked,
            "dominioCode": dom_code,
        })

    domains_meta = []
    for code, name, slug, summary in DOMAINS:
        guide_doc = next((d["id"] for d in doc_entries if d["category"] == "guia" and d["dominioCode"] == code), None)
        inv_doc = next((d["id"] for d in doc_entries if d["category"] == "inventario" and d["dominioCode"] == code), None)
        cat_doc = next((d["id"] for d in doc_entries if d["category"] == "catalogo" and d["dominioCode"] == code), None)
        domains_meta.append({
            "code": code,
            "name": name,
            "slug": slug,
            "summary": summary,
            "fichasCount": len(fichas_by_domain[code]),
            "cliCount": domain_cli_counts[code],
            "restCount": domain_rest_counts[code],
            "capabilities": capabilities_by_domain[code],
            "guideId": guide_doc,
            "inventoryId": inv_doc,
            "catalogId": cat_doc,
        })

    operativas = [
        {
            "metodo": "GET",
            "ruta": r if isinstance(r, str) else r.get("ruta", ""),
            "proposito": OPERATIVE_PROBE_DESCRIPTIONS.get(r if isinstance(r, str) else r.get("ruta", ""), "Sonda operativa del servidor"),
        }
        for r in trazabilidad.get("operativas", [])
    ]

    # Write outputs
    src_data = project_root / "src" / "data"
    pub_kb = project_root / "public" / "kb"
    pub_domains = pub_kb / "fichas-by-domain"
    src_data.mkdir(parents=True, exist_ok=True)
    pub_domains.mkdir(parents=True, exist_ok=True)

    kb_index = {
        "commit": registry.get("commit", "af4ced9b7aaf4a45670e493c188c94a7a0d725e5"),
        "repository": "https://github.com/sedecim-com/Accounting",
        "stats": {
            "fichas": len(fichas_index),
            "cliCommands": len(cli_ops),
            "restOps": len(openapi_ops),
            "restPaths": len(openapi.get("paths", {})),
            "domains": len(domains_meta),
            "capabilities": sum(len(d["capabilities"]) for d in domains_meta),
            "docs": len(doc_entries),
            "unimplementedRest": sum(1 for o in openapi_ops if o["unimplemented"]),
            "publicRest": sum(1 for o in openapi_ops if o["publicRoute"]),
            "policies": len(policies_catalog),
        },
        "domains": domains_meta,
        "fichas": fichas_index,
        "docs": doc_entries,
        "noteLookup": note_lookup,
        "operativas": operativas,
    }

    (src_data / "kb-index.json").write_text(json.dumps(kb_index, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    (pub_kb / "docs.json").write_text(json.dumps(docs_full, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    for code, fmap in fichas_by_domain.items():
        (pub_domains / f"{code}.json").write_text(json.dumps(fmap, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    (pub_kb / "openapi-catalog.json").write_text(json.dumps(openapi_ops, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    (pub_kb / "cli-catalog.json").write_text(json.dumps(cli_ops, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    (pub_kb / "policies-catalog.json").write_text(json.dumps(policies_catalog, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")

    cli_with_desc = sum(1 for c in cli_ops if c["description"])
    print(
        f"Compiled KB successfully: {len(fichas_index)} fichas, {len(doc_entries)} docs, "
        f"{len(openapi_ops)} REST ops ({kb_index['stats']['unimplementedRest']} unimplemented), "
        f"{len(cli_ops)} CLI commands ({cli_with_desc} con descripción ES), "
        f"{len(policies_catalog)} policies."
    )
    for d in domains_meta:
        print(f"  [{d['code']}] {d['name']}: {d['fichasCount']} fichas · {d['cliCount']} CLI · {d['restCount']} REST")


if __name__ == "__main__":
    main()
