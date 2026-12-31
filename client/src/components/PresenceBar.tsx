/**
 * PresenceBar — who's in the room, plus connection status.
 * Re-renders only when the roster or status changes (not on every mutation).
 */

import type { PresenceUser } from '@collab/shared';
import type { ConnectionStatus } from '../state/useRoom.js';

interface PresenceBarProps {
  users: PresenceUser[];
  status: ConnectionStatus;
}

export function PresenceBar({ users, status }: PresenceBarProps) {
  return (
    <div className="presence-bar">
      <span className={`conn-dot ${status}`} title={status} />
      <div className="user-chips">
        {users.map((u) => (
          <span key={u.id} className="user-chip" style={{ borderColor: u.color }}>
            <span className="user-dot" style={{ background: u.color }} />
            {u.name}
          </span>
        ))}
      </div>
    </div>
  );
}