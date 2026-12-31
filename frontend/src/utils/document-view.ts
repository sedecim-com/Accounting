import { useCallback, useEffect, useMemo, useState } from 'react';
import { useApp } from '@/context/AppContext';
import { fromCfdiPreReg, fromCustomerInvoice, fromVendorBill, type CfdiVisualModel } from '@/utils/cfdi-pdf';

type DocumentList = 'invoices' | 'bills' | 'cfdiPreRegs';

/**
 * The document a page has open. It keeps which one, never a copy: the view and its PDF are drawn from the row
 * the console holds now, for the entity on screen now. So when the row leaves, or what was read stops being
 * available, the view closes, and it does not open again by itself (MNE-001-1440).
 */
export const useDocumentView = () => {
  const { apiConfig, activeEntity, reading, invoices, bills, cfdiPreRegs } = useApp();
  const [opened, setOpened] = useState<{ list: DocumentList; id: string; reading: number } | null>(null);

  const modelOf = useCallback(
    (list: DocumentList, id: string): CfdiVisualModel | null => {
      // An entity the console did not read has no name to print.
      const entity = [activeEntity.entity_id ? activeEntity.name : '', activeEntity.rfc ?? '', { mode: apiConfig.mode }] as const;
      const invoice = list === 'invoices' && invoices.find((row) => row.id === id);
      if (invoice) return fromCustomerInvoice(invoice, ...entity);
      const bill = list === 'bills' && bills.find((row) => row.id === id);
      if (bill) return fromVendorBill(bill, ...entity);
      const received = list === 'cfdiPreRegs' && cfdiPreRegs.find((row) => row.id === id);
      return received ? fromCfdiPreReg(received, ...entity) : null;
    },
    [activeEntity, apiConfig.mode, invoices, bills, cfdiPreRegs],
  );
  const model = useMemo(() => (opened && opened.reading === reading ? modelOf(opened.list, opened.id) : null), [opened, reading, modelOf]);

  useEffect(() => {
    if (!model) setOpened(null);
  }, [model]);

  return {
    model,
    modelOf,
    view: (list: DocumentList, id: string) => setOpened({ list, id, reading }),
    close: () => setOpened(null),
  };
};
