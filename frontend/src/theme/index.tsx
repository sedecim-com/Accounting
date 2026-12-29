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

const SLATE_GREY = {
  50: '#FCFDFD',
  100: '#F9FAFB',
  200: '#F4F6F8',
  300: '#DFE3E8',
  400: '#C4CDD5',
  500: '#919EAB',
  600: '#637381',
  700: '#454F5B',
  800: '#1C252E',
  900: '#141A21',
};

export const AppThemeProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [mode, setMode] = useState<'light' | 'dark'>(() => {
    const saved = localStorage.getItem('mnemosyne_theme_mode') ?? localStorage.getItem('mnemosine_theme_mode');
    return saved === 'dark' ? 'dark' : 'light';
  });

  const toggleMode = () => {
    setMode((prev) => {
      const next = prev === 'light' ? 'dark' : 'light';
      localStorage.setItem('mnemosyne_theme_mode', next);
      return next;
    });
  };

  const theme = useMemo(() => {
    const isLight = mode === 'light';
    const subtleDivider = alpha(SLATE_GREY[500], 0.2);
    const cardShadow = isLight
      ? `0 0 2px 0 ${alpha(SLATE_GREY[500], 0.2)}, 0 12px 24px -4px ${alpha(SLATE_GREY[500], 0.12)}`
      : `0 0 2px 0 ${alpha('#000000', 0.24)}, 0 12px 24px -4px ${alpha('#000000', 0.28)}`;
    const dropdownShadow = isLight
      ? `0 0 2px 0 ${alpha(SLATE_GREY[500], 0.24)}, -20px 20px 40px -4px ${alpha(SLATE_GREY[500], 0.24)}`
      : `0 0 2px 0 ${alpha('#000000', 0.28)}, -20px 20px 40px -4px ${alpha('#000000', 0.42)}`;

    return createTheme({
      palette: {
        mode,
        grey: SLATE_GREY,
        primary: {
          main: '#00A76F',
          light: '#5BE49B',
          dark: '#007867',
          contrastText: '#FFFFFF',
        },
        secondary: {
          main: '#8E33FF',
          light: '#C684FF',
          dark: '#5119B7',
          contrastText: '#FFFFFF',
        },
        info: {
          main: '#00B8D9',
          light: '#61F3F3',
          dark: '#006C9C',
          contrastText: '#FFFFFF',
        },
        success: {
          main: '#22C55E',
          light: '#77ED8B',
          dark: '#118D57',
          contrastText: '#FFFFFF',
        },
        warning: {
          main: '#FFAB00',
          light: '#FFD666',
          dark: '#B76E00',
          contrastText: SLATE_GREY[800],
        },
        error: {
          main: '#FF5630',
          light: '#FFAC82',
          dark: '#B71D18',
          contrastText: '#FFFFFF',
        },
        background: isLight
          ? { default: '#FFFFFF', paper: '#FFFFFF' }
          : { default: SLATE_GREY[900], paper: SLATE_GREY[800] },
        text: isLight
          ? { primary: SLATE_GREY[800], secondary: SLATE_GREY[600], disabled: SLATE_GREY[500] }
          : { primary: '#FFFFFF', secondary: SLATE_GREY[500], disabled: SLATE_GREY[600] },
        divider: subtleDivider,
        action: {
          hover: alpha(SLATE_GREY[500], 0.08),
          selected: alpha(SLATE_GREY[500], 0.16),
          focus: alpha(SLATE_GREY[500], 0.24),
          disabledBackground: alpha(SLATE_GREY[500], 0.24),
        },
      },
      shape: { borderRadius: 10 },
      typography: {
        fontFamily: '"Public Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
        h3: { fontWeight: 700, letterSpacing: '-0.025em', lineHeight: 1.3 },
        h4: { fontWeight: 700, letterSpacing: '-0.02em', lineHeight: 1.35 },
        h5: { fontWeight: 700, letterSpacing: '-0.015em', lineHeight: 1.4 },
        h6: { fontWeight: 700, lineHeight: 1.45 },
        subtitle1: { fontWeight: 600 },
        subtitle2: { fontWeight: 600 },
        overline: { fontWeight: 700, letterSpacing: '0.07em', fontSize: '0.6875rem' },
        button: { textTransform: 'none', fontWeight: 700 },
      },
      components: {
        MuiCssBaseline: {
          styleOverrides: {
            body: {
              WebkitFontSmoothing: 'antialiased',
              MozOsxFontSmoothing: 'grayscale',
            },
          },
        },
        MuiPaper: {
          defaultProps: { elevation: 0 },
          styleOverrides: {
            root: {
              backgroundImage: 'none',
            },
            outlined: {
              borderColor: subtleDivider,
            },
          },
        },
        MuiCard: {
          defaultProps: { elevation: 0 },
          styleOverrides: {
            root: ({ ownerState }) => ({
              borderRadius: ownerState.variant === 'outlined' ? 12 : 16,
              backgroundImage: 'none',
              position: 'relative',
              border: ownerState.variant === 'outlined' ? `1px solid ${subtleDivider}` : 'none',
              boxShadow: ownerState.variant === 'outlined' ? 'none' : cardShadow,
            }),
          },
        },
        MuiCardHeader: {
          styleOverrides: {
            root: { padding: '20px 24px 16px' },
            title: { fontSize: '1.05rem', fontWeight: 700 },
            subheader: { fontSize: '0.82rem', marginTop: 2 },
          },
        },
        MuiButton: {
          defaultProps: { disableElevation: true },
          styleOverrides: {
            root: {
              borderRadius: 8,
              fontWeight: 700,
              transition: 'background-color 150ms ease, border-color 150ms ease, box-shadow 150ms ease',
            },
            containedPrimary: {
              '&:hover': {
                backgroundColor: '#007867',
                boxShadow: `0 8px 16px 0 ${alpha('#00A76F', 0.24)}`,
              },
            },
            containedInherit: {
              backgroundColor: isLight ? SLATE_GREY[800] : '#FFFFFF',
              color: isLight ? '#FFFFFF' : SLATE_GREY[800],
              '&:hover': {
                backgroundColor: isLight ? SLATE_GREY[700] : SLATE_GREY[300],
              },
            },
            outlined: {
              borderColor: alpha(SLATE_GREY[500], 0.32),
              '&:hover': {
                borderColor: 'currentColor',
                backgroundColor: alpha(SLATE_GREY[500], 0.08),
              },
            },
          },
        },
        MuiIconButton: {
          styleOverrides: {
            root: {
              transition: 'background-color 150ms ease, transform 150ms ease',
            },
          },
        },
        MuiOutlinedInput: {
          styleOverrides: {
            root: {
              borderRadius: 8,
              '& .MuiOutlinedInput-notchedOutline': {
                borderColor: alpha(SLATE_GREY[500], 0.24),
              },
              '&:hover .MuiOutlinedInput-notchedOutline': {
                borderColor: isLight ? SLATE_GREY[800] : '#FFFFFF',
              },
              '&.Mui-focused .MuiOutlinedInput-notchedOutline': {
                borderWidth: 1.5,
              },
            },
          },
        },
        MuiTableHead: {
          styleOverrides: {
            root: {
              '& .MuiTableCell-head': {
                backgroundColor: isLight ? SLATE_GREY[200] : '#28323D',
                fontWeight: 600,
                fontSize: '0.78rem',
                letterSpacing: '0.01em',
                color: isLight ? SLATE_GREY[600] : SLATE_GREY[400],
                borderBottom: 'none',
                paddingTop: 12,
                paddingBottom: 12,
                '&:first-of-type': { borderTopLeftRadius: 8, borderBottomLeftRadius: 8 },
                '&:last-of-type': { borderTopRightRadius: 8, borderBottomRightRadius: 8 },
              },
            },
          },
        },
        MuiTableRow: {
          styleOverrides: {
            root: {
              '&.MuiTableRow-hover:hover': {
                backgroundColor: alpha(SLATE_GREY[500], 0.06),
              },
            },
          },
        },
        MuiTableCell: {
          styleOverrides: {
            root: {
              borderBottom: `1px dashed ${subtleDivider}`,
            },
          },
        },
        MuiChip: {
          styleOverrides: {
            root: {
              borderRadius: 8,
              fontWeight: 600,
            },
            outlined: {
              borderColor: alpha(SLATE_GREY[500], 0.32),
            },
          },
        },
        MuiTabs: {
          styleOverrides: {
            indicator: {
              backgroundColor: isLight ? SLATE_GREY[800] : '#FFFFFF',
              height: 2,
              borderRadius: 2,
            },
          },
        },
        MuiTab: {
          styleOverrides: {
            root: {
              textTransform: 'none',
              fontWeight: 600,
              minHeight: 46,
              color: isLight ? SLATE_GREY[600] : SLATE_GREY[500],
              '&.Mui-selected': {
                color: isLight ? SLATE_GREY[800] : '#FFFFFF',
                fontWeight: 700,
              },
            },
          },
        },
        MuiDialog: {
          styleOverrides: {
            paper: {
              borderRadius: 16,
              boxShadow: dropdownShadow,
            },
          },
        },
        MuiPopover: {
          styleOverrides: {
            paper: {
              borderRadius: 10,
              boxShadow: dropdownShadow,
              border: `1px solid ${alpha(SLATE_GREY[500], 0.12)}`,
            },
          },
        },
        MuiAlert: {
          styleOverrides: {
            root: {
              borderRadius: 10,
            },
            standardInfo: {
              backgroundColor: alpha('#00B8D9', isLight ? 0.1 : 0.16),
              color: isLight ? '#003768' : '#CAFDF5',
            },
            standardSuccess: {
              backgroundColor: alpha('#22C55E', isLight ? 0.1 : 0.16),
              color: isLight ? '#065E49' : '#D3FCD2',
            },
            standardWarning: {
              backgroundColor: alpha('#FFAB00', isLight ? 0.12 : 0.18),
              color: isLight ? '#7A4100' : '#FFF5CC',
            },
            standardError: {
              backgroundColor: alpha('#FF5630', isLight ? 0.1 : 0.16),
              color: isLight ? '#7A0916' : '#FFE9D5',
            },
          },
        },
        MuiLinearProgress: {
          styleOverrides: {
            root: {
              borderRadius: 999,
              backgroundColor: alpha(SLATE_GREY[500], 0.16),
            },
            bar: {
              borderRadius: 999,
            },
          },
        },
        MuiTooltip: {
          styleOverrides: {
            tooltip: {
              borderRadius: 6,
              fontSize: '0.75rem',
              fontWeight: 500,
              backgroundColor: isLight ? SLATE_GREY[800] : SLATE_GREY[700],
            },
          },
        },
        MuiDivider: {
          styleOverrides: {
            root: {
              borderColor: subtleDivider,
            },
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
            '::selection': {
              backgroundColor: 'rgba(0, 167, 111, 0.2)',
            },
          }}
        />
        {children}
      </MuiThemeProvider>
    </ThemeModeContext.Provider>
  );
};
