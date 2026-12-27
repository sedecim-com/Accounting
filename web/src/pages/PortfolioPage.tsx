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
import { useApp } from '@/context/AppContext';
import { DEMO_MONTHLY_FINANCIALS } from '@/data/demo-data';
import { kbIndex } from '@/services/kb-service';
import { KnowledgeLinkButton, SoftLabel, StatWidgetCard, formatMoney } from '@/components/SoftLabel';
import { PeriodFilterBar } from '@/components/PeriodFilterBar';
import { DEFAULT_PERIOD_FILTER, matchesPeriodFilter, type PeriodFilterValue } from '@/utils/period-filter';

const periodBadge = (status?: string) => {
  if (status === 'hard_closed' || status === 'locked') return <SoftLabel color="success">Cerrado</SoftLabel>;
  if (status === 'soft_closed') return <SoftLabel color="warning">Cierre preliminar</SoftLabel>;
  return <SoftLabel color="info">Abierto</SoftLabel>;
};

export const PortfolioPage: React.FC = () => {
  const navigate = useNavigate();
  const { entities, activeEntity, setActiveEntityId, aiDrafts, aiQuestions, closeStatus } = useApp();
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
      <Stack
        direction={{ xs: 'column', md: 'row' }}
        justifyContent="space-between"
        alignItems={{ xs: 'flex-start', md: 'center' }}
        spacing={2}
      >
        <Box>
          <Typography variant="h4">Cartera del despacho</Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
            Resumen multi-entidad equivalente a <code>GET /v1/portfolio</code> con acceso directo a operación y base Obsidian.
          </Typography>
        </Box>
        <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
          <KnowledgeLinkButton label="Mapa funcional" docId="mapa-funcional" />
          <Button variant="outlined" size="small" startIcon={<Compass size={15} />} onClick={() => navigate('/conocimiento/fichas')}>
            {kbIndex.stats.fichas} fichas MNE-FUN
          </Button>
          <Button variant="contained" size="small" startIcon={<Webhook size={15} />} onClick={() => navigate('/herramientas/api')}>
            Explorador API ({kbIndex.stats.restOps})
          </Button>
        </Stack>
      </Stack>

      <PeriodFilterBar
        value={periodFilter}
        onChange={setPeriodFilter}
        resultCount={chartRows.length}
        resultLabel="meses visibles"
      />

      <Grid container spacing={2.5}>
        <Grid size={{ xs: 12, sm: 6, lg: 3 }}>
          <StatWidgetCard
            title="Entidades activas"
            value={entities.filter((e) => e.is_active).length}
            subtitle="MX (NIF) y US (US-GAAP)"
            color="primary"
            icon={<Building2 size={22} />}
          />
        </Grid>
        <Grid size={{ xs: 12, sm: 6, lg: 3 }}>
          <StatWidgetCard
            title="Bandeja IA (4 ojos)"
            value={totalDrafts + totalQuestions}
            subtitle={`${totalDrafts} borradores · ${totalQuestions} aclaraciones`}
            color="warning"
            icon={<Bot size={22} />}
            onClick={() => navigate('/asistencia-ia')}
          />
        </Grid>
        <Grid size={{ xs: 12, sm: 6, lg: 3 }}>
          <StatWidgetCard
            title="Periodos vencidos abiertos"
            value={openEnded}
            subtitle={`Bloqueos activos en cierre: ${closeStatus.blockers.length}`}
            color={openEnded > 0 ? 'error' : 'success'}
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
        resultCount={chartRows.length}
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
              <Table size="small">
                <TableHead>
                  <TableRow>
                    <TableCell>Entidad</TableCell>
                    <TableCell>Marco</TableCell>
                    <TableCell>Periodo actual</TableCell>
                    <TableCell align="right">IA pendiente</TableCell>
                    <TableCell align="right">Acción</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {entities.map((ent) => {
                    const selected = ent.entity_id === activeEntity.entity_id;
                    return (
                      <TableRow key={ent.entity_id} hover selected={selected}>
                        <TableCell>
                          <Typography variant="subtitle2">{ent.name}</Typography>
                          <Typography variant="caption" color="text.secondary" className="mono-num">
                            {ent.rfc || ent.entity_id}
                          </Typography>
                        </TableCell>
                        <TableCell>
                          <Stack direction="row" spacing={0.5}>
                            <Chip label={ent.jurisdiction} size="small" />
                            <Chip label={ent.gaap} size="small" variant="outlined" />
                          </Stack>
                        </TableCell>
                        <TableCell>
                          <Stack spacing={0.4}>
                            <Typography variant="caption">{ent.current_period?.name ?? 'Sin periodo'}</Typography>
                            <Box>{periodBadge(ent.current_period?.status)}</Box>
                          </Stack>
                        </TableCell>
                        <TableCell align="right" className="mono-num">
                          {selected ? activePendingAi : ent.pending_drafts + ent.pending_questions}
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
              title="Evolución mensual (Demo)"
              subheader={`${activeEntity.name} · Ingresos vs gastos en ${activeEntity.currency}`}
            />
            <CardContent sx={{ height: 270, pt: 0 }}>
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={chartRows.length > 0 ? chartRows : DEMO_MONTHLY_FINANCIALS}>
                  <CartesianGrid strokeDasharray="3 3" opacity={0.35} />
                  <XAxis dataKey="month" />
                  <YAxis tickFormatter={(v) => `${Math.round(v / 1000)}k`} width={48} />
                  <ChartTooltip formatter={(val: number) => formatMoney(val, activeEntity.currency)} />
                  <Area isAnimationActive={false} type="monotone" dataKey="ingresos" name="Ingresos" stroke="#37684D" fill="#37684D" fillOpacity={0.18} />
                  <Area isAnimationActive={false} type="monotone" dataKey="gastos" name="Gastos" stroke="#A63D2F" fill="#A63D2F" fillOpacity={0.14} />
                </AreaChart>
              </ResponsiveContainer>
            </CardContent>
          </Card>
        </Grid>
      </Grid>
    </Stack>
  );
};
