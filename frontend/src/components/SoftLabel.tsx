import React from 'react';
import { useNavigate } from 'react-router-dom';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import { alpha, useTheme } from '@mui/material/styles';
import { BookOpen } from 'lucide-react';
import { toCents } from '@/utils/money';

export type LabelColor = 'default' | 'primary' | 'secondary' | 'info' | 'success' | 'warning' | 'error';

interface SoftLabelProps {
  color?: LabelColor;
  variant?: 'soft' | 'filled' | 'outlined';
  children: React.ReactNode;
  startIcon?: React.ReactNode;
  sx?: object;
}

export const SoftLabel: React.FC<SoftLabelProps> = ({
  color = 'default',
  variant = 'soft',
  children,
  startIcon,
  sx,
}) => {
  const theme = useTheme();
  const isLight = theme.palette.mode === 'light';

  const paletteColor =
    color === 'default'
      ? {
          main: theme.palette.grey[600],
          dark: theme.palette.grey[800],
          light: theme.palette.grey[300],
          contrastText: '#FFFFFF',
        }
      : theme.palette[color];

  let bg = alpha(paletteColor.main, isLight ? 0.16 : 0.22);
  let fg = isLight ? paletteColor.dark : paletteColor.light;
  let border = 'none';

  if (variant === 'filled') {
    bg = paletteColor.main;
    fg = paletteColor.contrastText;
  } else if (variant === 'outlined') {
    bg = 'transparent';
    fg = paletteColor.main;
    border = `1px solid ${alpha(paletteColor.main, 0.48)}`;
  }

  return (
    <Box
      component="span"
      sx={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 0.6,
        px: 0.95,
        py: 0.35,
        borderRadius: '6px',
        fontSize: '0.74rem',
        fontWeight: 700,
        lineHeight: 1.2,
        whiteSpace: 'nowrap',
        backgroundColor: bg,
        color: fg,
        border,
        ...sx,
      }}
    >
      {startIcon}
      {children}
    </Box>
  );
};

export const RiskBadge: React.FC<{ risk: string }> = ({ risk }) => {
  const norm = risk.toLowerCase();
  if (norm.includes('externo')) {
    return <SoftLabel color="secondary" variant="outlined">Externo</SoftLabel>;
  }
  if (norm.includes('irreversible')) {
    return <SoftLabel color="error">Irreversible</SoftLabel>;
  }
  if (norm.includes('escritura')) {
    return <SoftLabel color="warning">Escritura</SoftLabel>;
  }
  return <SoftLabel color="info">Lectura</SoftLabel>;
};

export const MethodBadge: React.FC<{ method: string }> = ({ method }) => {
  const m = method.toUpperCase();
  const color: LabelColor =
    m === 'GET' ? 'info' : m === 'POST' ? 'success' : m === 'PATCH' || m === 'PUT' ? 'warning' : 'error';
  return (
    <SoftLabel color={color} sx={{ fontFamily: '"JetBrains Mono", monospace', minWidth: 56, justifyContent: 'center' }}>
      {m}
    </SoftLabel>
  );
};

interface StatWidgetCardProps {
  title: string;
  value: string | number;
  subtitle?: string;
  color?: 'primary' | 'secondary' | 'info' | 'success' | 'warning' | 'error';
  icon: React.ReactNode;
  onClick?: () => void;
}

export const StatWidgetCard: React.FC<StatWidgetCardProps> = ({
  title,
  value,
  subtitle,
  color = 'primary',
  icon,
  onClick,
}) => {
  const theme = useTheme();
  const c = theme.palette[color];

  const strVal = String(value);
  const valueFontSize = strVal.length >= 12 ? '1.28rem' : strVal.length >= 9 ? '1.45rem' : '1.75rem';

  return (
    <Card
      onClick={onClick}
      sx={{
        p: 2.75,
        height: '100%',
        position: 'relative',
        overflow: 'hidden',
        cursor: onClick ? 'pointer' : 'default',
        transition: 'transform 160ms ease, box-shadow 160ms ease',
        '&::before': {
          content: '""',
          position: 'absolute',
          top: -36,
          right: -36,
          width: 112,
          height: 112,
          borderRadius: '50%',
          background: `radial-gradient(circle, ${alpha(c.main, 0.16)} 0%, ${alpha(c.main, 0)} 70%)`,
          pointerEvents: 'none',
        },
        '&:hover': onClick
          ? {
              transform: 'translateY(-3px)',
              boxShadow: `0 0 2px 0 ${alpha(c.main, 0.32)}, 0 16px 32px -6px ${alpha(c.main, 0.2)}`,
            }
          : undefined,
      }}
    >
      <Stack spacing={1.25}>
        <Stack direction="row" alignItems="center" justifyContent="space-between" spacing={1}>
          <Typography variant="subtitle2" color="text.secondary" sx={{ fontSize: '0.82rem', fontWeight: 600, lineHeight: 1.3 }}>
            {title}
          </Typography>
          <Box
            sx={{
              width: 42,
              height: 42,
              borderRadius: '12px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
              color: theme.palette.mode === 'light' ? c.dark : c.light,
              background: `linear-gradient(135deg, ${alpha(c.main, 0.2)} 0%, ${alpha(c.main, 0.06)} 100%)`,
            }}
          >
            {icon}
          </Box>
        </Stack>
        <Typography
          className="mono-num"
          sx={{
            fontWeight: 800,
            fontSize: valueFontSize,
            lineHeight: 1.2,
            letterSpacing: '-0.025em',
            wordBreak: 'break-word',
          }}
        >
          {value}
        </Typography>
        {subtitle && (
          <Typography variant="caption" color="text.secondary" sx={{ display: 'block', lineHeight: 1.45, fontSize: '0.76rem' }}>
            {subtitle}
          </Typography>
        )}
      </Stack>
    </Card>
  );
};

export const KnowledgeLinkButton: React.FC<{
  label?: string;
  docId?: string;
  fichaId?: string;
  domainCode?: string;
  sx?: object;
}> = ({ label = 'Guía en Obsidian', docId, fichaId, domainCode, sx }) => {
  const navigate = useNavigate();
  const handleClick = () => {
    if (fichaId) navigate(`/conocimiento/ficha/${fichaId}`);
    else if (docId) navigate(`/conocimiento/doc/${docId}`);
    else if (domainCode) navigate(`/conocimiento/fichas?dominio=${domainCode}`);
    else navigate('/conocimiento/mapa');
  };
  return (
    <Button
      size="small"
      variant="outlined"
      startIcon={<BookOpen size={15} />}
      onClick={handleClick}
      sx={sx}
    >
      {label}
    </Button>
  );
};

/** An amount nobody stated is a dash, and one whose currency nobody stated carries none. */
export function formatMoney(value: number, currency = 'MXN'): string {
  if (!Number.isFinite(Number(value))) return '—';
  return new Intl.NumberFormat('es-MX', {
    ...(currency ? { style: 'currency' as const, currency } : {}),
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(toCents(Number(value)) / 100);
}
