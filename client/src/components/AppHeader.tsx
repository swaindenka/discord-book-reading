import { useCallback, useState, type ReactNode } from 'react';
import { BookOpen, LogOut, MonitorX, ShieldCheck, UserCog } from 'lucide-react';
import { Link, navigate } from '../router';
import { useSession } from '../session';
import { Avatar, Menu, MenuItem } from './ui';
import { api } from '../api';
import { SiteAdminsDialog } from './SiteAdmins';
import { useToast } from './Toasts';

export function UserMenu() {
  const { user, logout } = useSession();
  const toast = useToast();
  const [adminsOpen, setAdminsOpen] = useState(false);
  const closeAdmins = useCallback(() => setAdminsOpen(false), []);
  if (!user) return null;
  return (
    <>
      <Menu label="Account" trigger={<Avatar id={user.id} name={user.name} url={user.avatarUrl} size={30} />}>
        {(close) => (
          <>
            <div className="menu-header">
              <strong>{user.name}</strong>
              <span className="muted small">@{user.username}</span>
              {user.isAdmin && (
                <span className="pill small">
                  <ShieldCheck size={12} /> Site admin
                </span>
              )}
            </div>
            {user.isAdmin && (
              <MenuItem
                icon={<UserCog size={16} />}
                onClick={() => {
                  close();
                  setAdminsOpen(true);
                }}
              >
                Site administration
              </MenuItem>
            )}
            <MenuItem
              icon={<LogOut size={16} />}
              onClick={async () => {
                close();
                await logout();
                navigate('/login');
              }}
            >
              Sign out
            </MenuItem>
            <MenuItem
              icon={<MonitorX size={16} />}
              onClick={async () => {
                close();
                if (!window.confirm('Sign out on every phone and computer, including this one?')) return;
                try {
                  await api.logoutEverywhere();
                  await logout();
                  navigate('/login');
                } catch (err) {
                  toast.error(err);
                }
              }}
            >
              Sign out everywhere
            </MenuItem>
          </>
        )}
      </Menu>
      {adminsOpen && <SiteAdminsDialog onClose={closeAdmins} />}
    </>
  );
}

export function AppHeader({ children }: { children?: ReactNode }) {
  const { config } = useSession();
  return (
    <header className="app-header">
      <Link href="/" className="brand">
        <span className="brand-mark" aria-hidden>
          <BookOpen size={18} />
        </span>
        <span className="brand-name">{config.appName}</span>
      </Link>
      <div className="header-slot">{children}</div>
      <UserMenu />
    </header>
  );
}
