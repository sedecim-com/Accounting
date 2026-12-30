import React, { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Alert,
  Box,
  Button,
  Card,
  CardHeader,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Divider,
  Grid2 as Grid,
  MenuItem,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  TextField,
  Typography,
} from '@mui/material';
import { CheckCheck, FileSpreadsheet, Landmark, Sparkles, Terminal, Upload } from 'lucide-react';
import { useApp } from '@/context/AppContext';
import { KnowledgeLinkButton, SoftLabel, StatWidgetCard, formatMoney } from '@/components/SoftLabel';
import { DomainCapabilitiesButton } from '@/components/DomainCapabilitiesDrawer';
import { PeriodFilterBar } from '@/components/PeriodFilterBar';
import { DEFAULT_PERIOD_FILTER, matchesPeriodFilter, type PeriodFilterValue } from '@/utils/period-filter';
import { useRowsGone } from '@/utils/rows-gone';

export const BankingPage: React.FC = () => {
  const navigate = useNavigate();
  const { apiConfig, activeEntity, bankAccounts, bankLines, matchBankLine, autoMatchBankLines, importBankLines, counted } = useApp();
  const [selectedBankAccountId, setSelectedBankAccountId] = useState('');
  const [importOpen, setImportOpen] = useState(false);
  const [periodFilter, setPeriodFilter] = useState<PeriodFilterValue>(DEFAULT_PERIOD_FILTER);
  const [desc, setDesc] = useState('');
  const [refCode, setRefCode] = useState('SPEI-99421');
  const [amount, setAmount] = useState('24500');
  const [lineType, setLineType] = useState<'credit' | 'debit'>('debit');

  useRowsGone(bankAccounts, (was, now) => {
    if (!now && selectedBankAccountId === was.id) setSelectedBankAccountId('');
  });

  const filteredLines = useMemo(
    () => bankLines.filter((l) => matchesPeriodFilter(l.date, periodFilter)),
    [bankLines, periodFilter],
  );
  const matched = filteredLines.filter((l) => l.match_status === 'matched').length;
  const suggested = filteredLines.filter((l) => l.match_status === 'suggested').length;
  const unmatched = filteredLines.filter((l) => l.match_status === 'unmatched').length;

  const handleImport = () => {
    const val = Number(amount);
    if (!desc.trim() || !Number.isFinite(val) || val <= 0) return;
    importBankLines([
      {
        date: new Date().toISOString().slice(0, 10),
        description: desc.trim(),
        reference: refCode.trim() || 'EXT-IMPORT',
        amount: val,
        type: lineType,
        match_status: 'unmatched',
      },
    ]);
    setDesc('');
    setImportOpen(false);
  };

  const handleCsvFile = (file?: File | null) => {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const text = String(reader.result || '');
      const rows = text
        .split(/\r?\n/)
        .map((r) => r.trim())
        .filter(Boolean);
      const parsed = rows
        .slice(rows[0]?.toLowerCase().includes('fecha') || rows[0]?.toLowerCase().includes('date') ? 1 : 0)
        .map((row) => {
          const cols = row.split(',').map((c) => c.trim().replace(/^"|"$/g, ''));
          const amt = parseFloat(cols[3] || cols[2] || '0');
          return {
            date: /^\d{4}-\d{2}-\d{2}$/.test(cols[0] || '') ? cols[0] : new Date().toISOString().slice(0, 10),
            description: cols[1] || 'Movimiento CSV bancario',
            reference: cols[2] || 'CSV-IMPORT',
            amount: Math.abs(Number.isFinite(amt) ? amt : 1000),
            type: (amt < 0 || (cols[4] || '').toLowerCase().includes('deb') ? 'debit' : 'credit') as 'credit' | 'debit',
            match_status: 'unmatched' as const,
          };
        })
        .filter((l) => l.amount > 0);
      if (parsed.length > 0) {
        importBankLines(parsed);
        setImportOpen(false);
      }
    };
    reader.readAsText(file);
  };

  return (
    <Stack spacing={3}>
      <Stack direction={{ xs: 'column', md: 'row' }} justifyContent="space-between" alignItems={{ md: 'center' }} spacing={2}>
        <Box>
          <Typography variant="h4">Bancos y tesorería</Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
            Dominio 02 · Staging de extractos bancarios (CSV/manual), auto-cotejo contra libro mayor y flujo de conciliación.
          </Typography>
        </Box>
        <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
          <KnowledgeLinkButton label="Guía 02" docId="guia-02-bancos-y-tesoreria" />
          <DomainCapabilitiesButton domainCode="02" />
          {apiConfig.mode === 'live' && bankAccounts.length > 0 && (
            <TextField
              select
              size="small"
              label="Cuenta bancaria"
              value={selectedBankAccountId || bankAccounts[0]?.id || ''}
              onChange={(e) => setSelectedBankAccountId(e.target.value)}
              sx={{ minWidth: 210 }}
            >
              {bankAccounts.map((ba) => (
                <MenuItem key={ba.id} value={ba.id}>
                  {ba.code} · {ba.name}
                </MenuItem>
              ))}
            </TextField>
          )}
          <Button
            variant="outlined"
            size="small"
            startIcon={<Sparkles size={15} />}
            disabled={apiConfig.mode === 'demo' && suggested === 0}
            onClick={() => autoMatchBankLines(selectedBankAccountId || bankAccounts[0]?.id)}
          >
            Auto-cotejar ({counted(suggested, 'bankLines')})
          </Button>
          <Button variant="contained" size="small" startIcon={<Upload size={15} />} onClick={() => setImportOpen(true)}>
            Importar CSV / línea
          </Button>
        </Stack>
      </Stack>

      <PeriodFilterBar
        value={periodFilter}
        onChange={setPeriodFilter}
        resultCount={counted(filteredLines.length, 'bankLines')}
        resultLabel="movimientos bancarios"
      />

      <Grid container spacing={2.5}>
        <Grid size={{ xs: 12, sm: 4 }}>
          <StatWidgetCard title="Cotejados" value={counted(matched, 'bankLines')} subtitle="Enlazados con póliza del mayor" color="success" icon={<CheckCheck size={22} />} />
        </Grid>
        <Grid size={{ xs: 12, sm: 4 }}>
          <StatWidgetCard title="Sugeridos" value={counted(suggested, 'bankLines')} subtitle="Listos para confirmación o auto-cotejo" color="warning" icon={<Landmark size={22} />} />
        </Grid>
        <Grid size={{ xs: 12, sm: 4 }}>
          <StatWidgetCard title="Pendientes de cotejo" value={counted(unmatched, 'bankLines')} subtitle="En staging sin tocar contabilidad" color="error" icon={<Upload size={22} />} />
        </Grid>
      </Grid>

      <Alert
        severity="warning"
        variant="outlined"
        action={
          <Button
            size="small"
            startIcon={<Terminal size={14} />}
            onClick={() => navigate('/herramientas/cli?cmd=bank%20reconciliation%20close')}
          >
            Abrir en CLI
          </Button>
        }
      >
        <strong>Nota de cobertura REST (501):</strong> <code>POST /v1/bank-accounts/reconciliations/&#123;id&#125;/complete</code> fue
        retirada en REST y responde <code>501</code>. El cierre definitivo de conciliación se ejecuta vía CLI (
        <code>bank reconciliation close</code> · MNE-FUN-077).
      </Alert>

      <Card>
        <CardHeader
          title="Extracto bancario en staging"
          subheader="Importar líneas no genera pólizas automáticas; primero se cotejan o se turnan a borrador IA"
        />
        <TableContainer>
          <Table size="small">
            <TableHead>
              <TableRow>
                <TableCell>Fecha</TableCell>
                <TableCell>Descripción</TableCell>
                <TableCell>Referencia</TableCell>
                <TableCell align="right">Importe</TableCell>
                <TableCell>Estado</TableCell>
                <TableCell align="right">Acción</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {filteredLines.map((ln) => (
                <TableRow key={ln.id} hover>
                  <TableCell className="mono-num">{ln.date}</TableCell>
                  <TableCell>
                    <Typography variant="body2">{ln.description}</Typography>
                    {ln.matched_entry && (
                      <Typography variant="caption" color="text.secondary" className="mono-num">
                        Vínculo: {ln.matched_entry}
                      </Typography>
                    )}
                  </TableCell>
                  <TableCell className="mono-num">{ln.reference}</TableCell>
                  <TableCell align="right" className="mono-num" sx={{ color: ln.type === 'credit' ? 'success.main' : 'error.main', fontWeight: 600 }}>
                    {ln.type === 'credit' ? '+' : '-'}{formatMoney(ln.amount, activeEntity.currency)}
                  </TableCell>
                  <TableCell>
                    <SoftLabel color={ln.match_status === 'matched' ? 'success' : ln.match_status === 'suggested' ? 'warning' : 'error'}>
                      {ln.match_status === 'matched' ? 'Cotejado' : ln.match_status === 'suggested' ? 'Sugerido' : 'Pendiente'}
                    </SoftLabel>
                  </TableCell>
                  <TableCell align="right">
                    {ln.match_status !== 'matched' ? (
                      <Button
                        size="small"
                        variant={ln.match_status === 'suggested' ? 'contained' : 'outlined'}
                        onClick={() => matchBankLine(ln.id, ln.matched_entry || 'POL-2026-12-001')}
                      >
                        Confirmar cotejo
                      </Button>
                    ) : (
                      <Typography variant="caption" color="text.secondary">Listo</Typography>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </TableContainer>
      </Card>

      <Dialog open={importOpen} onClose={() => setImportOpen(false)} maxWidth="xs" fullWidth>
        <DialogTitle>Importar estado de cuenta al staging</DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ mt: 1 }}>
            <Button component="label" variant="outlined" startIcon={<FileSpreadsheet size={15} />}>
              Subir archivo CSV (fecha,descripcion,ref,monto)
              <input hidden type="file" accept=".csv,text/csv" onChange={(e) => handleCsvFile(e.target.files?.[0])} />
            </Button>
            <Divider>o capturar línea manual</Divider>
            <TextField label="Descripción del extracto" value={desc} onChange={(e) => setDesc(e.target.value)} placeholder="SPEI RECIBIDO CLIENTE ACME" fullWidth />
            <TextField label="Referencia" value={refCode} onChange={(e) => setRefCode(e.target.value)} fullWidth />
            <TextField select label="Tipo" value={lineType} onChange={(e) => setLineType(e.target.value as 'credit' | 'debit')} fullWidth>
              <MenuItem value="credit">Abono (depósito / cobro)</MenuItem>
              <MenuItem value="debit">Cargo (egreso / comisión)</MenuItem>
            </TextField>
            <TextField label={`Importe (${activeEntity.currency})`} type="number" value={amount} onChange={(e) => setAmount(e.target.value)} fullWidth />
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setImportOpen(false)}>Cancelar</Button>
          <Button variant="contained" onClick={handleImport} disabled={!desc.trim()}>Importar línea</Button>
        </DialogActions>
      </Dialog>
    </Stack>
  );
};
