import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Alert,
  Box,
  Button,
  Card,
  CardContent,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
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
import { Calculator, Plus, Terminal } from 'lucide-react';
import { useApp } from '@/context/AppContext';
import { KnowledgeLinkButton, SoftLabel, formatMoney } from '@/components/SoftLabel';
import { DomainCapabilitiesButton } from '@/components/DomainCapabilitiesDrawer';

export const AssetsInventoryPage: React.FC = () => {
  const navigate = useNavigate();
  const { activeEntity, fixedAssets, addFixedAsset, runMonthlyDepreciation, inventoryItems, counted } = useApp();
  const [tab, setTab] = useState(0);
  const [assetOpen, setAssetOpen] = useState(false);
  const [code, setCode] = useState('AF-2026-09');
  const [name, setName] = useState('');
  const [category, setCategory] = useState('Equipo de Cómputo');
  const [cost, setCost] = useState('84000');
  const [lisrRate, setLisrRate] = useState('30');

  const handleAddAsset = () => {
    const numCost = Number(cost) || 0;
    const rate = Number(lisrRate) || 10;
    if (!name.trim() || numCost <= 0) return;
    addFixedAsset({
      asset_code: code.trim() || `AF-${Date.now()}`,
      name: name.trim(),
      category: category.trim(),
      acquisition_date: new Date().toISOString().slice(0, 10),
      cost: numCost,
      residual_value: 0,
      useful_life_months: 36,
      lisr_rate_pct: rate,
      accumulated_dep_nif: 0,
      accumulated_dep_fiscal: 0,
      monthly_dep_nif: Number((numCost / 36).toFixed(2)),
      monthly_dep_fiscal: Number(((numCost * (rate / 100)) / 12).toFixed(2)),
      status: 'active',
    });
    setName('');
    setAssetOpen(false);
  };

  return (
    <Stack spacing={3}>
      <Stack direction={{ xs: 'column', md: 'row' }} justifyContent="space-between" alignItems={{ md: 'center' }} spacing={2}>
        <Box>
          <Typography variant="h4">Activos fijos e inventario</Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
            Dominio 07 · Control paralelo de depreciación contable (NIF C-6) vs fiscal (LISR) y valuación de inventarios (VNR).
          </Typography>
        </Box>
        <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
          <KnowledgeLinkButton label="Guía 07" docId="guia-07-activos-fijos-e-inventario" />
          <DomainCapabilitiesButton domainCode="07" />
          <Button size="small" variant="contained" startIcon={<Terminal size={15} />} onClick={() => navigate('/herramientas/cli?dominio=07')}>
            28 comandos CLI
          </Button>
        </Stack>
      </Stack>

      <Alert severity="info" variant="outlined">
        <strong>Cobertura de interfaz (commit af4ced9):</strong> el Dominio 07 opera exclusivamente vía <strong>CLI</strong>{' '}
        (28 comandos en 25 fichas, <strong>0 rutas REST</strong>). En Modo Demo puedes registrar activos y simular la póliza
        de depreciación mensual, o abrir directamente los comandos reales <code>asset</code>, <code>depreciation</code> e{' '}
        <code>inventory</code> en el Constructor CLI.
      </Alert>

      <Card>
        <Tabs value={tab} onChange={(_, v) => setTab(v)} sx={{ px: 2, borderBottom: 1, borderColor: 'divider' }}>
          <Tab label={`Activos fijos NIF vs LISR (${counted(fixedAssets.length, 'assets')})`} />
          <Tab label={`Inventario y VNR (${counted(inventoryItems.length, 'inventory')})`} />
        </Tabs>

        {tab === 0 && (
          <CardContent>
            <Stack direction="row" justifyContent="space-between" alignItems="center" flexWrap="wrap" gap={1} sx={{ mb: 2 }}>
              <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
                <Button size="small" variant="contained" startIcon={<Calculator size={14} />} onClick={runMonthlyDepreciation}>
                  Ejecutar depreciación mensual (póliza)
                </Button>
                <Button size="small" variant="outlined" startIcon={<Plus size={14} />} onClick={() => setAssetOpen(true)}>
                  Registrar activo (demo)
                </Button>
              </Stack>
              <Stack direction="row" spacing={0.75} flexWrap="wrap" useFlexGap>
                {['asset create', 'asset book diff', 'depreciation run', 'depreciation post'].map((cmd) => (
                  <Button
                    key={cmd}
                    size="small"
                    variant="outlined"
                    startIcon={<Terminal size={13} />}
                    onClick={() => navigate(`/herramientas/cli?cmd=${encodeURIComponent(cmd)}`)}
                  >
                    {cmd}
                  </Button>
                ))}
              </Stack>
            </Stack>

            <TableContainer>
              <Table size="small">
                <TableHead>
                  <TableRow>
                    <TableCell>Código</TableCell>
                    <TableCell>Activo / Categoría</TableCell>
                    <TableCell>Adquisición</TableCell>
                    <TableCell align="right">MOI (Costo)</TableCell>
                    <TableCell align="right">Dep. mensual NIF</TableCell>
                    <TableCell align="right">Dep. mensual LISR</TableCell>
                    <TableCell align="right">Acumulada NIF</TableCell>
                    <TableCell>Estado</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {fixedAssets.map((a) => (
                    <TableRow key={a.id} hover>
                      <TableCell className="mono-num" sx={{ fontWeight: 600 }}>{a.asset_code}</TableCell>
                      <TableCell>
                        <Typography variant="body2">{a.name}</Typography>
                        <Typography variant="caption" color="text.secondary">{a.category} · LISR {a.lisr_rate_pct}%</Typography>
                      </TableCell>
                      <TableCell className="mono-num">{a.acquisition_date}</TableCell>
                      <TableCell align="right" className="mono-num">{formatMoney(a.cost, activeEntity.currency)}</TableCell>
                      <TableCell align="right" className="mono-num">{formatMoney(a.monthly_dep_nif, activeEntity.currency)}</TableCell>
                      <TableCell align="right" className="mono-num">{formatMoney(a.monthly_dep_fiscal, activeEntity.currency)}</TableCell>
                      <TableCell align="right" className="mono-num">{formatMoney(a.accumulated_dep_nif, activeEntity.currency)}</TableCell>
                      <TableCell>
                        <SoftLabel color={a.status === 'active' ? 'success' : 'default'}>{a.status}</SoftLabel>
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
            <Stack direction="row" spacing={0.75} flexWrap="wrap" useFlexGap sx={{ mb: 2 }}>
              {['inventory item create', 'inventory receipt record', 'inventory valuation show', 'inventory nrv record'].map((cmd) => (
                <Button
                  key={cmd}
                  size="small"
                  variant="outlined"
                  startIcon={<Terminal size={13} />}
                  onClick={() => navigate(`/herramientas/cli?cmd=${encodeURIComponent(cmd)}`)}
                >
                  {cmd}
                </Button>
              ))}
            </Stack>
            <TableContainer>
              <Table size="small">
                <TableHead>
                  <TableRow>
                    <TableCell>SKU</TableCell>
                    <TableCell>Artículo</TableCell>
                    <TableCell>Fórmula</TableCell>
                    <TableCell align="right">Existencia</TableCell>
                    <TableCell align="right">Costo unitario</TableCell>
                    <TableCell align="right">VNR unitario</TableCell>
                    <TableCell align="right">Valor total</TableCell>
                    <TableCell>Evaluación VNR</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {inventoryItems.map((it) => {
                    const needsWriteDown = it.nrv_unit_value < it.unit_cost;
                    return (
                      <TableRow key={it.id} hover>
                        <TableCell className="mono-num" sx={{ fontWeight: 600 }}>{it.sku}</TableCell>
                        <TableCell>
                          <Typography variant="body2">{it.name}</Typography>
                          <Typography variant="caption" color="text.secondary" className="mono-num">Cuenta {it.gl_account}</Typography>
                        </TableCell>
                        <TableCell><Chip label={it.cost_formula} size="small" variant="outlined" /></TableCell>
                        <TableCell align="right" className="mono-num">{it.quantity_on_hand}</TableCell>
                        <TableCell align="right" className="mono-num">{formatMoney(it.unit_cost, activeEntity.currency)}</TableCell>
                        <TableCell align="right" className="mono-num">{formatMoney(it.nrv_unit_value, activeEntity.currency)}</TableCell>
                        <TableCell align="right" className="mono-num" sx={{ fontWeight: 600 }}>{formatMoney(it.total_value, activeEntity.currency)}</TableCell>
                        <TableCell>
                          <SoftLabel color={needsWriteDown ? 'warning' : 'success'}>
                            {needsWriteDown ? 'Ajuste VNR requerido' : 'Sin deterioro'}
                          </SoftLabel>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </TableContainer>
          </CardContent>
        )}
      </Card>

      <Dialog open={assetOpen} onClose={() => setAssetOpen(false)} maxWidth="xs" fullWidth>
        <DialogTitle>Registrar activo fijo (NIF C-6 / LISR)</DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ mt: 1 }}>
            <TextField label="Código de activo" value={code} onChange={(e) => setCode(e.target.value)} fullWidth />
            <TextField label="Descripción" value={name} onChange={(e) => setName(e.target.value)} placeholder="Servidor Dell PowerEdge" fullWidth />
            <TextField label="Categoría" value={category} onChange={(e) => setCategory(e.target.value)} fullWidth />
            <TextField label={`MOI / Costo (${activeEntity.currency})`} type="number" value={cost} onChange={(e) => setCost(e.target.value)} fullWidth />
            <TextField label="Tasa anual LISR (%)" type="number" value={lisrRate} onChange={(e) => setLisrRate(e.target.value)} fullWidth />
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setAssetOpen(false)}>Cancelar</Button>
          <Button variant="contained" onClick={handleAddAsset} disabled={!name.trim()}>Registrar</Button>
        </DialogActions>
      </Dialog>
    </Stack>
  );
};
