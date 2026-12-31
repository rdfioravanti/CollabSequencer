/**
 * TransportBar — play/pause, BPM, position display, and the audio-unlock gate.
 *
 * The unlock button is the app's autoplay-policy answer: browsers require a
 * user gesture before audio can start, so we show a prominent "Enable Audio"
 * state until engine.unlock() succeeds. Play/pause sends transport updates to
 * the room; BPM changes are throttled by the input (onChange fires per keystroke).
 */

import { useEffect, useState } from 'react';
import type { TransportState } from '@collab/shared';
import type { SequencerEngine } from '../audio/engine.js';

interface TransportBarProps {
  transport: TransportState;
  engine: SequencerEngine;
  onTogglePlay: () => void;
  onBpmChange: (bpm: number) => void;
  onSeek: (position: number) => void;
  onSwingChange: (swing: number) => void;
  onModeChange?: (mode: 'loop' | 'song') => void;
}

export function TransportBar({ transport, engine, onTogglePlay, onBpmChange, onSeek, onSwingChange, onModeChange }: TransportBarProps) {
  const [unlocked, setUnlocked] = useState(engine.unlocked);
  const [bpmDraft, setBpmDraft] = useState(String(transport.bpm));

  // Keep the BPM input in sync when peers change it.
  useEffect(() => {
    setBpmDraft(String(transport.bpm));
  }, [transport.bpm]);

  const handleUnlock = async () => {
    const ok = await engine.unlock();
    setUnlocked(ok);
  };

  return (
    <div className="transport-bar">
      {!unlocked && (
        <button className="unlock-btn" onClick={handleUnlock}>
          🔊 Enable Audio
        </button>
      )}
      <button
        className="play-btn"
        onClick={onTogglePlay}
        disabled={!unlocked}
        title={transport.playing ? 'Pause' : 'Play'}
      >
        {transport.playing ? '⏸' : '▶'}
      </button>
      <button className="stop-btn" onClick={() => onSeek(0)} disabled={!unlocked} title="Rewind">
        ⏮
      </button>
      <label className="bpm-label">
        BPM
        <input
          type="number"
          min={40}
          max={240}
          value={bpmDraft}
          onChange={(e) => setBpmDraft(e.target.value)}
          onBlur={() => {
            const bpm = Number(bpmDraft);
            if (Number.isFinite(bpm) && bpm >= 40 && bpm <= 240) onBpmChange(bpm);
          }}
          onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
        />
      </label>
      <label className="swing-label">
        Swing
        <input
          type="range"
          min={0}
          max={100}
          value={Math.round((transport.swing ?? 0) * 100)}
          onChange={(e) => onSwingChange(Number(e.target.value) / 100)}
        />
        <span className="swing-value">{Math.round((transport.swing ?? 0) * 100)}%</span>
      </label>
      <span className="position-display">step {Math.floor(transport.position)}</span>

      {onModeChange && (
        <label className="mode-label">
          Mode
          <select
            value={transport.mode ?? 'loop'}
            onChange={(e) => onModeChange(e.target.value as 'loop' | 'song')}
          >
            <option value="loop">Loop</option>
            <option value="song">Song</option>
          </select>
        </label>
      )}
    </div>
  );
}