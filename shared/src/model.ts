/**
 * Core data model for a jam room. These types are the single source of truth
 * for both client and server; anything persisted (snapshots) or broadcast over
 * the wire is composed from them.
 */

/** A 16th-note grid cell. Steps are always `stepsPerBar * bars` long. */
export type StepValue = boolean;

export interface Track {
  id: string;
  name: string;
  /** Synth voices are generated live; drum tracks play samples from a built-in kit. */
  kind: 'synth' | 'drum';
  voice: SynthVoice;
  /** MIDI-ish note (0-127) used by synth voices and pitched drums. */
  note: number;
  steps: StepValue[];
  /** Per-step velocity, 0..1 — parallel array to `steps`. */
  velocities: number[];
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
  /** Swing amount 0–1 (default 0 = straight). Delays odd-numbered 16th notes for groove. */
  swing?: number;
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
  /** Per-measure swing amounts (0–1). Length should match `bars`. Undefined = use global transport.swing. */
  swingPerMeasure?: number[];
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
  kind: 'synth' | 'drum',
  opts: { voice?: SynthVoice; note?: number; name?: string; bars?: number; stepsPerBar?: number } = {},
): Track {
  const bars = opts.bars ?? 2;
  const stepsPerBar = opts.stepsPerBar ?? 16;
  const n = bars * stepsPerBar;
  const voice: SynthVoice = opts.voice ?? 'pluck';
  const note = opts.note ?? (kind === 'drum' ? DRUM_NOTES['hat']! : SYNTH_DEFAULT_NOTES[voice]);

  trackCounter++;
  return {
    id: `track-${Date.now().toString(36)}-${trackCounter}`,
    name: opts.name ?? (kind === 'drum' ? 'Drum' : voice.charAt(0).toUpperCase() + voice.slice(1)),
    kind,
    voice,
    note,
    steps: Array.from({ length: n }, () => false),
    velocities: Array.from({ length: n }, () => 0.8),
    automation: [],
    muted: false,
    volume: 0.8,
  };
}

/** Available drum kit pieces for the "Add Track" picker. */
export const DRUM_KIT_PIECES = Object.entries(DRUM_NOTES).map(([name, note]) => ({ name, note }));