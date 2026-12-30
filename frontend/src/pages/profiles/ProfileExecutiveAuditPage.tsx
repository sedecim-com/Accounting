import React, { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Alert,
  Box,
  Button,
  Card,
  CardContent,
  Chip,
  Grid2 as Grid,
  InputAdornment,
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
  Typography,
} from '@mui/material';
import { CheckCircle2, Download, Eye, FileDown, FileSpreadsheet, Landmark, Scale, Search, ShieldCheck } from 'lucide-react';
import { NOT_READ, useApp } from '@/context/AppContext';
import { SoftLabel, StatWidgetCard, formatMoney } from '@/components/SoftLabel';
import { PeriodFilterBar } from '@/components/PeriodFilterBar';
import { CfdiViewerDialog } from '@/components/CfdiViewerDialog';
import { NOT_STATED, downloadCfdiPdf, fromCfdiPreReg, fromCustomerInvoice, type CfdiVisualModel } from '@/utils/cfdi-pdf';
import { DEFAULT_PERIOD_FILTER, describePeriodFilter, matchesPeriodFilter, periodSlug, type PeriodFilterValue } from '@/utils/period-filter';
import { toCents } from '@/utils/money';
import { statesOf } from '@/utils/states';

export const ProfileExecutiveAuditPage: React.FC = () => {
  const navigate = useNavigate();
  const { apiConfig, activeEntity, trialBalance, journalEntries, cfdiPreRegs, invoices, bankLines, auditLog, anchors, counted, notify } = useApp();
  const live = apiConfig.mode === 'live';
  const [tab, setTab] = useState(0);
  const [query, setQuery] = useState('');
  const [periodFilter, setPeriodFilter] = useState<PeriodFilterValue>(DEFAULT_PERIOD_FILTER);
  const [viewerModel, setViewerModel] = useState<CfdiVisualModel | null>(null);

  const fin = useMemo(() => {
    const assets = trialBalance.filter((r) => r.account_type === 'asset').reduce((s, r) => s + r.ending_balance, 0);
    const cash = trialBalance.filter((r) => r.account_code.startsWith('1020')).reduce((s, r) => s + r.ending_balance, 0);
    const liab = trialBalance.filter((r) => r.account_type === 'liability').reduce((s, r) => s + Math.abs(r.ending_balance), 0);
    const eq = trialBalance.filter((r) => r.account_type === 'equity').reduce((s, r) => s + Math.abs(r.ending_balance), 0);
    const rev = trialBalance.filter((r) => r.account_type === 'revenue').reduce((s, r) => s + Math.abs(r.ending_balance), 0);
    const exp = trialBalance.filter((r) => r.account_type === 'expense').reduce((s, r) => s + r.ending_balance, 0);
    const net = rev - exp;
    const balanced = Math.abs(assets - (liab + eq + net)) < 0.01;
    // With real data nothing gives these figures: they are not zero, they are not known.
    if (live) return { assets: NaN, cash: NaN, rev: NaN, net: NaN, margin: null, balanced: null };
    return { assets, cash, rev, net, margin: rev > 0 ? Math.round((net / rev) * 100) : 0, balanced };
  }, [live, trialBalance]);

  const q = query.trim().toLowerCase();

  const filteredEntries = useMemo(
    () =>
      journalEntries.filter(
        (j) =>
          matchesPeriodFilter(j.entry_date, periodFilter) &&
          (!q ||
            j.entry_number.toLowerCase().includes(q) ||
            j.description.toLowerCase().includes(q) ||
            j.source.toLowerCase().includes(q) ||
            j.lines.some((l) => l.account_code.toLowerCase().includes(q) || l.account_name.toLowerCase().includes(q))),
      ),
    [journalEntries, periodFilter, q],
  );

  const filteredCfdi = useMemo(
    () =>
      cfdiPreRegs.filter(
        (c) =>
          matchesPeriodFilter(c.fecha, periodFilter) &&
          (!q ||
            c.uuid.toLowerCase().includes(q) ||
            c.emisor_rfc.toLowerCase().includes(q) ||
            c.emisor_nombre.toLowerCase().includes(q) ||
            c.metodo_pago.toLowerCase().includes(q)),
      ),
    [cfdiPreRegs, periodFilter, q],
  );

  const filteredInvoices = useMemo(
    () =>
      invoices.filter(
        (inv) =>
          matchesPeriodFilter(inv.issue_date, periodFilter) &&
          (!q ||
            inv.invoice_number.toLowerCase().includes(q) ||
            inv.customer_name.toLowerCase().includes(q) ||
            (inv.cfdi_uuid || '').toLowerCase().includes(q)),
      ),
    [invoices, periodFilter, q],
  );

  const filteredBank = useMemo(
    () =>
      bankLines.filter(
        (b) =>
          matchesPeriodFilter(b.date, periodFilter) &&
          (!q ||
            b.description.toLowerCase().includes(q) ||
            b.reference.toLowerCase().includes(q) ||
            (b.matched_entry || '').toLowerCase().includes(q)),
      ),
    [bankLines, periodFilter, q],
  );

  const filteredAudit = useMemo(
    () => auditLog.filter((ev) => matchesPeriodFilter(ev.timestamp, periodFilter)),
    [auditLog, periodFilter],
  );

  const documentsCount = counted(filteredCfdi.length + filteredInvoices.length, 'preRegs', 'invoices');
  const recordsCount = counted(
    filteredEntries.length + filteredCfdi.length + filteredInvoices.length + filteredBank.length,
    'entries', 'preRegs', 'invoices', 'bankLines',
  );
  /** In the file, a number nobody read is null. */
  const orNull = (n: number | string) => (n === NOT_READ ? null : n);

  const exportAuditPack = () => {
    const payload = {
      entity: activeEntity,
      period_filter: describePeriodFilter(periodFilter),
      generated_at: new Date().toISOString(),
      financial_summary: fin,
      journal_entries_count: orNull(counted(filteredEntries.length, 'entries')),
      cfdi_count: orNull(documentsCount),
      audit_decisions: live ? null : filteredAudit,
      blockchain_anchors: live ? null : anchors,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `paquete-auditoria-${activeEntity.jurisdiction.toLowerCase()}-${periodSlug(periodFilter)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <Stack spacing={3}>
      <Stack direction={{ xs: 'column', md: 'row' }} justifyContent="space-between" alignItems={{ md: 'center' }} spacing={2}>
        <Box>
          <Stack direction="row" spacing={1} alignItems="center">
            <SoftLabel color="primary" startIcon={<Eye size={12} />}>Perfil 5 · Solo lectura</SoftLabel>
            <Typography variant="h4">Revisión financiera y auditoría forense</Typography>
          </Stack>
          <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
            Inspección integral de estados financieros, pólizas del mayor, CFDI, movimientos bancarios y trazabilidad 4 ojos para {activeEntity.name}
          </Typography>
        </Box>
        <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
          <Button size="small" variant="outlined" startIcon={<FileSpreadsheet size={15} />} onClick={() => navigate('/informes')}>
            Estados financieros completos
          </Button>
          <Button size="small" variant="contained" startIcon={<Download size={15} />} onClick={exportAuditPack}>
            Exportar paquete auditoría
          </Button>
        </Stack>
      </Stack>

      <Alert severity="info" variant="outlined" icon={<Eye size={18} />}>
        <strong>Modo estricto de solo lectura:</strong> este perfil garantiza integridad en auditoría (no modifica cuentas,
        no contabiliza pólizas ni accede a llaves privadas).
      </Alert>

      <Grid container spacing={2}>
        <Grid size={{ xs: 6, md: 3 }}>
          <StatWidgetCard title="Caja y bancos" value={formatMoney(fin.cash, activeEntity.currency)} subtitle="Saldos en cuentas 1020-*" color="primary" icon={<Landmark size={20} />} />
        </Grid>
        <Grid size={{ xs: 6, md: 3 }}>
          <StatWidgetCard title="Utilidad neta" value={formatMoney(fin.net, activeEntity.currency)} subtitle={fin.margin === null ? NOT_STATED : `Margen neto: ${fin.margin}%`} color="success" icon={<Scale size={20} />} />
        </Grid>
        <Grid size={{ xs: 6, md: 3 }}>
          <StatWidgetCard title="Ecuación contable" value={fin.balanced === null ? NOT_STATED : fin.balanced ? 'Cuadrada' : 'Revisar'} subtitle={`Activo: ${formatMoney(fin.assets, activeEntity.currency)}`} color={fin.balanced === null ? 'info' : fin.balanced ? 'success' : 'error'} icon={<CheckCircle2 size={20} />} />
        </Grid>
        <Grid size={{ xs: 6, md: 3 }}>
          <StatWidgetCard title="Atestaciones" value={counted(anchors.length, 'anchors')} subtitle={`${counted(auditLog.length, 'auditLog')} decisiones en bitácora`} color="secondary" icon={<ShieldCheck size={20} />} />
        </Grid>
      </Grid>

      <PeriodFilterBar
        value={periodFilter}
        onChange={setPeriodFilter}
        resultCount={recordsCount}
        resultLabel="registros auditables"
      />

      <Card>
        <CardContent sx={{ pb: 1.5 }}>
          <TextField
            size="small"
            fullWidth
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Rastrear en auditoría por póliza (POL-...), cuenta SAT, UUID CFDI, RFC, referencia bancaria o descripción…"
            InputProps={{
              startAdornment: (
                <InputAdornment position="start">
                  <Search size={17} />
                </InputAdornment>
              ),
            }}
          />
        </CardContent>

        <Tabs value={tab} onChange={(_, v) => setTab(v)} variant="scrollable" scrollButtons="auto" sx={{ px: 2, borderBottom: 1, borderColor: 'divider' }}>
          <Tab label={`Asientos del mayor (${counted(filteredEntries.length, 'entries')})`} />
          <Tab label={`CFDI y facturas (${documentsCount})`} />
          <Tab label={`Transacciones bancarias (${counted(filteredBank.length, 'bankLines')})`} />
          <Tab label={`Bitácora 4 ojos e integridad (${counted(filteredAudit.length, 'auditLog')})`} />
        </Tabs>

        {tab === 0 && (
          <CardContent>
            <Stack spacing={1.5}>
              {filteredEntries.map((je) => (
                <Card key={je.id} variant="outlined">
                  <CardContent sx={{ pb: '12px !important' }}>
                    <Stack direction="row" justifyContent="space-between" alignItems="center" flexWrap="wrap" gap={1} sx={{ mb: 1 }}>
                      <Stack direction="row" spacing={1} alignItems="center">
                        <Typography variant="subtitle2" className="mono-num">{je.entry_number}</Typography>
                        <SoftLabel color={je.status === 'posted' ? 'success' : je.status === 'reversed' ? 'default' : 'warning'}>{je.status}</SoftLabel>
                        <Chip label={`origen: ${je.source}`} size="small" variant="outlined" />
                        <Typography variant="caption" color="text.secondary">{je.entry_date}</Typography>
                      </Stack>
                      <Typography variant="subtitle2" className="mono-num">{formatMoney(je.total_debit, je.currency_code)}</Typography>
                    </Stack>
                    <Typography variant="body2" sx={{ mb: 1 }}>{je.description}</Typography>
                    <Table size="small">
                      <TableHead>
                        <TableRow>
                          <TableCell>Cuenta</TableCell>
                          <TableCell>Concepto</TableCell>
                          <TableCell align="right">Debe</TableCell>
                          <TableCell align="right">Haber</TableCell>
                        </TableRow>
                      </TableHead>
                      <TableBody>
                        {je.lines.length === 0 && <TableRow><TableCell colSpan={4}>Partidas: {NOT_STATED}</TableCell></TableRow>}
                        {je.lines.map((ln, idx) => (
                          <TableRow key={idx}>
                            <TableCell><span className="mono-num">{ln.account_code}</span> · {ln.account_name}</TableCell>
                            <TableCell>{ln.memo || '—'}</TableCell>
                            <TableCell align="right" className="mono-num">{toCents(ln.debit) ? formatMoney(ln.debit, je.currency_code) : '—'}</TableCell>
                            <TableCell align="right" className="mono-num">{toCents(ln.credit) ? formatMoney(ln.credit, je.currency_code) : '—'}</TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </CardContent>
                </Card>
              ))}
            </Stack>
          </CardContent>
        )}

        {tab === 1 && (
          <CardContent>
            <TableContainer>
              <Table size="small">
                <TableHead>
                  <TableRow>
                    <TableCell>UUID / Folio</TableCell>
                    <TableCell>Emisor / Cliente</TableCell>
                    <TableCell>Método / Tipo</TableCell>
                    <TableCell>Cuenta / Sustento</TableCell>
                    <TableCell align="right">Importe</TableCell>
                    <TableCell>Estado</TableCell>
                    <TableCell align="right">CFDI / PDF</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {filteredCfdi.map((c) => (
                    <TableRow key={c.id} hover>
                      <TableCell className="mono-num" sx={{ fontSize: '0.74rem' }}>{c.uuid ? `${c.uuid.slice(0, 18)}…` : NOT_STATED}</TableCell>
                      <TableCell>
                        <Typography variant="body2">{c.emisor_nombre}</Typography>
                        <Typography variant="caption" color="text.secondary" className="mono-num">{c.emisor_rfc} · {c.fecha}</Typography>
                      </TableCell>
                      <TableCell>
                        <SoftLabel color={c.metodo_pago === 'PUE' ? 'success' : 'warning'}>{c.metodo_pago || `Método: ${NOT_STATED.toLowerCase()}`}</SoftLabel>{' '}
                        <Chip label={`Tipo ${c.tipo_comprobante || NOT_STATED.toLowerCase()}`} size="small" variant="outlined" />
                      </TableCell>
                      <TableCell>
                        <Typography variant="caption" display="block" fontWeight={600}>{c.suggested_account}</Typography>
                        <Typography variant="caption" color="text.secondary">{c.classification_reason}</Typography>
                      </TableCell>
                      <TableCell align="right" className="mono-num">{formatMoney(c.total, c.moneda)}</TableCell>
                      <TableCell>{statesOf(c).map(({ text, color }) => <SoftLabel key={text} color={color}>{text}</SoftLabel>)}</TableCell>
                      <TableCell align="right">
                        <Stack direction="row" spacing={0.5} justifyContent="flex-end">
                          <Button
                            size="small"
                            variant="outlined"
                            startIcon={<Eye size={13} />}
                            onClick={() => setViewerModel(fromCfdiPreReg(c, activeEntity.name, activeEntity.rfc ?? '', { mode: apiConfig.mode }))}
                          >
                            Ver
                          </Button>
                          <Button
                            size="small"
                            variant="contained"
                            startIcon={<FileDown size={13} />}
                            onClick={() => {
                              const file = downloadCfdiPdf(fromCfdiPreReg(c, activeEntity.name, activeEntity.rfc ?? '', { mode: apiConfig.mode }));
                              notify(`PDF exportado: ${file}`);
                            }}
                          >
                            PDF
                          </Button>
                        </Stack>
                      </TableCell>
                    </TableRow>
                  ))}
                  {filteredInvoices.map((inv) => (
                    <TableRow key={inv.id} hover>
                      <TableCell className="mono-num">{inv.invoice_number}</TableCell>
                      <TableCell>
                        <Typography variant="body2">{inv.customer_name}</Typography>
                        <Typography variant="caption" color="text.secondary" className="mono-num">{inv.issue_date} · {inv.cfdi_uuid || (inv.cfdi_status === 'none' ? 'Sin timbrar' : `UUID: ${NOT_STATED.toLowerCase()}`)}</Typography>
                      </TableCell>
                      <TableCell><Chip label="Emitida CxC" size="small" /></TableCell>
                      <TableCell>{live ? NOT_STATED : 'Cuenta control 1050-01 · Clientes Nacionales'}</TableCell>
                      <TableCell align="right" className="mono-num">{formatMoney(inv.total, inv.currency)}</TableCell>
                      <TableCell><SoftLabel color={inv.cfdi_status === 'stamped' ? 'success' : 'info'}>{inv.status} / {inv.cfdi_status || `CFDI: ${NOT_STATED.toLowerCase()}`}</SoftLabel></TableCell>
                      <TableCell align="right">
                        <Stack direction="row" spacing={0.5} justifyContent="flex-end">
                          <Button
                            size="small"
                            variant="outlined"
                            startIcon={<Eye size={13} />}
                            onClick={() => setViewerModel(fromCustomerInvoice(inv, activeEntity.name, activeEntity.rfc ?? '', { mode: apiConfig.mode }))}
                          >
                            Ver
                          </Button>
                          <Button
                            size="small"
                            variant="contained"
                            startIcon={<FileDown size={13} />}
                            onClick={() => {
                              const file = downloadCfdiPdf(fromCustomerInvoice(inv, activeEntity.name, activeEntity.rfc ?? '', { mode: apiConfig.mode }));
                              notify(`PDF exportado: ${file}`);
                            }}
                          >
                            PDF
                          </Button>
                        </Stack>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </TableContainer>
          </CardContent>
        )}

        {tab === 2 && (
          <CardContent>
            <TableContainer>
              <Table size="small">
                <TableHead>
                  <TableRow>
                    <TableCell>Fecha</TableCell>
                    <TableCell>Descripción</TableCell>
                    <TableCell>Referencia</TableCell>
                    <TableCell>Vínculo contable</TableCell>
                    <TableCell align="right">Monto</TableCell>
                    <TableCell>Cotejo</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {filteredBank.map((b) => (
                    <TableRow key={b.id} hover>
                      <TableCell className="mono-num">{b.date}</TableCell>
                      <TableCell>{b.description}</TableCell>
                      <TableCell className="mono-num">{b.reference}</TableCell>
                      <TableCell className="mono-num">{b.matched_entry || 'Sin vínculo'}</TableCell>
                      <TableCell align="right" className="mono-num">{b.type === 'credit' ? '+' : '-'}{formatMoney(b.amount, activeEntity.currency)}</TableCell>
                      <TableCell>
                        <SoftLabel color={b.match_status === 'matched' ? 'success' : b.match_status === 'suggested' ? 'warning' : 'error'}>
                          {b.match_status}
                        </SoftLabel>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </TableContainer>
          </CardContent>
        )}

        {tab === 3 && (
          <CardContent>
            <Stack spacing={2}>
              <TableContainer>
                <Table size="small">
                  <TableHead>
                    <TableRow>
                      <TableCell>Fecha / Hora</TableCell>
                      <TableCell>Perfil actor</TableCell>
                      <TableCell>Acción auditada</TableCell>
                      <TableCell>Referencia</TableCell>
                      <TableCell>Resultado</TableCell>
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {filteredAudit.map((ev) => (
                      <TableRow key={ev.id} hover>
                        <TableCell className="mono-num">{ev.timestamp}</TableCell>
                        <TableCell sx={{ fontWeight: 600 }}>{ev.actor_profile}</TableCell>
                        <TableCell>
                          <Typography variant="body2">{ev.action}</Typography>
                          {ev.notes && <Typography variant="caption" color="text.secondary">{ev.notes}</Typography>}
                        </TableCell>
                        <TableCell className="mono-num">{ev.target_ref}</TableCell>
                        <TableCell>
                          <SoftLabel color={ev.outcome === 'approved' || ev.outcome === 'posted' ? 'success' : ev.outcome === 'rejected' ? 'error' : 'info'}>
                            {ev.outcome}
                          </SoftLabel>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </TableContainer>

              {live && (
                <Alert severity="info" variant="outlined" icon={<ShieldCheck size={18} />}>
                  Con datos reales, la consola todavía no lee la bitácora ni los sellos: aquí no se verificó la integridad.
                </Alert>
              )}
              {!live && <Alert severity="success" variant="outlined" icon={<ShieldCheck size={18} />}>
                <strong>Integridad criptográfica verificada:</strong> {anchors.length} sello(s) Merkle registrados. Última raíz:{' '}
                <code>{anchors[0]?.merkle_root.slice(0, 28)}…</code> ({anchors[0]?.chain}).
              </Alert>}
            </Stack>
          </CardContent>
        )}
      </Card>

      <CfdiViewerDialog model={viewerModel} onClose={() => setViewerModel(null)} />
    </Stack>
  );
};
