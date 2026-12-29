import React from 'react';
import { BrowserRouter, Navigate, Outlet, Route, Routes, useLocation } from 'react-router-dom';
import { AppThemeProvider } from '@/theme';
import { AppProvider, useApp } from '@/context/AppContext';
import { isPathAllowedForProfile } from '@/config/profiles';
import { DashboardLayout } from '@/layouts/DashboardLayout';
import { PortfolioPage } from '@/pages/PortfolioPage';
import { AccountingPage } from '@/pages/AccountingPage';
import { BankingPage } from '@/pages/BankingPage';
import { CommercialPage } from '@/pages/CommercialPage';
import { FiscalCfdiPage } from '@/pages/FiscalCfdiPage';
import { PayrollPage } from '@/pages/PayrollPage';
import { AssetsInventoryPage } from '@/pages/AssetsInventoryPage';
import { ReportsPage } from '@/pages/ReportsPage';
import { AdminControlPage } from '@/pages/AdminControlPage';
import { AiReviewPage } from '@/pages/AiReviewPage';
import { KbMapPage } from '@/pages/KbMapPage';
import { KbFichasPage } from '@/pages/KbFichasPage';
import { KbFichaDetailPage } from '@/pages/KbFichaDetailPage';
import { KbDocsPage } from '@/pages/KbDocsPage';
import { KbDocDetailPage } from '@/pages/KbDocDetailPage';
import { KbCoveragePage } from '@/pages/KbCoveragePage';
import { KbGraphPage } from '@/pages/KbGraphPage';
import { KbValidationPage } from '@/pages/KbValidationPage';
import { ApiExplorerPage } from '@/pages/ApiExplorerPage';
import { CliBuilderPage } from '@/pages/CliBuilderPage';
import { SettingsPage } from '@/pages/SettingsPage';
import { ProfilesHubPage } from '@/pages/profiles/ProfilesHubPage';
import { ProfileManualEntryPage } from '@/pages/profiles/ProfileManualEntryPage';
import { ProfileAutoRulesPage } from '@/pages/profiles/ProfileAutoRulesPage';
import { ProfileOcrIngestPage } from '@/pages/profiles/ProfileOcrIngestPage';
import { ProfileApproverPage } from '@/pages/profiles/ProfileApproverPage';
import { ProfileExecutiveAuditPage } from '@/pages/profiles/ProfileExecutiveAuditPage';
import { ProfileBoardPage } from '@/pages/profiles/ProfileBoardPage';

const ProfileRouteGuard: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { activeProfile } = useApp();
  const location = useLocation();
  if (!isPathAllowedForProfile(activeProfile, location.pathname)) {
    return <Navigate to={activeProfile.homeRoute} replace />;
  }
  return <>{children}</>;
};

/**
 * A page that shows data of an entity starts over when that data is no longer of the one on screen, or its
 * session ended: an open document, or the record being edited, does not outlive it (MNE-001-1440).
 */
const PageOfTheEntity: React.FC = () => <Outlet key={useApp().reading} />;

export const App: React.FC = () => (
  <AppThemeProvider>
    <BrowserRouter>
      <AppProvider>
        <DashboardLayout>
          <ProfileRouteGuard>
            <Routes>
            <Route element={<PageOfTheEntity />}>
              <Route path="/" element={<PortfolioPage />} />
              <Route path="/contabilidad" element={<AccountingPage />} />
              <Route path="/bancos" element={<BankingPage />} />
              <Route path="/comercial" element={<CommercialPage />} />
              <Route path="/fiscal" element={<FiscalCfdiPage />} />
              <Route path="/nomina" element={<PayrollPage />} />
              <Route path="/activos" element={<AssetsInventoryPage />} />
              <Route path="/informes" element={<ReportsPage />} />
              <Route path="/administracion" element={<AdminControlPage />} />
              <Route path="/asistencia-ia" element={<AiReviewPage />} />
            </Route>

            <Route path="/conocimiento/mapa" element={<KbMapPage />} />
            <Route path="/conocimiento/fichas" element={<KbFichasPage />} />
            <Route path="/conocimiento/ficha/:id" element={<KbFichaDetailPage />} />
            <Route path="/conocimiento/guias" element={<KbDocsPage />} />
            <Route path="/conocimiento/doc/:id" element={<KbDocDetailPage />} />
            <Route path="/conocimiento/cobertura" element={<KbCoveragePage />} />
            <Route path="/conocimiento/grafo" element={<KbGraphPage />} />
            <Route path="/conocimiento/validacion" element={<KbValidationPage />} />

            <Route path="/herramientas/api" element={<ApiExplorerPage />} />
            <Route path="/herramientas/cli" element={<CliBuilderPage />} />
            <Route path="/ajustes" element={<SettingsPage />} />

            <Route element={<PageOfTheEntity />}>
              <Route path="/perfiles" element={<ProfilesHubPage />} />
              <Route path="/perfil/capturista" element={<ProfileManualEntryPage />} />
              <Route path="/perfil/configurador" element={<ProfileAutoRulesPage />} />
              <Route path="/perfil/ingesta-ocr" element={<ProfileOcrIngestPage />} />
              <Route path="/perfil/autorizador" element={<ProfileApproverPage />} />
              <Route path="/perfil/ejecutivo" element={<ProfileExecutiveAuditPage />} />
              <Route path="/perfil/consejo" element={<ProfileBoardPage />} />
            </Route>

            <Route path="*" element={<Navigate to="/" replace />} />
            </Routes>
          </ProfileRouteGuard>
        </DashboardLayout>
      </AppProvider>
    </BrowserRouter>
  </AppThemeProvider>
);

export default App;
