import React, { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import {
  Alert,
  Box,
  Button,
  Card,
  CardContent,
  CardHeader,
  Chip,
  CircularProgress,
  Divider,
  Grid2 as Grid,
  List,
  ListItemButton,
  ListItemText,
  MenuItem,
  Stack,
  TextField,
  Typography,
} from '@mui/material';
import { ArrowLeft, Link2, Save, Terminal, Webhook } from 'lucide-react';
import { loadFichaById, resolveWikilinkTarget } from '@/services/kb-service';
import { useApp } from '@/context/AppContext';
import { ObsidianMarkdown } from '@/components/ObsidianMarkdown';
import { SoftLabel } from '@/components/SoftLabel';
import type { FichaFull, ValidationStatus } from '@/types/mnemosyne';

export const KbFichaDetailPage: React.FC = () => {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { validations, setFichaValidation } = useApp();

  const [ficha, setFicha] = useState<FichaFull | null>(null);
  const [loading, setLoading] = useState(true);
  const [status, setStatus] = useState<ValidationStatus>('pendiente-de-validacion');
  const [reviewer, setReviewer] = useState('');
  const [notes, setNotes] = useState('');

  useEffect(() => {
    let active = true;
    setLoading(true);
    if (!id) return;
    loadFichaById(id)
      .then((res) => {
        if (!active) return;
        setFicha(res);
        const existing = validations[id];
        setStatus(existing?.status ?? ((res?.estado as ValidationStatus) || 'pendiente-de-validacion'));
        setReviewer(existing?.reviewer ?? '');
        setNotes(existing?.notes ?? '');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [id, validations]);

  if (loading) {
    return (
      <Stack alignItems="center" py={8}>
        <CircularProgress size={30} />
      </Stack>
    );
  }

  if (!ficha) {
    return (
      <Stack spacing={2}>
        <Alert severity="error">No se encontró la ficha {id}.</Alert>
        <Button startIcon={<ArrowLeft size={16} />} onClick={() => navigate('/conocimiento/fichas')}>
          Volver al listado de fichas
        </Button>
      </Stack>
    );
  }

  const handleSaveValidation = () => {
    setFichaValidation(ficha.id, {
      status,
      reviewer: reviewer.trim(),
      notes: notes.trim(),
      updatedAt: new Date().toISOString(),
    });
  };

  return (
    <Stack spacing={2.5}>
      <Stack direction="row" justifyContent="space-between" alignItems="center" flexWrap="wrap" gap={1}>
        <Button size="small" startIcon={<ArrowLeft size={15} />} onClick={() => navigate(`/conocimiento/fichas?dominio=${ficha.dominioCode}`)}>
          Fichas [{ficha.dominioCode}] {ficha.dominio}
        </Button>
        <Typography variant="caption" color="text.secondary" className="mono-num">
          {ficha.relPath}
        </Typography>
      </Stack>

      <Grid container spacing={2.5}>
        <Grid size={{ xs: 12, lg: 8 }}>
          <Card>
            <CardContent>
              <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap sx={{ mb: 1.5 }}>
                <Chip label={ficha.id} color="primary" size="small" className="mono-num" />
                <Chip label={`[${ficha.dominioCode}] ${ficha.dominio}`} size="small" variant="outlined" />
                <Chip label={ficha.capacidad} size="small" variant="outlined" />
                {ficha.tipo && <Chip label={ficha.tipo} size="small" />}
                <SoftLabel
                  color={status === 'confirmado' ? 'success' : status === 'requiere-cambio' ? 'error' : 'warning'}
                >
                  {status}
                </SoftLabel>
              </Stack>
              <ObsidianMarkdown markdown={ficha.body} />
            </CardContent>
          </Card>
        </Grid>

        <Grid size={{ xs: 12, lg: 4 }}>
          <Stack spacing={2}>
            <Card>
              <CardHeader title="Ejecución en Mnemosyne" subheader="Abre los canales vinculados a esta ficha" />
              <CardContent sx={{ pt: 0 }}>
                <Stack spacing={1.25}>
                  <Typography variant="caption" color="text.secondary" fontWeight={700}>
                    COMANDOS CLI ({ficha.cli_principal.length})
                  </Typography>
                  {ficha.cli_principal.length === 0 ? (
                    <Typography variant="caption" color="text.secondary">Sin comando CLI principal.</Typography>
                  ) : (
                    ficha.cli_principal.map((cmd) => (
                      <Button
                        key={cmd}
                        size="small"
                        variant="outlined"
                        startIcon={<Terminal size={14} />}
                        sx={{ justifyContent: 'flex-start', fontFamily: '"JetBrains Mono", monospace', fontSize: '0.76rem' }}
                        onClick={() => navigate(`/herramientas/cli?cmd=${encodeURIComponent(cmd.replace(/^mnemos[iy]ne\s+/, ''))}`)}
                      >
                        {cmd}
                      </Button>
                    ))
                  )}

                  <Divider sx={{ my: 0.5 }} />

                  <Typography variant="caption" color="text.secondary" fontWeight={700}>
                    ENDPOINTS REST ({ficha.rest.length})
                  </Typography>
                  {ficha.rest.length === 0 ? (
                    <Typography variant="caption" color="text.secondary">Esta tarea opera solo vía CLI.</Typography>
                  ) : (
                    ficha.rest.map((ep) => (
                      <Button
                        key={ep}
                        size="small"
                        variant="outlined"
                        color="secondary"
                        startIcon={<Webhook size={14} />}
                        sx={{ justifyContent: 'flex-start', fontFamily: '"JetBrains Mono", monospace', fontSize: '0.74rem' }}
                        onClick={() => navigate(`/herramientas/api?search=${encodeURIComponent(ep)}`)}
                      >
                        {ep}
                      </Button>
                    ))
                  )}
                </Stack>
              </CardContent>
            </Card>

            <Card>
              <CardHeader title="Validación de negocio" subheader="Se guarda localmente y se exporta a Markdown Obsidian" />
              <CardContent sx={{ pt: 0 }}>
                <Stack spacing={1.5}>
                  <TextField
                    select
                    size="small"
                    label="Estado de validación"
                    value={status}
                    onChange={(e) => setStatus(e.target.value as ValidationStatus)}
                    fullWidth
                  >
                    <MenuItem value="pendiente-de-validacion">Pendiente de validación</MenuItem>
                    <MenuItem value="confirmado">Confirmado por despacho</MenuItem>
                    <MenuItem value="requiere-cambio">Requiere cambio</MenuItem>
                  </TextField>
                  <TextField
                    size="small"
                    label="Responsable"
                    value={reviewer}
                    onChange={(e) => setReviewer(e.target.value)}
                    placeholder="Ej. C.P. Ana Morales"
                    fullWidth
                  />
                  <TextField
                    size="small"
                    multiline
                    minRows={2}
                    label="Observaciones o criterio del despacho"
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    fullWidth
                  />
                  <Button variant="contained" size="small" startIcon={<Save size={15} />} onClick={handleSaveValidation}>
                    Guardar decisión
                  </Button>
                </Stack>
              </CardContent>
            </Card>

            <Card>
              <CardHeader
                title={`Backlinks (${ficha.backlinks.length}) y enlaces (${ficha.links.length})`}
                avatar={<Link2 size={17} />}
              />
              <CardContent sx={{ pt: 0 }}>
                {ficha.backlinks.length > 0 && (
                  <Box sx={{ mb: 1.5 }}>
                    <Typography variant="caption" color="text.secondary" fontWeight={700}>
                      REFERENCIADA DESDE
                    </Typography>
                    <List dense disablePadding>
                      {ficha.backlinks.slice(0, 10).map((bl) => (
                        <ListItemButton
                          key={`${bl.kind}-${bl.id}`}
                          sx={{ px: 0.75, borderRadius: 1 }}
                          onClick={() => navigate(bl.kind === 'ficha' ? `/conocimiento/ficha/${bl.id}` : `/conocimiento/doc/${bl.id}`)}
                        >
                          <ListItemText primary={bl.title} primaryTypographyProps={{ fontSize: '0.8rem' }} />
                        </ListItemButton>
                      ))}
                    </List>
                  </Box>
                )}
                {ficha.links.length > 0 && (
                  <Box>
                    <Typography variant="caption" color="text.secondary" fontWeight={700}>
                      ENLACES SALIENTES
                    </Typography>
                    <Stack direction="row" spacing={0.5} flexWrap="wrap" useFlexGap sx={{ mt: 0.75 }}>
                      {ficha.links.slice(0, 14).map((lnk) => {
                        const resolved = resolveWikilinkTarget(lnk);
                        return (
                          <Chip
                            key={lnk}
                            label={lnk}
                            size="small"
                            variant="outlined"
                            clickable={Boolean(resolved)}
                            onClick={() => resolved && navigate(resolved.route)}
                            sx={{ fontSize: '0.73rem' }}
                          />
                        );
                      })}
                    </Stack>
                  </Box>
                )}
              </CardContent>
            </Card>
          </Stack>
        </Grid>
      </Grid>
    </Stack>
  );
};
