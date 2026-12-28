import React from 'react';
import { describe, it, expect, afterEach } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { ThemeProvider, createTheme } from '@mui/material/styles';
import { ObsidianMarkdown } from '@/components/ObsidianMarkdown';
import {
  isSafeExternalHref,
  isSafeRelativeHref,
  sanitizeMarkdownUrl,
} from '@/utils/url-sanitizer';

afterEach(() => {
  cleanup();
});

const renderMarkdown = (markdown: string) =>
  render(
    <ThemeProvider theme={createTheme()}>
      <MemoryRouter>
        <ObsidianMarkdown markdown={markdown} />
      </MemoryRouter>
    </ThemeProvider>,
  );

describe('sanitizeMarkdownUrl & ObsidianMarkdown XSS protection', () => {
  it.each([
    'javascript:alert(1)',
    'JAVASCRIPT:alert(document.cookie)',
    '  javascript:alert(1)',
    'java\tscript:alert(1)',
    'java\nscript:alert(1)',
    '\u0001javascript:alert(1)',
    'vbscript:msgbox(1)',
    'data:text/html,<script>alert(1)</script>',
    'DATA:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==',
    'file:///etc/passwd',
    'blob:https://example.com/uuid',
    '//evil.example/phish',
  ])('blocks dangerous URL scheme: %s', (dangerousUrl) => {
    expect(sanitizeMarkdownUrl(dangerousUrl)).toBe('');
    expect(isSafeExternalHref(dangerousUrl)).toBe(false);
    expect(isSafeRelativeHref(dangerousUrl)).toBe(false);
  });

  it.each([
    'https://www.sat.gob.mx/consulta',
    'http://localhost:3000/health',
    'mailto:soporte@despacho.mx',
  ])('allows safe external protocol URL: %s', (safeUrl) => {
    expect(sanitizeMarkdownUrl(safeUrl)).toBe(safeUrl);
    expect(isSafeExternalHref(safeUrl)).toBe(true);
  });

  it.each(['#seccion-1', '/conocimiento/mapa', './guia', '../indice', 'obsidian-note://Inicio'])(
    'allows safe internal or relative target: %s',
    (safeTarget) => {
      expect(sanitizeMarkdownUrl(safeTarget)).toBe(safeTarget);
    },
  );

  it('renders dangerous markdown links as inert text without any href attribute', () => {
    const xssPayload = [
      '[Click XSS](javascript:alert(1))',
      '[Upper XSS](JAVASCRIPT:alert(2))',
      '[Data XSS](data:text/html,<script>alert(3)</script>)',
      '[VBS XSS](vbscript:msgbox(4))',
      '[ProtoRel](//evil.example/steal)',
    ].join('\n\n');

    const { container } = renderMarkdown(xssPayload);

    expect(screen.getByText('Click XSS')).toBeTruthy();
    expect(screen.getByText('Upper XSS')).toBeTruthy();
    expect(screen.getByText('Data XSS')).toBeTruthy();
    expect(screen.getByText('VBS XSS')).toBeTruthy();
    expect(screen.getByText('ProtoRel')).toBeTruthy();

    const anchors = container.querySelectorAll('a');
    expect(anchors.length).toBe(0);
    expect(container.innerHTML.toLowerCase()).not.toContain('javascript:');
    expect(container.innerHTML.toLowerCase()).not.toContain('vbscript:');
    expect(container.innerHTML.toLowerCase()).not.toContain('data:text/html');
  });

  it('renders safe https, mailto, hash, and relative links properly with rel=noopener noreferrer on external links', () => {
    renderMarkdown(
      [
        '[Portal SAT](https://www.sat.gob.mx/)',
        '[Correo](mailto:auditoria@despacho.mx)',
        '[Mapa](/conocimiento/mapa)',
        '[Ancla](#resumen)',
      ].join(' | '),
    );

    const satLink = screen.getByRole('link', { name: 'Portal SAT' });
    expect(satLink.getAttribute('href')).toBe('https://www.sat.gob.mx/');
    expect(satLink.getAttribute('target')).toBe('_blank');
    expect(satLink.getAttribute('rel')).toBe('noopener noreferrer');

    const mailLink = screen.getByRole('link', { name: 'Correo' });
    expect(mailLink.getAttribute('href')).toBe('mailto:auditoria@despacho.mx');

    const relLink = screen.getByRole('link', { name: 'Mapa' });
    expect(relLink.getAttribute('href')).toBe('/conocimiento/mapa');
    expect(relLink.getAttribute('target')).toBeNull();

    const hashLink = screen.getByRole('link', { name: 'Ancla' });
    expect(hashLink.getAttribute('href')).toBe('#resumen');
  });

  it('handles malformed percent-encoding inside obsidian-note links without crashing', () => {
    renderMarkdown('[Broken Note](obsidian-note://%E0%A4%A)');
    expect(screen.getByText('Broken Note')).toBeTruthy();
  });
});
