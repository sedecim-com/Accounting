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
import { Area, AreaChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip as ChartTooltip, XAxis, YAxis } from 'recharts';
import { AlertTriangle, CheckCircle2, Download, FileSpreadsheet, Landmark, Printer, ShieldAlert, TrendingUp } from 'lucide-react';
import { NOT_READ, useApp } from '@/context/AppContext';
import { DEMO_MONTHLY_FINANCIALS } from '@/data/demo-data';
import { SoftLabel, StatWidgetCard, formatMoney } from '@/components/SoftLabel';
import { FiguresNotRead } from '@/components/FiguresNotRead';
import { PeriodFilterBar } from '@/components/PeriodFilterBar';
import {
  DEFAULT_PERIOD_FILTER,
  describePeriodFilter,
  matchesPeriodFilter,
  periodSlug,
  type PeriodFilterValue,
} from '@/utils/period-filter';
import { demoNumber } from '@/utils/money';
import { draftsUnread } from '@/utils/list-reads';

interface BoardFinding {
  id: string;
  severity: 'error' | 'warning' | 'success';
  category: string;
  title: string;
  impact: string;
  recommendation: string;
}

/** With real data the console looks at two things only, and one it could not read raises no finding. */
const FINDINGS_READ =
  'Con datos reales sólo se revisan el cierre del periodo y los borradores de IA; que no aparezca un hallazgo no quiere decir que no lo haya.';

export const ProfileBoardPage: React.FC = () => {
  const navigate = useNavigate();
  const {
    apiConfig,
    activeEntity,
    trialBalance,
    closeStatus,
    inventoryItems,
    invoices,
    journalEntries,
    payrollRuns,
    anchors,
    aiDrafts,
    ocrDocuments,
    ruleProposals,
    counted,
    listReads,
  } = useApp();

  const [periodFilter, setPeriodFilter] = useState<PeriodFilterValue>(DEFAULT_PERIOD_FILTER);

  const live = apiConfig.mode === 'live';
  const filteredMonthly = useMemo(
    () => DEMO_MONTHLY_FINANCIALS.filter((m) => matchesPeriodFilter(m.period, periodFilter)),
    [periodFilter],
  );

  const summary = useMemo(() => {
    const assets = trialBalance.filter((r) => r.account_type === 'asset').reduce((s, r) => s + r.ending_balance, 0);
    const cash = trialBalance.filter((r) => r.account_code.startsWith('1020')).reduce((s, r) => s + r.ending_balance, 0);
    const liab = trialBalance.filter((r) => r.account_type === 'liability').reduce((s, r) => s + Math.abs(r.ending_balance), 0);
    const equity = trialBalance.filter((r) => r.account_type === 'equity').reduce((s, r) => s + Math.abs(r.ending_balance), 0);
    const revBase = trialBalance.filter((r) => r.account_type === 'revenue').reduce((s, r) => s + Math.abs(r.ending_balance), 0);
    const expBase = trialBalance.filter((r) => r.account_type === 'expense').reduce((s, r) => s + r.ending_balance, 0);
    const rev = periodFilter.mode === 'all' ? revBase : filteredMonthly.reduce((s, m) => s + m.ingresos, 0);
    const exp = periodFilter.mode === 'all' ? expBase : filteredMonthly.reduce((s, m) => s + m.gastos, 0);
    const netIncome = rev - exp;
    const ivaPpdAsset = trialBalance.find((r) => r.account_code === '1190-01')?.ending_balance ?? 0;
    const ivaPpdLiab = Math.abs(trialBalance.find((r) => r.account_code === '2090-01')?.ending_balance ?? 0);
    const cxcOpen = invoices.filter((i) => matchesPeriodFilter(i.issue_date, periodFilter)).reduce((s, i) => s + demoNumber(i.balance_due), 0);
    const marginPct = rev > 0 ? ((netIncome / rev) * 100).toFixed(1) : '0.0';
    const isBalanced = Math.abs(assets - (liab + equity + (revBase - expBase))) < 0.01;
    // With real data nothing gives these figures: they are not zero, they are not known.
    if (live) return { assets: NaN, cash: NaN, liab: NaN, equity: NaN, rev: NaN, exp: NaN, netIncome: NaN, marginPct: '—', ivaPpdAsset: 0, ivaPpdLiab: 0, cxcOpen: NaN, isBalanced: false };
    return { assets, cash, liab, equity: equity + (revBase - expBase), rev, exp, netIncome, marginPct, ivaPpdAsset, ivaPpdLiab, cxcOpen, isBalanced };
  }, [live, trialBalance, invoices, periodFilter, filteredMonthly]);

  const findings = useMemo<BoardFinding[]>(() => {
    const list: BoardFinding[] = [];
    if (closeStatus.blockers.length > 0) {
      list.push({
        id: 'f-close',
        severity: 'error',
        category: 'Cierre contable',
        title: `${closeStatus.blockers.length} bloqueo(s) impiden el cierre definitivo de ${closeStatus.period_name}`,
        impact: closeStatus.blockers.map((b) => b.label).join(' · '),
        recommendation: 'Instruir al Autorizador (Perfil 4) y Contraloría a liberar bloqueos antes del corte fiscal.',
      });
    } else if (!live || closeStatus.can_close) {
      list.push({
        id: 'f-close-ok',
        severity: 'success',
        category: 'Cierre contable',
        title: `Periodo ${closeStatus.period_name} sin bloqueos de cierre`,
        impact: 'Conciliación, balanza y sub-auxiliares listos para dictamen.',
        recommendation: 'Mantener calendario de cierre mensual.',
      });
    }

    if (counted(0, 'close') === NOT_READ) {
      list.push({
        id: 'f-close-unread',
        severity: 'warning',
        category: 'Cierre contable',
        title: 'Diagnóstico de cierre sin leer',
        impact: 'No se sabe si hay bloqueos que impidan el cierre.',
        recommendation: 'Sincronizar otra vez antes de presentar este informe.',
      });
    }

    const nrvRisk = inventoryItems.filter((i) => i.nrv_unit_value < i.unit_cost);
    if (nrvRisk.length > 0) {
      const diff = nrvRisk.reduce((s, i) => s + (i.unit_cost - i.nrv_unit_value) * i.quantity_on_hand, 0);
      list.push({
        id: 'f-nrv',
        severity: 'warning',
        category: 'Valuación NIF C-4',
        title: `${nrvRisk.length} SKU(s) de inventario por debajo de costo (ajuste VNR)`,
        impact: `Deterioro estimado de ${formatMoney(diff, activeEntity.currency)} en ${nrvRisk.map((i) => i.sku).join(', ')}.`,
        recommendation: 'Autorizar reserva de valuación antes del cierre anual.',
      });
    }

    if (summary.ivaPpdAsset + summary.ivaPpdLiab > 0) {
      list.push({
        id: 'f-iva',
        severity: 'warning',
        category: 'Exposición fiscal SAT',
        title: 'Saldos de IVA PPD sujetos a emisión/recepción de REP',
        impact: `IVA por acreditar: ${formatMoney(summary.ivaPpdAsset, activeEntity.currency)} · IVA por trasladar: ${formatMoney(summary.ivaPpdLiab, activeEntity.currency)}.`,
        recommendation: 'Dar seguimiento a complementos de pago (REP) para optimizar flujo fiscal del mes.',
      });
    }

    const pendingGov =
      aiDrafts.filter((d) => d.status === 'pending_review').length +
      ocrDocuments.filter((o) => o.status === 'pending_approval').length +
      ruleProposals.filter((r) => r.status === 'pending_approval').length;
    // Of these, only the drafts are read with real data.
    if (counted(pendingGov, 'drafts') === NOT_READ) {
      list.push({
        id: 'f-gov-unread',
        severity: 'warning',
        category: 'Gobierno y control 4 ojos',
        title: listReads.drafts === 'partial' ? 'Lectura parcial de los borradores de IA' : 'Borradores de IA sin leer',
        impact: draftsUnread(listReads.drafts),
        recommendation: 'Revisarlos completos en la terminal: mnemosine drafts.',
      });
    } else if (pendingGov > 0) {
      list.push({
        id: 'f-gov',
        severity: 'warning',
        category: 'Gobierno y control 4 ojos',
        title: `${pendingGov} decisión(es) pendientes en puerta de autorización (Perfil 4)`,
        impact: live ? 'Borradores de IA pendientes de firma.' : 'Incluye borradores IA, documentos PDF/OCR y reglas de autoclasificación pendientes de firma.',
        recommendation: 'Revisar SLA de autorización para evitar acumulación al cierre.',
      });
    }

    if (!live) list.push({
      id: 'f-integrity',
      severity: 'success',
      category: 'Integridad del libro mayor',
      title: `Ecuación contable cuadrada y ${anchors.length} sello(s) criptográficos activos`,
      impact: `Activo = Pasivo + Capital (${formatMoney(summary.assets, activeEntity.currency)}).${anchors[0] ? ` Último anclaje: ${anchors[0].chain}.` : ''}`,
      recommendation: 'Continuar sellado criptográfico en cada cierre mensual.',
    });
    return list;
  }, [live, counted, listReads.drafts, activeEntity.currency, aiDrafts, anchors, closeStatus, inventoryItems, ocrDocuments, ruleProposals, summary]);

  const materialOps = useMemo(() => {
    // The console reads the latest entries, drafts among them: the largest of those are not the largest of the period.
    if (live) return [];
    const topEntries = [...journalEntries]
      .filter((e) => matchesPeriodFilter(e.entry_date, periodFilter))
      .sort((a, b) => demoNumber(b.total_debit) - demoNumber(a.total_debit))
      .slice(0, 5)
      .map((e) => ({
        date: e.entry_date,
        type: `Póliza (${e.source})`,
        detail: `${e.entry_number} · ${e.description}`,
        amount: demoNumber(e.total_debit),
        status: e.status,
      }));
    const topPayroll = payrollRuns
      .filter(() => matchesPeriodFilter('2026-12-15', periodFilter))
      .slice(0, 2)
      .map((p) => ({
        date: '2026-12-15',
        type: `Nómina ${p.jurisdiction}`,
        detail: `${p.period_label} (${p.employees_count} colaboradores)`,
        amount: p.gross_total,
        status: p.status,
      }));
    return [...topEntries, ...topPayroll].sort((a, b) => b.amount - a.amount).slice(0, 6);
  }, [live, journalEntries, payrollRuns, periodFilter]);

  const exportBoardPack = () => {
    const lines = [
      `# Informe para el Consejo de Administración — ${activeEntity.name}`,
      `Corte: ${describePeriodFilter(periodFilter)} · Marco: ${activeEntity.gaap} (${activeEntity.currency})`,
      '',
      '## Resumen Financiero',
      `- Ingresos acumulados: ${formatMoney(summary.rev, activeEntity.currency)}`,
      `- Utilidad neta: ${formatMoney(summary.netIncome, activeEntity.currency)} (Margen ${summary.marginPct}%)`,
      `- Caja y bancos: ${formatMoney(summary.cash, activeEntity.currency)}`,
      `- Capital contable: ${formatMoney(summary.equity, activeEntity.currency)}`,
      `- Ecuación contable: ${live ? 'No informado' : summary.isBalanced ? 'Cuadrada (is_balanced: true)' : 'Requiere revisión'}`,
      '',
      '## Hallazgos sobre Estados Financieros',
      ...(live ? [FINDINGS_READ] : []),
      ...findings.map((f) => `- **[${f.category}] ${f.title}**: ${f.impact} _Acción:_ ${f.recommendation}`),
      '',
      '## Operaciones Relevantes',
      ...(live ? ['No informado'] : []),
      ...materialOps.map((op) => `- ${op.date} | ${op.type} | ${op.detail} | ${formatMoney(op.amount, activeEntity.currency)} (${op.status})`),
    ];
    const blob = new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `informe-consejo-${activeEntity.jurisdiction.toLowerCase()}-${periodSlug(periodFilter)}.md`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <Stack spacing={3}>
      <Stack direction={{ xs: 'column', md: 'row' }} justifyContent="space-between" alignItems={{ md: 'center' }} spacing={2}>
        <Box>
          <Stack direction="row" spacing={1} alignItems="center">
            <SoftLabel color="success">Perfil 6 · Consejo de Administración</SoftLabel>
            <Typography variant="h4">Informe ejecutivo, hallazgos y operaciones relevantes</Typography>
          </Stack>
          <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
            Board Pack en vivo de <strong>{activeEntity.name}</strong> ({activeEntity.gaap} · {activeEntity.currency}). Solo lectura estratégica.
          </Typography>
        </Box>
        <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
          <Button size="small" variant="outlined" startIcon={<FileSpreadsheet size={15} />} onClick={() => navigate('/informes')}>
            Estados financieros
          </Button>
          <Button size="small" variant="outlined" startIcon={<Printer size={15} />} onClick={() => window.print()}>
            Imprimir
          </Button>
          <Button size="small" variant="contained" startIcon={<Download size={15} />} onClick={exportBoardPack}>
            Descargar Board Pack (.md)
          </Button>
        </Stack>
      </Stack>

      <PeriodFilterBar
        value={periodFilter}
        onChange={setPeriodFilter}
        resultCount={live ? undefined : filteredMonthly.length}
        resultLabel="meses"
      />

      <Grid container spacing={2}>
        <Grid size={{ xs: 6, md: 3 }}>
          <StatWidgetCard title="Ingresos acumulados" value={formatMoney(summary.rev, activeEntity.currency)} subtitle="Periodo vigente" color="primary" icon={<TrendingUp size={20} />} />
        </Grid>
        <Grid size={{ xs: 6, md: 3 }}>
          <StatWidgetCard title="Utilidad neta" value={formatMoney(summary.netIncome, activeEntity.currency)} subtitle={`Margen neto: ${summary.marginPct}%`} color="success" icon={<CheckCircle2 size={20} />} />
        </Grid>
        <Grid size={{ xs: 6, md: 3 }}>
          <StatWidgetCard title="Caja disponible" value={formatMoney(summary.cash, activeEntity.currency)} subtitle={`CxC abiertas: ${formatMoney(summary.cxcOpen, activeEntity.currency)}`} color="info" icon={<Landmark size={20} />} />
        </Grid>
        <Grid size={{ xs: 6, md: 3 }}>
          <StatWidgetCard
            title="Hallazgos críticos / alerta"
            value={live ? NOT_READ : findings.filter((f) => f.severity !== 'success').length}
            subtitle={`Capital: ${formatMoney(summary.equity, activeEntity.currency)}`}
            color={findings.some((f) => f.severity === 'error') ? 'error' : 'warning'}
            icon={<ShieldAlert size={20} />}
          />
        </Grid>
      </Grid>

      <Grid container spacing={2.5}>
        <Grid size={{ xs: 12, lg: 6 }}>
          <Card sx={{ height: '100%' }}>
            <CardHeader
              title="Hallazgos y alertas sobre estados financieros"
              subheader={live ? FINDINGS_READ : 'Evaluados en tiempo real sobre cierre, valuación, flujo fiscal y control interno'}
              avatar={<AlertTriangle size={18} />}
            />
            <CardContent sx={{ pt: 0 }}>
              <Stack spacing={1.5}>
                {findings.map((f) => (
                  <Alert key={f.id} severity={f.severity} variant="outlined">
                    <Stack direction="row" spacing={1} alignItems="center" sx={{ mb: 0.25 }}>
                      <Chip label={f.category} size="small" />
                      <Typography variant="subtitle2">{f.title}</Typography>
                    </Stack>
                    <Typography variant="body2">{f.impact}</Typography>
                    <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 0.4 }}>
                      <strong>Recomendación:</strong> {f.recommendation}
                    </Typography>
                  </Alert>
                ))}
              </Stack>
            </CardContent>
          </Card>
        </Grid>

        <Grid size={{ xs: 12, lg: 6 }}>
          <Card sx={{ height: '100%' }}>
            <CardHeader
              title="Tendencia financiera del periodo"
              subheader={`${describePeriodFilter(periodFilter)} · Ingresos, gastos y utilidad (${activeEntity.currency})`}
            />
            <CardContent sx={{ height: 360, pt: 0 }}>
              {live ? <FiguresNotRead /> : <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={filteredMonthly.length > 0 ? filteredMonthly : DEMO_MONTHLY_FINANCIALS}>
                  <defs>
                    <linearGradient id="boardRev" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="#00A76F" stopOpacity={0.28} />
                      <stop offset="95%" stopColor="#00A76F" stopOpacity={0.02} />
                    </linearGradient>
                    <linearGradient id="boardExp" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="#FFAB00" stopOpacity={0.22} />
                      <stop offset="95%" stopColor="#FFAB00" stopOpacity={0.02} />
                    </linearGradient>
                    <linearGradient id="boardNet" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="#00B8D9" stopOpacity={0.26} />
                      <stop offset="95%" stopColor="#00B8D9" stopOpacity={0.02} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid strokeDasharray="3 3" stroke="rgba(145, 158, 171, 0.2)" vertical={false} />
                  <XAxis dataKey="month" axisLine={false} tickLine={false} />
                  <YAxis axisLine={false} tickLine={false} tickFormatter={(v) => `${Math.round(v / 1000)}k`} width={48} />
                  <ChartTooltip formatter={(val: number) => formatMoney(val, activeEntity.currency)} />
                  <Legend />
                  <Area isAnimationActive={false} type="monotone" dataKey="ingresos" name="Ingresos" stroke="#00A76F" strokeWidth={2.5} fill="url(#boardRev)" />
                  <Area isAnimationActive={false} type="monotone" dataKey="gastos" name="Gastos" stroke="#FFAB00" strokeWidth={2.2} fill="url(#boardExp)" />
                  <Area isAnimationActive={false} type="monotone" dataKey="utilidad" name="Utilidad" stroke="#00B8D9" strokeWidth={2.5} fill="url(#boardNet)" />
                </AreaChart>
              </ResponsiveContainer>}
            </CardContent>
          </Card>
        </Grid>
      </Grid>

      <Card>
        <CardHeader
          title="Operaciones y datos relevantes del periodo"
          subheader="Transacciones de mayor materialidad contable y nómina reportadas al Consejo"
        />
        {live && (
          <CardContent>
            <Alert severity="info" variant="outlined">
              Con datos reales, la consola no lee todas las pólizas del periodo ni las ordena por importe. Búscalas en la terminal:{' '}
              <code>mnemosine entry list</code>.
            </Alert>
          </CardContent>
        )}
        {!live && <TableContainer>
          <Table size="small">
            <TableHead>
              <TableRow>
                <TableCell>Fecha</TableCell>
                <TableCell>Categoría</TableCell>
                <TableCell>Operación relevante</TableCell>
                <TableCell align="right">Importe</TableCell>
                <TableCell>Estado</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {materialOps.map((op, i) => (
                <TableRow key={i} hover>
                  <TableCell className="mono-num">{op.date}</TableCell>
                  <TableCell><Chip label={op.type} size="small" variant="outlined" /></TableCell>
                  <TableCell>{op.detail}</TableCell>
                  <TableCell align="right" className="mono-num" sx={{ fontWeight: 700 }}>
                    {formatMoney(op.amount, activeEntity.currency)}
                  </TableCell>
                  <TableCell>
                    <SoftLabel color={op.status === 'posted' ? 'success' : 'warning'}>{op.status}</SoftLabel>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </TableContainer>}
      </Card>
    </Stack>
  );
};
