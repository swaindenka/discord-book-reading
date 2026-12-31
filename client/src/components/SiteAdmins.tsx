import { useEffect, useState, type FormEvent } from 'react';
import { Download, Lock, ShieldPlus, Trash2 } from 'lucide-react';
import type { AdminStatus, SiteAdmin } from '../../../shared/types';
import { api } from '../api';
import { useSession } from '../session';
import { useToast } from './Toasts';
import { Avatar, Modal, ProgressBar, Spinner } from './ui';
import { formatBytes, formatDay, formatTime } from '../util';

/** Space used, recent errors and the backup download. */
function SiteStatus({ canManage }: { canManage: boolean }) {
  const toast = useToast();
  const [status, setStatus] = useState<AdminStatus | null>(null);

  useEffect(() => {
    api.adminStatus().then(setStatus).catch(toast.error);
  }, [toast]);

  if (!status) return null;
  const clear = async () => {
    try {
      await api.clearErrors();
      setStatus({ ...status, errors: [] });
    } catch (err) {
      toast.error(err);
    }
  };

  return (
    <div className="site-status">
      <h3 className="section-title">Storage</h3>
      <p className="muted small">
        {status.books} book{status.books === 1 ? '' : 's'} in {status.rooms} room{status.rooms === 1 ? '' : 's'} ·{' '}
        {formatBytes(status.storageUsed)} used{status.storageLimit !== null && ` of ${formatBytes(status.storageLimit)}`}
      </p>
      {status.storageLimit !== null && <ProgressBar value={Math.min(1, status.storageUsed / status.storageLimit)} />}
      {canManage && (
        <>
          <a className="btn small" href={api.backupUrl} download>
            <Download size={14} /> Download backup
          </a>
          <p className="muted small">
            Rooms, progress, chat and highlights in one file, without the book files. It contains private data, so keep it safe.
          </p>
        </>
      )}
      <div className="section-head">
        <h3 className="section-title">
          Recent errors <span className="count">{status.errors.length}</span>
        </h3>
        {canManage && status.errors.length > 0 && (
          <button className="btn small ghost" onClick={clear}>
            Clear
          </button>
        )}
      </div>
      {status.errors.length === 0 ? (
        <p className="muted small">Nothing has gone wrong lately.</p>
      ) : (
        <ul className="error-list">
          {status.errors.map((e) => (
            <li key={e.id}>
              <details>
                <summary>
                  <span className="clamp-2">{e.message}</span>
                  <span className="muted small">
                    {e.source} · {e.count}× · {formatDay(e.lastAt)} {formatTime(e.lastAt)}
                  </span>
                </summary>
                <pre>{e.detail}</pre>
              </details>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Lists site-wide admins. Root admins (ADMIN_USER_IDS) can add and remove others by Discord ID. */
export function SiteAdminsDialog({ onClose }: { onClose: () => void }) {
  const { user } = useSession();
  const toast = useToast();
  const [admins, setAdmins] = useState<SiteAdmin[] | null>(null);
  const [userId, setUserId] = useState('');
  const [busy, setBusy] = useState(false);
  const canManage = Boolean(user?.isRootAdmin);

  useEffect(() => {
    api
      .admins()
      .then((r) => setAdmins(r.admins))
      .catch((err) => {
        toast.error(err);
        onClose();
      });
  }, [toast, onClose]);

  const add = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      setAdmins((await api.addAdmin(userId.trim())).admins);
      setUserId('');
      toast.show('Admin added. They have owner rights in every room now.', 'success');
    } catch (err) {
      toast.error(err);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (admin: SiteAdmin) => {
    if (!window.confirm(`Remove ${admin.name ?? admin.userId} as a site admin?`)) return;
    try {
      setAdmins((await api.removeAdmin(admin.userId)).admins);
    } catch (err) {
      toast.error(err);
    }
  };

  return (
    <Modal title="Site administration" onClose={onClose}>
      <SiteStatus canManage={canManage} />
      <h3 className="section-title">Site admins</h3>
      <p className="muted small">
        Site admins have owner rights in every room: they can moderate, highlight, manage books and delete rooms.
      </p>
      {admins === null ? (
        <Spinner />
      ) : (
        <ul className="admin-list">
          {admins.map((admin) => (
            <li key={admin.userId} className="admin-row">
              <Avatar id={admin.userId} name={admin.name ?? '?'} url={admin.avatarUrl} size={32} />
              <div className="admin-text">
                <strong>{admin.name ?? 'Not signed in yet'}</strong>
                <span className="muted small">
                  {admin.userId}
                  {admin.addedByName && ` · added by ${admin.addedByName}`}
                </span>
              </div>
              {admin.fromConfig ? (
                <span className="pill small" title="Set in ADMIN_USER_IDS on the server">
                  <Lock size={12} /> Server setting
                </span>
              ) : (
                canManage && (
                  <button className="icon-btn ghost" aria-label={`Remove ${admin.name ?? admin.userId}`} onClick={() => remove(admin)}>
                    <Trash2 size={15} />
                  </button>
                )
              )}
            </li>
          ))}
        </ul>
      )}
      {canManage ? (
        <form className="form admin-form" onSubmit={add}>
          <label className="field">
            <span>Add an admin by Discord user ID</span>
            <div className="row">
              <input
                className="input"
                inputMode="numeric"
                placeholder="e.g. 123456789012345678"
                value={userId}
                onChange={(e) => setUserId(e.target.value.trim())}
              />
              <button className="btn primary" disabled={busy || userId.length < 5}>
                <ShieldPlus size={16} /> Add
              </button>
            </div>
          </label>
          <p className="muted small">
            In Discord: Settings → Advanced → turn on Developer Mode, then right-click a person → Copy User ID.
          </p>
        </form>
      ) : (
        <p className="muted small">Only the admins set in the server's ADMIN_USER_IDS can add or remove admins.</p>
      )}
    </Modal>
  );
}
