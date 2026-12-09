import { lazy, Suspense, useEffect, type ReactNode } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import type { Permission } from '@farmatics/shared';
import { useAuth } from './auth.js';
import { LockScreen } from './components/LockScreen.js';
import { ToastHost } from './components/ToastHost.js';

/**
 * Screens are split into their own chunks: the first visit only downloads the
 * sign-in screen, not every report and cash-book form. The service worker
 * precaches the chunks with the shell, so offline navigation still works.
 */
const AccountPage = lazy(() =>
  import('./pages/AccountPage.js').then((m) => ({ default: m.AccountPage })),
);
const AnimalPage = lazy(() =>
  import('./pages/AnimalPage.js').then((m) => ({ default: m.AnimalPage })),
);
const BatchPage = lazy(() =>
  import('./pages/BatchPage.js').then((m) => ({ default: m.BatchPage })),
);
const DashboardPage = lazy(() =>
  import('./pages/DashboardPage.js').then((m) => ({ default: m.DashboardPage })),
);
const FinancePage = lazy(() =>
  import('./pages/FinancePage.js').then((m) => ({ default: m.FinancePage })),
);
const HealthPage = lazy(() =>
  import('./pages/HealthPage.js').then((m) => ({ default: m.HealthPage })),
);
const LoginPage = lazy(() =>
  import('./pages/LoginPage.js').then((m) => ({ default: m.LoginPage })),
);
const PoultryPage = lazy(() =>
  import('./pages/PoultryPage.js').then((m) => ({ default: m.PoultryPage })),
);
const RegisterPage = lazy(() =>
  import('./pages/RegisterPage.js').then((m) => ({ default: m.RegisterPage })),
);
const ReportsPage = lazy(() =>
  import('./pages/ReportsPage.js').then((m) => ({ default: m.ReportsPage })),
);
const SalesPage = lazy(() =>
  import('./pages/SalesPage.js').then((m) => ({ default: m.SalesPage })),
);
const StaffLoginPage = lazy(() =>
  import('./pages/StaffLoginPage.js').then((m) => ({ default: m.StaffLoginPage })),
);
const StorePage = lazy(() =>
  import('./pages/StorePage.js').then((m) => ({ default: m.StorePage })),
);
const VerifyPage = lazy(() =>
  import('./pages/VerifyPage.js').then((m) => ({ default: m.VerifyPage })),
);

function Boot() {
  return (
    <div className="boot">
      <span className="spinner" aria-label="Loading" />
    </div>
  );
}

function RequireAuth({ children }: { children: ReactNode }) {
  const { user, loading, locked } = useAuth();
  if (loading) return <Boot />;
  if (!user) return <Navigate to="/login" replace />;
  if (locked) return <LockScreen />;
  return <>{children}</>;
}

function PublicOnly({ children }: { children: ReactNode }) {
  const { user, loading } = useAuth();
  if (loading) return <Boot />;
  if (user) return <Navigate to="/" replace />;
  return <>{children}</>;
}

/**
 * A hidden nav item is not a guard: someone can type the address. Screens that
 * expose a restricted area refuse to open here as well.
 */
function RequirePermission({
  anyOf,
  children,
}: {
  anyOf: Permission[];
  children: ReactNode;
}) {
  const { can } = useAuth();
  if (!anyOf.some((permission) => can(permission))) {
    return <Navigate to="/" replace />;
  }
  return <>{children}</>;
}

/** A new screen starts at its top, not wherever the last one was scrolled. */
function ScrollToTop() {
  const { pathname } = useLocation();
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [pathname]);
  return null;
}

export function App() {
  return (
    <>
      <ScrollToTop />
      <Suspense fallback={<Boot />}>
        <Routes>
      <Route
        path="/"
        element={
          <RequireAuth>
            <DashboardPage />
          </RequireAuth>
        }
      />
      <Route
        path="/poultry"
        element={
          <RequireAuth>
            <PoultryPage />
          </RequireAuth>
        }
      />
      <Route
        path="/poultry/:batchId"
        element={
          <RequireAuth>
            <BatchPage />
          </RequireAuth>
        }
      />
      <Route
        path="/poultry/:batchId/animals/:animalId"
        element={
          <RequireAuth>
            <AnimalPage />
          </RequireAuth>
        }
      />
      <Route
        path="/health"
        element={
          <RequireAuth>
            <RequirePermission anyOf={['record_mortality', 'view_reports']}>
              <HealthPage />
            </RequirePermission>
          </RequireAuth>
        }
      />
      <Route
        path="/store"
        element={
          <RequireAuth>
            <StorePage />
          </RequireAuth>
        }
      />
      <Route
        path="/sales"
        element={
          <RequireAuth>
            <SalesPage />
          </RequireAuth>
        }
      />
      <Route
        path="/finance"
        element={
          <RequireAuth>
            <RequirePermission anyOf={['view_finance', 'record_expense']}>
              <FinancePage />
            </RequirePermission>
          </RequireAuth>
        }
      />
      <Route
        path="/reports"
        element={
          <RequireAuth>
            <RequirePermission anyOf={['view_reports']}>
              <ReportsPage />
            </RequirePermission>
          </RequireAuth>
        }
      />
      <Route
        path="/account"
        element={
          <RequireAuth>
            <AccountPage />
          </RequireAuth>
        }
      />
      <Route
        path="/login"
        element={
          <PublicOnly>
            <LoginPage />
          </PublicOnly>
        }
      />
      <Route
        path="/staff"
        element={
          <PublicOnly>
            <StaffLoginPage />
          </PublicOnly>
        }
      />
      <Route
        path="/register"
        element={
          <PublicOnly>
            <RegisterPage />
          </PublicOnly>
        }
      />
      <Route
        path="/verify"
        element={
          <PublicOnly>
            <VerifyPage />
          </PublicOnly>
        }
      />
      <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </Suspense>
      <ToastHost />
    </>
  );
}
