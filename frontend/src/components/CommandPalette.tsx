import React, { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import Box from '@mui/material/Box';
import Dialog from '@mui/material/Dialog';
import InputAdornment from '@mui/material/InputAdornment';
import List from '@mui/material/List';
import ListItemButton from '@mui/material/ListItemButton';
import ListItemText from '@mui/material/ListItemText';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import { alpha, useTheme } from '@mui/material/styles';
import { BookOpen, Compass, FolderKanban, Search, Terminal, Webhook } from 'lucide-react';
import { useApp } from '@/context/AppContext';
import { kbIndex, loadCliCatalog, loadOpenApiCatalog, loadPoliciesCatalog } from '@/services/kb-service';
import { MethodBadge, RiskBadge, SoftLabel } from '@/components/SoftLabel';
import type { CliCommandEntry, OpenApiOperation, PolicyCatalogEntry } from '@/types/mnemosine';

const QUICK_ROUTES = [
  { label: 'Centro de Perfiles (6 roles + matriz SoD)', path: '/perfiles', hint: 'Elegir entre los 6 perfiles operativos, autorizador, ejecutivo y consejo' },
  { label: 'Perfil 1 · Captura Manual de Pólizas', path: '/perfil/capturista', hint: 'Plantillas rápidas, pólizas multi-línea y calculadora IVA 16%' },
  { label: 'Perfil 2 · Autoclasificación Bulk', path: '/perfil/configurador', hint: 'Configurar reglas sobre descargas automáticas y turnar a Perfil 4' },
  { label: 'Perfil 3 · Ingesta PDF y OCR', path: '/perfil/ingesta-ocr', hint: 'Subir estados de cuenta PDF y documentos no automáticos' },
  { label: 'Perfil 4 · Autorizador Único y Credenciales', path: '/perfil/autorizador', hint: 'Único con credenciales; autoriza Perfil 2, Perfil 3, IA y cierre' },
  { label: 'Perfil 5 · Ejecutivo / Auditor (Solo lectura)', path: '/perfil/ejecutivo', hint: 'Estados financieros y auditoría forense de pólizas, CFDI y bancos' },
  { label: 'Perfil 6 · Consejo de Administración', path: '/perfil/consejo', hint: 'Board Pack, semáforo de hallazgos y operaciones relevantes' },
  { label: 'Cartera del Despacho', path: '/', hint: 'Resumen multi-entidad (GET /v1/portfolio)' },
  { label: 'Contabilidad & Cierre', path: '/contabilidad', hint: 'Catálogo, pólizas y diagnóstico MNE-FUN-044' },
  { label: 'Bancos y Tesorería', path: '/bancos', hint: 'Estados de cuenta, cotejo y conciliación' },
  { label: 'Clientes y Proveedores (CxC / CxP)', path: '/comercial', hint: 'Facturación, compras y pagos' },
  { label: 'Fiscal y CFDI (México)', path: '/fiscal', hint: 'XML 4.0, IVA PUE/PPD, REP, DIOT y Anexo 24' },
  { label: 'Nómina MX / US', path: '/nomina', hint: 'Corridas, empleados, IMSS/SUA y W-2/941' },
  { label: 'Activos Fijos e Inventario', path: '/activos', hint: 'Depreciación NIF/LISR y valuación de existencias' },
  { label: 'Informes Financieros', path: '/informes', hint: 'Balanza, Balance General, Resultados, Mayor y Flujo' },
  { label: 'Administración y Control Interno', path: '/administracion', hint: 'Integraciones PAC, Webhooks, Blockchain/Bitcoin y /public/v1' },
  { label: 'Asistencia y Revisión con IA', path: '/asistencia-ia', hint: 'Borradores, aclaraciones y precedentes (4 ojos)' },
  { label: 'Explorador API REST (191 ops)', path: '/herramientas/api', hint: 'Contrato OpenAPI con ejecución real o sandbox' },
  { label: 'Constructor CLI (378 comandos)', path: '/herramientas/cli', hint: 'Generador interactivo de comandos mnemosine' },
];

export const CommandPalette: React.FC = () => {
  const theme = useTheme();
  const navigate = useNavigate();
  const { commandPaletteOpen, setCommandPaletteOpen } = useApp();
  const [query, setQuery] = useState('');
  const [apiOps, setApiOps] = useState<OpenApiOperation[]>([]);
  const [cliOps, setCliOps] = useState<CliCommandEntry[]>([]);
  const [policies, setPolicies] = useState<PolicyCatalogEntry[]>([]);

  useEffect(() => {
    if (!commandPaletteOpen) return;
    if (apiOps.length === 0) loadOpenApiCatalog().then(setApiOps).catch(() => {});
    if (cliOps.length === 0) loadCliCatalog().then(setCliOps).catch(() => {});
    if (policies.length === 0) loadPoliciesCatalog().then(setPolicies).catch(() => {});
  }, [commandPaletteOpen, apiOps.length, cliOps.length, policies.length]);

  const results = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matchedScreens = QUICK_ROUTES.filter(
      (r) => !q || r.label.toLowerCase().includes(q) || r.hint.toLowerCase().includes(q),
    ).slice(0, q ? 4 : 3);

    const matchedFichas = kbIndex.fichas
      .filter(
        (f) =>
          !q ||
          f.id.toLowerCase().includes(q) ||
          f.tarea.toLowerCase().includes(q) ||
          f.dominio.toLowerCase().includes(q) ||
          f.capacidad.toLowerCase().includes(q) ||
          f.cli_principal.some((c) => c.toLowerCase().includes(q)) ||
          f.rest.some((r) => r.toLowerCase().includes(q)),
      )
      .slice(0, q ? 8 : 5);

    const matchedDocs = kbIndex.docs
      .filter((d) => !q || d.title.toLowerCase().includes(q) || d.excerpt.toLowerCase().includes(q))
      .slice(0, q ? 5 : 3);

    const matchedApi = q
      ? apiOps
          .filter(
            (o) =>
              o.key.toLowerCase().includes(q) ||
              o.summary.toLowerCase().includes(q) ||
              o.tag.toLowerCase().includes(q),
          )
          .slice(0, 5)
      : [];

    const matchedCli = q
      ? cliOps
          .filter(
            (c) =>
              c.path.toLowerCase().includes(q) ||
              c.description.toLowerCase().includes(q) ||
              c.aliases.some((a) => a.toLowerCase().includes(q)),
          )
          .slice(0, 5)
      : [];

    const matchedPolicies = q
      ? policies
          .filter(
            (p) =>
              p.key.toLowerCase().includes(q) ||
              p.question.toLowerCase().includes(q) ||
              p.category.toLowerCase().includes(q),
          )
          .slice(0, 5)
      : [];

    return { matchedScreens, matchedFichas, matchedDocs, matchedApi, matchedCli, matchedPolicies };
  }, [query, apiOps, cliOps, policies]);

  const handleClose = () => {
    setCommandPaletteOpen(false);
    setQuery('');
  };

  const go = (path: string) => {
    navigate(path);
    handleClose();
  };

  const totalHits =
    results.matchedScreens.length +
    results.matchedFichas.length +
    results.matchedDocs.length +
    results.matchedApi.length +
    results.matchedCli.length +
    results.matchedPolicies.length;

  return (
    <Dialog open={commandPaletteOpen} onClose={handleClose} fullWidth maxWidth="md">
      <Box sx={{ p: 2, borderBottom: `1px solid ${alpha(theme.palette.grey[500], 0.18)}` }}>
        <TextField
          autoFocus
          fullWidth
          variant="standard"
          placeholder="Buscar ficha MNE-FUN-044, pantalla, guía Obsidian, ruta /v1 o comando CLI…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          InputProps={{
            disableUnderline: true,
            startAdornment: (
              <InputAdornment position="start">
                <Search size={20} />
              </InputAdornment>
            ),
            sx: { fontSize: '1rem', fontWeight: 500 },
          }}
        />
      </Box>

      <Box sx={{ maxHeight: 520, overflowY: 'auto', p: 1.5 }}>
        {results.matchedScreens.length > 0 && (
          <Box sx={{ mb: 1.5 }}>
            <Typography variant="overline" color="text.disabled" sx={{ px: 1.5, display: 'block', mb: 0.5 }}>
              Módulos de la Aplicación
            </Typography>
            <List disablePadding>
              {results.matchedScreens.map((s) => (
                <ListItemButton key={s.path} onClick={() => go(s.path)} sx={{ borderRadius: 1.5, py: 0.75 }}>
                  <Compass size={16} style={{ marginRight: 10, flexShrink: 0 }} color={theme.palette.primary.main} />
                  <ListItemText primary={s.label} secondary={s.hint} />
                </ListItemButton>
              ))}
            </List>
          </Box>
        )}

        {results.matchedFichas.length > 0 && (
          <Box sx={{ mb: 1.5 }}>
            <Typography variant="overline" color="text.disabled" sx={{ px: 1.5, display: 'block', mb: 0.5 }}>
              Fichas Funcionales ({kbIndex.stats.fichas})
            </Typography>
            <List disablePadding>
              {results.matchedFichas.map((f) => (
                <ListItemButton
                  key={f.id}
                  onClick={() => go(`/conocimiento/ficha/${f.id}`)}
                  sx={{ borderRadius: 1.5, py: 0.8 }}
                >
                  <FolderKanban size={16} style={{ marginRight: 10, flexShrink: 0 }} color={theme.palette.primary.main} />
                  <ListItemText
                    primary={
                      <Stack direction="row" alignItems="center" spacing={1}>
                        <Typography variant="subtitle2" className="mono-num" sx={{ color: 'primary.main' }}>
                          {f.id}
                        </Typography>
                        <Typography variant="body2" fontWeight={600} noWrap>
                          {f.tarea}
                        </Typography>
                      </Stack>
                    }
                    secondary={`${f.dominio} · ${f.capacidad}`}
                  />
                  <SoftLabel color="default">{f.tipo}</SoftLabel>
                </ListItemButton>
              ))}
            </List>
          </Box>
        )}

        {results.matchedApi.length > 0 && (
          <Box sx={{ mb: 1.5 }}>
            <Typography variant="overline" color="text.disabled" sx={{ px: 1.5, display: 'block', mb: 0.5 }}>
              Operaciones API REST ({kbIndex.stats.restOps})
            </Typography>
            <List disablePadding>
              {results.matchedApi.map((o) => (
                <ListItemButton
                  key={o.id}
                  onClick={() => go(`/herramientas/api?op=${encodeURIComponent(o.id)}`)}
                  sx={{ borderRadius: 1.5, py: 0.8 }}
                >
                  <Webhook size={16} style={{ marginRight: 10, flexShrink: 0 }} color={theme.palette.secondary.main} />
                  <ListItemText
                    primary={
                      <Stack direction="row" alignItems="center" spacing={1}>
                        <MethodBadge method={o.method} />
                        <Typography variant="body2" className="mono-num" fontWeight={600} noWrap>
                          {o.path}
                        </Typography>
                      </Stack>
                    }
                    secondary={o.summary}
                  />
                  <RiskBadge risk={o.risk} />
                </ListItemButton>
              ))}
            </List>
          </Box>
        )}

        {results.matchedCli.length > 0 && (
          <Box sx={{ mb: 1.5 }}>
            <Typography variant="overline" color="text.disabled" sx={{ px: 1.5, display: 'block', mb: 0.5 }}>
              Comandos CLI ({kbIndex.stats.cliCommands})
            </Typography>
            <List disablePadding>
              {results.matchedCli.map((c) => (
                <ListItemButton
                  key={c.path}
                  onClick={() => go(`/herramientas/cli?cmd=${encodeURIComponent(c.path)}`)}
                  sx={{ borderRadius: 1.5, py: 0.8 }}
                >
                  <Terminal size={16} style={{ marginRight: 10, flexShrink: 0 }} color={theme.palette.warning.main} />
                  <ListItemText
                    primary={
                      <Typography variant="body2" className="mono-num" fontWeight={600}>
                        mnemosine {c.path}
                      </Typography>
                    }
                    secondary={c.description}
                  />
                  <RiskBadge risk={c.risk} />
                </ListItemButton>
              ))}
            </List>
          </Box>
        )}

        {results.matchedPolicies.length > 0 && (
          <Box sx={{ mb: 1.5 }}>
            <Typography variant="overline" color="text.disabled" sx={{ px: 1.5, display: 'block', mb: 0.5 }}>
              Políticas Configurables ({policies.length || 153})
            </Typography>
            <List disablePadding>
              {results.matchedPolicies.map((p) => (
                <ListItemButton
                  key={p.key}
                  onClick={() => go(`/conocimiento/guias?tab=politicas&q=${encodeURIComponent(p.key)}`)}
                  sx={{ borderRadius: 1.5, py: 0.75 }}
                >
                  <ListItemText
                    primary={<Typography variant="body2" className="mono-num" fontWeight={600}>{p.key}</Typography>}
                    secondary={p.question}
                  />
                  <SoftLabel color="info">{p.defaultValue || 'configurable'}</SoftLabel>
                </ListItemButton>
              ))}
            </List>
          </Box>
        )}

        {results.matchedDocs.length > 0 && (
          <Box>
            <Typography variant="overline" color="text.disabled" sx={{ px: 1.5, display: 'block', mb: 0.5 }}>
              Guías, Inventarios y Referencias ({kbIndex.stats.docs})
            </Typography>
            <List disablePadding>
              {results.matchedDocs.map((d) => (
                <ListItemButton
                  key={d.id}
                  onClick={() => go(`/conocimiento/doc/${d.id}`)}
                  sx={{ borderRadius: 1.5, py: 0.8 }}
                >
                  <BookOpen size={16} style={{ marginRight: 10, flexShrink: 0 }} color={theme.palette.secondary.main} />
                  <ListItemText primary={d.title} secondary={d.relPath} />
                  <SoftLabel color="secondary">{d.category}</SoftLabel>
                </ListItemButton>
              ))}
            </List>
          </Box>
        )}

        {totalHits === 0 && (
          <Box sx={{ py: 5, textAlign: 'center' }}>
            <Typography variant="body2" color="text.secondary">
              No se encontraron notas, endpoints ni comandos para «{query}».
            </Typography>
          </Box>
        )}
      </Box>
    </Dialog>
  );
};
