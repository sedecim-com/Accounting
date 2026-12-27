import React, { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Box,
  Button,
  Card,
  CardActions,
  CardContent,
  Chip,
  Grid2 as Grid,
  InputAdornment,
  List,
  ListItemButton,
  ListItemText,
  Stack,
  TextField,
  Typography,
} from '@mui/material';
import { BookOpen, Compass, FolderKanban, GitBranch, Search, ShieldCheck, Terminal, Webhook } from 'lucide-react';
import { kbIndex } from '@/services/kb-service';
import { SoftLabel, StatWidgetCard } from '@/components/SoftLabel';

const DOMAIN_OP_ROUTES: Record<string, { label: string; route: string }> = {
  '01': { label: 'Contabilidad & Cierre', route: '/contabilidad' },
  '02': { label: 'Bancos y Tesorería', route: '/bancos' },
  '03': { label: 'Clientes (CxC)', route: '/comercial' },
  '04': { label: 'Proveedores (CxP)', route: '/comercial' },
  '05': { label: 'Fiscal y CFDI', route: '/fiscal' },
  '06': { label: 'Nómina MX / US', route: '/nomina' },
  '07': { label: 'Activos e Inventario', route: '/activos' },
  '08': { label: 'Informes Financieros', route: '/informes' },
  '09': { label: 'Administración y Control', route: '/administracion' },
  '10': { label: 'Asistencia IA', route: '/asistencia-ia' },
};

export const KbMapPage: React.FC = () => {
  const navigate = useNavigate();
  const [quickQuery, setQuickQuery] = useState('');

  const quickHits = useMemo(() => {
    const q = quickQuery.trim().toLowerCase();
    if (q.length < 2) return [];
    return kbIndex.fichas
      .filter(
        (f) =>
          f.id.toLowerCase().includes(q) ||
          f.tarea.toLowerCase().includes(q) ||
          f.capacidad.toLowerCase().includes(q) ||
          f.cli_principal.some((c) => c.toLowerCase().includes(q)) ||
          f.rest.some((r) => r.toLowerCase().includes(q)),
      )
      .slice(0, 7);
  }, [quickQuery]);

  return (
    <Stack spacing={3}>
      <Stack direction={{ xs: 'column', md: 'row' }} justifyContent="space-between" alignItems={{ md: 'center' }} spacing={2}>
        <Box>
          <Typography variant="h4">Mapa funcional de Mnemosine (Obsidian)</Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
            Réplica interactiva del vault Obsidian sincronizada con <code>{kbIndex.repository}</code> @ <code>{kbIndex.commit.slice(0, 7)}</code>.
          </Typography>
        </Box>
        <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
          <Button size="small" variant="outlined" startIcon={<BookOpen size={15} />} onClick={() => navigate('/conocimiento/doc/inicio')}>
            Nota Inicio.md
          </Button>
          <Button size="small" variant="outlined" startIcon={<GitBranch size={15} />} onClick={() => navigate('/conocimiento/grafo')}>
            Vista Grafo
          </Button>
          <Button size="small" variant="contained" startIcon={<FolderKanban size={15} />} onClick={() => navigate('/conocimiento/fichas')}>
            Todas las fichas
          </Button>
        </Stack>
      </Stack>

      <Grid container spacing={2}>
        <Grid size={{ xs: 6, md: 3 }}>
          <StatWidgetCard title="Fichas MNE-FUN" value={kbIndex.stats.fichas} subtitle={`${kbIndex.stats.capabilities} capacidades`} color="primary" icon={<FolderKanban size={20} />} onClick={() => navigate('/conocimiento/fichas')} />
        </Grid>
        <Grid size={{ xs: 6, md: 3 }}>
          <StatWidgetCard title="Comandos CLI" value={kbIndex.stats.cliCommands} subtitle="Con descripción en español" color="secondary" icon={<Terminal size={20} />} onClick={() => navigate('/herramientas/cli')} />
        </Grid>
        <Grid size={{ xs: 6, md: 3 }}>
          <StatWidgetCard title="Operaciones REST" value={kbIndex.stats.restOps} subtitle={`${kbIndex.stats.unimplementedRest} rutas 501 señaladas`} color="info" icon={<Webhook size={20} />} onClick={() => navigate('/herramientas/api')} />
        </Grid>
        <Grid size={{ xs: 6, md: 3 }}>
          <StatWidgetCard title="Guías y referencias" value={kbIndex.stats.docs} subtitle={`${kbIndex.stats.policies ?? 153} políticas configurables`} color="success" icon={<ShieldCheck size={20} />} onClick={() => navigate('/conocimiento/guias')} />
        </Grid>
      </Grid>

      <Card>
        <CardContent>
          <Typography variant="subtitle1" sx={{ mb: 1 }}>¿Qué tarea contable, fiscal o operativa buscas hoy?</Typography>
          <TextField
            fullWidth
            size="small"
            value={quickQuery}
            onChange={(e) => setQuickQuery(e.target.value)}
            placeholder="Ej. cierre de periodo, balanza, CFDI, conciliación bancaria, borrador IA, MNE-FUN-044…"
            InputProps={{
              startAdornment: (
                <InputAdornment position="start">
                  <Search size={17} />
                </InputAdornment>
              ),
            }}
          />
          {quickHits.length > 0 && (
            <List dense sx={{ mt: 1, border: 1, borderColor: 'divider', borderRadius: 1.5 }}>
              {quickHits.map((f) => (
                <ListItemButton key={f.id} onClick={() => navigate(`/conocimiento/ficha/${f.id}`)}>
                  <ListItemText
                    primary={`${f.id} — ${f.tarea}`}
                    secondary={`${f.dominio} · ${f.capacidad} · ${f.cli_principal.length} CLI · ${f.rest.length} REST`}
                  />
                </ListItemButton>
              ))}
            </List>
          )}
        </CardContent>
      </Card>

      <Grid container spacing={2.5}>
        {kbIndex.domains.map((dom) => {
          const op = DOMAIN_OP_ROUTES[dom.code];
          return (
            <Grid key={dom.code} size={{ xs: 12, md: 6 }}>
              <Card sx={{ height: '100%', display: 'flex', flexDirection: 'column' }}>
                <CardContent sx={{ flex: 1 }}>
                  <Stack direction="row" justifyContent="space-between" alignItems="flex-start" spacing={1} sx={{ mb: 1 }}>
                    <Stack direction="row" spacing={1} alignItems="center">
                      <Chip label={dom.code} size="small" color="primary" className="mono-num" />
                      <Typography variant="h6" sx={{ fontSize: '1.02rem' }}>{dom.name}</Typography>
                    </Stack>
                    <SoftLabel color={dom.restCount === 0 ? 'warning' : 'success'}>
                      {dom.restCount === 0 ? 'Solo CLI' : `${dom.restCount} REST`}
                    </SoftLabel>
                  </Stack>
                  <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>
                    {dom.summary || `Capacidades y flujos del dominio ${dom.name}.`}
                  </Typography>
                  <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap sx={{ mb: 1.25 }}>
                    <Chip size="small" label={`${dom.fichasCount} fichas`} variant="outlined" className="mono-num" />
                    <Chip size="small" label={`${dom.cliCount} CLI`} variant="outlined" className="mono-num" />
                    <Chip size="small" label={`${dom.restCount} REST`} variant="outlined" className="mono-num" />
                  </Stack>
                  <Stack direction="row" spacing={0.5} flexWrap="wrap" useFlexGap>
                    {dom.capabilities.slice(0, 4).map((cap) => (
                      <Chip key={cap} label={cap} size="small" sx={{ fontSize: '0.72rem' }} />
                    ))}
                    {dom.capabilities.length > 4 && (
                      <Chip label={`+${dom.capabilities.length - 4}`} size="small" variant="outlined" />
                    )}
                  </Stack>
                </CardContent>
                <CardActions sx={{ px: 2, pb: 2, pt: 0, flexWrap: 'wrap', gap: 0.75 }}>
                  {dom.guideId && (
                    <Button size="small" variant="outlined" startIcon={<BookOpen size={14} />} onClick={() => navigate(`/conocimiento/doc/${dom.guideId}`)}>
                      Guía
                    </Button>
                  )}
                  {dom.inventoryId && (
                    <Button size="small" variant="outlined" onClick={() => navigate(`/conocimiento/doc/${dom.inventoryId}`)}>
                      Inventario
                    </Button>
                  )}
                  <Button size="small" variant="outlined" onClick={() => navigate(`/conocimiento/fichas?dominio=${dom.code}`)}>
                    Fichas ({dom.fichasCount})
                  </Button>
                  {op && (
                    <Button size="small" variant="contained" startIcon={<Compass size={14} />} onClick={() => navigate(op.route)}>
                      {op.label}
                    </Button>
                  )}
                </CardActions>
              </Card>
            </Grid>
          );
        })}
      </Grid>
    </Stack>
  );
};
