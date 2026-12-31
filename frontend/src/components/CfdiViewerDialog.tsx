import React, { useMemo, useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Divider,
  Grid2 as Grid,
  IconButton,
  Paper,
  Stack,
  Tab,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  Tabs,
  Typography,
} from '@mui/material';
import { Copy, FileCode2, FileDown, Printer, X } from 'lucide-react';
import { SoftLabel, formatMoney } from '@/components/SoftLabel';
import {
  NOT_STATED,
  buildQrMatrix,
  downloadCfdiPdf,
  downloadCfdiXml,
  folioOf,
  type CfdiVisualModel,
} from '@/utils/cfdi-pdf';
import { useApp } from '@/context/AppContext';
import { isAmount, quantityText } from '@/utils/money';

interface CfdiViewerDialogProps {
  model: CfdiVisualModel | null;
  onClose: () => void;
}

export const CfdiViewerDialog: React.FC<CfdiViewerDialogProps> = ({ model, onClose }) => {
  const { notify } = useApp();
  const [tab, setTab] = useState(0);

  const qrGrid = useMemo(() => (model ? buildQrMatrix(model.satVerifyUrl) : []), [model]);

  if (!model) return null;
  const cfdi = ['CFDI', model.version].filter(Boolean).join(' ');

  const handleExportPdf = () => {
    const file = downloadCfdiPdf(model);
    notify(`CFDI exportado a PDF vectorial: ${file}`);
  };

  const handleExportXml = () => {
    const file = downloadCfdiXml(model);
    notify(`XML ${cfdi} descargado: ${file}`);
  };

  return (
    <Dialog open={Boolean(model)} onClose={onClose} maxWidth="md" fullWidth>
      <DialogTitle sx={{ pb: 1 }}>
        <Stack direction="row" justifyContent="space-between" alignItems="center" spacing={1}>
          <Box>
            <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap>
              <Typography variant="h6">Visualizador {cfdi}</Typography>
              <Chip label={model.tipoLabel} size="small" color="primary" />
              <SoftLabel color={model.metodoPago === 'PUE' ? 'success' : 'warning'}>{model.metodoPago || `Método: ${NOT_STATED}`}</SoftLabel>
            </Stack>
            <Typography variant="caption" color="text.secondary" className="mono-num">
              UUID: {model.uuid || NOT_STATED}
            </Typography>
          </Box>
          <IconButton size="small" onClick={onClose} aria-label="Cerrar visualizador CFDI">
            <X size={18} />
          </IconButton>
        </Stack>
      </DialogTitle>

      <Tabs value={tab} onChange={(_, v) => setTab(v)} sx={{ px: 3, borderBottom: 1, borderColor: 'divider' }}>
        <Tab label={`Representación impresa (${cfdi})`} />
        <Tab label={`XML ${cfdi}`} />
      </Tabs>

      <DialogContent dividers>
        {tab === 0 && (
          <Stack spacing={2.25}>
            {/* Official Header Banner */}
            <Box
              sx={{
                p: 2.25,
                borderRadius: '12px',
                background: 'linear-gradient(135deg, #141A21 0%, #1C252E 58%, #007867 100%)',
                color: '#FFFFFF',
              }}
            >
              <Stack direction={{ xs: 'column', sm: 'row' }} justifyContent="space-between" spacing={1}>
                <Box>
                  <Typography variant="subtitle1" fontWeight={700} color="inherit">{model.emisorNombre || NOT_STATED}</Typography>
                  <Typography variant="caption" className="mono-num" sx={{ color: 'rgba(255,255,255,0.88)' }}>
                    RFC Emisor: {model.emisorRfc || NOT_STATED} · Régimen: {model.emisorRegimen}
                  </Typography>
                </Box>
                <Box textAlign={{ sm: 'right' }}>
                  <Typography variant="subtitle2" className="mono-num" color="inherit">
                    Serie / Folio: {folioOf(model) || NOT_STATED}
                  </Typography>
                  <Typography variant="caption" sx={{ color: 'rgba(255,255,255,0.85)' }} display="block">
                    Emisión: {model.fecha || NOT_STATED} · CP {model.lugarExpedicion}
                  </Typography>
                </Box>
              </Stack>
            </Box>

            {/* Emisor / Receptor + Timbre metadata */}
            <Grid container spacing={2}>
              <Grid size={{ xs: 12, md: 6 }}>
                <Paper variant="outlined" sx={{ p: 1.75, height: '100%' }}>
                  <Typography variant="overline" color="primary.main" fontWeight={700}>Receptor</Typography>
                  <Typography variant="subtitle2">{model.receptorNombre}</Typography>
                  <Typography variant="caption" className="mono-num" display="block">RFC: {model.receptorRfc || NOT_STATED}</Typography>
                  <Typography variant="caption" color="text.secondary" display="block">Uso CFDI: {model.receptorUsoCfdi}</Typography>
                </Paper>
              </Grid>
              <Grid size={{ xs: 12, md: 6 }}>
                <Paper variant="outlined" sx={{ p: 1.75, height: '100%' }}>
                  <Typography variant="overline" color="primary.main" fontWeight={700}>Datos fiscales y timbrado</Typography>
                  <Typography variant="caption" className="mono-num" display="block">Timbrado: {model.fechaTimbrado}</Typography>
                  <Typography variant="caption" className="mono-num" display="block">Cert. Emisor: {model.noCertificadoEmisor}</Typography>
                  <Typography variant="caption" className="mono-num" display="block">Cert. SAT: {model.noCertificadoSat}</Typography>
                  <Typography variant="caption" color="text.secondary" display="block">Forma pago: {model.formaPago}</Typography>
                </Paper>
              </Grid>
            </Grid>

            {/* Conceptos Table */}
            <Paper variant="outlined" sx={{ overflow: 'hidden' }}>
              <Table size="small">
                <TableHead>
                  <TableRow>
                    <TableCell>ClaveProdServ</TableCell>
                    <TableCell align="right">Cant.</TableCell>
                    <TableCell>Unidad</TableCell>
                    <TableCell>Descripción</TableCell>
                    <TableCell align="right">Valor unitario</TableCell>
                    <TableCell align="right">Importe</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {model.conceptos.length === 0 && (
                    <TableRow><TableCell colSpan={6}>Conceptos: {NOT_STATED}</TableCell></TableRow>
                  )}
                  {model.conceptos.map((c, idx) => (
                    <TableRow key={idx}>
                      <TableCell className="mono-num">{c.clave_prod_serv || '—'}</TableCell>
                      <TableCell align="right" className="mono-num">{quantityText(c.cantidad, '—')}</TableCell>
                      <TableCell className="mono-num">{c.clave_unidad || '—'}</TableCell>
                      <TableCell>{c.descripcion || '—'}</TableCell>
                      <TableCell align="right" className="mono-num">{formatMoney(c.valor_unitario, model.moneda, true)}</TableCell>
                      <TableCell align="right" className="mono-num" sx={{ fontWeight: 600 }}>{formatMoney(c.importe, model.moneda)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </Paper>

            {/* Totals & Amount in words */}
            <Grid container spacing={2} alignItems="stretch">
              <Grid size={{ xs: 12, md: 7 }}>
                <Paper variant="outlined" sx={{ p: 1.75, height: '100%' }}>
                  <Typography variant="caption" color="text.secondary" fontWeight={700}>IMPORTE CON LETRA</Typography>
                  <Typography variant="body2" fontWeight={700} sx={{ mt: 0.4 }}>{model.totalEnLetra}</Typography>
                  {model.metodoPago && (
                    <Alert severity={model.metodoPago === 'PUE' ? 'success' : 'warning'} variant="outlined" sx={{ mt: 1.25, py: 0.25 }}>
                      {model.metodoPago === 'PUE'
                        ? 'Método PUE: efecto fiscal de IVA sobre flujo inmediato.'
                        : 'Método PPD: el IVA se registra en cuenta puente (1190/2090) hasta recibir/emitir REP.'}
                    </Alert>
                  )}
                </Paper>
              </Grid>
              <Grid size={{ xs: 12, md: 5 }}>
                <Paper variant="outlined" sx={{ p: 1.75, height: '100%' }}>
                  <Stack spacing={0.75}>
                    <Stack direction="row" justifyContent="space-between">
                      <Typography variant="body2" color="text.secondary">Subtotal:</Typography>
                      <Typography variant="body2" className="mono-num">{formatMoney(model.subtotal, model.moneda)}</Typography>
                    </Stack>
                    {model.desglose.map(({ concepto, importe, sinImporte }) => (
                      <Stack key={concepto} direction="row" justifyContent="space-between">
                        <Typography variant="body2" color="text.secondary">{concepto}:</Typography>
                        <Typography variant="body2" className="mono-num">{isAmount(importe) ? formatMoney(importe, model.moneda) : sinImporte}</Typography>
                      </Stack>
                    ))}
                    <Divider />
                    <Stack direction="row" justifyContent="space-between">
                      <Typography variant="subtitle1" fontWeight={700}>Total ({model.moneda || NOT_STATED}):</Typography>
                      <Typography variant="subtitle1" fontWeight={700} className="mono-num" color="primary.main">
                        {formatMoney(model.total, model.moneda)}
                      </Typography>
                    </Stack>
                  </Stack>
                </Paper>
              </Grid>
            </Grid>

            {/* QR SAT + Digital Stamps */}
            <Paper variant="outlined" sx={{ p: 1.75 }}>
              <Grid container spacing={2} alignItems="flex-start">
                <Grid size={{ xs: 12, sm: 3 }} sx={{ textAlign: 'center' }}>
                  <svg
                    viewBox={`0 0 ${qrGrid.length} ${qrGrid.length}`}
                    style={{ width: 112, height: 112, border: '1px solid #d0d5dd', padding: 4, background: '#fff', borderRadius: 6 }}
                  >
                    {qrGrid.map((row, r) =>
                      row.map((on, c) => (on ? <rect key={`${r}-${c}`} x={c} y={r} width={1} height={1} fill="#111" /> : null)),
                    )}
                  </svg>
                  <Typography variant="caption" color="text.secondary" display="block">{model.isSimulated ? 'QR simulado (no válido ante el SAT)' : 'QR ilustrativo: no sirve para verificar ante el SAT'}</Typography>
                </Grid>
                <Grid size={{ xs: 12, sm: 9 }}>
                  <Stack spacing={1}>
                    <Box>
                      <Typography variant="caption" fontWeight={700} color="primary.main">SELLO DIGITAL DEL CFDI</Typography>
                      <Typography variant="caption" className="mono-num" display="block" sx={{ wordBreak: 'break-all', fontSize: '0.68rem' }}>
                        {model.selloCfdi}
                      </Typography>
                    </Box>
                    <Box>
                      <Typography variant="caption" fontWeight={700} color="primary.main">SELLO DIGITAL DEL SAT</Typography>
                      <Typography variant="caption" className="mono-num" display="block" sx={{ wordBreak: 'break-all', fontSize: '0.68rem' }}>
                        {model.selloSat}
                      </Typography>
                    </Box>
                    <Box>
                      <Typography variant="caption" fontWeight={700} color="primary.main">CADENA ORIGINAL TFD SAT</Typography>
                      <Typography variant="caption" className="mono-num" display="block" sx={{ wordBreak: 'break-all', fontSize: '0.68rem' }}>
                        {model.cadenaOriginal}
                      </Typography>
                    </Box>
                  </Stack>
                </Grid>
              </Grid>
            </Paper>
          </Stack>
        )}

        {tab === 1 && (
          <Stack spacing={1.5}>
            <Stack direction="row" spacing={1}>
              <Button
                size="small"
                variant="outlined"
                startIcon={<Copy size={14} />}
                disabled={!model.xmlRaw}
                onClick={() => {
                  navigator.clipboard?.writeText(model.xmlRaw);
                  notify(`XML ${cfdi} copiado al portapapeles.`);
                }}
              >
                Copiar XML
              </Button>
              <Button size="small" variant="outlined" startIcon={<FileCode2 size={14} />} disabled={!model.xmlRaw} onClick={handleExportXml}>
                Descargar .xml
              </Button>
            </Stack>
            <Box sx={{ p: 2, borderRadius: '12px', bgcolor: '#1C252E', color: '#F4F6F8', overflowX: 'auto' }}>
              <pre style={{ margin: 0, fontSize: '0.76rem', fontFamily: '"JetBrains Mono", monospace', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                {model.xmlRaw || 'Sin XML timbrado disponible para este comprobante en modo live.'}
              </pre>
            </Box>
          </Stack>
        )}
      </DialogContent>

      <DialogActions sx={{ px: 3, py: 1.5, flexWrap: 'wrap', gap: 1 }}>
        <Button size="small" variant="outlined" startIcon={<FileCode2 size={15} />} disabled={!model.xmlRaw} onClick={handleExportXml}>
          Descargar XML
        </Button>
        <Button size="small" variant="outlined" startIcon={<Printer size={15} />} onClick={() => window.print()}>
          Imprimir
        </Button>
        <Button size="small" variant="contained" startIcon={<FileDown size={15} />} onClick={handleExportPdf}>
          Exportar CFDI a PDF
        </Button>
      </DialogActions>
    </Dialog>
  );
};
