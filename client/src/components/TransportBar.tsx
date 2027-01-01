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
  onModeChange?: (mode: 'loop' | 'song') => void;
  onLoopRangeChange?: (range: { start: number; end: number } | null) => void;
  follow?: boolean;
  onFollowChange?: (follow: boolean) => void;
  steps: number;
}

/** Format a step count as bars.beats.64ths for tooltip display. */
function formatBarBeats(steps: number): string {
  const STEPS_PER_BAR = 64; // shared/src/model.ts stepsPerBar
  const bar = Math.floor(steps / STEPS_PER_BAR);
  const beat = Math.floor((steps % STEPS_PER_BAR) / 16);
  const sub = steps % 16;
  return `${bar}.${beat}.${sub}`;
}

export function TransportBar({ transport, engine, onTogglePlay, onBpmChange, onSeek, onModeChange, onLoopRangeChange, follow = false, onFollowChange, steps }: TransportBarProps) {
  const [unlocked, setUnlocked] = useState(engine.unlocked);
  const [bpmDraft, setBpmDraft] = useState(String(transport.bpm));
  const safeSteps = Number.isFinite(steps) && steps > 0 ? steps : 128;

  // Loop range fields: draft state committed on blur/Enter (same pattern as BPM).
  const [loopStartDraft, setLoopStartDraft] = useState('');
  const [loopLenDraft, setLoopLenDraft] = useState('');

  // Keep the BPM input in sync when peers change it.
  useEffect(() => {
    setBpmDraft(String(transport.bpm));
  }, [transport.bpm]);

  // Keep loop field drafts in sync with room state (peers / brace drag).
  useEffect(() => {
    if (transport.loopRange) {
      setLoopStartDraft(String(transport.loopRange.start));
      setLoopLenDraft(String(transport.loopRange.end - transport.loopRange.start));
    }
  }, [transport.loopRange?.start, transport.loopRange?.end]);

  const commitLoopStart = () => {
    if (!transport.loopRange) return;
    const v = Number(loopStartDraft);
    if (Number.isFinite(v) && v >= 0 && v < safeSteps) {
      const start = Math.floor(v);
      // Keep the length intact when possible, clamped to pattern end.
      const len = transport.loopRange.end - transport.loopRange.start;
      onLoopRangeChange?.({ start, end: Math.min(safeSteps, start + len) });
    } else {
      setLoopStartDraft(String(transport.loopRange.start));
    }
  };

  const commitLoopLen = () => {
    if (!transport.loopRange) return;
    const v = Number(loopLenDraft);
    if (Number.isFinite(v) && v >= 1 && transport.loopRange.start + v <= safeSteps) {
      onLoopRangeChange?.({ start: transport.loopRange.start, end: transport.loopRange.start + Math.floor(v) });
    } else {
      setLoopLenDraft(String(transport.loopRange.end - transport.loopRange.start));
    }
  };

  const handleUnlock = async () => {
    const ok = await engine.unlock();
    setUnlocked(ok);
  };

  return (
    <div className="transport-bar">
      <div className="transport-group">
        {!unlocked && (
          <button className="unlock-btn" onClick={handleUnlock}>
            Enable Audio
          </button>
        )}
        <button
          className="play-btn"
          onClick={onTogglePlay}
          disabled={!unlocked}
          title={transport.playing ? 'Pause (Space)' : 'Play (Space)'}>
          {transport.playing ? 'Ⅱ' : '▶'}
        </button>
        <button className="stop-btn" onClick={() => onSeek(0)} disabled={!unlocked} title="Rewind to start (Home)">
          ⏮
        </button>
      </div>
      <label className="bpm-label">
        BPM
        <div className="bpm-stepper">
          <input
            type="text"
            inputMode="numeric"
            value={bpmDraft}
            onChange={(e) => setBpmDraft(e.target.value)}
            onBlur={() => {
              const bpm = Number(bpmDraft);
              if (Number.isFinite(bpm) && bpm >= 40 && bpm <= 240) onBpmChange(bpm);
              else setBpmDraft(String(transport.bpm));
            }}
            onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
          />
          <button
            type="button"
            onClick={() => {
              const bpm = Math.max(40, Math.min(240, Number(bpmDraft) - 1));
              setBpmDraft(String(bpm));
              onBpmChange(bpm);
            }}
            title="Decrease BPM"
            aria-label="Decrease BPM"
          >
            −
          </button>
          <button
            type="button"
            onClick={() => {
              const bpm = Math.max(40, Math.min(240, Number(bpmDraft) + 1));
              setBpmDraft(String(bpm));
              onBpmChange(bpm);
            }}
            title="Increase BPM"
            aria-label="Increase BPM"
          >
            +
          </button>
        </div>
      </label>
      <span className="position-display">step {Math.floor(transport.position)}</span>

      <button
        className={`loop-toggle ${transport.loopRange ? 'active' : ''}`}
        onClick={() => onLoopRangeChange?.(transport.loopRange ? null : { start: 0, end: safeSteps })}
        title={transport.loopRange ? 'Disable loop region' : 'Enable loop region'}
        aria-label={transport.loopRange ? 'Disable loop region' : 'Enable loop region'}
      >
        Loop
      </button>
      {transport.loopRange && (
        <>
          <label className="loop-field" title={formatBarBeats(transport.loopRange.start)}>
            Start
            <input
              type="text"
              inputMode="numeric"
              value={loopStartDraft}
              onChange={(e) => setLoopStartDraft(e.target.value)}
              onBlur={() => commitLoopStart()}
              onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
            />
          </label>
          <label className="loop-field" title={formatBarBeats(transport.loopRange.end - transport.loopRange.start)}>
            Length
            <input
              type="text"
              inputMode="numeric"
              value={loopLenDraft}
              onChange={(e) => setLoopLenDraft(e.target.value)}
              onBlur={() => commitLoopLen()}
              onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
            />
          </label>
        </>
      )}
      <button
        className={`follow-toggle ${follow ? 'active' : ''}`}
        onClick={() => onFollowChange?.(!follow)}
        title={follow ? 'Turn off follow' : 'Follow playhead'}
        aria-label={follow ? 'Turn off follow' : 'Follow playhead'}
      >
        Follow
      </button>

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
      <div className="transport-status">
        <span>{unlocked ? 'Audio ready' : 'Audio locked'}</span>
        <span>•</span>
        <span>{transport.mode === 'song' ? 'Song' : 'Pattern'} mode</span>
      </div>
    </div>
  );
}