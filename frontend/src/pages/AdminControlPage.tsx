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
import { Anchor, CheckCircle2, Play, Plus, RefreshCw, ShieldCheck, Terminal, Trash2, Webhook } from 'lucide-react';
import { useApp } from '@/context/AppContext';
import { executeMnemosineRequest } from '@/services/mnemosine-api';
import { KnowledgeLinkButton, SoftLabel } from '@/components/SoftLabel';
import { DomainCapabilitiesButton } from '@/components/DomainCapabilitiesDrawer';

export const AdminControlPage: React.FC = () => {
  const navigate = useNavigate();
  const {
    apiConfig,
    activeEntity,
    integrations,
    testIntegration,
    webhooks,
    addWebhook,
    deleteWebhook,
    testWebhook,
    retryWebhookDelivery,
    anchors,
    commitPeriodBlockchain,
    anchorBitcoinNow,
    counted,
  } = useApp();

  const [tab, setTab] = useState(0);
  const [whDialog, setWhDialog] = useState(false);
  const [whUrl, setWhUrl] = useState('');
  const [whEvents, setWhEvents] = useState('journal_entry.posted, fiscal_period.closed');
  const [verifyHash, setVerifyHash] = useState(anchors[0]?.merkle_root || '');
  const [verifyOutput, setVerifyOutput] = useState<string | null>(null);

  const handleCreateWebhook = async () => {
    if (!whUrl.trim()) return;
    const evList = whEvents.split(',').map((s) => s.trim()).filter(Boolean);
    await addWebhook(whUrl.trim(), evList.length > 0 ? evList : ['journal_entry.posted']);
    setWhUrl('');
    setWhDialog(false);
  };

  const handlePublicVerify = async (mode: 'entry' | 'bitcoin') => {
    const val = verifyHash.trim() || 'demo-hash';
    const path =
      mode === 'entry'
        ? `/public/v1/verify/${encodeURIComponent(val)}`
        : `/public/v1/bitcoin/proof/${encodeURIComponent(val)}`;
    const res = await executeMnemosineRequest(apiConfig, 'GET', path, undefined, undefined, { includeEntityHeader: false });
    setVerifyOutput(JSON.stringify({ status: res.status, url: res.url, data: res.data, error: res.error }, null, 2));
  };

  return (
    <Stack spacing={3}>
      <Stack direction={{ xs: 'column', md: 'row' }} justifyContent="space-between" alignItems={{ md: 'center' }} spacing={2}>
        <Box>
          <Typography variant="h4">Administración y control interno</Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
            Dominio 09 · Integraciones PAC/SAT, webhooks salientes, sellado criptográfico/Bitcoin y verificación pública (50 endpoints REST).
          </Typography>
        </Box>
        <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
          <KnowledgeLinkButton label="Guía 09" docId="guia-09-administracion-y-control-interno" />
          <DomainCapabilitiesButton domainCode="09" />
        </Stack>
      </Stack>

      <Card>
        <Tabs value={tab} onChange={(_, v) => setTab(v)} variant="scrollable" scrollButtons="auto" sx={{ px: 2, borderBottom: 1, borderColor: 'divider' }}>
          <Tab label={`Integraciones y PAC (${counted(integrations.length, 'integrations')})`} />
          <Tab label={`Webhooks salientes (${counted(webhooks.length, 'webhooks')})`} />
          <Tab label={`Blockchain y Bitcoin (${counted(anchors.length, 'anchors')})`} />
          <Tab label="Verificador /public/v1 y CLI" />
        </Tabs>

        {tab === 0 && (
          <CardContent>
            <Alert severity="info" variant="outlined" sx={{ mb: 2 }}>
              Controla proveedores PAC y conectores SAT mediante <code>/v1/admin/integrations/*</code> y{' '}
              <code>/v1/admin/integrations/pac/preferences/all</code>. Recuerda que Finkok, SW Sapien y Edicom son simulados en sandbox.
            </Alert>
            <TableContainer>
              <Table size="small">
                <TableHead>
                  <TableRow>
                    <TableCell>Proveedor</TableCell>
                    <TableCell>Categoría</TableCell>
                    <TableCell>Prioridad</TableCell>
                    <TableCell>Modo / Estado</TableCell>
                    <TableCell>Nota técnica</TableCell>
                    <TableCell align="right">Prueba</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {integrations.map((it) => (
                    <TableRow key={it.provider} hover>
                      <TableCell className="mono-num" sx={{ fontWeight: 700 }}>{it.provider}</TableCell>
                      <TableCell><Chip label={it.category} size="small" variant="outlined" /></TableCell>
                      <TableCell className="mono-num">#{it.priority}</TableCell>
                      <TableCell>
                        <Stack direction="row" spacing={0.5}>
                          <SoftLabel color={it.mode === 'production' ? 'success' : it.mode === 'sandbox' ? 'warning' : 'default'}>
                            {it.mode}
                          </SoftLabel>
                          <SoftLabel color={it.status === 'healthy' ? 'success' : it.status === 'degraded' ? 'warning' : 'error'}>
                            {it.status}
                          </SoftLabel>
                        </Stack>
                      </TableCell>
                      <TableCell>
                        <Typography variant="caption" display="block">{it.note}</Typography>
                        <Typography variant="caption" color="text.secondary">Última verificación: {it.last_checked}</Typography>
                      </TableCell>
                      <TableCell align="right">
                        <Button size="small" variant="outlined" startIcon={<Play size={13} />} onClick={() => testIntegration(it.provider)}>
                          Probar
                        </Button>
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
            <Stack direction="row" justifyContent="space-between" alignItems="center" sx={{ mb: 2 }}>
              <Typography variant="body2" color="text.secondary">
                Suscripciones a eventos contables con pruebas y reintento de entregas fallidas (<code>/v1/webhooks/*</code>).
              </Typography>
              <Button variant="contained" size="small" startIcon={<Plus size={15} />} onClick={() => setWhDialog(true)}>
                Nuevo webhook
              </Button>
            </Stack>
            <Stack spacing={2}>
              {webhooks.map((wh) => (
                <Card key={wh.id} variant="outlined">
                  <CardContent>
                    <Stack direction={{ xs: 'column', sm: 'row' }} justifyContent="space-between" spacing={1} sx={{ mb: 1.5 }}>
                      <Box>
                        <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap>
                          <Webhook size={15} />
                          <Typography variant="subtitle2" className="mono-num">{wh.url}</Typography>
                          <SoftLabel color={wh.is_active ? 'success' : 'default'}>{wh.is_active ? 'Activo' : 'Inactivo'}</SoftLabel>
                          {wh.last_status && (
                            <SoftLabel color={wh.last_status < 300 ? 'success' : 'error'}>HTTP {wh.last_status}</SoftLabel>
                          )}
                        </Stack>
                        <Stack direction="row" spacing={0.5} sx={{ mt: 0.75 }} flexWrap="wrap" useFlexGap>
                          {wh.events.map((ev) => (
                            <Chip key={ev} label={ev} size="small" variant="outlined" className="mono-num" />
                          ))}
                        </Stack>
                      </Box>
                      <Stack direction="row" spacing={1} alignItems="flex-start">
                        <Button size="small" variant="outlined" startIcon={<Play size={13} />} onClick={() => testWebhook(wh.id)}>
                          Probar
                        </Button>
                        <Button size="small" variant="outlined" color="error" startIcon={<Trash2 size={13} />} onClick={() => deleteWebhook(wh.id)}>
                          Eliminar
                        </Button>
                      </Stack>
                    </Stack>

                    {wh.deliveries.length > 0 && (
                      <Table size="small">
                        <TableHead>
                          <TableRow>
                            <TableCell>Evento</TableCell>
                            <TableCell>Fecha</TableCell>
                            <TableCell>HTTP</TableCell>
                            <TableCell align="right">Latencia</TableCell>
                            <TableCell align="right">Acción</TableCell>
                          </TableRow>
                        </TableHead>
                        <TableBody>
                          {wh.deliveries.map((d) => (
                            <TableRow key={d.id}>
                              <TableCell className="mono-num">{d.event}</TableCell>
                              <TableCell className="mono-num">{d.timestamp}</TableCell>
                              <TableCell><SoftLabel color={d.status < 300 ? 'success' : 'error'}>{d.status}</SoftLabel></TableCell>
                              <TableCell align="right" className="mono-num">{d.latency_ms} ms</TableCell>
                              <TableCell align="right">
                                {d.status >= 400 ? (
                                  <Button size="small" startIcon={<RefreshCw size={12} />} onClick={() => retryWebhookDelivery(wh.id, d.id)}>
                                    Reintentar
                                  </Button>
                                ) : (
                                  <Typography variant="caption" color="text.secondary">Entregado</Typography>
                                )}
                              </TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    )}
                  </CardContent>
                </Card>
              ))}
            </Stack>
          </CardContent>
        )}

        {tab === 2 && (
          <CardContent>
            <Stack direction={{ xs: 'column', sm: 'row' }} justifyContent="space-between" alignItems={{ sm: 'center' }} spacing={1.5} sx={{ mb: 2 }}>
              <Typography variant="body2" color="text.secondary">
                Atestación de raíces Merkle de periodos y anclaje opcional en Bitcoin (<code>/v1/admin/blockchain/*</code>).
              </Typography>
              <Stack direction="row" spacing={1}>
                <Button size="small" variant="outlined" startIcon={<ShieldCheck size={15} />} onClick={commitPeriodBlockchain}>
                  Sellar periodo actual
                </Button>
                <Button size="small" variant="contained" startIcon={<Anchor size={15} />} onClick={anchorBitcoinNow}>
                  Anclar en Bitcoin
                </Button>
              </Stack>
            </Stack>
            <TableContainer>
              <Table size="small">
                <TableHead>
                  <TableRow>
                    <TableCell>Periodo</TableCell>
                    <TableCell>Raíz Merkle</TableCell>
                    <TableCell>Cadena / TXID</TableCell>
                    <TableCell align="right">Pólizas</TableCell>
                    <TableCell>Estado</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {anchors.map((a) => (
                    <TableRow key={a.id} hover>
                      <TableCell sx={{ fontWeight: 600 }}>{a.period_name}</TableCell>
                      <TableCell className="mono-num" sx={{ fontSize: '0.74rem' }}>{a.merkle_root.slice(0, 24)}…</TableCell>
                      <TableCell>
                        <Chip label={a.chain} size="small" variant="outlined" />
                        {a.txid && (
                          <Typography variant="caption" className="mono-num" color="text.secondary" display="block">
                            tx: {a.txid.slice(0, 18)}…
                          </Typography>
                        )}
                      </TableCell>
                      <TableCell align="right" className="mono-num">{a.entries_count}</TableCell>
                      <TableCell>
                        <SoftLabel color={a.status === 'anchored' ? 'success' : 'info'} startIcon={<CheckCircle2 size={12} />}>
                          {a.status}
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
            <Grid container spacing={2.5}>
              <Grid size={{ xs: 12, md: 7 }}>
                <Card variant="outlined">
                  <CardHeader
                    title="Verificación pública (/public/v1)"
                    subheader="Verifica hashes de pólizas o pruebas Bitcoin sin exponer credenciales internas"
                  />
                  <CardContent sx={{ pt: 0 }}>
                    <Stack spacing={1.5}>
                      <TextField
                        size="small"
                        label="Hash de asiento (entryHash) o raíz Merkle"
                        value={verifyHash}
                        onChange={(e) => setVerifyHash(e.target.value)}
                        fullWidth
                        InputProps={{ sx: { fontFamily: '"JetBrains Mono", monospace', fontSize: '0.8rem' } }}
                      />
                      <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
                        <Button size="small" variant="contained" onClick={() => handlePublicVerify('entry')}>
                          GET /public/v1/verify/:hash
                        </Button>
                        <Button size="small" variant="outlined" onClick={() => handlePublicVerify('bitcoin')}>
                          GET /public/v1/bitcoin/proof/:hash
                        </Button>
                      </Stack>
                      {verifyOutput && (
                        <Box sx={{ p: 1.75, borderRadius: '12px', bgcolor: '#1C252E', color: '#F4F6F8', overflowX: 'auto' }}>
                          <pre style={{ margin: 0, fontSize: '0.76rem', fontFamily: '"JetBrains Mono", monospace', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                            {verifyOutput}
                          </pre>
                        </Box>
                      )}
                    </Stack>
                  </CardContent>
                </Card>
              </Grid>

              <Grid size={{ xs: 12, md: 5 }}>
                <Card variant="outlined">
                  <CardHeader
                    title="Control interno por CLI (Dominio 09)"
                    subheader={`Entidad activa: ${activeEntity.name}`}
                  />
                  <CardContent sx={{ pt: 0 }}>
                    <Stack spacing={1}>
                      {[
                        { label: 'Auditoría e integridad del mayor (audit)', cmd: 'audit' },
                        { label: 'Respaldos y restauración (backup)', cmd: 'backup' },
                        { label: 'Gestión de entidades (entity)', cmd: 'entity' },
                        { label: 'Usuarios y roles RBAC (user)', cmd: 'user' },
                        { label: 'Bóveda cifrada e.firma/CSD (vault)', cmd: 'vault' },
                        { label: 'Diagnóstico del entorno (doctor)', cmd: 'doctor' },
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
              </Grid>
            </Grid>
          </CardContent>
        )}
      </Card>

      <Dialog open={whDialog} onClose={() => setWhDialog(false)} maxWidth="sm" fullWidth>
        <DialogTitle>Nueva suscripción Webhook</DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ mt: 1 }}>
            <TextField label="URL destino HTTPS" value={whUrl} onChange={(e) => setWhUrl(e.target.value)} placeholder="https://erp.empresa.mx/webhooks/mnemosine" fullWidth />
            <TextField label="Eventos (separados por coma)" value={whEvents} onChange={(e) => setWhEvents(e.target.value)} fullWidth />
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setWhDialog(false)}>Cancelar</Button>
          <Button variant="contained" onClick={handleCreateWebhook} disabled={!whUrl.trim()}>Registrar</Button>
        </DialogActions>
      </Dialog>
    </Stack>
  );
};
