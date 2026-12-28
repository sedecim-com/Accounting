import React, { useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  Box,
  Card,
  CardActionArea,
  CardContent,
  Chip,
  Grid2 as Grid,
  MenuItem,
  Pagination,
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
import { kbIndex, loadPoliciesCatalog } from '@/services/kb-service';
import type { KbDocIndexEntry, PolicyCatalogEntry } from '@/types/mnemosyne';

const renderInlineCode = (text: string) =>
  text.split(/(`[^`]+`)/g).map((part, i) =>
    part.startsWith('`') && part.endsWith('`') ? (
      <code key={i} style={{ fontSize: '0.76rem', fontFamily: '"JetBrains Mono", monospace' }}>
        {part.slice(1, -1)}
      </code>
    ) : (
      <React.Fragment key={i}>{part}</React.Fragment>
    ),
  );

export const KbDocsPage: React.FC = () => {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const [tab, setTab] = useState(searchParams.get('tab') === 'politicas' ? 3 : 0);
  const [policies, setPolicies] = useState<PolicyCatalogEntry[]>([]);
  const [policyQuery, setPolicyQuery] = useState(searchParams.get('q') || '');
  const [policyCat, setPolicyCat] = useState('all');
  const [policyPage, setPolicyPage] = useState(1);

  useEffect(() => {
    if (searchParams.get('tab') === 'politicas') setTab(3);
    const qParam = searchParams.get('q');
    if (qParam) {
      setPolicyQuery(qParam);
      setPolicyPage(1);
    }
  }, [searchParams]);

  useEffect(() => {
    loadPoliciesCatalog().then(setPolicies).catch(() => {});
  }, []);

  const guides = useMemo(
    () => kbIndex.docs.filter((d) => d.category === 'guia' || d.category === 'inicio' || d.category === 'mapa'),
    [],
  );
  const inventories = useMemo(() => kbIndex.docs.filter((d) => d.category === 'inventario'), []);
  const references = useMemo(
    () =>
      kbIndex.docs.filter(
        (d) => d.category === 'referencia' || d.category === 'catalogo' || d.category === 'cobertura' || d.category === 'validacion' || d.category === 'otros',
      ),
    [],
  );

  const policyCategories = useMemo(
    () => Array.from(new Set(policies.map((p) => p.category).filter(Boolean))).sort(),
    [policies],
  );

  const filteredPolicies = useMemo(() => {
    const q = policyQuery.trim().toLowerCase();
    return policies.filter((p) => {
      if (policyCat !== 'all' && p.category !== policyCat) return false;
      if (!q) return true;
      return (
        p.key.toLowerCase().includes(q) ||
        p.question.toLowerCase().includes(q) ||
        p.impact.toLowerCase().includes(q) ||
        p.category.toLowerCase().includes(q)
      );
    });
  }, [policies, policyQuery, policyCat]);

  const renderDocGrid = (items: KbDocIndexEntry[]) => (
    <Grid container spacing={2}>
      {items.map((doc) => (
        <Grid key={doc.id} size={{ xs: 12, md: 6 }}>
          <Card variant="outlined" sx={{ height: '100%' }}>
            <CardActionArea sx={{ height: '100%', alignItems: 'flex-start' }} onClick={() => navigate(`/conocimiento/doc/${doc.id}`)}>
              <CardContent>
                <Stack direction="row" spacing={1} alignItems="center" sx={{ mb: 0.75 }}>
                  <Chip label={doc.category} size="small" color="primary" variant="outlined" />
                  {doc.dominioCode && <Chip label={`Dominio ${doc.dominioCode}`} size="small" className="mono-num" />}
                  <Typography variant="caption" color="text.secondary" sx={{ ml: 'auto !important' }}>
                    {doc.links.length} enlaces · {doc.backlinks.length} backlinks
                  </Typography>
                </Stack>
                <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>{doc.title}</Typography>
                <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
                  {doc.excerpt}
                </Typography>
              </CardContent>
            </CardActionArea>
          </Card>
        </Grid>
      ))}
    </Grid>
  );

  return (
    <Stack spacing={3}>
      <Box>
        <Typography variant="h4">Guías, inventarios, referencias y políticas</Typography>
        <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
          {kbIndex.stats.docs} documentos del vault Obsidian Mnemosyne y {policies.length || kbIndex.stats.policies || 153} políticas configurables del sistema.
        </Typography>
      </Box>

      <Card>
        <Tabs value={tab} onChange={(_, v) => setTab(v)} variant="scrollable" scrollButtons="auto" sx={{ px: 2, borderBottom: 1, borderColor: 'divider' }}>
          <Tab label={`Guías de operación (${guides.length})`} />
          <Tab label={`Inventarios (${inventories.length})`} />
          <Tab label={`Referencias y catálogos (${references.length})`} />
          <Tab label={`Políticas configurables (${policies.length || 153})`} />
        </Tabs>

        <CardContent>
          {tab === 0 && renderDocGrid(guides)}
          {tab === 1 && renderDocGrid(inventories)}
          {tab === 2 && renderDocGrid(references)}
          {tab === 3 && (
            <Stack spacing={2}>
              <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5}>
                <TextField
                  size="small"
                  label="Buscar clave, pregunta o impacto"
                  value={policyQuery}
                  onChange={(e) => {
                    setPolicyQuery(e.target.value);
                    setPolicyPage(1);
                  }}
                  sx={{ flex: 2 }}
                />
                <TextField
                  select
                  size="small"
                  label="Categoría"
                  value={policyCat}
                  onChange={(e) => {
                    setPolicyCat(e.target.value);
                    setPolicyPage(1);
                  }}
                  sx={{ minWidth: 230 }}
                >
                  <MenuItem value="all">Todas las categorías ({policyCategories.length})</MenuItem>
                  {policyCategories.map((c) => (
                    <MenuItem key={c} value={c}>{c}</MenuItem>
                  ))}
                </TextField>
              </Stack>

              <TableContainer>
                <Table size="small" sx={{ tableLayout: 'fixed', width: '100%' }}>
                  <TableHead>
                    <TableRow>
                      <TableCell sx={{ width: '21%' }}>Clave / Categoría</TableCell>
                      <TableCell sx={{ width: '32%' }}>Pregunta de configuración</TableCell>
                      <TableCell sx={{ width: '13%' }}>Por defecto</TableCell>
                      <TableCell sx={{ width: '18%' }}>Opciones</TableCell>
                      <TableCell sx={{ width: '16%' }}>Alcance</TableCell>
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {filteredPolicies.slice((policyPage - 1) * 25, policyPage * 25).map((p) => (
                      <TableRow key={p.key} hover>
                        <TableCell sx={{ wordBreak: 'break-word' }}>
                          <Typography variant="caption" className="mono-num" fontWeight={700} display="block">{p.key}</Typography>
                          <Typography variant="caption" color="text.secondary">{p.category}</Typography>
                        </TableCell>
                        <TableCell sx={{ wordBreak: 'break-word' }}>
                          <Typography variant="body2">{renderInlineCode(p.question)}</Typography>
                          {p.impact && <Typography variant="caption" color="text.secondary">{renderInlineCode(p.impact)}</Typography>}
                        </TableCell>
                        <TableCell className="mono-num" sx={{ wordBreak: 'break-word' }}>{p.defaultValue || '—'}</TableCell>
                        <TableCell>
                          <Stack direction="row" spacing={0.5} flexWrap="wrap" useFlexGap>
                            {p.options.slice(0, 4).map((o) => (
                              <Chip key={o} label={o} size="small" variant="outlined" sx={{ fontSize: '0.7rem', maxWidth: '100%' }} />
                            ))}
                          </Stack>
                        </TableCell>
                        <TableCell>
                          <Chip
                            label={p.scope || 'entidad'}
                            size="small"
                            sx={{ height: 'auto', '& .MuiChip-label': { whiteSpace: 'normal', py: 0.35, lineHeight: 1.3 } }}
                          />
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </TableContainer>
              <Stack direction="row" justifyContent="space-between" alignItems="center">
                <Typography variant="caption" color="text.secondary">
                  Mostrando {filteredPolicies.length === 0 ? 0 : (policyPage - 1) * 25 + 1}–{Math.min(policyPage * 25, filteredPolicies.length)} de {filteredPolicies.length} políticas
                </Typography>
                <Pagination
                  size="small"
                  color="primary"
                  count={Math.max(1, Math.ceil(filteredPolicies.length / 25))}
                  page={Math.min(policyPage, Math.max(1, Math.ceil(filteredPolicies.length / 25)))}
                  onChange={(_, p) => setPolicyPage(p)}
                />
              </Stack>
            </Stack>
          )}
        </CardContent>
      </Card>
    </Stack>
  );
};
