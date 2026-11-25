import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, NavLink, useLocation } from 'react-router-dom';
import { useAuth } from '../auth.js';
import { initialsOf } from '../labels.js';
import { visibleNav } from '../nav.js';
import { syncClient } from '../offline.js';
import { NavIcon } from './icons.js';

/**
 * The shell every signed-in screen shares: where you are, which modules you
 * can open, whether this phone still owes the server any work, and the way
 * back to the account screen. Every permitted module lives behind one header
 * menu, on phones and wide screens alike.
 */

export function AppLayout({
  title,
  subtitle,
  actions,
  children,
}: {
  title: string;
  subtitle?: string;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const { user, farm, online, permissions } = useAuth();
  const [pending, setPending] = useState(0);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const location = useLocation();

  useEffect(() => {
    const read = () => {
      void syncClient.pendingCount().then(setPending);
    };
    read();
    return syncClient.subscribe(read);
  }, []);

  useEffect(() => {
    setMenuOpen(false);
  }, [location.pathname]);

  useEffect(() => {
    if (!menuOpen) return;
    menuRef.current?.querySelector<HTMLAnchorElement>('.menu-item')?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setMenuOpen(false);
      toggleRef.current?.focus();
    };
    const onPointerDown = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) setMenuOpen(false);
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown);
    };
  }, [menuOpen]);

  // One sync loop for the whole signed-in app, not one per screen.
  useEffect(() => {
    if (!user) return;
    const stop = syncClient.startLoop({ intervalMs: 30_000 });
    const handleOnline = () => {
      void syncClient.sync();
    };
    window.addEventListener('online', handleOnline);
    if (online) void syncClient.sync();
    return () => {
      stop();
      window.removeEventListener('online', handleOnline);
    };
  }, [user, online]);

  const modules = visibleNav(permissions);
  const syncState = !online ? 'offline' : pending > 0 ? 'pending' : 'synced';
  const syncLabel =
    syncState === 'offline'
      ? 'Offline'
      : syncState === 'pending'
        ? `${pending} to send`
        : 'Synced';

  return (
    <div className="app-shell">
      <header className="app-header">
        <div className="app-heading">
          <p className="app-eyebrow">
            <img className="app-eyebrow-emblem" src="/dayo-emblem.svg" alt="" width={22} height={22} />
            <span>{farm?.name ?? 'Your farm'}</span>
          </p>
          <h1 className="app-title">{title}</h1>
          <p className="app-sub">{subtitle ?? (user ? `${user.name} · ${user.phone}` : '')}</p>
        </div>
        <div className="header-actions">
          <div className="menu" ref={menuRef}>
            <button
              ref={toggleRef}
              type="button"
              className="menu-toggle"
              aria-expanded={menuOpen}
              aria-controls="modules-menu"
              aria-label="Modules"
              onClick={() => setMenuOpen((open) => !open)}
            >
              <NavIcon name="menu" />
              <span className="menu-toggle-label">Modules</span>
            </button>
            {menuOpen && (
              <nav className="menu-panel" id="modules-menu" aria-label="Modules">
                <ul className="menu-list">
                  {modules.map((item) => (
                    <li key={item.to}>
                      <NavLink
                        to={item.to}
                        end={item.end}
                        className={({ isActive }) =>
                          isActive ? 'menu-item menu-item--active' : 'menu-item'
                        }
                        onClick={() => setMenuOpen(false)}
                      >
                        <span className="menu-item-icon">
                          <NavIcon name={item.icon} />
                        </span>
                        <span>{item.label}</span>
                      </NavLink>
                    </li>
                  ))}
                </ul>
              </nav>
            )}
          </div>
          <Link
            to="/account"
            className={`sync-pill sync-pill--${syncState}`}
            aria-label={
              syncState === 'offline'
                ? 'Offline. Work is saved on this phone. Open account and sync'
                : syncState === 'pending'
                  ? `${pending} record${pending === 1 ? '' : 's'} waiting to send. Open account and sync`
                  : 'Everything is synced. Open account and sync'
            }
          >
            <span className="sync-dot" aria-hidden="true" />
            <span className="sync-text">{syncLabel}</span>
          </Link>
          <Link to="/account" className="avatar" aria-label="Account and settings" title="Account">
            {initialsOf(user?.name)}
          </Link>
        </div>
      </header>

      {actions && <div className="page-actions">{actions}</div>}

      <main className="app-main">{children}</main>
    </div>
  );
}
