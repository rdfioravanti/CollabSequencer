/**
 * Core data model for a jam room. These types are the single source of truth
 * for both client and server; anything persisted (snapshots) or broadcast over
 * the wire is composed from them.
 */

/** A 16th-note grid cell. Steps are always `stepsPerBar * bars` long. */
export type StepValue = boolean;

/** One simultaneous note within a step (piano/pitched tracks). */
export interface StepNote {
  /** MIDI note number, 21 (A0) – 108 (C8). */
  note: number;
  /** Per-note velocity, 0..1. */
  velocity: number;
  /**
   * Length in steps, counted from its start step. Absent or 1 = single step.
   * Optional so every note saved before durations existed stays valid — read it
   * as `len ?? 1` everywhere.
   */
  len?: number;
}

export interface Track {
  id: string;
  name: string;
  /** Synth voices are generated live; drum tracks play samples from a built-in kit; piano tracks are pitched and chord-capable. */
  kind: 'synth' | 'drum' | 'piano';
  voice: SynthVoice;
  /** MIDI-ish note (0-127) used by synth voices and pitched drums; default/preview pitch for piano. */
  note: number;
  steps: StepValue[];
  /** Per-step velocity, 0..1 — parallel array to `steps`. */
  velocities: number[];
  /** Pitched tracks only: per-step list of simultaneous notes. Absent/empty = no notes. */
  notes?: StepNote[][];
  /** Parameter automation for this track, sampled at step resolution. */
  automation: AutomationLane[];
  /** Quantization settings for automation point placement. */
  automationSettings?: AutomationSettings;
  muted: boolean;
  volume: number; // 0..1
}

export type SynthVoice = 'sub' | 'lead' | 'pluck' | 'pad' | 'bass' | 'arp';

/**
 * An automation curve is a sparse list of {step, value} points sampled at step
 * resolution. Values are normalized 0..1 and mapped to a real range by the
 * audio engine (e.g. filter cutoff Hz). Keeping curves as points (not dense
 * arrays) makes them cheap to broadcast and easy to interpolate.
 */
export interface AutomationLane {
  id: string;
  param: AutomationParam;
  /** Sparse control points, ascending by step. Empty = parameter stays at default. */
  points: AutomationPoint[];
}

export type AutomationParam = 'cutoff' | 'pitch' | 'gain';

/** Snap resolution for automation point placement. */
export type SnapResolution = 'off' | '16th' | '8th' | 'quarter';

/** Per-track automation settings controlling quantization behavior. */
export interface AutomationSettings {
  /** Whether grid snapping is enabled (false = free-form fractional placement). */
  enabled: boolean;
  /** Grid resolution when snap is enabled. */
  resolution: SnapResolution;
}

export interface AutomationPoint {
  /** Grid step index (0..totalSteps-1). Can be fractional when snap is off. */
  step: number;
  /** Normalized value 0..1. */
  value: number;
}

export interface TransportState {
  playing: boolean;
  bpm: number;
  /** Absolute position in steps from pattern start (may exceed one loop). */
  position: number;
  /** Wall-clock ms when `position` was set, used to align peers. */
  anchoredAt: number;
  /** Playback mode: 'loop' repeats current pattern, 'song' plays through playlist. */
  mode?: 'loop' | 'song';
  /** Index in songOrder of the currently playing pattern (song mode only). */
  currentPatternIndex?: number;
}

export interface Pattern {
  id: string;
  name: string;
  bars: number;
  stepsPerBar: number; // 16 (16th notes) or 32 (32nd notes)
  tracks: Track[];
}

export interface RoomState {
  roomId: string;
  /** All patterns in this room (supports song mode with multiple sections). */
  patterns: Pattern[];
  /** Ordered list of pattern IDs defining the song playlist. */
  songOrder: string[];
  transport: TransportState;
  /** Monotonic counter bumped on every mutation; used for conflict detection. */
  version: number;
  /** Hashed password (undefined = no password required). Set by room creator only. */
  password?: string;
}

export interface PresenceUser {
  id: string;
  name: string;
  color: string;
  /** Current cursor position in the step grid (track ID and step index). Undefined if not hovering. */
  cursor?: {
    trackId: string;
    step: number;
  };
}

export function totalSteps(pattern: Pick<Pattern, 'bars' | 'stepsPerBar'>): number {
  return pattern.bars * pattern.stepsPerBar;
}

// --- Piano / pitched track helpers -------------------------------------------

/** Lowest key on a standard 88-key piano (A0). */
export const PIANO_MIN_NOTE = 21;
/** Highest key on a standard 88-key piano (C8). */
export const PIANO_MAX_NOTE = 108;
/** Cap on simultaneous notes per step (bounds concurrent voice graphs). */
export const MAX_CHORD_SIZE = 10;
/** Cap on a single note's length in steps — bounds both a dragged note and the voice count. */
export const MAX_NOTE_LEN = 64;

/** A note's length in steps, defaulting to one for notes saved before durations existed. */
export function noteLen(n: StepNote): number {
  return Math.max(1, n.len ?? 1);
}

/** Notes *starting* at a step (empty array for synth/drum). Use this to trigger audio. */
export function getStepNotes(track: Track, step: number): StepNote[] {
  return track.notes?.[step] ?? [];
}

/** Whether a key is part of the chord at this step. */
export function hasNoteAt(track: Track, step: number, note: number): boolean {
  return getStepNotes(track, step).some((n) => n.note === note);
}

/**
 * Replace the full note list starting at one step and re-mirror `steps`/
 * `velocities` so the grid, velocity lane and copy/paste machinery keep working.
 * This is the ONLY place the mirror invariant should be written — server and
 * client both go through here to prevent drift.
 *
 * The mirror spans a note's whole duration: a note starting at step 4 lasting 8
 * steps lights steps 4–11, or the read-only grid row goes dark mid-note.
 */
export function applyStepNotes(track: Track, step: number, notes: StepNote[]): void {
  if (!track.notes) track.notes = [];
  while (track.notes.length < track.steps.length) track.notes.push([]);
  track.notes[step] = notes;

  // Recompute the mirror over every step any note could still cover. A step is
  // lit when a note starts there or an earlier long note still spans it.
  let maxEnd = step + 1;
  for (const n of notes) maxEnd = Math.max(maxEnd, step + noteLen(n));
  const end = Math.min(track.steps.length, maxEnd);

  for (let s = step; s < end; s++) {
    let lit: StepNote[] = track.notes[s] ?? [];
    if (lit.length === 0) {
      // Walk back to the nearest start step and keep only notes still ringing.
      for (let prev = s - 1; prev >= 0 && lit.length === 0; prev--) {
        lit = (track.notes[prev] ?? []).filter((n) => prev + noteLen(n) > s);
      }
    }
    track.steps[s] = lit.length > 0;
    track.velocities[s] = lit.length > 0 ? Math.max(...lit.map((n) => n.velocity)) : 0.8;
  }
}

/**
 * Apply several note-list replacements at once, then recompute the mirror over
 * every step they could affect.
 *
 * This exists because applying them one `applyStepNotes` call at a time is not
 * equivalent: each call only re-lights steps from its own step downward, so an
 * earlier call's result can be left stale by a later one. An edge-resize that
 * moves a note's start backwards sends "clear the old start" and "write the new
 * start" as separate steps — applied in either order, the mirror ends up lit
 * over a span no note actually covers, which reads on screen as the original
 * note surviving underneath the resized one. Batching removes the ordering
 * dependency entirely.
 */
export function applyStepNotesBatch(track: Track, changes: { step: number; notes: StepNote[] }[]): void {
  if (!track.notes) track.notes = [];
  while (track.notes.length < track.steps.length) track.notes.push([]);

  let maxEnd = 0;
  for (const c of changes) {
    track.notes[c.step] = c.notes;
    for (const n of c.notes) maxEnd = Math.max(maxEnd, c.step + noteLen(n));
  }

  // Re-derive the mirror across the whole affected range rather than patching it
  // per change: a step is lit exactly when some note starts at or before it and
  // still spans it. The range starts at the earliest changed step, since that's
  // the one whose own lighting may have just gone stale.
  const start = Math.min(...changes.map((c) => c.step));
  const end = Math.min(track.steps.length, Math.max(maxEnd, start + 1));
  for (let s = start; s < end; s++) {
    let lit: StepNote[] = track.notes[s] ?? [];
    if (lit.length === 0) {
      for (let prev = s - 1; prev >= 0 && lit.length === 0; prev--) {
        lit = (track.notes[prev] ?? []).filter((n) => prev + noteLen(n) > s);
      }
    }
    track.steps[s] = lit.length > 0;
    track.velocities[s] = lit.length > 0 ? Math.max(...lit.map((n) => n.velocity)) : 0.8;
  }
}

/**
 * Stretch note lengths when the grid resolution gets finer (16→32), so a note
 * keeps covering the same musical span. Shared by server and client — if these
 * two drift, peers see different patterns after a resolution change.
 */
export function resampleNotes(notes: StepNote[], ratio: number): StepNote[] {
  if (ratio === 1) return notes;
  return notes.map((n) => ({ ...n, len: Math.max(1, Math.round(noteLen(n) * ratio)) }));
}

/**
 * Merge per-step note lists onto a coarser grid (32→16). Each new step keeps the
 * first source step's note per pitch — matching how steps/velocities merge — but
 * carries the *longest* span for that pitch, so a held note doesn't get truncated
 * to one coarse step just because another note shared its range.
 */
export function mergeNotes(ranges: StepNote[][]): StepNote[] {
  const merged = new Map<number, StepNote>();
  for (const notes of ranges) {
    for (const n of notes) {
      const existing = merged.get(n.note);
      if (!existing) merged.set(n.note, { ...n });
      else if (noteLen(n) > noteLen(existing)) existing.len = noteLen(n);
    }
  }
  return [...merged.values()];
}

/** Truncate/pad a per-step note array to `len`, clipping notes that hang off the end. */
export function resizeNotes(notes: StepNote[][], len: number): StepNote[][] {
  const out = Array.from({ length: len }, (_, i) => notes[i] ?? []);
  // A note starting before the new end but running past it is clipped, not dropped.
  for (let s = 0; s < len; s++) {
    for (const n of out[s]!) {
      if (s + noteLen(n) > len) n.len = len - s;
    }
  }
  return out;
}

/** Get the first pattern from a room state (temporary helper during migration). */
export function getCurrentPattern(room: RoomState): Pattern {
  return room.patterns[0]!;
}

/** Linear interpolation of an automation lane at a fractional step position. */
export function sampleAutomation(lane: AutomationLane, step: number): number {
  const pts = lane.points;
  if (pts.length === 0) return 0.5; // neutral default when no points exist
  if (step <= pts[0]!.step) return pts[0]!.value;
  const last = pts[pts.length - 1]!;
  if (step >= last.step) return last.value;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i]!;
    const b = pts[i + 1]!;
    if (step >= a.step && step <= b.step) {
      const t = (step - a.step) / (b.step - a.step || 1);
      return a.value + (b.value - a.value) * t;
    }
  }
  return last.value;
}

export function createDefaultPattern(id = 'pattern-1'): Pattern {
  const stepsPerBar = 16;
  const bars = 2;
  const n = bars * stepsPerBar;
  const emptySteps = () => Array.from({ length: n }, () => false);
  const emptyVels = () => Array.from({ length: n }, () => 0.8);

  return {
    id,
    name: 'Untitled Jam',
    bars,
    stepsPerBar,
    tracks: [
      {
        id: 'track-kick',
        name: 'Kick',
        kind: 'drum',
        voice: 'sub',
        note: 36,
        steps: emptySteps().map((_, i) => i % 8 === 0),
        velocities: emptyVels(),
        automation: [],
        muted: false,
        volume: 0.9,
      },
      {
        id: 'track-hat',
        name: 'Hat',
        kind: 'drum',
        voice: 'pluck',
        note: 42,
        steps: emptySteps().map((_, i) => i % 2 === 1),
        velocities: emptyVels(),
        automation: [],
        muted: false,
        volume: 0.6,
      },
      {
        id: 'track-bass',
        name: 'Bass',
        kind: 'synth',
        voice: 'sub',
        note: 33,
        steps: emptySteps().map((_, i) => i % 4 === 0),
        velocities: emptyVels(),
        automation: [
          {
            id: 'auto-bass-cutoff',
            param: 'cutoff',
            points: [
              { step: 0, value: 0.2 },
              { step: 16, value: 0.8 },
              { step: 31, value: 0.3 },
            ],
          },
        ],
        muted: false,
        volume: 0.8,
      },
      {
        id: 'track-lead',
        name: 'Lead',
        kind: 'synth',
        voice: 'lead',
        note: 69,
        steps: emptySteps(),
        velocities: emptyVels(),
        automation: [],
        muted: false,
        volume: 0.5,
      },
    ],
  };
}

export function createDefaultTransport(): TransportState {
  return { playing: false, bpm: 120, position: 0, anchoredAt: Date.now() };
}

/** Drum note map for user-created drum tracks (same kit as the built-in tracks). */
const DRUM_NOTES: Record<string, number> = {
  kick: 36,
  snare: 38,
  clap: 39,
  rimshot: 40,
  hat: 42,
  openhat: 46,
  hightom: 48,
  crash: 49,
  ride: 51,
  lowtom: 45,
};

/** Default MIDI note per synth voice (reasonable starting pitch). */
const SYNTH_DEFAULT_NOTES: Record<SynthVoice, number> = {
  sub: 33,
  lead: 69,
  pluck: 57,
  pad: 60,
  bass: 36,
  arp: 64,
};

let trackCounter = 0;

/**
 * Create a new empty track sized to the given pattern length. Used by the
 * "Add Track" UI — the client generates the full Track object and sends it
 * via `track.add`; the server validates shape and appends it.
 */
export function createTrack(
  kind: 'synth' | 'drum' | 'piano',
  opts: { voice?: SynthVoice; note?: number; name?: string; bars?: number; stepsPerBar?: number } = {},
): Track {
  const bars = opts.bars ?? 2;
  const stepsPerBar = opts.stepsPerBar ?? 16;
  const n = bars * stepsPerBar;
  const voice: SynthVoice = opts.voice ?? 'pluck';
  const note = opts.note ?? (kind === 'drum' ? DRUM_NOTES['hat']! : kind === 'piano' ? 60 : SYNTH_DEFAULT_NOTES[voice]);

  trackCounter++;
  return {
    id: `track-${Date.now().toString(36)}-${trackCounter}`,
    name: opts.name ?? (kind === 'drum' ? 'Drum' : kind === 'piano' ? 'Piano' : voice.charAt(0).toUpperCase() + voice.slice(1)),
    kind,
    voice,
    note,
    steps: Array.from({ length: n }, () => false),
    velocities: Array.from({ length: n }, () => 0.8),
    ...(kind === 'piano' ? { notes: Array.from({ length: n }, () => [] as StepNote[]) } : {}),
    automation: [],
    muted: false,
    volume: 0.8,
  };
}

/** Available drum kit pieces for the "Add Track" picker. */
export const DRUM_KIT_PIECES = Object.entries(DRUM_NOTES).map(([name, note]) => ({ name, note }));