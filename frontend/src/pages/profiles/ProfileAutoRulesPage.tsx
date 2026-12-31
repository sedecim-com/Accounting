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
  LinearProgress,
  MenuItem,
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
import { BookOpen, Cpu, Lock, Play, Send, SlidersHorizontal, Sparkles } from 'lucide-react';
import { NOT_READ, useApp } from '@/context/AppContext';
import { SoftLabel, StatWidgetCard } from '@/components/SoftLabel';
import { activeOf } from '@/utils/states';
import { useRowsGone } from '@/utils/rows-gone';

export const ProfileAutoRulesPage: React.FC = () => {
  const navigate = useNavigate();
  const {
    accounts,
    xmlRules,
    xmlBatches,
    executeXmlBatch,
    cfdiPreRegs,
    ruleProposals,
    proposeAutoRule,
    aiPrecedents,
    counted,
  } = useApp();

  const [ruleName, setRuleName] = useState('');
  const [matchPattern, setMatchPattern] = useState('');
  const [targetAccount, setTargetAccount] = useState('6015-01 · Servicios Tecnológicos y Nube');
  const [ivaTreatment, setIvaTreatment] = useState<'PUE' | 'PPD' | 'EXENTO'>('PUE');

  const postable = useMemo(() => accounts.filter((a) => !a.is_header), [accounts]);

  useRowsGone(accounts, (was, now) => {
    if (targetAccount === `${was.code} · ${was.name}` && (now?.code !== was.code || now.name !== was.name)) setTargetAccount('');
  });

  const simulatedMatches = useMemo(() => {
    const p = matchPattern.trim().toLowerCase();
    if (!p) return 0;
    const tokens = p.split(/[|,;\s]+/).filter((t) => t.length >= 3);
    if (tokens.length === 0) return 0;
    return cfdiPreRegs.filter((c) => {
      const hay = `${c.emisor_rfc} ${c.emisor_nombre} ${c.suggested_account} ${c.metodo_pago}`.toLowerCase();
      return tokens.some((t) => hay.includes(t));
    }).length;
  }, [matchPattern, cfdiPreRegs]);

  const totalBulk = xmlBatches.reduce((s, b) => s + b.total_items, 0);
  const processedBulk = xmlBatches.reduce((s, b) => s + b.processed_items, 0);
  const coveragePct = Math.round((processedBulk / Math.max(1, totalBulk)) * 100);
  const pendingProps = ruleProposals.filter((r) => r.status === 'pending_approval').length;

  const handlePropose = () => {
    if (!ruleName.trim() || !matchPattern.trim()) return;
    proposeAutoRule({
      rule_name: ruleName.trim(),
      match_pattern: matchPattern.trim(),
      target_account: targetAccount,
      iva_treatment: ivaTreatment,
      estimated_matches: Math.max(1, simulatedMatches || 4),
    });
    setRuleName('');
    setMatchPattern('');
  };

  return (
    <Stack spacing={3}>
      <Stack direction={{ xs: 'column', md: 'row' }} justifyContent="space-between" alignItems={{ md: 'center' }} spacing={2}>
        <Box>
          <Stack direction="row" spacing={1} alignItems="center">
            <SoftLabel color="secondary">Perfil 2 · Operativo</SoftLabel>
            <Typography variant="h4">Parámetros de autoclasificación sobre descargas bulk</Typography>
          </Stack>
          <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
            Diseña y simula reglas sobre los lotes descargados automáticamente (SAT / bancos); cada cambio se turna al Perfil 4 para autorización.
          </Typography>
        </Box>
        <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
          <Chip icon={<Lock size={13} />} label="Autorización delegada a Perfil 4" size="small" variant="outlined" />
          <Button size="small" variant="outlined" startIcon={<BookOpen size={14} />} onClick={() => navigate('/conocimiento/guias?tab=politicas')}>
            153 políticas configurables
          </Button>
        </Stack>
      </Stack>

      <Grid container spacing={2}>
        <Grid size={{ xs: 12, sm: 4 }}>
          <StatWidgetCard title="Cobertura bulk actual" value={counted(coveragePct, 'batches') === coveragePct ? `${coveragePct}%` : NOT_READ} subtitle={`${counted(processedBulk, 'batches')} de ${counted(totalBulk, 'batches')} registros clasificados`} color="primary" icon={<Cpu size={20} />} />
        </Grid>
        <Grid size={{ xs: 12, sm: 4 }}>
          <StatWidgetCard title="Reglas activas" value={counted(activeOf(xmlRules).length, 'rules')} subtitle={`${counted(aiPrecedents.length, 'precedents')} precedentes de la firma`} color="success" icon={<SlidersHorizontal size={20} />} />
        </Grid>
        <Grid size={{ xs: 12, sm: 4 }}>
          <StatWidgetCard title="Propuestas en Perfil 4" value={counted(pendingProps, 'proposals')} subtitle="Esperando visto bueno del Autorizador" color="warning" icon={<Send size={20} />} />
        </Grid>
      </Grid>

      <Alert severity="info" variant="outlined">
        <strong>Segregación de funciones:</strong> Puedes configurar reglas, probar coincidencias contra los lotes bulk y
        revisar precedentes, pero las reglas nuevas entran en vigor solo cuando el <strong>Perfil 4 (Autorizador Único)</strong> las aprueba.
      </Alert>

      <Grid container spacing={2.5}>
        <Grid size={{ xs: 12, lg: 6 }}>
          <Card>
            <CardHeader
              title="Proponer nueva regla de autoclasificación"
              subheader="Define patrón (RFC, claveProdServ SAT o palabra clave) y simula impacto antes de enviar"
              avatar={<Sparkles size={18} />}
            />
            <CardContent sx={{ pt: 0 }}>
              <Stack spacing={2}>
                <TextField
                  size="small"
                  label="Nombre de la regla"
                  value={ruleName}
                  onChange={(e) => setRuleName(e.target.value)}
                  placeholder="Ej. Combustibles y viáticos nacionales"
                  fullWidth
                />
                <TextField
                  size="small"
                  label="Patrón de coincidencia (RFC, claveProdServ o keywords separados por |)"
                  value={matchPattern}
                  onChange={(e) => setMatchPattern(e.target.value)}
                  placeholder="Ej. NAZ190510H41 | 81112101 | Nube"
                  helperText={
                    matchPattern.trim()
                      ? `Simulación en bandeja actual: coincide con ${counted(simulatedMatches, 'preRegs')} CFDI de la bandeja.`
                      : 'Al escribir un patrón se simula en vivo contra los pre-registros descargados.'
                  }
                  fullWidth
                />
                <TextField
                  select
                  size="small"
                  label="Cuenta contable destino"
                  value={targetAccount}
                  onChange={(e) => setTargetAccount(e.target.value)}
                  fullWidth
                >
                  {postable.map((a) => (
                    <MenuItem key={a.code} value={`${a.code} · ${a.name}`}>
                      {a.code} · {a.name}
                    </MenuItem>
                  ))}
                </TextField>
                <TextField
                  select
                  size="small"
                  label="Tratamiento fiscal de IVA"
                  value={ivaTreatment}
                  onChange={(e) => setIvaTreatment(e.target.value as 'PUE' | 'PPD' | 'EXENTO')}
                  fullWidth
                >
                  <MenuItem value="PUE">PUE — Acreditamiento inmediato (1180-01)</MenuItem>
                  <MenuItem value="PPD">PPD — Cuenta puente hasta REP (1190-01)</MenuItem>
                  <MenuItem value="EXENTO">Exento / Extranjero tasa 0%</MenuItem>
                </TextField>
                <Button
                  variant="contained"
                  startIcon={<Send size={15} />}
                  disabled={!ruleName.trim() || !matchPattern.trim()}
                  onClick={handlePropose}
                >
                  Enviar propuesta al Perfil 4 (Autorizador)
                </Button>
              </Stack>
            </CardContent>
          </Card>
        </Grid>

        <Grid size={{ xs: 12, lg: 6 }}>
          <Card sx={{ height: '100%' }}>
            <CardHeader
              title={`Lotes descargados en bulk (${counted(xmlBatches.length, 'batches')})`}
              subheader="Descargas automáticas listas para aplicar reglas de clasificación en staging"
            />
            <CardContent sx={{ pt: 0 }}>
              <Stack spacing={1.5}>
                {xmlBatches.map((b) => {
                  const pct = Math.round((b.processed_items / Math.max(1, b.total_items)) * 100);
                  return (
                    <Card key={b.id} variant="outlined">
                      <CardContent sx={{ pb: '14px !important' }}>
                        <Stack direction="row" justifyContent="space-between" alignItems="center" sx={{ mb: 0.75 }}>
                          <Box>
                            <Typography variant="subtitle2">{b.label}</Typography>
                            <Typography variant="caption" color="text.secondary" className="mono-num">
                              {b.created_at} · {b.processed_items}/{b.total_items} comprobantes
                            </Typography>
                          </Box>
                          {b.status === 'queued' ? (
                            <Button size="small" variant="contained" startIcon={<Play size={13} />} onClick={() => executeXmlBatch(b.id)}>
                              Clasificar lote
                            </Button>
                          ) : (
                            <SoftLabel color="success">Clasificado</SoftLabel>
                          )}
                        </Stack>
                        <LinearProgress variant="determinate" value={pct} sx={{ height: 6, borderRadius: 3 }} />
                      </CardContent>
                    </Card>
                  );
                })}
              </Stack>
            </CardContent>
          </Card>
        </Grid>
      </Grid>

      <Card>
        <CardHeader
          title={`Propuestas enviadas al Autorizador (${counted(ruleProposals.length, 'proposals')}) y reglas activas (${counted(activeOf(xmlRules).length, 'rules')})`}
        />
        <TableContainer>
          <Table size="small">
            <TableHead>
              <TableRow>
                <TableCell>Regla</TableCell>
                <TableCell>Patrón / RFC</TableCell>
                <TableCell>Cuenta destino</TableCell>
                <TableCell>IVA</TableCell>
                <TableCell>Estado de autorización</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {ruleProposals.map((rp) => (
                <TableRow key={rp.id} hover>
                  <TableCell sx={{ fontWeight: 600 }}>{rp.rule_name}</TableCell>
                  <TableCell className="mono-num">{rp.match_pattern}</TableCell>
                  <TableCell>{rp.target_account}</TableCell>
                  <TableCell><Chip label={rp.iva_treatment} size="small" variant="outlined" /></TableCell>
                  <TableCell>
                    <SoftLabel color={rp.status === 'approved' ? 'success' : rp.status === 'rejected' ? 'error' : 'warning'}>
                      {rp.status === 'approved' ? 'Autorizada (Perfil 4)' : rp.status === 'rejected' ? 'Rechazada' : 'Pendiente Perfil 4'}
                    </SoftLabel>
                    {rp.reviewer_notes && (
                      <Typography variant="caption" color="text.secondary" display="block">{rp.reviewer_notes}</Typography>
                    )}
                  </TableCell>
                </TableRow>
              ))}
              {xmlRules.map((r) => (
                <TableRow key={r.id}>
                  <TableCell>{r.name}</TableCell>
                  <TableCell className="mono-num">{r.match_rfc || r.match_keyword || '—'}</TableCell>
                  <TableCell>{r.target_account}</TableCell>
                  <TableCell><Chip label={r.is_active ? 'Activa' : 'Inactiva'} size="small" /></TableCell>
                  <TableCell><SoftLabel color={r.is_active ? 'success' : 'default'}>{r.is_active ? 'Vigente' : 'No vigente'}</SoftLabel></TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </TableContainer>
      </Card>
    </Stack>
  );
};
