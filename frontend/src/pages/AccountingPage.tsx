import React, { useMemo, useState } from 'react';
import {
  Alert,
  Box,
  Button,
  Card,
  CardContent,
  CardHeader,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Grid2 as Grid,
  IconButton,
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
import { AlertTriangle, Archive, CheckCircle2, Lock, Pencil, Plus, RotateCcw, Send, ShieldAlert, Trash2 } from 'lucide-react';
import { NOT_READ, useApp } from '@/context/AppContext';
import { KnowledgeLinkButton, SoftLabel, formatMoney } from '@/components/SoftLabel';
import { DomainCapabilitiesButton } from '@/components/DomainCapabilitiesDrawer';
import { PeriodFilterBar } from '@/components/PeriodFilterBar';
import { DEFAULT_PERIOD_FILTER, matchesPeriodFilter, type PeriodFilterValue } from '@/utils/period-filter';
import type { AccountItem } from '@/types/mnemosine';
import { centsText, isPositive, minus, sumOf, toCents, typed } from '@/utils/money';
import { NOT_STATED } from '@/utils/cfdi-pdf';
import { useRowsGone } from '@/utils/rows-gone';

interface DraftLine {
  account_code: string;
  debit: string;
  credit: string;
  memo: string;
}

export const AccountingPage: React.FC = () => {
  const {
    activeEntity,
    accounts,
    addAccount,
    updateAccount,
    archiveAccount,
    journalEntries,
    addJournalEntry,
    postJournalEntry,
    reverseJournalEntry,
    voidJournalEntry,
    closeStatus,
    resolveBlockerDemo,
    runPeriodClose,
    counted,
    apiConfig,
  } = useApp();

  const [tab, setTab] = useState(0);
  const blockers = counted(closeStatus.blockers.length, 'close');
  const [periodFilter, setPeriodFilter] = useState<PeriodFilterValue>(DEFAULT_PERIOD_FILTER);
  const [accountQuery, setAccountQuery] = useState('');
  const [accountDialog, setAccountDialog] = useState(false);
  const [editAcc, setEditAcc] = useState<AccountItem | null>(null);
  const [newAcc, setNewAcc] = useState({ code: '', name: '', account_type: 'expense' as AccountItem['account_type'], sat_code: '' });

  const [entryDialog, setEntryDialog] = useState(false);
  const [entryDesc, setEntryDesc] = useState('');
  const [entryDate, setEntryDate] = useState(apiConfig.mode === 'live' ? '' : '2026-12-26');
  const [draftLines, setDraftLines] = useState<DraftLine[]>([
    { account_code: '6015-01', debit: '10000', credit: '', memo: 'Base gravable' },
    { account_code: '1180-01', debit: '1600', credit: '', memo: 'IVA 16%' },
    { account_code: '1020-01', debit: '', credit: '11600', memo: 'Pago transferencia' },
  ]);

  const postableAccounts = useMemo(() => accounts.filter((a) => !a.is_header && a.is_active), [accounts]);
  useRowsGone(accounts, (was, now) => {
    if (editAcc?.id === was.id) {
      setAccountDialog(false);
      setEditAcc(null);
      setNewAcc({ code: '', name: '', account_type: 'expense', sat_code: '' });
    }
    if (now?.code !== was.code) setDraftLines((prev) => prev.map((l) => (l.account_code === was.code ? { ...l, account_code: '' } : l)));
  });
  const filteredEntries = useMemo(
    () => journalEntries.filter((e) => matchesPeriodFilter(e.entry_date, periodFilter)),
    [journalEntries, periodFilter],
  );
  const filteredAccounts = useMemo(() => {
    const q = accountQuery.trim().toLowerCase();
    if (!q) return accounts;
    return accounts.filter(
      (a) =>
        a.code.toLowerCase().includes(q) ||
        a.name.toLowerCase().includes(q) ||
        (a.sat_code || '').toLowerCase().includes(q),
    );
  }, [accounts, accountQuery]);

  const totals = useMemo(() => {
    const deb = sumOf(draftLines.map((l) => typed(l.debit)));
    const cred = sumOf(draftLines.map((l) => typed(l.credit)));
    const diff = centsText(minus(deb, cred));
    return { deb, cred, diff, balanced: isPositive(deb) && toCents(diff) === 0n };
  }, [draftLines]);

  const handleSaveAccount = async () => {
    if (!newAcc.code.trim() || !newAcc.name.trim()) return;
    if (editAcc) {
      await updateAccount(editAcc.id, {
        name: newAcc.name.trim(),
        sat_code: newAcc.sat_code.trim() || undefined,
      });
    } else {
      await addAccount({
        code: newAcc.code.trim(),
        name: newAcc.name.trim(),
        account_type: newAcc.account_type,
        normal_balance: newAcc.account_type === 'asset' || newAcc.account_type === 'expense' ? 'debit' : 'credit',
        currency_code: activeEntity.currency,
        is_header: false,
        allow_manual_entries: true,
        is_active: true,
        sat_code: newAcc.sat_code.trim() || undefined,
        balance: 0,
      });
    }
    setEditAcc(null);
    setNewAcc({ code: '', name: '', account_type: 'expense', sat_code: '' });
    setAccountDialog(false);
  };

  const handleCreateEntry = async () => {
    if (!entryDesc.trim() || !totals.balanced) return;
    const lines = draftLines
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
    if (lines.length < 2) return;
    await addJournalEntry({
      entry_date: entryDate,
      description: entryDesc.trim(),
      status: 'draft',
      source: 'manual',
      total_debit: totals.deb,
      total_credit: totals.cred,
      currency_code: activeEntity.currency,
      lines,
    });
    setEntryDesc('');
    setEntryDialog(false);
  };

  return (
    <Stack spacing={3}>
      <Stack direction={{ xs: 'column', md: 'row' }} justifyContent="space-between" alignItems={{ md: 'center' }} spacing={2}>
        <Box>
          <Typography variant="h4">Contabilidad y cierre de periodo</Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
            Dominio 01 · {activeEntity.name} · Catálogo SAT, pólizas multi-línea por partida doble y cierre con bloqueos explícitos.
          </Typography>
        </Box>
        <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
          <KnowledgeLinkButton label="Guía 01" docId="guia-01-contabilidad" />
          <KnowledgeLinkButton label="Ficha MNE-FUN-044" fichaId="MNE-FUN-044" />
          <DomainCapabilitiesButton domainCode="01" />
        </Stack>
      </Stack>

      <Card>
        <Tabs value={tab} onChange={(_, v) => setTab(v)} variant="scrollable" scrollButtons="auto" sx={{ px: 2, borderBottom: 1, borderColor: 'divider' }}>
          <Tab label={`Catálogo de cuentas (${counted(accounts.length, 'accounts')})`} />
          <Tab label={`Pólizas y mayor (${counted(filteredEntries.length, 'entries')})`} />
          <Tab label={`Diagnóstico de cierre (${blockers} bloqueos)`} />
        </Tabs>

        {tab === 0 && (
          <CardContent>
            <Stack direction={{ xs: 'column', sm: 'row' }} justifyContent="space-between" spacing={1.5} sx={{ mb: 2 }}>
              <TextField
                size="small"
                placeholder="Buscar por código, nombre o código agrupador SAT…"
                value={accountQuery}
                onChange={(e) => setAccountQuery(e.target.value)}
                sx={{ minWidth: { sm: 320 } }}
              />
              <Button
                variant="contained"
                startIcon={<Plus size={16} />}
                onClick={() => {
                  setEditAcc(null);
                  setNewAcc({ code: '', name: '', account_type: 'expense', sat_code: '' });
                  setAccountDialog(true);
                }}
              >
                Nueva cuenta
              </Button>
            </Stack>
            <TableContainer>
              <Table size="small">
                <TableHead>
                  <TableRow>
                    <TableCell>Código</TableCell>
                    <TableCell>Nombre</TableCell>
                    <TableCell>Tipo</TableCell>
                    <TableCell>SAT</TableCell>
                    <TableCell>Estado</TableCell>
                    <TableCell align="right">Saldo</TableCell>
                    <TableCell align="right">Acciones</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {filteredAccounts.map((acc) => (
                    <TableRow key={acc.id} hover sx={{ opacity: acc.is_active ? 1 : 0.55 }}>
                      <TableCell className="mono-num" sx={{ fontWeight: acc.is_header ? 700 : 500 }}>{acc.code}</TableCell>
                      <TableCell sx={{ fontWeight: acc.is_header ? 700 : 400 }}>{acc.name}</TableCell>
                      <TableCell><Chip size="small" label={acc.account_type} variant="outlined" /></TableCell>
                      <TableCell className="mono-num">{acc.sat_code || '—'}</TableCell>
                      <TableCell>
                        <SoftLabel color={!acc.is_active ? 'default' : acc.allow_manual_entries ? 'success' : 'info'}>
                          {!acc.is_active ? 'Archivada' : acc.allow_manual_entries ? 'Activa' : 'Control'}
                        </SoftLabel>
                      </TableCell>
                      <TableCell align="right" className="mono-num">
                        {formatMoney(acc.balance ?? (apiConfig.mode === 'live' ? NaN : 0), acc.currency_code)}
                      </TableCell>
                      <TableCell align="right">
                        {!acc.is_header && acc.is_active && (
                          <Stack direction="row" spacing={0.5} justifyContent="flex-end">
                            <IconButton
                              size="small"
                              aria-label="Editar cuenta"
                              onClick={() => {
                                setEditAcc(acc);
                                setNewAcc({
                                  code: acc.code,
                                  name: acc.name,
                                  account_type: acc.account_type,
                                  sat_code: acc.sat_code || '',
                                });
                                setAccountDialog(true);
                              }}
                            >
                              <Pencil size={14} />
                            </IconButton>
                            <IconButton size="small" aria-label="Archivar cuenta" onClick={() => archiveAccount(acc.id)}>
                              <Archive size={14} />
                            </IconButton>
                          </Stack>
                        )}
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
            <Stack spacing={2}>
              <PeriodFilterBar
                value={periodFilter}
                onChange={setPeriodFilter}
                resultCount={counted(filteredEntries.length, 'entries')}
                resultLabel="pólizas"
              />
              <Stack direction={{ xs: 'column', sm: 'row' }} justifyContent="space-between" alignItems={{ sm: 'center' }} spacing={1}>
                <Typography variant="body2" color="text.secondary">
                  Las pólizas contabilizadas se corrigen únicamente con asiento espejo (NIF B-1); los borradores pueden anularse.
                </Typography>
                <Button variant="contained" startIcon={<Plus size={16} />} onClick={() => setEntryDialog(true)}>
                  Nueva póliza multi-línea
                </Button>
              </Stack>
              {filteredEntries.map((je) => (
                <Card key={je.id} variant="outlined">
                  <CardContent sx={{ pb: '14px !important' }}>
                    <Stack direction={{ xs: 'column', sm: 'row' }} justifyContent="space-between" spacing={1} sx={{ mb: 1.5 }}>
                      <Box>
                        <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap>
                          <Typography variant="subtitle2" className="mono-num">{je.entry_number}</Typography>
                          <SoftLabel color={je.status === 'posted' ? 'success' : je.status === 'reversed' ? 'default' : 'warning'}>
                            {je.status}
                          </SoftLabel>
                          <Chip label={je.source} size="small" variant="outlined" />
                          <Typography variant="caption" color="text.secondary">{je.entry_date}</Typography>
                        </Stack>
                        <Typography variant="body2" sx={{ mt: 0.5 }}>{je.description}</Typography>
                      </Box>
                      <Stack direction="row" spacing={1} alignItems="center">
                        {je.status === 'draft' && (
                          <>
                            <Button size="small" variant="outlined" color="error" startIcon={<Trash2 size={14} />} onClick={() => voidJournalEntry(je.id)}>
                              Anular
                            </Button>
                            <Button size="small" variant="contained" startIcon={<Send size={14} />} onClick={() => postJournalEntry(je.id)}>
                              Contabilizar
                            </Button>
                          </>
                        )}
                        {je.status === 'posted' && (
                          <Button size="small" variant="outlined" color="warning" startIcon={<RotateCcw size={14} />} onClick={() => reverseJournalEntry(je.id)}>
                            Reversar espejo
                          </Button>
                        )}
                      </Stack>
                    </Stack>
                    <Table size="small">
                      <TableHead>
                        <TableRow>
                          <TableCell>Cuenta</TableCell>
                          <TableCell>Concepto</TableCell>
                          <TableCell align="right">Cargo</TableCell>
                          <TableCell align="right">Abono</TableCell>
                        </TableRow>
                      </TableHead>
                      <TableBody>
                        {je.lines.length === 0 && <TableRow><TableCell colSpan={4}>Partidas: {NOT_STATED}</TableCell></TableRow>}
                        {je.lines.map((ln, idx) => (
                          <TableRow key={`${je.id}-${idx}`}>
                            <TableCell><span className="mono-num">{ln.account_code}</span> · {ln.account_name}</TableCell>
                            <TableCell>{ln.memo || '—'}</TableCell>
                            <TableCell align="right" className="mono-num">{toCents(ln.debit) ? formatMoney(ln.debit, je.currency_code) : '—'}</TableCell>
                            <TableCell align="right" className="mono-num">{toCents(ln.credit) ? formatMoney(ln.credit, je.currency_code) : '—'}</TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </CardContent>
                </Card>
              ))}
            </Stack>
          </CardContent>
        )}

        {tab === 2 && (
          <CardContent>
            <Stack spacing={2.5}>
              <Alert severity={closeStatus.can_close ? 'success' : 'warning'} variant="outlined">
                <strong>Periodo {closeStatus.period_name}</strong> · Estado actual:{' '}
                <code>{blockers === NOT_READ ? NOT_READ : closeStatus.period_status}</code>.{' '}
                {blockers === NOT_READ
                  ? 'No se leyó el diagnóstico de cierre: no se sabe si hay bloqueos.'
                  : closeStatus.can_close
                  ? 'Sin bloqueos activos. Puedes ejecutar cierre preliminar (soft-close) o definitivo (hard-close).'
                  : `Existen ${closeStatus.blockers.length} bloqueo(s) que impiden el cierre definitivo (MNE-FUN-044).`}
              </Alert>

              <Grid container spacing={2}>
                <Grid size={{ xs: 12, md: 6 }}>
                  <Card variant="outlined">
                    <CardHeader title={`Bloqueos (${blockers})`} avatar={<ShieldAlert size={18} />} />
                    <CardContent sx={{ pt: 0 }}>
                      {blockers === NOT_READ ? (
                        <Typography variant="body2" color="text.secondary">No se leyeron.</Typography>
                      ) : closeStatus.blockers.length === 0 ? (
                        <Typography variant="body2" color="text.secondary">Ningún bloqueo pendiente.</Typography>
                      ) : (
                        <Stack spacing={1.25}>
                          {closeStatus.blockers.map((b) => (
                            <Box key={b.code} sx={{ p: 1.25, borderRadius: 1.5, border: 1, borderColor: 'error.light' }}>
                              <Stack direction="row" justifyContent="space-between" spacing={1} alignItems="center">
                                <Typography variant="subtitle2">{b.label}</Typography>
                                <Button size="small" onClick={() => resolveBlockerDemo(b.code)}>Resolver (demo)</Button>
                              </Stack>
                              <Typography variant="caption" color="text.secondary">{b.detail}</Typography>
                            </Box>
                          ))}
                        </Stack>
                      )}
                    </CardContent>
                  </Card>
                </Grid>

                <Grid size={{ xs: 12, md: 6 }}>
                  <Card variant="outlined">
                    <CardHeader title={`Advertencias (${counted(closeStatus.warnings.length, 'close')}) y verificaciones (${counted(closeStatus.checks.length, 'close')})`} avatar={<AlertTriangle size={18} />} />
                    <CardContent sx={{ pt: 0 }}>
                      <Stack spacing={1}>
                        {closeStatus.warnings.map((w) => (
                          <Box key={w.code} sx={{ p: 1, borderRadius: 1.5, border: 1, borderColor: 'warning.light' }}>
                            <Typography variant="subtitle2">{w.label}</Typography>
                            <Typography variant="caption" color="text.secondary">{w.detail}</Typography>
                          </Box>
                        ))}
                        {closeStatus.checks.map((c) => (
                          <Stack key={c.code} direction="row" spacing={1} alignItems="center">
                            {c.status === 'passed' ? <CheckCircle2 size={16} color="#00A76F" /> : <AlertTriangle size={16} color="#FFAB00" />}
                            <Typography variant="body2">{c.label}</Typography>
                          </Stack>
                        ))}
                      </Stack>
                    </CardContent>
                  </Card>
                </Grid>
              </Grid>

              <Stack direction="row" spacing={1.5} flexWrap="wrap" useFlexGap>
                <Button variant="outlined" disabled={!closeStatus.can_close || closeStatus.period_status === 'hard_closed'} onClick={() => runPeriodClose('soft')}>
                  Cierre preliminar (soft-close)
                </Button>
                <Button
                  variant="contained"
                  color="error"
                  startIcon={<Lock size={15} />}
                  disabled={!closeStatus.can_close || closeStatus.period_status === 'hard_closed'}
                  onClick={() => runPeriodClose('hard')}
                >
                  Cierre definitivo (hard-close · irreversible)
                </Button>
              </Stack>
            </Stack>
          </CardContent>
        )}
      </Card>

      <Dialog open={accountDialog} onClose={() => setAccountDialog(false)} maxWidth="xs" fullWidth>
        <DialogTitle>{editAcc ? `Editar cuenta ${editAcc.code}` : 'Nueva cuenta contable'}</DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ mt: 1 }}>
            <TextField label="Código" disabled={Boolean(editAcc)} value={newAcc.code} onChange={(e) => setNewAcc({ ...newAcc, code: e.target.value })} placeholder="6025-01" fullWidth />
            <TextField label="Nombre" value={newAcc.name} onChange={(e) => setNewAcc({ ...newAcc, name: e.target.value })} placeholder="Honorarios legales" fullWidth />
            {!editAcc && (
              <TextField select label="Tipo" value={newAcc.account_type} onChange={(e) => setNewAcc({ ...newAcc, account_type: e.target.value as AccountItem['account_type'] })} fullWidth>
                <MenuItem value="asset">Activo (asset)</MenuItem>
                <MenuItem value="liability">Pasivo (liability)</MenuItem>
                <MenuItem value="equity">Capital (equity)</MenuItem>
                <MenuItem value="revenue">Ingreso (revenue)</MenuItem>
                <MenuItem value="expense">Gasto (expense)</MenuItem>
              </TextField>
            )}
            <TextField label="Código agrupador SAT" value={newAcc.sat_code} onChange={(e) => setNewAcc({ ...newAcc, sat_code: e.target.value })} placeholder="601.32" fullWidth />
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setAccountDialog(false)}>Cancelar</Button>
          <Button variant="contained" onClick={handleSaveAccount}>{editAcc ? 'Guardar cambios' : 'Crear cuenta'}</Button>
        </DialogActions>
      </Dialog>

      <Dialog open={entryDialog} onClose={() => setEntryDialog(false)} maxWidth="md" fullWidth>
        <DialogTitle>Nueva póliza multi-línea (partida doble)</DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ mt: 1 }}>
            <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5}>
              <TextField label="Fecha" type="date" value={entryDate} onChange={(e) => setEntryDate(e.target.value)} InputLabelProps={{ shrink: true }} sx={{ width: { sm: 180 } }} />
              <TextField label="Concepto general" value={entryDesc} onChange={(e) => setEntryDesc(e.target.value)} placeholder="Pago de servicio profesional con IVA 16%" fullWidth />
            </Stack>

            <Stack spacing={1}>
              {draftLines.map((ln, idx) => (
                <Stack key={idx} direction={{ xs: 'column', sm: 'row' }} spacing={1} alignItems={{ sm: 'center' }}>
                  <TextField
                    select
                    size="small"
                    label="Cuenta"
                    value={ln.account_code}
                    onChange={(e) =>
                      setDraftLines((prev) => prev.map((r, i) => (i === idx ? { ...r, account_code: e.target.value } : r)))
                    }
                    sx={{ flex: 2.2 }}
                  >
                    {postableAccounts.map((a) => (
                      <MenuItem key={a.code} value={a.code}>{a.code} · {a.name}</MenuItem>
                    ))}
                  </TextField>
                  <TextField
                    size="small"
                    label="Cargo"
                    type="number"
                    value={ln.debit}
                    onChange={(e) =>
                      setDraftLines((prev) => prev.map((r, i) => (i === idx ? { ...r, debit: e.target.value, credit: e.target.value ? '' : r.credit } : r)))
                    }
                    sx={{ width: { sm: 120 } }}
                  />
                  <TextField
                    size="small"
                    label="Abono"
                    type="number"
                    value={ln.credit}
                    onChange={(e) =>
                      setDraftLines((prev) => prev.map((r, i) => (i === idx ? { ...r, credit: e.target.value, debit: e.target.value ? '' : r.debit } : r)))
                    }
                    sx={{ width: { sm: 120 } }}
                  />
                  <TextField
                    size="small"
                    label="Referencia"
                    value={ln.memo}
                    onChange={(e) =>
                      setDraftLines((prev) => prev.map((r, i) => (i === idx ? { ...r, memo: e.target.value } : r)))
                    }
                    sx={{ flex: 1.2 }}
                  />
                  <IconButton
                    size="small"
                    disabled={draftLines.length <= 2}
                    onClick={() => setDraftLines((prev) => prev.filter((_, i) => i !== idx))}
                  >
                    <Trash2 size={15} />
                  </IconButton>
                </Stack>
              ))}
              <Button
                size="small"
                variant="outlined"
                startIcon={<Plus size={14} />}
                sx={{ alignSelf: 'flex-start' }}
                onClick={() =>
                  setDraftLines((prev) => [...prev, { account_code: postableAccounts[0]?.code || '1020-01', debit: '', credit: '', memo: '' }])
                }
              >
                Agregar partida
              </Button>
            </Stack>

            <Alert severity={totals.balanced ? 'success' : 'warning'} variant="outlined">
              Debe: <strong className="mono-num">{formatMoney(totals.deb, activeEntity.currency)}</strong> · Haber:{' '}
              <strong className="mono-num">{formatMoney(totals.cred, activeEntity.currency)}</strong> · Diferencia:{' '}
              <strong className="mono-num">{formatMoney(totals.diff, activeEntity.currency)}</strong>
            </Alert>
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setEntryDialog(false)}>Cancelar</Button>
          <Button variant="contained" onClick={handleCreateEntry} disabled={!entryDesc.trim() || !totals.balanced}>
            Guardar borrador
          </Button>
        </DialogActions>
      </Dialog>
    </Stack>
  );
};
