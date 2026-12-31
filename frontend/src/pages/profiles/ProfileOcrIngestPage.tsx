import React, { useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Card,
  CardContent,
  CardHeader,
  Chip,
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
import { FileSearch, FileUp, Lock, ScanText, Send } from 'lucide-react';
import { useApp } from '@/context/AppContext';
import { SoftLabel, StatWidgetCard, formatMoney } from '@/components/SoftLabel';
import type { OcrDocumentItem } from '@/types/mnemosine';
import { activeOf } from '@/utils/states';

const KIND_LABELS: Record<OcrDocumentItem['doc_kind'], string> = {
  estado_cuenta_pdf: 'Estado de cuenta PDF',
  factura_extranjera: 'Factura extranjera (sin XML)',
  comprobante_gasto: 'Ticket / comprobante gasto',
  otro_documento: 'Otro documento PDF/imagen',
};

export const ProfileOcrIngestPage: React.FC = () => {
  const { activeEntity, ocrDocuments, uploadOcrDocument, submitOcrForApproval, xmlRules, counted } = useApp();
  const [docKind, setDocKind] = useState<OcrDocumentItem['doc_kind']>('estado_cuenta_pdf');
  const [manualVendor, setManualVendor] = useState('');
  const [manualAmount, setManualAmount] = useState('14800');

  const matchRule = (filename: string, vendor: string) => {
    const hay = `${filename} ${vendor}`.toLowerCase();
    const hit = activeOf(xmlRules).find((r) => {
      const k = (r.match_rfc || r.match_keyword || r.name).toLowerCase();
      return k.split(/[|\s]+/).some((tok) => tok.length >= 3 && hay.includes(tok));
    });
    if (hit) {
      const parts = hit.target_account.split('·').map((s) => s.trim());
      return {
        ruleName: hit.name,
        code: parts[0] || '6015-01',
        name: parts[1] || hit.target_account,
      };
    }
    return {
      ruleName: 'Clasificación base Perfil 2',
      code: '6015-01',
      name: 'Servicios Tecnológicos y Nube',
    };
  };

  const processFile = (filename: string, kind: OcrDocumentItem['doc_kind'], vendorHint?: string, amountHint?: number) => {
    const vendor = vendorHint || manualVendor.trim() || filename.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ');
    const amt = amountHint ?? (Number(manualAmount) || 12500);
    const matched = matchRule(filename, vendor);
    uploadOcrDocument({
      filename,
      doc_kind: kind,
      pages: kind === 'estado_cuenta_pdf' ? 5 : 1,
      ocr_confidence: kind === 'estado_cuenta_pdf' ? 0.95 : 0.92,
      extracted_date: new Date().toISOString().slice(0, 10),
      extracted_vendor_or_bank: vendor,
      extracted_reference: `OCR-${String(Date.now()).slice(-6)}`,
      extracted_amount: amt,
      currency: activeEntity.currency,
      matched_rule_name: matched.ruleName,
      suggested_account_code: matched.code,
      suggested_account_name: matched.name,
      extracted_lines_count: kind === 'estado_cuenta_pdf' ? 12 : 2,
      status: 'ocr_ready',
    });
  };

  const handleFileInput = (files: FileList | null) => {
    if (!files || files.length === 0) return;
    Array.from(files).forEach((f) => processFile(f.name, docKind));
  };

  const readyCount = ocrDocuments.filter((d) => d.status === 'ocr_ready').length;
  const pendingApproval = ocrDocuments.filter((d) => d.status === 'pending_approval').length;
  const approvedCount = ocrDocuments.filter((d) => d.status === 'approved').length;

  return (
    <Stack spacing={3}>
      <Stack direction={{ xs: 'column', md: 'row' }} justifyContent="space-between" alignItems={{ md: 'center' }} spacing={2}>
        <Box>
          <Stack direction="row" spacing={1} alignItems="center">
            <SoftLabel color="warning">Perfil 3 · Operativo</SoftLabel>
            <Typography variant="h4">Ingesta PDF, estados de cuenta y lectura OCR</Typography>
          </Stack>
          <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
            Carga estados de cuenta bancarios en PDF y documentos no automáticos; el motor OCR extrae los datos, aplica las reglas del Perfil 2 y turna al Perfil 4.
          </Typography>
        </Box>
        <Chip icon={<Lock size={13} />} label="No contabiliza solo · Turna a Perfil 4" size="small" variant="outlined" />
      </Stack>

      <Grid container spacing={2}>
        <Grid size={{ xs: 12, sm: 4 }}>
          <StatWidgetCard title="Listos tras OCR" value={counted(readyCount, 'ocr')} subtitle="Pendientes de revisar y enviar a Perfil 4" color="info" icon={<ScanText size={20} />} />
        </Grid>
        <Grid size={{ xs: 12, sm: 4 }}>
          <StatWidgetCard title="En revisión Perfil 4" value={counted(pendingApproval, 'ocr')} subtitle="Esperando autorización 4 ojos" color="warning" icon={<Send size={20} />} />
        </Grid>
        <Grid size={{ xs: 12, sm: 4 }}>
          <StatWidgetCard title="Autorizados" value={counted(approvedCount, 'ocr')} subtitle="Integrados a bancos o libro mayor" color="success" icon={<FileSearch size={20} />} />
        </Grid>
      </Grid>

      <Alert severity="info" variant="outlined">
        <strong>Seguridad de documentos OCR:</strong> Todo PDF o imagen se procesa como <strong>dato no confiable</strong>{' '}
        (equivalente al flujo <code>mnemosine ingest</code> en staging). Las reglas vigentes del Perfil 2 ({counted(activeOf(xmlRules).length, 'rules')} reglas
        activas) sugieren la cuenta y el <strong>Perfil 4</strong> autoriza el registro definitivo.
      </Alert>

      <Card>
        <CardHeader
          title="Cargar PDF de estado de cuenta o documento no automático"
          subheader="Sube uno o varios archivos (.pdf, .png, .jpg, .csv) o prueba el flujo con un documento de ejemplo"
          avatar={<FileUp size={18} />}
        />
        <CardContent sx={{ pt: 0 }}>
          <Grid container spacing={2} alignItems="center">
            <Grid size={{ xs: 12, md: 4 }}>
              <TextField
                select
                size="small"
                label="Tipo de documento"
                value={docKind}
                onChange={(e) => setDocKind(e.target.value as OcrDocumentItem['doc_kind'])}
                fullWidth
              >
                <MenuItem value="estado_cuenta_pdf">Estado de cuenta bancario (PDF)</MenuItem>
                <MenuItem value="factura_extranjera">Factura extranjera sin XML (PDF)</MenuItem>
                <MenuItem value="comprobante_gasto">Comprobante / ticket de gasto (PDF/JPG)</MenuItem>
                <MenuItem value="otro_documento">Otro soporte documental</MenuItem>
              </TextField>
            </Grid>
            <Grid size={{ xs: 12, md: 4 }}>
              <TextField
                size="small"
                label="Banco o emisor (opcional para etiqueta)"
                value={manualVendor}
                onChange={(e) => setManualVendor(e.target.value)}
                placeholder="Ej. Santander MX / Stripe Inc."
                fullWidth
              />
            </Grid>
            <Grid size={{ xs: 12, md: 4 }}>
              <TextField
                size="small"
                type="number"
                label={`Importe estimado (${activeEntity.currency})`}
                value={manualAmount}
                onChange={(e) => setManualAmount(e.target.value)}
                fullWidth
              />
            </Grid>
          </Grid>

          <Box
            sx={{
              mt: 2,
              p: 3,
              borderRadius: 2,
              border: '2px dashed',
              borderColor: 'divider',
              textAlign: 'center',
              bgcolor: 'action.hover',
            }}
          >
            <Stack spacing={1.5} alignItems="center">
              <Typography variant="subtitle2">Selecciona PDFs o imágenes para lectura OCR y clasificación automática</Typography>
              <Stack direction="row" spacing={1} flexWrap="wrap" justifyContent="center" useFlexGap>
                <Button component="label" variant="contained" startIcon={<FileUp size={15} />}>
                  Subir PDF / Imagen desde equipo
                  <input hidden multiple type="file" accept=".pdf,.png,.jpg,.jpeg,.csv,.xml" onChange={(e) => handleFileInput(e.target.files)} />
                </Button>
                <Button
                  size="small"
                  variant="outlined"
                  onClick={() => processFile('EdoCta_Santander_Dic2026.pdf', 'estado_cuenta_pdf', 'Santander México · Cuenta *9034', 27900)}
                >
                  Simular PDF Estado de Cuenta Santander
                </Button>
                <Button
                  size="small"
                  variant="outlined"
                  onClick={() => processFile('Stripe_Processing_Fee_Dec2026.pdf', 'factura_extranjera', 'Stripe Inc. (Extranjero sin CFDI)', 14200)}
                >
                  Simular Recibo Extranjero Stripe PDF
                </Button>
              </Stack>
            </Stack>
          </Box>
        </CardContent>
      </Card>

      <Card>
        <CardHeader
          title={`Documentos procesados por OCR (${counted(ocrDocuments.length, 'ocr')})`}
          subheader="Verifica la extracción, la regla del Perfil 2 aplicada y envía a autorización del Perfil 4"
        />
        <TableContainer>
          <Table size="small">
            <TableHead>
              <TableRow>
                <TableCell>Archivo y tipo</TableCell>
                <TableCell>Datos extraídos (OCR)</TableCell>
                <TableCell>Regla aplicada (Perfil 2)</TableCell>
                <TableCell align="right">Importe</TableCell>
                <TableCell>Estado</TableCell>
                <TableCell align="right">Acción</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {ocrDocuments.map((doc) => (
                <TableRow key={doc.id} hover>
                  <TableCell>
                    <Typography variant="subtitle2" className="mono-num">{doc.filename}</Typography>
                    <Stack direction="row" spacing={0.5} sx={{ mt: 0.4 }}>
                      <Chip label={KIND_LABELS[doc.doc_kind]} size="small" variant="outlined" />
                      <Chip label={`OCR ${Math.round(doc.ocr_confidence * 100)}%`} size="small" />
                    </Stack>
                  </TableCell>
                  <TableCell>
                    <Typography variant="body2">{doc.extracted_vendor_or_bank}</Typography>
                    <Typography variant="caption" color="text.secondary" className="mono-num">
                      {doc.extracted_date} · Ref {doc.extracted_reference} · {doc.extracted_lines_count} línea(s)
                    </Typography>
                  </TableCell>
                  <TableCell>
                    <Typography variant="body2">{doc.matched_rule_name}</Typography>
                    <Typography variant="caption" color="text.secondary" className="mono-num">
                      {doc.suggested_account_code} · {doc.suggested_account_name}
                    </Typography>
                  </TableCell>
                  <TableCell align="right" className="mono-num" sx={{ fontWeight: 700 }}>
                    {formatMoney(doc.extracted_amount, doc.currency)}
                  </TableCell>
                  <TableCell>
                    <SoftLabel
                      color={
                        doc.status === 'approved'
                          ? 'success'
                          : doc.status === 'rejected'
                            ? 'error'
                            : doc.status === 'pending_approval'
                              ? 'warning'
                              : 'info'
                      }
                    >
                      {doc.status === 'ocr_ready'
                        ? 'OCR listo'
                        : doc.status === 'pending_approval'
                          ? 'En Perfil 4'
                          : doc.status === 'approved'
                            ? 'Autorizado'
                            : 'Devuelto'}
                    </SoftLabel>
                    {doc.reviewer_notes && (
                      <Typography variant="caption" color="error.main" display="block">{doc.reviewer_notes}</Typography>
                    )}
                  </TableCell>
                  <TableCell align="right">
                    {doc.status === 'ocr_ready' || doc.status === 'rejected' ? (
                      <Button size="small" variant="contained" startIcon={<Send size={13} />} onClick={() => submitOcrForApproval(doc.id)}>
                        Enviar a Perfil 4
                      </Button>
                    ) : (
                      <Typography variant="caption" color="text.secondary">
                        {doc.status === 'approved' ? 'Aplicado' : 'Esperando firma'}
                      </Typography>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </TableContainer>
      </Card>
    </Stack>
  );
};
