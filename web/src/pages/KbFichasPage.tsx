import React, { useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  Box,
  Button,
  Card,
  CardContent,
  Chip,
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
import { kbIndex } from '@/services/kb-service';
import { useApp } from '@/context/AppContext';
import { SoftLabel } from '@/components/SoftLabel';

const PAGE_SIZE = 25;

export const KbFichasPage: React.FC = () => {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { validations } = useApp();

  const [query, setQuery] = useState(searchParams.get('q') || '');
  const [domain, setDomain] = useState(searchParams.get('dominio') || 'all');
  const [channel, setChannel] = useState<'all' | 'rest' | 'cli_only'>('all');
  const [valFilter, setValFilter] = useState<'all' | 'pendiente-de-validacion' | 'confirmado' | 'requiere-cambio'>('all');
  const [page, setPage] = useState(1);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return kbIndex.fichas.filter((f) => {
      if (domain !== 'all' && f.dominioCode !== domain) return false;
      if (channel === 'rest' && f.rest.length === 0) return false;
      if (channel === 'cli_only' && f.rest.length > 0) return false;
      const effStatus = validations[f.id]?.status ?? f.estado;
      if (valFilter !== 'all' && effStatus !== valFilter) return false;
      if (!q) return true;
      return (
        f.id.toLowerCase().includes(q) ||
        f.tarea.toLowerCase().includes(q) ||
        f.capacidad.toLowerCase().includes(q) ||
        f.excerpt.toLowerCase().includes(q) ||
        f.cli_principal.some((c) => c.toLowerCase().includes(q)) ||
        f.rest.some((r) => r.toLowerCase().includes(q))
      );
    });
  }, [query, domain, channel, valFilter, validations]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const slice = filtered.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE);

  return (
    <Stack spacing={3}>
      <Stack direction={{ xs: 'column', md: 'row' }} justifyContent="space-between" alignItems={{ md: 'center' }} spacing={2}>
        <Box>
          <Typography variant="h4">Fichas funcionales (MNE-FUN)</Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
            Mostrando <strong>{filtered.length}</strong> de {kbIndex.stats.fichas} fichas compiladas desde el vault Obsidian Mnemosine.
          </Typography>
        </Box>
        <Button variant="outlined" size="small" onClick={() => navigate('/conocimiento/validacion')}>
          Ir a tablero de validación
        </Button>
      </Stack>

      <Card>
        <CardContent>
          <Stack direction={{ xs: 'column', md: 'row' }} spacing={1.5}>
            <TextField
              size="small"
              label="Buscar ficha, tarea, CLI o REST"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setPage(1);
              }}
              sx={{ flex: 2 }}
            />
            <TextField
              select
              size="small"
              label="Dominio"
              value={domain}
              onChange={(e) => {
                const v = e.target.value;
                setDomain(v);
                setPage(1);
                if (v === 'all') searchParams.delete('dominio');
                else searchParams.set('dominio', v);
                setSearchParams(searchParams, { replace: true });
              }}
              sx={{ minWidth: 210 }}
            >
              <MenuItem value="all">Todos los dominios (10)</MenuItem>
              {kbIndex.domains.map((d) => (
                <MenuItem key={d.code} value={d.code}>
                  [{d.code}] {d.name} ({d.fichasCount})
                </MenuItem>
              ))}
            </TextField>
            <TextField
              select
              size="small"
              label="Canal"
              value={channel}
              onChange={(e) => {
                setChannel(e.target.value as 'all' | 'rest' | 'cli_only');
                setPage(1);
              }}
              sx={{ minWidth: 150 }}
            >
              <MenuItem value="all">Todos</MenuItem>
              <MenuItem value="rest">Con API REST</MenuItem>
              <MenuItem value="cli_only">Solo CLI</MenuItem>
            </TextField>
            <TextField
              select
              size="small"
              label="Validación"
              value={valFilter}
              onChange={(e) => {
                setValFilter(e.target.value as 'all' | 'pendiente-de-validacion' | 'confirmado' | 'requiere-cambio');
                setPage(1);
              }}
              sx={{ minWidth: 185 }}
            >
              <MenuItem value="all">Cualquier estado</MenuItem>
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
                <TableCell>ID</TableCell>
                <TableCell>Tarea y resumen</TableCell>
                <TableCell>Dominio / Capacidad</TableCell>
                <TableCell>Canales</TableCell>
                <TableCell>Estado</TableCell>
                <TableCell align="right">Vínculos</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {slice.map((f) => {
                const status = validations[f.id]?.status ?? f.estado;
                return (
                  <TableRow
                    key={f.id}
                    hover
                    sx={{ cursor: 'pointer' }}
                    onClick={() => navigate(`/conocimiento/ficha/${f.id}`)}
                  >
                    <TableCell className="mono-num" sx={{ fontWeight: 700, whiteSpace: 'nowrap' }}>
                      {f.id}
                    </TableCell>
                    <TableCell sx={{ maxWidth: 420 }}>
                      <Typography variant="subtitle2">{f.tarea}</Typography>
                      <Typography variant="caption" color="text.secondary" noWrap display="block">
                        {f.excerpt}
                      </Typography>
                    </TableCell>
                    <TableCell>
                      <Chip label={`[${f.dominioCode}] ${f.dominio}`} size="small" sx={{ mb: 0.4 }} />
                      <Typography variant="caption" color="text.secondary" display="block">
                        {f.capacidad}
                      </Typography>
                    </TableCell>
                    <TableCell>
                      <Stack direction="row" spacing={0.5}>
                        <Chip label={`${f.cli_principal.length} CLI`} size="small" variant="outlined" className="mono-num" />
                        <Chip
                          label={`${f.rest.length} REST`}
                          size="small"
                          variant="outlined"
                          color={f.rest.length > 0 ? 'primary' : 'default'}
                          className="mono-num"
                        />
                      </Stack>
                    </TableCell>
                    <TableCell>
                      <SoftLabel
                        color={
                          status === 'confirmado' ? 'success' : status === 'requiere-cambio' ? 'error' : 'warning'
                        }
                      >
                        {status === 'confirmado' ? 'Confirmado' : status === 'requiere-cambio' ? 'Requiere cambio' : 'Pendiente'}
                      </SoftLabel>
                    </TableCell>
                    <TableCell align="right" className="mono-num">
                      {f.linkCount} / {f.backlinkCount}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </TableContainer>

        <Stack direction="row" justifyContent="space-between" alignItems="center" sx={{ p: 2 }}>
          <Typography variant="caption" color="text.secondary">
            Página {safePage} de {totalPages}
          </Typography>
          <Pagination count={totalPages} page={safePage} onChange={(_, p) => setPage(p)} size="small" color="primary" />
        </Stack>
      </Card>
    </Stack>
  );
};
