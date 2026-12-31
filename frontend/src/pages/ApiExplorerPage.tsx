import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  Alert,
  Box,
  Button,
  Card,
  CardContent,
  Checkbox,
  Chip,
  FormControlLabel,
  Grid2 as Grid,
  List,
  ListItemButton,
  MenuItem,
  Stack,
  TextField,
  Typography,
} from '@mui/material';
import { Copy, Play, ShieldAlert } from 'lucide-react';
import { kbIndex, loadOpenApiCatalog } from '@/services/kb-service';
import {
  buildHeaders,
  executeMnemosineRequest,
  generateIdempotencyKey,
  refusalOf,
  type ApiExecutionResult,
} from '@/services/mnemosine-api';
import { useApp } from '@/context/AppContext';
import { MethodBadge, RiskBadge, SoftLabel } from '@/components/SoftLabel';
import type { OpenApiOperation } from '@/types/mnemosine';

const isRefusal = (result: ApiExecutionResult): boolean => result.status === 401 || result.status === 403;

export const ApiExplorerPage: React.FC = () => {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { apiConfig, accessAfter, asking, liveSyncing, notify, reading, syncs } = useApp();

  const [ops, setOps] = useState<OpenApiOperation[]>([]);
  const [query, setQuery] = useState(searchParams.get('search') || '');
  const [domainFilter, setDomainFilter] = useState(searchParams.get('dominio') || 'all');
  const [methodFilter, setMethodFilter] = useState('all');
  const [riskFilter, setRiskFilter] = useState('all');
  const [selectedId, setSelectedId] = useState<string>(searchParams.get('op') || '');

  const [paramValues, setParamValues] = useState<Record<string, string>>({});
  const [bodyText, setBodyText] = useState('');
  const [dryRun, setDryRun] = useState(false);
  const [useIdemp, setUseIdemp] = useState(true);
  const [running, setRunning] = useState(false);
  // An answer belongs to the operation, the entity and the session it was asked with, and to the time before the next
  // sync: after any of them changes it is not shown, whether it was on screen or on its way.
  const [answer, setAnswer] = useState<{ op: string; reading: number; syncs: number; result: ApiExecutionResult } | null>(null);
  /** Whether something was asked with what the form holds. */
  const formSent = useRef(false);

  useEffect(() => {
    loadOpenApiCatalog().then((data) => {
      setOps(data);
      const initialOp = searchParams.get('op');
      if (initialOp && data.some((o) => o.id === initialOp)) {
        setSelectedId(initialOp);
      } else if (data.length > 0 && !selectedId) {
        setSelectedId(data[0].id);
      }
    });
  }, []);

  useEffect(() => {
    const q = searchParams.get('search');
    const dom = searchParams.get('dominio');
    const opParam = searchParams.get('op');
    if (q !== null) setQuery(q);
    if (dom) setDomainFilter(dom);
    if (opParam) setSelectedId(opParam);
  }, [searchParams]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return ops.filter((o) => {
      if (domainFilter !== 'all' && o.dominioCode !== domainFilter) return false;
      if (methodFilter !== 'all' && o.method.toUpperCase() !== methodFilter) return false;
      if (riskFilter === '501' && !o.unimplemented) return false;
      if (riskFilter === 'public' && !o.publicRoute) return false;
      if (riskFilter !== 'all' && riskFilter !== '501' && riskFilter !== 'public' && o.risk !== riskFilter) return false;
      if (!q) return true;
      return (
        o.path.toLowerCase().includes(q) ||
        o.method.toLowerCase().includes(q) ||
        o.summary.toLowerCase().includes(q) ||
        o.tag.toLowerCase().includes(q) ||
        o.key.toLowerCase().includes(q)
      );
    });
  }, [ops, query, domainFilter, methodFilter, riskFilter]);

  const selected = useMemo(
    () => ops.find((o) => o.id === selectedId) ?? filtered[0] ?? null,
    [ops, selectedId, filtered],
  );

  const result = answer && answer.op === selected?.id && answer.reading === reading && answer.syncs === syncs ? answer.result : null;

  /** The ids and the body that were typed leave the form. */
  const clearForm = useCallback(() => {
    formSent.current = false;
    setParamValues({});
    setBodyText(selected?.requestBodyExample ? JSON.stringify(selected.requestBodyExample, null, 2) : '');
  }, [selected]);

  useEffect(() => {
    if (!selected) return;
    clearForm();
    setDryRun(Boolean(selected.requiresDryRun));
    setUseIdemp(Boolean(selected.requiresIdempotency) || selected.method === 'POST');
    setAnswer(null);
  }, [selected?.id]);

  // Nor does the form keep what was typed for another entity or session, what was asked before a sync, or what was
  // refused: a refusal stays only to say why.
  useEffect(clearForm, [reading]);
  useEffect(() => {
    if (formSent.current) clearForm();
  }, [syncs]);
  useEffect(() => {
    if (result && isRefusal(result)) clearForm();
  }, [result]);
  useEffect(() => {
    setAnswer((last) => (last?.reading === reading && last.syncs === syncs ? last : null));
  }, [reading, syncs]);

  const handleRun = async () => {
    if (!selected) return;
    setRunning(true);
    formSent.current = true;
    const show = (shownIn: number, result: ApiExecutionResult) => setAnswer({ op: selected.id, reading: shownIn, syncs, result });
    try {
      let resolvedPath = selected.path;
      const queryParams: Record<string, string> = {};
      const sent: string[] = [];
      for (const p of selected.parameters) {
        const val = paramValues[p.name] || (p.in === 'path' ? 'demo-id' : '');
        sent.push(val);
        if (p.in === 'path') {
          resolvedPath = resolvedPath.replace(`{${p.name}}`, encodeURIComponent(val));
        } else if (p.in === 'query' && val) {
          queryParams[p.name] = val;
        }
      }

      let parsedBody: unknown = undefined;
      if (bodyText.trim() && selected.method !== 'GET' && selected.method !== 'HEAD') {
        try {
          parsedBody = JSON.parse(bodyText);
        } catch {
          show(reading, {
            ok: false,
            status: 0,
            durationMs: 0,
            url: resolvedPath,
            method: selected.method,
            headers: {},
            data: null,
            error: 'JSON inválido en el cuerpo de la petición.',
          });
          setRunning(false);
          return;
        }
      }

      const asked = asking();
      const res = await executeMnemosineRequest(asked.config, selected.method, resolvedPath, parsedBody, queryParams, {
        dryRun,
        idempotencyKey: useIdemp && selected.method !== 'GET' ? generateIdempotencyKey() : undefined,
      });
      const shownIn = accessAfter(asked, resolvedPath, res.status, selected.permissions);
      if (shownIn === null) return;
      show(shownIn, isRefusal(res) ? refusalOf(res, `${apiConfig.baseUrl.replace(/\/$/, '')}${selected.path}`, sent) : res);
    } finally {
      setRunning(false);
    }
  };

  const handleCopyCurl = () => {
    if (!selected) return;
    let resolvedPath = selected.path;
    const qp: string[] = [];
    for (const p of selected.parameters) {
      const val = paramValues[p.name] || (p.in === 'path' ? 'demo-id' : '');
      if (p.in === 'path') resolvedPath = resolvedPath.replace(`{${p.name}}`, encodeURIComponent(val));
      else if (p.in === 'query' && val) qp.push(`${encodeURIComponent(p.name)}=${encodeURIComponent(val)}`);
    }
    const base = (apiConfig.baseUrl || 'http://localhost:3000').replace(/\/$/, '');
    const fullUrl = `${base}${resolvedPath}${qp.length ? `?${qp.join('&')}` : ''}`;
    const hasBody = Boolean(bodyText.trim()) && selected.method !== 'GET' && selected.method !== 'HEAD';
    const headers = buildHeaders(apiConfig, {
      hasBody,
      dryRun,
      idempotencyKey: useIdemp && selected.method !== 'GET' ? generateIdempotencyKey() : undefined,
      includeEntityHeader: !selected.publicRoute,
    });
    const parts = [`curl -X ${selected.method} "${fullUrl}"`];
    for (const [k, v] of Object.entries(headers)) {
      const safeVal = k.toLowerCase() === 'authorization' ? 'Bearer <TU_TOKEN_JWT>' : v;
      parts.push(`  -H "${k}: ${safeVal}"`);
    }
    if (hasBody) parts.push(`  -d '${bodyText.replace(/'/g, "'\\''")}'`);
    navigator.clipboard?.writeText(parts.join(' \\\n'));
    notify('Comando curl copiado al portapapeles (con cabeceras Mnemosine).');
  };

  return (
    <Stack spacing={3}>
      <Box>
        <Typography variant="h4">Explorador API REST (OpenAPI)</Typography>
        <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
          {ops.length} operaciones con extensiones de seguridad (<code>x-riesgo</code>, <code>x-escribe</code>,{' '}
          <code>x-permisos-requeridos</code>) y ejecutor en Modo Demo o API en Vivo.
        </Typography>
      </Box>

      <Card>
        <CardContent>
          <Stack direction={{ xs: 'column', md: 'row' }} spacing={1.5}>
            <TextField
              size="small"
              label="Buscar ruta, método, etiqueta o descripción"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              sx={{ flex: 2 }}
            />
            <TextField select size="small" label="Dominio" value={domainFilter} onChange={(e) => setDomainFilter(e.target.value)} sx={{ minWidth: 195 }}>
              <MenuItem value="all">Todos ({ops.length})</MenuItem>
              {kbIndex.domains.map((d) => (
                <MenuItem key={d.code} value={d.code}>[{d.code}] {d.name} ({d.restCount})</MenuItem>
              ))}
            </TextField>
            <TextField select size="small" label="Método" value={methodFilter} onChange={(e) => setMethodFilter(e.target.value)} sx={{ minWidth: 120 }}>
              <MenuItem value="all">Todos</MenuItem>
              <MenuItem value="GET">GET</MenuItem>
              <MenuItem value="POST">POST</MenuItem>
              <MenuItem value="PATCH">PATCH</MenuItem>
              <MenuItem value="PUT">PUT</MenuItem>
              <MenuItem value="DELETE">DELETE</MenuItem>
            </TextField>
            <TextField select size="small" label="Riesgo / filtro" value={riskFilter} onChange={(e) => setRiskFilter(e.target.value)} sx={{ minWidth: 185 }}>
              <MenuItem value="all">Cualquiera</MenuItem>
              <MenuItem value="lectura">Lectura</MenuItem>
              <MenuItem value="escritura">Escritura</MenuItem>
              <MenuItem value="irreversible">Irreversible</MenuItem>
              <MenuItem value="externo">Externo</MenuItem>
              <MenuItem value="501">Retiradas (501)</MenuItem>
              <MenuItem value="public">Públicas (/public/v1)</MenuItem>
            </TextField>
          </Stack>
        </CardContent>
      </Card>

      <Grid container spacing={2.5}>
        <Grid size={{ xs: 12, lg: 5 }}>
          <Card sx={{ maxHeight: 680, overflow: 'auto' }}>
            <List dense disablePadding>
              {filtered.map((op) => (
                <ListItemButton
                  key={op.id}
                  selected={selected?.id === op.id}
                  onClick={() => setSelectedId(op.id)}
                  sx={{ py: 1, borderBottom: 1, borderColor: 'divider', alignItems: 'flex-start', flexDirection: 'column', gap: 0.4 }}
                >
                  <Stack direction="row" spacing={1} alignItems="center" width="100%">
                    <MethodBadge method={op.method} />
                    <Typography variant="caption" className="mono-num" noWrap sx={{ flex: 1, fontWeight: 600 }}>
                      {op.path}
                    </Typography>
                    {op.unimplemented && <SoftLabel color="error">501</SoftLabel>}
                  </Stack>
                  <Typography variant="caption" color="text.secondary" noWrap sx={{ width: '100%' }}>
                    {op.summary || op.tag}
                  </Typography>
                </ListItemButton>
              ))}
            </List>
          </Card>
        </Grid>

        <Grid size={{ xs: 12, lg: 7 }}>
          {selected && (
            <Card>
              <CardContent>
                <Stack spacing={2}>
                  <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap>
                    <MethodBadge method={selected.method} />
                    <Typography variant="subtitle1" className="mono-num" fontWeight={700}>
                      {selected.path}
                    </Typography>
                  </Stack>

                  <Typography variant="body2">{selected.summary || selected.tag}</Typography>

                  <Stack direction="row" spacing={0.75} flexWrap="wrap" useFlexGap>
                    <RiskBadge risk={selected.risk} />
                    <Chip label={`x-escribe: ${selected.writes || 'ninguno'}`} size="small" variant="outlined" />
                    <Chip label={`Agente IA: ${selected.agentAllowed ? 'Permitido' : 'Solo humano'}`} size="small" variant="outlined" />
                    {selected.requiresIdempotency && <Chip label="Exige Idempotency-Key" size="small" color="warning" variant="outlined" />}
                    {selected.requiresDryRun && <Chip label="Exige X-Dry-Run" size="small" color="info" variant="outlined" />}
                    {selected.requiresLiveGate && <Chip label="Exige compuerta en vivo" size="small" color="error" variant="outlined" />}
                    {selected.publicRoute && <Chip label="/public/v1" size="small" color="secondary" />}
                  </Stack>

                  {selected.permissions && selected.permissions.length > 0 && (
                    <Typography variant="caption" color="text.secondary">
                      <strong>Permisos requeridos:</strong>{' '}
                      {selected.permissions.map((p) => (
                        <code key={p} style={{ marginRight: 6 }}>{p}</code>
                      ))}
                    </Typography>
                  )}

                  {selected.unimplemented && (
                    <Alert severity="error" variant="outlined" icon={<ShieldAlert size={18} />}>
                      <strong>Ruta retirada (HTTP 501):</strong> {selected.unimplementedReason || 'No implementada en REST.'}
                    </Alert>
                  )}

                  {selected.linkedFichas.length > 0 && (
                    <Stack direction="row" spacing={0.75} alignItems="center" flexWrap="wrap" useFlexGap>
                      <Typography variant="caption" color="text.secondary">Fichas Obsidian:</Typography>
                      {selected.linkedFichas.map((fid) => (
                        <Chip key={fid} label={fid} size="small" clickable color="primary" variant="outlined" onClick={() => navigate(`/conocimiento/ficha/${fid}`)} />
                      ))}
                    </Stack>
                  )}

                  {selected.parameters.length > 0 && (
                    <Stack spacing={1.25}>
                      <Typography variant="subtitle2">Parámetros ({selected.parameters.length})</Typography>
                      {selected.parameters.map((p) => (
                        <TextField
                          key={`${p.in}-${p.name}`}
                          size="small"
                          label={`${p.name} (${p.in})${p.required ? ' *' : ''}`}
                          helperText={p.description}
                          value={paramValues[p.name] || ''}
                          onChange={(e) => setParamValues((prev) => ({ ...prev, [p.name]: e.target.value }))}
                          fullWidth
                        />
                      ))}
                    </Stack>
                  )}

                  {selected.method !== 'GET' && selected.method !== 'HEAD' && (
                    <TextField
                      multiline
                      minRows={5}
                      label="Cuerpo JSON (Request Body)"
                      value={bodyText}
                      onChange={(e) => setBodyText(e.target.value)}
                      fullWidth
                      InputProps={{ sx: { fontFamily: '"JetBrains Mono", monospace', fontSize: '0.8rem' } }}
                    />
                  )}

                  <Stack direction="row" spacing={2} alignItems="center" flexWrap="wrap" useFlexGap>
                    <FormControlLabel
                      control={<Checkbox size="small" checked={dryRun} onChange={(e) => setDryRun(e.target.checked)} />}
                      label="X-Dry-Run"
                    />
                    {selected.method !== 'GET' && (
                      <FormControlLabel
                        control={<Checkbox size="small" checked={useIdemp} onChange={(e) => setUseIdemp(e.target.checked)} />}
                        label="Auto Idempotency-Key"
                      />
                    )}
                    <Button
                      variant="outlined"
                      size="small"
                      startIcon={<Copy size={14} />}
                      onClick={handleCopyCurl}
                      sx={{ ml: 'auto !important' }}
                    >
                      Copiar curl
                    </Button>
                    <Button
                      variant="contained"
                      startIcon={<Play size={15} />}
                      disabled={running || liveSyncing}
                      onClick={handleRun}
                    >
                      {apiConfig.mode === 'demo' ? 'Simular petición (Demo)' : 'Ejecutar en API en Vivo'}
                    </Button>
                  </Stack>

                  {result && (
                    <Box sx={{ p: 2, borderRadius: '12px', bgcolor: '#1C252E', color: '#F4F6F8', overflowX: 'auto' }}>
                      <Stack direction="row" spacing={1} alignItems="center" sx={{ mb: 1 }}>
                        <Chip
                          label={`HTTP ${result.status}`}
                          size="small"
                          color={result.ok ? 'success' : 'error'}
                          className="mono-num"
                        />
                        <Typography variant="caption" className="mono-num" sx={{ color: '#B4BEC9' }}>
                          {result.durationMs} ms · {result.url}
                        </Typography>
                      </Stack>
                      <pre style={{ margin: 0, fontSize: '0.78rem', fontFamily: '"JetBrains Mono", monospace', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                        {result.error ? result.error : JSON.stringify(result.data, null, 2)}
                      </pre>
                    </Box>
                  )}
                </Stack>
              </CardContent>
            </Card>
          )}
        </Grid>
      </Grid>
    </Stack>
  );
};
