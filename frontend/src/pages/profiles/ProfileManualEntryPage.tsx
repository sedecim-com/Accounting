import React, { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Alert,
  Box,
  Button,
  Card,
  CardContent,
  CardHeader,
  Chip,
  Grid2 as Grid,
  IconButton,
  MenuItem,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  TextField,
  Typography,
} from '@mui/material';
import { Calculator, CheckCircle2, Lock, Plus, Scale, Send, Trash2, Zap } from 'lucide-react';
import { useApp } from '@/context/AppContext';
import { SoftLabel, formatMoney } from '@/components/SoftLabel';
import { centsText, isPositive, minus, partOf, sumOf, toCents, typed } from '@/utils/money';
import { NOT_STATED } from '@/utils/cfdi-pdf';
import { useRowsGone } from '@/utils/rows-gone';

interface LineRow {
  account_code: string;
  debit: string;
  credit: string;
  memo: string;
}

const TEMPLATES: { label: string; desc: string; lines: LineRow[] }[] = [
  {
    label: 'Gasto + IVA PUE (Pagado)',
    desc: 'Pago de servicios tecnológicos con IVA acreditable PUE',
    lines: [
      { account_code: '6015-01', debit: '10000', credit: '', memo: 'Subtotal gasto' },
      { account_code: '1180-01', debit: '1600', credit: '', memo: 'IVA 16% acreditable pagado' },
      { account_code: '1020-01', debit: '', credit: '11600', memo: 'Egreso BBVA Operativa' },
    ],
  },
  {
    label: 'Provisión Proveedor PPD',
    desc: 'Provisión factura proveedor a crédito (IVA pendiente PPD)',
    lines: [
      { account_code: '6015-01', debit: '20000', credit: '', memo: 'Base gasto' },
      { account_code: '1190-01', debit: '3200', credit: '', memo: 'IVA 16% pendiente (PPD)' },
      { account_code: '2010-01', debit: '', credit: '23200', memo: 'Cuenta por pagar proveedor' },
    ],
  },
  {
    label: 'Cobro Cliente + Reclasif. IVA',
    desc: 'Cobro transferencia de cliente y traslado de IVA PPD a cobrado',
    lines: [
      { account_code: '1020-01', debit: '58000', credit: '', memo: 'Depósito BBVA' },
      { account_code: '1050-01', debit: '', credit: '58000', memo: 'Aplicación CxC cliente' },
      { account_code: '2090-01', debit: '8000', credit: '', memo: 'Cancela IVA no cobrado' },
      { account_code: '2080-01', debit: '', credit: '8000', memo: 'IVA trasladado cobrado' },
    ],
  },
  {
    label: 'Provisión Nómina Quincenal',
    desc: 'Registro manual de nómina con retención ISR',
    lines: [
      { account_code: '6010-01', debit: '120000', credit: '', memo: 'Sueldos y salarios' },
      { account_code: '2130-01', debit: '', credit: '18500', memo: 'ISR retenido salarios' },
      { account_code: '1020-01', debit: '', credit: '101500', memo: 'Dispersión bancaria' },
    ],
  },
];

export const ProfileManualEntryPage: React.FC = () => {
  const navigate = useNavigate();
  const { activeEntity, accounts, journalEntries, addJournalEntry, postJournalEntry, voidJournalEntry, apiConfig, counted } = useApp();

  const postable = useMemo(() => accounts.filter((a) => !a.is_header && a.is_active), [accounts]);
  const [entryDate, setEntryDate] = useState(apiConfig.mode === 'live' ? '' : '2026-12-26');
  const [desc, setDesc] = useState(TEMPLATES[0].desc);
  const [lines, setLines] = useState<LineRow[]>(TEMPLATES[0].lines);

  useRowsGone(accounts, (was, now) => {
    if (now?.code !== was.code) setLines((prev) => prev.map((l) => (l.account_code === was.code ? { ...l, account_code: '' } : l)));
  });

  const totals = useMemo(() => {
    const deb = sumOf(lines.map((l) => typed(l.debit)));
    const cred = sumOf(lines.map((l) => typed(l.credit)));
    const diff = centsText(minus(deb, cred));
    return { deb, cred, diff, balanced: isPositive(deb) && toCents(diff) === 0n };
  }, [lines]);

  const applyTemplate = (tpl: (typeof TEMPLATES)[number]) => {
    setDesc(tpl.desc);
    setLines(tpl.lines.map((l) => ({ ...l })));
  };

  const autoBalanceLastLine = () => {
    if (lines.length < 2 || toCents(totals.diff) === 0n) return;
    setLines((prev) => {
      const next = [...prev];
      const last = { ...next[next.length - 1] };
      if (isPositive(totals.diff)) {
        last.credit = centsText(sumOf([typed(last.credit), totals.diff]));
        last.debit = '';
      } else {
        last.debit = centsText(minus(typed(last.debit), totals.diff));
        last.credit = '';
      }
      next[next.length - 1] = last;
      return next;
    });
  };

  const addIva16Line = () => {
    const firstDebit = typed(lines[0]?.debit ?? '');
    if (!isPositive(firstDebit)) return;
    const iva = partOf(firstDebit, 0.16);
    setLines((prev) => [
      ...prev,
      { account_code: '1180-01', debit: String(iva), credit: '', memo: 'IVA 16% calculado' },
    ]);
  };

  const handleSave = async () => {
    if (!desc.trim() || !totals.balanced) return;
    const mapped = lines
      .map((l) => {
        const acc = accounts.find((a) => a.code === l.account_code);
        return {
          account_code: l.account_code,
          account_name: acc?.name ?? l.account_code,
          debit: typed(l.debit),
          credit: typed(l.credit),
          memo: l.memo.trim() || undefined,
        };
      })
      .filter((l) => isPositive(l.debit) || isPositive(l.credit));
    if (mapped.length < 2) return;
    await addJournalEntry({
      entry_date: entryDate,
      description: desc.trim(),
      status: 'draft',
      source: 'manual',
      total_debit: totals.deb,
      total_credit: totals.cred,
      currency_code: activeEntity.currency,
      lines: mapped,
    });
    setDesc('');
  };

  const drafts = journalEntries.filter((e) => e.status === 'draft');

  return (
    <Stack spacing={3}>
      <Stack direction={{ xs: 'column', md: 'row' }} justifyContent="space-between" alignItems={{ md: 'center' }} spacing={2}>
        <Box>
          <Stack direction="row" spacing={1} alignItems="center">
            <SoftLabel color="info">Perfil 1 · Operativo</SoftLabel>
            <Typography variant="h4">Mesa de captura manual de pólizas</Typography>
          </Stack>
          <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
            Captura directa de asientos multi-línea en {activeEntity.name} con plantillas contables, calculadora IVA 16% y cuadre en 1 clic.
          </Typography>
        </Box>
        <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
          <Chip icon={<Lock size={13} />} label="Sin acceso a credenciales / cierre" size="small" variant="outlined" />
          <Button size="small" variant="outlined" onClick={() => navigate('/contabilidad')}>
            Catálogo de cuentas
          </Button>
        </Stack>
      </Stack>

      <Card>
        <CardHeader
          title="1. Plantillas rápidas de póliza"
          subheader="Haz clic en un asiento típico para precargar cuentas SAT y modificar solo importes"
          avatar={<Zap size={18} />}
        />
        <CardContent sx={{ pt: 0 }}>
          <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
            {TEMPLATES.map((tpl) => (
              <Button key={tpl.label} size="small" variant="outlined" onClick={() => applyTemplate(tpl)}>
                {tpl.label}
              </Button>
            ))}
          </Stack>
        </CardContent>
      </Card>

      <Grid container spacing={2.5}>
        <Grid size={{ xs: 12, lg: 8 }}>
          <Card
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && totals.balanced && desc.trim()) {
                e.preventDefault();
                handleSave();
              }
            }}
          >
            <CardHeader
              title="2. Editor de póliza balanceada (atajo Ctrl + Enter)"
              subheader="Agrega cuantas partidas necesites; el sistema valida partida doble en tiempo real"
              avatar={<Scale size={18} />}
            />
            <CardContent sx={{ pt: 0 }}>
              <Stack spacing={2}>
                <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5}>
                  <TextField
                    size="small"
                    type="date"
                    label="Fecha póliza"
                    value={entryDate}
                    onChange={(e) => setEntryDate(e.target.value)}
                    InputLabelProps={{ shrink: true }}
                    sx={{ width: { sm: 175 } }}
                  />
                  <TextField
                    size="small"
                    label="Concepto de la póliza"
                    value={desc}
                    onChange={(e) => setDesc(e.target.value)}
                    placeholder="Describe el asiento contable…"
                    fullWidth
                  />
                </Stack>

                <Stack spacing={1}>
                  {lines.map((ln, idx) => (
                    <Stack key={idx} direction={{ xs: 'column', sm: 'row' }} spacing={1} alignItems={{ sm: 'center' }}>
                      <TextField
                        select
                        size="small"
                        label={`Cuenta #${idx + 1}`}
                        value={ln.account_code}
                        onChange={(e) =>
                          setLines((prev) => prev.map((r, i) => (i === idx ? { ...r, account_code: e.target.value } : r)))
                        }
                        sx={{ flex: 2.3 }}
                      >
                        {postable.map((a) => (
                          <MenuItem key={a.code} value={a.code}>{a.code} · {a.name}</MenuItem>
                        ))}
                      </TextField>
                      <TextField
                        size="small"
                        label="Cargo"
                        type="number"
                        value={ln.debit}
                        onChange={(e) =>
                          setLines((prev) =>
                            prev.map((r, i) => (i === idx ? { ...r, debit: e.target.value, credit: e.target.value ? '' : r.credit } : r)),
                          )
                        }
                        sx={{ width: { sm: 118 } }}
                      />
                      <TextField
                        size="small"
                        label="Abono"
                        type="number"
                        value={ln.credit}
                        onChange={(e) =>
                          setLines((prev) =>
                            prev.map((r, i) => (i === idx ? { ...r, credit: e.target.value, debit: e.target.value ? '' : r.debit } : r)),
                          )
                        }
                        sx={{ width: { sm: 118 } }}
                      />
                      <TextField
                        size="small"
                        label="Referencia"
                        value={ln.memo}
                        onChange={(e) =>
                          setLines((prev) => prev.map((r, i) => (i === idx ? { ...r, memo: e.target.value } : r)))
                        }
                        sx={{ flex: 1.2 }}
                      />
                      <IconButton size="small" disabled={lines.length <= 2} onClick={() => setLines((p) => p.filter((_, i) => i !== idx))}>
                        <Trash2 size={15} />
                      </IconButton>
                    </Stack>
                  ))}
                </Stack>

                <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
                  <Button
                    size="small"
                    variant="outlined"
                    startIcon={<Plus size={14} />}
                    onClick={() => setLines((p) => [...p, { account_code: postable[0]?.code || '1020-01', debit: '', credit: '', memo: '' }])}
                  >
                    Agregar partida
                  </Button>
                  <Button size="small" variant="outlined" startIcon={<Calculator size={14} />} onClick={addIva16Line}>
                    + IVA 16% de partida 1
                  </Button>
                  {!totals.balanced && (
                    <Button size="small" variant="outlined" color="warning" onClick={autoBalanceLastLine}>
                      Cuadrar diferencia ({formatMoney(totals.diff.replace('-', ''), activeEntity.currency)})
                    </Button>
                  )}
                </Stack>

                <Alert severity={totals.balanced ? 'success' : 'warning'} variant="outlined">
                  Debe: <strong className="mono-num">{formatMoney(totals.deb, activeEntity.currency)}</strong> · Haber:{' '}
                  <strong className="mono-num">{formatMoney(totals.cred, activeEntity.currency)}</strong> · Diferencia:{' '}
                  <strong className="mono-num">{formatMoney(totals.diff, activeEntity.currency)}</strong>
                </Alert>

                <Stack direction="row" justifyContent="flex-end" spacing={1}>
                  <Button variant="contained" startIcon={<CheckCircle2 size={15} />} disabled={!desc.trim() || !totals.balanced} onClick={handleSave}>
                    Guardar póliza en borrador
                  </Button>
                </Stack>
              </Stack>
            </CardContent>
          </Card>
        </Grid>

        <Grid size={{ xs: 12, lg: 4 }}>
          <Card sx={{ height: '100%' }}>
            <CardHeader
              title={`Borradores capturados (${counted(drafts.length, 'entries')})`}
              subheader="Revisa tus pólizas antes de aplicarlas o enviarlas a revisión"
            />
            <CardContent sx={{ pt: 0 }}>
              {drafts.length === 0 ? (
                <Typography variant="body2" color="text.secondary">
                  {counted(0, 'entries') === 0
                    ? 'No hay borradores pendientes. Guarda tu primera póliza desde el editor de la izquierda.'
                    : 'No se leyeron todas las pólizas: puede haber borradores que aquí no se ven.'}
                </Typography>
              ) : (
                <Stack spacing={1.5}>
                  {drafts.map((je) => (
                    <Card key={je.id} variant="outlined">
                      <CardContent sx={{ p: 1.5, '&:last-child': { pb: 1.5 } }}>
                        <Stack direction="row" justifyContent="space-between" alignItems="center">
                          <Typography variant="subtitle2" className="mono-num">{je.entry_number}</Typography>
                          <Typography variant="caption" className="mono-num" fontWeight={700}>
                            {formatMoney(je.total_debit, je.currency_code)}
                          </Typography>
                        </Stack>
                        <Typography variant="body2" sx={{ my: 0.5 }}>{je.description}</Typography>
                        <Typography variant="caption" color="text.secondary" display="block" sx={{ mb: 1 }}>
                          {je.entry_date} · {je.lines.length > 0 ? `${je.lines.length} partidas` : `Partidas: ${NOT_STATED}`}
                        </Typography>
                        <Stack direction="row" spacing={0.75}>
                          <Button size="small" variant="contained" startIcon={<Send size={12} />} onClick={() => postJournalEntry(je.id)}>
                            Contabilizar
                          </Button>
                          <Button size="small" color="error" onClick={() => voidJournalEntry(je.id)}>
                            Anular
                          </Button>
                        </Stack>
                      </CardContent>
                    </Card>
                  ))}
                </Stack>
              )}
            </CardContent>
          </Card>

          <Card variant="outlined" sx={{ mt: 2 }}>
            <CardHeader title={`Últimas contabilizadas (${counted(journalEntries.filter((j) => j.status === 'posted').length, 'entries')})`} />
            <Table size="small">
              <TableHead>
                <TableRow>
                  <TableCell>Póliza</TableCell>
                  <TableCell align="right">Monto</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {journalEntries.filter((j) => j.status === 'posted').slice(0, 4).map((je) => (
                  <TableRow key={je.id}>
                    <TableCell>
                      <Typography variant="caption" className="mono-num" fontWeight={700} display="block">{je.entry_number}</Typography>
                      <Typography variant="caption" color="text.secondary">{je.description}</Typography>
                    </TableCell>
                    <TableCell align="right" className="mono-num">{formatMoney(je.total_debit, je.currency_code)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Card>
        </Grid>
      </Grid>
    </Stack>
  );
};
