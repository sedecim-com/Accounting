import React, { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Box,
  Button,
  Card,
  CardContent,
  CardHeader,
  Chip,
  Grid2 as Grid,
  LinearProgress,
  MenuItem,
  Pagination,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  TextField,
  Typography,
} from '@mui/material';
import { BookOpen, CheckCircle2, Copy, Download, ShieldAlert } from 'lucide-react';
import { exportValidationsAsMarkdown, kbIndex } from '@/services/kb-service';
import { useApp } from '@/context/AppContext';
import { SoftLabel, StatWidgetCard } from '@/components/SoftLabel';

const PRIORITY_AREAS = [
  { area: 'Cierre de periodo y bloqueos', ficha: 'MNE-FUN-044', domain: '01' },
  { area: 'IVA en flujo de efectivo (PUE vs PPD / REP)', ficha: 'MNE-FUN-144', domain: '05' },
  { area: 'Puerta de 4 ojos en borradores IA', ficha: 'MNE-FUN-344', domain: '10' },
  { area: 'Conciliación bancaria (staging vs mayor)', ficha: 'MNE-FUN-073', domain: '02' },
  { area: 'Contabilidad electrónica SAT Anexo 24 / DIOT', ficha: 'MNE-FUN-160', domain: '05' },
  { area: 'Nómina MX (IMSS / SUA / ISR Art. 96) y US (941/W-2)', ficha: 'MNE-FUN-198', domain: '06' },
];

export const KbValidationPage: React.FC = () => {
  const navigate = useNavigate();
  const { validations, setFichaValidation, notify } = useApp();
  const [domain, setDomain] = useState('all');
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [page, setPage] = useState(1);

  const stats = useMemo(() => {
    let confirmed = 0;
    let changes = 0;
    for (const f of kbIndex.fichas) {
      const s = validations[f.id]?.status ?? f.estado;
      if (s === 'confirmado') confirmed++;
      else if (s === 'requiere-cambio') changes++;
    }
    const pending = kbIndex.fichas.length - confirmed - changes;
    const pct = Math.round(((confirmed + changes) / Math.max(1, kbIndex.fichas.length)) * 100);
    return { confirmed, changes, pending, pct };
  }, [validations]);

  const filteredRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return kbIndex.fichas.filter((f) => {
      if (domain !== 'all' && f.dominioCode !== domain) return false;
      const st = validations[f.id]?.status ?? f.estado;
      if (statusFilter !== 'all' && st !== statusFilter) return false;
      if (!q) return true;
      return f.id.toLowerCase().includes(q) || f.tarea.toLowerCase().includes(q) || f.capacidad.toLowerCase().includes(q);
    });
  }, [domain, search, statusFilter, validations]);

  const totalPages = Math.max(1, Math.ceil(filteredRows.length / 25));
  const safePage = Math.min(page, totalPages);
  const rows = filteredRows.slice((safePage - 1) * 25, safePage * 25);

  const downloadFile = (filename: string, content: string, mime: string) => {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <Stack spacing={3}>
      <Stack direction={{ xs: 'column', md: 'row' }} justifyContent="space-between" alignItems={{ md: 'center' }} spacing={2}>
        <Box>
          <Typography variant="h4">Validación pendiente de negocio</Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
            Control de revisión funcional de las {kbIndex.stats.fichas} fichas MNE-FUN con exportación directa a Obsidian.
          </Typography>
        </Box>
        <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
          <Button size="small" variant="outlined" startIcon={<BookOpen size={15} />} onClick={() => navigate('/conocimiento/doc/validacion-pendiente')}>
            Nota Validación pendiente.md
          </Button>
          <Button
            size="small"
            variant="outlined"
            startIcon={<Copy size={15} />}
            onClick={() => {
              navigator.clipboard?.writeText(exportValidationsAsMarkdown(validations));
              notify('Tabla Markdown de validaciones copiada al portapapeles.');
            }}
          >
            Copiar Markdown
          </Button>
          <Button
            size="small"
            variant="contained"
            startIcon={<Download size={15} />}
            onClick={() => downloadFile('validaciones-mnemosyne.md', exportValidationsAsMarkdown(validations), 'text/markdown')}
          >
            Exportar .md
          </Button>
          <Button
            size="small"
            variant="outlined"
            startIcon={<Download size={15} />}
            onClick={() => downloadFile('validaciones-mnemosyne.json', JSON.stringify(validations, null, 2), 'application/json')}
          >
            JSON
          </Button>
        </Stack>
      </Stack>

      <Grid container spacing={2}>
        <Grid size={{ xs: 12, sm: 4 }}>
          <StatWidgetCard title="Confirmadas" value={stats.confirmed} subtitle="Validadas por criterio contable" color="success" icon={<CheckCircle2 size={20} />} />
        </Grid>
        <Grid size={{ xs: 12, sm: 4 }}>
          <StatWidgetCard title="Requieren cambio" value={stats.changes} subtitle="Observaciones registradas" color="error" icon={<ShieldAlert size={20} />} />
        </Grid>
        <Grid size={{ xs: 12, sm: 4 }}>
          <StatWidgetCard title="Pendientes" value={stats.pending} subtitle={`Avance global: ${stats.pct}%`} color="warning" icon={<BookOpen size={20} />} />
        </Grid>
      </Grid>

      <Card>
        <CardContent>
          <Stack direction="row" justifyContent="space-between" sx={{ mb: 1 }}>
            <Typography variant="subtitle2">Avance de revisión del catálogo MNE-FUN</Typography>
            <Typography variant="subtitle2" className="mono-num">{stats.pct}%</Typography>
          </Stack>
          <LinearProgress variant="determinate" value={stats.pct} sx={{ height: 8, borderRadius: 4 }} />
        </CardContent>
      </Card>

      <Card>
        <CardHeader title="Áreas clave para validación prioritaria" subheader="Extraídas de Validación pendiente.md" />
        <CardContent sx={{ pt: 0 }}>
          <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
            {PRIORITY_AREAS.map((item) => (
              <Chip
                key={item.area}
                label={`${item.area} (${item.ficha})`}
                variant="outlined"
                clickable
                onClick={() => navigate(`/conocimiento/ficha/${item.ficha}`)}
              />
            ))}
          </Stack>
        </CardContent>
      </Card>

      <Card>
        <CardHeader title={`Revisión completa (${filteredRows.length} fichas)`} />
        <CardContent sx={{ pt: 0 }}>
          <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5} sx={{ mb: 1.5 }}>
            <TextField
              size="small"
              label="Buscar ficha o tarea"
              value={search}
              onChange={(e) => { setSearch(e.target.value); setPage(1); }}
              sx={{ flex: 2 }}
            />
            <TextField select size="small" label="Dominio" value={domain} onChange={(e) => { setDomain(e.target.value); setPage(1); }} sx={{ minWidth: 210 }}>
              <MenuItem value="all">Todos los dominios</MenuItem>
              {kbIndex.domains.map((d) => (
                <MenuItem key={d.code} value={d.code}>[{d.code}] {d.name}</MenuItem>
              ))}
            </TextField>
            <TextField select size="small" label="Estado" value={statusFilter} onChange={(e) => { setStatusFilter(e.target.value); setPage(1); }} sx={{ minWidth: 170 }}>
              <MenuItem value="all">Todos</MenuItem>
              <MenuItem value="pendiente-de-validacion">Pendiente</MenuItem>
              <MenuItem value="confirmado">Confirmado</MenuItem>
              <MenuItem value="requiere-cambio">Requiere cambio</MenuItem>
            </TextField>
          </Stack>
        </CardContent>
        <TableContainer>
          <Table size="small">
            <TableHead>
              <TableRow>
                <TableCell>Ficha</TableCell>
                <TableCell>Tarea</TableCell>
                <TableCell>Estado</TableCell>
                <TableCell align="right">Acción rápida</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {rows.map((f) => {
                const st = validations[f.id]?.status ?? f.estado;
                return (
                  <TableRow key={f.id} hover>
                    <TableCell className="mono-num" sx={{ cursor: 'pointer', fontWeight: 700 }} onClick={() => navigate(`/conocimiento/ficha/${f.id}`)}>
                      {f.id}
                    </TableCell>
                    <TableCell sx={{ cursor: 'pointer' }} onClick={() => navigate(`/conocimiento/ficha/${f.id}`)}>
                      {f.tarea}
                    </TableCell>
                    <TableCell>
                      <SoftLabel color={st === 'confirmado' ? 'success' : st === 'requiere-cambio' ? 'error' : 'warning'}>
                        {st}
                      </SoftLabel>
                    </TableCell>
                    <TableCell align="right">
                      <Stack direction="row" spacing={0.5} justifyContent="flex-end">
                        <Button
                          size="small"
                          variant={st === 'confirmado' ? 'contained' : 'outlined'}
                          color="success"
                          onClick={() =>
                            setFichaValidation(f.id, {
                              status: 'confirmado',
                              reviewer: 'Revisor despacho',
                              notes: validations[f.id]?.notes || '',
                              updatedAt: new Date().toISOString(),
                            })
                          }
                        >
                          Confirmar
                        </Button>
                        <Button
                          size="small"
                          variant={st === 'requiere-cambio' ? 'contained' : 'outlined'}
                          color="error"
                          onClick={() =>
                            setFichaValidation(f.id, {
                              status: 'requiere-cambio',
                              reviewer: 'Revisor despacho',
                              notes: validations[f.id]?.notes || 'Revisar criterio',
                              updatedAt: new Date().toISOString(),
                            })
                          }
                        >
                          Cambio
                        </Button>
                      </Stack>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </TableContainer>
        <Stack direction="row" justifyContent="space-between" alignItems="center" sx={{ p: 2 }}>
          <Typography variant="caption" color="text.secondary">
            Página {safePage} de {totalPages} ({filteredRows.length} fichas)
          </Typography>
          <Pagination size="small" color="primary" count={totalPages} page={safePage} onChange={(_, p) => setPage(p)} />
        </Stack>
      </Card>
    </Stack>
  );
};
