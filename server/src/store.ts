/**
 * Persistence boundary. The room server talks to a `RoomStore` interface, so
 * swapping the in-memory implementation for Redis/Postgres/S3 later is a
 * one-file change with no protocol or handler edits.
 */

import { readFile, writeFile, unlink, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { normalizeTrack, normalizeTrackFx, resizePatternNotes, totalSteps } from '../../shared/src/index.js';
import type { Pattern, RoomState, Snapshot, TransportState } from '@collab/shared';

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

function validateId(id: string, kind: string): void {
  if (!SAFE_ID.test(id)) throw new Error(`Invalid ${kind} id`);
}

function isMissingFile(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
}

export interface RoomStore {
  /** Load a room's live state, or null if it doesn't exist / has expired. */
  loadRoom(roomId: string): Promise<RoomState | null>;
  /** Persist (or refresh) a room's state. */
  saveRoom(state: RoomState): Promise<void>;
  /** Delete a room (e.g. when the last user leaves). */
  deleteRoom(roomId: string): Promise<void>;

  saveSnapshot(snapshot: Snapshot): Promise<void>;
  loadSnapshot(id: string): Promise<Snapshot | null>;
}

/**
 * In-memory store — the MVP default. Rooms evaporate when the process restarts,
 * which is fine for local multi-tab jamming. Snapshots live here too so the
 * share-URL flow works end to end without a database.
 */
export class MemoryStore implements RoomStore {
  private rooms = new Map<string, RoomState>();
  private snapshots = new Map<string, Snapshot>();

  async loadRoom(roomId: string): Promise<RoomState | null> {
    return this.rooms.get(roomId) ?? null;
  }

  async saveRoom(state: RoomState): Promise<void> {
    this.rooms.set(state.roomId, state);
  }

  async deleteRoom(roomId: string): Promise<void> {
    this.rooms.delete(roomId);
  }

  async saveSnapshot(snapshot: Snapshot): Promise<void> {
    this.snapshots.set(snapshot.id, snapshot);
  }

  async loadSnapshot(id: string): Promise<Snapshot | null> {
    return this.snapshots.get(id) ?? null;
  }
}

/**
 * File-based store — persists rooms and snapshots as JSON files on disk.
 * Rooms survive server restarts and can be revisited by room code.
 */
export class FileStore implements RoomStore {
  private roomsDir: string;
  private snapshotsDir: string;

  constructor(baseDir: string) {
    this.roomsDir = join(baseDir, 'rooms');
    this.snapshotsDir = join(baseDir, 'snapshots');
  }

  async loadRoom(roomId: string): Promise<RoomState | null> {
    validateId(roomId, 'room');
    try {
      const data = await readFile(join(this.roomsDir, `${roomId}.json`), 'utf-8');
      return JSON.parse(data) as RoomState;
    } catch (error) {
      if (isMissingFile(error)) return null;
      throw error;
    }
  }

  async saveRoom(state: RoomState): Promise<void> {
    validateId(state.roomId, 'room');
    await mkdir(this.roomsDir, { recursive: true });
    await writeFile(join(this.roomsDir, `${state.roomId}.json`), JSON.stringify(state, null, 2));
  }

  async deleteRoom(roomId: string): Promise<void> {
    validateId(roomId, 'room');
    try {
      await unlink(join(this.roomsDir, `${roomId}.json`));
    } catch (error) {
      if (!isMissingFile(error)) throw error;
    }
  }

  async saveSnapshot(snapshot: Snapshot): Promise<void> {
    validateId(snapshot.id, 'snapshot');
    await mkdir(this.snapshotsDir, { recursive: true });
    await writeFile(join(this.snapshotsDir, `${snapshot.id}.json`), JSON.stringify(snapshot, null, 2));
  }

  async loadSnapshot(id: string): Promise<Snapshot | null> {
    validateId(id, 'snapshot');
    try {
      const data = await readFile(join(this.snapshotsDir, `${id}.json`), 'utf-8');
      return JSON.parse(data) as Snapshot;
    } catch (error) {
      if (isMissingFile(error)) return null;
      throw error;
    }
  }
}

/** Create a fresh room state for a roomId that has never been seen. */
export function freshRoom(roomId: string, pattern: Pattern, transport: TransportState): RoomState {
  validateId(roomId, 'room');
  return {
    roomId,
    patterns: [pattern],
    songOrder: [pattern.id],
    transport,
    version: 0,
  };
}

/** Migrate old room state (single pattern) to new structure (multiple patterns). */
export function migrateRoomState(oldState: any): RoomState {
  // If already has patterns array, normalise and return.
  if (Array.isArray(oldState.patterns)) {
    const state = oldState as RoomState;
    normalizeAllPatterns(state);
    return state;
  }

  // Old format: single `pattern` field
  const pattern = oldState.pattern as Pattern;
  const state: RoomState = {
    roomId: oldState.roomId,
    patterns: [pattern],
    songOrder: [pattern.id],
    transport: oldState.transport,
    version: oldState.version || 0,
    password: oldState.password,
  };
  normalizeAllPatterns(state);
  return state;
}

/**
 * Bring every pattern's tracks up to the current note model. Room files are wiped
 * rather than migrated field-by-field, but a file written before this change can
 * still be on disk — normalising on load means such a room loads empty-and-valid
 * instead of crashing the scheduler or showing a phantom grid.
 */
function normalizeAllPatterns(state: RoomState): void {
  for (const pattern of state.patterns) {
    const oldStepsPerBar = pattern.stepsPerBar;
    if (oldStepsPerBar !== 64) {
      const newTotalSteps = pattern.bars * 64;
      for (const track of pattern.tracks) {
        track.notes = resizePatternNotes(track.notes ?? [], oldStepsPerBar, 64, newTotalSteps);
      }
      pattern.stepsPerBar = 64;
    }
    pattern.snapResolution ??= '64th';
    const steps = totalSteps(pattern);
    for (const track of pattern.tracks) {
      normalizeTrack(track, steps);
      // Clamp effect params into range so a hand-edited or stale room file can't
      // feed the engine garbage wet/decay values.
      normalizeTrackFx(track);
    }
  }
}