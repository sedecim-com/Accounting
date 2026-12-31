import React, { useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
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
  Pagination,
  Stack,
  TextField,
  Typography,
} from '@mui/material';
import { Copy, Terminal } from 'lucide-react';
import { kbIndex, loadCliCatalog } from '@/services/kb-service';
import { useApp } from '@/context/AppContext';
import { RiskBadge, SoftLabel } from '@/components/SoftLabel';
import type { CliCommandEntry } from '@/types/mnemosine';

export const CliBuilderPage: React.FC = () => {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { activeEntity, notify, reading } = useApp();

  const [commands, setCommands] = useState<CliCommandEntry[]>([]);
  const [query, setQuery] = useState(searchParams.get('cmd') || '');
  const [domain, setDomain] = useState(searchParams.get('dominio') || 'all');
  const [riskFilter, setRiskFilter] = useState('all');
  const [selectedPath, setSelectedPath] = useState('');
  const [page, setPage] = useState(1);

  const [argValues, setArgValues] = useState<Record<string, string>>({});
  const [optValues, setOptValues] = useState<Record<string, string>>({});
  const [asJson, setAsJson] = useState(true);
  const [dryRun, setDryRun] = useState(false);

  useEffect(() => {
    loadCliCatalog().then((data) => {
      setCommands(data);
      const qCmd = searchParams.get('cmd')?.toLowerCase();
      const match = qCmd ? data.find((c) => c.path.toLowerCase().includes(qCmd)) : data[0];
      if (match) setSelectedPath(match.path);
    });
  }, []);

  useEffect(() => {
    const cmdParam = searchParams.get('cmd');
    const domParam = searchParams.get('dominio');
    if (domParam) {
      setDomain(domParam);
      setPage(1);
    }
    if (cmdParam !== null) {
      setQuery(cmdParam);
      setPage(1);
      const match = commands.find((c) => c.path.toLowerCase().includes(cmdParam.toLowerCase()));
      if (match) setSelectedPath(match.path);
    }
  }, [searchParams, commands]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return commands.filter((c) => {
      if (domain !== 'all' && c.dominioCode !== domain) return false;
      if (riskFilter !== 'all' && c.risk !== riskFilter) return false;
      if (!q) return true;
      return (
        c.path.toLowerCase().includes(q) ||
        c.description.toLowerCase().includes(q) ||
        c.aliases.some((a) => a.toLowerCase().includes(q))
      );
    });
  }, [commands, query, domain, riskFilter]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / 40));
  const safePage = Math.min(page, totalPages);
  const pageItems = filtered.slice((safePage - 1) * 40, safePage * 40);

  const selected = useMemo(
    () => commands.find((c) => c.path === selectedPath) ?? pageItems[0] ?? filtered[0] ?? null,
    [commands, selectedPath, pageItems, filtered],
  );

  // What was typed for another command, or for another entity or session, does not stay (MNE-001-1440).
  useEffect(() => {
    setArgValues({});
    setOptValues({});
  }, [selected?.path, reading]);

  const builtCommand = useMemo(() => {
    if (!selected) return '';
    const parts = [`npm run mnemosine -- ${selected.path}`];
    for (const arg of selected.arguments) {
      const val = argValues[arg.name]?.trim();
      if (val) parts.push(val.includes(' ') ? `"${val}"` : val);
      else if (arg.required) parts.push(`<${arg.name}>`);
    }
    for (const opt of selected.options) {
      const val = optValues[opt.name]?.trim();
      if (val) {
        const longFlag = opt.flags.split(/[\s,]+/).find((t) => t.startsWith('--')) || `--${opt.name}`;
        parts.push(`${longFlag} ${val.includes(' ') ? `"${val}"` : val}`);
      }
    }
    parts.push(`--entity ${activeEntity.entity_id}`);
    if (dryRun) parts.push('--dry-run');
    if (asJson) parts.push('--json');
    return parts.join(' ');
  }, [selected, argValues, optValues, activeEntity.entity_id, dryRun, asJson]);

  return (
    <Stack spacing={3}>
      <Box>
        <Typography variant="h4">Constructor CLI de Mnemosine</Typography>
        <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
          {commands.length} comandos oficiales con descripciones en español, nivel de riesgo y constructor interactivo de argumentos.
        </Typography>
      </Box>

      <Card>
        <CardContent>
          <Stack direction={{ xs: 'column', md: 'row' }} spacing={1.5}>
            <TextField
              size="small"
              label="Buscar comando, alias o descripción"
              value={query}
              onChange={(e) => { setQuery(e.target.value); setPage(1); }}
              sx={{ flex: 2 }}
            />
            <TextField select size="small" label="Dominio" value={domain} onChange={(e) => { setDomain(e.target.value); setPage(1); }} sx={{ minWidth: 220 }}>
              <MenuItem value="all">Todos los dominios ({commands.length})</MenuItem>
              {kbIndex.domains.map((d) => (
                <MenuItem key={d.code} value={d.code}>[{d.code}] {d.name} ({d.cliCount})</MenuItem>
              ))}
            </TextField>
            <TextField select size="small" label="Riesgo" value={riskFilter} onChange={(e) => { setRiskFilter(e.target.value); setPage(1); }} sx={{ minWidth: 160 }}>
              <MenuItem value="all">Cualquiera</MenuItem>
              <MenuItem value="lectura">Lectura</MenuItem>
              <MenuItem value="escritura">Escritura</MenuItem>
              <MenuItem value="irreversible">Irreversible</MenuItem>
              <MenuItem value="externo">Externo</MenuItem>
            </TextField>
          </Stack>
        </CardContent>
      </Card>

      <Grid container spacing={2.5}>
        <Grid size={{ xs: 12, lg: 5 }}>
          <Card sx={{ display: 'flex', flexDirection: 'column', maxHeight: 680 }}>
            <Box sx={{ flex: 1, overflow: 'auto' }}>
              <List dense disablePadding>
                {pageItems.map((cmd) => (
                  <ListItemButton
                    key={cmd.path}
                    selected={selected?.path === cmd.path}
                    onClick={() => setSelectedPath(cmd.path)}
                    sx={{ py: 1, borderBottom: 1, borderColor: 'divider', flexDirection: 'column', alignItems: 'flex-start', gap: 0.35 }}
                  >
                    <Stack direction="row" spacing={1} alignItems="center" width="100%">
                      <Terminal size={14} />
                      <Typography variant="caption" className="mono-num" fontWeight={700} noWrap sx={{ flex: 1 }}>
                        {cmd.path}
                      </Typography>
                      <RiskBadge risk={cmd.risk} />
                    </Stack>
                    <Typography variant="caption" color="text.secondary" noWrap sx={{ width: '100%' }}>
                      {cmd.description || `Dominio ${cmd.dominioCode}`}
                    </Typography>
                  </ListItemButton>
                ))}
              </List>
            </Box>
            <Stack direction="row" justifyContent="space-between" alignItems="center" sx={{ px: 1.5, py: 1, borderTop: 1, borderColor: 'divider' }}>
              <Typography variant="caption" color="text.secondary" className="mono-num">
                {filtered.length} cmds · pág. {safePage}/{totalPages}
              </Typography>
              <Pagination size="small" color="primary" count={totalPages} page={safePage} onChange={(_, p) => setPage(p)} />
            </Stack>
          </Card>
        </Grid>

        <Grid size={{ xs: 12, lg: 7 }}>
          {selected && (
            <Card>
              <CardContent>
                <Stack spacing={2}>
                  <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap>
                    <Typography variant="h6" className="mono-num">mnemosine {selected.path}</Typography>
                    <RiskBadge risk={selected.risk} />
                    <SoftLabel color={selected.agent ? 'success' : 'default'}>
                      {selected.agent ? 'Agente IA permitido' : 'Solo operador humano'}
                    </SoftLabel>
                    {selected.draft_only && <SoftLabel color="warning">Solo borrador</SoftLabel>}
                  </Stack>

                  <Typography variant="body2">{selected.description || 'Comando operativo del CLI de Mnemosine.'}</Typography>

                  {selected.aliases.length > 0 && (
                    <Typography variant="caption" color="text.secondary">
                      <strong>Alias:</strong> {selected.aliases.join(', ')}
                    </Typography>
                  )}

                  {selected.linkedFichas.length > 0 && (
                    <Stack direction="row" spacing={0.75} alignItems="center" flexWrap="wrap" useFlexGap>
                      <Typography variant="caption" color="text.secondary">Fichas Obsidian:</Typography>
                      {selected.linkedFichas.map((fid) => (
                        <Chip key={fid} label={fid} size="small" clickable color="primary" variant="outlined" onClick={() => navigate(`/conocimiento/ficha/${fid}`)} />
                      ))}
                    </Stack>
                  )}

                  {selected.arguments.length > 0 && (
                    <Stack spacing={1.25}>
                      <Typography variant="subtitle2">Argumentos posicionales</Typography>
                      {selected.arguments.map((arg) => (
                        <TextField
                          key={arg.name}
                          size="small"
                          label={`${arg.name}${arg.required ? ' *' : ''}`}
                          value={argValues[arg.name] || ''}
                          onChange={(e) => setArgValues((prev) => ({ ...prev, [arg.name]: e.target.value }))}
                          fullWidth
                        />
                      ))}
                    </Stack>
                  )}

                  {selected.options.length > 0 && (
                    <Stack spacing={1.25}>
                      <Typography variant="subtitle2">Opciones y banderas ({selected.options.length})</Typography>
                      {selected.options.map((opt) => (
                        <TextField
                          key={opt.name}
                          size="small"
                          label={`${opt.flags}${opt.required ? ' *' : ''}`}
                          value={optValues[opt.name] || ''}
                          onChange={(e) => setOptValues((prev) => ({ ...prev, [opt.name]: e.target.value }))}
                          fullWidth
                        />
                      ))}
                    </Stack>
                  )}

                  <Stack direction="row" spacing={2}>
                    <FormControlLabel control={<Checkbox size="small" checked={asJson} onChange={(e) => setAsJson(e.target.checked)} />} label="Salida --json" />
                    <FormControlLabel control={<Checkbox size="small" checked={dryRun} onChange={(e) => setDryRun(e.target.checked)} />} label="Marcha seca --dry-run" />
                  </Stack>

                  <Box sx={{ p: 2, borderRadius: '12px', bgcolor: '#1C252E', color: '#F4F6F8' }}>
                    <Stack direction="row" justifyContent="space-between" alignItems="center" sx={{ mb: 1 }}>
                      <Typography variant="caption" sx={{ color: '#9BA6B2' }}>Comando listo para terminal</Typography>
                      <Button
                        size="small"
                        variant="outlined"
                        sx={{ color: '#EEF2F6', borderColor: 'rgba(255,255,255,0.28)' }}
                        startIcon={<Copy size={14} />}
                        onClick={() => {
                          navigator.clipboard?.writeText(builtCommand);
                          notify('Comando CLI copiado al portapapeles.');
                        }}
                      >
                        Copiar
                      </Button>
                    </Stack>
                    <Typography className="mono-num" sx={{ fontSize: '0.83rem', wordBreak: 'break-all' }}>
                      {builtCommand}
                    </Typography>
                  </Box>
                </Stack>
              </CardContent>
            </Card>
          )}
        </Grid>
      </Grid>
    </Stack>
  );
};
