/**
 * ShareBar — snapshot save/load and shareable URLs.
 *
 * Two sharing paths:
 *  1. Room URL (?room=<id>) — already in the address bar; "Copy" grabs it.
 *  2. Snapshot (/snapshot/<id>) — "Save Snapshot" asks the server to persist
 *     the current pattern and returns an id; the share link is built from it.
 *     Opening a /snapshot/<id> link loads that snapshot into whatever room you're in.
 *
 * Export (WAV bounce) lives here too: engine.renderWav() renders offline and
 * we hand back a download blob URL. Stems (per-track WAVs) are the natural
 * next step — renderWav already takes a pattern, so per-track export is a
 * filter away.
 */

import { useState } from 'react';
import type { SequencerEngine } from '../audio/engine.js';

interface ShareBarProps {
  engine: SequencerEngine;
  onSaveSnapshot: () => void;
  snapshotId: string | null;
}

export function ShareBar({ engine, onSaveSnapshot, snapshotId }: ShareBarProps) {
  const [copied, setCopied] = useState(false);
  const [exporting, setExporting] = useState(false);

  const roomUrl = `${location.origin}${location.pathname}?room=${new URLSearchParams(location.search).get('room') ?? ''}`;
  const snapshotUrl = snapshotId ? `${location.origin}/snapshot/${snapshotId}` : null;

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard API needs a secure context; fall back to prompt.
      window.prompt('Copy this link:', text);
    }
  };

  const exportWav = async () => {
    setExporting(true);
    try {
      const blob = await engine.renderWav();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `jam-${Date.now()}.wav`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="share-bar">
      <button onClick={() => copy(roomUrl)}>{copied ? '✓ Copied' : 'Copy Room Link'}</button>
      <button onClick={onSaveSnapshot}>Save Snapshot</button>
      {snapshotUrl && (
        <button onClick={() => copy(snapshotUrl)}>Copy Snapshot Link</button>
      )}
      <button onClick={exportWav} disabled={exporting}>
        {exporting ? 'Rendering…' : 'Export WAV'}
      </button>
    </div>
  );
}