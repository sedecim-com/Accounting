import React, { useState } from 'react';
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
import { Check, KeyRound, Lock, Play, ShieldAlert, ShieldCheck, X } from 'lucide-react';
import { NOT_READ, useApp } from '@/context/AppContext';
import { RiskBadge, SoftLabel, StatWidgetCard, formatMoney } from '@/components/SoftLabel';
import { draftsUnread } from '@/utils/list-reads';
import { useRowsGone } from '@/utils/rows-gone';

export const ProfileApproverPage: React.FC = () => {
  const navigate = useNavigate();
  const {
    activeEntity,
    ruleProposals,
    reviewRuleProposal,
    ocrDocuments,
    reviewOcrDocument,
    aiDrafts,
    resolveAiDraft,
    closeStatus,
    resolveBlockerDemo,
    runPeriodClose,
    integrations,
    testIntegration,
    apiConfig,
    counted,
    listReads,
  } = useApp();

  const [tab, setTab] = useState(0);
  const [rejectTarget, setRejectTarget] = useState<{ kind: 'rule' | 'ocr' | 'ai'; id: string; label: string } | null>(null);
  const [rejectReason, setRejectReason] = useState('');

  const pendingRules = ruleProposals.filter((r) => r.status === 'pending_approval');
  const pendingOcr = ocrDocuments.filter((d) => d.status === 'pending_approval');
  const pendingAi = aiDrafts.filter((d) => d.status === 'pending_review');
  const totalPending = counted(pendingRules.length + pendingOcr.length + pendingAi.length, 'proposals', 'ocr', 'drafts');
  const pendingAiCount = counted(pendingAi.length, 'drafts');

  /** The document or the draft that is being rejected is no longer there, or is another: nobody rejects it with the words of before. */
  const endReject = (kind: 'rule' | 'ocr' | 'ai') => (was: { id: string }) => {
    if (rejectTarget?.kind !== kind || rejectTarget.id !== was.id) return;
    setRejectTarget(null);
    setRejectReason('');
  };
  useRowsGone(ruleProposals, endReject('rule'));
  useRowsGone(ocrDocuments, endReject('ocr'));
  useRowsGone(aiDrafts, endReject('ai'));

  const confirmReject = async () => {
    if (!rejectTarget || !rejectReason.trim()) return;
    if (rejectTarget.kind === 'rule') reviewRuleProposal(rejectTarget.id, 'rejected', rejectReason.trim());
    else if (rejectTarget.kind === 'ocr') reviewOcrDocument(rejectTarget.id, 'rejected', rejectReason.trim());
    else await resolveAiDraft(rejectTarget.id, 'rejected', rejectReason.trim());
    setRejectTarget(null);
    setRejectReason('');
  };

  return (
    <Stack spacing={3}>
      <Stack direction={{ xs: 'column', md: 'row' }} justifyContent="space-between" alignItems={{ md: 'center' }} spacing={2}>
        <Box>
          <Stack direction="row" spacing={1} alignItems="center">
            <SoftLabel color="error" startIcon={<KeyRound size={12} />}>Perfil 4 · Autorizador Único</SoftLabel>
            <Typography variant="h4">Centro de autorización 4 ojos y credenciales</Typography>
          </Stack>
          <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
            Único perfil con credenciales SAT/PAC/API. Revisa y autoriza las reglas del Perfil 2, los documentos OCR del Perfil 3, los borradores IA y el cierre de periodo.
          </Typography>
        </Box>
        <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
          <Button size="small" variant="outlined" onClick={() => navigate('/administracion')}>
            Webhooks & Blockchain
          </Button>
          <Button size="small" variant="contained" startIcon={<KeyRound size={14} />} onClick={() => navigate('/ajustes')}>
            Tokens API & Sesión
          </Button>
        </Stack>
      </Stack>

      <Grid container spacing={2}>
        <Grid size={{ xs: 6, md: 3 }}>
          <StatWidgetCard title="Total por autorizar" value={totalPending} subtitle="Cola unificada de 4 ojos" color={totalPending === NOT_READ ? 'info' : totalPending > 0 ? 'error' : 'success'} icon={<ShieldCheck size={20} />} />
        </Grid>
        <Grid size={{ xs: 6, md: 3 }}>
          <StatWidgetCard title="Reglas Perfil 2" value={counted(pendingRules.length, 'proposals')} subtitle="Autoclasificación bulk" color="secondary" icon={<ShieldAlert size={20} />} onClick={() => setTab(0)} />
        </Grid>
        <Grid size={{ xs: 6, md: 3 }}>
          <StatWidgetCard title="Documentos Perfil 3" value={counted(pendingOcr.length, 'ocr')} subtitle="PDFs y extractos OCR" color="warning" icon={<ShieldAlert size={20} />} onClick={() => setTab(1)} />
        </Grid>
        <Grid size={{ xs: 6, md: 3 }}>
          <StatWidgetCard title="Credenciales activas" value={counted(integrations.filter((i) => i.mode !== 'disabled').length, 'integrations')} subtitle={`Modo: ${apiConfig.mode === 'live' ? 'API en Vivo' : 'Sandbox'}`} color="primary" icon={<KeyRound size={20} />} onClick={() => setTab(3)} />
        </Grid>
      </Grid>

      <Card>
        <Tabs value={tab} onChange={(_, v) => setTab(v)} variant="scrollable" scrollButtons="auto" sx={{ px: 2, borderBottom: 1, borderColor: 'divider' }}>
          <Tab label={`Decisiones Perfil 2 · Reglas (${counted(pendingRules.length, 'proposals')})`} />
          <Tab label={`Entregas Perfil 3 · PDF/OCR (${counted(pendingOcr.length, 'ocr')})`} />
          <Tab label={`Borradores IA (${pendingAiCount}) y Cierre`} />
          <Tab label="Bóveda de credenciales (Exclusivo)" />
        </Tabs>

        {tab === 0 && (
          <CardContent>
            <Alert severity="info" variant="outlined" sx={{ mb: 2 }}>
              Al aprobar una regla propuesta por el Perfil 2, se activa inmediatamente en el motor de clasificación de descargas bulk y queda registrada en bitácora.
            </Alert>
            <TableContainer>
              <Table size="small">
                <TableHead>
                  <TableRow>
                    <TableCell>Propuesta (Perfil 2)</TableCell>
                    <TableCell>Patrón</TableCell>
                    <TableCell>Cuenta destino / IVA</TableCell>
                    <TableCell>Impacto</TableCell>
                    <TableCell>Estado</TableCell>
                    <TableCell align="right">Decisión</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {ruleProposals.map((rp) => (
                    <TableRow key={rp.id} hover>
                      <TableCell>
                        <Typography variant="subtitle2">{rp.rule_name}</Typography>
                        <Typography variant="caption" color="text.secondary">{rp.created_at}</Typography>
                      </TableCell>
                      <TableCell className="mono-num">{rp.match_pattern}</TableCell>
                      <TableCell>
                        <Typography variant="body2">{rp.target_account}</Typography>
                        <Chip label={`IVA ${rp.iva_treatment}`} size="small" variant="outlined" />
                      </TableCell>
                      <TableCell className="mono-num">{rp.estimated_matches} docs</TableCell>
                      <TableCell>
                        <SoftLabel color={rp.status === 'approved' ? 'success' : rp.status === 'rejected' ? 'error' : 'warning'}>
                          {rp.status}
                        </SoftLabel>
                      </TableCell>
                      <TableCell align="right">
                        {rp.status === 'pending_approval' ? (
                          <Stack direction="row" spacing={0.75} justifyContent="flex-end">
                            <Button
                              size="small"
                              variant="outlined"
                              color="error"
                              startIcon={<X size={13} />}
                              onClick={() => setRejectTarget({ kind: 'rule', id: rp.id, label: rp.rule_name })}
                            >
                              Rechazar
                            </Button>
                            <Button
                              size="small"
                              variant="contained"
                              color="success"
                              startIcon={<Check size={13} />}
                              onClick={() => reviewRuleProposal(rp.id, 'approved', 'Autorizada bajo política fiscal vigente')}
                            >
                              Autorizar regla
                            </Button>
                          </Stack>
                        ) : (
                          <Typography variant="caption" color="text.secondary">Resuelta</Typography>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </TableContainer>
          </CardContent>
        )}

        {tab === 1 && (
          <CardContent>
            <Alert severity="warning" variant="outlined" sx={{ mb: 2 }}>
              <strong>Impacto al autorizar OCR:</strong> los estados de cuenta PDF se incorporan al staging bancario y las
              facturas/comprobantes sin XML generan póliza contabilizada en el libro mayor bajo responsabilidad del Autorizador.
            </Alert>
            <TableContainer>
              <Table size="small">
                <TableHead>
                  <TableRow>
                    <TableCell>Documento (Perfil 3)</TableCell>
                    <TableCell>Extracción OCR</TableCell>
                    <TableCell>Cuenta sugerida</TableCell>
                    <TableCell align="right">Importe</TableCell>
                    <TableCell>Estado</TableCell>
                    <TableCell align="right">Decisión</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {ocrDocuments.map((doc) => (
                    <TableRow key={doc.id} hover>
                      <TableCell>
                        <Typography variant="subtitle2" className="mono-num">{doc.filename}</Typography>
                        <Typography variant="caption" color="text.secondary">Confianza {Math.round(doc.ocr_confidence * 100)}% · {doc.extracted_lines_count} líneas</Typography>
                      </TableCell>
                      <TableCell>
                        <Typography variant="body2">{doc.extracted_vendor_or_bank}</Typography>
                        <Typography variant="caption" color="text.secondary" className="mono-num">{doc.extracted_date} · {doc.extracted_reference}</Typography>
                      </TableCell>
                      <TableCell>
                        <Typography variant="body2">{doc.suggested_account_code} · {doc.suggested_account_name}</Typography>
                        <Typography variant="caption" color="text.secondary">{doc.matched_rule_name}</Typography>
                      </TableCell>
                      <TableCell align="right" className="mono-num" sx={{ fontWeight: 700 }}>
                        {formatMoney(doc.extracted_amount, doc.currency)}
                      </TableCell>
                      <TableCell>
                        <SoftLabel color={doc.status === 'approved' ? 'success' : doc.status === 'rejected' ? 'error' : doc.status === 'pending_approval' ? 'warning' : 'info'}>
                          {doc.status}
                        </SoftLabel>
                      </TableCell>
                      <TableCell align="right">
                        {doc.status === 'pending_approval' ? (
                          <Stack direction="row" spacing={0.75} justifyContent="flex-end">
                            <Button
                              size="small"
                              variant="outlined"
                              color="error"
                              startIcon={<X size={13} />}
                              onClick={() => setRejectTarget({ kind: 'ocr', id: doc.id, label: doc.filename })}
                            >
                              Devolver
                            </Button>
                            <Button
                              size="small"
                              variant="contained"
                              color="success"
                              startIcon={<Check size={13} />}
                              onClick={() => reviewOcrDocument(doc.id, 'approved', 'Soporte PDF verificado y autorizado')}
                            >
                              Autorizar y aplicar
                            </Button>
                          </Stack>
                        ) : (
                          <Typography variant="caption" color="text.secondary">
                            {doc.status === 'ocr_ready' ? 'Aún en Perfil 3' : 'Resuelto'}
                          </Typography>
                        )}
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
            <Stack spacing={2.5}>
              <Typography variant="subtitle1">Borradores IA pendientes de firma ({pendingAiCount})</Typography>
              {pendingAiCount === NOT_READ && (
                <Alert severity="info" variant="outlined">{draftsUnread(listReads.drafts)}</Alert>
              )}
              {pendingAiCount === 0 ? (
                <Alert severity="success" variant="outlined">Sin borradores IA pendientes de aprobación.</Alert>
              ) : (
                pendingAi.map((d) => (
                  <Card key={d.id} variant="outlined">
                    <CardContent>
                      <Stack direction={{ xs: 'column', sm: 'row' }} justifyContent="space-between" spacing={1}>
                        <Box>
                          <Stack direction="row" spacing={1} alignItems="center">
                            <Typography variant="subtitle2">{d.description}</Typography>
                            <RiskBadge risk="irreversible" />
                          </Stack>
                          <Typography variant="caption" color="text.secondary">{d.reasoning}</Typography>
                        </Box>
                        <Stack direction="row" spacing={1}>
                          <Button size="small" color="error" variant="outlined" onClick={() => setRejectTarget({ kind: 'ai', id: d.id, label: d.description })}>
                            Rechazar
                          </Button>
                          <Button size="small" color="success" variant="contained" onClick={() => resolveAiDraft(d.id, 'approved')}>
                            Aprobar y contabilizar
                          </Button>
                        </Stack>
                      </Stack>
                    </CardContent>
                  </Card>
                ))
              )}

              <Card variant="outlined">
                <CardHeader
                  title={`Control de cierre de periodo · ${closeStatus.period_name}`}
                  subheader={`Estado: ${counted(0, 'close') === NOT_READ ? NOT_READ : closeStatus.period_status} · Bloqueos activos: ${counted(closeStatus.blockers.length, 'close')}`}
                />
                <CardContent sx={{ pt: 0 }}>
                  <Stack spacing={1.25}>
                    {closeStatus.blockers.map((b) => (
                      <Stack key={b.code} direction="row" justifyContent="space-between" alignItems="center" sx={{ p: 1, borderRadius: 1, border: 1, borderColor: 'error.light' }}>
                        <Box>
                          <Typography variant="subtitle2">{b.label}</Typography>
                          <Typography variant="caption" color="text.secondary">{b.detail}</Typography>
                        </Box>
                        <Button size="small" onClick={() => resolveBlockerDemo(b.code)}>Marcar resuelto</Button>
                      </Stack>
                    ))}
                    <Stack direction="row" spacing={1}>
                      <Button size="small" variant="outlined" disabled={!closeStatus.can_close} onClick={() => runPeriodClose('soft')}>
                        Ejecutar Soft-Close
                      </Button>
                      <Button size="small" variant="contained" color="error" startIcon={<Lock size={13} />} disabled={!closeStatus.can_close} onClick={() => runPeriodClose('hard')}>
                        Ejecutar Hard-Close (irreversible)
                      </Button>
                    </Stack>
                  </Stack>
                </CardContent>
              </Card>
            </Stack>
          </CardContent>
        )}

        {tab === 3 && (
          <CardContent>
            <Alert severity="warning" variant="outlined" icon={<KeyRound size={18} />} sx={{ mb: 2 }}>
              <strong>Zona restringida al Perfil 4:</strong> Solo este perfil administra certificados e.firma/CSD (bóveda cifrada
              <code> vault</code>), llaves PAC y credenciales API para <strong>{activeEntity.name}</strong>.
            </Alert>
            <TableContainer>
              <Table size="small">
                <TableHead>
                  <TableRow>
                    <TableCell>Credencial / Conector</TableCell>
                    <TableCell>Categoría</TableCell>
                    <TableCell>Modo</TableCell>
                    <TableCell>Estado</TableCell>
                    <TableCell align="right">Verificación</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {integrations.map((i) => (
                    <TableRow key={i.provider} hover>
                      <TableCell className="mono-num" sx={{ fontWeight: 700 }}>{i.provider}</TableCell>
                      <TableCell><Chip label={i.category} size="small" variant="outlined" /></TableCell>
                      <TableCell><SoftLabel color={i.mode === 'production' ? 'success' : 'warning'}>{i.mode}</SoftLabel></TableCell>
                      <TableCell><SoftLabel color={i.status === 'healthy' ? 'success' : 'warning'}>{i.status}</SoftLabel></TableCell>
                      <TableCell align="right">
                        <Button size="small" variant="outlined" startIcon={<Play size={13} />} onClick={() => testIntegration(i.provider)}>
                          Probar conexión
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </TableContainer>
          </CardContent>
        )}
      </Card>

      <Dialog open={Boolean(rejectTarget)} onClose={() => setRejectTarget(null)} maxWidth="xs" fullWidth>
        <DialogTitle>Rechazar / devolver: {rejectTarget?.label}</DialogTitle>
        <DialogContent>
          <TextField
            autoFocus
            multiline
            minRows={3}
            label="Motivo obligatorio (bitácora de auditoría)"
            value={rejectReason}
            onChange={(e) => setRejectReason(e.target.value)}
            sx={{ mt: 1 }}
            fullWidth
          />
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setRejectTarget(null)}>Cancelar</Button>
          <Button color="error" variant="contained" disabled={!rejectReason.trim()} onClick={confirmReject}>
            Confirmar rechazo
          </Button>
        </DialogActions>
      </Dialog>
    </Stack>
  );
};
