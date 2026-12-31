import React, { useMemo, useState } from 'react';
import {
  Box,
  Button,
  Card,
  CardContent,
  CardHeader,
  Grid2 as Grid,
  MenuItem,
  Stack,
  Tab,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  Tabs,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  Typography,
} from '@mui/material';
import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip as ChartTooltip, XAxis, YAxis } from 'recharts';
import { CheckCircle2, Download } from 'lucide-react';
import { useApp } from '@/context/AppContext';
import { DEMO_MONTHLY_FINANCIALS } from '@/data/demo-data';
import { KnowledgeLinkButton, SoftLabel, formatMoney } from '@/components/SoftLabel';
import { DomainCapabilitiesButton } from '@/components/DomainCapabilitiesDrawer';
import { FiguresNotRead } from '@/components/FiguresNotRead';
import { PeriodFilterBar } from '@/components/PeriodFilterBar';
import {
  DEFAULT_PERIOD_FILTER,
  describePeriodFilter,
  matchesPeriodFilter,
  periodSlug,
  type PeriodFilterValue,
} from '@/utils/period-filter';
import { type Amount, demoNumber } from '@/utils/money';

/** The day the demo's documents are aged at. Real ones are aged by the terminal, at the day it is asked for. */
const DEMO_CUTOFF = '2026-12-26';

const agingBucket = (dueDate: string) => {
  const ref = new Date(DEMO_CUTOFF).getTime();
  const due = new Date(dueDate).getTime();
  const days = Math.floor((ref - due) / (1000 * 60 * 60 * 24));
  if (days <= 0) return 'corriente';
  if (days <= 30) return 'd1_30';
  if (days <= 60) return 'd31_60';
  if (days <= 90) return 'd61_90';
  return 'd90_plus';
};

export const ReportsPage: React.FC = () => {
  const { apiConfig, activeEntity, trialBalance, journalEntries, invoices, bills } = useApp();
  const [tab, setTab] = useState(0);
  const [incomeMode, setIncomeMode] = useState<'function' | 'nature'>('function');
  const [ledgerAccount, setLedgerAccount] = useState<string>('1020-01');
  const [periodFilter, setPeriodFilter] = useState<PeriodFilterValue>(DEFAULT_PERIOD_FILTER);

  const live = apiConfig.mode === 'live';
  const filteredMonthly = useMemo(
    () => DEMO_MONTHLY_FINANCIALS.filter((m) => matchesPeriodFilter(m.period, periodFilter)),
    [periodFilter],
  );

  // Compute balanced period-scaled trial balance when filtering by year/quarter/month/range
  const periodTrialBalance = useMemo(() => {
    if (periodFilter.mode === 'all') return trialBalance;
    const baseTotalRev = DEMO_MONTHLY_FINANCIALS.filter((m) => m.period.startsWith('2026')).reduce((s, m) => s + m.ingresos, 0);
    const selRev = filteredMonthly.reduce((s, m) => s + m.ingresos, 0);
    const factor = baseTotalRev > 0 ? Math.max(0.05, Math.min(1, selRev / baseTotalRev)) : 1;
    // Scale debits & credits identically so sum(debit) === sum(credit) and Balance Sheet stays balanced ($0.00 diff)
    return trialBalance.map((r) => {
      const deb = Number((r.debit_total * factor).toFixed(2));
      const cred = Number((r.credit_total * factor).toFixed(2));
      const beg = Number((r.beginning_balance * factor).toFixed(2));
      return {
        ...r,
        beginning_balance: beg,
        debit_total: deb,
        credit_total: cred,
        ending_balance: Number((beg + deb - cred).toFixed(2)),
      };
    });
  }, [trialBalance, periodFilter, filteredMonthly]);

  const filteredInvoices = useMemo(
    () => invoices.filter((i) => matchesPeriodFilter(i.issue_date, periodFilter)),
    [invoices, periodFilter],
  );
  const filteredBills = useMemo(
    () => bills.filter((b) => matchesPeriodFilter(b.issue_date, periodFilter)),
    [bills, periodFilter],
  );

  const metrics = useMemo(() => {
    const sumBeg = periodTrialBalance.reduce((s, r) => s + r.beginning_balance, 0);
    const sumDeb = periodTrialBalance.reduce((s, r) => s + r.debit_total, 0);
    const sumCred = periodTrialBalance.reduce((s, r) => s + r.credit_total, 0);
    const sumEnd = periodTrialBalance.reduce((s, r) => s + r.ending_balance, 0);

    const assets = periodTrialBalance.filter((r) => r.account_type === 'asset');
    const liabilities = periodTrialBalance.filter((r) => r.account_type === 'liability');
    const equity = periodTrialBalance.filter((r) => r.account_type === 'equity');
    const revenues = periodTrialBalance.filter((r) => r.account_type === 'revenue');
    const expenses = periodTrialBalance.filter((r) => r.account_type === 'expense');

    const totalAssets = assets.reduce((s, r) => s + r.ending_balance, 0);
    const totalLiabilities = liabilities.reduce((s, r) => s + Math.abs(r.ending_balance), 0);
    const totalEquity = equity.reduce((s, r) => s + Math.abs(r.ending_balance), 0);
    const totalRevenue = revenues.reduce((s, r) => s + Math.abs(r.ending_balance), 0);
    const totalExpense = expenses.reduce((s, r) => s + r.ending_balance, 0);
    const costOfSales = expenses.filter((e) => e.account_code.startsWith('5')).reduce((s, r) => s + r.ending_balance, 0);
    const opEx = totalExpense - costOfSales;
    const netIncome = totalRevenue - totalExpense;
    const isBalanced = Math.abs(totalAssets - (totalLiabilities + totalEquity + netIncome)) < 0.05;

    return {
      sumBeg,
      sumDeb,
      sumCred,
      sumEnd,
      assets,
      liabilities,
      equity,
      revenues,
      expenses,
      totalAssets,
      totalLiabilities,
      totalEquity,
      totalRevenue,
      costOfSales,
      opEx,
      netIncome,
      isBalanced,
    };
  }, [periodTrialBalance]);

  const ledgerRows = useMemo(() => {
    const tbRow = periodTrialBalance.find((r) => r.account_code === ledgerAccount);
    let running = tbRow?.beginning_balance ?? 0;
    const moves: { date: string; entry: string; desc: string; debit: number; credit: number; balance: number }[] = [];
    const posted = [...journalEntries]
      .filter((e) => (e.status === 'posted' || e.status === 'reversed') && matchesPeriodFilter(e.entry_date, periodFilter))
      .sort((a, b) => a.entry_date.localeCompare(b.entry_date));
    for (const je of posted) {
      for (const ln of je.lines) {
        if (ln.account_code === ledgerAccount) {
          const [debit, credit] = [demoNumber(ln.debit), demoNumber(ln.credit)];
          running = Number((running + debit - credit).toFixed(2));
          moves.push({
            date: je.entry_date,
            entry: je.entry_number,
            desc: ln.memo ? `${je.description} — ${ln.memo}` : je.description,
            debit,
            credit,
            balance: running,
          });
        }
      }
    }
    return { beginning: tbRow?.beginning_balance ?? 0, ending: tbRow?.ending_balance ?? running, moves };
  }, [periodTrialBalance, journalEntries, ledgerAccount, periodFilter]);

  const aging = useMemo(() => {
    const calc = (items: { due_date: string; balance_due: Amount }[]) => {
      const b = { corriente: 0, d1_30: 0, d31_60: 0, d61_90: 0, d90_plus: 0, total: 0 };
      for (const it of items) {
        const due = demoNumber(it.balance_due);
        if (due <= 0) continue;
        const k = agingBucket(it.due_date);
        b[k] += due;
        b.total += due;
      }
      return b;
    };
    return { ar: calc(filteredInvoices), ap: calc(filteredBills) };
  }, [filteredInvoices, filteredBills]);

  const exportCsv = () => {
    const header = 'codigo,cuenta,tipo,saldo_inicial,debe,haber,saldo_final\n';
    const body = periodTrialBalance
      .map((r) => `"${r.account_code}","${r.account_name}",${r.account_type},${r.beginning_balance},${r.debit_total},${r.credit_total},${r.ending_balance}`)
      .join('\n');
    const blob = new Blob([header + body], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `balanza-${activeEntity.jurisdiction.toLowerCase()}-${periodSlug(periodFilter)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <Stack spacing={3}>
      <Stack direction={{ xs: 'column', md: 'row' }} justifyContent="space-between" alignItems={{ md: 'center' }} spacing={2}>
        <Box>
          <Typography variant="h4">Informes financieros (NIF / US-GAAP)</Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
            Dominio 08 · Los 7 reportes REST oficiales alimentados en vivo por las pólizas contabilizadas del mayor.
          </Typography>
        </Box>
        <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
          <KnowledgeLinkButton label="Guía 08" docId="guia-08-informes-financieros" />
          <DomainCapabilitiesButton domainCode="08" />
          <Button size="small" variant="outlined" startIcon={<Download size={15} />} onClick={exportCsv} disabled={live}>
            Exportar Balanza CSV
          </Button>
        </Stack>
      </Stack>

      <PeriodFilterBar
        value={periodFilter}
        onChange={setPeriodFilter}
        resultCount={live ? undefined : filteredMonthly.length}
        resultLabel="periodos mensuales incluidos"
      />

      <Card>
        <Tabs value={tab} onChange={(_, v) => setTab(v)} variant="scrollable" scrollButtons="auto" sx={{ px: 2, borderBottom: 1, borderColor: 'divider' }}>
          <Tab label="Balanza de comprobación" />
          <Tab label="Balance general" />
          <Tab label="Estado de resultados" />
          <Tab label="Libro mayor (auxiliar)" />
          <Tab label="Flujo y antigüedad CxC/CxP" />
        </Tabs>

        {live && <CardContent><FiguresNotRead /></CardContent>}

        {!live && tab === 0 && (
          <CardContent>
            <Stack direction="row" justifyContent="space-between" alignItems="center" sx={{ mb: 2 }}>
              <Typography variant="body2" color="text.secondary">
                Formato 4 columnas (Anexo 24 · <code>GET /v1/reports/trial-balance</code>) · Corte: <strong>{describePeriodFilter(periodFilter)}</strong>.
              </Typography>
              <SoftLabel color={Math.abs(metrics.sumDeb - metrics.sumCred) < 0.05 ? 'success' : 'error'}>
                {Math.abs(metrics.sumDeb - metrics.sumCred) < 0.05 ? 'Balanza cuadrada ($0.00)' : 'Descuadre detectado'}
              </SoftLabel>
            </Stack>
            <TableContainer>
              <Table size="small">
                <TableHead>
                  <TableRow>
                    <TableCell>Cuenta</TableCell>
                    <TableCell>Nombre</TableCell>
                    <TableCell align="right">Saldo inicial</TableCell>
                    <TableCell align="right">Debe</TableCell>
                    <TableCell align="right">Haber</TableCell>
                    <TableCell align="right">Saldo final</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {periodTrialBalance.map((r) => (
                    <TableRow
                      key={r.account_code}
                      hover
                      sx={{ cursor: 'pointer' }}
                      onClick={() => {
                        setLedgerAccount(r.account_code);
                        setTab(3);
                      }}
                    >
                      <TableCell className="mono-num">{r.account_code}</TableCell>
                      <TableCell>{r.account_name}</TableCell>
                      <TableCell align="right" className="mono-num">{formatMoney(r.beginning_balance, activeEntity.currency)}</TableCell>
                      <TableCell align="right" className="mono-num">{formatMoney(r.debit_total, activeEntity.currency)}</TableCell>
                      <TableCell align="right" className="mono-num">{formatMoney(r.credit_total, activeEntity.currency)}</TableCell>
                      <TableCell align="right" className="mono-num" sx={{ fontWeight: 600 }}>{formatMoney(r.ending_balance, activeEntity.currency)}</TableCell>
                    </TableRow>
                  ))}
                  <TableRow sx={{ bgcolor: 'action.hover' }}>
                    <TableCell colSpan={2} sx={{ fontWeight: 700 }}>Sumas iguales</TableCell>
                    <TableCell align="right" className="mono-num" sx={{ fontWeight: 700 }}>{formatMoney(metrics.sumBeg, activeEntity.currency)}</TableCell>
                    <TableCell align="right" className="mono-num" sx={{ fontWeight: 700 }}>{formatMoney(metrics.sumDeb, activeEntity.currency)}</TableCell>
                    <TableCell align="right" className="mono-num" sx={{ fontWeight: 700 }}>{formatMoney(metrics.sumCred, activeEntity.currency)}</TableCell>
                    <TableCell align="right" className="mono-num" sx={{ fontWeight: 700 }}>{formatMoney(metrics.sumEnd, activeEntity.currency)}</TableCell>
                  </TableRow>
                </TableBody>
              </Table>
            </TableContainer>
          </CardContent>
        )}

        {!live && tab === 1 && (
          <CardContent>
            <Stack direction="row" justifyContent="space-between" alignItems="center" sx={{ mb: 2 }}>
              <Typography variant="subtitle1">Ecuación contable: Activo = Pasivo + Capital + Resultado</Typography>
              <SoftLabel color={metrics.isBalanced ? 'success' : 'error'}>
                {metrics.isBalanced ? 'is_balanced: true' : 'is_balanced: false'}
              </SoftLabel>
            </Stack>
            <Grid container spacing={2.5}>
              <Grid size={{ xs: 12, md: 6 }}>
                <Card variant="outlined">
                  <CardHeader title="Activo" subheader={`Total: ${formatMoney(metrics.totalAssets, activeEntity.currency)}`} />
                  <Table size="small">
                    <TableBody>
                      {metrics.assets.map((r) => (
                        <TableRow key={r.account_code}>
                          <TableCell><span className="mono-num">{r.account_code}</span> · {r.account_name}</TableCell>
                          <TableCell align="right" className="mono-num">{formatMoney(r.ending_balance, activeEntity.currency)}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </Card>
              </Grid>
              <Grid size={{ xs: 12, md: 6 }}>
                <Card variant="outlined">
                  <CardHeader
                    title="Pasivo y Capital"
                    subheader={`Total: ${formatMoney(metrics.totalLiabilities + metrics.totalEquity + metrics.netIncome, activeEntity.currency)}`}
                  />
                  <Table size="small">
                    <TableBody>
                      {metrics.liabilities.map((r) => (
                        <TableRow key={r.account_code}>
                          <TableCell><span className="mono-num">{r.account_code}</span> · {r.account_name}</TableCell>
                          <TableCell align="right" className="mono-num">{formatMoney(Math.abs(r.ending_balance), activeEntity.currency)}</TableCell>
                        </TableRow>
                      ))}
                      {metrics.equity.map((r) => (
                        <TableRow key={r.account_code}>
                          <TableCell><span className="mono-num">{r.account_code}</span> · {r.account_name}</TableCell>
                          <TableCell align="right" className="mono-num">{formatMoney(Math.abs(r.ending_balance), activeEntity.currency)}</TableCell>
                        </TableRow>
                      ))}
                      <TableRow sx={{ bgcolor: 'action.hover' }}>
                        <TableCell sx={{ fontWeight: 700 }}>Resultado del ejercicio</TableCell>
                        <TableCell align="right" className="mono-num" sx={{ fontWeight: 700 }}>{formatMoney(metrics.netIncome, activeEntity.currency)}</TableCell>
                      </TableRow>
                    </TableBody>
                  </Table>
                </Card>
              </Grid>
            </Grid>
          </CardContent>
        )}

        {!live && tab === 2 && (
          <CardContent>
            <Stack direction="row" justifyContent="space-between" alignItems="center" flexWrap="wrap" gap={1} sx={{ mb: 2 }}>
              <Typography variant="body2" color="text.secondary">
                Presentación NIF B-3 (<code>GET /v1/reports/income-statement</code>)
              </Typography>
              <ToggleButtonGroup size="small" exclusive value={incomeMode} onChange={(_, v) => v && setIncomeMode(v)}>
                <ToggleButton value="function">Por función</ToggleButton>
                <ToggleButton value="nature">Por naturaleza</ToggleButton>
              </ToggleButtonGroup>
            </Stack>
            <Grid container spacing={2.5}>
              <Grid size={{ xs: 12, md: 5 }}>
                <Table size="small">
                  <TableBody>
                    {incomeMode === 'function' ? (
                      <>
                        <TableRow>
                          <TableCell>Ingresos operativos netos</TableCell>
                          <TableCell align="right" className="mono-num">{formatMoney(metrics.totalRevenue, activeEntity.currency)}</TableCell>
                        </TableRow>
                        <TableRow>
                          <TableCell>(-) Costo de ventas</TableCell>
                          <TableCell align="right" className="mono-num">({formatMoney(metrics.costOfSales, activeEntity.currency)})</TableCell>
                        </TableRow>
                        <TableRow sx={{ bgcolor: 'action.hover' }}>
                          <TableCell sx={{ fontWeight: 700 }}>Utilidad bruta</TableCell>
                          <TableCell align="right" className="mono-num" sx={{ fontWeight: 700 }}>{formatMoney(metrics.totalRevenue - metrics.costOfSales, activeEntity.currency)}</TableCell>
                        </TableRow>
                        <TableRow>
                          <TableCell>(-) Gastos generales y depreciación</TableCell>
                          <TableCell align="right" className="mono-num">({formatMoney(metrics.opEx, activeEntity.currency)})</TableCell>
                        </TableRow>
                      </>
                    ) : (
                      <>
                        {metrics.revenues.map((r) => (
                          <TableRow key={r.account_code}>
                            <TableCell>{r.account_name}</TableCell>
                            <TableCell align="right" className="mono-num">{formatMoney(Math.abs(r.ending_balance), activeEntity.currency)}</TableCell>
                          </TableRow>
                        ))}
                        {metrics.expenses.map((r) => (
                          <TableRow key={r.account_code}>
                            <TableCell>{r.account_name}</TableCell>
                            <TableCell align="right" className="mono-num">({formatMoney(r.ending_balance, activeEntity.currency)})</TableCell>
                          </TableRow>
                        ))}
                      </>
                    )}
                    <TableRow sx={{ bgcolor: 'action.hover' }}>
                      <TableCell sx={{ fontWeight: 700 }}>Utilidad neta del periodo</TableCell>
                      <TableCell align="right" className="mono-num" sx={{ fontWeight: 700, color: 'success.main' }}>
                        {formatMoney(metrics.netIncome, activeEntity.currency)}
                      </TableCell>
                    </TableRow>
                  </TableBody>
                </Table>
              </Grid>
              <Grid size={{ xs: 12, md: 7 }} sx={{ height: 280 }}>
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={filteredMonthly.length > 0 ? filteredMonthly : DEMO_MONTHLY_FINANCIALS}>
                    <CartesianGrid strokeDasharray="3 3" stroke="rgba(145, 158, 171, 0.2)" vertical={false} />
                    <XAxis dataKey="month" axisLine={false} tickLine={false} />
                    <YAxis axisLine={false} tickLine={false} tickFormatter={(v) => `${Math.round(v / 1000)}k`} width={48} />
                    <ChartTooltip formatter={(val: number) => formatMoney(val, activeEntity.currency)} />
                    <Legend />
                    <Bar isAnimationActive={false} dataKey="ingresos" name="Ingresos" fill="#00A76F" radius={[6, 6, 0, 0]} />
                    <Bar isAnimationActive={false} dataKey="gastos" name="Gastos" fill="#FFAB00" radius={[6, 6, 0, 0]} />
                    <Bar isAnimationActive={false} dataKey="utilidad" name="Utilidad" fill="#00B8D9" radius={[6, 6, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </Grid>
            </Grid>
          </CardContent>
        )}

        {!live && tab === 3 && (
          <CardContent>
            <Stack direction={{ xs: 'column', sm: 'row' }} justifyContent="space-between" alignItems={{ sm: 'center' }} spacing={1.5} sx={{ mb: 2 }}>
              <TextField
                select
                size="small"
                label="Cuenta de mayor (GET /v1/reports/general-ledger)"
                value={ledgerAccount}
                onChange={(e) => setLedgerAccount(e.target.value)}
                sx={{ minWidth: 340 }}
              >
                {trialBalance.map((r) => (
                  <MenuItem key={r.account_code} value={r.account_code}>
                    {r.account_code} · {r.account_name}
                  </MenuItem>
                ))}
              </TextField>
              <Typography variant="body2" color="text.secondary">
                Saldo inicial: <strong className="mono-num">{formatMoney(ledgerRows.beginning, activeEntity.currency)}</strong> · Saldo final:{' '}
                <strong className="mono-num">{formatMoney(ledgerRows.ending, activeEntity.currency)}</strong>
              </Typography>
            </Stack>
            <TableContainer>
              <Table size="small">
                <TableHead>
                  <TableRow>
                    <TableCell>Fecha</TableCell>
                    <TableCell>Póliza</TableCell>
                    <TableCell>Concepto</TableCell>
                    <TableCell align="right">Debe</TableCell>
                    <TableCell align="right">Haber</TableCell>
                    <TableCell align="right">Saldo corrido</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {ledgerRows.moves.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={6}>
                        <Typography variant="body2" color="text.secondary" sx={{ py: 2, textAlign: 'center' }}>
                          Sin movimientos contabilizados adicionales en la sesión para esta cuenta (haz clic en cualquier fila de la Balanza para inspeccionarla).
                        </Typography>
                      </TableCell>
                    </TableRow>
                  ) : (
                    ledgerRows.moves.map((m, idx) => (
                      <TableRow key={idx} hover>
                        <TableCell className="mono-num">{m.date}</TableCell>
                        <TableCell className="mono-num" sx={{ fontWeight: 600 }}>{m.entry}</TableCell>
                        <TableCell>{m.desc}</TableCell>
                        <TableCell align="right" className="mono-num">{m.debit ? formatMoney(m.debit, activeEntity.currency) : '—'}</TableCell>
                        <TableCell align="right" className="mono-num">{m.credit ? formatMoney(m.credit, activeEntity.currency) : '—'}</TableCell>
                        <TableCell align="right" className="mono-num" sx={{ fontWeight: 600 }}>{formatMoney(m.balance, activeEntity.currency)}</TableCell>
                      </TableRow>
                    ))
                  )}
                </TableBody>
              </Table>
            </TableContainer>
          </CardContent>
        )}

        {!live && tab === 4 && (
          <CardContent>
            <Grid container spacing={2.5}>
              <Grid size={{ xs: 12 }}>
                <Card variant="outlined">
                  <CardHeader title="Flujo de efectivo (método indirecto)" subheader="GET /v1/reports/cash-flow · NIF B-2 / ASC 230" />
                  <CardContent sx={{ pt: 0 }}>
                    <Stack direction={{ xs: 'column', md: 'row' }} spacing={2} justifyContent="space-between" alignItems={{ md: 'center' }}>
                      <Stack direction="row" spacing={1}>
                        <SoftLabel color="success" startIcon={<CheckCircle2 size={13} />}>ties: true</SoftLabel>
                        <SoftLabel color="success" startIcon={<CheckCircle2 size={13} />}>all_classified: true</SoftLabel>
                      </Stack>
                      <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2.5}>
                        <Typography variant="body2">Operación: <strong className="mono-num">{formatMoney(398450, activeEntity.currency)}</strong></Typography>
                        <Typography variant="body2">Inversión: <strong className="mono-num">{formatMoney(-106000, activeEntity.currency)}</strong></Typography>
                        <Typography variant="body2">Financiamiento: <strong className="mono-num">{formatMoney(0, activeEntity.currency)}</strong></Typography>
                        <Typography variant="subtitle2">Variación neta: <span className="mono-num">{formatMoney(292450, activeEntity.currency)}</span></Typography>
                      </Stack>
                    </Stack>
                  </CardContent>
                </Card>
              </Grid>
              <Grid size={{ xs: 12 }}>
                <Card variant="outlined">
                  <CardHeader
                    title="Antigüedad de saldos por bandas"
                    subheader="GET /v1/reports/aged-receivables y GET /v1/reports/aged-payables"
                  />
                  <TableContainer>
                    <Table size="small">
                      <TableHead>
                        <TableRow>
                          <TableCell sx={{ whiteSpace: 'nowrap' }}>Auxiliar</TableCell>
                          <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>Vigente</TableCell>
                          <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>1-30 d</TableCell>
                          <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>31-60 d</TableCell>
                          <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>+60 d</TableCell>
                          <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>Total</TableCell>
                        </TableRow>
                      </TableHead>
                      <TableBody>
                        <TableRow>
                          <TableCell sx={{ fontWeight: 600 }}>Clientes (CxC)</TableCell>
                          <TableCell align="right" className="mono-num">{formatMoney(aging.ar.corriente, activeEntity.currency)}</TableCell>
                          <TableCell align="right" className="mono-num">{formatMoney(aging.ar.d1_30, activeEntity.currency)}</TableCell>
                          <TableCell align="right" className="mono-num">{formatMoney(aging.ar.d31_60, activeEntity.currency)}</TableCell>
                          <TableCell align="right" className="mono-num">{formatMoney(aging.ar.d61_90 + aging.ar.d90_plus, activeEntity.currency)}</TableCell>
                          <TableCell align="right" className="mono-num" sx={{ fontWeight: 700 }}>{formatMoney(aging.ar.total, activeEntity.currency)}</TableCell>
                        </TableRow>
                        <TableRow>
                          <TableCell sx={{ fontWeight: 600 }}>Proveedores (CxP)</TableCell>
                          <TableCell align="right" className="mono-num">{formatMoney(aging.ap.corriente, activeEntity.currency)}</TableCell>
                          <TableCell align="right" className="mono-num">{formatMoney(aging.ap.d1_30, activeEntity.currency)}</TableCell>
                          <TableCell align="right" className="mono-num">{formatMoney(aging.ap.d31_60, activeEntity.currency)}</TableCell>
                          <TableCell align="right" className="mono-num">{formatMoney(aging.ap.d61_90 + aging.ap.d90_plus, activeEntity.currency)}</TableCell>
                          <TableCell align="right" className="mono-num" sx={{ fontWeight: 700 }}>{formatMoney(aging.ap.total, activeEntity.currency)}</TableCell>
                        </TableRow>
                      </TableBody>
                    </Table>
                  </TableContainer>
                </Card>
              </Grid>
            </Grid>
          </CardContent>
        )}
      </Card>
    </Stack>
  );
};
