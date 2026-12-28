import React from 'react';
import { describe, it, expect, afterEach } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { AppProvider, useApp } from '@/context/AppContext';
import { API_CONFIG_STORAGE_KEY } from '@/services/mnemosine-api';
import { getProfileById, isPathAllowedForProfile } from '@/config/profiles';
import { fromCfdiPreReg, generateCfdiPdfBytes } from '@/utils/cfdi-pdf';

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

const Harness: React.FC = () => {
  const {
    apiConfig,
    updateApiConfig,
    closeStatus,
    invoices,
    trialBalance,
    entities,
  } = useApp();

  return (
    <div>
      <span data-testid="mode">{apiConfig.mode}</span>
      <span data-testid="period-id">{closeStatus.period_id}</span>
      <span data-testid="invoices-count">{invoices.length}</span>
      <span data-testid="tb-count">{trialBalance.length}</span>
      <span data-testid="entities-count">{entities.length}</span>
      <button type="button" onClick={() => updateApiConfig({ mode: 'live', token: 'secret-in-memory' })}>
        switch-live
      </button>
      <button type="button" onClick={() => updateApiConfig({ mode: 'demo' })}>
        switch-demo
      </button>
    </div>
  );
};

describe('SoD route guard, live-mode state isolation, and CFDI simulation watermark', () => {
  it('blocks restricted profiles from accessing /perfil/autorizador or /ajustes', () => {
    const ejecutivo = getProfileById('ejecutivo');
    const capturista = getProfileById('capturista');
    const consejo = getProfileById('consejo');
    const autorizador = getProfileById('autorizador');

    expect(isPathAllowedForProfile(ejecutivo, '/perfil/autorizador')).toBe(false);
    expect(isPathAllowedForProfile(ejecutivo, '/ajustes')).toBe(false);
    expect(isPathAllowedForProfile(ejecutivo, '/informes')).toBe(true);

    expect(isPathAllowedForProfile(capturista, '/perfil/autorizador')).toBe(false);
    expect(isPathAllowedForProfile(capturista, '/ajustes')).toBe(false);
    expect(isPathAllowedForProfile(capturista, '/contabilidad')).toBe(true);

    expect(isPathAllowedForProfile(consejo, '/perfil/autorizador')).toBe(false);
    expect(isPathAllowedForProfile(autorizador, '/perfil/autorizador')).toBe(true);
    expect(isPathAllowedForProfile(autorizador, '/ajustes')).toBe(true);
  });

  it('clears all demo datasets when switching to live mode and never writes token to localStorage', () => {
    render(
      <AppProvider>
        <Harness />
      </AppProvider>,
    );

    // Starts in demo mode with demo data loaded
    expect(screen.getByTestId('mode').textContent).toBe('demo');
    expect(screen.getByTestId('period-id').textContent).toBe('per-2026-12-nomada');
    expect(Number(screen.getByTestId('invoices-count').textContent)).toBeGreaterThan(0);
    expect(Number(screen.getByTestId('tb-count').textContent)).toBeGreaterThan(0);

    // Switch to live mode with an ephemeral token
    act(() => {
      screen.getByText('switch-live').click();
    });

    expect(screen.getByTestId('mode').textContent).toBe('live');
    expect(screen.getByTestId('period-id').textContent).toBe('');
    expect(screen.getByTestId('invoices-count').textContent).toBe('0');
    expect(screen.getByTestId('tb-count').textContent).toBe('0');
    expect(screen.getByTestId('entities-count').textContent).toBe('0');

    // Token must NEVER appear in localStorage
    const persisted = window.localStorage.getItem(API_CONFIG_STORAGE_KEY) ?? '';
    expect(persisted).not.toContain('secret-in-memory');
    expect(persisted).not.toContain('"token"');
  });

  it('marks simulated CFDIs with explicit watermark and avoids fabricating stamps in live mode', () => {
    const samplePre = {
      id: 'pre-1',
      uuid: '12345678-1234-4123-8123-123456789012',
      tipo_comprobante: 'I' as const,
      emisor_rfc: 'AAA010101AAA',
      emisor_nombre: 'Emisor Sintetico SA',
      fecha: '2026-12-28',
      total: 1160,
      moneda: 'MXN',
      metodo_pago: 'PUE' as const,
      suggested_account: '6015-01',
      classification_reason: 'Demo',
      confidence: 0.9,
      status: 'pending' as const,
    };

    const demoModel = fromCfdiPreReg(samplePre, 'Entidad Demo', 'GIN180422KQ9', { mode: 'demo' });
    expect(demoModel.isSimulated).toBe(true);
    const pdfText = new TextDecoder().decode(generateCfdiPdfBytes(demoModel));
    expect(pdfText).toContain('SIMULACION / NO VALIDO FISCALMENTE');
    expect(pdfText).toContain('QR Simulado');

    const liveModel = fromCfdiPreReg(samplePre, 'Entidad Live', 'GIN180422KQ9', { mode: 'live' });
    expect(liveModel.isSimulated).toBe(true);
    expect(liveModel.selloCfdi).toContain('SIN TIMBRE FISCAL');
    expect(liveModel.xmlRaw).toBe('');
  });
});
