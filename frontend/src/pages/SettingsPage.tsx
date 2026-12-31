import React, { useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Card,
  CardContent,
  CardHeader,
  Checkbox,
  FormControlLabel,
  Grid2 as Grid,
  MenuItem,
  Stack,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  Typography,
} from '@mui/material';
import { Activity, LogIn, LogOut, RefreshCw, Server } from 'lucide-react';
import { useApp } from '@/context/AppContext';
import { getGatewayLoginUrl, pingMnemosineProbe } from '@/services/mnemosine-api';
import { kbIndex } from '@/services/kb-service';
import { SoftLabel } from '@/components/SoftLabel';

export const SettingsPage: React.FC = () => {
  const { apiConfig, updateApiConfig, liveSyncing, syncFromLiveApi, entities, notify, signOut } = useApp();
  const [probeResult, setProbeResult] = useState<{ server: string; path: string; ok: boolean; status: number; detail: string; ms: number } | null>(null);
  const [probing, setProbing] = useState(false);

  const testProbe = async (path: '/healthz' | '/health' | '/live' | '/ready') => {
    setProbing(true);
    try {
      const res = await pingMnemosineProbe(apiConfig.baseUrl, path);
      setProbeResult({ server: apiConfig.baseUrl, path, ok: res.ok, status: res.status, detail: res.detail, ms: res.durationMs });
      notify(res.ok ? `Sonda ${path} respondió HTTP ${res.status} (${res.durationMs} ms).` : `Sonda ${path} falló: ${res.detail}`, res.ok ? 'success' : 'error');
    } finally {
      setProbing(false);
    }
  };

  const handleGatewayLogout = async () => {
    const res = await signOut();
    notify(
      res.ok ? `Sesión HttpOnly cerrada en el Web Gateway (${res.url}).` : `No se pudo cerrar sesión: ${res.error}`,
      res.ok ? 'success' : 'warning',
    );
  };

  return (
    <Stack spacing={3}>
      <Box>
        <Typography variant="h4">Conexión a Mnemosine API y ajustes</Typography>
        <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
          Alterna entre el Modo Demo Sandbox (datos balanceados en memoria) y una instancia real de <code>sedecim-com/Accounting</code>.
        </Typography>
      </Box>

      <Grid container spacing={2.5}>
        <Grid size={{ xs: 12, lg: 7 }}>
          <Card>
            <CardHeader title="Modo de operación y credenciales de sesión" avatar={<Server size={18} />} />
            <CardContent sx={{ pt: 0 }}>
              <Stack spacing={2.25}>
                <Box>
                  <Typography variant="caption" color="text.secondary" display="block" sx={{ mb: 0.75 }}>
                    MODO ACTIVO
                  </Typography>
                  <ToggleButtonGroup
                    exclusive
                    size="small"
                    color="primary"
                    value={apiConfig.mode}
                    onChange={(_, val) => val && updateApiConfig({ mode: val })}
                  >
                    <ToggleButton value="demo">Modo Demo Sandbox</ToggleButton>
                    <ToggleButton value="live">API en Vivo (/v1)</ToggleButton>
                  </ToggleButtonGroup>
                </Box>

                <TextField
                  size="small"
                  label="Base URL del servidor Mnemosine"
                  value={apiConfig.baseUrl}
                  onChange={(e) => updateApiConfig({ baseUrl: e.target.value })}
                  helperText="En Firebase Hosting déjalo vacío para usar el rewrite automático /v1/** -> Cloud Run; en local usa http://localhost:3000."
                  fullWidth
                />

                <TextField
                  select
                  size="small"
                  label="Entidad activa (cabecera X-Entity-Id)"
                  value={apiConfig.entityId}
                  onChange={(e) => updateApiConfig({ entityId: e.target.value })}
                  fullWidth
                >
                  {entities.map((e) => (
                    <MenuItem key={e.entity_id} value={e.entity_id}>
                      {e.name} ({e.entity_id})
                    </MenuItem>
                  ))}
                </TextField>

                <TextField
                  select
                  size="small"
                  label="Idioma de respuesta (Accept-Language)"
                  value={apiConfig.language}
                  onChange={(e) => updateApiConfig({ language: e.target.value as 'es-MX' | 'en-US' })}
                  fullWidth
                >
                  <MenuItem value="es-MX">es-MX (Español México)</MenuItem>
                  <MenuItem value="en-US">en-US (English US)</MenuItem>
                </TextField>

                <FormControlLabel
                  control={
                    <Checkbox
                      size="small"
                      checked={apiConfig.useGatewayCookie}
                      onChange={(e) => updateApiConfig({ useGatewayCookie: e.target.checked, token: '' })}
                    />
                  }
                  label="Usar sesión por cookie HttpOnly del Web Gateway BFF (recomendado: /auth/login + X-Mnemosine-Request)"
                />

                {apiConfig.useGatewayCookie ? (
                  <Alert severity="info" variant="outlined">
                    El Web Gateway (<code>src/gateway/</code>) mantiene la sesión en cookie <code>HttpOnly; SameSite=Strict</code> sin exponer tokens a JavaScript y habilita lecturas seguras (<code>GET/HEAD</code>) en <code>/v1/**</code>.
                    <Stack direction="row" spacing={1} sx={{ mt: 1 }}>
                      <Button
                        size="small"
                        variant="outlined"
                        startIcon={<LogIn size={14} />}
                        component="a"
                        href={getGatewayLoginUrl(apiConfig.baseUrl)}
                      >
                        Iniciar sesión OIDC (/auth/login)
                      </Button>
                      <Button size="small" variant="text" color="warning" startIcon={<LogOut size={14} />} onClick={handleGatewayLogout}>
                        Cerrar sesión (/auth/logout)
                      </Button>
                    </Stack>
                  </Alert>
                ) : (
                  <TextField
                    size="small"
                    type="password"
                    label="Token Bearer JWT temporal (solo en memoria)"
                    value={apiConfig.token}
                    onChange={(e) => updateApiConfig({ token: e.target.value })}
                    helperText="Por seguridad nunca se guarda en localStorage ni sessionStorage; se borra automáticamente al recargar la página."
                    fullWidth
                  />
                )}

                <Stack direction="row" spacing={1.25} flexWrap="wrap" useFlexGap>
                  <Button variant="contained" startIcon={<RefreshCw size={15} />} disabled={liveSyncing} onClick={syncFromLiveApi}>
                    Sincronizar datos en vivo
                  </Button>
                  <Button variant="outlined" size="small" disabled={probing} onClick={() => testProbe('/healthz')}>Probar /healthz</Button>
                  <Button variant="outlined" size="small" disabled={probing} onClick={() => testProbe('/health')}>Probar /health</Button>
                  <Button variant="outlined" size="small" disabled={probing} onClick={() => testProbe('/live')}>Probar /live</Button>
                  <Button variant="outlined" size="small" disabled={probing} onClick={() => testProbe('/ready')}>Probar /ready</Button>
                </Stack>

                {probeResult?.server === apiConfig.baseUrl && (
                  <Alert severity={probeResult.ok ? 'success' : 'error'} variant="outlined">
                    <strong>{probeResult.path}</strong> · HTTP {probeResult.status} ({probeResult.ms} ms): {probeResult.detail}
                  </Alert>
                )}
              </Stack>
            </CardContent>
          </Card>
        </Grid>

        <Grid size={{ xs: 12, lg: 5 }}>
          <Stack spacing={2}>
            <Card>
              <CardHeader title="Estado de sincronización Obsidian y Repo" avatar={<Activity size={18} />} />
              <CardContent sx={{ pt: 0 }}>
                <Stack spacing={1}>
                  <Typography variant="body2">Repositorio: <code>{kbIndex.repository}</code></Typography>
                  <Typography variant="body2">Commit base: <SoftLabel color="info">{kbIndex.commit.slice(0, 10)}</SoftLabel></Typography>
                  <Typography variant="body2">
                    Catálogos compilados: <strong>{kbIndex.stats.fichas}</strong> fichas, <strong>{kbIndex.stats.docs}</strong> notas,{' '}
                    <strong>{kbIndex.stats.restOps}</strong> ops REST y <strong>{kbIndex.stats.cliCommands}</strong> comandos CLI.
                  </Typography>
                </Stack>
              </CardContent>
            </Card>

            <Card>
              <CardHeader title="Recompilar base de conocimiento" />
              <CardContent sx={{ pt: 0 }}>
                <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>
                  Cuando actualices tu vault de Obsidian o hagas pull de <code>sedecim-com/Accounting</code>, vuelve a
                  generar los catálogos estáticos ejecutando:
                </Typography>
                <Box sx={{ p: 1.75, borderRadius: '12px', bgcolor: '#1C252E', color: '#F4F6F8', fontFamily: '"JetBrains Mono", monospace', fontSize: '0.78rem' }}>
                  python3 scripts/compile_kb.py
                </Box>
              </CardContent>
            </Card>
          </Stack>
        </Grid>
      </Grid>
    </Stack>
  );
};
