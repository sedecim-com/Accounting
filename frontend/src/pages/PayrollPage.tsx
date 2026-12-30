import React, { useState } from 'react';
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
import { ArrowRight, Banknote, FileDown, Plus, ShieldAlert, UserMinus, Users } from 'lucide-react';
import { useApp } from '@/context/AppContext';
import { KnowledgeLinkButton, SoftLabel, formatMoney } from '@/components/SoftLabel';
import { DomainCapabilitiesButton } from '@/components/DomainCapabilitiesDrawer';
import { typed } from '@/utils/money';
import { useRowsGone } from '@/utils/rows-gone';

export const PayrollPage: React.FC = () => {
  const {
    apiConfig,
    payrollRuns,
    payPeriods,
    employees,
    advancePayrollRun,
    markPayrollPaid,
    createPayrollRun,
    addEmployee,
    terminateEmployee,
    generatePayrollFiling,
    counted,
  } = useApp();

  const [tab, setTab] = useState(0);
  const [runOpen, setRunOpen] = useState(false);
  const [periodLabel, setPeriodLabel] = useState(apiConfig.mode === 'live' ? '' : '2026-12 · Quincena 2');
  const [selectedPayPeriodId, setSelectedPayPeriodId] = useState('');
  const [runJurisdiction, setRunJurisdiction] = useState<'MX' | 'US'>('MX');

  const [empOpen, setEmpOpen] = useState(false);
  const [empName, setEmpName] = useState('');
  const [empCountry, setEmpCountry] = useState<'MX' | 'US'>('MX');
  const [empTaxId, setEmpTaxId] = useState('');
  const [empNss, setEmpNss] = useState('');
  const [empSalary, setEmpSalary] = useState('420000');

  /** The period on the form is one of those that were read, also when nobody chose another than the first. */
  const openRun = () => {
    setSelectedPayPeriodId((chosen) => chosen || payPeriods[0]?.id || '');
    setRunOpen(true);
  };
  useRowsGone(payPeriods, (was) => {
    if (selectedPayPeriodId !== was.id) return;
    setSelectedPayPeriodId('');
    setRunOpen(false);
  });

  const handleCreateRun = async () => {
    if (!periodLabel.trim()) return;
    await createPayrollRun(periodLabel.trim(), runJurisdiction, selectedPayPeriodId || payPeriods[0]?.id);
    setRunOpen(false);
  };

  const handleCreateEmp = async () => {
    if (!empName.trim()) return;
    await addEmployee({
      employee_number: `EMP-${String(employees.length + 101)}`,
      full_name: empName.trim(),
      country_code: empCountry,
      tax_id: empTaxId.trim(),
      nss_or_state: empNss.trim(),
      hire_date: new Date().toISOString().slice(0, 10),
      salary_type: 'salary',
      annual_salary: typed(empSalary),
      currency: empCountry === 'MX' ? 'MXN' : 'USD',
      status: 'active',
    });
    setEmpName('');
    setEmpTaxId('');
    setEmpNss('');
    setEmpOpen(false);
  };

  return (
    <Stack spacing={3}>
      <Stack direction={{ xs: 'column', md: 'row' }} justifyContent="space-between" alignItems={{ md: 'center' }} spacing={2}>
        <Box>
          <Typography variant="h4">Nómina México y Estados Unidos</Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
            Dominio 06 · Corridas separadas en cálculo, aprobación, contabilización y pago, más expediente laboral y entregables.
          </Typography>
        </Box>
        <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
          <KnowledgeLinkButton label="Guía 06" docId="guia-06-nomina" />
          <DomainCapabilitiesButton domainCode="06" />
          <Button size="small" variant="contained" startIcon={<Plus size={15} />} onClick={openRun}>
            Nueva corrida
          </Button>
        </Stack>
      </Stack>

      <Alert severity="warning" variant="outlined" icon={<ShieldAlert size={18} />}>
        <strong>Transmisiones externas retiradas en REST (501):</strong> <code>POST /v1/payroll/imss-idse/submit</code>,{' '}
        <code>POST /v1/payroll/irs-efile/&#123;filing_id&#125;</code>, <code>GET /v1/payroll/irs-efile/status/&#123;submission_id&#125;</code> y{' '}
        <code>POST /v1/payroll/ssa-bso/submit</code> responden <code>501</code>. Genera los paquetes abajo para carga controlada.
      </Alert>

      <Card>
        <Tabs value={tab} onChange={(_, v) => setTab(v)} sx={{ px: 2, borderBottom: 1, borderColor: 'divider' }}>
          <Tab label={`Corridas de nómina (${counted(payrollRuns.length, 'payrollRuns')})`} />
          <Tab label={`Colaboradores (${counted(employees.length, 'employees')})`} />
        </Tabs>

        {tab === 0 && (
          <CardContent>
            <TableContainer>
              <Table size="small">
                <TableHead>
                  <TableRow>
                    <TableCell>Periodo</TableCell>
                    <TableCell>País</TableCell>
                    <TableCell align="right">Personal</TableCell>
                    <TableCell align="right">Bruto</TableCell>
                    <TableCell align="right">Deducciones</TableCell>
                    <TableCell align="right">Neto</TableCell>
                    <TableCell>Estado</TableCell>
                    <TableCell align="right">Flujo</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {payrollRuns.map((run) => (
                    <TableRow key={run.id} hover>
                      <TableCell sx={{ fontWeight: 600 }}>{run.period_label}</TableCell>
                      <TableCell><Chip label={run.jurisdiction} size="small" /></TableCell>
                      <TableCell align="right" className="mono-num">{run.employees_count}</TableCell>
                      <TableCell align="right" className="mono-num">{formatMoney(run.gross_total, run.currency)}</TableCell>
                      <TableCell align="right" className="mono-num">{formatMoney(run.deductions_total, run.currency)}</TableCell>
                      <TableCell align="right" className="mono-num" sx={{ fontWeight: 700 }}>{formatMoney(run.net_total, run.currency)}</TableCell>
                      <TableCell>
                        <SoftLabel color={run.status === 'posted' ? 'success' : run.status === 'approved' ? 'info' : 'warning'}>
                          {run.status === 'posted' ? 'Contabilizada' : run.status === 'approved' ? 'Aprobada' : 'Calculada'}
                        </SoftLabel>
                      </TableCell>
                      <TableCell align="right">
                        <Stack direction="row" spacing={0.5} justifyContent="flex-end">
                          {run.status !== 'posted' ? (
                            <Button size="small" variant="contained" endIcon={<ArrowRight size={14} />} onClick={() => advancePayrollRun(run.id)}>
                              {run.status === 'calculated' ? 'Aprobar' : 'Contabilizar'}
                            </Button>
                          ) : (
                            <Button size="small" variant="outlined" startIcon={<Banknote size={14} />} onClick={() => markPayrollPaid(run.id)}>
                              Marcar pagada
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
            <Stack direction="row" justifyContent="flex-end" sx={{ mb: 1.5 }}>
              <Button size="small" variant="contained" startIcon={<Plus size={14} />} onClick={() => setEmpOpen(true)}>
                Alta de colaborador
              </Button>
            </Stack>
            <TableContainer>
              <Table size="small">
                <TableHead>
                  <TableRow>
                    <TableCell>No. Emp</TableCell>
                    <TableCell>Nombre</TableCell>
                    <TableCell>País</TableCell>
                    <TableCell>RFC / SSN</TableCell>
                    <TableCell>NSS / Estado</TableCell>
                    <TableCell align="right">Salario anual</TableCell>
                    <TableCell>Estado</TableCell>
                    <TableCell align="right">Acción</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {employees.map((emp) => (
                    <TableRow key={emp.id} hover>
                      <TableCell className="mono-num">{emp.employee_number}</TableCell>
                      <TableCell sx={{ fontWeight: 600 }}>{emp.full_name}</TableCell>
                      <TableCell><Chip label={emp.country_code} size="small" variant="outlined" /></TableCell>
                      <TableCell className="mono-num">{emp.tax_id}</TableCell>
                      <TableCell className="mono-num">{emp.nss_or_state}</TableCell>
                      <TableCell align="right" className="mono-num">{formatMoney(emp.annual_salary, emp.currency)}</TableCell>
                      <TableCell>
                        <SoftLabel color={emp.status === 'active' ? 'success' : 'default'}>{emp.status}</SoftLabel>
                      </TableCell>
                      <TableCell align="right">
                        {emp.status === 'active' && (
                          <Button size="small" color="error" startIcon={<UserMinus size={13} />} onClick={() => terminateEmployee(emp.id)}>
                            Baja
                          </Button>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </TableContainer>
          </CardContent>
        )}
      </Card>

      <Grid container spacing={2}>
        <Grid size={{ xs: 12, md: 6 }}>
          <Card variant="outlined">
            <CardHeader title="Entregables México (IMSS / SUA / CFDI Nómina)" avatar={<Users size={18} />} />
            <CardContent sx={{ pt: 0 }}>
              <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>
                Genera paquetes listos para revisión y carga manual en portales oficiales del IMSS/SAT:
              </Typography>
              <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
                <Button size="small" variant="outlined" startIcon={<FileDown size={14} />} onClick={() => generatePayrollFiling('SUA')}>
                  Generar SUA
                </Button>
                <Button size="small" variant="outlined" startIcon={<FileDown size={14} />} onClick={() => generatePayrollFiling('IMSS-IDSE')}>
                  Lote IMSS-IDSE
                </Button>
              </Stack>
            </CardContent>
          </Card>
        </Grid>
        <Grid size={{ xs: 12, md: 6 }}>
          <Card variant="outlined">
            <CardHeader title="Entregables Estados Unidos (941 / 940 / W-2 / NACHA)" avatar={<Users size={18} />} />
            <CardContent sx={{ pt: 0 }}>
              <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5 }}>
                Prepara formularios federales y dispersión ACH NACHA (el envío electrónico directo IRS/SSA es 501):
              </Typography>
              <Stack direction="row" spacing={1} flexWrap="wrap" useFlexGap>
                <Button size="small" variant="outlined" startIcon={<FileDown size={14} />} onClick={() => generatePayrollFiling('Form-941')}>Form 941</Button>
                <Button size="small" variant="outlined" startIcon={<FileDown size={14} />} onClick={() => generatePayrollFiling('Form-940')}>Form 940</Button>
                <Button size="small" variant="outlined" startIcon={<FileDown size={14} />} onClick={() => generatePayrollFiling('W-2')}>W-2</Button>
                <Button size="small" variant="outlined" startIcon={<FileDown size={14} />} onClick={() => generatePayrollFiling('NACHA')}>ACH NACHA</Button>
              </Stack>
            </CardContent>
          </Card>
        </Grid>
      </Grid>

      <Dialog open={runOpen} onClose={() => setRunOpen(false)} maxWidth="xs" fullWidth>
        <DialogTitle>Nueva corrida de nómina</DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ mt: 1 }}>
            {apiConfig.mode === 'live' && (
              <TextField
                select
                label="Periodo de nómina (pay_period_id)"
                value={selectedPayPeriodId || payPeriods[0]?.id || ''}
                onChange={(e) => setSelectedPayPeriodId(e.target.value)}
                helperText={
                  payPeriods.length === 0
                    ? 'Sincroniza /v1/payroll/pay-periods en Ajustes para seleccionar un UUID válido.'
                    : 'UUID requerido por POST /v1/payroll/pay-runs.'
                }
                fullWidth
              >
                {payPeriods.map((pp) => (
                  <MenuItem key={pp.id} value={pp.id}>
                    {pp.period_start} → {pp.period_end} ({pp.id.slice(0, 8)}…)
                  </MenuItem>
                ))}
              </TextField>
            )}
            <TextField label="Etiqueta / notas del periodo" value={periodLabel} onChange={(e) => setPeriodLabel(e.target.value)} fullWidth />
            <TextField select label="Jurisdicción" value={runJurisdiction} onChange={(e) => setRunJurisdiction(e.target.value as 'MX' | 'US')} fullWidth>
              <MenuItem value="MX">México (MXN · ISR Art. 96 / IMSS)</MenuItem>
              <MenuItem value="US">Estados Unidos (USD · Federal / FICA)</MenuItem>
            </TextField>
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setRunOpen(false)}>Cancelar</Button>
          <Button variant="contained" onClick={handleCreateRun}>Calcular corrida</Button>
        </DialogActions>
      </Dialog>

      <Dialog open={empOpen} onClose={() => setEmpOpen(false)} maxWidth="xs" fullWidth>
        <DialogTitle>Alta de colaborador</DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ mt: 1 }}>
            <TextField label="Nombre completo" value={empName} onChange={(e) => setEmpName(e.target.value)} fullWidth />
            <TextField select label="País" value={empCountry} onChange={(e) => setEmpCountry(e.target.value as 'MX' | 'US')} fullWidth>
              <MenuItem value="MX">México (MXN)</MenuItem>
              <MenuItem value="US">Estados Unidos (USD)</MenuItem>
            </TextField>
            <TextField label={empCountry === 'MX' ? 'RFC' : 'SSN / TIN'} value={empTaxId} onChange={(e) => setEmpTaxId(e.target.value)} fullWidth />
            <TextField label={empCountry === 'MX' ? 'NSS' : 'Estado (ej. TX)'} value={empNss} onChange={(e) => setEmpNss(e.target.value)} fullWidth />
            <TextField label={`Salario anual (${empCountry === 'MX' ? 'MXN' : 'USD'})`} type="number" value={empSalary} onChange={(e) => setEmpSalary(e.target.value)} fullWidth />
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setEmpOpen(false)}>Cancelar</Button>
          <Button variant="contained" onClick={handleCreateEmp} disabled={!empName.trim()}>Registrar</Button>
        </DialogActions>
      </Dialog>
    </Stack>
  );
};
