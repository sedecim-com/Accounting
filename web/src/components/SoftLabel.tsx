import React from 'react';
import { useNavigate } from 'react-router-dom';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import { alpha, useTheme } from '@mui/material/styles';
import { BookOpen } from 'lucide-react';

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

  let bg = alpha(paletteColor.main, isLight ? 0.14 : 0.22);
  let fg = isLight ? paletteColor.dark : paletteColor.light;
  let border = 'none';

  if (variant === 'filled') {
    bg = paletteColor.main;
    fg = paletteColor.contrastText;
  } else if (variant === 'outlined') {
    bg = 'transparent';
    fg = paletteColor.main;
    border = `1px solid ${paletteColor.main}`;
  }

  return (
    <Box
      component="span"
      sx={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 0.6,
        px: 1,
        py: 0.3,
        borderRadius: 1,
        fontSize: '0.73rem',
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
        p: 2.25,
        height: '100%',
        position: 'relative',
        overflow: 'hidden',
        cursor: onClick ? 'pointer' : 'default',
        transition: 'transform 140ms ease, border-color 140ms ease',
        '&:hover': onClick ? { transform: 'translateY(-2px)', borderColor: c.main } : undefined,
      }}
    >
      <Stack spacing={1}>
        <Stack direction="row" alignItems="center" justifyContent="space-between" spacing={1}>
          <Typography variant="subtitle2" color="text.secondary" sx={{ fontSize: '0.78rem', lineHeight: 1.3 }}>
            {title}
          </Typography>
          <Box
            sx={{
              width: 34,
              height: 34,
              borderRadius: 1.75,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
              color: c.main,
              bgcolor: alpha(c.main, 0.12),
            }}
          >
            {icon}
          </Box>
        </Stack>
        <Typography
          className="mono-num"
          sx={{
            fontWeight: 700,
            fontSize: valueFontSize,
            lineHeight: 1.2,
            letterSpacing: '-0.02em',
            wordBreak: 'break-word',
          }}
        >
          {value}
        </Typography>
        {subtitle && (
          <Typography variant="caption" color="text.secondary" sx={{ display: 'block', lineHeight: 1.4 }}>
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
}> = ({ label = 'Guía en Obsidian', docId, fichaId, domainCode }) => {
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
    >
      {label}
    </Button>
  );
};

export function formatMoney(value: number, currency = 'MXN'): string {
  return new Intl.NumberFormat('es-MX', {
    style: 'currency',
    currency,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value);
}
