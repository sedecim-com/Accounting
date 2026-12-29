import React from 'react';
import { Alert } from '@mui/material';

/** MNE-001-1440: with real data the console reads neither the ledger's balances nor monthly figures, and says so instead of showing the demo's. */
export const FiguresNotRead: React.FC = () => (
  <Alert severity="info" variant="outlined">
    Con datos reales, la consola todavía no trae la balanza ni las cifras por mes. Pídelas en la terminal:{' '}
    <code>mnemosine report trial-balance show</code>, <code>mnemosine report balance-sheet show</code> o{' '}
    <code>mnemosine report income-statement show</code>.
  </Alert>
);
