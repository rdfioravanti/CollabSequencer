/**
 * Timeline — the read-only pattern overview. Render-isolation strategy:
 *
 *  - The grid itself (track rows x step cells) re-renders only when the
 *    *pattern* changes (notes placed, track meta). It does NOT subscribe to
 *    the playhead.
 *  - The active-step highlight is a separate <Playhead/> component that
 *    subscribes to the engine's `playhead` event and mutates its own DOM
 *    class directly (via ref) — zero React re-renders per tick, no jitter.
 *  - Cells are not editable: clicking one only activates its track. All note
 *    editing happens in the per-track bottom editor (see NoteEditor).
 */

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Pattern, Track, SynthVoice, PresenceUser } from '@collab/shared';
import { createTrack, DRUM_KIT_PIECES, totalSteps } from '@collab/shared';
import type { SequencerEngine } from '../../audio/engine.js';
import { TrackMenu } from '../TrackMenu.js';
import type { TrackMenuItem } from '../TrackMenu.js';
import { LABEL_WIDTH, GRID_PADDING, STEP_GAP, stepToX, xToStep, spanWidth } from './geometry.js';

interface TimelineProps {
  pattern: Pattern;
  engine: SequencerEngine;
  users: PresenceUser[];
  currentUserId: string;
  onAddTrack: (track: Track) => void;
  onRemoveTrack: (trackId: string) => void;
  onResizePattern: (bars: number) => void;
  onUpdateCursor: (trackId: string | null, step: number | null) => void;
  /** Currently active track (for highlighting). */
  activeTrackId?: string | null;
  /** Called when a track is activated (cell click or label click). */
  onSelectTrack?: (trackId: string) => void;
  /** Open a docked window scoped to a track (from the per-track menu). */
  onOpenWindow?: (windowType: 'fxRack' | 'automationEditor' | 'pianoRoll' | 'mixer', trackId: string) => void;
  onRenameTrack?: (trackId: string, name: string) => void;
  onSetTrackMeta?: (trackId: string, patch: { muted?: boolean; solo?: boolean; color?: string | null }) => void;
  onSeek?: (position: number) => void;
  onLoopRangeChange?: (range: { start: number; end: number } | null) => void;
  loopRange?: { start: number; end: number } | null;
  locators?: Array<{ id: string; name: string; position: number }>;
  onLocatorsChange?: (locators: Array<{ id: string; name: string; position: number }>) => void;
  followPlayhead?: boolean;
}

/** Palette for the track color picker — fixed hues that read well on dark lanes. */
const TRACK_COLORS = ['#e5484d', '#f5a623', '#46a758', '#0091ff', '#8e4ec6', '#ff6bcb'];

export function Timeline({ pattern, engine, users, currentUserId, onAddTrack, onRemoveTrack, onResizePattern, onUpdateCursor, activeTrackId = null, onSelectTrack, onOpenWindow, onRenameTrack, onSetTrackMeta, onSeek, onLoopRangeChange, loopRange, locators = [], onLocatorsChange, followPlayhead = false }: TimelineProps) {
  const steps = totalSteps(pattern);
  const [showAddMenu, setShowAddMenu] = useState(false);
  // Right-click menu for a locator: rename / delete. Keyed by locator id so the
  // menu always knows which marker it belongs to.
  const [locatorMenu, setLocatorMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const [activeCategory, setActiveCategory] = useState<'synth' | 'drum' | 'piano' | null>(null);
  const addMenuCloseTimerRef = useRef<number | null>(null);

  const cancelAddMenuClose = useCallback(() => {
    if (addMenuCloseTimerRef.current !== null) {
      window.clearTimeout(addMenuCloseTimerRef.current);
      addMenuCloseTimerRef.current = null;
    }
  }, []);

  const scheduleAddMenuClose = useCallback(() => {
    cancelAddMenuClose();
    addMenuCloseTimerRef.current = window.setTimeout(() => {
      setShowAddMenu(false);
      setActiveCategory(null);
      addMenuCloseTimerRef.current = null;
    }, 180);
  }, [cancelAddMenuClose]);

  useEffect(() => () => {
    if (addMenuCloseTimerRef.current !== null) window.clearTimeout(addMenuCloseTimerRef.current);
  }, []);

  // Zoom state: min width per step in pixels (controls horizontal zoom).
  // On small screens, start narrow so a full bar fits without scrolling.
  const [stepWidth, setStepWidth] = useState(() => {
    if (typeof window === 'undefined') return 10;
    const available = window.innerWidth - 170;
    return Math.max(6, Math.min(12, available / Math.max(steps, 1)));
  });
  /**
   * Loop brace drag — supports three modes: 'create' (drag from empty ruler),
   * 'move' (drag the body), 'resize-left' / 'resize-right' (drag an edge).
   *
   * The server forces position = loopRange.start on every non-null range change,
   * so per-pointermove updates would yank playback mid-drag. Instead: preview
   * locally via a ref'd DOM element, commit one onLoopRangeChange on pointerup.
   */
  type LoopDragMode = 'create' | 'move' | 'resize-left' | 'resize-right';
  interface LoopDrag {
    pointerId: number;
    mode: LoopDragMode;
    /** The range as of pointerdown — never changes during the drag. */
    startRange: { start: number; end: number };
    /** clientX at pointerdown, for delta computation. */
    startX: number;
  }

  const [loopDrag, setLoopDrag] = useState<LoopDrag | null>(null);
  const loopLiveRef = useRef<{ currentRange: { start: number; end: number } } | null>(null);
  const loopBraceRef = useRef<HTMLDivElement | null>(null);

  const stepFromClientX = (clientX: number): number => {
    const grid = gridRef.current;
    if (!grid) return 0;
    return xToStep(clientX, grid.getBoundingClientRect(), grid.scrollLeft, stepWidth, steps);
  };

  // Loop brace drag effect — keyed on `loopDrag` alone so exactly one pair of
  // listeners lives for the whole gesture. Room state is read via loopLiveRef.
  useEffect(() => {
    if (!loopDrag) return;

    const computeRange = (clientX: number): { start: number; end: number } => {
      const step = stepFromClientX(clientX);
      const { mode, startRange } = loopDrag;
      switch (mode) {
        case 'create':
          return { start: Math.min(startRange.start, step), end: Math.max(startRange.start, step + 1) };
        case 'move': {
          const delta = step - stepFromClientX(loopDrag.startX);
          const len = startRange.end - startRange.start;
          const newStart = Math.max(0, Math.min(steps - len, startRange.start + delta));
          return { start: newStart, end: newStart + len };
        }
        case 'resize-left':
          return { start: Math.min(step, startRange.end - 1), end: startRange.end };
        case 'resize-right':
          return { start: startRange.start, end: Math.max(step + 1, startRange.start + 1) };
      }
    };

    const onMove = (e: PointerEvent) => {
      if (e.pointerId !== loopDrag.pointerId) return;
      const range = computeRange(e.clientX);
      loopLiveRef.current = { currentRange: range };
      // Imperative preview: move/resize the brace DOM element without re-render.
      const el = loopBraceRef.current;
      if (el) {
        el.style.left = `${stepToX(range.start, stepWidth)}px`;
        el.style.width = `${spanWidth(range.end - range.start, stepWidth)}px`;
      }
    };

    const onUp = (e: PointerEvent) => {
      if (e.pointerId !== loopDrag.pointerId) return;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      const live = loopLiveRef.current;
      loopLiveRef.current = null;
      setLoopDrag(null);
      // Single commit on release — avoids the server's forced position re-anchor
      // firing on every pointermove.
      if (live) onLoopRangeChange?.(live.currentRange);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }, [loopDrag, steps, stepWidth, onLoopRangeChange]);

  const handleAddSynth = useCallback((voice: SynthVoice) => {
    onAddTrack(createTrack('synth', { voice }));
    setShowAddMenu(false);
  }, [onAddTrack]);

  const handleAddDrum = useCallback((name: string, note: number) => {
    onAddTrack(createTrack('drum', { note, name }));
    setShowAddMenu(false);
  }, [onAddTrack]);

  const handleAddDrumKit = useCallback(() => {
    onAddTrack(createTrack('drumKit'));
    setShowAddMenu(false);
  }, [onAddTrack]);

  const handleBarsChange = useCallback((delta: number) => {
    const next = Math.min(16, Math.max(1, pattern.bars + delta));
    if (next !== pattern.bars) onResizePattern(next);
  }, [pattern.bars, onResizePattern]);

  // --- Cell interaction ----------------------------------------------------
  // The grid is a view: clicking a cell only activates its track. Editing lives
  // in the per-track bottom editor.

  const handleCellPointerDown = useCallback((trackId: string, e: React.PointerEvent) => {
    // Only left-click / touch activates.
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    onSelectTrack?.(trackId);
    e.preventDefault(); // prevent text selection during drag
  }, [onSelectTrack]);

  // Throttle cursor updates to ~15/sec — pointermove fires at display rate, and
  // every update broadcasts to all peers. Same precedent as AutomationEditor.
  const lastCursorSendRef = useRef(0);
  const handleCellPointerEnter = useCallback((trackId: string, step: number) => {
    const now = Date.now();
    if (now - lastCursorSendRef.current < 66) return; // ~15/sec
    lastCursorSendRef.current = now;
    // Send cursor position to server (for remote users to see).
    onUpdateCursor(trackId, step);
  }, [onUpdateCursor]);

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
      // column (track names/voices). Gaps between cells belong to the grid
      // container itself, so they zoom too.
      const target = e.target as HTMLElement;
      if (target.closest('.track-label')) {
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
      const newWidth = Math.max(6, Math.min(24, stepWidth + delta));
      if (newWidth === stepWidth) return;

      // Measure from the grid element itself: its client rect already excludes
      // border and padding, and scrollLeft is included in getBoundingClientRect,
      // so this stays correct regardless of window size or current scroll.
      const rect = grid.getBoundingClientRect();
      const mouseXInView = e.clientX - rect.left;

      // Content X coordinate of the mouse (0 = start of the step area), using
      // the shared geometry constants so zoom anchoring matches stepToX/xToStep.
      const contentX = mouseXInView + grid.scrollLeft - LABEL_WIDTH - GRID_PADDING;
      if (contentX < 0) return; // Mouse is over the sticky label column.

      // Continuous position in "step units" — no flooring, so the anchor point
      // under the cursor stays exactly under the cursor after zooming.
      const stepPos = contentX / (stepWidth + STEP_GAP);

      // Where that same step-unit position lands with the new width. The last
      // pixel of the grid is padding, so subtract it from the max scroll.
      const newContentX = stepPos * (newWidth + STEP_GAP);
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

  useEffect(() => {
    if (!followPlayhead) return;
    return engine.on('playhead', ({ step }) => {
      const grid = gridRef.current;
      if (!grid) return;
      const x = LABEL_WIDTH + GRID_PADDING + stepToX(step, stepWidth);
      const left = grid.scrollLeft;
      const right = left + grid.clientWidth;
      if (x < left + 80 || x > right - 80) grid.scrollLeft = Math.max(0, x - grid.clientWidth * 0.25);
    });
  }, [engine, followPlayhead, stepWidth]);

  return (
    <div className="step-grid-wrapper">
      {/* Toolbar: add track + bar count + copy/paste */}
      <div className="grid-toolbar">
        <div
          className="toolbar-group"
          onPointerEnter={cancelAddMenuClose}
          onPointerLeave={scheduleAddMenuClose}
        >
          <button className="toolbar-btn" onClick={() => { setShowAddMenu((v) => !v); setActiveCategory(null); }}>
            + Add Track
          </button>
          {showAddMenu && (
            <div className="add-track-menu">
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
                  <button className="menu-item" onClick={() => { onAddTrack(createTrack('piano')); setShowAddMenu(false); }}>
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
                  <div className="menu-section">Drums</div>
                  <button className="menu-item" onClick={handleAddDrumKit}>Drum Kit</button>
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

        <div className="toolbar-group measure-control">
          <span className="measure-control-label">Length</span>
          <input
            className="measure-control-input"
            type="number"
            min={1}
            max={16}
            value={pattern.bars}
            aria-label="Pattern length in measures"
            onChange={(e) => {
              const bars = Math.round(Number(e.target.value));
              if (Number.isFinite(bars) && bars >= 1 && bars <= 16) onResizePattern(bars);
            }}
          />
          <span>measures</span>
          <button
            className="toolbar-btn small"
            onClick={() => handleBarsChange(-1)}
            disabled={pattern.bars <= 1}
            title="Remove one measure"
            aria-label="Remove one measure"
          >
            −
          </button>
          <button
            className="toolbar-btn small"
            onClick={() => handleBarsChange(1)}
            disabled={pattern.bars >= 16}
            title="Add one measure"
            aria-label="Add one measure"
          >
            +
          </button>
        </div>
        <button
          className="toolbar-btn"
          onClick={() => {
            const position = Math.floor(engine.getTransport().position);
            onLocatorsChange?.([
              ...locators,
              { id: `locator-${Date.now()}`, name: `Marker ${locators.length + 1}`, position },
            ]);
          }}
          title="Add locator at playhead"
        >
          + Locator
        </button>

      </div>

      <div className="step-grid" ref={gridRef} onMouseLeave={() => onUpdateCursor(null, null)}>
        <div className="grid-header" style={{ gridTemplateColumns: `${LABEL_WIDTH}px repeat(${steps}, ${stepWidth}px)` }}>
          <div className="track-label header">Track</div>
          {Array.from({ length: steps }, (_, i) => {
            // Quarter note markers at the fixed 64th-note playback grid.
            const stepsPerBeat = pattern.stepsPerBar / 4;
            const isBeat = i % stepsPerBeat === 0;
            return (
              <div key={i} className={`step-num ${isBeat ? 'bar' : ''}`}>
                {isBeat ? Math.floor(i / stepsPerBeat) + 1 : ''}
              </div>
            );
          })}
          {loopRange && (
            <div
              ref={loopBraceRef}
              className="timeline-loop-brace"
              style={{
                left: stepToX(loopRange.start, stepWidth),
                width: spanWidth(loopRange.end - loopRange.start, stepWidth),
              }}
              onPointerDown={(e) => {
                e.preventDefault();
                e.stopPropagation();
                try { (e.currentTarget as Element).setPointerCapture(e.pointerId); } catch { /* synthetic */ }
                // Determine which zone was hit: left edge, right edge, or body.
                const rect = e.currentTarget.getBoundingClientRect();
                const x = e.clientX - rect.left;
                const mode: LoopDragMode = x < 8 ? 'resize-left' : x > rect.width - 8 ? 'resize-right' : 'move';
                loopLiveRef.current = { currentRange: { ...loopRange } };
                setLoopDrag({ pointerId: e.pointerId, mode, startRange: { ...loopRange }, startX: e.clientX });
              }}
            />
          )}
          {locators.map((locator) => (
            <button
              key={locator.id}
              className="timeline-locator"
              style={{ left: stepToX(locator.position, stepWidth) }}
              title={`${locator.name} — click to seek · right-click to rename/delete`}
              onClick={() => onSeek?.(locator.position)}
              onContextMenu={(e) => {
                e.preventDefault();
                setLocatorMenu({ id: locator.id, x: e.clientX, y: e.clientY });
              }}
            >
              ◆
            </button>
          ))}
          {locatorMenu && (() => {
            const locator = locators.find((l) => l.id === locatorMenu.id);
            if (!locator) return null;
            return (
              <div className="locator-menu-wrap" style={{ position: 'fixed', left: locatorMenu.x, top: locatorMenu.y }}>
                <TrackMenu
                  items={[
                    { label: 'Rename…', onClick: () => { const name = prompt('Locator name', locator.name); if (name?.trim()) onLocatorsChange?.(locators.map((l) => l.id === locator.id ? { ...l, name: name.trim() } : l)); } },
                    { kind: 'separator', label: '', onClick: () => {} },
                    { label: 'Delete', onClick: () => onLocatorsChange?.(locators.filter((l) => l.id !== locator.id)) },
                  ]}
                  onClose={() => setLocatorMenu(null)}
                />
              </div>
            );
          })()}
          <div
            className="timeline-loop-hit"
            onPointerDown={(e) => {
              e.preventDefault();
              try { (e.currentTarget as Element).setPointerCapture(e.pointerId); } catch { /* synthetic */ }
              const start = stepFromClientX(e.clientX);
              loopLiveRef.current = { currentRange: { start, end: Math.min(steps, start + 1) } };
              setLoopDrag({ pointerId: e.pointerId, mode: 'create', startRange: { start, end: Math.min(steps, start + 1) }, startX: e.clientX });
            }}
          />
        </div>

        {pattern.tracks.map((track) => (
          <div key={track.id} className={`track-group ${track.id === activeTrackId ? 'active' : ''}`}>
            <TrackRow
              track={track}
              steps={steps}
              stepWidth={stepWidth}
              stepsPerBeat={pattern.stepsPerBar / 4}
              onRemoveTrack={onRemoveTrack}
              onCellPointerDown={handleCellPointerDown}
              onCellPointerEnter={handleCellPointerEnter}
              onSelectTrack={onSelectTrack}
              onOpenWindow={onOpenWindow}
              onRenameTrack={onRenameTrack}
              onSetTrackMeta={onSetTrackMeta}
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
  onRemoveTrack,
  onCellPointerDown,
  onCellPointerEnter,
  onSelectTrack,
  onOpenWindow,
  onRenameTrack,
  onSetTrackMeta,
}: {
  track: Track;
  steps: number;
  stepWidth: number;
  stepsPerBeat: number;
  onRemoveTrack: (trackId: string) => void;
  onCellPointerDown: (trackId: string, e: React.PointerEvent) => void;
  onCellPointerEnter: (trackId: string, step: number) => void;
  onSelectTrack?: (trackId: string) => void;
  onOpenWindow?: (windowType: 'fxRack' | 'automationEditor' | 'pianoRoll' | 'mixer', trackId: string) => void;
  onRenameTrack?: (trackId: string, name: string) => void;
  onSetTrackMeta?: (trackId: string, patch: { muted?: boolean; solo?: boolean; color?: string | null }) => void;
}) {
  const [showMenu, setShowMenu] = useState(false);
  const [showColorPicker, setShowColorPicker] = useState(false);
  // Overview occupancy: merge notes that share a pitch and overlapping step spans
  // into single rectangles, so dense patterns read as continuous runs.
  const pitchRows = useMemo(() => {
    const byPitch = new Map<number, Array<{ start: number; end: number }>>();
    for (const note of track.notes) {
      const list = byPitch.get(note.pitch) ?? [];
      list.push({ start: note.startStep, end: note.startStep + note.len });
      byPitch.set(note.pitch, list);
    }
    // Merge overlapping/adjacent spans per pitch.
    for (const [pitch, spans] of byPitch) {
      spans.sort((a, b) => a.start - b.start);
      const merged: Array<{ start: number; end: number }> = [];
      for (const span of spans) {
        const last = merged[merged.length - 1];
        if (last && span.start <= last.end) last.end = Math.max(last.end, span.end);
        else merged.push({ ...span });
      }
      byPitch.set(pitch, merged);
    }
    return [...byPitch.entries()].sort((a, b) => b[0] - a[0]);
  }, [track.notes]);
  // Overview pitch rows: spec calls for 2-4px heights so dense patterns read as
  // continuous texture rather than chunky blocks. Scale with zoom, clamped tight.
  const rowHeight = Math.max(2, Math.min(4, stepWidth));
  const laneHeight = Math.max(18, pitchRows.length * rowHeight);
  const noteColor = track.color;
  const [nameDraft, setNameDraft] = useState(track.name);
  useEffect(() => setNameDraft(track.name), [track.name]);
  const menuItems: TrackMenuItem[] = [
    ...(onSetTrackMeta ? [
      { label: track.muted ? 'Unmute' : 'Mute', onClick: () => onSetTrackMeta(track.id, { muted: !track.muted }), checked: track.muted },
      { label: track.solo ? 'Unsolo' : 'Solo', onClick: () => onSetTrackMeta(track.id, { solo: !track.solo }), checked: !!track.solo },
      { kind: 'separator' as const, label: '', onClick: () => {} },
    ] : []),
    ...(onOpenWindow ? [
      { label: 'Open FX', onClick: () => onOpenWindow('fxRack', track.id) },
      { label: 'Open Automation Editor', onClick: () => onOpenWindow('automationEditor', track.id) },
      { label: 'Open Piano Roll', onClick: () => onOpenWindow('pianoRoll', track.id) },
      { label: 'Open in Mixer', onClick: () => onOpenWindow('mixer', track.id) },
    ] : []),
  ];

  return (
    <div className="grid-row">
      <div className="track-label">
        <div
          className="track-label-info"
          onClick={() => onSelectTrack?.(track.id)}
          onContextMenu={(e) => { if (onOpenWindow) { e.preventDefault(); setShowMenu(true); } }}
          title="Activate this track"
        >
          <input
            className="track-name-input"
            value={nameDraft}
            aria-label={`Rename ${track.name}`}
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => setNameDraft(e.target.value)}
            onBlur={() => {
              const name = nameDraft.trim();
              if (name && name !== track.name) onRenameTrack?.(track.id, name);
              else setNameDraft(track.name);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur();
              if (e.key === 'Escape') {
                setNameDraft(track.name);
                e.currentTarget.blur();
              }
            }}
          />
          <span className="track-voice">{track.kind === 'drumKit' ? 'Drum Kit' : track.kind === 'piano' ? 'Piano' : track.voice}</span>
        </div>
        {onSetTrackMeta && (
          <div className="track-ms-toggles">
            <button
              className={`track-mute-btn ${track.muted ? 'active' : ''}`}
              onClick={() => onSetTrackMeta(track.id, { muted: !track.muted })}
              aria-label={track.muted ? `Unmute ${track.name}` : `Mute ${track.name}`}
              title={track.muted ? 'Unmute (M)' : 'Mute (M)'}
            >
              M
            </button>
            <button
              className={`track-solo-btn ${track.solo ? 'active' : ''}`}
              onClick={() => onSetTrackMeta(track.id, { solo: !track.solo })}
              aria-label={track.solo ? `Unsolo ${track.name}` : `Solo ${track.name}`}
              title={track.solo ? 'Unsolo (S)' : 'Solo (S)'}
            >
              S
            </button>
          </div>
        )}
        {onSetTrackMeta && (
          <div className="track-color-wrap">
            <button
              className="track-color-swatch"
              style={track.color ? { background: track.color } : undefined}
              onClick={() => setShowColorPicker((v) => !v)}
              aria-label={`Color for ${track.name}`}
              title={track.color ? `Color: ${track.color}` : 'Set track color'}
            />
            {showColorPicker && (
              <div className="color-picker-popover">
                {TRACK_COLORS.map((c) => (
                  <button
                    key={c}
                    className={`color-swatch-btn ${track.color === c ? 'active' : ''}`}
                    style={{ background: c }}
                    onClick={() => { onSetTrackMeta(track.id, { color: c }); setShowColorPicker(false); }}
                    aria-label={`Set color ${c}`}
                  />
                ))}
                <button
                  className="color-swatch-btn clear"
                  onClick={() => { onSetTrackMeta(track.id, { color: null }); setShowColorPicker(false); }}
                  title="No color"
                  aria-label="Clear track color"
                >
                  ×
                </button>
              </div>
            )}
          </div>
        )}
        {onOpenWindow && (
          <button
            className="track-menu-btn"
            onClick={() => setShowMenu((v) => !v)}
            aria-label={`Track actions for ${track.name}`}
            title="Track actions"
          >
            ▼
          </button>
        )}
        {showMenu && (
          <TrackMenu items={menuItems} onClose={() => setShowMenu(false)} />
        )}
        <button
          className="track-delete"
          onClick={() => onRemoveTrack(track.id)}
          aria-label={`Delete ${track.name}`}
          title={`Delete ${track.name}`}
        >
          ×
        </button>
      </div>
      <div
        className="track-lane"
        style={{
          '--step-width': `${stepWidth}px`,
          '--step-gap': '1px',
          '--grid-steps': steps,
          '--beat-width': `${stepsPerBeat * stepWidth + (stepsPerBeat - 1)}px`,
          height: laneHeight,
        } as React.CSSProperties}
        onPointerDown={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          const step = Math.floor((e.clientX - rect.left) / (stepWidth + 1));
          if (step >= 0 && step < steps) onCellPointerDown(track.id, e);
        }}
        onPointerMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          const step = Math.floor((e.clientX - rect.left) / (stepWidth + 1));
          if (step >= 0 && step < steps) onCellPointerEnter(track.id, step);
        }}
      >
        {pitchRows.map(([pitch, spans], row) => (
          <div
            key={pitch}
            className="track-pitch-row"
            style={{ top: row * rowHeight, height: rowHeight }}
          >
            {spans.map((span, i) => (
              <div
                key={`${pitch}-${span.start}-${i}`}
                className="track-note-span"
                style={{
                  left: span.start * (stepWidth + STEP_GAP),
                  width: Math.max(rowHeight, spanWidth(span.end - span.start, stepWidth)),
                  ...(noteColor ? { background: noteColor } : {}),
                }}
                title={`Pitch ${pitch} · steps ${span.start + 1}–${span.end}`}
              />
            ))}
          </div>
        ))}
      </div>
    </div>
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
      // Move the highlight column using the shared geometry helper so it stays
      // aligned with the grid header, note spans, and overlays.
      const xPosition = stepToX(step, stepWidth);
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
  // Use the shared geometry helper so the cursor aligns with the grid cells.
  // The line's own 2px border is part of its box, so shift left by half to
  // center it on the cell.
  const lineCenter = stepToX(step, stepWidth) + stepWidth / 2;

  return (
    <div className="remote-cursor" style={{ transform: `translateX(${lineCenter - 1}px)`, borderColor: color }}>
      <span className="remote-cursor-label" style={{ backgroundColor: color, transform: 'translateX(-50%)' }}>{name}</span>
    </div>
  );
});