/**
 * PianoRoll — the note-placement editor for pitched (piano) tracks.
 *
 * Replaces the step-grid interaction for piano tracks: instead of toggling a
 * single cell and then picking keys on a vertical keyboard, you place notes
 * directly here — click/drag on the grid to add or remove notes at any
 * (step, pitch) position. The main StepGrid shows piano tracks read-only.
 *
 * Notes can span several steps: drag either edge of a note block to resize it.
 * The dragged edge snaps to the start of the next note on the same pitch row
 * (or the pattern end), so 1/32 → 2/32 → longer is one gesture.
 *
 * Layout: a compact vertical keyboard strip (C8 top → A0 bottom, C keys
 * labeled) on the left, and one column per pattern step on the right. Notes
 * are absolutely positioned blocks; a thin playhead line tracks playback via
 * the engine's `playhead` event without re-rendering the grid.
 *
 * Zoom/scroll model (matches the main StepGrid's wheel conventions):
 *  - over the keys:   scroll wheel pans vertically (pitch range)
 *  - over the grid:   scroll wheel pans horizontally, Ctrl+wheel zooms
 *                     (anchored at the cursor)
 * Vertical zoom is fixed — rows stay a comfortable, uniform height and the
 * visible pitch window scrolls instead of squashing.
 */

import { useEffect, useRef, useState } from 'react';
import type { Pattern, StepNote, Track } from '@collab/shared';
import { MAX_NOTE_LEN, PIANO_MAX_NOTE, PIANO_MIN_NOTE, getStepNotes, noteLen, totalSteps } from '@collab/shared';
import type { SequencerEngine } from '../audio/engine.js';

const BLACK_KEYS = new Set([1, 3, 6, 8, 10]); // relative to C

function isBlackKey(note: number): boolean {
  return BLACK_KEYS.has(note % 12);
}

function noteName(note: number): string {
  const names = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  return `${names[note % 12]}${Math.floor(note / 12) - 1}`;
}

const TOTAL_SEMITONES = PIANO_MAX_NOTE - PIANO_MIN_NOTE + 1; // 88

/** How close (in px) a dragged edge must be to a snap candidate to lock onto it. */
const SNAP_PX = 8;

/**
 * A pitch row holds at most one note at a time, so a resized note claims every
 * step its new span covers and any other note on that pitch is absorbed into it.
 * The claimed range is inclusive of the step the dragged edge lands on: snapping
 * puts the edge exactly on a neighbour's start step, and stopping one short would
 * leave that note behind — the two would abut instead of combining.
 */
function claimSpan(next: StepNote[][], note: number, startStep: number, len: number, steps: number): void {
  const end = Math.min(steps - 1, startStep + len - 1);
  for (let s = startStep; s <= end; s++) {
    next[s] = next[s]!.filter((n) => n.note !== note);
  }
}

/** The step where the note sounding at `step` on this pitch starts, or null. */
function startStepOf(notes: StepNote[][] | undefined, step: number, note: number): number | null {
  for (let s = step; s >= 0; s--) {
    const list = notes?.[s] ?? [];
    if (!list.some((n) => n.note === note)) continue;
    // A longer note can't reach backwards past its own start, so the first hit is
    // the one actually sounding here.
    return list.some((n) => n.note === note && s + noteLen(n) > step) ? s : null;
  }
  return null;
}

interface PianoRollProps {
  track: Track;
  pattern: Pattern;
  engine: SequencerEngine;
  /** Replace the note list at one step (same channel as the old keyboard UI). */
  onSetStepNotes: (trackId: string, step: number, notes: StepNote[]) => void;
  /** Commit a whole note layout — used by the edge-resize drag. */
  onSetTrackNotes: (trackId: string, next: StepNote[][]) => void;
}

/** Which end of a note is being dragged. */
type ResizeEdge = 'left' | 'right';

/** Geometry of the note being edge-resized, or null when no drag is running. */
interface ResizeDrag {
  note: number;
  startStep: number;
  origLen: number;
  edge: ResizeEdge;
  /** clientX at pointerdown, so the delta converts to steps via colWidth. */
  startX: number;
}

export function PianoRoll({ track, pattern, engine, onSetStepNotes, onSetTrackNotes }: PianoRollProps) {
  const steps = totalSteps(pattern);
  const scrollRef = useRef<HTMLDivElement>(null);
  const keysViewportRef = useRef<HTMLDivElement>(null);
  const keysRef = useRef<HTMLDivElement>(null);
  const playheadRef = useRef<HTMLDivElement>(null);

  // Horizontal zoom: pixels per step column. Default is ~3x the old "fit all
  // steps" density so notes are comfortably clickable out of the box.
  const [colWidth, setColWidth] = useState(96);
  const MIN_COL_WIDTH = 24;
  const MAX_COL_WIDTH = 400;

  // Vertical zoom: fixed row height in px (3x the old squashed rows). The
  // visible pitch window is whatever fits; the rest scrolls.
  const ROW_HEIGHT = 18;
  const totalHeight = TOTAL_SEMITONES * ROW_HEIGHT;

  // Scroll position, mirrored into state so the key strip can translate in
  // lockstep with the grid's vertical scroll (kept in sync imperatively).
  const [scrollTop, setScrollTop] = useState(0);

  // Measured viewport height (for virtualizing which rows to render).
  const [viewportH, setViewportH] = useState(600);

  // Drag state: the note we started on (or null if we started on empty space),
  // plus whether that first action was an add or a remove, so dragging paints
  // consistently instead of toggling every cell we cross.
  const dragRef = useRef<{ adding: boolean; startNote: number | null } | null>(null);

  // State, not a ref: the drag effect below keys off this to attach its
  // pointermove/pointerup listeners. A ref would be set without re-rendering,
  // so the effect would never re-run and no listeners would ever bind.
  const [resizeDrag, setResizeDrag] = useState<ResizeDrag | null>(null);

  // Live preview of the dragged note's span (steps). Null when no resize is
  // running — the drag renders from this so it never dispatches per pixel.
  const [resizePreview, setResizePreview] = useState<{ startStep: number; len: number } | null>(null);

  // Mirror of the live preview for the pointerup handler (which closes over the
  // render in which it was created).
  const resizePreviewRef = useRef<{ startStep: number; len: number } | null>(null);
  resizePreviewRef.current = resizePreview;

  // The dragged note's span as of the last pointermove, kept in a ref so the
  // commit can read the live value instead of whatever the render that created
  // the pointerup handler happened to capture.
  const resizeSpanRef = useRef<{ startStep: number; len: number } | null>(null);

  // Steps already absorbed during the running drag, so a single note is only
  // claimed once — otherwise every pointermove over it would re-dispatch.
  const absorbedRef = useRef<Set<number>>(new Set());

  // The live room state for the handlers below, read through a ref so the drag
  // effect can key on `resizeDrag` alone. Absorbing a neighbour mid-drag mutates
  // room state; if these handlers closed over `track` directly and `track` were
  // an effect dependency, every absorption would tear down and rebuild the
  // listeners — and the pointerup that commits would close over geometry from a
  // render that no longer matches the screen.
  const trackRef = useRef(track);
  trackRef.current = track;

  // Playhead line — imperative DOM updates, no React re-renders per tick.
  useEffect(() => {
    return engine.on('playhead', ({ step }) => {
      const el = playheadRef.current;
      if (!el) return;
      el.style.transform = `translateX(${step * colWidth}px)`;
    });
  }, [engine, colWidth]);

  // Global pointer-up ends any drag.
  useEffect(() => {
    const up = () => { dragRef.current = null; };
    window.addEventListener('pointerup', up);
    return () => window.removeEventListener('pointerup', up);
  }, []);

  /**
   * Snap a dragged edge to the nearest candidate position. Candidates are the
   * start steps of other notes on the same pitch row plus the pattern end — so
   * dragging the right edge of a note lands it exactly on the next note in that
   * row (1/32 → 2/32 → longer). Snapping only applies within SNAP_PX, so free
   * dragging still feels responsive. Returns null when nothing is close enough.
   */
  const snapTarget = (note: number, edge: ResizeEdge, rawStep: number, excludeStart: number): number | null => {
    let best: number | null = null;
    let bestDist = Infinity;
    for (let s = 0; s < steps; s++) {
      const list = trackRef.current.notes?.[s] ?? [];
      if (!list.some((n) => n.note === note)) continue;
      if (s === excludeStart) continue; // never snap onto the note being dragged
      const dist = Math.abs(s - rawStep);
      if (dist < bestDist) {
        bestDist = dist;
        best = s;
      }
    }
    // The pattern end is always a candidate for the right edge.
    const endDist = Math.abs(steps - rawStep);
    if (edge === 'right' && endDist < bestDist) {
      bestDist = endDist;
      best = steps;
    }
    return best !== null && bestDist * colWidth <= SNAP_PX ? best : null;
  };

  /** Start an edge-resize drag from a note's handle. */
  const handleResizeStart = (e: React.PointerEvent, note: number, startStep: number, len: number, edge: ResizeEdge) => {
    e.stopPropagation(); // don't let the paint cells see this as a click
    absorbedRef.current = new Set();
    resizeSpanRef.current = { startStep, len };
    setResizeDrag({ note, startStep, origLen: len, edge, startX: e.clientX });
    setResizePreview({ startStep, len });
  };

  /**
   * Commit a resize. `previewStart`/`previewLen` are where the drag ended
   * (already clamped); `origStart`/`origLen` are the note's span as it was when
   * the drag began, which is no longer what room state holds once the drag has
   * absorbed neighbours — hence passing it in rather than reading `track`.
   * Snapping is applied here so the committed span always agrees with what the
   * user saw, and only pointerup dispatches — a long drag never floods the
   * server or history with intermediate note.sets.
   */
  const commitResize = (note: number, origStart: number, origLen: number, edge: ResizeEdge, previewStart: number, previewLen: number) => {
    let startStep = previewStart;
    let len = previewLen;
    if (edge === 'right') {
      const end = snapTarget(note, 'right', previewStart + previewLen, origStart);
      if (end !== null) len = Math.max(1, end - previewStart);
    } else {
      const snapped = snapTarget(note, 'left', previewStart, origStart);
      if (snapped !== null) startStep = snapped;
      len = previewStart + previewLen - startStep;
    }
    // Never collapse a note to nothing — deleting is the paint path's job.
    len = Math.max(1, len);

    // Build the full layout with the dragged note's span applied, then hand it to
    // useRoom, which diffs and sends only the start steps that changed. Copy each
    // step's list rather than aliasing it: `next` is also what gets sent over the
    // wire, so a shared reference would let a later edit mutate a dispatched payload.
    const next: StepNote[][] = Array.from({ length: steps }, (_, s) => [...(trackRef.current.notes?.[s] ?? [])]);
    for (let s = 0; s < steps; s++) {
      next[s] = next[s]!.filter((n) => !(n.note === note && s >= origStart && s < origStart + origLen));
    }
    // The dragged note now owns its whole span, so anything else on this pitch that
    // it covers is absorbed rather than stacked underneath.
    claimSpan(next, note, startStep, len, steps);
    const existing = next[startStep]!;
    if (!existing.some((n) => n.note === note)) {
      next[startStep] = [...existing, { note, velocity: 0.8, len }];
    }
    onSetTrackNotes(trackRef.current.id, next);
    // Preview at the committed length so a resize sounds like what it will play.
    engine.previewNote(trackRef.current.id, note, 0.8, len);
  };

  /**
   * The span a resize drag would produce for its current pointer position — the
   * same math the live preview uses, so the preview and the commit can't disagree.
   */
  const spanFor = (drag: ResizeDrag, clientX: number): { startStep: number; len: number } => {
    const deltaSteps = Math.round((clientX - drag.startX) / colWidth);
    let startStep = drag.startStep;
    let len = drag.origLen;
    if (drag.edge === 'right') {
      // Grow/shrink the tail; never below one step.
      len = Math.max(1, drag.origLen + deltaSteps);
    } else {
      // Move the head: start shifts right by however much the length shrank.
      startStep = Math.min(drag.startStep + deltaSteps, drag.startStep + drag.origLen - 1);
      len = drag.startStep + drag.origLen - startStep;
    }
    // The server rejects a note hanging off the end, so clamp here too.
    len = Math.min(len, MAX_NOTE_LEN, steps - startStep);
    return { startStep, len };
  };

  /**
   * Resolve a pointer position to the step where a note on this pitch would have
   * to start to sit under the cursor — or null when nothing is there. Used while
   * dragging so the roll can show which note the edge is about to absorb.
   */
  const noteUnderPointer = (note: number, clientX: number): number | null => {
    const grid = scrollRef.current;
    if (!grid) return null;
    const rect = grid.getBoundingClientRect();
    const step = Math.floor((clientX - rect.left + grid.scrollLeft) / colWidth);
    if (step < 0 || step >= steps) return null;
    return startStepOf(trackRef.current.notes, step, note);
  };

  // Edge-resize drag. Keyed on `resizeDrag` alone: absorbing a neighbour mutates
  // room state mid-drag, and depending on `track` here would tear down and
  // rebuild these listeners on every absorption — the pointerup that commits
  // would then close over a stale drag whose geometry no longer matches the
  // screen. Everything the handlers need beyond `resizeDrag` is read through refs.
  useEffect(() => {
    if (!resizeDrag) return;

    const onMove = (e: PointerEvent) => {
      const preview = spanFor(resizeDrag, e.clientX);
      setResizePreview(preview);
      resizeSpanRef.current = preview;
      // Absorb the note under the cursor as soon as the edge reaches it, rather
      // than waiting for pointerup. A pitch row holds one note at a time, so the
      // dragged note takes over its span and the neighbour stops sounding — this
      // is what makes "drag over an existing note" read as a merge instead of a
      // collision, and it means releasing anywhere along the drag keeps the
      // result even if the final snap target was somewhere else.
      const absorbed = noteUnderPointer(resizeDrag.note, e.clientX);
      if (absorbed === null || absorbed === resizeDrag.startStep) return;
      if (absorbedRef.current.has(absorbed)) return; // already claimed this drag
      // Only once the dragged span actually reaches it. Testing against the
      // pointer alone would fire on a fast drag that steps over a neighbour
      // without covering it, deleting a note the user never touched.
      const end = Math.min(steps - 1, preview.startStep + preview.len - 1);
      if (absorbed < preview.startStep || absorbed > end) return; // not covered yet
      absorbedRef.current.add(absorbed);
      const next: StepNote[][] = Array.from({ length: steps }, (_, s) => [...(trackRef.current.notes?.[s] ?? [])]);
      claimSpan(next, resizeDrag.note, preview.startStep, preview.len, steps);
      const existing = next[preview.startStep]!;
      if (!existing.some((n) => n.note === resizeDrag.note)) {
        next[preview.startStep] = [...existing, { note: resizeDrag.note, velocity: 0.8, len: preview.len }];
      }
      onSetTrackNotes(trackRef.current.id, next);
    };

    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      setResizeDrag(null);
      const preview = resizePreviewRef.current;
      const span = resizeSpanRef.current;
      setResizePreview(null);
      resizeSpanRef.current = null;
      // Snap on release: the drag itself stays free, so it never feels sticky.
      if (preview && span) commitResize(resizeDrag.note, resizeDrag.startStep, resizeDrag.origLen, resizeDrag.edge, preview.startStep, preview.len);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }, [resizeDrag, colWidth, steps, engine, onSetTrackNotes]);

  // Keep the key strip aligned with the grid's vertical scroll. The transform
  // is applied imperatively (no re-render per frame); scrollTop state drives
  // which rows get virtualized in/out.
  const handleGridScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    if (keysRef.current) keysRef.current.style.transform = `translateY(${-el.scrollTop}px)`;
    setScrollTop(el.scrollTop);
  };

  // Measure the scroll viewport so virtualization knows what's on screen.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const h = entries[0]?.contentRect.height;
      if (h) setViewportH(h);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // --- Wheel: zoom / pan ----------------------------------------------------
  // Native non-passive listeners so preventDefault() works (React registers
  // onWheel as passive at the root, which would make it a no-op).
  useEffect(() => {
    const grid = scrollRef.current;
    if (!grid) return;

    const handleWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) {
        // Plain wheel: pan horizontally through the pattern.
        e.preventDefault();
        grid.scrollLeft += e.deltaY !== 0 ? e.deltaY : e.deltaX;
        return;
      }

      // Ctrl+wheel: zoom horizontally, anchored so the step under the cursor
      // stays under the cursor (same idea as the main StepGrid zoom).
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.2 : 1 / 1.2;
      const newWidth = Math.max(MIN_COL_WIDTH, Math.min(MAX_COL_WIDTH, colWidth * factor));
      if (newWidth === colWidth) return;

      const rect = grid.getBoundingClientRect();
      const mouseXInView = e.clientX - rect.left;
      const contentX = mouseXInView + grid.scrollLeft; // 0 = first column
      const stepPos = contentX / colWidth;
      const newContentX = stepPos * newWidth;
      const maxScroll = Math.max(0, grid.scrollWidth - grid.clientWidth);
      const targetScroll = Math.min(maxScroll, Math.max(0, newContentX - mouseXInView));

      setColWidth(newWidth);
      requestAnimationFrame(() => {
        if (grid) grid.scrollLeft = targetScroll;
      });
    };

    grid.addEventListener('wheel', handleWheel, { passive: false });
    return () => grid.removeEventListener('wheel', handleWheel);
  }, [colWidth]);

  // Keys strip: plain wheel pans vertically (the grid follows via onScroll).
  useEffect(() => {
    const viewport = keysViewportRef.current;
    if (!viewport) return;

    const handleWheel = (e: WheelEvent) => {
      e.preventDefault();
      const grid = scrollRef.current;
      if (grid) grid.scrollTop += e.deltaY;
    };

    viewport.addEventListener('wheel', handleWheel, { passive: false });
    return () => viewport.removeEventListener('wheel', handleWheel);
  }, []);

  /**
   * Apply a paint action at (step, note) using the current drag mode.
   *
   * `track.notes` only holds notes that *start* at a step, so a note stretched
   * across steps 4–11 is invisible here unless we resolve it first: removing
   * finds the note actually sounding at this cell and clears its start step, and
   * adding refuses to stack a second note on a pitch that already has one.
   */
  const paint = (step: number, note: number, adding: boolean) => {
    if (adding) {
      // One note per pitch row at a time — clicking inside an existing note's
      // span must not drop a duplicate on top of it.
      if (startStepAt(step, note) !== null) return;
      const notes = getStepNotes(track, step);
      onSetStepNotes(track.id, step, [...notes, { note, velocity: 0.8 }]);
      engine.previewNote(track.id, note);
      return;
    }
    const start = startStepAt(step, note);
    if (start === null) return; // nothing sounding here
    const list = track.notes?.[start] ?? [];
    onSetStepNotes(track.id, start, list.filter((n) => n.note !== note));
  };

  /**
   * The step where the note sounding at (step, pitch) starts, or null if none is.
   * Walks backwards to the nearest start of this pitch and keeps it only while it
   * still spans `step` — a longer note can't reach backwards past its own start,
   * so the first hit is the one that's actually playing here.
   */
  const startStepAt = (step: number, note: number): number | null => {
    for (let s = step; s >= 0; s--) {
      const list = track.notes?.[s] ?? [];
      if (!list.some((n) => n.note === note)) continue;
      return list.some((n) => n.note === note && s + noteLen(n) > step) ? s : null;
    }
    return null;
  };

  const handleCellPointerDown = (step: number, note: number) => {
    // A cell inside a long note's span counts as occupied even though the note
    // starts elsewhere, so clicking it removes that note instead of stacking.
    const exists = startStepAt(step, note) !== null;
    // First click toggles; subsequent cells crossed while pressed follow it.
    dragRef.current = { adding: !exists, startNote: note };
    paint(step, note, !exists);
  };

  const handleCellPointerEnter = (step: number, note: number) => {
    const drag = dragRef.current;
    if (!drag) return;
    // Vertical glissando across pitches within the dragged column.
    if (drag.startNote !== null && note !== drag.startNote) return;
    paint(step, note, drag.adding);
  };

  // Keyboard strip: C8 down to A0, top-to-bottom, at the zoomed row height.
  const keyRows: { note: number; isBlack: boolean }[] = [];
  for (let note = PIANO_MAX_NOTE; note >= PIANO_MIN_NOTE; note--) {
    keyRows.push({ note, isBlack: isBlackKey(note) });
  }

  // Only render rows inside the visible window (plus a small buffer) so the DOM
  // stays small at any zoom level. Row index space is absolute: row 0 is C8 at
  // the top, row TOTAL_SEMITONES-1 is A0 at the bottom — cells and notes both
  // position with `row * ROW_HEIGHT`, so they can never drift apart. The
  // viewport height is measured via ResizeObserver (viewportH state) rather than
  // read during render.
  const firstVisible = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - 2);
  const lastVisible = Math.min(TOTAL_SEMITONES - 1, Math.ceil((scrollTop + viewportH) / ROW_HEIGHT) + 2);

  return (
    <div className="piano-roll">
      <div className="piano-roll-keys-viewport" ref={keysViewportRef}>
        <div className="piano-roll-keys" ref={keysRef} style={{ height: totalHeight }}>
          {keyRows.map(({ note, isBlack }, row) => {
            if (row < firstVisible || row > lastVisible) return null;
            return (
              <div
                key={note}
                className={`piano-roll-key ${isBlack ? 'black' : 'white'} ${isBlack ? '' : 'labeled'}`}
                style={{ height: ROW_HEIGHT, top: row * ROW_HEIGHT }}
                title={noteName(note)}
              >
                {!isBlack && note % 12 === 0 && <span className="piano-roll-key-label">{noteName(note)}</span>}
              </div>
            );
          })}
        </div>
      </div>

      <div className="piano-roll-scroll" ref={scrollRef} onScroll={handleGridScroll}>
        <div className="piano-roll-grid" style={{ position: 'relative', width: steps * colWidth, height: totalHeight }}>
          {/* Beat lines every 4 steps for orientation. */}
          {Array.from({ length: Math.ceil(steps / 4) }, (_, i) => (
            <div
              key={i}
              className="piano-roll-beatline"
              style={{ left: i * 4 * colWidth }}
            />
          ))}

          {/* Step columns — the paint surface. */}
          {Array.from({ length: steps }, (_, step) => (
            <div
              key={step}
              className={`piano-roll-col ${step % 4 === 0 ? 'beat' : ''}`}
              style={{ left: step * colWidth, width: colWidth }}
            >
              {Array.from({ length: lastVisible - firstVisible + 1 }, (_, i) => {
                const row = firstVisible + i;
                const note = PIANO_MAX_NOTE - row;
                return (
                  <div
                    key={note}
                    className={`piano-roll-cell ${isBlackKey(note) ? 'black' : 'white'}`}
                    style={{ position: 'absolute', top: row * ROW_HEIGHT, left: 0, right: 0, height: ROW_HEIGHT }}
                    onPointerDown={() => handleCellPointerDown(step, note)}
                    onPointerEnter={() => handleCellPointerEnter(step, note)}
                  />
                );
              })}
            </div>
          ))}

          {/* Placed notes. One block per note *start* (a long note renders once,
              not once per step it covers), sized by its length. The dragged
              note's span is overridden by the live preview so the drag tracks
              the cursor before anything is committed. */}
          {Array.from({ length: steps }, (_, step) =>
            getStepNotes(track, step)
              .filter((n) => {
                const row = PIANO_MAX_NOTE - n.note;
                return row >= firstVisible && row <= lastVisible;
              })
              .map((n) => {
                const dragging = resizeDrag !== null && resizeDrag.note === n.note && step === resizeDrag.startStep && resizePreview !== null;
                const startStep = dragging ? resizePreview!.startStep : step;
                const len = dragging ? resizePreview!.len : noteLen(n);
                return (
                  <div
                    key={`${n.note}-${step}`}
                    className={`piano-roll-note ${isBlackKey(n.note) ? 'black' : ''} ${dragging ? 'resizing' : ''}`}
                    style={{
                      left: startStep * colWidth,
                      width: len * colWidth,
                      top: (PIANO_MAX_NOTE - n.note) * ROW_HEIGHT,
                      height: ROW_HEIGHT,
                    }}
                    title={noteName(n.note)}
                  >
                    {/* Edge handles own the resize drag; the body stays
                        pointer-events:none so clicks still paint through it. */}
                    <div
                      className="piano-roll-handle left"
                      onPointerDown={(e) => handleResizeStart(e, n.note, step, noteLen(n), 'left')}
                    />
                    <div
                      className="piano-roll-handle right"
                      onPointerDown={(e) => handleResizeStart(e, n.note, step, noteLen(n), 'right')}
                    />
                  </div>
                );
              })
          )}

          {/* Playback position. */}
          <div className="piano-roll-playhead" ref={playheadRef} aria-hidden="true" style={{ width: colWidth }} />
        </div>
      </div>
    </div>
  );
}