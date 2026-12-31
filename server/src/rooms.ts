/**
 * Room manager: owns live room state, presence rosters, and the broadcast fan-out.
 *
 * Concurrency model (MVP): last-write-wins per mutation, with a monotonic
 * `version` counter so clients can detect missed updates and resync. This is
 * deliberate — CRDT/OT is overkill for step toggles and automation drags, and
 * LWW keeps the server trivial. The trade-off is called out in the README:
 * two users dragging the same automation lane at the same instant will see
 * flicker as each write lands; the version counter at least makes the final
 * state deterministic (last broadcast wins everywhere).
 */

import { randomUUID } from 'node:crypto';
import * as bcrypt from 'bcrypt';
import { migrateRoomState } from './store.js';
import { applyStepNotes, applyStepNotesBatch, getCurrentPattern, MAX_CHORD_SIZE, MAX_NOTE_LEN, mergeNotes, noteLen, resampleNotes, resizeNotes, PIANO_MAX_NOTE, PIANO_MIN_NOTE } from '../../shared/src/model.js';
import type { StepNote } from '../../shared/src/model.js';
import type {
  ChatMessage,
  ClientMessage,
  Pattern,
  PresenceUser,
  RoomState,
  ServerMessage,
  Snapshot,
  TransportState,
} from '@collab/shared';
import { createDefaultPattern, createDefaultTransport } from '@collab/shared';
import type { RoomStore } from './store.js';
import { freshRoom } from './store.js';

export interface ClientConn {
  id: string; // connection id (per-socket, not per-user — a user may open two tabs)
  send(msg: ServerMessage): void;
}

interface Room {
  state: RoomState;
  /** connId -> presence user */
  members: Map<string, PresenceUser>;
}

const USER_COLORS = ['#f472b6', '#60a5fa', '#34d399', '#fbbf24', '#a78bfa', '#fb923c', '#22d3ee'];

/** Resize an array to `len`, padding with `fill` or truncating. */
function resizeArray<T>(arr: T[], len: number, fill: T): T[] {
  if (arr.length === len) return arr;
  if (arr.length < len) return [...arr, ...Array.from({ length: len - arr.length }, () => fill)];
  return arr.slice(0, len);
}

export class RoomManager {
  private rooms = new Map<string, Room>();
  private saveTimers = new Map<string, NodeJS.Timeout>();

  constructor(private store: RoomStore) {}

  /** Schedule a debounced save for a room (500ms delay). */
  private scheduleSave(roomId: string): void {
    const existing = this.saveTimers.get(roomId);
    if (existing) clearTimeout(existing);

    const timer = setTimeout(() => {
      const room = this.rooms.get(roomId);
      if (room) {
        void this.store.saveRoom(room.state);
      }
      this.saveTimers.delete(roomId);
    }, 500);

    this.saveTimers.set(roomId, timer);
  }

  /** Cancel any pending save for a room and do an immediate save. */
  private async flushSave(roomId: string): Promise<void> {
    const timer = this.saveTimers.get(roomId);
    if (timer) {
      clearTimeout(timer);
      this.saveTimers.delete(roomId);
    }
    const room = this.rooms.get(roomId);
    if (room) {
      await this.store.saveRoom(room.state);
    }
  }

  /**
   * Register a connection into a room. Returns the presence user assigned to
   * it, or null if the join was rejected (e.g. bad payload).
   */
  async join(conn: ClientConn, roomId: string, user: { id: string; name: string }, password?: string): Promise<PresenceUser | null> {
    if (!roomId || !user?.id) return null;

    let room = this.rooms.get(roomId);
    if (!room) {
      const persisted = await this.store.loadRoom(roomId);
      let state: RoomState;

      if (persisted) {
        // Migrate old format to new structure if needed
        state = migrateRoomState(persisted);
        // Never restore "playing" from a stale room — peers must hit play together.
        state.transport.playing = false;
      } else {
        const pattern: Pattern = createDefaultPattern();
        const transport: TransportState = createDefaultTransport();
        transport.playing = false;
        state = freshRoom(roomId, pattern, transport);
      }

      room = { state, members: new Map() };
      this.rooms.set(roomId, room);
    }

    // Password validation: if room has password set, require correct one
    if (room.state.password) {
      if (!password) {
        this.error(conn, 'password_required', 'This room requires a password');
        return null;
      }
      const valid = bcrypt.compareSync(password, room.state.password);
      if (!valid) {
        this.error(conn, 'invalid_password', 'Incorrect password');
        return null;
      }
    }

    const presence: PresenceUser = {
      id: user.id,
      name: user.name || 'anon',
      color: USER_COLORS[room.members.size % USER_COLORS.length]!,
    };
    room.members.set(conn.id, presence);

    // Full sync to the joining client, roster update to everyone else.
    conn.send({ type: 'room.sync', payload: { room: room.state, users: this.roster(room) } });
    this.broadcast(roomId, {
      type: 'presence.update',
      payload: { users: this.roster(room) },
    }, conn.id);

    return presence;
  }

  leave(connId: string): string | null {
    for (const [roomId, room] of this.rooms) {
      if (room.members.has(connId)) {
        room.members.delete(connId);
        this.broadcast(roomId, { type: 'presence.update', payload: { users: this.roster(room) } });
        if (room.members.size === 0) {
          // Flush any pending save, then remove from memory. The file persists on disk.
          void this.flushSave(roomId).then(() => {
            this.rooms.delete(roomId);
          });
        }
        return roomId;
      }
    }
    return null;
  }

  /** Apply a client command to room state and broadcast the resulting event. */
  async handle(conn: ClientConn, msg: ClientMessage): Promise<void> {
    const roomId = this.roomIdFor(conn.id);
    if (!roomId) return;
    const room = this.rooms.get(roomId)!;
    const by = room.members.get(conn.id)?.id ?? conn.id;

    switch (msg.type) {
      case 'room.password': {
        // Only allow the first user (room creator) to set/change password
        const members = [...room.members.values()];
        if (members.length === 0 || members[0]!.id !== by) {
          return this.error(conn, 'not_creator', 'Only the room creator can set the password');
        }

        if (msg.payload.password === null) {
          // Remove password
          delete room.state.password;
        } else {
          // Hash and store new password
          room.state.password = bcrypt.hashSync(msg.payload.password, 10);
        }

        room.state.version++;
        this.scheduleSave(roomId);
        // Broadcast updated state to all members (including password status)
        this.broadcast(roomId, { type: 'room.state', payload: { room: structuredClone(room.state), version: room.state.version } });
        break;
      }

      case 'step.toggle': {
        const pattern = getCurrentPattern(room.state);
        const track = pattern.tracks.find((t) => t.id === msg.payload.trackId);
        if (!track) return this.error(conn, 'unknown_track', `No track ${msg.payload.trackId}`);
        const idx = msg.payload.step;
        if (idx < 0 || idx >= track.steps.length) return this.error(conn, 'bad_step', 'Step out of range');
        track.steps[idx] = msg.payload.on ?? !track.steps[idx];
        room.state.version++;
        this.scheduleSave(roomId);
        this.broadcast(roomId, {
          type: 'step.toggle',
          payload: { ...msg.payload, version: room.state.version, by },
        });
        break;
      }

      case 'velocity.set': {
        const pattern = getCurrentPattern(room.state);
        const track = pattern.tracks.find((t) => t.id === msg.payload.trackId);
        if (!track) return this.error(conn, 'unknown_track', `No track ${msg.payload.trackId}`);
        const idx = msg.payload.step;
        if (idx < 0 || idx >= track.velocities.length) return this.error(conn, 'bad_step', 'Step out of range');
        track.velocities[idx] = Math.min(1, Math.max(0, msg.payload.velocity));
        room.state.version++;
        this.scheduleSave(roomId);
        this.broadcast(roomId, {
          type: 'velocity.set',
          payload: { ...msg.payload, version: room.state.version, by },
        });
        break;
      }

      case 'note.set': {
        const pattern = getCurrentPattern(room.state);
        const track = pattern.tracks.find((t) => t.id === msg.payload.trackId);
        if (!track) return this.error(conn, 'unknown_track', `No track ${msg.payload.trackId}`);
        if (track.kind !== 'piano') return this.error(conn, 'bad_track_kind', `Track ${track.id} is not a piano track`);
        const idx = msg.payload.step;
        if (idx < 0 || idx >= track.steps.length) return this.error(conn, 'bad_step', 'Step out of range');
        const notes = msg.payload.notes;
        if (!Array.isArray(notes)) return this.error(conn, 'bad_notes', 'Notes must be an array');
        if (notes.length > MAX_CHORD_SIZE) return this.error(conn, 'chord_too_large', `Chord exceeds ${MAX_CHORD_SIZE} notes`);
        for (const n of notes) {
          if (!Number.isInteger(n.note) || n.note < PIANO_MIN_NOTE || n.note > PIANO_MAX_NOTE) {
            return this.error(conn, 'bad_note', `Note ${n.note} out of piano range`);
          }
          // Absent len = a single step (notes saved before durations existed).
          if (n.len === undefined) n.len = 1;
          else if (!Number.isInteger(n.len) || n.len < 1 || n.len > MAX_NOTE_LEN) {
            return this.error(conn, 'bad_note_len', `Note length ${n.len} out of range`);
          }
          // Reject rather than clamp: a note hanging off the end would leave the
          // mirror lit past the last step.
          if (idx + n.len > track.steps.length) {
            return this.error(conn, 'bad_note_len', 'Note extends past the pattern');
          }
          n.velocity = Math.min(1, Math.max(0, n.velocity));
        }
        applyStepNotes(track, idx, notes);
        room.state.version++;
        this.scheduleSave(roomId);
        this.broadcast(roomId, {
          type: 'note.set',
          payload: { ...msg.payload, version: room.state.version, by },
        });
        break;
      }

      case 'note.set.batch': {
        const pattern = getCurrentPattern(room.state);
        const track = pattern.tracks.find((t) => t.id === msg.payload.trackId);
        if (!track) return this.error(conn, 'unknown_track', `No track ${msg.payload.trackId}`);
        if (track.kind !== 'piano') return this.error(conn, 'bad_track_kind', `Track ${track.id} is not a piano track`);
        const changes = msg.payload.changes;
        if (!Array.isArray(changes) || changes.length === 0) return this.error(conn, 'bad_notes', 'Changes must be a non-empty array');
        for (const c of changes) {
          if (!Number.isInteger(c.step) || c.step < 0 || c.step >= track.steps.length) {
            return this.error(conn, 'bad_step', 'Step out of range');
          }
          if (!Array.isArray(c.notes)) return this.error(conn, 'bad_notes', 'Notes must be an array');
          if (c.notes.length > MAX_CHORD_SIZE) return this.error(conn, 'chord_too_large', `Chord exceeds ${MAX_CHORD_SIZE} notes`);
          for (const n of c.notes) {
            if (!Number.isInteger(n.note) || n.note < PIANO_MIN_NOTE || n.note > PIANO_MAX_NOTE) {
              return this.error(conn, 'bad_note', `Note ${n.note} out of piano range`);
            }
            if (n.len === undefined) n.len = 1;
            else if (!Number.isInteger(n.len) || n.len < 1 || n.len > MAX_NOTE_LEN) {
              return this.error(conn, 'bad_note_len', `Note length ${n.len} out of range`);
            }
            if (c.step + n.len > track.steps.length) {
              return this.error(conn, 'bad_note_len', 'Note extends past the pattern');
            }
            n.velocity = Math.min(1, Math.max(0, n.velocity));
          }
        }
        applyStepNotesBatch(track, changes);
        room.state.version++;
        this.scheduleSave(roomId);
        this.broadcast(roomId, {
          type: 'note.set.batch',
          payload: { ...msg.payload, version: room.state.version, by },
        });
        break;
      }

      case 'automation.set': {
        const pattern = getCurrentPattern(room.state);
        const track = pattern.tracks.find((t) => t.id === msg.payload.trackId);
        if (!track) return this.error(conn, 'unknown_track', `No track ${msg.payload.trackId}`);
        const lane = msg.payload.lane;
        const existing = track.automation.findIndex((l) => l.param === lane.param);
        if (existing >= 0) track.automation[existing] = lane;
        else track.automation.push(lane);
        room.state.version++;
        this.scheduleSave(roomId);
        this.broadcast(roomId, {
          type: 'automation.set',
          payload: { trackId: msg.payload.trackId, lane, version: room.state.version, by },
        });
        break;
      }

      case 'transport.update': {
        const t = room.state.transport;
        if (msg.payload.playing !== undefined) t.playing = msg.payload.playing;
        if (msg.payload.bpm !== undefined) t.bpm = Math.min(240, Math.max(40, msg.payload.bpm));
        if (msg.payload.position !== undefined) {
          t.position = msg.payload.position;
          t.anchoredAt = Date.now(); // re-anchor so peers resync their clocks
        }
        if (msg.payload.mode !== undefined) t.mode = msg.payload.mode;
        if (msg.payload.currentPatternIndex !== undefined) t.currentPatternIndex = msg.payload.currentPatternIndex;
        room.state.version++;
        this.scheduleSave(roomId);
        this.broadcast(roomId, { type: 'transport.update', payload: { transport: { ...t }, version: room.state.version, by } });
        break;
      }

      case 'track.meta': {
        const pattern = getCurrentPattern(room.state);
        const track = pattern.tracks.find((t) => t.id === msg.payload.trackId);
        if (!track) return this.error(conn, 'unknown_track', `No track ${msg.payload.trackId}`);
        if (msg.payload.muted !== undefined) track.muted = msg.payload.muted;
        if (msg.payload.volume !== undefined) track.volume = Math.min(1, Math.max(0, msg.payload.volume));
        if (msg.payload.name !== undefined) track.name = msg.payload.name;
        room.state.version++;
        this.scheduleSave(roomId);
        this.broadcast(roomId, { type: 'track.meta', payload: { ...msg.payload, version: room.state.version, by } });
        break;
      }

      case 'track.add': {
        const track = msg.payload.track;
        // Basic shape validation — reject malformed tracks from buggy/malicious clients.
        if (!track || typeof track.id !== 'string' || !Array.isArray(track.steps) || !Array.isArray(track.velocities)) {
          return this.error(conn, 'bad_track', 'Invalid track payload');
        }
        // Resize steps to match current pattern length (client may have sent a different size).
        const pattern = getCurrentPattern(room.state);
        const expectedSteps = pattern.bars * pattern.stepsPerBar;
        if (track.steps.length !== expectedSteps) {
          track.steps = resizeArray(track.steps, expectedSteps, false);
          track.velocities = resizeArray(track.velocities, expectedSteps, 0.8);
        }
        // Pitched tracks: initialize/resize the notes array alongside steps.
        if (track.kind === 'piano') {
          track.notes = resizeArray(track.notes ?? [], expectedSteps, []);
        }
        // Avoid id collisions.
        if (pattern.tracks.some((t) => t.id === track.id)) {
          return this.error(conn, 'duplicate_track', `Track ${track.id} already exists`);
        }
        pattern.tracks.push(track);
        room.state.version++;
        this.scheduleSave(roomId);
        this.broadcast(roomId, { type: 'track.added', payload: { track, version: room.state.version, by } });
        break;
      }

      case 'track.remove': {
        const pattern = getCurrentPattern(room.state);
        const idx = pattern.tracks.findIndex((t) => t.id === msg.payload.trackId);
        if (idx < 0) return this.error(conn, 'unknown_track', `No track ${msg.payload.trackId}`);
        pattern.tracks.splice(idx, 1);
        room.state.version++;
        this.scheduleSave(roomId);
        this.broadcast(roomId, { type: 'track.removed', payload: { trackId: msg.payload.trackId, version: room.state.version, by } });
        break;
      }

      case 'pattern.resize': {
        const pattern = getCurrentPattern(room.state);
        const bars = Math.min(16, Math.max(1, Math.round(msg.payload.bars)));
        // Grid resolution may change at the same time (16 ↔ 32 steps per bar).
        const requestedRes = msg.payload.stepsPerBar;
        const stepsPerBar = requestedRes === 32 || requestedRes === 16 ? requestedRes : pattern.stepsPerBar;
        if (bars === pattern.bars && stepsPerBar === pattern.stepsPerBar) break;

        const oldStepsPerBar = pattern.stepsPerBar;
        pattern.bars = bars;
        pattern.stepsPerBar = stepsPerBar;
        const newLen = bars * stepsPerBar;
        for (const track of pattern.tracks) {
          const prevLen = track.steps.length;
          if (stepsPerBar !== oldStepsPerBar && stepsPerBar > oldStepsPerBar) {
            // Upsample: insert empty steps between existing ones so placements
            // land on the same musical positions. Note lengths stretch by the
            // same ratio, so a held note keeps covering the same span.
            const ratio = stepsPerBar / oldStepsPerBar;
            const newSteps: boolean[] = [];
            const newVels: number[] = [];
            const newNotes: StepNote[][] = [];
            for (let i = 0; i < prevLen; i++) {
              newSteps.push(track.steps[i]!);
              newVels.push(track.velocities[i] ?? 0.8);
              newNotes.push(resampleNotes(track.notes?.[i] ?? [], ratio));
              for (let j = 1; j < ratio; j++) {
                newSteps.push(false);
                newVels.push(0.8);
                newNotes.push([]);
              }
            }
            track.steps = resizeArray(newSteps, newLen, false);
            track.velocities = resizeArray(newVels, newLen, 0.8);
            if (track.kind === 'piano') {
              track.notes = resizeNotes(newNotes, newLen);
            }
          } else if (stepsPerBar !== oldStepsPerBar) {
            // Downsample: a new step is active if any source step in its range was.
            const ratio = oldStepsPerBar / stepsPerBar;
            const newSteps: boolean[] = [];
            const newVels: number[] = [];
            const newNotes: StepNote[][] = [];
            for (let i = 0; i < newLen; i++) {
              let isActive = false;
              let totalVel = 0;
              let count = 0;
              const source: StepNote[][] = [];
              for (let j = i * ratio; j < Math.min((i + 1) * ratio, prevLen); j++) {
                if (track.steps[j]) isActive = true;
                totalVel += track.velocities[j] ?? 0.8;
                count++;
                source.push(track.notes?.[j] ?? []);
              }
              newSteps.push(isActive);
              newVels.push(count > 0 ? totalVel / count : 0.8);
              // Coarser steps are longer, so lengths shrink to match the grid.
              newNotes.push(mergeNotes(source).map((n) => ({ ...n, len: Math.max(1, Math.round(noteLen(n) / ratio)) })));
            }
            track.steps = newSteps;
            track.velocities = newVels;
            if (track.kind === 'piano') {
              track.notes = resizeNotes(newNotes, newLen);
            }
          } else {
            // Bars-only change: truncate or pad, clipping notes that hang off the end.
            track.steps = resizeArray(track.steps, newLen, false);
            track.velocities = resizeArray(track.velocities, newLen, 0.8);
            if (track.kind === 'piano') {
              track.notes = resizeNotes(track.notes ?? [], newLen);
            }
          }
          // Clamp automation points to the new length.
          for (const lane of track.automation) {
            lane.points = lane.points.filter((p) => p.step < newLen);
          }
        }
        room.state.version++;
        this.scheduleSave(roomId);
        this.broadcast(roomId, { type: 'pattern.resized', payload: { pattern: structuredClone(pattern), version: room.state.version, by } });
        break;
      }

      case 'pattern.reordered': {
        if (!Array.isArray(msg.payload.tracks)) return;
        const pattern = getCurrentPattern(room.state);
        pattern.tracks = msg.payload.tracks;
        room.state.version++;
        this.scheduleSave(roomId);
        this.broadcast(roomId, { type: 'pattern.reordered', payload: { tracks: structuredClone(pattern.tracks), version: room.state.version, by } });
        break;
      }

      case 'pattern.add': {
        const pattern = msg.payload.pattern;
        if (!pattern || typeof pattern.id !== 'string' || !Array.isArray(pattern.tracks)) {
          return this.error(conn, 'bad_pattern', 'Invalid pattern payload');
        }
        // Avoid id collisions.
        if (room.state.patterns.some((p) => p.id === pattern.id)) {
          return this.error(conn, 'duplicate_pattern', `Pattern ${pattern.id} already exists`);
        }
        room.state.patterns.push(pattern);
        room.state.songOrder.push(pattern.id);
        room.state.version++;
        this.scheduleSave(roomId);
        this.broadcast(roomId, { type: 'room.state', payload: { room: structuredClone(room.state), version: room.state.version } });
        break;
      }

      case 'pattern.remove': {
        const patternId = msg.payload.patternId;
        const idx = room.state.patterns.findIndex((p) => p.id === patternId);
        if (idx < 0) return this.error(conn, 'unknown_pattern', `No pattern ${patternId}`);
        // Can't remove the last pattern.
        if (room.state.patterns.length <= 1) {
          return this.error(conn, 'cannot_remove_last', 'Cannot remove the only pattern');
        }
        room.state.patterns.splice(idx, 1);
        // Remove from song order as well.
        const songIdx = room.state.songOrder.indexOf(patternId);
        if (songIdx >= 0) room.state.songOrder.splice(songIdx, 1);
        room.state.version++;
        this.scheduleSave(roomId);
        this.broadcast(roomId, { type: 'room.state', payload: { room: structuredClone(room.state), version: room.state.version } });
        break;
      }

      case 'song.reorder': {
        if (!Array.isArray(msg.payload.songOrder)) return;
        // Validate that all IDs in songOrder exist.
        const validIds = new Set(room.state.patterns.map((p) => p.id));
        for (const id of msg.payload.songOrder) {
          if (!validIds.has(id)) return this.error(conn, 'unknown_pattern', `Pattern ${id} not found`);
        }
        room.state.songOrder = msg.payload.songOrder;
        room.state.version++;
        this.scheduleSave(roomId);
        this.broadcast(roomId, { type: 'room.state', payload: { room: structuredClone(room.state), version: room.state.version } });
        break;
      }

      case 'pattern.rename': {
        const pattern = room.state.patterns.find((p) => p.id === msg.payload.patternId);
        if (!pattern) return this.error(conn, 'unknown_pattern', `No pattern ${msg.payload.patternId}`);
        pattern.name = msg.payload.name;
        room.state.version++;
        this.scheduleSave(roomId);
        this.broadcast(roomId, { type: 'room.state', payload: { room: structuredClone(room.state), version: room.state.version } });
        break;
      }

      case 'cursor.update': {
        // Update the user's cursor position in presence and broadcast to others.
        const member = room.members.get(conn.id);
        if (!member) return;

        // Update or clear cursor based on payload.
        if (msg.payload.trackId === null || msg.payload.step === null) {
          delete member.cursor;
        } else {
          member.cursor = { trackId: msg.payload.trackId, step: msg.payload.step };
        }

        // Broadcast updated presence roster to all clients.
        const users = [...room.members.values()].map((m) => ({
          id: m.id,
          name: m.name,
          color: m.color,
          cursor: m.cursor,
        }));
        this.broadcast(roomId, { type: 'presence.update', payload: { users } });
        break;
      }

      case 'chat.send': {
        // Validate and sanitize the message. Chat is ephemeral (not persisted),
        // so this only needs shape + length checks.
        const text = typeof msg.payload.text === 'string' ? msg.payload.text.trim() : '';
        if (!text) return;
        if (text.length > 280) return this.error(conn, 'chat_too_long', 'Message exceeds 280 characters');

        const member = room.members.get(conn.id);
        const message: ChatMessage = {
          id: randomUUID().slice(0, 8),
          userId: by,
          userName: member?.name ?? 'anon',
          color: member?.color ?? '#888',
          text,
          at: Date.now(),
        };
        this.broadcast(roomId, { type: 'chat', payload: { message } });
        break;
      }

      case 'snapshot.save': {
        const pattern = getCurrentPattern(room.state);
        const snapshot: Snapshot = {
          id: randomUUID().slice(0, 8),
          createdAt: Date.now(),
          pattern: structuredClone(pattern),
          transport: { bpm: room.state.transport.bpm, position: room.state.transport.position },
        };
        await this.store.saveSnapshot(snapshot);
        conn.send({ type: 'snapshot.saved', payload: { snapshotId: snapshot.id, path: `/snapshot/${snapshot.id}` } });
        break;
      }

      case 'snapshot.load': {
        const snap = await this.store.loadSnapshot(msg.payload.snapshotId);
        if (!snap) return this.error(conn, 'snapshot_not_found', `No snapshot ${msg.payload.snapshotId}`);
        // Load into the live room so everyone in it sees the change.
        const pattern = getCurrentPattern(room.state);
        Object.assign(pattern, structuredClone(snap.pattern));
        room.state.transport = { ...room.state.transport, bpm: snap.transport.bpm, position: snap.transport.position, playing: false };
        room.state.version++;
        await this.store.saveRoom(room.state);
        this.broadcast(roomId, { type: 'snapshot.loaded', payload: { room: room.state } });
        break;
      }

      case 'join':
      case 'leave':
        // Handled outside the message loop (connection lifecycle).
        break;
    }

    // Persist lazily on mutation — cheap for memory store, the hook point for real DBs.
    void this.store.saveRoom(room.state);
  }

  private roster(room: Room): PresenceUser[] {
    return [...room.members.values()];
  }

  private broadcast(roomId: string, msg: ServerMessage, exceptConnId?: string): void {
    const room = this.rooms.get(roomId);
    if (!room) return;
    for (const [connId] of room.members) {
      if (connId === exceptConnId) continue;
      const conn = this.conns.get(connId);
      conn?.send(msg);
    }
  }

  private error(conn: ClientConn, code: string, message: string): void {
    conn.send({ type: 'error', payload: { code, message } });
  }

  // connId -> socket id map kept by the server; roomIdFor needs it.
  private conns = new Map<string, ClientConn>();

  registerConn(conn: ClientConn): void {
    this.conns.set(conn.id, conn);
  }

  unregisterConn(connId: string): void {
    this.conns.delete(connId);
  }

  private roomIdFor(connId: string): string | null {
    for (const [roomId, room] of this.rooms) {
      if (room.members.has(connId)) return roomId;
    }
    return null;
  }
}