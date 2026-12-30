import React from 'react';
import { Alert } from '@mui/material';
import { useApp, type ListName } from '@/context/AppContext';

/** The lists the console asks the API for, as a person calls them. */
const NAMES: Partial<Record<ListName, string>> = {
  entities: 'entidades',
  accounts: 'catálogo de cuentas',
  entries: 'pólizas',
  customers: 'clientes',
  vendors: 'proveedores',
  invoices: 'facturas de clientes',
  bills: 'facturas de proveedores',
  preRegs: 'CFDI recibidos',
  rules: 'reglas XML',
  employees: 'colaboradores',
  drafts: 'borradores de IA',
  questions: 'aclaraciones',
  webhooks: 'webhooks',
  integrations: 'integraciones',
  close: 'diagnóstico de cierre',
};

/** MNE-001-1440: an empty table reads the same whether there is nothing or the read failed. This says which. */
export const ListsNotRead: React.FC = () => {
  const { apiConfig, listReads } = useApp();
  if (apiConfig.mode !== 'live') return null;
  const named = (read: 'failed' | 'partial') =>
    (Object.keys(NAMES) as ListName[]).filter((list) => listReads[list] === read).map((list) => NAMES[list]).join(', ');
  const [failed, partial] = [named('failed'), named('partial')];
  return (
    <>
      {failed && (
        <Alert severity="warning" variant="outlined" sx={{ mb: 2 }}>
          No se pudo leer: {failed}. Que no aparezca nada ahí no quiere decir que no haya.
        </Alert>
      )}
      {partial && (
        <Alert severity="info" variant="outlined" sx={{ mb: 2 }}>
          Lectura incompleta: {partial}. Se ve sólo una parte, y por eso no se cuenta.
        </Alert>
      )}
    </>
  );
};
