import { StrictMode, useMemo } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Route, Routes } from 'react-router-dom';
import './styles.css';
import './design.css';
import { AuthProvider } from './auth';
import { I18nCtx, makeT } from './i18n';
import { usePrefs } from './prefs';
import { Enroll2FA, Forgot, Join, Login, Register, ResetPassword, VerifyEmail } from './pages/auth';
import { SettingsPage } from './pages/settings';
import { Dashboard as NewDashboard } from './pages/dashboard';
import { WorkloadPage } from './pages/workload';
import { LocalReportPage } from './pages/localreport';
import { PaymentsPage } from './pages/payments';
import { ProjectDetail, ProjectsPage as NewProjects } from './pages/projects';
import { FinancePage, PayrollPage, PayslipsPage } from './pages/finance';
import { InvoicePage } from './pages/invoice';
import { PlatformPage } from './pages/platform';
import { DeleteAccountInfo, LegalPage, PricingPage } from './pages/public';
import { StatementPage } from './pages/statement';
import { ContractPage, QuoteDetail, QuotesPage } from './pages/quotes';
import { TasksPage } from './pages/tasks';
import { DocumentsPage } from './pages/documents';
import { NodesPage } from './pages/nodes';
import { AttendancePage } from './pages/attendance';
import { BillingPage, LicensePage, Shell, SyncPage, TeamPage, TimePage } from './pages/app';

function App() {
  const [prefs, setPrefs] = usePrefs();
  const i18n = useMemo(() => ({ lang: prefs.lang, t: makeT(prefs.lang), setLang: (l: 'ar' | 'en') => setPrefs({ lang: l }) }), [prefs.lang, setPrefs]);
  return (
    <I18nCtx.Provider value={i18n}>
      <AuthProvider>
        <BrowserRouter>
          <Routes>
            <Route path="/login" element={<Login />} /><Route path="/platform" element={<PlatformPage />} /><Route path="/pricing" element={<PricingPage />} /><Route path="/terms" element={<LegalPage kind="terms" />} /><Route path="/delete-account" element={<DeleteAccountInfo />} /><Route path="/privacy" element={<LegalPage kind="privacy" />} /><Route path="/register" element={<Register />} /><Route path="/verify-email" element={<VerifyEmail />} />
            <Route path="/forgot" element={<Forgot />} /><Route path="/reset-password" element={<ResetPassword />} /><Route path="/join" element={<Join />} /><Route path="/2fa" element={<Enroll2FA />} />
            <Route element={<Shell prefs={prefs} setPrefs={setPrefs} />}>
              <Route index element={<NewDashboard />} /><Route path="time" element={<TimePage />} /><Route path="projects" element={<NewProjects />} /><Route path="projects/:id" element={<ProjectDetail />} /><Route path="billing" element={<BillingPage />} /><Route path="billing/:id" element={<InvoicePage />} /><Route path="payments" element={<PaymentsPage />} /><Route path="workload" element={<WorkloadPage />} /><Route path="finance" element={<FinancePage />} /><Route path="payroll" element={<PayrollPage />} /><Route path="payslips" element={<PayslipsPage />} /><Route path="tasks" element={<TasksPage />} /><Route path="documents" element={<DocumentsPage />} /><Route path="nodes" element={<NodesPage />} /><Route path="attendance" element={<AttendancePage />} />
              <Route path="team" element={<TeamPage />} /><Route path="local-report" element={<LocalReportPage />} /><Route path="license" element={<LicensePage />} /><Route path="statement/:clientId" element={<StatementPage />} /><Route path="quotes" element={<QuotesPage />} /><Route path="quotes/:id" element={<QuoteDetail />} /><Route path="quotes/:id/contract" element={<ContractPage />} /><Route path="sync" element={<SyncPage />} /><Route path="settings" element={<SettingsPage prefs={prefs} setPrefs={setPrefs} />} />
            </Route>
          </Routes>
        </BrowserRouter>
      </AuthProvider>
    </I18nCtx.Provider>
  );
}
if ('serviceWorker' in navigator) window.addEventListener('load', () => { navigator.serviceWorker.register('/sw.js').catch(() => {}); });
createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
