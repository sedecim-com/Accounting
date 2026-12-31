import React, { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Alert,
  Box,
  Button,
  Card,
  CardContent,
  Checkbox,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControlLabel,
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
import { Check, HelpCircle, ShieldAlert, Sparkles, Terminal, X } from 'lucide-react';
import { useApp } from '@/context/AppContext';
import { KnowledgeLinkButton, RiskBadge, SoftLabel, formatMoney } from '@/components/SoftLabel';
import { DomainCapabilitiesButton } from '@/components/DomainCapabilitiesDrawer';
import { toCents } from '@/utils/money';
import { useRowsGone } from '@/utils/rows-gone';

export const AiReviewPage: React.FC = () => {
  const navigate = useNavigate();
  const { activeEntity, aiDrafts, resolveAiDraft, aiQuestions, answerAiQuestion, dismissAiQuestion, aiPrecedents, counted } = useApp();
  const [tab, setTab] = useState(0);
  const [rejectId, setRejectId] = useState<string | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [saveAsPrecedent, setSaveAsPrecedent] = useState<Record<string, boolean>>({});
  const [precSearch, setPrecSearch] = useState('');

  useRowsGone(aiDrafts, (was) => {
    if (rejectId !== was.id) return;
    setRejectId(null);
    setRejectReason('');
  });
  useRowsGone(aiQuestions, (was) => {
    const without = <T,>(byQuestion: Record<string, T>) => Object.fromEntries(Object.entries(byQuestion).filter(([id]) => id !== was.id));
    setAnswers(without);
    setSaveAsPrecedent(without);
  });

  const filteredPrecedents = useMemo(() => {
    const q = precSearch.trim().toLowerCase();
    if (!q) return aiPrecedents;
    return aiPrecedents.filter(
      (p) =>
        p.pattern.toLowerCase().includes(q) ||
        p.account_code.toLowerCase().includes(q) ||
        p.rationale.toLowerCase().includes(q),
    );
  }, [aiPrecedents, precSearch]);

  const pendingDrafts = aiDrafts.filter((d) => d.status === 'pending_review').length;
  const pendingQuestions = aiQuestions.filter((q) => q.status === 'pending').length;

  return (
    <Stack spacing={3}>
      <Stack direction={{ xs: 'column', md: 'row' }} justifyContent="space-between" alignItems={{ md: 'center' }} spacing={2}>
        <Box>
          <Typography variant="h4">Asistencia y revisión con IA (Puerta de 4 ojos)</Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
            Dominio 10 · La IA propone borradores y preguntas; un contador humano siempre aprueba antes de impactar libros.
          </Typography>
        </Box>
        <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
          <KnowledgeLinkButton label="Guía 10 (IA)" docId="guia-10-asistencia-y-revision-con-ia" />
          <KnowledgeLinkButton label="MNE-FUN-344" fichaId="MNE-FUN-344" />
          <DomainCapabilitiesButton domainCode="10" />
        </Stack>
      </Stack>

      <Alert severity="warning" variant="outlined" icon={<ShieldAlert size={18} />}>
        <strong>Regla de seguridad contable (4 ojos):</strong> la IA nunca contabiliza ni timbra de forma autónoma.{' '}
        Al pulsar <strong>Aprobar y contabilizar</strong> se ejecuta <code>POST /v1/ai/drafts/:id/approve</code> (riesgo{' '}
        <strong>irreversible</strong>), generando la póliza en el libro mayor y actualizando la balanza.
      </Alert>

      <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap alignItems="center">
        <Typography variant="caption" color="text.secondary">Operaciones IA vía CLI:</Typography>
        {['ask', 'chat', 'jobs', 'memory', 'outbox', 'skills', 'usage'].map((cmd) => (
          <Chip
            key={cmd}
            size="small"
            variant="outlined"
            icon={<Terminal size={12} />}
            label={cmd}
            clickable
            onClick={() => navigate(`/herramientas/cli?cmd=${encodeURIComponent(cmd)}`)}
          />
        ))}
      </Stack>

      <Card>
        <Tabs value={tab} onChange={(_, v) => setTab(v)} variant="scrollable" scrollButtons="auto" sx={{ px: 2, borderBottom: 1, borderColor: 'divider' }}>
          <Tab label={`Borradores IA (${counted(pendingDrafts, 'drafts')} pendientes)`} />
          <Tab label={`Aclaraciones (${counted(pendingQuestions, 'questions')} abiertas)`} />
          <Tab label={`Precedentes de la firma (${counted(aiPrecedents.length, 'precedents')})`} />
        </Tabs>

        {tab === 0 && (
          <CardContent>
            <Stack spacing={2}>
              {aiDrafts.map((draft) => (
                <Card key={draft.id} variant="outlined">
                  <CardContent sx={{ pb: '16px !important' }}>
                    <Stack direction={{ xs: 'column', sm: 'row' }} justifyContent="space-between" spacing={1.5} sx={{ mb: 1.5 }}>
                      <Box>
                        <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap>
                          <Sparkles size={15} />
                          <Typography variant="subtitle2">{draft.description}</Typography>
                          <SoftLabel color={draft.status === 'approved' ? 'success' : draft.status === 'rejected' ? 'error' : 'warning'}>
                            {draft.status}
                          </SoftLabel>
                          <RiskBadge risk="irreversible" />
                          <Chip label={Number.isFinite(draft.confidence) ? `Confianza ${Math.round(draft.confidence * 100)}%` : 'Confianza no informada'} size="small" variant="outlined" />
                        </Stack>
                        <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 0.5 }}>
                          Fecha: {draft.entry_date} · Fuente: <code>{draft.source_ref}</code>
                        </Typography>
                        <Typography variant="body2" color="text.secondary" sx={{ mt: 0.75 }}>
                          <strong>Sustento IA:</strong> {draft.reasoning}
                        </Typography>
                      </Box>

                      {draft.status === 'pending_review' && (
                        <Stack direction="row" spacing={1} alignItems="flex-start" flexShrink={0}>
                          <Button
                            size="small"
                            variant="outlined"
                            color="error"
                            startIcon={<X size={14} />}
                            onClick={() => {
                              setRejectId(draft.id);
                              setRejectReason('');
                            }}
                          >
                            Rechazar
                          </Button>
                          <Button
                            size="small"
                            variant="contained"
                            color="success"
                            startIcon={<Check size={14} />}
                            onClick={() => resolveAiDraft(draft.id, 'approved')}
                          >
                            Aprobar y contabilizar
                          </Button>
                        </Stack>
                      )}
                    </Stack>

                    <Table size="small">
                      <TableHead>
                        <TableRow>
                          <TableCell>Cuenta</TableCell>
                          <TableCell>Concepto</TableCell>
                          <TableCell align="right">Cargo</TableCell>
                          <TableCell align="right">Abono</TableCell>
                        </TableRow>
                      </TableHead>
                      <TableBody>
                        {draft.lines.map((ln, idx) => (
                          <TableRow key={`${draft.id}-${idx}`}>
                            <TableCell><span className="mono-num">{ln.account_code}</span> · {ln.account_name}</TableCell>
                            <TableCell>{ln.memo || '—'}</TableCell>
                            <TableCell align="right" className="mono-num">{toCents(ln.debit) ? formatMoney(ln.debit, activeEntity.currency) : '—'}</TableCell>
                            <TableCell align="right" className="mono-num">{toCents(ln.credit) ? formatMoney(ln.credit, activeEntity.currency) : '—'}</TableCell>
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
            <Stack spacing={2}>
              {aiQuestions.map((q) => {
                const currentAnswer = answers[q.id] ?? '';
                const asPrec = saveAsPrecedent[q.id] ?? true;
                return (
                  <Card key={q.id} variant="outlined">
                    <CardContent>
                      <Stack direction="row" spacing={1} alignItems="center" sx={{ mb: 1 }} flexWrap="wrap" useFlexGap>
                        <HelpCircle size={16} />
                        <Typography variant="subtitle2">{q.question}</Typography>
                        <SoftLabel color={q.status === 'answered' ? 'success' : q.status === 'dismissed' ? 'default' : 'warning'}>
                          {q.status}
                        </SoftLabel>
                      </Stack>
                      <Typography variant="caption" color="text.secondary" display="block" sx={{ mb: 1.5 }}>
                        Referencia: <code>{q.context_ref}</code>
                      </Typography>

                      {q.status === 'pending' ? (
                        <Stack spacing={1.5}>
                          <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
                            {q.suggested_options.map((opt) => (
                              <Chip
                                key={opt}
                                label={opt}
                                clickable
                                variant={currentAnswer === opt ? 'filled' : 'outlined'}
                                color={currentAnswer === opt ? 'primary' : 'default'}
                                onClick={() => setAnswers((prev) => ({ ...prev, [q.id]: opt }))}
                              />
                            ))}
                          </Stack>
                          <TextField
                            size="small"
                            label="Respuesta o criterio contable"
                            value={currentAnswer}
                            onChange={(e) => setAnswers((prev) => ({ ...prev, [q.id]: e.target.value }))}
                            fullWidth
                          />
                          <Stack direction={{ xs: 'column', sm: 'row' }} justifyContent="space-between" alignItems={{ sm: 'center' }} gap={1}>
                            <FormControlLabel
                              control={
                                <Checkbox
                                  size="small"
                                  checked={asPrec}
                                  onChange={(e) => setSaveAsPrecedent((prev) => ({ ...prev, [q.id]: e.target.checked }))}
                                />
                              }
                              label="Guardar como precedente reutilizable de la firma"
                            />
                            <Stack direction="row" spacing={1}>
                              <Button size="small" variant="outlined" color="error" onClick={() => dismissAiQuestion(q.id)}>
                                Descartar
                              </Button>
                              <Button
                                size="small"
                                variant="contained"
                                disabled={!currentAnswer.trim()}
                                onClick={() => answerAiQuestion(q.id, currentAnswer.trim(), asPrec)}
                              >
                                Registrar respuesta
                              </Button>
                            </Stack>
                          </Stack>
                        </Stack>
                      ) : q.status === 'dismissed' ? (
                        <Alert severity="info" variant="outlined">Aclaración descartada sin crear precedente.</Alert>
                      ) : (
                        <Alert severity="success" variant="outlined">
                          <strong>Respondida:</strong> {q.answer} {q.is_precedent ? '· Guardada como precedente.' : ''}
                        </Alert>
                      )}
                    </CardContent>
                  </Card>
                );
              })}
            </Stack>
          </CardContent>
        )}

        {tab === 2 && (
          <CardContent>
            <TextField
              size="small"
              placeholder="Filtrar precedentes por patrón, RFC o cuenta…"
              value={precSearch}
              onChange={(e) => setPrecSearch(e.target.value)}
              sx={{ mb: 2, minWidth: { sm: 320 } }}
            />
            <TableContainer>
              <Table size="small">
                <TableHead>
                  <TableRow>
                    <TableCell>Patrón / Regla</TableCell>
                    <TableCell>Cuenta asignada</TableCell>
                    <TableCell>Criterio de la firma</TableCell>
                    <TableCell>Autor / Fecha</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {filteredPrecedents.map((p) => (
                    <TableRow key={p.id} hover>
                      <TableCell className="mono-num">{p.pattern}</TableCell>
                      <TableCell><span className="mono-num">{p.account_code}</span> · {p.account_name}</TableCell>
                      <TableCell>{p.rationale}</TableCell>
                      <TableCell>
                        <Typography variant="caption" display="block">{p.created_by}</Typography>
                        <Typography variant="caption" color="text.secondary">{p.created_at}</Typography>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </TableContainer>
          </CardContent>
        )}
      </Card>

      <Dialog open={Boolean(rejectId)} onClose={() => setRejectId(null)} maxWidth="xs" fullWidth>
        <DialogTitle>Rechazar borrador IA</DialogTitle>
        <DialogContent>
          <TextField
            autoFocus
            multiline
            minRows={3}
            label="Motivo del rechazo (bitácora de auditoría)"
            value={rejectReason}
            onChange={(e) => setRejectReason(e.target.value)}
            sx={{ mt: 1 }}
            fullWidth
          />
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setRejectId(null)}>Cancelar</Button>
          <Button
            color="error"
            variant="contained"
            disabled={!rejectReason.trim()}
            onClick={async () => {
              if (rejectId) await resolveAiDraft(rejectId, 'rejected', rejectReason.trim());
              setRejectId(null);
            }}
          >
            Confirmar rechazo
          </Button>
        </DialogActions>
      </Dialog>
    </Stack>
  );
};
