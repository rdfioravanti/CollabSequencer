/**
 * Core data model for a jam room. These types are the single source of truth
 * for both client and server; anything persisted (snapshots) or broadcast over
 * the wire is composed from them.
 *
 * Note placement and editing live in shared/src/notes.ts — this file defines the
 * shapes they operate on, plus the pitch bounds they validate against.
 */

import type { Note } from './notes.js';

export interface Track {
  id: string;
  name: string;
  /** Synth voices are generated live; drum tracks play samples from a built-in kit; piano tracks are pitched and chord-capable. */
  kind: 'synth' | 'drum' | 'drumKit' | 'piano';
  voice: SynthVoice;
  /** Default/preview pitch for this track — what the editor places first, and what auditioning uses. Playback reads each note's own pitch. */
  note: number;
  /**
   * The track's notes — the ONLY source of truth for what it plays. Flat list,
   * sorted by (startStep, pitch). There is no parallel `steps`/`velocities`
   * mirror: every view and every voice is derived from this list, so nothing can
   * drift out of sync with it. See shared/src/notes.ts.
   */
  notes: Note[];
  /** Velocity applied to newly placed notes; individual notes can be edited after. */
  defaultVelocity: number;
  /** Parameter automation for this track, sampled at step resolution. */
  automation: AutomationLane[];
  /** Quantization settings for automation point placement. */
  automationSettings?: AutomationSettings;
  /**
   * The track's effects rack: an ordered list of effect instances, each one a
   * registered effect type plus its own params. Adding a new effect means
   * registering it in `shared/src/fx.ts` — no changes here or in the engine.
   * Optional so rooms saved before effects existed load unchanged.
   */
  fx?: TrackFx;
  muted: boolean;
  /** Solo overrides mute: when any track is soloed, only soloed tracks sound. */
  solo?: boolean;
  /** Optional accent color (CSS color string) used for track swatches and overview tinting. */
  color?: string;
  volume: number; // 0..1
}

/**
 * A track's effects rack. `instances` is ordered — the engine chains them in
 * array order, so the rack reads left-to-right like a hardware outboard chain.
 */
export interface TrackFx {
  instances: FxInstance[];
}

/** One effect instance on a track: which registered effect, plus its params. */
export interface FxInstance {
  /** Stable identity for React keys and drag targets. Never re-derived from position. */
  id: string;
  /** Key into the effect registry (see shared/src/fx.ts). */
  type: string;
  /** Effect-specific parameters, validated against the registered definition. */
  params: Record<string, number>;
}

let fxInstanceCounter = 0;

/** Generate an fx instance id. Same style as `createTrack`/`newNoteId`. */
export function newFxInstanceId(): string {
  fxInstanceCounter++;
  return `fx-${Date.now().toString(36)}-${fxInstanceCounter}`;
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
export type SnapResolution = 'off' | '64th' | '32nd' | '16th' | '8th' | 'quarter';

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
  /** Inclusive/exclusive range in steps for loop-region playback. */
  loopRange?: { start: number; end: number } | null;
  /** Named timeline locators for quick navigation and loop regions. */
  locators?: Array<{ id: string; name: string; position: number }>;
}

export interface Pattern {
  id: string;
  name: string;
  bars: number;
  /** Playback/rendering resolution. Always 64th-note precision. */
  stepsPerBar: number;
  /** Where notes and note edges snap. The underlying grid remains 64th-note precision. */
  snapResolution?: SnapResolution;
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

/** Room state safe to send to clients. Authentication fields remain server-only. */
export type PublicRoomState = Omit<RoomState, 'password'>;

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

// --- Pitch constants ---------------------------------------------------------
// The note model itself lives in shared/src/notes.ts. These are the bounds it
// validates against, kept here so both modules can share one definition.

/** Lowest key on a standard 88-key piano (A0). */
export const PIANO_MIN_NOTE = 21;
/** Highest key on a standard 88-key piano (C8). */
export const PIANO_MAX_NOTE = 108;
/** Cap on simultaneous notes per step (bounds concurrent voice graphs). */
export const MAX_CHORD_SIZE = 10;
/** Cap on a single note's length in steps — bounds both a dragged note and the voice count. */
export const MAX_NOTE_LEN = 64;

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

/**
 * Build the demo pattern's notes from a predicate over steps, so the starter room
 * reads as a rhythm rather than a list of literals. Ids are deterministic here —
 * these are factory defaults, not user edits, and stable ids make the seed
 * pattern diff cleanly.
 */
function demoNotes(prefix: string, totalSteps: number, pitch: number, every: (step: number) => boolean, len = 1): Note[] {
  const out: Note[] = [];
  for (let step = 0; step < totalSteps; step++) {
    if (!every(step)) continue;
    out.push({ id: `${prefix}-${step}`, pitch, startStep: step, len: Math.min(len, totalSteps - step), velocity: 0.8 });
  }
  return out;
}

export function createDefaultPattern(id = 'pattern-1'): Pattern {
  const stepsPerBar = 64;
  const bars = 2;
  const n = bars * stepsPerBar;

  return {
    id,
    name: 'Untitled Jam',
    bars,
    stepsPerBar,
    snapResolution: '64th',
    tracks: [
      {
        id: 'track-kick',
        name: 'Kick',
        kind: 'drum',
        voice: 'sub',
        note: 36,
        notes: demoNotes('kick', n, 36, (s) => s % 8 === 0),
        defaultVelocity: 0.9,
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
        notes: demoNotes('hat', n, 42, (s) => s % 2 === 1),
        defaultVelocity: 0.6,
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
        notes: demoNotes('bass', n, 33, (s) => s % 4 === 0),
        defaultVelocity: 0.8,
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
        notes: [],
        defaultVelocity: 0.5,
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
 * Create a new empty track. Used by the "Add Track" UI — the client generates the
 * full Track object and sends it via `track.add`; the server validates shape and
 * appends it. Notes start empty: placement happens in the per-track editor.
 */
export function createTrack(
  kind: 'synth' | 'drum' | 'drumKit' | 'piano',
  opts: { voice?: SynthVoice; note?: number; name?: string } = {},
): Track {
  const voice: SynthVoice = opts.voice ?? 'pluck';
  const   note = opts.note ?? (kind === 'drum' || kind === 'drumKit' ? DRUM_NOTES['hat']! : kind === 'piano' ? 60 : SYNTH_DEFAULT_NOTES[voice]);

  trackCounter++;
  return {
    id: `track-${Date.now().toString(36)}-${trackCounter}`,
    name: opts.name ?? (kind === 'drum' ? 'Drum' : kind === 'drumKit' ? 'Drum Kit' : kind === 'piano' ? 'Piano' : voice.charAt(0).toUpperCase() + voice.slice(1)),
    kind,
    voice,
    note,
    notes: [],
    defaultVelocity: 0.8,
    automation: [],
    muted: false,
    volume: 0.8,
  };
}

/** Available drum kit pieces for the "Add Track" picker. */
export const DRUM_KIT_PIECES = Object.entries(DRUM_NOTES).map(([name, note]) => ({ name, note }));