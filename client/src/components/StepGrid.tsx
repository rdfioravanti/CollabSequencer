/**
 * StepGrid — the pattern editor. Render-isolation strategy:
 *
 *  - The grid itself (track rows x step cells) re-renders only when the
 *    *pattern* changes (step toggles, track meta). It does NOT subscribe to
 *    the playhead.
 *  - The active-step highlight is a separate <Playhead/> component that
 *    subscribes to the engine's `playhead` event and mutates its own DOM
 *    class directly (via ref) — zero React re-renders per tick, no jitter.
 *  - Cell clicks send a mutation; optimistic local echo happens through the
 *    server broadcast (LWW), so we don't double-apply locally.
 *  - Selection + copy/paste: drag across cells to select a range, Ctrl+C/V
 *    or toolbar buttons to copy/paste steps within or across tracks.
 */

import { memo, useCallback, useEffect, useRef, useState } from 'react';
import type { Pattern, Track, SynthVoice, PresenceUser } from '@collab/shared';
import { createTrack, DRUM_KIT_PIECES, totalSteps } from '@collab/shared';
import type { SequencerEngine } from '../audio/engine.js';

interface Selection {
  trackId: string;
  start: number; // inclusive
  end: number;   // inclusive, always >= start
}

interface ClipboardData {
  steps: boolean[];
  velocities: number[];
}

interface StepGridProps {
  pattern: Pattern;
  engine: SequencerEngine;
  users: PresenceUser[];
  currentUserId: string;
  onToggleStep: (trackId: string, step: number, on?: boolean) => void;
  onSetVelocity: (trackId: string, step: number, velocity: number) => void;
  onAddTrack: (track: Track) => void;
  onRemoveTrack: (trackId: string) => void;
  onResizePattern: (bars: number) => void;
  onUpdateCursor: (trackId: string | null, step: number | null) => void;
  onChangeResolution?: (stepsPerBar: number) => void;
  /** Currently active track (for highlighting). */
  activeTrackId?: string | null;
  /** Called when a track is activated (cell click or label click). */
  onSelectTrack?: (trackId: string) => void;
}

export function StepGrid({ pattern, engine, users, currentUserId, onToggleStep, onSetVelocity, onAddTrack, onRemoveTrack, onResizePattern, onUpdateCursor, onChangeResolution, activeTrackId = null, onSelectTrack }: StepGridProps) {
  const steps = totalSteps(pattern);
  const [showAddMenu, setShowAddMenu] = useState(false);
  const [activeCategory, setActiveCategory] = useState<'synth' | 'drum' | 'piano' | null>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [hasClipboard, setHasClipboard] = useState(false);

  // Zoom state: min width per step in pixels (controls horizontal zoom).
  // On small screens, start narrow so a full bar fits without scrolling.
  const [stepWidth, setStepWidth] = useState(() => {
    if (typeof window === 'undefined') return 28;
    if (!window.matchMedia('(pointer: coarse)').matches) return 28;
    const avail = Math.min(window.innerWidth, 768) - 140 - 40; // label col + padding
    return Math.max(16, Math.min(28, Math.floor(avail / 16)));
  });

  // Drag-select state (refs to avoid re-renders during drag)
  const isDragging = useRef(false);
  const dragAnchor = useRef<number | null>(null);
  const dragTrackId = useRef<string | null>(null);

  // Clipboard lives in a ref — no need to re-render on copy.
  const clipboardRef = useRef<ClipboardData | null>(null);

  const handleAddSynth = useCallback((voice: SynthVoice) => {
    onAddTrack(createTrack('synth', { voice, bars: pattern.bars, stepsPerBar: pattern.stepsPerBar }));
    setShowAddMenu(false);
  }, [onAddTrack, pattern.bars, pattern.stepsPerBar]);

  const handleAddDrum = useCallback((name: string, note: number) => {
    onAddTrack(createTrack('drum', { note, name, bars: pattern.bars, stepsPerBar: pattern.stepsPerBar }));
    setShowAddMenu(false);
  }, [onAddTrack, pattern.bars, pattern.stepsPerBar]);

  const handleBarsChange = useCallback((delta: number) => {
    const next = Math.min(16, Math.max(1, pattern.bars + delta));
    if (next !== pattern.bars) onResizePattern(next);
  }, [pattern.bars, onResizePattern]);

  // --- Selection helpers ---------------------------------------------------

  const normalizeSelection = (trackId: string, a: number, b: number): Selection => ({
    trackId,
    start: Math.min(a, b),
    end: Math.max(a, b),
  });

  const handleCellPointerDown = useCallback((trackId: string, step: number, e: React.PointerEvent) => {
    // Only left-click / touch starts selection drag.
    if (e.button !== 0 && e.pointerType === 'mouse') return;

    // Piano tracks are edited in the bottom piano roll, not here — a cell click
    // only activates the track.
    const track = pattern.tracks.find((t) => t.id === trackId);
    if (track?.kind === 'piano') {
      onSelectTrack?.(trackId);
      return;
    }

    if (onSelectTrack) onSelectTrack(trackId);

    isDragging.current = true;
    dragAnchor.current = step;
    dragTrackId.current = trackId;
    setSelection(normalizeSelection(trackId, step, step));
    e.preventDefault(); // prevent text selection during drag
  }, [pattern.tracks, onSelectTrack]);

  const handleCellPointerEnter = useCallback((trackId: string, step: number) => {
    // Send cursor position to server (for remote users to see).
    onUpdateCursor(trackId, step);

    if (!isDragging.current || dragTrackId.current !== trackId) return;
    setSelection(normalizeSelection(trackId, dragAnchor.current!, step));
  }, [onUpdateCursor]);

  // Global pointer-up ends the drag.
  useEffect(() => {
    const onUp = () => { isDragging.current = false; };
    window.addEventListener('pointerup', onUp);
    return () => window.removeEventListener('pointerup', onUp);
  }, []);

  // --- Pan / zoom (scroll wheel) -------------------------------------------
  const gridRef = useRef<HTMLDivElement>(null);

  // Attach a native non-passive wheel listener so preventDefault() works.
  // React registers onWheel as passive at the root, which makes preventDefault
  // a no-op — that's why the browser was scrolling AND zooming simultaneously.
  useEffect(() => {
    const grid = gridRef.current;
    if (!grid) return;

    const handleWheel = (e: WheelEvent) => {
      // Zoom anywhere inside the grid's bounding box EXCEPT over the label
      // column (track names/voices and the "Velocity" label). Gaps between
      // cells belong to the grid container itself, so they zoom too.
      const target = e.target as HTMLElement;
      if (target.closest('.track-label') || target.closest('.velocity-label')) {
        return; // Let normal vertical scroll happen over labels.
      }

      // Plain wheel: pan horizontally through the pattern (matches the piano roll).
      if (!e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        grid.scrollLeft += e.deltaY !== 0 ? e.deltaY : e.deltaX;
        return;
      }

      // Ctrl/Cmd+wheel: zoom horizontally, anchored at the cursor.
      e.preventDefault();
      const delta = e.deltaY > 0 ? -2 : 2;
      const newWidth = Math.max(16, Math.min(80, stepWidth + delta));
      if (newWidth === stepWidth) return;

      const gap = 3;
      const labelWidth = 140;

      // Measure from the grid element itself: its client rect already excludes
      // border and padding, and scrollLeft is included in getBoundingClientRect,
      // so this stays correct regardless of window size or current scroll.
      const rect = grid.getBoundingClientRect();
      const mouseXInView = e.clientX - rect.left;

      // Content X coordinate of the mouse (0 = start of the step area).
      const contentX = mouseXInView + grid.scrollLeft - labelWidth;
      if (contentX < 0) return; // Mouse is over the sticky label column.

      // Continuous position in "step units" — no flooring, so the anchor point
      // under the cursor stays exactly under the cursor after zooming.
      const stepPos = contentX / (stepWidth + gap);

      // Where that same step-unit position lands with the new width. The last
      // pixel of the grid is padding, so subtract it from the max scroll.
      const newContentX = stepPos * (newWidth + gap);
      const maxScroll = Math.max(0, grid.scrollWidth - grid.clientWidth);
      const targetScroll = Math.min(maxScroll, Math.max(0, newContentX - mouseXInView));

      // Update state, then apply the scroll before the browser paints.
      setStepWidth(newWidth);
      requestAnimationFrame(() => {
        if (grid) grid.scrollLeft = targetScroll;
      });
    };

    grid.addEventListener('wheel', handleWheel, { passive: false });
    return () => grid.removeEventListener('wheel', handleWheel);
  }, [stepWidth]);

  // --- Copy / Paste --------------------------------------------------------

  const handleCopy = useCallback(() => {
    if (!selection) return;
    const track = pattern.tracks.find((t) => t.id === selection.trackId);
    if (!track) return;
    const len = selection.end - selection.start + 1;
    clipboardRef.current = {
      steps: track.steps.slice(selection.start, selection.start + len),
      velocities: track.velocities.slice(selection.start, selection.start + len),
    };
    setHasClipboard(true);
  }, [selection, pattern.tracks]);

  const handlePaste = useCallback(() => {
    if (!clipboardRef.current || !selection) return;
    const clip = clipboardRef.current;
    const pasteStart = selection.start;
    for (let i = 0; i < clip.steps.length; i++) {
      const targetStep = pasteStart + i;
      if (targetStep >= steps) break; // clamp to pattern length
      onToggleStep(selection.trackId, targetStep, clip.steps[i]);
      onSetVelocity(selection.trackId, targetStep, clip.velocities[i]!);
    }
  }, [selection, steps, onToggleStep, onSetVelocity]);

  const handleClearSelection = useCallback(() => {
    setSelection(null);
  }, []);

  // --- Keyboard shortcuts --------------------------------------------------

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      // Don't intercept when typing in an input.
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;

      if ((e.ctrlKey || e.metaKey) && e.key === 'c') {
        e.preventDefault();
        handleCopy();
      } else if ((e.ctrlKey || e.metaKey) && e.key === 'v') {
        e.preventDefault();
        handlePaste();
      } else if (e.key === 'Escape') {
        handleClearSelection();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [handleCopy, handlePaste, handleClearSelection]);

  // --- Render --------------------------------------------------------------

  const isSelected = (trackId: string, step: number): boolean => {
    if (!selection || selection.trackId !== trackId) return false;
    return step >= selection.start && step <= selection.end;
  };

  return (
    <div className="step-grid-wrapper">
      {/* Toolbar: add track + bar count + copy/paste */}
      <div className="grid-toolbar">
        <div className="toolbar-group">
          <button className="toolbar-btn" onClick={() => { setShowAddMenu((v) => !v); setActiveCategory(null); }}>
            + Add Track
          </button>
          {showAddMenu && (
            <div className="add-track-menu" onMouseLeave={() => setShowAddMenu(false)}>
              <div className="menu-column">
                <div className="menu-section">Instrument Type</div>
                <button
                  className={`menu-item ${activeCategory === 'synth' ? 'active' : ''}`}
                  onClick={() => setActiveCategory('synth')}
                >
                  Synth →
                </button>
                <button
                  className={`menu-item ${activeCategory === 'drum' ? 'active' : ''}`}
                  onClick={() => setActiveCategory('drum')}
                >
                  Drums →
                </button>
                <button
                  className={`menu-item ${activeCategory === 'piano' ? 'active' : ''}`}
                  onClick={() => setActiveCategory('piano')}
                >
                  Piano →
                </button>
              </div>

              {activeCategory === 'piano' && (
                <div className="menu-column submenu">
                  <div className="menu-section">Pitched Instruments</div>
                  <button className="menu-item" onClick={() => { onAddTrack(createTrack('piano', { bars: pattern.bars, stepsPerBar: pattern.stepsPerBar })); setShowAddMenu(false); }}>
                    Piano
                  </button>
                </div>
              )}

              {activeCategory === 'synth' && (
                <div className="menu-column submenu">
                  <div className="menu-section">Synth Voices</div>
                  {(['sub', 'bass', 'lead', 'pluck', 'pad', 'arp'] as SynthVoice[]).map((v) => (
                    <button key={v} className="menu-item" onClick={() => handleAddSynth(v)}>
                      {v.charAt(0).toUpperCase() + v.slice(1)}
                    </button>
                  ))}
                </div>
              )}

              {activeCategory === 'drum' && (
                <div className="menu-column submenu">
                  <div className="menu-section">Drum Pieces</div>
                  {DRUM_KIT_PIECES.map((d) => (
                    <button key={d.name} className="menu-item" onClick={() => handleAddDrum(d.name, d.note)}>
                      {d.name.charAt(0).toUpperCase() + d.name.slice(1)}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        <div className="toolbar-group">
          <button
            className="toolbar-btn"
            onClick={handleCopy}
            disabled={!selection}
            title="Copy selected steps (Ctrl+C)"
          >
            Copy
          </button>
          <button
            className="toolbar-btn"
            onClick={handlePaste}
            disabled={!hasClipboard || !selection}
            title="Paste at selection start (Ctrl+V)"
          >
            Paste
          </button>
        </div>

        <div className="toolbar-group">
          <label className="bars-control">
            Bars
            <button className="toolbar-btn small" onClick={() => handleBarsChange(-1)} disabled={pattern.bars <= 1}>−</button>
            <span className="bars-value">{pattern.bars}</span>
            <button className="toolbar-btn small" onClick={() => handleBarsChange(1)} disabled={pattern.bars >= 16}>+</button>
          </label>
        </div>

        {onChangeResolution && (
          <div className="toolbar-group">
            <label className="resolution-control">
              Grid:
              <select
                value={pattern.stepsPerBar}
                onChange={(e) => {
                  const newRes = Number(e.target.value);
                  // Warn if switching from 32nd to 16th with active steps.
                  if (newRes === 16 && pattern.stepsPerBar === 32) {
                    const hasActiveSteps = pattern.tracks.some(t => t.steps.some(s => s));
                    if (hasActiveSteps) {
                      if (!confirm('Switching to 16th notes will delete all 32nd note placements. Continue?')) {
                        return;
                      }
                    }
                  }
                  // Adjust zoom: halve step width when going to 32nd, double when going to 16th.
                  if (newRes === 32 && pattern.stepsPerBar === 16) {
                    setStepWidth(Math.max(16, Math.floor(stepWidth / 2)));
                  } else if (newRes === 16 && pattern.stepsPerBar === 32) {
                    setStepWidth(Math.min(80, stepWidth * 2));
                  }
                  onChangeResolution(newRes);
                }}
                className="resolution-select"
              >
                <option value={16}>16th</option>
                <option value={32}>32nd</option>
              </select>
            </label>
          </div>
        )}
      </div>

      <div className="step-grid" ref={gridRef} onMouseLeave={() => onUpdateCursor(null, null)}>
        <div className="grid-header" style={{ gridTemplateColumns: `140px repeat(${steps}, ${stepWidth}px)` }}>
          <div className="track-label header">Track</div>
          {Array.from({ length: steps }, (_, i) => {
            // Quarter note markers: every 4 steps at 16th resolution, every 8 steps at 32nd.
            const stepsPerBeat = pattern.stepsPerBar / 4;
            const isBeat = i % stepsPerBeat === 0;
            return (
              <div key={i} className={`step-num ${isBeat ? 'bar' : ''}`}>
                {isBeat ? Math.floor(i / stepsPerBeat) + 1 : ''}
              </div>
            );
          })}
        </div>

        {pattern.tracks.map((track) => (
          <div key={track.id} className={`track-group ${track.id === activeTrackId ? 'active' : ''}`}>
            <TrackRow
              track={track}
              steps={steps}
              stepWidth={stepWidth}
              stepsPerBeat={pattern.stepsPerBar / 4}
              onToggleStep={onToggleStep}
              onRemoveTrack={onRemoveTrack}
              onCellPointerDown={handleCellPointerDown}
              onCellPointerEnter={handleCellPointerEnter}
              isSelected={isSelected}
              onSelectTrack={onSelectTrack}
            />
            <VelocityLane
              track={track}
              steps={steps}
              stepWidth={stepWidth}
              onSetVelocity={onSetVelocity}
            />
          </div>
        ))}
        {/* Playhead overlay lives outside the rows so it never re-renders them. */}
        <Playhead engine={engine} steps={steps} stepWidth={stepWidth} />

        {/* Remote user cursors — colored markers showing where others are hovering. */}
        {users.map((user) => {
          if (user.id === currentUserId || !user.cursor) return null;
          const track = pattern.tracks.find((t) => t.id === user.cursor!.trackId);
          if (!track) return null; // cursor on a deleted track
          return (
            <RemoteCursor
              key={user.id}
              name={user.name}
              color={user.color}
              step={user.cursor.step}
              stepWidth={stepWidth}
            />
          );
        })}
      </div>
    </div>
  );
}

/** One track row. Memoized: only re-renders when this track's data changes. */
const TrackRow = memo(function TrackRow({
  track,
  steps,
  stepWidth,
  stepsPerBeat,
  onToggleStep,
  onRemoveTrack,
  onCellPointerDown,
  onCellPointerEnter,
  isSelected,
  onSelectTrack,
}: {
  track: Track;
  steps: number;
  stepWidth: number;
  stepsPerBeat: number;
  onToggleStep: (trackId: string, step: number) => void;
  onRemoveTrack: (trackId: string) => void;
  onCellPointerDown: (trackId: string, step: number, e: React.PointerEvent) => void;
  onCellPointerEnter: (trackId: string, step: number) => void;
  isSelected: (trackId: string, step: number) => boolean;
  onSelectTrack?: (trackId: string) => void;
}) {
  // Piano tracks are view-only here; notes are placed in the piano roll panel.
  const readOnly = track.kind === 'piano';
  return (
    <div className="grid-row" style={{ gridTemplateColumns: `140px repeat(${steps}, ${stepWidth}px)` }}>
      <div className="track-label">
        <div
          className="track-label-info"
          onClick={() => onSelectTrack?.(track.id)}
          style={{ cursor: 'pointer' }}
          title="Activate this track"
        >
          <span className="track-name">{track.name}</span>
          <span className="track-voice">{track.kind === 'synth' ? track.voice : track.kind === 'piano' ? 'piano' : 'drum'}</span>
        </div>
        <button
          className="track-delete"
          onClick={() => onRemoveTrack(track.id)}
          aria-label={`Delete ${track.name}`}
          title={`Delete ${track.name}`}
        >
          ×
        </button>
      </div>
      {Array.from({ length: steps }, (_, i) => (
        <StepCell
          key={i}
          active={!!track.steps[i]}
          beat={i % stepsPerBeat === 0}
          selected={!readOnly && isSelected(track.id, i)}
          onClick={readOnly ? undefined : () => onToggleStep(track.id, i)}
          onPointerDown={(e) => onCellPointerDown(track.id, i, e)}
          onPointerEnter={() => onCellPointerEnter(track.id, i)}
          aria-label={`${track.name} step ${i + 1}`}
        />
      ))}
    </div>
  );
});

const StepCell = memo(function StepCell({
  active,
  beat,
  selected,
  onClick,
  onPointerDown,
  onPointerEnter,
}: {
  active: boolean;
  beat: boolean;
  selected: boolean;
  onClick?: () => void;
  onPointerDown: (e: React.PointerEvent) => void;
  onPointerEnter: () => void;
}) {
  return (
    <button
      className={`step-cell ${active ? 'on' : ''} ${beat ? 'beat' : ''} ${selected ? 'selected' : ''}`}
      onClick={onClick}
      onPointerDown={onPointerDown}
      onPointerEnter={onPointerEnter}
      aria-pressed={active}
    />
  );
});

/**
 * Playhead — subscribes to the engine directly and moves a DOM element via
 * ref. This is the ONLY component that reacts to per-step ticks, and it does
 * so without React re-renders (class mutation on a ref'd node).
 */
function Playhead({ engine, steps, stepWidth }: { engine: SequencerEngine; steps: number; stepWidth: number }) {
  const colRef = useRef<HTMLDivElement>(null);
  const lastStep = useRef(-1);

  useEffect(() => {
    return engine.on('playhead', ({ step }) => {
      if (step === lastStep.current) return;
      lastStep.current = step;
      const el = colRef.current;
      if (!el) return;
      // Move the highlight column: 10px grid padding + 140px label + step
      // position with gaps. Each step occupies (stepWidth + 3px gap) in the
      // grid. Absolutely positioned children are placed relative to the
      // padding box, so the padding offset is required to line up with cells.
      const gap = 3;
      const xPosition = 10 + 140 + step * (stepWidth + gap);
      el.style.transform = `translateX(${xPosition}px)`;
      el.style.width = `${stepWidth}px`;
    });
  }, [engine, steps, stepWidth]);

  return <div ref={colRef} className="playhead" aria-hidden="true" />;
}

/** Remote cursor marker — a colored vertical line + name label showing where another user is hovering. */
const RemoteCursor = memo(function RemoteCursor({
  name,
  color,
  step,
  stepWidth,
}: {
  name: string;
  color: string;
  step: number;
  stepWidth: number;
}) {
  const gap = 3;
  // The grid container has 10px padding (see .step-grid), and absolutely
  // positioned children are placed relative to the padding box — so the first
  // step cell starts at 10 + 140px, not 140px. Without the padding offset the
  // marker lands ~10px left of the hovered cell. The line's own 2px border is
  // part of its box, so shift it left by half that width to put its center
  // exactly on the cell's center.
  const lineCenter = 10 + 140 + step * (stepWidth + gap) + stepWidth / 2;

  return (
    <div className="remote-cursor" style={{ transform: `translateX(${lineCenter - 1}px)`, borderColor: color }}>
      <span className="remote-cursor-label" style={{ backgroundColor: color, transform: 'translateX(-50%)' }}>{name}</span>
    </div>
  );
});

/** Velocity lane — horizontal bar below each track row for editing per-step velocity. */
const VelocityLane = memo(function VelocityLane({
  track,
  steps,
  stepWidth,
  onSetVelocity,
}: {
  track: Track;
  steps: number;
  stepWidth: number;
  onSetVelocity: (trackId: string, step: number, velocity: number) => void;
}) {
  const laneRef = useRef<HTMLDivElement>(null);
  const isDragging = useRef(false);

  // Piano velocities are mirrored from the notes in the piano roll — view only.
  const readOnly = track.kind === 'piano';

  const handlePointerDown = useCallback((e: React.PointerEvent) => {
    if (readOnly) return;
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    isDragging.current = true;
    e.preventDefault();
    updateVelocityFromPointer(e);
  }, [readOnly]);

  const handlePointerMove = useCallback((e: React.PointerEvent) => {
    if (readOnly || !isDragging.current) return;
    updateVelocityFromPointer(e);
  }, [readOnly]);

  useEffect(() => {
    const onUp = () => { isDragging.current = false; };
    window.addEventListener('pointerup', onUp);
    return () => window.removeEventListener('pointerup', onUp);
  }, []);

  const updateVelocityFromPointer = (e: React.PointerEvent) => {
    const lane = laneRef.current;
    if (!lane) return;

    // Get the lane's position relative to the viewport.
    const rect = lane.getBoundingClientRect();
    const y = e.clientY - rect.top;
    const velocity = Math.max(0, Math.min(1, 1 - y / rect.height));

    // Find which step the pointer is over by checking each step element's bounds.
    // This is more robust than arithmetic calculations with gaps and borders.
    const stepElements = lane.querySelectorAll('.velocity-step');
    let stepIndex = -1;

    for (let i = 0; i < stepElements.length; i++) {
      const stepRect = stepElements[i].getBoundingClientRect();
      if (e.clientX >= stepRect.left && e.clientX < stepRect.right) {
        stepIndex = i;
        break;
      }
    }

    if (stepIndex >= 0 && stepIndex < steps) {
      onSetVelocity(track.id, stepIndex, velocity);
    }
  };

  return (
    <div
      ref={laneRef}
      className="velocity-lane"
      style={{ gridTemplateColumns: `140px repeat(${steps}, ${stepWidth}px)` }}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
    >
      <div className="velocity-label">Velocity</div>
      {Array.from({ length: steps }, (_, i) => (
        <div key={i} className={`velocity-step ${track.steps[i] ? 'active' : ''}`}>
          <div
            className="velocity-bar"
            style={{ height: `${(track.velocities[i] ?? 0.8) * 100}%` }}
          />
        </div>
      ))}
    </div>
  );
});