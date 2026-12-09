import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import type { AuthProfile, Permission, UserDto } from '@farmatics/shared';
import {
  clearSession,
  createPinVerifier,
  loadSession,
  offlineExpired,
  saveSession,
  setPinVerifier,
  touchSession,
  unlockSession,
  type UnlockResult,
} from '@farmatics/sync';
import { api, hasStoredSession } from './api.js';
import { rebuildLocalCopyIfChanged, syncDb } from './offline.js';

interface AuthState {
  user: UserDto | null;
  farm: AuthProfile['farm'] | null;
  permissions: Permission[];
  loading: boolean;
  /** True when the app opened offline and is waiting for the PIN. */
  locked: boolean;
  online: boolean;
  /** Shown on the sign-in screen, e.g. after the offline window ran out. */
  notice: string | null;
}

export type UnlockAttempt = { ok: true } | { ok: false; reason: string };

interface AuthContextValue extends AuthState {
  can: (permission: Permission) => boolean;
  applyProfile: (profile: AuthProfile) => Promise<void>;
  refresh: () => Promise<void>;
  signOut: () => Promise<void>;
  unlock: (pin: string) => Promise<UnlockAttempt>;
  /** Stores a local verifier so the chosen PIN works with no signal. */
  rememberPin: (pin: string) => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

const emptyState: AuthState = {
  user: null,
  farm: null,
  permissions: [],
  loading: false,
  locked: false,
  online: true,
  notice: null,
};

/**
 * Temporary demo mode. A build made with VITE_DEMO_AUTO_LOGIN=1 and the demo
 * credentials signs an unauthenticated visitor in automatically, so a shared
 * link needs no login details. A normal build leaves these unset and the
 * sign-in screen works exactly as before. Remove the query/build flags to
 * switch it off again.
 */
const demoCredentials: readonly [string, string] | null =
  import.meta.env['VITE_DEMO_AUTO_LOGIN'] === '1' &&
  import.meta.env['VITE_DEMO_PHONE'] &&
  import.meta.env['VITE_DEMO_PASSWORD']
    ? [import.meta.env['VITE_DEMO_PHONE'], import.meta.env['VITE_DEMO_PASSWORD']]
    : null;

/** Demo builds for staff: sign in with a username and PIN instead of phone + password. */
const demoStaffCredentials: readonly [string, string] | null =
  import.meta.env['VITE_DEMO_AUTO_LOGIN'] === '1' &&
  import.meta.env['VITE_DEMO_USERNAME'] &&
  import.meta.env['VITE_DEMO_PIN']
    ? [import.meta.env['VITE_DEMO_USERNAME'], import.meta.env['VITE_DEMO_PIN']]
    : null;

function unlockMessage(reason: string): string {
  switch (reason) {
    case 'no-pin':
      return 'This phone has no PIN yet. Connect to the internet and set one from the dashboard.';
    case 'expired':
      return 'This phone has been offline too long. Connect to the internet and sign in again.';
    case 'no-session':
      return 'This phone is not signed in. Connect to the internet and sign in.';
    default:
      return 'That PIN is not correct.';
  }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>({
    ...emptyState,
    loading: true,
    online: typeof navigator === 'undefined' ? true : navigator.onLine,
  });

  const applyProfile = useCallback(async (profile: AuthProfile) => {
    // Compare against the session the phone was using, then rebuild its copy
    // if the rights or the person changed. Queued work is pushed first.
    await rebuildLocalCopyIfChanged(profile);

    setState({
      user: profile.user,
      farm: profile.farm,
      permissions: profile.permissions,
      loading: false,
      locked: false,
      online: navigator.onLine,
      notice: null,
    });

    // The sign-in screens await this, so a PIN saved straight afterwards finds
    // the session row already in place.
    const deviceId = api.currentDeviceId();
    if (deviceId) {
      try {
        await saveSession(syncDb, {
          user: profile.user,
          farm: profile.farm,
          permissions: profile.permissions,
          deviceId,
        });
        await touchSession(syncDb);
      } catch {
        // A local write failure must not block an otherwise good sign-in.
      }
    }
  }, []);

  useEffect(() => {
    let cancelled = false;

    /** Demo builds: silently sign in so the shared link skips the login form. */
    const demoSignIn = async (): Promise<boolean> => {
      if (!demoStaffCredentials && !demoCredentials) return false;
      try {
        if (demoStaffCredentials) {
          await api.staffLogin(demoStaffCredentials[0], demoStaffCredentials[1]);
        } else if (demoCredentials) {
          await api.login(demoCredentials[0], demoCredentials[1]);
        } else {
          return false;
        }
        const profile = await api.profile();
        if (!cancelled) await applyProfile(profile);
        return true;
      } catch {
        return false;
      }
    };

    const restore = async () => {
      if (!hasStoredSession()) {
        if (await demoSignIn()) return;
        if (!cancelled) setState((current) => ({ ...current, loading: false }));
        return;
      }

      try {
        const profile = await api.restoreSession();
        if (cancelled) return;

        if (!profile) {
          // The refresh token was refused. Do not trust the stale local copy.
          await clearSession(syncDb);
          if (await demoSignIn()) return;
          if (!cancelled) {
            setState({
              ...emptyState,
              online: navigator.onLine,
              notice: 'Your session has ended. Sign in again.',
            });
          }
          return;
        }

        const deviceId = api.currentDeviceId();
        if (deviceId) {
          await saveSession(syncDb, {
            user: profile.user,
            farm: profile.farm,
            permissions: profile.permissions,
            deviceId,
          });
        }

        if (!cancelled) {
          setState({
            user: profile.user,
            farm: profile.farm,
            permissions: profile.permissions,
            loading: false,
            locked: false,
            online: navigator.onLine,
            notice: null,
          });
        }
      } catch {
        // No network. Fall back to the session this phone saved.
        const session = await loadSession(syncDb);
        if (cancelled) return;

        if (session && !offlineExpired(session)) {
          setState({
            user: session.user,
            farm: session.farm,
            permissions: session.permissions,
            loading: false,
            locked: true,
            online: false,
            notice: null,
          });
        } else {
          if (session) await clearSession(syncDb);
          setState({
            ...emptyState,
            online: false,
            notice:
              'This phone has been offline for too long. Connect to the internet and sign in again.',
          });
        }
      }
    };

    void restore();
    return () => {
      cancelled = true;
    };
  }, [applyProfile]);

  useEffect(() => {
    const handleOnline = () => setState((current) => ({ ...current, online: true }));
    const handleOffline = () => setState((current) => ({ ...current, online: false }));

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  const refresh = useCallback(async () => {
    const profile = await api.profile();
    applyProfile(profile);
  }, [applyProfile]);

  const signOut = useCallback(async () => {
    await api.logout();
    await clearSession(syncDb);
    setState({ ...emptyState, online: navigator.onLine });
  }, []);

  const unlock = useCallback(async (pin: string): Promise<UnlockAttempt> => {
    const result: UnlockResult = await unlockSession(syncDb, pin);
    if (!result.ok) return { ok: false, reason: result.reason };

    setState({
      user: result.session.user,
      farm: result.session.farm,
      permissions: result.session.permissions,
      loading: false,
      locked: false,
      online: navigator.onLine,
      notice: null,
    });
    return { ok: true };
  }, []);

  const rememberPin = useCallback(async (pin: string) => {
    await setPinVerifier(syncDb, await createPinVerifier(pin));
  }, []);

  const value = useMemo<AuthContextValue>(
    () => ({
      ...state,
      applyProfile,
      refresh,
      signOut,
      unlock,
      rememberPin,
      can: (permission: Permission) => state.permissions.includes(permission),
    }),
    [state, applyProfile, refresh, signOut, unlock, rememberPin],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) throw new Error('useAuth must be used inside AuthProvider');
  return context;
}

export { unlockMessage };
