import React, { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Box,
  Button,
  Chip,
  Drawer,
  IconButton,
  List,
  ListItemButton,
  ListItemText,
  Stack,
  Tab,
  Tabs,
  TextField,
  Typography,
} from '@mui/material';
import { BookOpen, Layers, Terminal, Webhook, X } from 'lucide-react';
import { kbIndex, loadCliCatalog, loadOpenApiCatalog } from '@/services/kb-service';
import { MethodBadge, RiskBadge, SoftLabel } from '@/components/SoftLabel';
import type { CliCommandEntry, OpenApiOperation } from '@/types/mnemosine';

interface DomainCapabilitiesButtonProps {
  domainCode: string;
  secondaryDomainCode?: string;
}

export const DomainCapabilitiesButton: React.FC<DomainCapabilitiesButtonProps> = ({
  domainCode,
  secondaryDomainCode,
}) => {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState(0);
  const [query, setQuery] = useState('');
  const [ops, setOps] = useState<OpenApiOperation[]>([]);
  const [cmds, setCmds] = useState<CliCommandEntry[]>([]);

  const codes = useMemo(
    () => (secondaryDomainCode ? [domainCode, secondaryDomainCode] : [domainCode]),
    [domainCode, secondaryDomainCode],
  );

  const domains = useMemo(
    () => kbIndex.domains.filter((d) => codes.includes(d.code)),
    [codes],
  );

  const domainFichas = useMemo(
    () => kbIndex.fichas.filter((f) => codes.includes(f.dominioCode)),
    [codes],
  );

  useEffect(() => {
    if (!open) return;
    if (ops.length === 0) loadOpenApiCatalog().then(setOps).catch(() => {});
    if (cmds.length === 0) loadCliCatalog().then(setCmds).catch(() => {});
  }, [open, ops.length, cmds.length]);

  const domainOps = useMemo(
    () => ops.filter((o) => o.dominioCode && codes.includes(o.dominioCode)),
    [ops, codes],
  );

  const domainCmds = useMemo(
    () => cmds.filter((c) => codes.includes(c.dominioCode)),
    [cmds, codes],
  );

  const q = query.trim().toLowerCase();
  const filteredOps = useMemo(
    () =>
      domainOps.filter(
        (o) => !q || o.path.toLowerCase().includes(q) || o.summary.toLowerCase().includes(q) || o.method.toLowerCase().includes(q),
      ),
    [domainOps, q],
  );
  const filteredCmds = useMemo(
    () =>
      domainCmds.filter(
        (c) => !q || c.path.toLowerCase().includes(q) || c.description.toLowerCase().includes(q),
      ),
    [domainCmds, q],
  );
  const filteredFichas = useMemo(
    () =>
      domainFichas.filter(
        (f) => !q || f.id.toLowerCase().includes(q) || f.tarea.toLowerCase().includes(q) || f.capacidad.toLowerCase().includes(q),
      ),
    [domainFichas, q],
  );

  const totalRest = domains.reduce((s, d) => s + d.restCount, 0);
  const totalCli = domains.reduce((s, d) => s + d.cliCount, 0);

  return (
    <>
      <Button
        size="small"
        variant="outlined"
        color="secondary"
        startIcon={<Layers size={15} />}
        onClick={() => setOpen(true)}
      >
        Capacidades ({totalRest} REST · {totalCli} CLI)
      </Button>

      <Drawer
        anchor="right"
        open={open}
        onClose={() => setOpen(false)}
        PaperProps={{ sx: { width: { xs: '100%', sm: 480 }, p: 2.5 } }}
      >
        <Stack spacing={2} sx={{ height: '100%' }}>
          <Stack direction="row" justifyContent="space-between" alignItems="flex-start" spacing={1}>
            <Box>
              <Typography variant="h6" sx={{ fontSize: '1.05rem' }}>
                Capacidades del {domains.map((d) => `[${d.code}] ${d.name}`).join(' + ')}
              </Typography>
              <Typography variant="caption" color="text.secondary">
                Acceso directo a cada endpoint REST, comando CLI y ficha Obsidian del dominio sin perder contexto.
              </Typography>
            </Box>
            <IconButton size="small" onClick={() => setOpen(false)} aria-label="Cerrar cajón">
              <X size={18} />
            </IconButton>
          </Stack>

          <TextField
            size="small"
            placeholder="Filtrar ruta REST, comando CLI o ficha…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            fullWidth
          />

          <Tabs value={tab} onChange={(_, v) => setTab(v)} variant="fullWidth" sx={{ borderBottom: 1, borderColor: 'divider' }}>
            <Tab label={`REST (${domainOps.length || totalRest})`} />
            <Tab label={`CLI (${domainCmds.length || totalCli})`} />
            <Tab label={`Fichas (${domainFichas.length})`} />
          </Tabs>

          <Box sx={{ flex: 1, overflowY: 'auto' }}>
            {tab === 0 && (
              filteredOps.length === 0 ? (
                <Typography variant="body2" color="text.secondary" sx={{ p: 2 }}>
                  Este dominio no tiene rutas REST coincidentes (usa la pestaña CLI).
                </Typography>
              ) : (
                <List dense disablePadding>
                  {filteredOps.map((op) => (
                    <ListItemButton
                      key={op.id}
                      sx={{ borderRadius: 1.5, mb: 0.5, alignItems: 'flex-start', flexDirection: 'column', gap: 0.4 }}
                      onClick={() => {
                        setOpen(false);
                        navigate(`/herramientas/api?op=${encodeURIComponent(op.id)}`);
                      }}
                    >
                      <Stack direction="row" spacing={0.75} alignItems="center" width="100%">
                        <MethodBadge method={op.method} />
                        <Typography variant="caption" className="mono-num" fontWeight={700} noWrap sx={{ flex: 1 }}>
                          {op.path}
                        </Typography>
                        {op.unimplemented ? <SoftLabel color="error">501</SoftLabel> : <RiskBadge risk={op.risk} />}
                      </Stack>
                      <Typography variant="caption" color="text.secondary">
                        {op.summary || op.tag}
                      </Typography>
                    </ListItemButton>
                  ))}
                </List>
              )
            )}

            {tab === 1 && (
              <List dense disablePadding>
                {filteredCmds.map((c) => (
                  <ListItemButton
                    key={c.path}
                    sx={{ borderRadius: 1.5, mb: 0.5, alignItems: 'flex-start', flexDirection: 'column', gap: 0.35 }}
                    onClick={() => {
                      setOpen(false);
                      navigate(`/herramientas/cli?cmd=${encodeURIComponent(c.path)}`);
                    }}
                  >
                    <Stack direction="row" spacing={0.75} alignItems="center" width="100%">
                      <Terminal size={13} />
                      <Typography variant="caption" className="mono-num" fontWeight={700} noWrap sx={{ flex: 1 }}>
                        mnemosine {c.path}
                      </Typography>
                      <RiskBadge risk={c.risk} />
                    </Stack>
                    <Typography variant="caption" color="text.secondary">
                      {c.description || 'Comando CLI del dominio'}
                    </Typography>
                  </ListItemButton>
                ))}
              </List>
            )}

            {tab === 2 && (
              <List dense disablePadding>
                {filteredFichas.map((f) => (
                  <ListItemButton
                    key={f.id}
                    sx={{ borderRadius: 1.5, mb: 0.4 }}
                    onClick={() => {
                      setOpen(false);
                      navigate(`/conocimiento/ficha/${f.id}`);
                    }}
                  >
                    <ListItemText
                      primary={
                        <Stack direction="row" spacing={1} alignItems="center">
                          <Chip label={f.id} size="small" className="mono-num" color="primary" variant="outlined" />
                          <Typography variant="body2" fontWeight={600} noWrap>{f.tarea}</Typography>
                        </Stack>
                      }
                      secondary={`${f.capacidad} · ${f.cli_principal.length} CLI · ${f.rest.length} REST`}
                    />
                  </ListItemButton>
                ))}
              </List>
            )}
          </Box>

          <Stack direction="row" spacing={1} sx={{ pt: 1, borderTop: 1, borderColor: 'divider' }}>
            <Button
              size="small"
              fullWidth
              variant="outlined"
              startIcon={<Webhook size={14} />}
              onClick={() => {
                setOpen(false);
                navigate(`/herramientas/api?dominio=${domainCode}`);
              }}
            >
              API Explorer
            </Button>
            <Button
              size="small"
              fullWidth
              variant="outlined"
              startIcon={<BookOpen size={14} />}
              onClick={() => {
                setOpen(false);
                navigate(`/conocimiento/fichas?dominio=${domainCode}`);
              }}
            >
              Fichas Obsidian
            </Button>
          </Stack>
        </Stack>
      </Drawer>
    </>
  );
};
