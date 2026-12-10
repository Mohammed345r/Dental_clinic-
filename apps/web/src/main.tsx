import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import './styles.css';
import { AppProvider, useApp } from './app-context';
import { Shell } from './Shell';
import { LoginPage } from './pages/Login';
import { HomePage } from './pages/Home';
import { PatientsPage } from './pages/Patients';
import { UsersPage } from './pages/Users';
import { RolesPage } from './pages/Roles';
import { SubscriptionPage } from './pages/Subscription';
import { AuditPage } from './pages/Audit';
import { SchedulePage } from './pages/Schedule';
import { PatientFilePage } from './pages/PatientFile';

function Routed() {
  const { me } = useApp();
  if (!me) return <LoginPage />;
  return (
    <Shell>
      <Routes>
        <Route path="/" element={<HomePage />} />
        <Route path="/schedule" element={<SchedulePage />} />
        <Route path="/patients" element={<PatientsPage />} />
        <Route path="/patients/:id" element={<PatientFilePage />} />
        <Route path="/team" element={<UsersPage />} />
        <Route path="/roles" element={<RolesPage />} />
        <Route path="/subscription" element={<SubscriptionPage />} />
        <Route path="/audit" element={<AuditPage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </Shell>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter>
      <AppProvider><Routed /></AppProvider>
    </BrowserRouter>
  </StrictMode>,
);
