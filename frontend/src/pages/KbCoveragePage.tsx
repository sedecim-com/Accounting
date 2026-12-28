import React, { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Box,
  Button,
  Card,
  CardContent,
  CardHeader,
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
import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip as ChartTooltip, XAxis, YAxis } from 'recharts';
import { Activity, BookOpen, ShieldAlert, Terminal, Webhook } from 'lucide-react';
import { kbIndex, loadOpenApiCatalog } from '@/services/kb-service';
import { MethodBadge, SoftLabel, StatWidgetCard } from '@/components/SoftLabel';
import type { OpenApiOperation } from '@/types/mnemosyne';

export const KbCoveragePage: React.FC = () => {
  const navigate = useNavigate();
  const [ops, setOps] = useState<OpenApiOperation[]>([]);

  useEffect(() => {
    loadOpenApiCatalog().then(setOps).catch(() => {});
  }, []);

  const withdrawn = useMemo(() => ops.filter((o) => o.unimplemented), [ops]);
  const publicOps = useMemo(() => ops.filter((o) => o.publicRoute), [ops]);

  const chartData = useMemo(
    () =>
      kbIndex.domains.map((d) => ({
        dominio: d.code,
        nombre: d.name,
        fichas: d.fichasCount,
        cli: d.cliCount,
        rest: d.restCount,
      })),
    [],
  );

  return (
    <Stack spacing={3}>
      <Stack direction={{ xs: 'column', md: 'row' }} justifyContent="space-between" alignItems={{ md: 'center' }} spacing={2}>
        <Box>
          <Typography variant="h4">Cobertura del sistema (CLI vs REST)</Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
            Auditoría sincronizada con <code>Cobertura del sistema.md</code> y OpenAPI en commit <code>{kbIndex.commit.slice(0, 7)}</code>.
          </Typography>
        </Box>
        <Button size="small" variant="outlined" startIcon={<BookOpen size={15} />} onClick={() => navigate('/conocimiento/doc/cobertura-del-sistema')}>
          Leer nota completa en Obsidian
        </Button>
      </Stack>

      <Grid container spacing={2}>
        <Grid size={{ xs: 6, md: 3 }}>
          <StatWidgetCard title="Comandos CLI" value={kbIndex.stats.cliCommands} subtitle="Cobertura completa de 10 dominios" color="primary" icon={<Terminal size={20} />} />
        </Grid>
        <Grid size={{ xs: 6, md: 3 }}>
          <StatWidgetCard title="Operaciones REST" value={kbIndex.stats.restOps} subtitle={`${kbIndex.stats.restPaths} rutas OpenAPI`} color="info" icon={<Webhook size={20} />} />
        </Grid>
        <Grid size={{ xs: 6, md: 3 }}>
          <StatWidgetCard title="Rutas 501 retiradas" value={kbIndex.stats.unimplementedRest} subtitle="Explícitas en OpenAPI" color="error" icon={<ShieldAlert size={20} />} />
        </Grid>
        <Grid size={{ xs: 6, md: 3 }}>
          <StatWidgetCard title="Rutas /public/v1" value={kbIndex.stats.publicRest} subtitle="Habilitación condicional" color="secondary" icon={<Activity size={20} />} />
        </Grid>
      </Grid>

      <Card>
        <CardHeader
          title="Distribución por dominio (01 al 10)"
          subheader="El Dominio 07 (Activos fijos e inventario) opera únicamente por CLI (28 comandos, 0 REST)"
        />
        <CardContent sx={{ height: 310 }}>
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={chartData}>
              <CartesianGrid strokeDasharray="3 3" stroke="rgba(145, 158, 171, 0.2)" vertical={false} />
              <XAxis dataKey="dominio" axisLine={false} tickLine={false} />
              <YAxis axisLine={false} tickLine={false} />
              <ChartTooltip
                labelFormatter={(code) => {
                  const found = chartData.find((d) => d.dominio === code);
                  return found ? `[${found.dominio}] ${found.nombre}` : String(code);
                }}
              />
              <Legend />
              <Bar isAnimationActive={false} dataKey="fichas" name="Fichas MNE-FUN" fill="#00A76F" radius={[5, 5, 0, 0]} />
              <Bar isAnimationActive={false} dataKey="cli" name="Comandos CLI" fill="#00B8D9" radius={[5, 5, 0, 0]} />
              <Bar isAnimationActive={false} dataKey="rest" name="Operaciones REST" fill="#FFAB00" radius={[5, 5, 0, 0]} />
            </BarChart>
          </ResponsiveContainer>
        </CardContent>
      </Card>

      <Card>
        <CardHeader
          title={`Rutas REST retiradas que responden 501 (${withdrawn.length})`}
          subheader="Documentadas con transparencia para evitar falsas expectativas operativas"
        />
        <TableContainer>
          <Table size="small">
            <TableHead>
              <TableRow>
                <TableCell>Método</TableCell>
                <TableCell>Ruta</TableCell>
                <TableCell>Motivo / estado</TableCell>
                <TableCell align="right">Inspeccionar</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {withdrawn.map((op) => (
                <TableRow key={op.id} hover>
                  <TableCell><MethodBadge method={op.method} /></TableCell>
                  <TableCell className="mono-num">{op.path}</TableCell>
                  <TableCell>{op.unimplementedReason || op.summary || 'Retirada / no implementada (HTTP 501)'}</TableCell>
                  <TableCell align="right">
                    <Button size="small" onClick={() => navigate(`/herramientas/api?op=${encodeURIComponent(op.id)}`)}>
                      Ver en API
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </TableContainer>
      </Card>

      <Grid container spacing={2.5}>
        <Grid size={{ xs: 12, lg: 7 }}>
          <Card sx={{ height: '100%' }}>
            <CardHeader title={`Rutas públicas condicionales /public/v1 (${publicOps.length})`} />
            <TableContainer>
              <Table size="small">
                <TableHead>
                  <TableRow>
                    <TableCell>Método</TableCell>
                    <TableCell>Ruta</TableCell>
                    <TableCell>Descripción</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {publicOps.map((op) => (
                    <TableRow key={op.id} hover sx={{ cursor: 'pointer' }} onClick={() => navigate(`/herramientas/api?op=${encodeURIComponent(op.id)}`)}>
                      <TableCell><MethodBadge method={op.method} /></TableCell>
                      <TableCell className="mono-num">{op.path}</TableCell>
                      <TableCell>{op.summary || op.tag}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </TableContainer>
          </Card>
        </Grid>

        <Grid size={{ xs: 12, lg: 5 }}>
          <Card sx={{ height: '100%' }}>
            <CardHeader title={`Sondas operativas (${kbIndex.operativas.length})`} />
            <TableContainer>
              <Table size="small">
                <TableHead>
                  <TableRow>
                    <TableCell>Ruta</TableCell>
                    <TableCell>Propósito</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {kbIndex.operativas.map((probe, idx) => (
                    <TableRow key={idx}>
                      <TableCell className="mono-num">
                        <SoftLabel color="info">{probe.metodo || 'GET'}</SoftLabel> {probe.ruta}
                      </TableCell>
                      <TableCell>{probe.proposito}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </TableContainer>
          </Card>
        </Grid>
      </Grid>
    </Stack>
  );
};
