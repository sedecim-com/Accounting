import React from 'react';
import {
  Box,
  Button,
  Card,
  Chip,
  MenuItem,
  Stack,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  Typography,
} from '@mui/material';
import { alpha } from '@mui/material/styles';
import { Calendar, RotateCcw } from 'lucide-react';
import {
  DEFAULT_PERIOD_FILTER,
  MONTH_NAMES_ES,
  describePeriodFilter,
  type PeriodFilterMode,
  type PeriodFilterValue,
} from '@/utils/period-filter';

interface PeriodFilterBarProps {
  value: PeriodFilterValue;
  onChange: (next: PeriodFilterValue) => void;
  years?: number[];
  /** A dash when nobody read how many there are. */
  resultCount?: number | string;
  resultLabel?: string;
}

export const PeriodFilterBar: React.FC<PeriodFilterBarProps> = ({
  value,
  onChange,
  years = [2026, 2025, 2024],
  resultCount,
  resultLabel = 'registros',
}) => {
  const handleMode = (_: React.MouseEvent<HTMLElement>, mode: PeriodFilterMode | null) => {
    if (!mode) return;
    onChange({ ...value, mode });
  };

  return (
    <Card sx={{ p: 2, borderRadius: '14px' }}>
      <Stack spacing={1.25}>
        <Stack direction={{ xs: 'column', lg: 'row' }} spacing={1.5} alignItems={{ lg: 'center' }} justifyContent="space-between">
          <Stack direction="row" spacing={1.25} alignItems="center" flexWrap="wrap" useFlexGap>
            <Box
              sx={{
                width: 30,
                height: 30,
                borderRadius: '8px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                bgcolor: (t) => alpha(t.palette.primary.main, 0.12),
                color: 'primary.main',
              }}
            >
              <Calendar size={16} />
            </Box>
            <Typography variant="subtitle2" sx={{ fontSize: '0.84rem', fontWeight: 700 }}>
              Filtro temporal
            </Typography>
            <ToggleButtonGroup
              size="small"
              exclusive
              color="primary"
              value={value.mode}
              onChange={handleMode}
              aria-label="Tipo de filtro de periodo"
              sx={{
                '& .MuiToggleButton-root': {
                  textTransform: 'none',
                  fontWeight: 600,
                  fontSize: '0.78rem',
                  px: 1.5,
                  borderColor: 'divider',
                },
              }}
            >
              <ToggleButton value="all">Todo</ToggleButton>
              <ToggleButton value="year">Año</ToggleButton>
              <ToggleButton value="quarter">Trimestre</ToggleButton>
              <ToggleButton value="month">Mes</ToggleButton>
              <ToggleButton value="custom">Periodo</ToggleButton>
            </ToggleButtonGroup>
          </Stack>

          <Stack direction="row" spacing={1} alignItems="center" flexWrap="wrap" useFlexGap>
            {(value.mode === 'year' || value.mode === 'quarter' || value.mode === 'month') && (
              <TextField
                select
                size="small"
                label="Año"
                value={value.year}
                onChange={(e) => onChange({ ...value, year: Number(e.target.value) })}
                sx={{ minWidth: 96 }}
              >
                {years.map((y) => (
                  <MenuItem key={y} value={y}>{y}</MenuItem>
                ))}
              </TextField>
            )}

            {value.mode === 'quarter' && (
              <TextField
                select
                size="small"
                label="Trimestre"
                value={value.quarter}
                onChange={(e) => onChange({ ...value, quarter: Number(e.target.value) as 1 | 2 | 3 | 4 })}
                sx={{ minWidth: 165 }}
              >
                <MenuItem value={1}>Q1 · Ene – Mar</MenuItem>
                <MenuItem value={2}>Q2 · Abr – Jun</MenuItem>
                <MenuItem value={3}>Q3 · Jul – Sep</MenuItem>
                <MenuItem value={4}>Q4 · Oct – Dic</MenuItem>
              </TextField>
            )}

            {value.mode === 'month' && (
              <TextField
                select
                size="small"
                label="Mes"
                value={value.month}
                onChange={(e) => onChange({ ...value, month: Number(e.target.value) })}
                sx={{ minWidth: 145 }}
              >
                {MONTH_NAMES_ES.map((m, idx) => (
                  <MenuItem key={m} value={idx + 1}>{String(idx + 1).padStart(2, '0')} · {m}</MenuItem>
                ))}
              </TextField>
            )}

            {value.mode === 'custom' && (
              <>
                <TextField
                  size="small"
                  type="date"
                  label="Desde"
                  value={value.from}
                  onChange={(e) => onChange({ ...value, from: e.target.value })}
                  InputLabelProps={{ shrink: true }}
                  sx={{ width: 155 }}
                />
                <TextField
                  size="small"
                  type="date"
                  label="Hasta"
                  value={value.to}
                  onChange={(e) => onChange({ ...value, to: e.target.value })}
                  InputLabelProps={{ shrink: true }}
                  sx={{ width: 155 }}
                />
              </>
            )}

            {value.mode !== 'all' && (
              <Button
                size="small"
                variant="text"
                startIcon={<RotateCcw size={13} />}
                onClick={() => onChange(DEFAULT_PERIOD_FILTER)}
              >
                Limpiar
              </Button>
            )}
          </Stack>
        </Stack>

        <Stack direction="row" spacing={1} alignItems="center" justifyContent="space-between" flexWrap="wrap" useFlexGap>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
            <Chip label={describePeriodFilter(value)} size="small" color={value.mode === 'all' ? 'default' : 'primary'} variant="outlined" />
            {resultCount !== undefined && (
              <Typography variant="caption" color="text.secondary" className="mono-num">
                {resultCount} {resultLabel} en el corte
              </Typography>
            )}
          </Box>
        </Stack>
      </Stack>
    </Card>
  );
};
