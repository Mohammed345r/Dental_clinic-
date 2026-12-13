import { DEMO, demoBanner } from './demo-boot';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, HashRouter, MemoryRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import './styles.css';
import { AppProvider, useApp } from './app-context';
import { Shell } from './Shell';
import { LoginPage, ResetPasswordPage } from './pages/Login';
import { AccountPage } from './pages/Account';
import { AdminApp } from './pages/Admin';
import { HomePage } from './pages/Home';
import { PatientsPage } from './pages/Patients';
import { UsersPage } from './pages/Users';
import { RolesPage } from './pages/Roles';
import { SubscriptionPage } from './pages/Subscription';
import { ReportsPage } from './pages/Reports';
import { AuditPage } from './pages/Audit';
import { SchedulePage } from './pages/Schedule';
import { PatientFilePage } from './pages/PatientFile';
import { SettingsPage } from './pages/Settings';
import { MessagesPage } from './pages/Messages';
import { InventoryPage } from './pages/Inventory';
import { SuppliesPage } from './pages/Supplies';
import { AppsPage, DevelopersPage, OAuthConsentPage } from './pages/Apps';
import { InsurancePage } from './pages/Insurance';
import { LabRoute } from './pages/LabWorkspace';
import { PartnerCasesPage, PartnerClinicsPage, PartnerJoinPage, pendingInvite } from './pages/Partner';
import { FinancePage } from './pages/Finance';
import { BookingPage, ConsentSignPage, LetterPage, PayPage, SlotOfferPage, VerifyPage, VisitReplyPage, WebChatPage } from './pages/Public';
import { InboxPage } from './pages/Inbox';
import { CoachingPage } from './pages/Coaching';
import { InsightsPage } from './pages/Insights';
import { HuddlePage } from './pages/Huddle';
import { FollowUpPage } from './pages/FollowUp';
import { PrintPage } from './pages/Print';
import { InvoicePrintPage } from './pages/InvoicePrint';
import { registerServiceWorker } from './offline';
import { PatientApp } from './papp/PatientApp';

// The single-file demo has no server: no service worker, and routes live after # (file:// has no paths).
if (!DEMO) registerServiceWorker();
// A preview frame with no address at all (about:srcdoc) keeps routes in memory.
const Router = !DEMO ? BrowserRouter : location.protocol === 'about:' ? MemoryRouter : HashRouter;
if (DEMO) demoBanner();

function Routed() {
  const { me } = useApp();
  const { pathname } = useLocation();
  // Patient-facing pages need no sign-in.
  // The HOLOOL team's console has its own sign-in.
  // The patient app has its own sign-in (a one-time code to the mobile).
  if (pathname === '/app' || pathname.startsWith('/app/')) return <PatientApp />;
  if (pathname === '/admin' || pathname.startsWith('/admin/')) return <Routes><Route path="/admin/*" element={<AdminApp />} /></Routes>;
  if (pathname === '/developers') return <Routes><Route path="/developers" element={<DevelopersPage />} /></Routes>;
  if (/^\/(book|chat|r|v|l|consent|reset|pay|slot)(\/|$)/.test(pathname)) {
    return (
      <Routes>
        <Route path="/book/:slug" element={<BookingPage />} />
        <Route path="/chat/:slug" element={<WebChatPage />} />
        <Route path="/r/:token" element={<VisitReplyPage />} />
        <Route path="/v/:code?" element={<VerifyPage />} />
        <Route path="/consent/:token" element={<ConsentSignPage />} />
        <Route path="/l/:token" element={<LetterPage />} />
        <Route path="/reset/:token" element={<ResetPasswordPage />} />
        <Route path="/pay/:token" element={<PayPage />} />
        <Route path="/slot/:token" element={<SlotOfferPage />} />
      </Routes>
    );
  }
  // A clinic's invitation to a lab works signed in or not (FR-PKG-15).
  if (pathname.startsWith('/partner/join/')) return <Routes><Route path="/partner/join/:token" element={<PartnerJoinPage />} /></Routes>;
  if (!me) return <LoginPage />;
  if (me.tenant.kind === 'partner') {
    // The partner portal: its cases, its clinics, its own subscription (FR-PKG-14).
    const invite = pendingInvite();
    if (invite) return <Navigate to={`/partner/join/${invite}`} replace />;
    return (
      <Shell>
        <Routes>
          <Route path="/" element={<PartnerCasesPage />} />
          <Route path="/clinics" element={<PartnerClinicsPage />} />
          <Route path="/account" element={<AccountPage />} />
          <Route path="/subscription" element={<SubscriptionPage />} />
          <Route path="/audit" element={<AuditPage />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </Shell>
    );
  }
  // An app's consent screen takes the whole page, like an OAuth provider's (FR-API-02).
  if (pathname === '/oauth/authorize') return <Routes><Route path="/oauth/authorize" element={<OAuthConsentPage />} /></Routes>;
  // Printouts take the whole page, without the side menu.
  if (pathname.startsWith('/print/')) return <Routes><Route path="/print/invoice/:id" element={<InvoicePrintPage />} /><Route path="/print/:kind/:id" element={<PrintPage />} /></Routes>;
  return (
    <Shell>
      <Routes>
        <Route path="/" element={<HomePage />} />
        <Route path="/schedule" element={<SchedulePage />} />
        <Route path="/patients" element={<PatientsPage />} />
        <Route path="/patients/:id" element={<PatientFilePage />} />
        <Route path="/messages" element={<MessagesPage />} />
        <Route path="/inbox" element={<InboxPage />} />
        <Route path="/coaching" element={<CoachingPage />} />
        <Route path="/inventory" element={<InventoryPage />} />
        <Route path="/supplies" element={<SuppliesPage />} />
        <Route path="/apps" element={<AppsPage />} />
        <Route path="/insurance" element={<InsurancePage />} />
        <Route path="/lab" element={<LabRoute />} />
        <Route path="/finance" element={<FinancePage />} />
        <Route path="/settings" element={<SettingsPage />} />
        <Route path="/account" element={<AccountPage />} />
        <Route path="/team" element={<UsersPage />} />
        <Route path="/roles" element={<RolesPage />} />
        <Route path="/subscription" element={<SubscriptionPage />} />
        <Route path="/audit" element={<AuditPage />} />
        <Route path="/reports" element={<ReportsPage />} />
        <Route path="/insights" element={<InsightsPage />} />
        <Route path="/huddle" element={<HuddlePage />} />
        <Route path="/follow-up" element={<FollowUpPage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </Shell>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Router>
      <AppProvider><Routed /></AppProvider>
    </Router>
  </StrictMode>,
);
