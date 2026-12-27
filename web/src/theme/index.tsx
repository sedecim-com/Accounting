import React, { createContext, useContext, useMemo, useState } from 'react';
import { ThemeProvider as MuiThemeProvider, createTheme, alpha } from '@mui/material/styles';
import CssBaseline from '@mui/material/CssBaseline';
import GlobalStyles from '@mui/material/GlobalStyles';

interface ThemeModeContextValue {
  mode: 'light' | 'dark';
  toggleMode: () => void;
}

const ThemeModeContext = createContext<ThemeModeContextValue>({
  mode: 'light',
  toggleMode: () => {},
});

export const useThemeMode = () => useContext(ThemeModeContext);

/**
 * Mnemosine House Tokens (aligned with src/gateway/public/design/tokens.json):
 * - Warm ledger paper (#F7F7F4), crisp surface (#FFFFFF), ruled band (#EFEFEA)
 * - Slate ink (#1B2026 / #4E5866), focus navy (#2C4E80)
 * - Fixed accounting semantic tones:
 *   info (#2C4E80), balanced (#37684D), pending (#83611A), blocked (#A63D2F)
 */
export const AppThemeProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [mode, setMode] = useState<'light' | 'dark'>(() => {
    return localStorage.getItem('mnemosine_theme_mode') === 'dark' ? 'dark' : 'light';
  });

  const toggleMode = () => {
    setMode((prev) => {
      const next = prev === 'light' ? 'dark' : 'light';
      localStorage.setItem('mnemosine_theme_mode', next);
      return next;
    });
  };

  const theme = useMemo(() => {
    const isLight = mode === 'light';
    return createTheme({
      palette: {
        mode,
        primary: {
          main: isLight ? '#2C4E80' : '#6D9BE0',
          light: '#5A7DB2',
          dark: '#1E385E',
          contrastText: '#FFFFFF',
        },
        secondary: {
          main: isLight ? '#37684D' : '#5EA87E',
          light: '#5B9173',
          dark: '#254B36',
          contrastText: '#FFFFFF',
        },
        info: {
          main: isLight ? '#2C4E80' : '#6D9BE0',
          light: '#E3EAF4',
          dark: '#1D375E',
        },
        success: {
          main: isLight ? '#37684D' : '#5EA87E',
          light: '#E2EEE7',
          dark: '#234935',
        },
        warning: {
          main: isLight ? '#9A6B12' : '#E0AE4C',
          light: '#F4ECD9',
          dark: '#83611A',
        },
        error: {
          main: isLight ? '#A63D2F' : '#E07062',
          light: '#F5E6E2',
          dark: '#7D2B20',
        },
        background: isLight
          ? { default: '#F7F7F4', paper: '#FFFFFF' }
          : { default: '#11161C', paper: '#181F27' },
        text: isLight
          ? { primary: '#1B2026', secondary: '#4E5866' }
          : { primary: '#EEF2F6', secondary: '#9AA6B5' },
        divider: isLight ? '#D8DBE0' : '#2A3441',
      },
      shape: { borderRadius: 10 },
      typography: {
        fontFamily: '"Public Sans", "IBM Plex Sans", system-ui, -apple-system, "Segoe UI", sans-serif',
        h3: { fontWeight: 700, letterSpacing: '-0.025em' },
        h4: { fontWeight: 700, letterSpacing: '-0.02em' },
        h5: { fontWeight: 700, letterSpacing: '-0.015em' },
        h6: { fontWeight: 700 },
        subtitle1: { fontWeight: 600 },
        subtitle2: { fontWeight: 600 },
        button: { textTransform: 'none', fontWeight: 600 },
      },
      components: {
        MuiCard: {
          defaultProps: { elevation: 0 },
          styleOverrides: {
            root: ({ theme: t }) => ({
              borderRadius: 12,
              border: `1px solid ${t.palette.divider}`,
              boxShadow:
                t.palette.mode === 'light'
                  ? '0 1px 2px rgba(27, 32, 38, 0.04)'
                  : '0 4px 16px rgba(0, 0, 0, 0.28)',
            }),
          },
        },
        MuiButton: {
          defaultProps: { disableElevation: true },
          styleOverrides: {
            root: { borderRadius: 8, fontWeight: 600 },
          },
        },
        MuiTableHead: {
          styleOverrides: {
            root: ({ theme: t }) => ({
              '& .MuiTableCell-head': {
                backgroundColor: t.palette.mode === 'light' ? '#EFEFEA' : alpha('#FFFFFF', 0.04),
                fontWeight: 700,
                fontSize: '0.76rem',
                letterSpacing: '0.02em',
                color: t.palette.text.secondary,
                borderBottom: `1px solid ${t.palette.divider}`,
              },
            }),
          },
        },
        MuiTableCell: {
          styleOverrides: {
            root: ({ theme: t }) => ({
              borderBottom: `1px solid ${t.palette.mode === 'light' ? '#E7E9EC' : '#252E3A'}`,
            }),
          },
        },
        MuiChip: {
          styleOverrides: {
            root: { borderRadius: 6, fontWeight: 600 },
          },
        },
        MuiTab: {
          styleOverrides: {
            root: { textTransform: 'none', fontWeight: 600, minHeight: 44 },
          },
        },
      },
    });
  }, [mode]);

  return (
    <ThemeModeContext.Provider value={{ mode, toggleMode }}>
      <MuiThemeProvider theme={theme}>
        <CssBaseline />
        <GlobalStyles
          styles={{
            '.mono-num': {
              fontFamily: '"JetBrains Mono", "IBM Plex Mono", ui-monospace, SFMono-Regular, monospace',
              fontVariantNumeric: 'tabular-nums',
            },
          }}
        />
        {children}
      </MuiThemeProvider>
    </ThemeModeContext.Provider>
  );
};
