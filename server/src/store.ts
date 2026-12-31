/**
 * Persistence boundary. The room server talks to a `RoomStore` interface, so
 * swapping the in-memory implementation for Redis/Postgres/S3 later is a
 * one-file change with no protocol or handler edits.
 */

import { readFile, writeFile, unlink, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Pattern, RoomState, Snapshot, TransportState } from '@collab/shared';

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
    try {
      const data = await readFile(join(this.roomsDir, `${roomId}.json`), 'utf-8');
      return JSON.parse(data) as RoomState;
    } catch {
      return null;
    }
  }

  async saveRoom(state: RoomState): Promise<void> {
    await mkdir(this.roomsDir, { recursive: true });
    await writeFile(join(this.roomsDir, `${state.roomId}.json`), JSON.stringify(state, null, 2));
  }

  async deleteRoom(roomId: string): Promise<void> {
    try {
      await unlink(join(this.roomsDir, `${roomId}.json`));
    } catch {
      // Ignore ENOENT — file doesn't exist.
    }
  }

  async saveSnapshot(snapshot: Snapshot): Promise<void> {
    await mkdir(this.snapshotsDir, { recursive: true });
    await writeFile(join(this.snapshotsDir, `${snapshot.id}.json`), JSON.stringify(snapshot, null, 2));
  }

  async loadSnapshot(id: string): Promise<Snapshot | null> {
    try {
      const data = await readFile(join(this.snapshotsDir, `${id}.json`), 'utf-8');
      return JSON.parse(data) as Snapshot;
    } catch {
      return null;
    }
  }
}

/** Create a fresh room state for a roomId that has never been seen. */
export function freshRoom(roomId: string, pattern: Pattern, transport: TransportState): RoomState {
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
  // If already has patterns array, return as-is
  if (Array.isArray(oldState.patterns)) {
    return oldState as RoomState;
  }

  // Old format: single `pattern` field
  const pattern = oldState.pattern as Pattern;
  return {
    roomId: oldState.roomId,
    patterns: [pattern],
    songOrder: [pattern.id],
    transport: oldState.transport,
    version: oldState.version || 0,
    password: oldState.password,
  };
}