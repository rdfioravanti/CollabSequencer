/**
 * LandingPage — the entry gate before joining a room.
 *
 * Two paths in, one path out:
 *  - Arriving via a share link (?room=<code>): the code is pre-filled and the
 *    user only needs to enter their name, then "Join Room".
 *  - Starting fresh: enter a name, then either "Create Room" (generates a new
 *    6-char code) or "Join Room" (type/paste a code).
 *
 * The name is required because presence is per-user; the room code is the
 * shared secret that puts people in the same jam. Neither is sent anywhere
 * until the user commits — this page is purely local state + one callback.
 */

import { useState } from 'react';

interface LandingPageProps {
  /** Room code pre-filled from the URL, if any. */
  initialCode: string;
  /** Called with the chosen name, room code, and optional password when the user commits. */
  onEnter: (name: string, roomCode: string, password?: string) => void;
}

/** Generate a readable 6-char room code (no ambiguous 0/O/1/l/I). */
export function generateRoomCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  for (const b of bytes) code += alphabet[b % alphabet.length];
  return code;
}

export function LandingPage({ initialCode, onEnter }: LandingPageProps) {
  const [name, setName] = useState('');
  const [code, setCode] = useState(initialCode);
  const [joining, setJoining] = useState(Boolean(initialCode));
  const [error, setError] = useState<string | null>(null);
  const [setPassword, setSetPassword] = useState(false);
  const [password, setPasswordState] = useState('');

  const trimmedName = name.trim();
  const trimmedCode = code.trim().toUpperCase();

  const canCreate = trimmedName.length > 0;
  const canJoin = trimmedName.length > 0 && trimmedCode.length > 0;

  const handleCreate = () => {
    if (!canCreate) return;
    onEnter(trimmedName, generateRoomCode(), setPassword ? password : undefined);
  };

  const handleJoin = () => {
    if (!canJoin) {
      setError('Enter a name and a room code.');
      return;
    }
    onEnter(trimmedName, trimmedCode, password || undefined);
  };

  return (
    <div className="landing">
      <div className="landing-card">
        <h1 className="landing-title">Collab Sequencer</h1>
        <p className="landing-sub">Jam together in the browser. Steps, synths, and automation — live.</p>

        <label className="landing-field">
          <span>Your name</span>
          <input
            autoFocus
            type="text"
            value={name}
            maxLength={24}
            placeholder="e.g. Alex"
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') (joining ? handleJoin : handleCreate)();
            }}
          />
        </label>

        {joining && (
          <label className="landing-field">
            <span>Room code</span>
            <input
              type="text"
              value={code}
              maxLength={6}
              placeholder="ABC123"
              onChange={(e) => setCode(e.target.value.toUpperCase())}
              onKeyDown={(e) => e.key === 'Enter' && handleJoin()}
            />
          </label>
        )}

        {joining ? (
          <label className="landing-field">
            <span>Password (if required)</span>
            <input
              type="password"
              value={password}
              placeholder="Leave blank if none"
              onChange={(e) => setPasswordState(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && handleJoin()}
            />
          </label>
        ) : (
          <>
            <label className="landing-checkbox">
              <input
                type="checkbox"
                checked={setPassword}
                onChange={(e) => setSetPassword(e.target.checked)}
              />
              <span>Set a password for this room</span>
            </label>
            {setPassword && (
              <label className="landing-field">
                <span>Password</span>
                <input
                  type="password"
                  value={password}
                  placeholder="Enter password"
                  onChange={(e) => setPasswordState(e.target.value)}
                />
              </label>
            )}
          </>
        )}

        {error && <p className="landing-error">{error}</p>}

        <div className="landing-actions">
          {!joining ? (
            <>
              <button className="primary" onClick={handleCreate} disabled={!canCreate}>
                Create Room
              </button>
              <button onClick={() => setJoining(true)}>Join a Room</button>
            </>
          ) : (
            <>
              <button className="primary" onClick={handleJoin} disabled={!canJoin}>
                Join Room
              </button>
              {!initialCode && <button onClick={() => setJoining(false)}>Back</button>}
            </>
          )}
        </div>

        <p className="landing-hint">
          {joining
            ? 'Paste a room code from a share link, or type one.'
            : 'Create a room to get a shareable code, or join an existing one.'}
        </p>
      </div>
    </div>
  );
}