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
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Grid2 as Grid,
  IconButton,
  LinearProgress,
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
import { Check, CheckCheck, Eye, FileCode2, FileDown, Play, Plus, Send, ShieldAlert, Terminal, Trash2, Upload, X } from 'lucide-react';
import { useApp } from '@/context/AppContext';
import { KnowledgeLinkButton, SoftLabel, formatMoney } from '@/components/SoftLabel';
import { DomainCapabilitiesButton } from '@/components/DomainCapabilitiesDrawer';
import { PeriodFilterBar } from '@/components/PeriodFilterBar';
import { CfdiViewerDialog } from '@/components/CfdiViewerDialog';
import { NOT_STATED, downloadCfdiPdf } from '@/utils/cfdi-pdf';
import { useDocumentView } from '@/utils/document-view';
import { DEFAULT_PERIOD_FILTER, matchesPeriodFilter, type PeriodFilterValue } from '@/utils/period-filter';
import { awaitsApproval, isToBeProcessed, statesOf } from '@/utils/states';

const SAMPLE_CFDI_XML = `<cfdi:Comprobante xmlns:cfdi="http://www.sat.gob.mx/cfd/4" xmlns:tfd="http://www.sat.gob.mx/TimbreFiscalDigital" Version="4.0" Fecha="2026-12-22T10:00:00" TipoDeComprobante="I" MetodoPago="PPD" SubTotal="15000.00" Total="17400.00" Moneda="MXN">
  <cfdi:Emisor Rfc="NAZ190510H41" Nombre="Nube Azteca S.A. de C.V." />
  <cfdi:Impuestos TotalImpuestosTrasladados="2400.00">
    <cfdi:Traslados>
      <cfdi:Traslado Base="15000.00" Impuesto="002" TipoFactor="Tasa" TasaOCuota="0.160000" Importe="2400.00" />
    </cfdi:Traslados>
  </cfdi:Impuestos>
  <cfdi:Complemento>
    <tfd:TimbreFiscalDigital UUID="A91C32D0-88E1-4B77-9C31-1044AA920011" />
  </cfdi:Complemento>
</cfdi:Comprobante>`;

export const FiscalCfdiPage: React.FC = () => {
  const navigate = useNavigate();
  const {
    cfdiPreRegs,
    uploadCfdiXml,
    resolveCfdiPreReg,
    processCfdiPreReg,
    bulkApproveCfdiPreRegs,
    xmlRules,
    addXmlRule,
    deleteXmlRule,
    xmlBatches,
    executeXmlBatch,
    counted,
    notify,
  } = useApp();

  const [tab, setTab] = useState(0);
  const [periodFilter, setPeriodFilter] = useState<PeriodFilterValue>(DEFAULT_PERIOD_FILTER);
  const documentView = useDocumentView();
  const [xmlOpen, setXmlOpen] = useState(false);
  const [xmlInput, setXmlInput] = useState('');
  const [ruleOpen, setRuleOpen] = useState(false);
  const [ruleName, setRuleName] = useState('');
  const [ruleRfc, setRuleRfc] = useState('');
  const [ruleAccount, setRuleAccount] = useState('6015-01 · Servicios Tecnológicos y Nube');

  const filteredCfdi = useMemo(
    () => cfdiPreRegs.filter((p) => matchesPeriodFilter(p.fecha, periodFilter)),
    [cfdiPreRegs, periodFilter],
  );
  const pendingCount = filteredCfdi.filter(awaitsApproval).length;

  const handleUpload = async () => {
    if (!xmlInput.trim()) return;
    await uploadCfdiXml(xmlInput.trim());
    setXmlInput('');
    setXmlOpen(false);
  };

  const handleXmlFile = (file?: File | null) => {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => setXmlInput(String(reader.result || ''));
    reader.readAsText(file);
  };

  const handleAddRule = async () => {
    if (!ruleName.trim()) return;
    await addXmlRule({
      name: ruleName.trim(),
      match_rfc: ruleRfc.trim() || undefined,
      target_account: ruleAccount.trim(),
      auto_approve: false,
      is_active: true,
    });
    setRuleName('');
    setRuleRfc('');
    setRuleOpen(false);
  };

  return (
    <Stack spacing={3}>
      <Stack direction={{ xs: 'column', md: 'row' }} justifyContent="space-between" alignItems={{ md: 'center' }} spacing={2}>
        <Box>
          <Typography variant="h4">Fiscal y CFDI 4.0 (México)</Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
            Dominio 05 · Ingesta XML CFDI, reglas de clasificación, lotes masivos, IVA en flujo (PUE/PPD) y preparación SAT.
          </Typography>
        </Box>
        <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
          <KnowledgeLinkButton label="Guía 05" docId="guia-05-fiscal-y-cfdi" />
          <DomainCapabilitiesButton domainCode="05" />
          <Button variant="contained" size="small" startIcon={<Upload size={15} />} onClick={() => setXmlOpen(true)}>
            Incorporar XML CFDI
          </Button>
        </Stack>
      </Stack>

      <Alert severity="info" variant="outlined">
        <strong>IVA sobre flujo y límites reales:</strong> <strong>PUE</strong> acredita/traslada de inmediato y <strong>PPD</strong>{' '}
        usa cuentas puente <code>1190</code>/<code>2090</code> hasta REP. Los archivos Anexo 24, DIOT y declaraciones se generan
        localmente y se presentan de forma manual en el portal del SAT (3 de 4 adaptadores PAC son simulados en sandbox).
      </Alert>

      <PeriodFilterBar
        value={periodFilter}
        onChange={setPeriodFilter}
        resultCount={counted(filteredCfdi.length, 'preRegs')}
        resultLabel="CFDI"
      />

      <Grid container spacing={2.5}>
        <Grid size={{ xs: 12, lg: 8 }}>
          <Card>
            <Tabs value={tab} onChange={(_, v) => setTab(v)} variant="scrollable" scrollButtons="auto" sx={{ px: 2, borderBottom: 1, borderColor: 'divider' }}>
              <Tab label={`Pre-registros CFDI (${counted(filteredCfdi.length, 'preRegs')})`} />
              <Tab label={`Reglas XML (${counted(xmlRules.length, 'rules')})`} />
              <Tab label={`Lotes de proceso (${counted(xmlBatches.length, 'batches')})`} />
            </Tabs>

            {tab === 0 && (
              <CardContent>
                <Stack direction="row" justifyContent="space-between" alignItems="center" sx={{ mb: 2 }}>
                  <Typography variant="body2" color="text.secondary">
                    Cada XML se procesa como dato no confiable (nunca instrucción). Aprueba y luego procesa a contabilidad.
                  </Typography>
                  <Button size="small" variant="outlined" startIcon={<CheckCheck size={14} />} disabled={pendingCount === 0} onClick={() => bulkApproveCfdiPreRegs(filteredCfdi)}>
                    Aprobar lote ({counted(pendingCount, 'preRegs')})
                  </Button>
                </Stack>
                <Stack spacing={1.75}>
                  {filteredCfdi.map((item) => (
                    <Card key={item.id} variant="outlined">
                      <CardContent sx={{ pb: '14px !important' }}>
                        <Stack direction={{ xs: 'column', sm: 'row' }} justifyContent="space-between" spacing={1.5}>
                          <Box sx={{ minWidth: 0 }}>
                            <Stack direction="row" spacing={0.75} alignItems="center" flexWrap="wrap" useFlexGap>
                              <Chip label={`Tipo ${item.tipo_comprobante || NOT_STATED.toLowerCase()}`} size="small" />
                              <SoftLabel color={item.metodo_pago === 'PUE' ? 'success' : 'warning'}>{item.metodo_pago || `Método: ${NOT_STATED.toLowerCase()}`}</SoftLabel>
                              {statesOf(item).map(({ text, color }) => <SoftLabel key={text} color={color}>{text}</SoftLabel>)}
                              <Typography variant="caption" color="text.secondary" className="mono-num">
                                {item.fecha || NOT_STATED} · Confianza {Number.isFinite(item.confidence) ? `${Math.round(item.confidence * 100)}%` : NOT_STATED.toLowerCase()}
                              </Typography>
                            </Stack>
                            <Typography variant="subtitle2" sx={{ mt: 0.75 }}>
                              {item.emisor_nombre} ({item.emisor_rfc})
                            </Typography>
                            <Typography variant="caption" color="text.secondary" className="mono-num" display="block">
                              UUID: {item.uuid || NOT_STATED}
                            </Typography>
                            <Typography variant="body2" sx={{ mt: 0.75 }}>
                              <strong>Cuenta sugerida:</strong> {item.suggested_account || '—'}
                            </Typography>
                            <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 0.25 }}>
                              {item.classification_reason}
                            </Typography>
                          </Box>

                          <Stack alignItems={{ xs: 'flex-start', sm: 'flex-end' }} justifyContent="space-between" spacing={1}>
                            <Typography variant="h6" className="mono-num">
                              {formatMoney(item.total, item.moneda)}
                            </Typography>
                            <Stack direction="row" spacing={0.75} flexWrap="wrap" useFlexGap justifyContent="flex-end">
                              <Button
                                size="small"
                                variant="outlined"
                                startIcon={<Eye size={13} />}
                                onClick={() => documentView.view('cfdiPreRegs', item.id)}
                              >
                                Ver CFDI
                              </Button>
                              <Button
                                size="small"
                                variant="outlined"
                                color="secondary"
                                startIcon={<FileDown size={13} />}
                                onClick={() => {
                                  const f = downloadCfdiPdf(documentView.modelOf('cfdiPreRegs', item.id)!);
                                  notify(`PDF generado: ${f}`);
                                }}
                              >
                                PDF
                              </Button>
                              {awaitsApproval(item) && (
                                <>
                                  <Button size="small" variant="outlined" color="error" startIcon={<X size={14} />} onClick={() => resolveCfdiPreReg(item.id, 'rejected')}>
                                    Rechazar
                                  </Button>
                                  <Button size="small" variant="contained" startIcon={<Check size={14} />} onClick={() => resolveCfdiPreReg(item.id, 'approved')}>
                                    Aprobar
                                  </Button>
                                </>
                              )}
                              {isToBeProcessed(item) && (
                                <Button size="small" variant="contained" color="secondary" startIcon={<Send size={13} />} onClick={() => processCfdiPreReg(item.id)}>
                                  Procesar a póliza
                                </Button>
                              )}
                            </Stack>
                          </Stack>
                        </Stack>
                      </CardContent>
                    </Card>
                  ))}
                </Stack>
              </CardContent>
            )}

            {tab === 1 && (
              <CardContent>
                <Stack direction="row" justifyContent="space-between" alignItems="center" sx={{ mb: 2 }}>
                  <Typography variant="body2" color="text.secondary">
                    Reglas deterministas de clasificación (<code>/v1/xml/processing-rules</code>).
                  </Typography>
                  <Button size="small" variant="contained" startIcon={<Plus size={14} />} onClick={() => setRuleOpen(true)}>
                    Nueva regla
                  </Button>
                </Stack>
                <TableContainer>
                  <Table size="small">
                    <TableHead>
                      <TableRow>
                        <TableCell>Regla</TableCell>
                        <TableCell>Filtro RFC / Clave</TableCell>
                        <TableCell>Cuenta destino</TableCell>
                        <TableCell>Estado</TableCell>
                        <TableCell align="right">Eliminar</TableCell>
                      </TableRow>
                    </TableHead>
                    <TableBody>
                      {xmlRules.map((r) => (
                        <TableRow key={r.id} hover>
                          <TableCell sx={{ fontWeight: 600 }}>{r.name}</TableCell>
                          <TableCell className="mono-num">{r.match_rfc || r.match_keyword || '—'}</TableCell>
                          <TableCell>{r.target_account}</TableCell>
                          <TableCell><SoftLabel color={r.is_active ? 'success' : 'default'}>{r.is_active ? 'Activa' : 'Inactiva'}</SoftLabel></TableCell>
                          <TableCell align="right">
                            <IconButton size="small" color="error" onClick={() => deleteXmlRule(r.id)}>
                              <Trash2 size={14} />
                            </IconButton>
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
                <Stack spacing={1.5}>
                  {xmlBatches.map((b) => {
                    const pct = Math.round((b.processed_items / Math.max(1, b.total_items)) * 100);
                    return (
                      <Card key={b.id} variant="outlined">
                        <CardContent>
                          <Stack direction="row" justifyContent="space-between" alignItems="center" sx={{ mb: 1 }}>
                            <Box>
                              <Typography variant="subtitle2">{b.label}</Typography>
                              <Typography variant="caption" color="text.secondary" className="mono-num">
                                {b.created_at} · {b.processed_items}/{b.total_items} comprobantes
                              </Typography>
                            </Box>
                            <Stack direction="row" spacing={1} alignItems="center">
                              <SoftLabel color={b.status === 'completed' ? 'success' : 'warning'}>{b.status}</SoftLabel>
                              {b.status === 'queued' && (
                                <Button size="small" variant="contained" startIcon={<Play size={13} />} onClick={() => executeXmlBatch(b.id)}>
                                  Ejecutar lote
                                </Button>
                              )}
                            </Stack>
                          </Stack>
                          <LinearProgress variant="determinate" value={pct} sx={{ height: 6, borderRadius: 3 }} />
                        </CardContent>
                      </Card>
                    );
                  })}
                </Stack>
              </CardContent>
            )}
          </Card>
        </Grid>

        <Grid size={{ xs: 12, lg: 4 }}>
          <Stack spacing={2}>
            <Card>
              <CardHeader title="Entregables SAT (comandos CLI reales)" avatar={<FileCode2 size={18} />} />
              <CardContent sx={{ pt: 0 }}>
                <Stack spacing={1}>
                  {[
                    { label: 'Anexo 24 — Balanza XML (e-accounting)', cmd: 'e-accounting balance generate' },
                    { label: 'Anexo 24 — Catálogo XML (e-accounting)', cmd: 'e-accounting catalog generate' },
                    { label: 'Declaración DIOT (diot generate)', cmd: 'diot generate' },
                    { label: 'REP faltantes PPD (rep missing list)', cmd: 'rep missing list' },
                    { label: 'Preparar declaración mensual (filing)', cmd: 'filing prepare' },
                    { label: 'Descarga masiva SAT (sat download)', cmd: 'sat download sync' },
                  ].map((item) => (
                    <Button
                      key={item.cmd}
                      size="small"
                      variant="outlined"
                      startIcon={<Terminal size={14} />}
                      sx={{ justifyContent: 'flex-start' }}
                      onClick={() => navigate(`/herramientas/cli?cmd=${encodeURIComponent(item.cmd)}`)}
                    >
                      {item.label}
                    </Button>
                  ))}
                </Stack>
              </CardContent>
            </Card>

            <Card>
              <CardHeader title="Estado de PAC y sellos" avatar={<ShieldAlert size={18} />} />
              <CardContent sx={{ pt: 0 }}>
                <Typography variant="body2" color="text.secondary" sx={{ mb: 1.25 }}>
                  Los adaptadores Finkok, SW Sapien y Edicom operan en modo simulado/sandbox. Configura prioridades PAC y
                  verifica conectividad desde Administración y Control.
                </Typography>
                <Button size="small" variant="outlined" onClick={() => navigate('/administracion')}>
                  Ir a Integraciones PAC
                </Button>
              </CardContent>
            </Card>
          </Stack>
        </Grid>
      </Grid>

      <Dialog open={xmlOpen} onClose={() => setXmlOpen(false)} maxWidth="sm" fullWidth>
        <DialogTitle>Incorporar XML CFDI 4.0 a pre-registros</DialogTitle>
        <DialogContent>
          <Stack spacing={1.5} sx={{ mt: 1 }}>
            <Stack direction="row" spacing={1}>
              <Button component="label" size="small" variant="outlined" startIcon={<Upload size={14} />}>
                Subir archivo .xml
                <input hidden type="file" accept=".xml,text/xml,application/xml" onChange={(e) => handleXmlFile(e.target.files?.[0])} />
              </Button>
              <Button size="small" variant="text" onClick={() => setXmlInput(SAMPLE_CFDI_XML)}>
                Cargar XML de ejemplo
              </Button>
            </Stack>
            <TextField
              multiline
              minRows={7}
              value={xmlInput}
              onChange={(e) => setXmlInput(e.target.value)}
              placeholder="Pega o sube el contenido XML de un CFDI 4.0…"
              fullWidth
              InputProps={{ sx: { fontFamily: '"JetBrains Mono", monospace', fontSize: '0.8rem' } }}
            />
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setXmlOpen(false)}>Cancelar</Button>
          <Button variant="contained" onClick={handleUpload} disabled={!xmlInput.trim()}>Procesar XML</Button>
        </DialogActions>
      </Dialog>

      <Dialog open={ruleOpen} onClose={() => setRuleOpen(false)} maxWidth="xs" fullWidth>
        <DialogTitle>Nueva regla de clasificación XML</DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ mt: 1 }}>
            <TextField label="Nombre de la regla" value={ruleName} onChange={(e) => setRuleName(e.target.value)} fullWidth />
            <TextField label="RFC Emisor (opcional)" value={ruleRfc} onChange={(e) => setRuleRfc(e.target.value)} fullWidth />
            <TextField label="Cuenta contable sugerida" value={ruleAccount} onChange={(e) => setRuleAccount(e.target.value)} fullWidth />
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setRuleOpen(false)}>Cancelar</Button>
          <Button variant="contained" onClick={handleAddRule} disabled={!ruleName.trim()}>Crear regla</Button>
        </DialogActions>
      </Dialog>

      <CfdiViewerDialog model={documentView.model} onClose={documentView.close} />
    </Stack>
  );
};
