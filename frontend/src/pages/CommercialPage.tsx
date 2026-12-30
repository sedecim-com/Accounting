import React, { useMemo, useState } from 'react';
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
  Grid2 as Grid,
  MenuItem,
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
import { Ban, CheckCircle2, CreditCard, Eye, FileCheck2, Plus, Send } from 'lucide-react';
import { useApp } from '@/context/AppContext';
import { KnowledgeLinkButton, SoftLabel, formatMoney } from '@/components/SoftLabel';
import { DomainCapabilitiesButton } from '@/components/DomainCapabilitiesDrawer';
import { PeriodFilterBar } from '@/components/PeriodFilterBar';
import { CfdiViewerDialog } from '@/components/CfdiViewerDialog';
import { NOT_STATED } from '@/utils/cfdi-pdf';
import { useDocumentView } from '@/utils/document-view';
import { isRfc } from '@/services/live-rows';
import { DEFAULT_PERIOD_FILTER, matchesPeriodFilter, type PeriodFilterValue } from '@/utils/period-filter';
import { isPositive, partOf, sumOf, typed } from '@/utils/money';
import { useRowsGone } from '@/utils/rows-gone';

/** The tax id of a party, called an RFC only when it is one. */
const taxIdText = (party: { tax_id: string; tax_id_type?: string | null }): string =>
  party.tax_id ? `${isRfc(party) ? 'RFC' : party.tax_id_type?.toUpperCase() || 'Identificación sin tipo'}: ${party.tax_id}` : '';

export const CommercialPage: React.FC = () => {
  const {
    activeEntity,
    invoices,
    bills,
    customers,
    vendors,
    addCustomer,
    addVendor,
    addInvoice,
    postInvoice,
    stampInvoiceCfdi,
    recordInvoicePayment,
    voidInvoice,
    addBill,
    approveBill,
    recordBillPayment,
    counted,
  } = useApp();

  const [tab, setTab] = useState(0);
  const [periodFilter, setPeriodFilter] = useState<PeriodFilterValue>(DEFAULT_PERIOD_FILTER);
  const documentView = useDocumentView();
  const [modal, setModal] = useState<'invoice' | 'bill' | 'customer' | 'vendor' | null>(null);
  const [partyName, setPartyName] = useState('');
  const [partyRfc, setPartyRfc] = useState('');
  const [diotTipo, setDiotTipo] = useState('04 - Proveedor Nacional');
  const [diotOp, setDiotOp] = useState('03 - Prestación de Servicios');
  const [selectedParty, setSelectedParty] = useState('');
  const [subtotalStr, setSubtotalStr] = useState('25000');

  /** The customer or the vendor that was chosen: without it, the document would be made for the first of the list. */
  const endWith = (kind: 'invoice' | 'bill') => (was: { id: string }) => {
    if (selectedParty !== was.id) return;
    setSelectedParty('');
    if (modal === kind) setModal(null);
  };
  useRowsGone(customers, endWith('invoice'));
  useRowsGone(vendors, endWith('bill'));

  const filteredInvoices = useMemo(
    () => invoices.filter((i) => matchesPeriodFilter(i.issue_date, periodFilter)),
    [invoices, periodFilter],
  );
  const filteredBills = useMemo(
    () => bills.filter((b) => matchesPeriodFilter(b.issue_date, periodFilter)),
    [bills, periodFilter],
  );

  const handleSaveModal = async () => {
    const sub = typed(subtotalStr);
    const tax = partOf(sub, 0.16);
    const total = sumOf([sub, tax]);
    const today = new Date().toISOString().slice(0, 10);

    if (modal === 'customer' && partyName.trim()) {
      await addCustomer({
        company_name: partyName.trim(),
        tax_id: partyRfc.trim(),
        currency_code: activeEntity.currency,
        payment_terms: 'NET_30',
        balance_due: 0,
        is_active: true,
      });
    } else if (modal === 'vendor' && partyName.trim()) {
      await addVendor({
        company_name: partyName.trim(),
        tax_id: partyRfc.trim(),
        currency_code: activeEntity.currency,
        payment_terms: 'NET_30',
        tipo_tercero: diotTipo,
        tipo_operacion: diotOp,
        balance_due: 0,
        is_active: true,
      });
    } else if (modal === 'invoice' && isPositive(sub)) {
      const c = customers.find((x) => x.id === selectedParty) ?? customers[0];
      await addInvoice({
        customer_name: c?.company_name || 'Cliente General',
        customer_rfc: c?.tax_id,
        issue_date: today,
        due_date: today,
        subtotal: sub,
        tax,
        total,
        balance_due: total,
        currency: activeEntity.currency,
        status: 'draft',
        cfdi_status: 'none',
      });
    } else if (modal === 'bill' && isPositive(sub)) {
      const v = vendors.find((x) => x.id === selectedParty) ?? vendors[0];
      await addBill({
        vendor_name: v?.company_name || 'Proveedor General',
        vendor_rfc: v?.tax_id,
        issue_date: today,
        due_date: today,
        subtotal: sub,
        tax,
        total,
        balance_due: total,
        currency: activeEntity.currency,
        status: 'draft',
      });
    }
    setPartyName('');
    setPartyRfc('');
    setModal(null);
  };

  return (
    <Stack spacing={3}>
      <Stack direction={{ xs: 'column', md: 'row' }} justifyContent="space-between" alignItems={{ md: 'center' }} spacing={2}>
        <Box>
          <Typography variant="h4">Clientes (CxC) y Proveedores (CxP)</Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
            Dominios 03 y 04 · Alta de terceros con DIOT, facturación, cobros/pagos, timbrado sandbox y control de saldos.
          </Typography>
        </Box>
        <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
          <KnowledgeLinkButton label="Guía 03 (CxC)" docId="guia-03-clientes-y-cuentas-por-cobrar" />
          <KnowledgeLinkButton label="Guía 04 (CxP)" docId="guia-04-proveedores-y-cuentas-por-pagar" />
          <DomainCapabilitiesButton domainCode="03" secondaryDomainCode="04" />
        </Stack>
      </Stack>

      <PeriodFilterBar
        value={periodFilter}
        onChange={setPeriodFilter}
        resultCount={counted(filteredInvoices.length + filteredBills.length, 'invoices', 'bills')}
        resultLabel="comprobantes CxC/CxP"
      />

      <Card>
        <Tabs value={tab} onChange={(_, v) => setTab(v)} variant="scrollable" scrollButtons="auto" sx={{ px: 2, borderBottom: 1, borderColor: 'divider' }}>
          <Tab label={`Facturas clientes (${counted(filteredInvoices.length, 'invoices')})`} />
          <Tab label={`Facturas proveedores (${counted(filteredBills.length, 'bills')})`} />
          <Tab label={`Directorio (${counted(customers.length + vendors.length, 'customers', 'vendors')})`} />
        </Tabs>

        {tab === 0 && (
          <CardContent>
            <Stack direction={{ xs: 'column', sm: 'row' }} justifyContent="space-between" alignItems={{ sm: 'center' }} spacing={1.5} sx={{ mb: 2 }}>
              <Alert severity="info" variant="outlined" sx={{ flex: 1 }}>
                <code>POST /v1/invoices/&#123;id&#125;/send</code> contabiliza en libros sin enviar correo. Cancelación CFDI REST devuelve <code>501</code>.
              </Alert>
              <Button variant="contained" size="small" startIcon={<Plus size={15} />} onClick={() => { setSelectedParty(customers[0]?.id || ''); setModal('invoice'); }}>
                Nueva factura CxC
              </Button>
            </Stack>
            <TableContainer>
              <Table size="small">
                <TableHead>
                  <TableRow>
                    <TableCell>Folio</TableCell>
                    <TableCell>Cliente</TableCell>
                    <TableCell>Emisión / Vence</TableCell>
                    <TableCell align="right">Total</TableCell>
                    <TableCell align="right">Saldo</TableCell>
                    <TableCell>Estado / CFDI</TableCell>
                    <TableCell align="right">Acciones</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {filteredInvoices.map((inv) => (
                    <TableRow key={inv.id} hover>
                      <TableCell className="mono-num" sx={{ fontWeight: 600 }}>{inv.invoice_number}</TableCell>
                      <TableCell>
                        <Typography variant="body2">{inv.customer_name}</Typography>
                        <Typography variant="caption" color="text.secondary" className="mono-num">{inv.customer_rfc}</Typography>
                      </TableCell>
                      <TableCell className="mono-num">{inv.issue_date} / {inv.due_date}</TableCell>
                      <TableCell align="right" className="mono-num">{formatMoney(inv.total, inv.currency)}</TableCell>
                      <TableCell align="right" className="mono-num">{formatMoney(inv.balance_due, inv.currency)}</TableCell>
                      <TableCell>
                        <Stack direction="row" spacing={0.5} flexWrap="wrap" useFlexGap>
                          <SoftLabel color={inv.status === 'paid' ? 'success' : inv.status === 'cancelled' ? 'error' : inv.status === 'posted' ? 'info' : 'warning'}>
                            {inv.status}
                          </SoftLabel>
                          <SoftLabel color={inv.cfdi_status === 'stamped' ? 'success' : 'default'}>
                            CFDI: {inv.cfdi_status || NOT_STATED.toLowerCase()}
                          </SoftLabel>
                        </Stack>
                      </TableCell>
                      <TableCell align="right">
                        <Stack direction="row" spacing={0.5} justifyContent="flex-end" flexWrap="wrap" useFlexGap>
                          <Button
                            size="small"
                            variant="outlined"
                            startIcon={<Eye size={13} />}
                            onClick={() => documentView.view('invoices', inv.id)}
                          >
                            CFDI/PDF
                          </Button>
                          {inv.status === 'draft' && (
                            <Button size="small" variant="outlined" startIcon={<Send size={13} />} onClick={() => postInvoice(inv.id)}>
                              Emitir
                            </Button>
                          )}
                          {inv.cfdi_status === 'none' && inv.status !== 'cancelled' && (
                            <Button size="small" variant="outlined" startIcon={<FileCheck2 size={13} />} onClick={() => stampInvoiceCfdi(inv.id)}>
                              Timbrar
                            </Button>
                          )}
                          {isPositive(inv.balance_due) && inv.status !== 'cancelled' && (
                            <Button size="small" variant="contained" startIcon={<CreditCard size={13} />} onClick={() => recordInvoicePayment(inv.id, inv.balance_due)}>
                              Cobrar
                            </Button>
                          )}
                          {inv.status === 'draft' && (
                            <Button size="small" color="error" startIcon={<Ban size={13} />} onClick={() => voidInvoice(inv.id)}>
                              Anular
                            </Button>
                          )}
                        </Stack>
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
            <Stack direction={{ xs: 'column', sm: 'row' }} justifyContent="space-between" alignItems={{ sm: 'center' }} spacing={1.5} sx={{ mb: 2 }}>
              <Alert severity="warning" variant="outlined" sx={{ flex: 1 }}>
                <code>POST /v1/bills/&#123;id&#125;/schedule-payment</code> responde <code>501</code>. Aquí puedes registrar facturas, aprobarlas y aplicar pagos vía <code>POST /v1/bills/payments</code>.
              </Alert>
              <Button variant="contained" size="small" startIcon={<Plus size={15} />} onClick={() => { setSelectedParty(vendors[0]?.id || ''); setModal('bill'); }}>
                Nueva factura CxP
              </Button>
            </Stack>
            <TableContainer>
              <Table size="small">
                <TableHead>
                  <TableRow>
                    <TableCell>Folio</TableCell>
                    <TableCell>Proveedor</TableCell>
                    <TableCell>Emisión / Vence</TableCell>
                    <TableCell align="right">Total</TableCell>
                    <TableCell align="right">Saldo</TableCell>
                    <TableCell>Estado</TableCell>
                    <TableCell align="right">Acciones</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {filteredBills.map((b) => (
                    <TableRow key={b.id} hover>
                      <TableCell className="mono-num" sx={{ fontWeight: 600 }}>{b.bill_number}</TableCell>
                      <TableCell>
                        <Typography variant="body2">{b.vendor_name}</Typography>
                        <Typography variant="caption" color="text.secondary" className="mono-num">{b.vendor_rfc}</Typography>
                      </TableCell>
                      <TableCell className="mono-num">{b.issue_date} / {b.due_date}</TableCell>
                      <TableCell align="right" className="mono-num">{formatMoney(b.total, b.currency)}</TableCell>
                      <TableCell align="right" className="mono-num">{formatMoney(b.balance_due, b.currency)}</TableCell>
                      <TableCell>
                        <SoftLabel color={b.status === 'paid' || b.status === 'posted' ? 'success' : b.status === 'approved' ? 'info' : 'warning'}>
                          {b.status}
                        </SoftLabel>
                      </TableCell>
                      <TableCell align="right">
                        <Stack direction="row" spacing={0.5} justifyContent="flex-end">
                          <Button
                            size="small"
                            variant="outlined"
                            startIcon={<Eye size={13} />}
                            onClick={() => documentView.view('bills', b.id)}
                          >
                            CFDI/PDF
                          </Button>
                          {(b.status === 'draft' || b.status === 'approved') && (
                            <Button size="small" variant="outlined" startIcon={<CheckCircle2 size={13} />} onClick={() => approveBill(b.id)}>
                              {b.status === 'draft' ? 'Aprobar' : 'Contabilizar'}
                            </Button>
                          )}
                          {isPositive(b.balance_due) && b.status !== 'draft' && (
                            <Button size="small" variant="contained" startIcon={<CreditCard size={13} />} onClick={() => recordBillPayment(b.id, b.balance_due)}>
                              Pagar
                            </Button>
                          )}
                        </Stack>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </TableContainer>
          </CardContent>
        )}

        {tab === 2 && (
          <CardContent>
            <Grid container spacing={2.5}>
              <Grid size={{ xs: 12, md: 6 }}>
                <Stack direction="row" justifyContent="space-between" alignItems="center" sx={{ mb: 1.25 }}>
                  <Typography variant="subtitle1">Clientes ({counted(customers.length, 'customers')})</Typography>
                  <Button size="small" variant="outlined" startIcon={<Plus size={14} />} onClick={() => setModal('customer')}>
                    Nuevo cliente
                  </Button>
                </Stack>
                <Table size="small">
                  <TableHead>
                    <TableRow>
                      <TableCell>Razón social / Identificación fiscal</TableCell>
                      <TableCell>Plazo</TableCell>
                      <TableCell align="right">Saldo CxC</TableCell>
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {customers.map((c) => (
                      <TableRow key={c.id} hover>
                        <TableCell>
                          <Typography variant="body2">{c.company_name}</Typography>
                          <Typography variant="caption" color="text.secondary" className="mono-num">{taxIdText(c)}</Typography>
                        </TableCell>
                        <TableCell><Chip label={c.payment_terms} size="small" variant="outlined" /></TableCell>
                        <TableCell align="right" className="mono-num">{formatMoney(c.balance_due, c.currency_code)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </Grid>
              <Grid size={{ xs: 12, md: 6 }}>
                <Stack direction="row" justifyContent="space-between" alignItems="center" sx={{ mb: 1.25 }}>
                  <Typography variant="subtitle1">Proveedores DIOT ({counted(vendors.length, 'vendors')})</Typography>
                  <Button size="small" variant="outlined" startIcon={<Plus size={14} />} onClick={() => setModal('vendor')}>
                    Nuevo proveedor
                  </Button>
                </Stack>
                <Table size="small">
                  <TableHead>
                    <TableRow>
                      <TableCell>Proveedor / Identificación fiscal</TableCell>
                      <TableCell>DIOT</TableCell>
                      <TableCell align="right">Saldo CxP</TableCell>
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {vendors.map((v) => (
                      <TableRow key={v.id} hover>
                        <TableCell>
                          <Typography variant="body2">{v.company_name}</Typography>
                          <Typography variant="caption" color="text.secondary" className="mono-num">{taxIdText(v)}</Typography>
                        </TableCell>
                        <TableCell>
                          <Typography variant="caption" display="block">Tercero: {v.tipo_tercero}</Typography>
                          <Typography variant="caption" color="text.secondary">Op: {v.tipo_operacion}</Typography>
                        </TableCell>
                        <TableCell align="right" className="mono-num">{formatMoney(v.balance_due, v.currency_code)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </Grid>
            </Grid>
          </CardContent>
        )}
      </Card>

      <Dialog open={Boolean(modal)} onClose={() => setModal(null)} maxWidth="xs" fullWidth>
        <DialogTitle>
          {modal === 'customer'
            ? 'Nuevo cliente'
            : modal === 'vendor'
              ? 'Nuevo proveedor (con DIOT)'
              : modal === 'invoice'
                ? 'Nueva factura a cliente'
                : 'Nueva factura de proveedor'}
        </DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ mt: 1 }}>
            {(modal === 'customer' || modal === 'vendor') && (
              <>
                <TextField label="Razón social" value={partyName} onChange={(e) => setPartyName(e.target.value)} fullWidth />
                <TextField label="RFC / Tax ID" value={partyRfc} onChange={(e) => setPartyRfc(e.target.value)} fullWidth />
              </>
            )}
            {modal === 'vendor' && (
              <>
                <TextField label="Tipo tercero DIOT" value={diotTipo} onChange={(e) => setDiotTipo(e.target.value)} fullWidth />
                <TextField label="Tipo operación DIOT" value={diotOp} onChange={(e) => setDiotOp(e.target.value)} fullWidth />
              </>
            )}
            {(modal === 'invoice' || modal === 'bill') && (
              <>
                <TextField
                  select
                  label={modal === 'invoice' ? 'Cliente' : 'Proveedor'}
                  value={selectedParty}
                  onChange={(e) => setSelectedParty(e.target.value)}
                  fullWidth
                >
                  {(modal === 'invoice' ? customers : vendors).map((p) => (
                    <MenuItem key={p.id} value={p.id}>{p.company_name} ({p.tax_id})</MenuItem>
                  ))}
                </TextField>
                <TextField
                  label={`Subtotal sin IVA (${activeEntity.currency})`}
                  type="number"
                  value={subtotalStr}
                  onChange={(e) => setSubtotalStr(e.target.value)}
                  helperText={`IVA 16% automático: ${formatMoney(partOf(typed(subtotalStr), 0.16), activeEntity.currency)}`}
                  fullWidth
                />
              </>
            )}
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setModal(null)}>Cancelar</Button>
          <Button variant="contained" onClick={handleSaveModal}>Guardar</Button>
        </DialogActions>
      </Dialog>

      <CfdiViewerDialog model={documentView.model} onClose={documentView.close} />
    </Stack>
  );
};
