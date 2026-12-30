import React from 'react';
import { Alert } from '@mui/material';

/** MNE-001-1440: with real data the console reads neither the ledger's balances, nor monthly figures, nor what is owed and since when, and says so instead of showing the demo's or adding up a page of documents. */
export const FiguresNotRead: React.FC = () => (
  <Alert severity="info" variant="outlined">
    Con datos reales, la consola todavía no trae la balanza, las cifras por mes ni los saldos por cobrar y por pagar con su antigüedad. Pídelos en la terminal:{' '}
    <code>mnemosine report trial-balance show</code>, <code>mnemosine report balance-sheet show</code>,{' '}
    <code>mnemosine report income-statement show</code>, <code>mnemosine report aged-receivable show</code> o{' '}
    <code>mnemosine report aged-payable show</code>.
  </Alert>
);
