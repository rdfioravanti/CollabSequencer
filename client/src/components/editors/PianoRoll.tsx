/**
 * Piano Roll — the note-placement editor for pitched tracks.
 *
 * Replaces the step-grid interaction for piano tracks: instead of toggling a
 * single cell and then picking keys on a vertical keyboard, you place notes
 * directly here — click/drag on the grid to add or remove notes at any
 * (step, pitch) position. The main Timeline shows tracks read-only.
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
 * Zoom/scroll model (matches the main Timeline's wheel conventions):
 *  - over the keys:   scroll wheel pans vertically (pitch range)
 *  - over the grid:   scroll wheel pans horizontally, Shift+wheel pans
 *                     vertically, Ctrl+wheel zooms (anchored at the cursor)
 *                     (anchored at the cursor)
 * Vertical zoom is fixed — rows stay a comfortable, uniform height and the
 * visible pitch window scrolls instead of squashing.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import type { Note, NoteOp, Pattern, SnapResolution, Track } from '@collab/shared';
import { DRUM_KIT_PIECES, MAX_NOTE_LEN, PIANO_MAX_NOTE, PIANO_MIN_NOTE, noteAt, totalSteps } from '@collab/shared';
import type { SequencerEngine } from '../../audio/engine.js';

const BLACK_KEYS = new Set([1, 3, 6, 8, 10]); // relative to C

function isBlackKey(note: number): boolean {
  return BLACK_KEYS.has(note % 12);
}

function noteName(note: number): string {
  const names = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  return `${names[note % 12]}${Math.floor(note / 12) - 1}`;
}

/** Vertical row height in px — shared by the keys strip and the grid so they stay aligned. */
const ROW_HEIGHT = 18;

/** How close (in px) a dragged edge must be to a snap candidate to lock onto it. */
const SNAP_PX = 8;

interface PianoRollProps {
  track: Track;
  pattern: Pattern;
  engine: SequencerEngine;
  /** Every gesture here ends as one op — the server applies it with the same mutator. */
  onMutateNotes: (trackId: string, mut: NoteOp) => void;
  onChangeSnapResolution: (resolution: SnapResolution) => void;
  /** Report selection changes so App can offer "Loop Selection". */
  onSelectionChange?: (trackId: string, ids: string[]) => void;
}

/** Which end of a note is being dragged. */
type ResizeEdge = 'left' | 'right';

/** Geometry of the note being edge-resized, or null when no drag is running. */
interface ResizeDrag {
  /** The note's stable id — absorption never re-keys it, so this survives the whole gesture. */
  id: string;
  pitch: number;
  /** The note's start step as of pointerdown — never changes during the drag. */
  startStep: number;
  origLen: number;
  edge: ResizeEdge;
  /** clientX at pointerdown, so the delta converts to steps via colWidth. */
  startX: number;
  /** The pointer id this drag follows. Every move/up event is checked against it, so a second pointer (or a stale touch) can't hijack or end the gesture. */
  pointerId: number;
  snapResolution: SnapResolution;
}

type EditorTool = 'draw' | 'select' | 'erase';

interface MoveDrag {
  pointerId: number;
  startX: number;
  startY: number;
  startNotes: Note[];
  ids: string[];
  snapResolution: SnapResolution;
  duplicate: boolean;
  duplicateIds: string[];
  moved: boolean;
}

interface MarqueeDrag {
  pointerId: number;
  startX: number;
  startY: number;
  startStep: number;
  startPitch: number;
  add: boolean;
}

/**
 * Live state of a running resize, kept in one ref instead of React state.
 *
 * The whole drag is deliberately render-free: pointermove updates this and the
 * DOM directly (preview block position/width + which neighbour is highlighted),
 * and only pointerup commits through React/onMutateNotes. That matters for
 * two reasons:
 *  - a per-move setState re-renders the entire roll on every mouse event, and
 *    during a fast drag that starves the server round-trips the mid-drag
 *    absorption depends on — the classic "works sometimes" failure;
 *  - absorption used to re-key the drag effect (listeners torn down and rebuilt
 *    mid-gesture), which dropped pointerup handlers and made releases no-ops.
 * With this ref there is exactly one set of listeners for the whole gesture.
 */
interface ResizeLive {
  /** The note's start step as room state holds it now (mid-drag absorption can move it). */
  currentStartStep: number;
  /** Latest pointer-derived span — what pointerup commits. */
  span: { startStep: number; len: number };
}

export function PianoRoll({ track, pattern, engine, onMutateNotes, onChangeSnapResolution, onSelectionChange }: PianoRollProps) {
  const steps = totalSteps(pattern);
  const [defaultNoteLength, setDefaultNoteLength] = useState<SnapResolution>('64th');
  const defaultSnapResolution = defaultNoteLength;
  const snapStepsFor = (resolution: SnapResolution) => resolution === 'off' || resolution === '64th' ? 1
    : resolution === '32nd' ? 2
      : resolution === '16th' ? 4
        : resolution === '8th' ? 8
          : 16;
  const snapStep = (step: number, resolution: SnapResolution = defaultSnapResolution) => resolution === 'off'
    ? step
    : Math.round(step / snapStepsFor(resolution)) * snapStepsFor(resolution);
  const [tool, setTool] = useState<EditorTool>('draw');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  // Velocity lane pitch filter: 'all' or a specific pitch. Multi-pitch tracks can
  // have many rows; filtering keeps the lane readable without a large dropdown.
  const [velocityPitchFilter, setVelocityPitchFilter] = useState<number | 'all'>('all');
  // Draft value for the velocity number input — commit on blur/Enter so typing
  // "80" is one op, not two (one per keystroke).
  const [velocityDraft, setVelocityDraft] = useState<string | null>(null);
  const [moveDrag, setMoveDrag] = useState<MoveDrag | null>(null);
  // Live move-drag delta (steps/rows), read at pointerup for the single commit.
  const moveLiveDeltaRef = useRef<{ deltaStep: number; deltaRow: number } | null>(null);
  // Note block DOM handles, for imperative preview during a move drag.
  const noteBlockRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const [marquee, setMarquee] = useState<MarqueeDrag | null>(null);
  const [marqueeRect, setMarqueeRect] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
  const moveLiveRef = useRef<MoveDrag | null>(null);
  const marqueeLiveRef = useRef<MarqueeDrag | null>(null);
  const selectedNotes = useMemo(() => track.notes.filter((n) => selectedIds.has(n.id)), [track.notes, selectedIds]);
  const rowNotes = track.kind === 'piano'
    ? Array.from({ length: PIANO_MAX_NOTE - PIANO_MIN_NOTE + 1 }, (_, i) => PIANO_MAX_NOTE - i)
    : track.kind === 'drumKit'
      ? DRUM_KIT_PIECES.map((piece) => piece.note).sort((a, b) => b - a)
      : [...new Set(track.notes.map((note) => note.pitch).concat(track.note))].sort((a, b) => b - a);
  // Mirror rowNotes into a ref so the move-drag effect (keyed without `track`)
  // can read current rows without closing over a stale render.
  const rowNotesRef = useRef(rowNotes);
  rowNotesRef.current = rowNotes;
  // Pitches actually used by notes — the velocity lane's pitch filter only offers
  // these (an empty piano row would just show nothing). High-to-low to match rows.
  const usedPitches = useMemo(
    () => [...new Set(track.notes.map((n) => n.pitch))].sort((a, b) => b - a),
    [track.notes],
  );
  // Report selection changes to App (for "Loop Selection" shortcut).
  useEffect(() => {
    onSelectionChange?.(track.id, [...selectedIds]);
  }, [selectedIds, track.id, onSelectionChange]);

  const updateSelectedNotes = (patch: Partial<Pick<Note, 'velocity'>>) => {
    if (selectedNotes.length === 0) return;
    const next = track.notes.map((n) => selectedIds.has(n.id) ? { ...n, ...patch } : n);
    onMutateNotes(track.id, { op: 'replace', notes: next });
  };

  // Commit the velocity draft (number input): one op on blur/Enter instead of one
  // per keystroke. Invalid or empty input reverts to the current value.
  const commitVelocityDraft = () => {
    if (velocityDraft === null) return;
    const v = Number(velocityDraft);
    setVelocityDraft(null);
    if (!Number.isFinite(v)) return; // revert — the input re-renders from room state
    updateSelectedNotes({ velocity: Math.max(0, Math.min(127, v)) / 127 });
  };
  const rowCount = rowNotes.length;
  // Steps per beat at the current grid resolution (16th → 4, 32nd → 8). Grid
  // lines are drawn relative to this so they always mark beats, not a fixed
  // step count — otherwise switching 16↔32 leaves the lines every other beat.
  const stepsPerBeat = pattern.stepsPerBar / 4;
  const rootRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const velocityLaneRef = useRef<HTMLDivElement>(null);
  const keysViewportRef = useRef<HTMLDivElement>(null);
  const keysRef = useRef<HTMLDivElement>(null);
  const playheadRef = useRef<HTMLDivElement>(null);

  // Horizontal zoom: pixels per step column. Default is ~3x the old "fit all
  // steps" density so notes are comfortably clickable out of the box.
  const [colWidth, setColWidth] = useState(96);
  const MIN_COL_WIDTH = 8;   // was 24 — allow more zoom-out for overview
  const MAX_COL_WIDTH = 200; // was 600 — too much detail; 200 is plenty

  // Vertical zoom: fixed row height in px (3x the old squashed rows). The
  // visible pitch window is whatever fits; the rest scrolls.
  const totalHeight = rowCount * ROW_HEIGHT;

  // Scroll positions, mirrored into state so the key strip can translate in
  // lockstep with the grid's vertical scroll (kept in sync imperatively) and so
  // horizontal virtualization knows which columns are on screen. Both are updated
  // in a single rAF-coalesced batch per scroll event to avoid re-render storms.
  const [scrollTop, setScrollTop] = useState(0);
  const [scrollLeft, setScrollLeft] = useState(0);

  // Measured viewport dimensions (for virtualizing which rows and columns to render).
  const [viewportH, setViewportH] = useState(600);
  const [viewportW, setViewportW] = useState(800);

  // Drag state: whether the first action was an add or a remove, so dragging
  // paints consistently instead of toggling every cell we cross.
  const dragRef = useRef<{ adding: boolean; startNote: number | null; snapResolution: SnapResolution } | null>(null);

  // State, not a ref: the drag effect below keys off this to attach its
  // pointermove/pointerup listeners. A ref would be set without re-rendering,
  // so the effect would never re-run and no listeners would ever bind. It only
  // changes at pointerdown/pointerup — never mid-drag — so the listener set is
  // stable for the whole gesture (see ResizeLive for why).
  const [resizeDrag, setResizeDrag] = useState<ResizeDrag | null>(null);

  // Everything that changes *during* the drag lives here, not in state: the
  // live span and where the note currently sits in room state. The pointermove
  // handler mutates this and updates the DOM preview directly; React never
  // re-renders per pixel.
  const resizeLiveRef = useRef<ResizeLive | null>(null);

  // The dragged note's rendered block — moved/resized imperatively during the
  // drag so the preview tracks the cursor without a re-render per pointermove.
  const dragBlockRef = useRef<HTMLDivElement | null>(null);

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
  const snapTarget = (pitch: number, edge: ResizeEdge, rawStep: number, excludeId: string): number | null => {
    let best: number | null = null;
    let bestDist = Infinity;
    for (const n of trackRef.current.notes) {
      if (n.pitch !== pitch || n.id === excludeId) continue; // never snap onto the note being dragged
      const dist = Math.abs(n.startStep - rawStep);
      if (dist < bestDist) {
        bestDist = dist;
        best = n.startStep;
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
  const handleResizeStart = (e: React.PointerEvent, n: { id: string; pitch: number; startStep: number; len: number }, edge: ResizeEdge) => {
    e.stopPropagation(); // don't let the paint cells see this as a click
    // Capture the pointer so every move/up of this gesture keeps coming to us —
    // even if the cursor leaves the window or passes over another element. The
    // handle is removed from the DOM mid-drag when absorption moves the note's
    // start step, which would otherwise cancel the browser's implicit capture.
    try {
      (e.currentTarget as Element).setPointerCapture(e.pointerId);
    } catch {
      // Pointer already gone (e.g. synthetic event) — window listeners still work.
    }
    resizeLiveRef.current = { currentStartStep: n.startStep, span: { startStep: n.startStep, len: n.len } };
    setResizeDrag({
      id: n.id,
      pitch: n.pitch,
      startStep: n.startStep,
      origLen: n.len,
      edge,
      startX: e.clientX,
      pointerId: e.pointerId,
      snapResolution: e.altKey ? (pattern.snapResolution ?? defaultSnapResolution) : defaultSnapResolution,
    });
  };

  /**
   * Commit a resize. `previewStart`/`previewLen` are where the drag ended
   * (already clamped). Snapping is applied here so the committed span always
   * agrees with what the user saw, and only pointerup dispatches — a long drag
   * never floods the server or history with intermediate ops. The note keeps
   * its id throughout: mid-drag absorption moves it to a new start step but
   * `placeNote` hands the victim's id to the newcomer, so the block being
   * dragged never re-keys and stays attached to the pointer.
   */
  const commitResize = (id: string, pitch: number, edge: ResizeEdge, previewStart: number, previewLen: number, resolution: SnapResolution) => {
    let startStep = previewStart;
    let len = previewLen;
    if (edge === 'right') {
      const end = snapTarget(pitch, 'right', snapStep(previewStart + previewLen, resolution), id);
      if (end !== null) len = Math.max(1, end - previewStart);
    } else {
      const snapped = snapTarget(pitch, 'left', snapStep(previewStart, resolution), id);
      if (snapped !== null) startStep = snapped;
      len = previewStart + previewLen - startStep;
    }
    // Never collapse a note to nothing — deleting is the paint path's job.
    len = Math.max(1, len);

    const velocity = trackRef.current.notes.find((n) => n.id === id)?.velocity ?? trackRef.current.defaultVelocity;
    // One place op carries both the snapped start and length — claiming happens
    // inside it, so anything else on this pitch the span covers is absorbed
    // rather than stacked underneath. The supplied id keeps the block's key
    // stable through absorption (placeNote reuses a single victim's id).
    onMutateNotes(trackRef.current.id, { op: 'place', note: { id, pitch, startStep, len, velocity } });
    // Preview at the committed length so a resize sounds like what it will play.
    engine.previewNote(trackRef.current.id, pitch, velocity, len);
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
   * Resolve a pointer position to the id of the note sitting under the cursor on
   * this pitch — or null when nothing is there. Used while dragging so the roll
   * knows which neighbour the edge is about to absorb.
   */
  const noteIdUnderPointer = (pitch: number, clientX: number): string | null => {
    const grid = scrollRef.current;
    if (!grid) return null;
    const rect = grid.getBoundingClientRect();
    const step = Math.floor((clientX - rect.left + grid.scrollLeft) / colWidth);
    if (step < 0 || step >= steps) return null;
    return noteAt(trackRef.current.notes, pitch, step)?.id ?? null;
  };

  // Edge-resize drag. Keyed on `resizeDrag` alone: it only changes at
  // pointerdown/pointerup, so exactly one pair of listeners lives for the whole
  // gesture — mid-drag absorption mutates room state and the live ref, but never
  // re-keys this effect (the old design did, tearing down the pointerup handler
  // mid-gesture and making releases no-ops). Everything the handlers need beyond
  // `resizeDrag` is read through refs, so they never close over stale geometry.
  useEffect(() => {
    if (!resizeDrag) return;

    const onMove = (e: PointerEvent) => {
      if (e.pointerId !== resizeDrag.pointerId) return; // not our pointer
      const live = resizeLiveRef.current;
      if (!live) return;
      const preview = spanFor(resizeDrag, e.clientX);
      live.span = preview;
      // Move the dragged block imperatively — no re-render per pointermove. The
      // whole roll re-rendering on every mouse event is what starved the server
      // round-trips mid-drag and made absorption (and the commit that follows)
      // land inconsistently.
      const block = dragBlockRef.current;
      if (block) {
        block.style.left = `${preview.startStep * colWidth}px`;
        block.style.width = `${preview.len * colWidth}px`;
      }
      // Absorb the note under the cursor as soon as the edge reaches it, rather
      // than waiting for pointerup. A pitch row holds one note at a time, so the
      // dragged note takes over its span and the neighbour stops sounding — this
      // is what makes "drag over an existing note" read as a merge instead of a
      // collision, and it means releasing anywhere along the drag keeps the
      // result even if the final snap target was somewhere else.
      const underId = noteIdUnderPointer(resizeDrag.pitch, e.clientX);
      if (underId === null || underId === resizeDrag.id) return;
      // Only once the dragged span actually reaches it. Testing against the
      // pointer alone would fire on a fast drag that steps over a neighbour
      // without covering it, deleting a note the user never touched.
      const end = Math.min(steps - 1, preview.startStep + preview.len - 1);
      const under = trackRef.current.notes.find((n) => n.id === underId);
      if (!under || under.startStep < preview.startStep || under.startStep > end) return; // not covered yet
      // Place the dragged note at the preview span — claiming the row removes
      // whatever it covers. Supplied with the dragged note's own id so the key
      // stays stable through the absorption.
      const velocity = trackRef.current.notes.find((n) => n.id === resizeDrag.id)?.velocity ?? trackRef.current.defaultVelocity;
      onMutateNotes(trackRef.current.id, { op: 'place', note: { id: resizeDrag.id, pitch: resizeDrag.pitch, startStep: preview.startStep, len: preview.len, velocity } });
      // Room state now holds the dragged note at preview.startStep — keep the
      // drag's bookkeeping current so the commit removes the right span. (The
      // rendered block already shows the preview span; nothing else to update.)
      live.currentStartStep = preview.startStep;
    };

    const onUp = (e: PointerEvent) => {
      if (e.pointerId !== resizeDrag.pointerId) return; // not our pointer
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      const live = resizeLiveRef.current;
      resizeLiveRef.current = null;
      setResizeDrag(null);
      // Snap on release: the drag itself stays free, so it never feels sticky.
      if (live) commitResize(resizeDrag.id, resizeDrag.pitch, resizeDrag.edge, live.span.startStep, live.span.len, resizeDrag.snapResolution);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }, [resizeDrag, colWidth, steps, engine, onMutateNotes]);

  // Keep the key strip aligned with the grid's vertical scroll. The transform
  // is applied synchronously; scrollTop state drives which rows get virtualized
  // in/out, but it's coalesced through requestAnimationFrame so React renders
  // once per frame instead of once per scroll event — otherwise a burst of wheel
  // events queues multiple setState calls that land after paint, and the keys
  // (transformed immediately) visibly lag behind the grid rows until scrolling
  // stops and the final render catches up.
  const rulerContentRef = useRef<HTMLDivElement>(null);
  const velocityLaneContentRef = useRef<HTMLDivElement>(null);

  const rafPendingRef = useRef(false);
  const handleGridScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    // Vertical: keys strip translates with the grid's vertical scroll.
    if (keysRef.current) keysRef.current.style.transform = `translateY(${-el.scrollTop}px)`;
    // Horizontal: velocity lane and ruler content translate with horizontal scroll.
    // Both have overflow:hidden, so scrollLeft assignment would be a no-op — use
    // transform instead (same mechanism as the keys strip).
    if (velocityLaneContentRef.current) velocityLaneContentRef.current.style.transform = `translateX(${-el.scrollLeft}px)`;
    if (rulerContentRef.current) rulerContentRef.current.style.transform = `translateX(${-el.scrollLeft}px)`;
    // Coalesce state updates into one rAF per scroll event to avoid re-render storms.
    if (!rafPendingRef.current) {
      rafPendingRef.current = true;
      requestAnimationFrame(() => {
        rafPendingRef.current = false;
        const current = scrollRef.current;
        if (current) {
          setScrollTop(current.scrollTop);
          setScrollLeft(current.scrollLeft);
        }
      });
    }
  };

  /**
   * Velocity drag — follows the resize-drag pattern (gesture descriptor in state,
   * live data in a ref, listeners in an effect keyed without `track`, room state
   * via trackRef, imperative DOM preview, single commit on pointerup).
   *
   * The old implementation dispatched a full {op:'replace'} on every pointermove
   * with a stale `track` closure, flattened multi-select to one identical value,
   * and leaked window listeners. This version fixes all four.
   */
  interface VelocityDrag {
    pointerId: number;
    ids: string[];
    /** Each note's velocity at pointerdown — offsets are preserved relative to the anchor. */
    startVelocities: Map<string, number>;
    /** The velocity value the dragged marker started at (the anchor). */
    anchorVelocity: number;
  }

  const [velocityDrag, setVelocityDrag] = useState<VelocityDrag | null>(null);
  const velocityLiveRef = useRef<{ currentVelocity: number } | null>(null);
  const velocityMarkerRefs = useRef<Map<string, HTMLButtonElement>>(new Map());

  /** Compute the velocity a pointer position would produce (0..1, top=1 bottom=0). */
  const velocityFromClientY = (clientY: number): number => {
    const lane = velocityLaneRef.current;
    if (!lane) return 0.5;
    const rect = lane.getBoundingClientRect();
    // The content area is below the 22px header; use the content div's rect instead.
    const content = velocityLaneContentRef.current;
    const contentRect = content ? content.getBoundingClientRect() : rect;
    return Math.max(0, Math.min(1, 1 - (clientY - contentRect.top) / contentRect.height));
  };

  const startVelocityDrag = (e: React.PointerEvent, ids: string[]) => {
    e.stopPropagation();
    try {
      (e.currentTarget as Element).setPointerCapture(e.pointerId);
    } catch { /* synthetic event — window listeners still work */ }

    // Snapshot each note's velocity at pointerdown so relative offsets survive.
    const startVelocities = new Map<string, number>();
    for (const n of trackRef.current.notes) {
      if (ids.includes(n.id)) startVelocities.set(n.id, n.velocity);
    }
    const anchorVelocity = startVelocities.get(ids[0]!) ?? trackRef.current.defaultVelocity;

    velocityLiveRef.current = { currentVelocity: anchorVelocity };
    setSelectedIds(new Set(ids));
    setVelocityDrag({ pointerId: e.pointerId, ids, startVelocities, anchorVelocity });
  };

  // Velocity drag effect — keyed on `velocityDrag` alone (changes only at
  // pointerdown/pointerup), so exactly one pair of listeners lives for the
  // whole gesture. Room state is read via trackRef to avoid stale closures.
  useEffect(() => {
    if (!velocityDrag) return;

    const onMove = (e: PointerEvent) => {
      if (e.pointerId !== velocityDrag.pointerId) return;
      const live = velocityLiveRef.current;
      if (!live) return;
      const v = velocityFromClientY(e.clientY);
      live.currentVelocity = v;

      // Imperative preview: update marker heights without a React re-render.
      // Preserve each note's offset relative to the anchor so multi-select keeps
      // its shape (e.g. one note at 0.9, another at 0.7 stays 0.2 apart).
      const delta = v - velocityDrag.anchorVelocity;
      for (const id of velocityDrag.ids) {
        const startV = velocityDrag.startVelocities.get(id);
        if (startV === undefined) continue;
        const preview = Math.max(0, Math.min(1, startV + delta));
        const el = velocityMarkerRefs.current.get(id);
        if (el) el.style.height = `${Math.max(4, preview * 88)}px`;
      }
    };

    const onUp = (e: PointerEvent) => {
      if (e.pointerId !== velocityDrag.pointerId) return;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      const live = velocityLiveRef.current;
      velocityLiveRef.current = null;
      setVelocityDrag(null);

      // Single commit: one {op:'replace'} for the whole selection. This is one
      // history entry by construction, which the per-note `velocity` op cannot
      // give us (it takes a single id). Read room state through trackRef so the
      // payload isn't stale.
      if (!live) return;
      const delta = live.currentVelocity - velocityDrag.anchorVelocity;
      const next = trackRef.current.notes.map((n) => {
        if (!velocityDrag.ids.includes(n.id)) return n;
        const startV = velocityDrag.startVelocities.get(n.id);
        if (startV === undefined) return n;
        return { ...n, velocity: Math.max(0, Math.min(1, startV + delta)) };
      });
      onMutateNotes(trackRef.current.id, { op: 'replace', notes: next });
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }, [velocityDrag, onMutateNotes]);

  const deleteNotes = (ids: Iterable<string>) => {
    const idSet = new Set(ids);
    if (idSet.size === 0) return;
    onMutateNotes(track.id, { op: 'replace', notes: track.notes.filter((n) => !idSet.has(n.id)) });
    setSelectedIds(new Set());
  };

  const stepFromClientX = (clientX: number): number => {
    const grid = scrollRef.current;
    if (!grid) return 0;
    const rect = grid.getBoundingClientRect();
    return Math.floor((clientX - rect.left + grid.scrollLeft) / colWidth);
  };

  const pitchFromClientY = (clientY: number): number => {
    const grid = scrollRef.current;
    if (!grid) return track.note;
    const rect = grid.getBoundingClientRect();
    const row = Math.floor((clientY - rect.top + grid.scrollTop) / ROW_HEIGHT);
    return rowNotes[row] ?? track.note;
  };

  const startMove = (e: React.PointerEvent, note: Note) => {
    if (tool !== 'select') return;
    e.stopPropagation();
    const ids = selectedIds.has(note.id) ? [...selectedIds] : [note.id];
    if (!selectedIds.has(note.id)) setSelectedIds(new Set(ids));
    const drag: MoveDrag = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      startNotes: track.notes.filter((n) => ids.includes(n.id)).map((n) => ({ ...n })),
      ids,
      snapResolution: e.altKey ? 'off' : (pattern.snapResolution ?? defaultSnapResolution),
      duplicate: e.ctrlKey || e.metaKey,
      duplicateIds: (e.ctrlKey || e.metaKey) ? ids.map((id) => `${id}-copy-${Date.now()}`) : [],
      moved: false,
    };
    moveLiveRef.current = drag;
    setMoveDrag(drag);
  };

  /**
   * Move drag — follows the velocity/resize-drag pattern: gesture descriptor in
   * state, live data in a ref, listeners in an effect keyed without `track`, room
   * state read via trackRef, imperative DOM preview, single commit on pointerup.
   *
   * The old implementation dispatched a full {op:'replace'} on every pointermove
   * with a stale `track` closure — same bug class as the velocity drag before it.
   */
  useEffect(() => {
    if (!moveDrag) return;

    const computeNext = (deltaStep: number, deltaRow: number): Note[] => {
      const notes = trackRef.current.notes;
      const rows = rowNotesRef.current;
      const moved = notes.map((n) => {
        if (!moveDrag.ids.includes(n.id)) return n;
        const original = moveDrag.startNotes.find((item) => item.id === n.id);
        if (!original) return n;
        const snappedStep = moveDrag.snapResolution === 'off'
          ? original.startStep + deltaStep
          : snapStep(original.startStep + deltaStep, moveDrag.snapResolution);
        const row = rows.indexOf(original.pitch);
        const nextPitch = rows[Math.max(0, Math.min(rows.length - 1, row + deltaRow))] ?? original.pitch;
        return { ...n, startStep: Math.max(0, Math.min(steps - n.len, snappedStep)), pitch: nextPitch };
      });
      if (moveDrag.duplicate) {
        const copies = moveDrag.startNotes.map((n, i) => {
          const row = rows.indexOf(n.pitch);
          const nextPitch = rows[Math.max(0, Math.min(rows.length - 1, row + deltaRow))] ?? n.pitch;
          const snappedStep = moveDrag.snapResolution === 'off'
            ? n.startStep + deltaStep
            : snapStep(n.startStep + deltaStep, moveDrag.snapResolution);
          return {
            ...n,
            id: moveDrag.duplicateIds[i]!,
            startStep: Math.max(0, Math.min(steps - n.len, snappedStep)),
            pitch: nextPitch,
          };
        });
        return [...moved, ...copies];
      }
      return moved;
    };

    const onMove = (e: PointerEvent) => {
      if (e.pointerId !== moveDrag.pointerId) return;
      const dx = e.clientX - moveDrag.startX;
      const dy = e.clientY - moveDrag.startY;
      if (Math.abs(dx) < 3 && Math.abs(dy) < 3) return;
      moveDrag.moved = true;
      const deltaStep = Math.round(dx / colWidth);
      const deltaRow = Math.round(dy / ROW_HEIGHT);
      // Imperative preview: translate note blocks without a React re-render.
      for (const id of moveDrag.ids) {
        const el = noteBlockRefs.current.get(id);
        if (!el) continue;
        el.style.transform = `translate(${deltaStep * colWidth}px, ${deltaRow * ROW_HEIGHT}px)`;
      }
      // Duplicate copies have no DOM blocks yet — they appear on commit.
      moveLiveDeltaRef.current = { deltaStep, deltaRow };
    };

    const onUp = (e: PointerEvent) => {
      if (e.pointerId !== moveDrag.pointerId) return;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      const live = moveLiveDeltaRef.current;
      moveLiveDeltaRef.current = null;
      setMoveDrag(null);
      // Single commit: one {op:'replace'} for the whole gesture. Read room state
      // through trackRef so the payload isn't stale.
      if (!live || !moveDrag.moved) return;
      const next = computeNext(live.deltaStep, live.deltaRow);
      onMutateNotes(trackRef.current.id, { op: 'replace', notes: next });
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      // Clear any imperative preview offsets left on the blocks.
      for (const id of moveDrag.ids) {
        const el = noteBlockRefs.current.get(id);
        if (el) el.style.transform = '';
      }
    };
  }, [moveDrag, colWidth, steps, onMutateNotes]);

  const startMarquee = (e: React.PointerEvent) => {
    if (tool !== 'select' || (e.target as HTMLElement).closest('.piano-roll-note')) return;
    const startStep = stepFromClientX(e.clientX);
    const startPitch = pitchFromClientY(e.clientY);
    const drag: MarqueeDrag = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      startStep,
      startPitch,
      add: e.shiftKey,
    };
    marqueeLiveRef.current = drag;
    setMarquee(drag);
  };

  useEffect(() => {
    if (!marquee) return;
    const onMove = (e: PointerEvent) => {
      if (e.pointerId !== marquee.pointerId) return;
      const grid = scrollRef.current;
      if (!grid) return;
      const rect = grid.getBoundingClientRect();
      const left = Math.min(marquee.startX, e.clientX) - rect.left;
      const top = Math.min(marquee.startY, e.clientY) - rect.top;
      const width = Math.abs(e.clientX - marquee.startX);
      const height = Math.abs(e.clientY - marquee.startY);
      setMarqueeRect({ left, top, width, height });
      const endStep = stepFromClientX(e.clientX);
      const endPitch = pitchFromClientY(e.clientY);
      const minStep = Math.min(marquee.startStep, endStep);
      const maxStep = Math.max(marquee.startStep, endStep);
      const minPitch = Math.min(marquee.startPitch, endPitch);
      const maxPitch = Math.max(marquee.startPitch, endPitch);
      const hits = track.notes.filter((n) => n.startStep <= maxStep && n.startStep + n.len > minStep && n.pitch >= minPitch && n.pitch <= maxPitch).map((n) => n.id);
      setSelectedIds((prev) => marquee.add ? new Set([...prev, ...hits]) : new Set(hits));
    };
    const onUp = (e: PointerEvent) => {
      if (e.pointerId !== marquee.pointerId) return;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      marqueeLiveRef.current = null;
      setMarquee(null);
      setMarqueeRect(null);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }, [marquee, track.notes, rowNotes, colWidth]);

  // Measure the scroll viewport so virtualization knows what's on screen.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (rect) {
        setViewportH(rect.height);
        setViewportW(rect.width);
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // --- Wheel: zoom / pan ----------------------------------------------------
  // One non-passive listener on the whole piano roll root, so every gesture
  // anywhere in the pane is handled (per-child listeners missed events that
  // landed between children). Conventions:
  //   - over the keys strip: wheel pans vertically (pitch)
  //   - over the grid:       wheel pans horizontally, Shift+wheel pans vertically
  //   - Ctrl/Cmd+wheel:      zoom horizontally, anchored at the cursor
  useEffect(() => {
    const root = rootRef.current;
    const keys = keysViewportRef.current;
    if (!root || !keys) return;

    const handleKeysWheel = (e: WheelEvent) => {
      const grid = scrollRef.current;
      if (!grid) return;
      e.preventDefault();
      const delta = e.deltaY !== 0 ? e.deltaY : e.deltaX;
      grid.scrollTop = Math.max(0, Math.min(grid.scrollHeight - grid.clientHeight, grid.scrollTop + delta));
    };

    const handleWheel = (e: WheelEvent) => {
      const grid = scrollRef.current;
      if (!grid) return;
      const overKeys = keysViewportRef.current?.contains(e.target as Node) ?? false;
      if (overKeys) return;

      // Ctrl/Cmd+wheel: zoom horizontally, anchored so the step under the cursor
      // stays under the cursor (same idea as the main Timeline zoom).
      // Smaller factor (1.08) for finer control — 1.2 was too aggressive.
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const factor = e.deltaY < 0 ? 1.08 : 1 / 1.08;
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
        return;
      }

      e.preventDefault();
      const delta = e.deltaY !== 0 ? e.deltaY : e.deltaX;
      if (e.shiftKey) {
        // Shift+wheel over the grid: vertical.
        grid.scrollTop += delta;
      } else {
        // Grid: horizontal pan through the pattern.
        grid.scrollLeft += delta;
      }
    };

    root.addEventListener('wheel', handleWheel, { passive: false });
    keys.addEventListener('wheel', handleKeysWheel, { passive: false });
    return () => {
      root.removeEventListener('wheel', handleWheel);
      keys.removeEventListener('wheel', handleKeysWheel);
    };
  }, [colWidth]);

  /**
   * Apply a paint action at (step, pitch) using the current drag mode.
   *
   * Adding places a one-step note and lets `placeNote` claim the row — clicking
   * inside an existing note's span absorbs it rather than stacking a duplicate.
   * Removing deletes whichever note is sounding at this cell.
   */
  const paint = (step: number, pitch: number, adding: boolean, resolution: SnapResolution = defaultSnapResolution) => {
    step = snapStep(step, resolution);
    const len = snapStepsFor(resolution);
    if (adding) {
      onMutateNotes(track.id, { op: 'place', note: { pitch, startStep: step, len, velocity: track.defaultVelocity } });
      engine.previewNote(track.id, pitch, track.defaultVelocity, len);
      return;
    }
    const under = noteAt(track.notes, pitch, step);
    if (!under) return; // nothing sounding here
    onMutateNotes(track.id, { op: 'delete', id: under.id });
  };

  const handleCellPointerDown = (e: React.PointerEvent, step: number, pitch: number) => {
    if (tool === 'select') {
      startMarquee(e);
      return;
    }
    if (tool === 'erase') {
      const under = noteAt(track.notes, pitch, step);
      if (under) deleteNotes([under.id]);
      dragRef.current = { adding: false, startNote: pitch, snapResolution: defaultSnapResolution };
      return;
    }
    // A cell inside a long note's span counts as occupied even though the note
    // starts elsewhere, so clicking it removes that note instead of stacking.
    // Use loose inequality (!=) not strict (!==): noteAt returns undefined when
    // no note is found, and undefined !== null is true in JS — which would make
    // every empty cell look "occupied" and route clicks to the delete path.
    const exists = noteAt(track.notes, pitch, step) != null;
    // First click toggles; subsequent cells crossed while pressed follow it.
    const resolution: SnapResolution = e.altKey ? (pattern.snapResolution ?? '16th') : defaultSnapResolution;
    dragRef.current = { adding: !exists, startNote: pitch, snapResolution: resolution };
    paint(step, pitch, !exists, resolution);
  };

  const handleCellPointerEnter = (step: number, note: number) => {
    if (tool === 'erase' && dragRef.current) {
      const under = noteAt(track.notes, note, step);
      if (under) deleteNotes([under.id]);
      return;
    }
    const drag = dragRef.current;
    if (!drag) return;
    // Vertical glissando across pitches within the dragged column.
    if (drag.startNote !== null && note !== drag.startNote) return;
    paint(step, note, drag.adding, drag.snapResolution);
  };

  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
        e.preventDefault();
        setSelectedIds(new Set(track.notes.map((n) => n.id)));
        return;
      }
      if (e.key === 'Escape') {
        setSelectedIds(new Set());
        return;
      }
      if (e.key === 'Delete' || e.key === 'Backspace') {
        e.preventDefault();
        deleteNotes(selectedIds);
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'd') {
        e.preventDefault();
        const copies = track.notes.filter((n) => selectedIds.has(n.id)).map((n) => ({
          ...n,
          id: `note-copy-${Date.now()}-${n.id}`,
          startStep: n.startStep + snapStepsFor(pattern.snapResolution ?? defaultSnapResolution),
        }));
        onMutateNotes(track.id, { op: 'replace', notes: [...track.notes, ...copies] });
        setSelectedIds(new Set(copies.map((n) => n.id)));
        return;
      }
      if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key) && selectedIds.size > 0) {
        e.preventDefault();
        const nudge = snapStepsFor(pattern.snapResolution ?? defaultSnapResolution);
        const stepDelta = e.key === 'ArrowLeft' ? -nudge : e.key === 'ArrowRight' ? nudge : 0;
        const pitchDelta = e.key === 'ArrowDown' ? -1 : e.key === 'ArrowUp' ? 1 : 0;
        const next = track.notes.map((n) => {
          if (!selectedIds.has(n.id)) return n;
          const row = rowNotes.indexOf(n.pitch);
          const pitch = rowNotes[Math.max(0, Math.min(rowNotes.length - 1, row + pitchDelta))] ?? n.pitch;
          return {
            ...n,
            startStep: Math.max(0, Math.min(steps - n.len, n.startStep + stepDelta)),
            pitch,
          };
        });
        onMutateNotes(track.id, { op: 'replace', notes: next });
      }
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [track, selectedIds, rowNotes, steps, pattern.snapResolution, onMutateNotes]);

  // Keyboard strip: C8 down to A0, top-to-bottom, at the zoomed row height.
  const keyRows: { note: number; isBlack: boolean }[] = rowNotes.map((note) => ({ note, isBlack: isBlackKey(note) }));

  // Only render rows inside the visible window (plus a small buffer) so the DOM
  // stays small at any zoom level. Row index space is absolute: row 0 is C8 at
  // the top, row TOTAL_SEMITONES-1 is A0 at the bottom — cells and notes both
  // position with `row * ROW_HEIGHT`, so they can never drift apart. The
  // viewport height is measured via ResizeObserver (viewportH state) rather than
  // read during render.
  const firstVisible = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - 2);
  const lastVisible = Math.min(rowCount - 1, Math.ceil((scrollTop + viewportH) / ROW_HEIGHT) + 2);

  return (
    <div className="piano-roll piano-roll-editor" ref={rootRef}>
      <div className="piano-roll-toolbar">
        <div className="piano-roll-tools" role="toolbar" aria-label="Piano roll editing tools">
          {([
            ['draw', 'Draw'],
            ['select', 'Select'],
            ['erase', 'Erase'],
          ] as [EditorTool, string][]).map(([value, label]) => (
            <button
              key={value}
              className={tool === value ? 'active' : ''}
              onClick={() => setTool(value)}
              title={`${label} tool`}
            >
              {label}
            </button>
          ))}
        </div>
        <label className="resolution-control">
          Snap
          <select
            value={pattern.snapResolution ?? defaultSnapResolution}
            onChange={(e) => onChangeSnapResolution(e.target.value as SnapResolution)}
            className="resolution-select"
            title="Choose the coarse snap used while holding Alt"
          >
            <option value="64th">64th</option>
            <option value="32nd">32nd</option>
            <option value="16th">16th</option>
            <option value="8th">8th</option>
            <option value="quarter">Quarter</option>
            <option value="off">Off</option>
          </select>
        </label>
        <label className="resolution-control">
          New note
          <select value={defaultNoteLength} onChange={(e) => setDefaultNoteLength(e.target.value as SnapResolution)} className="resolution-select">
            <option value="64th">64th</option>
            <option value="32nd">32nd</option>
            <option value="16th">16th</option>
            <option value="8th">8th</option>
            <option value="quarter">Quarter</option>
          </select>
        </label>
        <span className="piano-roll-snap-help">Hold Alt for coarse snap</span>
        {selectedNotes.length > 0 && (
          <span className="piano-roll-selection">{selectedNotes.length} selected</span>
        )}
      </div>
      <div className="piano-roll-ruler" aria-hidden="true">
        <div className="piano-roll-ruler-spacer" />
        <div className="piano-roll-ruler-content" ref={rulerContentRef} style={{ width: steps * colWidth }}>
          {Array.from({ length: pattern.bars }, (_, bar) => (
            <div
              key={bar}
              className="piano-roll-ruler-bar"
              style={{ left: bar * pattern.stepsPerBar * colWidth, width: pattern.stepsPerBar * colWidth }}
            >
              {bar + 1}
            </div>
          ))}
        </div>
      </div>
      <div className="piano-roll-body">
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
          {/* Beat lines every beat for orientation — resolution-aware so they
              stay on beats when the grid switches between 16th and 32nd. */}
          {Array.from({ length: Math.ceil(steps / stepsPerBeat) }, (_, i) => (
            <div
              key={i}
              className="piano-roll-beatline"
              style={{ left: i * stepsPerBeat * colWidth }}
            />
          ))}

          {/* Step columns — the paint surface. Only render columns whose x-range
              intersects the visible viewport (plus a buffer), so a 64-step pattern
              at high zoom doesn't mount thousands of cells. The grid is wide enough
              that off-screen columns are clipped anyway; skipping them keeps the DOM
              small and scrolling fast. */}
          {(() => {
            // Horizontal scroll position drives which columns render. It's state
            // (not read from the DOM during render) so React re-renders when it
            // changes — same pattern as vertical virtualization via scrollTop.
            const bufferCols = 2;
            const firstCol = Math.max(0, Math.floor(scrollLeft / colWidth) - bufferCols);
            const lastCol = Math.min(steps - 1, Math.ceil((scrollLeft + viewportW) / colWidth) + bufferCols);
            return Array.from({ length: lastCol - firstCol + 1 }, (_, i) => {
              const step = firstCol + i;
              return (
                <div
                  key={step}
                  className={`piano-roll-col ${step % stepsPerBeat === 0 ? 'beat' : ''}`}
                  style={{ left: step * colWidth, width: colWidth }}
                >
                  {Array.from({ length: lastVisible - firstVisible + 1 }, (_, j) => {
                    const row = firstVisible + j;
                    const note = rowNotes[row];
                    if (note === undefined) return null;
                    return (
                      <div
                        key={note}
                        className={`piano-roll-cell ${isBlackKey(note) ? 'black' : 'white'}`}
                        style={{ position: 'absolute', top: row * ROW_HEIGHT, left: 0, right: 0, height: ROW_HEIGHT }}
                        onPointerDown={(e) => handleCellPointerDown(e, step, note)}
                        onPointerEnter={() => handleCellPointerEnter(step, note)}
                      />
                    );
                  })}
                </div>
              );
            });
          })()}

          {/* Placed notes. One block per note, keyed by its stable id — a long
              note renders once, sized by its own length, and the key never
              changes through mid-drag absorption (placeNote reuses ids), so the
              drag preview stays attached to the pointer. During a resize drag
              the dragged block is moved/resized imperatively (see onMove) — no
              re-render per pointermove — so it always renders from room state
              and only carries the `resizing` class while the drag runs. */}
          {track.notes
            .filter((n) => {
              const row = rowNotes.indexOf(n.pitch);
              return row >= firstVisible && row <= lastVisible;
            })
            .map((n) => {
              const dragging = resizeDrag !== null && resizeDrag.id === n.id;
              const row = rowNotes.indexOf(n.pitch);
              return (
                <div
                  key={n.id}
                  ref={(el) => {
                    if (el) noteBlockRefs.current.set(n.id, el);
                    else noteBlockRefs.current.delete(n.id);
                    if (dragging) dragBlockRef.current = el;
                  }}
                  className={`piano-roll-note ${isBlackKey(n.pitch) ? 'black' : ''} ${dragging ? 'resizing' : ''} ${selectedIds.has(n.id) ? 'selected' : ''}`}
                  style={{
                    left: n.startStep * colWidth,
                    width: n.len * colWidth,
                    top: row * ROW_HEIGHT,
                    height: ROW_HEIGHT,
                    // Velocity reads as saturation: louder notes are brighter/more opaque.
                    opacity: 0.35 + n.velocity * 0.65,
                  }}
                  title={noteName(n.pitch)}
                  onPointerEnter={() => setHoveredId(n.id)}
                  onPointerLeave={() => setHoveredId(null)}
                  onPointerDown={(e) => {
                    if (tool === 'erase') {
                      e.stopPropagation();
                      deleteNotes([n.id]);
                      return;
                    }
                    if (tool === 'select') {
                      startMove(e, n);
                      return;
                    }
                    e.stopPropagation();
                    setSelectedIds(new Set([n.id]));
                  }}
                >
                  {/* Edge handles own the resize drag; the body stays
                      pointer-events:none so clicks still paint through it. */}
                  <div
                    className="piano-roll-handle left"
                    onPointerDown={(e) => handleResizeStart(e, n, 'left')}
                  />
                  <div
                    className="piano-roll-handle right"
                    onPointerDown={(e) => handleResizeStart(e, n, 'right')}
                  />
                </div>
              );
            })}

          {/* Playback position. */}
          <div className="piano-roll-playhead" ref={playheadRef} aria-hidden="true" style={{ width: colWidth }} />
          {marqueeRect && (
            <div
              className="piano-roll-marquee"
              style={{
                left: marqueeRect.left,
                top: marqueeRect.top,
                width: marqueeRect.width,
                height: marqueeRect.height,
              }}
            />
          )}
        </div>
      </div>
      </div>
      <div className="velocity-lane" ref={velocityLaneRef}>
        <div className="velocity-lane-header">
          <span>Velocity</span>
          {usedPitches.length > 1 && (
            <select
              className="velocity-pitch-select"
              value={velocityPitchFilter === 'all' ? 'all' : String(velocityPitchFilter)}
              onChange={(e) => setVelocityPitchFilter(e.target.value === 'all' ? 'all' : Number(e.target.value))}
              aria-label="Filter velocity lane by pitch"
              title="Show only one pitch's markers"
            >
              <option value="all">All pitches</option>
              {usedPitches.map((p) => (
                <option key={p} value={String(p)}>{noteName(p)}</option>
              ))}
            </select>
          )}
          {selectedNotes.length > 0 && (
            <span>{selectedNotes.length} selected · drag a bar or the selected-value field</span>
          )}
          {selectedNotes.length > 0 && (
            <input
              type="number"
              min={0}
              max={127}
              value={velocityDraft ?? String(Math.round((selectedNotes.length === 1 ? selectedNotes[0]!.velocity : selectedNotes.reduce((s, n) => s + n.velocity, 0) / selectedNotes.length) * 127))}
              aria-label="Selected notes velocity"
              onChange={(e) => setVelocityDraft(e.target.value)}
              onBlur={() => commitVelocityDraft()}
              onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
            />
          )}
        </div>
        <div className="velocity-lane-content" ref={velocityLaneContentRef} style={{ width: steps * colWidth }}>
          <div className="velocity-lane-grid" />
          {track.notes
            .filter((n) => velocityPitchFilter === 'all' || n.pitch === velocityPitchFilter)
            .map((n) => (
            <button
              key={n.id}
              ref={(el) => { if (el) velocityMarkerRefs.current.set(n.id, el); else velocityMarkerRefs.current.delete(n.id); }}
              className={`velocity-note ${selectedIds.has(n.id) ? 'selected' : ''} ${hoveredId === n.id ? 'highlighted' : ''}`}
              style={{
                left: n.startStep * colWidth,
                width: Math.max(8, n.len * colWidth),
                height: Math.max(4, n.velocity * 88),
              }}
              title={`${noteName(n.pitch)} velocity ${Math.round(n.velocity * 127)}`}
              onPointerEnter={() => setHoveredId(n.id)}
              onPointerLeave={() => setHoveredId(null)}
              onPointerDown={(e) => startVelocityDrag(e, selectedIds.has(n.id) ? [...selectedIds] : [n.id])}
            />
          ))}
        </div>
      </div>
      <div className="piano-roll-status">
        <span>{tool.charAt(0).toUpperCase() + tool.slice(1)} tool</span>
        <span>Snap {pattern.snapResolution ?? defaultSnapResolution}</span>
        <span>{selectedNotes.length} selected</span>
        <span>Drag note: move · Edge: resize · Shift: constrain · Alt: bypass snap · Ctrl/Cmd: duplicate · Delete: remove selected</span>
        <span>Zoom {Math.round(colWidth)}px / step</span>
      </div>
    </div>
  );
}