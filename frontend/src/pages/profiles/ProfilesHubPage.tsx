import React from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Box,
  Button,
  Card,
  CardActions,
  CardContent,
  CardHeader,
  Chip,
  Grid2 as Grid,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  Typography,
} from '@mui/material';
import { ArrowRight, Check, KeyRound, Minus } from 'lucide-react';
import { USER_PROFILES, type UserProfileId } from '@/config/profiles';
import { useApp } from '@/context/AppContext';
import { SoftLabel } from '@/components/SoftLabel';

const Mark: React.FC<{ ok: boolean; accent?: boolean }> = ({ ok, accent }) =>
  ok ? <Check size={16} color={accent ? '#FF5630' : '#00A76F'} /> : <Minus size={14} color="#919EAB" />;

export const ProfilesHubPage: React.FC = () => {
  const navigate = useNavigate();
  const { activeProfileId, setActiveProfileId, ruleProposals, ocrDocuments, aiDrafts, counted } = useApp();

  const pendingForApprover = counted(
    ruleProposals.filter((r) => r.status === 'pending_approval').length +
      ocrDocuments.filter((d) => d.status === 'pending_approval').length +
      aiDrafts.filter((a) => a.status === 'pending_review').length,
    'proposals', 'ocr', 'drafts',
  );

  const activate = (id: UserProfileId, route: string) => {
    setActiveProfileId(id);
    navigate(route);
  };

  return (
    <Stack spacing={3}>
      <Box>
        <Typography variant="h4">Perfiles de usuario y segregación de funciones (SoD)</Typography>
        <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
          Cada perfil optimiza el menú lateral, las pantallas y los controles de permiso para su rol exacto dentro del flujo contable de Mnemosine.
        </Typography>
      </Box>

      <Grid container spacing={2.5}>
        {USER_PROFILES.map((p) => {
          const isCurrent = p.id === activeProfileId;
          return (
            <Grid key={p.id} size={{ xs: 12, md: 6, lg: 4 }}>
              <Card
                sx={{
                  height: '100%',
                  display: 'flex',
                  flexDirection: 'column',
                  transition: 'transform 160ms ease, box-shadow 160ms ease',
                  ...(isCurrent && {
                    boxShadow: '0 0 0 2px #00A76F, 0 12px 24px -4px rgba(0, 167, 111, 0.18)',
                  }),
                  '&:hover': {
                    transform: 'translateY(-3px)',
                  },
                }}
              >
                <CardContent sx={{ flex: 1 }}>
                  <Stack direction="row" justifyContent="space-between" alignItems="center" sx={{ mb: 1 }}>
                    <SoftLabel color={p.badgeColor}>{p.numberLabel}</SoftLabel>
                    <Stack direction="row" spacing={0.5}>
                      {p.hasCredentials && p.id !== 'completo' && (
                        <Chip icon={<KeyRound size={12} />} label="Credenciales" size="small" color="error" variant="outlined" />
                      )}
                      {p.readOnly && <Chip label="Solo lectura" size="small" variant="outlined" />}
                      {p.id === 'autorizador' && pendingForApprover !== 0 && (
                        <Chip label={`${pendingForApprover} pend.`} size="small" color="error" />
                      )}
                    </Stack>
                  </Stack>
                  <Typography variant="h6" sx={{ fontSize: '1.02rem', mb: 0.5 }}>{p.title}</Typography>
                  <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>{p.subtitle}</Typography>
                  <Stack spacing={0.6}>
                    {p.highlights.map((h) => (
                      <Typography key={h} variant="caption" color="text.secondary">• {h}</Typography>
                    ))}
                  </Stack>
                </CardContent>
                <CardActions sx={{ px: 2, pb: 2, pt: 0 }}>
                  <Button
                    fullWidth
                    size="small"
                    variant={isCurrent ? 'outlined' : 'contained'}
                    endIcon={<ArrowRight size={14} />}
                    onClick={() => activate(p.id, p.homeRoute)}
                  >
                    {isCurrent ? 'Abrir escritorio activo' : `Entrar como ${p.shortName}`}
                  </Button>
                </CardActions>
              </Card>
            </Grid>
          );
        })}
      </Grid>

      <Card>
        <CardHeader
          title="Matriz de permisos y segregación de funciones (6 perfiles)"
          subheader="El Perfil 4 concentra de forma exclusiva las credenciales y la autorización de las decisiones de los Perfiles 2 y 3"
        />
        <TableContainer>
          <Table size="small">
            <TableHead>
              <TableRow>
                <TableCell>Perfil</TableCell>
                <TableCell align="center">Póliza manual</TableCell>
                <TableCell align="center">Reglas bulk</TableCell>
                <TableCell align="center">PDF / OCR</TableCell>
                <TableCell align="center">Credenciales</TableCell>
                <TableCell align="center">Autorizar 4 ojos</TableCell>
                <TableCell align="center">Solo lectura</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {USER_PROFILES.filter((p) => p.id !== 'completo').map((p) => (
                <TableRow key={p.id} hover>
                  <TableCell>
                    <Typography variant="subtitle2">{p.numberLabel} · {p.shortName}</Typography>
                  </TableCell>
                  <TableCell align="center"><Mark ok={p.canManualEntry} /></TableCell>
                  <TableCell align="center"><Mark ok={p.canEditRules} /></TableCell>
                  <TableCell align="center"><Mark ok={p.canUploadOcr} /></TableCell>
                  <TableCell align="center"><Mark ok={p.hasCredentials} accent /></TableCell>
                  <TableCell align="center"><Mark ok={p.canApprove} accent /></TableCell>
                  <TableCell align="center"><Mark ok={p.readOnly} /></TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </TableContainer>
      </Card>
    </Stack>
  );
};
