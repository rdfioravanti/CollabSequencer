/**
 * The note model — the single source of truth for everything that sounds.
 *
 * A track's `notes: Note[]` is a flat list of placed notes. There is no mirror,
 * no parallel `steps[]`/`velocities[]` array, and nothing derived that can drift
 * out of sync: every view the UI draws (the read-only overview grid) and every
 * voice the engine fires is computed from this list on demand.
 *
 * The invariant that makes editing safe is **per-pitch-row exclusivity**: two
 * notes on the same pitch may never overlap in time. Different pitches may
 * overlap freely — that's a chord. Every mutator here enforces it by *claiming*
 * the row: a placement, move, or resize that would land on top of an existing
 * note at the same pitch removes the overlapped note and keeps the new one. That
 * is why "two notes on the same tile" cannot happen — it isn't something each
 * call site has to remember to prevent, it's a property of these functions.
 *
 * All mutators are pure: they take a `Note[]`, return a new sorted array, and
 * never mutate their input. Client and server both apply edits through
 * `applyNoteOp` (below), so the two sides provably cannot diverge.
 */

import { MAX_CHORD_SIZE, MAX_NOTE_LEN, PIANO_MAX_NOTE, PIANO_MIN_NOTE } from './model.js';
import { clampFxParams, getFxDef } from './fx.js';
import type { TrackFx } from './model.js';

/** One placed note. `id` is stable for the note's lifetime and never re-derived from position. */
export interface Note {
  /** Stable identity — React key, drag target, and undo handle. */
  id: string;
  /** MIDI pitch (21..108). Drum tracks use their kit piece's note here. */
  pitch: number;
  /** First step the note sounds on. `0 <= startStep < totalSteps`. */
  startStep: number;
  /** Length in steps, always >= 1 and never running past the pattern end. */
  len: number;
  /** Per-note velocity, 0..1. */
  velocity: number;
}

/** A note as supplied by a client, before it has an id or been validated. */
export type NoteInput = { id?: string; pitch: number; startStep: number; len: number; velocity: number };

let noteCounter = 0;

/** Generate a note id. Same style as `createTrack` — time-prefixed plus a counter. */
export function newNoteId(): string {
  noteCounter++;
  return `note-${Date.now().toString(36)}-${noteCounter}`;
}

/** Order notes deterministically: by start step, then pitch. The index and UI both rely on this. */
export function sortNotes(notes: Note[]): Note[] {
  return [...notes].sort((a, b) => a.startStep - b.startStep || a.pitch - b.pitch);
}

/** Clamp a note into the valid range for `totalSteps`; returns null if it degenerates away. */
export function clampNote(n: NoteInput, totalSteps: number): Note | null {
  const pitch = Math.round(Math.min(PIANO_MAX_NOTE, Math.max(PIANO_MIN_NOTE, n.pitch)));
  const startStep = Math.max(0, Math.floor(n.startStep));
  if (startStep >= totalSteps) return null;
  // Clip rather than drop: a note that hangs off the end keeps what fits.
  const len = Math.max(1, Math.min(MAX_NOTE_LEN, Math.floor(n.len), totalSteps - startStep));
  const velocity = Math.min(1, Math.max(0, n.velocity));
  return { id: n.id ?? newNoteId(), pitch, startStep, len, velocity };
}

/** Every note must satisfy this. Used by the server to reject malformed input and by tests. */
export function validateNotes(notes: Note[], totalSteps: number): string | null {
  const seen = new Set<string>();
  for (const n of notes) {
    if (!Number.isInteger(n.pitch) || n.pitch < PIANO_MIN_NOTE || n.pitch > PIANO_MAX_NOTE) return `bad pitch ${n.pitch}`;
    if (!Number.isInteger(n.len) || n.len < 1) return `bad len ${n.len}`;
    if (!(n.velocity >= 0 && n.velocity <= 1)) return `bad velocity ${n.velocity}`;
    if (!Number.isInteger(n.startStep) || n.startStep < 0 || n.startStep + n.len > totalSteps) {
      return `note at ${n.startStep}+${n.len} outside ${totalSteps}`;
    }
    if (seen.has(n.id)) return `duplicate note id ${n.id}`;
    seen.add(n.id);
  }
  for (let i = 1; i < notes.length; i++) {
    if (notes[i - 1]!.startStep > notes[i]!.startStep) return 'not sorted';
  }
  return null;
}

/**
 * Find pairs of same-pitch notes whose spans intersect. Should always be empty —
 * the mutators claim rows so this can't happen, and the server asserts it as a
 * backstop so any future bug becomes a loud rejection instead of silent corruption.
 */
export function findPitchOverlaps(notes: Note[]): [Note, Note][] {
  const out: [Note, Note][] = [];
  const byPitch = new Map<number, Note[]>();
  for (const n of notes) {
    const list = byPitch.get(n.pitch);
    if (list) list.push(n);
    else byPitch.set(n.pitch, [n]);
  }
  for (const list of byPitch.values()) {
    if (list.length < 2) continue;
    const sorted = [...list].sort((a, b) => a.startStep - b.startStep);
    for (let i = 1; i < sorted.length; i++) {
      const prev = sorted[i - 1]!;
      const cur = sorted[i]!;
      if (prev.startStep + prev.len > cur.startStep) out.push([prev, cur]);
    }
  }
  return out;
}

/** Half-open span test: does `[aStart, aEnd)` intersect `[bStart, bEnd)`? */
function spansIntersect(aStart: number, aLen: number, bStart: number, bLen: number): boolean {
  return aStart < bStart + bLen && bStart < aStart + aLen;
}

/**
 * Notes on `pitch` whose span collides with the incoming one. These are the notes
 * the new note claims — i.e. removes.
 */
function overlappingAt(notes: Note[], pitch: number, startStep: number, len: number): Note[] {
  return notes.filter((n) => n.pitch === pitch && spansIntersect(startStep, len, n.startStep, n.len));
}

/**
 * Place a note, claiming its pitch row.
 *
 * `totalSteps` bounds the result: a note is clipped to fit before the pattern end,
 * and one that starts past the end is dropped rather than stored out of range.
 * That bound has to be explicit — without it a dragged note can leave the pattern
 * and then overlap everything it passes over.
 *
 * Id reuse is deliberate and matters for dragging: when exactly one existing note
 * is absorbed by the placement and the caller supplied no id, the new note takes
 * the victim's id. That keeps React keys stable across a mid-drag absorption, so
 * the block being dragged never re-keys and stays attached to its pointer — the
 * bug that used to make the resize preview detach from the cursor. When several
 * notes are absorbed the newcomer gets a fresh id instead, so no two notes ever
 * end up sharing one.
 */
export function placeNote(notes: Note[], input: NoteInput, totalSteps: number): Note[] {
  const placed = clampNote(input, totalSteps);
  if (!placed) return notes;

  const victims = overlappingAt(notes, placed.pitch, placed.startStep, placed.len);
  const reuseId = !input.id && victims.length === 1 ? victims[0]!.id : input.id ?? newNoteId();
  const note: Note = { ...placed, id: reuseId };

  const kept = notes.filter((n) => !(n.pitch === placed.pitch && spansIntersect(placed.startStep, placed.len, n.startStep, n.len)));
  return sortNotes([...kept, note]);
}

/** Place several notes at once (a chord). Capped at MAX_CHORD_SIZE to bound concurrent voices. */
export function placeChord(notes: Note[], inputs: NoteInput[], totalSteps: number): Note[] {
  const batch = inputs.slice(0, MAX_CHORD_SIZE);
  if (batch.length === 0) return notes;
  // Apply sequentially so later notes in the chord claim against earlier ones too.
  return batch.reduce<Note[]>((acc, input) => placeNote(acc, input, totalSteps), notes);
}

/** Move a note to a new start step, preserving its length and id. Claims the destination row. */
export function moveNote(notes: Note[], id: string, startStep: number, totalSteps: number): Note[] {
  const target = notes.find((n) => n.id === id);
  if (!target) return notes;
  // Remove first so the note doesn't claim against itself, then place with its own id.
  const without = notes.filter((n) => n.id !== id);
  return placeNote(without, { id: target.id, pitch: target.pitch, startStep, len: target.len, velocity: target.velocity }, totalSteps);
}

/** Resize a note's length in place, keeping its start step and id. Claims the extended row. */
export function resizeNote(notes: Note[], id: string, len: number, totalSteps: number): Note[] {
  const target = notes.find((n) => n.id === id);
  if (!target) return notes;
  const without = notes.filter((n) => n.id !== id);
  return placeNote(without, { id: target.id, pitch: target.pitch, startStep: target.startStep, len, velocity: target.velocity }, totalSteps);
}

/** Remove a note by id. */
export function deleteNote(notes: Note[], id: string): Note[] {
  return notes.filter((n) => n.id !== id);
}

/** Change one note's velocity. Never collides — length and pitch are unchanged. */
export function setNoteVelocity(notes: Note[], id: string, velocity: number): Note[] {
  const v = Math.min(1, Math.max(0, velocity));
  return notes.map((n) => (n.id === id ? { ...n, velocity: v } : n));
}

/**
 * Replace the whole list (paste, undo). The incoming list is taken as authoritative
 * but still brought into range and de-overlapped, so a stale or hand-built payload
 * cannot reintroduce the corruption this model exists to prevent. Ids are preserved:
 * undo replays a `replace` with the previous notes, and minting fresh ids there
 * would orphan anything still keyed on the old ones.
 */
export function replaceNotes(_notes: Note[], next: Note[], totalSteps: number): Note[] {
  const cleaned: Note[] = [];
  for (const n of next) {
    const clamped = clampNote(n, totalSteps);
    if (clamped) cleaned.push(clamped);
  }
  return resolveAll(cleaned, totalSteps);
}

/**
 * Apply one wire op to a note list. This is the single entry point both the
 * server and every client use, which is what makes them unable to diverge.
 */
export function applyNoteOp(notes: Note[], mut: import('./protocol.js').NoteOp, totalSteps: number): Note[] {
  switch (mut.op) {
    case 'place':
      return placeNote(notes, mut.note, totalSteps);
    case 'move':
      return moveNote(notes, mut.id, mut.startStep, totalSteps);
    case 'resize':
      return resizeNote(notes, mut.id, mut.len, totalSteps);
    case 'delete':
      return deleteNote(notes, mut.id);
    case 'velocity':
      return setNoteVelocity(notes, mut.id, mut.velocity);
    case 'replace':
      return replaceNotes(notes, mut.notes, totalSteps);
  }
}

// ---------------------------------------------------------------------------
// Derived views
// ---------------------------------------------------------------------------

/**
 * Per-track lookup table: which notes start at each step.
 *
 * The audio scheduler asks "what starts here?" once per grid step inside a
 * lookahead loop, so that question has to be O(1) — scanning the whole note list
 * per step would be O(notes x steps). Building this costs O(n + steps) and is
 * rebuilt only when the pattern changes, not per tick.
 */
export interface NoteIndex {
  /** Notes starting at each step, indexed by step. Buckets past the end are empty. */
  startsAt: Note[][];
  /** Fast id lookup for drag/velocity edits. */
  byId: Map<string, Note>;
  totalSteps: number;
}

/** Build a track's note index. O(n + steps). */
export function buildNoteIndex(notes: Note[], totalSteps: number): NoteIndex {
  const startsAt: Note[][] = Array.from({ length: Math.max(0, totalSteps) }, () => []);
  const byId = new Map<string, Note>();
  for (const n of notes) {
    byId.set(n.id, n);
    // A note that somehow starts past the end is unreachable but must not throw.
    if (n.startStep >= 0 && n.startStep < startsAt.length) startsAt[n.startStep]!.push(n);
  }
  return { startsAt, byId, totalSteps };
}

/** Notes starting exactly at `step`. O(1). */
export function notesStartingAt(idx: NoteIndex, step: number): Note[] {
  if (step < 0 || step >= idx.startsAt.length) return [];
  return idx.startsAt[step]!;
}

/**
 * Which steps are covered by at least one note — the read-only overview grid's
 * data source, and the "is this pattern non-empty" check.
 *
 * Uses a difference array so it stays O(n + steps) rather than marking every step
 * each note covers (a 64-step note would otherwise cost 64 writes).
 */
export function litSteps(notes: Note[], totalSteps: number): Uint8Array {
  const len = Math.max(0, totalSteps);
  // Delta array, not flags: several notes can start AND end on the same step, so
  // a per-index "starts/ends here" marker would overwrite its neighbours and lose
  // coverage. Summing deltas handles any number of overlaps at one boundary.
  const delta = new Int32Array(len + 1);
  for (const n of notes) {
    const start = Math.max(0, n.startStep);
    const end = Math.min(len, n.startStep + n.len);
    if (start >= end) continue;
    delta[start]!++;
    if (end < len) delta[end]!--;
  }
  const out = new Uint8Array(len);
  let running = 0;
  for (let i = 0; i < len; i++) {
    running += delta[i]!;
    out[i] = running > 0 ? 1 : 0;
  }
  return out;
}

/** The note at an exact pitch/step, if any. Used for hit-testing in editors. */
export function noteAt(notes: Note[], pitch: number, step: number): Note | undefined {
  return notes.find((n) => n.pitch === pitch && step >= n.startStep && step < n.startStep + n.len);
}

/** Whether any note exists — replaces the old `track.steps.some(s => s)` checks. */
export function hasNotes(notes: Note[]): boolean {
  return notes.length > 0;
}

// ---------------------------------------------------------------------------
// Pattern-level transforms
// ---------------------------------------------------------------------------

/**
 * Rescale a track's notes when the pattern's bar count or grid resolution changes.
 *
 * This owns all three cases that used to be duplicated between the server and an
 * optimistic client copy — upsample (finer grid: stretch), downsample (coarser
 * grid: merge onto it), and bars-only (recompute length, clip overhang). Keeping
 * one implementation is what stops peers from seeing different patterns.
 */
export function resizePatternNotes(
  notes: Note[],
  oldStepsPerBar: number,
  newStepsPerBar: number,
  newTotalSteps: number,
): Note[] {
  // `scale` is how much finer (or coarser) the new grid is per bar. Going 16 -> 32
  // gives 2 and every span doubles; going 32 -> 16 gives 0.5 and every span halves.
  // Each branch below multiplies by it, so there is no reciprocal to get backwards —
  // dividing by a sub-1 scale would silently double the note instead of halving it.
  const scale = newStepsPerBar / oldStepsPerBar;

  if (scale === 1) {
    // Bars-only change: positions are unchanged, only the end moved. Clip overhang.
    return sortNotes(
      notes
        .map((n) => {
          if (n.startStep >= newTotalSteps) return null;
          const len = Math.min(n.len, newTotalSteps - n.startStep);
          return len < 1 ? null : { ...n, len };
        })
        .filter((n): n is Note => n !== null),
    );
  }

  if (scale > 1) {
    // Finer grid: scale start and length up so musical spans are preserved. Scaling
    // can push a note past the new end; clip rather than drop it, since the note's
    // onset is still inside the pattern.
    const scaled = notes
      .map((n) => ({
        ...n,
        startStep: Math.min(newTotalSteps - 1, Math.round(n.startStep * scale)),
        len: Math.max(1, Math.min(MAX_NOTE_LEN, Math.round(n.len * scale))),
      }))
      .filter((n) => n.startStep >= 0 && n.startStep < newTotalSteps);
    return resolveAll(scaled, newTotalSteps);
  }

  // Coarser grid: quantise both endpoints onto it. Deriving the span from where the
  // note actually lands (rather than scaling its length independently) keeps position
  // and duration consistent with each other. Notes landing on the same coarse step, or
  // whose spans now reach into each other, are resolved by the normal claiming
  // mutators rather than a second merge implementation that could drift from placeNote.
  const quantised = notes
    .map((n) => {
      const startStep = Math.floor(n.startStep * scale);
      const endStep = Math.ceil((n.startStep + n.len) * scale);
      return { ...n, startStep, len: Math.max(1, endStep - startStep) };
    })
    .filter((n) => n.startStep >= 0 && n.startStep < newTotalSteps)
    // Longest spans placed last so they win the claim; otherwise a short note landing
    // on top of a long one would truncate it.
    .sort((a, b) => a.len - b.len);
  return resolveAll(quantised, newTotalSteps);
}

/**
 * Place a list of notes in order, each claiming its pitch row. This is how every
 * branch of `resizePatternNotes` produces a collision-free result without carrying
 * its own merge logic. Ids are preserved where possible — a resolution change should
 * not orphan the notes an undo stack or a React list is still holding.
 */
function resolveAll(inputs: Note[], totalSteps: number): Note[] {
  return inputs.reduce<Note[]>((acc, n) => placeNote(acc, n, totalSteps), []);
}

/**
 * Fill in anything a track is missing and bring its notes back into range. Called
 * on load, after snapshot restore, and whenever a pattern is created — so no code
 * path has to remember to do it.
 */
export function normalizeTrack(track: { notes?: Note[]; defaultVelocity?: number; solo?: boolean; color?: string }, totalSteps: number): void {
  if (!Array.isArray(track.notes)) track.notes = [];
  if (typeof track.defaultVelocity !== 'number') track.defaultVelocity = 0.8;
  if (typeof track.solo !== 'boolean') track.solo = false;

  // Detect old format: StepNote[][] (nested arrays) from before the flat model change.
  // Old rooms were wiped per the redesign decision, but a file written before the wipe
  // can still be on disk. Convert rather than corrupt: each nested array is one step's
  // notes, and we flatten them into proper Note objects with startStep = index.
  if (track.notes.length > 0 && Array.isArray(track.notes[0])) {
    const flat: Note[] = [];
    for (let step = 0; step < track.notes.length; step++) {
      const stepNotes = track.notes[step];
      if (!Array.isArray(stepNotes)) continue;
      for (const sn of stepNotes) {
        // Old StepNote shape: { note: number, velocity: number }
        if (sn && typeof sn === 'object' && 'note' in sn) {
          const clamped = clampNote({
            pitch: (sn as { note: number }).note,
            startStep: step,
            len: 1,
            velocity: (sn as { velocity: number }).velocity ?? 0.8,
          }, totalSteps);
          if (clamped) flat.push(clamped);
        }
      }
    }
    track.notes = flat;
  }

  const cleaned: Note[] = [];
  for (const n of track.notes) {
    // Skip entries that aren't proper note objects (defensive against malformed data).
    if (!n || typeof n !== 'object' || !('pitch' in n) || !('startStep' in n)) continue;
    const clamped = clampNote(n, totalSteps);
    if (clamped) cleaned.push(clamped);
  }
  // De-duplicate ids defensively: a malformed payload could repeat one.
  const seen = new Set<string>();
  const unique: Note[] = [];
  for (const n of cleaned) {
    if (seen.has(n.id)) unique.push({ ...n, id: newNoteId() });
    else {
      seen.add(n.id);
      unique.push(n);
    }
  }
  track.notes = sortNotes(unique);
}

/** Cap on effect instances per track — bounds the audio graph a malformed payload can build. */
export const MAX_FX_PER_TRACK = 8;

/**
 * Bring a track's effects rack into a valid state: drop instances whose type is
 * no longer registered (an effect removed from the registry), clamp params into
 * range, and cap the rack size. Called on load, snapshot restore, and track add —
 * same guarantee as `normalizeTrack`: no code path has to remember to do it.
 */
export function normalizeTrackFx(track: { fx?: TrackFx }): void {
  if (!track.fx || !Array.isArray(track.fx.instances)) return;
  const cleaned = track.fx.instances
    .filter((inst) => inst && typeof inst === 'object' && typeof inst.id === 'string' && getFxDef(inst.type))
    .slice(0, MAX_FX_PER_TRACK)
    .map((inst) => ({ id: inst.id, type: inst.type, params: clampFxParams(inst.type, inst.params) }));
  // De-duplicate ids defensively, same as notes.
  const seen = new Set<string>();
  for (const inst of cleaned) {
    if (seen.has(inst.id)) inst.id = `${inst.id}-${newNoteId()}`;
    seen.add(inst.id);
  }
  track.fx.instances = cleaned;
}