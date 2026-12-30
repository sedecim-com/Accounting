import React, { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Alert,
  Box,
  Button,
  Card,
  CardContent,
  CardHeader,
  Chip,
  Grid2 as Grid,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  Typography,
} from '@mui/material';
import { alpha } from '@mui/material/styles';
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip as ChartTooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { Bot, Building2, CalendarClock, Compass, ShieldAlert, Webhook } from 'lucide-react';
import { NOT_READ, useApp } from '@/context/AppContext';
import { DEMO_MONTHLY_FINANCIALS } from '@/data/demo-data';
import { kbIndex } from '@/services/kb-service';
import { KnowledgeLinkButton, SoftLabel, StatWidgetCard, formatMoney } from '@/components/SoftLabel';
import { FiguresNotRead } from '@/components/FiguresNotRead';
import { PeriodFilterBar } from '@/components/PeriodFilterBar';
import { DEFAULT_PERIOD_FILTER, matchesPeriodFilter, type PeriodFilterValue } from '@/utils/period-filter';

const periodBadge = (status?: string) => {
  if (status === 'hard_closed' || status === 'locked') return <SoftLabel color="success">Cerrado</SoftLabel>;
  if (!status) return <SoftLabel>{NOT_READ}</SoftLabel>;
  if (status === 'soft_closed') return <SoftLabel color="warning">Cierre preliminar</SoftLabel>;
  if (status === 'open') return <SoftLabel color="info">Abierto</SoftLabel>;
  return <SoftLabel>{status}</SoftLabel>;
};

export const PortfolioPage: React.FC = () => {
  const navigate = useNavigate();
  const { apiConfig, entities, activeEntity, setActiveEntityId, aiDrafts, aiQuestions, closeStatus, counted } = useApp();
  const [periodFilter, setPeriodFilter] = useState<PeriodFilterValue>(DEFAULT_PERIOD_FILTER);
  const chartRows = useMemo(
    () => DEMO_MONTHLY_FINANCIALS.filter((m) => matchesPeriodFilter(m.period, periodFilter)),
    [periodFilter],
  );

  const totalDrafts = entities.reduce((s, e) => s + e.pending_drafts, 0);
  const totalQuestions = entities.reduce((s, e) => s + e.pending_questions, 0);
  const openEnded = entities.reduce((s, e) => s + e.ended_open_periods, 0);
  const activePendingAi =
    aiDrafts.filter((d) => d.status === 'pending_review').length +
    aiQuestions.filter((q) => q.status === 'pending').length;

  return (
    <Stack spacing={3}>
      {/* Minimal-style dark-emerald Welcome Hero Card */}
      <Card
        sx={{
          p: { xs: 3, md: 3.5 },
          borderRadius: '16px',
          color: '#FFFFFF',
          position: 'relative',
          overflow: 'hidden',
          background:
            'linear-gradient(135deg, rgba(20, 26, 33, 0.96) 0%, rgba(28, 37, 46, 0.94) 52%, rgba(0, 120, 103, 0.92) 100%)',
          boxShadow: `0 12px 24px -4px ${alpha('#141A21', 0.28)}`,
          '&::after': {
            content: '""',
            position: 'absolute',
            top: -80,
            right: -60,
            width: 280,
            height: 280,
            borderRadius: '50%',
            background: 'radial-gradient(circle, rgba(91, 228, 155, 0.24) 0%, rgba(0, 167, 111, 0) 70%)',
            pointerEvents: 'none',
          },
        }}
      >
        <Stack
          direction={{ xs: 'column', md: 'row' }}
          justifyContent="space-between"
          alignItems={{ xs: 'flex-start', md: 'center' }}
          spacing={2.5}
          sx={{ position: 'relative', zIndex: 1 }}
        >
          <Box sx={{ maxWidth: 680 }}>
            <Chip
              label={`${activeEntity.jurisdiction} · ${activeEntity.gaap} · ${activeEntity.current_period?.name ?? 'Periodo activo'}`}
              size="small"
              sx={{
                mb: 1.5,
                bgcolor: 'rgba(0, 167, 111, 0.22)',
                color: '#5BE49B',
                fontWeight: 700,
                borderRadius: '6px',
              }}
            />
            <Typography variant="h4" sx={{ color: '#FFFFFF', mb: 0.75 }}>
              Cartera del despacho · {activeEntity.name}
            </Typography>
            <Typography variant="body2" sx={{ color: 'rgba(255, 255, 255, 0.76)', lineHeight: 1.6 }}>
              Resumen multi-entidad equivalente a <code style={{ color: '#5BE49B' }}>GET /v1/portfolio</code> con operación contable en 10 dominios, 6 perfiles SoD y base Obsidian en vivo.
            </Typography>
          </Box>
          <Stack direction="row" spacing={1.25} flexWrap="wrap" useFlexGap>
            <Button
              variant="contained"
              color="primary"
              startIcon={<Webhook size={16} />}
              onClick={() => navigate('/herramientas/api')}
            >
              Explorador API ({kbIndex.stats.restOps})
            </Button>
            <Button
              variant="outlined"
              startIcon={<Compass size={16} />}
              onClick={() => navigate('/conocimiento/fichas')}
              sx={{
                color: '#FFFFFF',
                borderColor: 'rgba(255,255,255,0.28)',
                '&:hover': { borderColor: '#5BE49B', bgcolor: 'rgba(91, 228, 155, 0.08)' },
              }}
            >
              {kbIndex.stats.fichas} fichas MNE-FUN
            </Button>
            <KnowledgeLinkButton
              label="Mapa funcional"
              docId="mapa-funcional"
              sx={{
                color: '#FFFFFF',
                borderColor: 'rgba(255,255,255,0.28)',
                '&:hover': { borderColor: '#5BE49B', bgcolor: 'rgba(91, 228, 155, 0.08)' },
              }}
            />
          </Stack>
        </Stack>
      </Card>

      <Grid container spacing={2.5}>
        <Grid size={{ xs: 12, sm: 6, lg: 3 }}>
          <StatWidgetCard
            title="Entidades activas"
            value={counted(entities.filter((e) => e.is_active).length, 'entities')}
            subtitle={apiConfig.mode === 'live' ? undefined : 'MX (NIF) y US (US-GAAP)'}
            color="primary"
            icon={<Building2 size={22} />}
          />
        </Grid>
        <Grid size={{ xs: 12, sm: 6, lg: 3 }}>
          <StatWidgetCard
            title="Bandeja IA (4 ojos)"
            value={counted(totalDrafts + totalQuestions, 'entities')}
            subtitle={`${counted(totalDrafts, 'entities')} borradores · ${counted(totalQuestions, 'entities')} aclaraciones`}
            color="warning"
            icon={<Bot size={22} />}
            onClick={() => navigate('/asistencia-ia')}
          />
        </Grid>
        <Grid size={{ xs: 12, sm: 6, lg: 3 }}>
          <StatWidgetCard
            title="Periodos vencidos abiertos"
            value={counted(openEnded, 'entities')}
            subtitle={`Bloqueos activos en cierre: ${counted(closeStatus.blockers.length, 'close')}`}
            color={openEnded > 0 ? 'error' : counted(0, 'entities') === 0 ? 'success' : 'info'}
            icon={<CalendarClock size={22} />}
            onClick={() => navigate('/contabilidad')}
          />
        </Grid>
        <Grid size={{ xs: 12, sm: 6, lg: 3 }}>
          <StatWidgetCard
            title="Cobertura documentada"
            value={`${kbIndex.stats.cliCommands} CLI`}
            subtitle={`${kbIndex.stats.restOps} REST · ${kbIndex.stats.domains} dominios`}
            color="secondary"
            icon={<ShieldAlert size={22} />}
            onClick={() => navigate('/conocimiento/cobertura')}
          />
        </Grid>
      </Grid>

      <Alert severity="info" variant="outlined" sx={{ borderRadius: 2 }}>
        <strong>Límite honesto de <code>/v1/portfolio</code>:</strong> el resumen multi-entidad devuelve{' '}
        <code>not_evaluated: [&quot;close_readiness&quot;]</code>. Para verificar bloqueos de cierre reales de{' '}
        <strong>{activeEntity.name}</strong>, abre el diagnóstico de periodo (
        <Button size="small" sx={{ p: 0, minWidth: 0, verticalAlign: 'baseline' }} onClick={() => navigate('/conocimiento/ficha/MNE-FUN-044')}>
          MNE-FUN-044
        </Button>
        ).
      </Alert>

      <PeriodFilterBar
        value={periodFilter}
        onChange={setPeriodFilter}
        resultCount={apiConfig.mode === 'live' ? undefined : chartRows.length}
        resultLabel="meses visibles"
      />

      <Grid container spacing={2.5}>
        <Grid size={{ xs: 12, lg: 7 }}>
          <Card>
            <CardHeader
              title="Entidades de la firma"
              subheader="Selecciona una entidad para operar sus libros o consultar su periodo vigente"
            />
            <TableContainer>
              <Table size="small" sx={{ '& th, & td': { px: 1.5 } }}>
                <TableHead>
                  <TableRow>
                    <TableCell>Entidad y marco</TableCell>
                    <TableCell>Periodo actual</TableCell>
                    <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>IA pend.</TableCell>
                    <TableCell align="right">Acción</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {entities.map((ent) => {
                    const selected = ent.entity_id === activeEntity.entity_id;
                    return (
                      <TableRow key={ent.entity_id} hover selected={selected}>
                        <TableCell>
                          <Typography variant="subtitle2" sx={{ lineHeight: 1.3 }}>{ent.name}</Typography>
                          <Stack direction="row" spacing={0.75} alignItems="center" flexWrap="wrap" useFlexGap sx={{ mt: 0.4 }}>
                            <Typography variant="caption" color="text.secondary" className="mono-num">
                              {ent.rfc || ent.entity_id}
                            </Typography>
                            <Chip
                              label={`${ent.jurisdiction} · ${ent.gaap}`}
                              size="small"
                              variant="outlined"
                              sx={{ height: 20, fontSize: '0.68rem' }}
                            />
                          </Stack>
                        </TableCell>
                        <TableCell>
                          <Stack spacing={0.4}>
                            <Typography variant="caption" noWrap>{ent.current_period?.name ?? 'Sin periodo'}</Typography>
                            <Box>{periodBadge(ent.current_period?.status)}</Box>
                          </Stack>
                        </TableCell>
                        <TableCell align="right" className="mono-num">
                          {selected && apiConfig.mode !== 'live' ? activePendingAi : ent.pending_drafts + ent.pending_questions}
                        </TableCell>
                        <TableCell align="right">
                          <Button
                            size="small"
                            variant={selected ? 'contained' : 'outlined'}
                            onClick={() => {
                              setActiveEntityId(ent.entity_id);
                              navigate('/contabilidad');
                            }}
                          >
                            {selected ? 'Operar' : 'Cambiar'}
                          </Button>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </TableContainer>
          </Card>
        </Grid>

        <Grid size={{ xs: 12, lg: 5 }}>
          <Card sx={{ height: '100%' }}>
            <CardHeader
              title={apiConfig.mode === 'live' ? 'Evolución mensual' : 'Evolución mensual (Demo)'}
              subheader={`${activeEntity.name} · Ingresos vs gastos en ${activeEntity.currency}`}
            />
            <CardContent sx={{ height: 270, pt: 1 }}>
              {apiConfig.mode === 'live' ? <FiguresNotRead /> : <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={chartRows.length > 0 ? chartRows : DEMO_MONTHLY_FINANCIALS}>
                  <defs>
                    <linearGradient id="mneRevGrad" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="#00A76F" stopOpacity={0.28} />
                      <stop offset="95%" stopColor="#00A76F" stopOpacity={0.02} />
                    </linearGradient>
                    <linearGradient id="mneExpGrad" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="#FFAB00" stopOpacity={0.26} />
                      <stop offset="95%" stopColor="#FFAB00" stopOpacity={0.02} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid strokeDasharray="3 3" stroke="rgba(145, 158, 171, 0.2)" vertical={false} />
                  <XAxis dataKey="month" axisLine={false} tickLine={false} />
                  <YAxis axisLine={false} tickLine={false} tickFormatter={(v) => `${Math.round(v / 1000)}k`} width={48} />
                  <ChartTooltip formatter={(val: number) => formatMoney(val, activeEntity.currency)} />
                  <Area isAnimationActive={false} type="monotone" dataKey="ingresos" name="Ingresos" stroke="#00A76F" strokeWidth={2.5} fill="url(#mneRevGrad)" />
                  <Area isAnimationActive={false} type="monotone" dataKey="gastos" name="Gastos" stroke="#FFAB00" strokeWidth={2.5} fill="url(#mneExpGrad)" />
                </AreaChart>
              </ResponsiveContainer>}
            </CardContent>
          </Card>
        </Grid>
      </Grid>
    </Stack>
  );
};
