import { useState } from 'react';
import { api } from '../lib/api';
import { ConfirmDialog } from './primitives';

export function GuestSupportRevoke({ requestId }: { requestId: string }) {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [revoked, setRevoked] = useState(false);
  const [error, setError] = useState('');
  const revoke = async () => {
    setBusy(true);
    setError('');
    try {
      await api.guestSupportStaff.revoke(requestId);
      setRevoked(true);
      setConfirm(false);
    } catch {
      setError('Could not confirm revocation. Try again.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mt-3 text-sm">
      {revoked ? (
        <p role="status">
          Guest link and recovery code revoked. The private support record remains.
        </p>
      ) : (
        <button className="text-link instrument" onClick={() => setConfirm(true)}>
          Revoke guest conversation link
        </button>
      )}
      {confirm ? (
        <ConfirmDialog
          title="Revoke the guest link?"
          body={
            <>
              <p>
                The guest will lose access to this conversation, including recovery. This does not
                delete the request or change an account.
              </p>
              {error ? (
                <p role="alert" className="mt-2 text-[color:var(--omr-danger)]">
                  {error}
                </p>
              ) : null}
            </>
          }
          confirmLabel="Confirm revocation"
          danger
          busy={busy}
          onConfirm={() => void revoke()}
          onClose={() => {
            setConfirm(false);
            setError('');
          }}
        />
      ) : null}
    </div>
  );
}
