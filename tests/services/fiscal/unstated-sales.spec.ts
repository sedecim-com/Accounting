import { describe, it, expect } from 'vitest';
import Decimal from 'decimal.js';
import { netUnstated, unstatedSaleFinding, type UnstatedSale } from '../../../src/services/fiscal/unstated-sales.js';
import { textIn } from '../../../src/utils/errors.js';

// MNE-001-1306 (#1534) · the finding of the sales that never said their VAT regime.

const sale = (invoiceNumber: string, base: string, lines = [1]): UnstatedSale => ({ invoiceNumber, lines, base: new Decimal(base) });

describe('netUnstated', () => {
  it('nets each invoice with its notes and undone collections, and drops the one that ends at zero', () => {
    const net = netUnstated([sale('INV-1', '500'), sale('INV-2', '100', [2, 3]), sale('INV-1', '-200'), sale('INV-2', '-100', [2, 3])]);
    expect(net.map((u) => [u.invoiceNumber, u.base.toFixed(2), u.lines])).toEqual([['INV-1', '300.00', [1]]]);
  });
});

describe('unstatedSaleFinding', () => {
  it('is nothing when every sale said its regime', () => {
    expect(unstatedSaleFinding([], true, { now: '1', ifExempt: '0' })).toBeNull();
  });

  it('stops a month that prorates and says both figures, in either language', () => {
    const f = unstatedSaleFinding([sale('INV-1', '5000', [1, 3])], true, { now: '960.0000', ifExempt: '640.0000' })!;
    expect(f).toMatchObject({ codigo: 'IVA-WP-PRORATION-SALE-REGIME-UNSTATED', severidad: 'bloqueante' });
    expect(textIn(f.mensaje, 'en')).toBe(
      '5000.00 of sales with no VAT is on invoices typed by hand whose lines do not say whether they are at 0 %, exempt or not subject to the tax. '
      + 'Invoice (lines): INV-1 (1, 3). Only those at 0 % count as taxed in the proportion that credits the VAT paid (LIVA art. 5o. fr. V inc. c). '
      + 'Counted at 0 %, 960.00 is credited; if they were exempt or not subject, 640.00. '
      + 'The VAT paid is credited in a proportion, so there is no figure to declare until each line says it, with '
      + '`mnemosine invoice line set <invoice> --line <n> --vat 0|exento|no_objeto --reason "<why>"`. It does not touch the entry.'
    );
    expect(textIn(f.mensaje, 'es')).toContain('no hay cifra que declarar hasta que cada renglón lo diga, con `mnemosine invoice line set <factura> --line <n> --vat 0|exento|no_objeto --reason "<motivo>"`');
  });

  it('warns a month that does not, and says no figure when none would change', () => {
    const f = unstatedSaleFinding([sale('INV-1', '5000')], false, { now: '0', ifExempt: '0.0000' })!;
    expect(f).toMatchObject({ codigo: 'IVA-WP-ZERO-RATE-UNVERIFIED', severidad: 'aviso' });
    expect(textIn(f.mensaje, 'en')).toContain('They are counted at 0 %: confirm it before filing, with');
    expect(textIn(f.mensaje, 'en')).not.toContain('is credited; if they were');
  });

  it('names twenty invoices and counts the rest', () => {
    const f = unstatedSaleFinding(Array.from({ length: 22 }, (_, i) => sale(`INV-${i + 1}`, '1')), true)!;
    expect(textIn(f.mensaje, 'en')).toContain('INV-20 (1) and 2 more invoices. Only');
    expect(textIn(f.mensaje, 'es')).toContain('INV-20 (1) y 2 facturas más. Sólo');
    expect(textIn(f.mensaje, 'en')).not.toContain('INV-21');
  });
});
