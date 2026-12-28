import React, { useEffect, useMemo, useState } from 'react';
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
  Grid2 as Grid,
  List,
  ListItemButton,
  ListItemText,
  Stack,
  Typography,
} from '@mui/material';
import { ArrowLeft, Link2, ListTree } from 'lucide-react';
import { loadDocById, resolveWikilinkTarget } from '@/services/kb-service';
import { ObsidianMarkdown } from '@/components/ObsidianMarkdown';
import type { KbDocFull } from '@/types/mnemosyne';

function slugHeading(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export const KbDocDetailPage: React.FC = () => {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const [doc, setDoc] = useState<KbDocFull | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    setLoading(true);
    if (!id) return;
    loadDocById(id)
      .then((res) => {
        if (active) setDoc(res);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [id]);

  const toc = useMemo(() => {
    if (!doc) return [];
    return doc.body
      .split('\n')
      .filter((line) => /^##\s+/.test(line))
      .map((line) => {
        const label = line.replace(/^##\s+/, '').trim();
        return { label, slug: slugHeading(label) };
      });
  }, [doc]);

  if (loading) {
    return (
      <Stack alignItems="center" py={8}>
        <CircularProgress size={30} />
      </Stack>
    );
  }

  if (!doc) {
    return (
      <Stack spacing={2}>
        <Alert severity="error">No se encontró la nota {id} en el vault compilado.</Alert>
        <Button startIcon={<ArrowLeft size={16} />} onClick={() => navigate('/conocimiento/guias')}>
          Volver a Guías y Referencias
        </Button>
      </Stack>
    );
  }

  return (
    <Stack spacing={2.5}>
      <Stack direction="row" justifyContent="space-between" alignItems="center" flexWrap="wrap" gap={1}>
        <Button size="small" startIcon={<ArrowLeft size={15} />} onClick={() => navigate('/conocimiento/guias')}>
          Guías y referencias
        </Button>
        <Typography variant="caption" color="text.secondary" className="mono-num">
          {doc.relPath}
        </Typography>
      </Stack>

      <Grid container spacing={2.5}>
        <Grid size={{ xs: 12, lg: 8 }}>
          <Card>
            <CardContent>
              <Stack direction="row" spacing={1} sx={{ mb: 1.5 }} flexWrap="wrap" useFlexGap>
                <Chip label={doc.category} size="small" color="primary" />
                {doc.dominioCode && <Chip label={`Dominio ${doc.dominioCode}`} size="small" variant="outlined" className="mono-num" />}
              </Stack>
              <ObsidianMarkdown markdown={doc.body} />
            </CardContent>
          </Card>
        </Grid>

        <Grid size={{ xs: 12, lg: 4 }}>
          <Stack spacing={2} sx={{ position: { lg: 'sticky' }, top: { lg: 82 } }}>
            {toc.length > 0 && (
              <Card>
                <CardHeader title="Índice de secciones" avatar={<ListTree size={17} />} />
                <CardContent sx={{ pt: 0 }}>
                  <List dense disablePadding>
                    {toc.map((h) => (
                      <ListItemButton
                        key={h.slug}
                        sx={{ px: 0.75, borderRadius: 1 }}
                        onClick={() => {
                          const el = document.getElementById(h.slug);
                          if (el) el.scrollIntoView({ behavior: 'smooth' });
                        }}
                      >
                        <ListItemText primary={h.label} primaryTypographyProps={{ fontSize: '0.82rem' }} />
                      </ListItemButton>
                    ))}
                  </List>
                </CardContent>
              </Card>
            )}

            <Card>
              <CardHeader
                title={`Backlinks (${doc.backlinks.length}) y enlaces (${doc.links.length})`}
                avatar={<Link2 size={17} />}
              />
              <CardContent sx={{ pt: 0 }}>
                {doc.backlinks.length > 0 && (
                  <Box sx={{ mb: 1.5 }}>
                    <Typography variant="caption" color="text.secondary" fontWeight={700}>
                      ENLAZADA DESDE
                    </Typography>
                    <List dense disablePadding>
                      {doc.backlinks.slice(0, 12).map((bl) => (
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

                {doc.links.length > 0 && (
                  <Box>
                    <Typography variant="caption" color="text.secondary" fontWeight={700}>
                      NOTAS VINCULADAS
                    </Typography>
                    <Stack direction="row" spacing={0.5} flexWrap="wrap" useFlexGap sx={{ mt: 0.75 }}>
                      {doc.links.slice(0, 18).map((lnk) => {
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
