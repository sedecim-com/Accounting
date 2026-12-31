import React from 'react';
import { Alert } from '@mui/material';
import { useApp } from '@/context/AppContext';
import { unreadNotices } from '@/utils/list-reads';

/** MNE-001-1440: which lists of the last sync were not read, or not whole. */
export const ListsNotRead: React.FC = () => {
  const { apiConfig, listReads } = useApp();
  if (apiConfig.mode !== 'live') return null;
  const { failed, partial } = unreadNotices(listReads);
  return (
    <>
      {failed && <Alert severity="warning" variant="outlined" sx={{ mb: 2 }}>{failed}</Alert>}
      {partial && <Alert severity="info" variant="outlined" sx={{ mb: 2 }}>{partial}</Alert>}
    </>
  );
};
