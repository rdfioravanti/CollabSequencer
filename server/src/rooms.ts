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
import { getCurrentPattern, MAX_CHORD_SIZE, MAX_NOTE_LEN, PIANO_MAX_NOTE, PIANO_MIN_NOTE, totalSteps } from '../../shared/src/model.js';
import { validateFxParams } from '../../shared/src/fx.js';
import type { SnapResolution } from '../../shared/src/model.js';
import { applyNoteOp, findPitchOverlaps, MAX_FX_PER_TRACK, normalizeTrack, resizePatternNotes } from '../../shared/src/notes.js';
import type { Note } from '../../shared/src/notes.js';
import type { NoteOp } from '@collab/shared';
import type {
  ChatMessage,
  ClientMessage,
  Pattern,
  PresenceUser,
  PublicRoomState,
  RoomState,
  ServerMessage,
  Snapshot,
  Track,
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
  /** Persistent owner identity. Kept separate from the client-visible room state. */
  creatorId: string;
}

const USER_COLORS = ['#f472b6', '#60a5fa', '#34d399', '#fbbf24', '#a78bfa', '#fb923c', '#22d3ee'];
const SYNTH_VOICES = new Set(['sub', 'lead', 'pluck', 'pad', 'bass', 'arp']);

function publicRoom(state: RoomState): PublicRoomState {
  const { password: _password, ...publicState } = structuredClone(state);
  return publicState;
}

function validateAutomationLane(lane: unknown, steps: number): string | null {
  if (!lane || typeof lane !== 'object') return 'Malformed automation lane';
  const value = lane as { id?: unknown; param?: unknown; points?: unknown };
  if (typeof value.id !== 'string' || !value.id) return 'Malformed automation lane id';
  if (value.param !== 'cutoff' && value.param !== 'pitch' && value.param !== 'gain') return 'Unknown automation parameter';
  if (!Array.isArray(value.points)) return 'Malformed automation points';
  let previousStep = -Infinity;
  for (const point of value.points) {
    if (!point || typeof point !== 'object') return 'Malformed automation point';
    const p = point as { step?: unknown; value?: unknown };
    if (typeof p.step !== 'number' || !Number.isFinite(p.step) || p.step < 0 || p.step >= steps) {
      return 'Automation point step out of range';
    }
    if (p.step < previousStep) return 'Automation points must be sorted';
    previousStep = p.step;
    if (typeof p.value !== 'number' || !Number.isFinite(p.value) || p.value < 0 || p.value > 1) {
      return 'Automation point value out of range';
    }
  }
  return null;
}

function validateTrackShape(track: unknown): string | null {
  if (!track || typeof track !== 'object') return 'Malformed track';
  const value = track as Record<string, unknown>;
  if (typeof value.id !== 'string' || !value.id) return 'Malformed track id';
  if (typeof value.name !== 'string' || value.name.length > 200) return 'Malformed track name';
  if (value.kind !== 'synth' && value.kind !== 'drum' && value.kind !== 'drumKit' && value.kind !== 'piano') return 'Unknown track kind';
  if (typeof value.voice !== 'string' || !SYNTH_VOICES.has(value.voice)) return 'Malformed track voice';
  if (!Number.isInteger(value.note) || (value.note as number) < PIANO_MIN_NOTE || (value.note as number) > PIANO_MAX_NOTE) {
    return 'Track note out of range';
  }
  if (!Array.isArray(value.notes) || !Array.isArray(value.automation)) return 'Malformed track arrays';
  if (typeof value.defaultVelocity !== 'number' || !Number.isFinite(value.defaultVelocity) || value.defaultVelocity < 0 || value.defaultVelocity > 1) {
    return 'Track default velocity out of range';
  }
  if (typeof value.muted !== 'boolean' || typeof value.volume !== 'number' || !Number.isFinite(value.volume) || value.volume < 0 || value.volume > 1) {
    return 'Malformed track metadata';
  }
  return null;
}

function validateTrackContent(track: Track, steps: number): string | null {
  for (const lane of track.automation) {
    const error = validateAutomationLane(lane, steps);
    if (error) return error;
  }
  if (track.fx) {
    if (!Array.isArray(track.fx.instances) || track.fx.instances.length > MAX_FX_PER_TRACK) return 'Malformed effects rack';
    const ids = new Set<string>();
    for (const inst of track.fx.instances) {
      if (!inst || typeof inst.id !== 'string' || ids.has(inst.id)) return 'Malformed effect instance';
      ids.add(inst.id);
      const error = validateFxParams(inst.type, inst.params);
      if (error) return error;
    }
  }
  return null;
}

/**
 * Check a note op's fields against the pattern before it is applied.
 *
 * The mutators clamp rather than reject, which is right for a local drag but wrong
 * for untrusted input — a client that sends garbage should hear about it instead of
 * silently getting a different note than it asked for. Returns null when the op is
 * acceptable, otherwise the error to send back.
 */
function validateNoteOp(mut: NoteOp, steps: number): { code: string; message: string } | null {
  const inRange = (step: number) => Number.isInteger(step) && step >= 0 && step < steps;

  switch (mut.op) {
    case 'place': {
      const n = mut.note;
      if (!n || typeof n !== 'object') return { code: 'bad_note', message: 'Missing note' };
      if (!Number.isInteger(n.pitch) || n.pitch < PIANO_MIN_NOTE || n.pitch > PIANO_MAX_NOTE) {
        return { code: 'bad_note', message: `Pitch ${n.pitch} out of range` };
      }
      if (!inRange(n.startStep)) return { code: 'bad_step', message: 'Start step out of range' };
      if (!Number.isInteger(n.len) || n.len < 1 || n.len > MAX_NOTE_LEN) {
        return { code: 'bad_note_len', message: `Note length ${n.len} out of range` };
      }
      if (n.startStep + n.len > steps) return { code: 'bad_note_len', message: 'Note runs past the pattern end' };
      if (!(typeof n.velocity === 'number' && n.velocity >= 0 && n.velocity <= 1)) {
        return { code: 'bad_velocity', message: 'Velocity must be between 0 and 1' };
      }
      return null;
    }
    case 'move':
      if (typeof mut.id !== 'string' || !mut.id) return { code: 'bad_note', message: 'Malformed note id' };
      if (!inRange(mut.startStep)) return { code: 'bad_step', message: 'Start step out of range' };
      return null;
    case 'resize':
      if (typeof mut.id !== 'string' || !mut.id) return { code: 'bad_note', message: 'Malformed note id' };
      if (!Number.isInteger(mut.len) || mut.len < 1 || mut.len > MAX_NOTE_LEN) {
        return { code: 'bad_note_len', message: `Note length ${mut.len} out of range` };
      }
      return null;
    case 'delete':
      if (typeof mut.id !== 'string' || !mut.id) return { code: 'bad_note', message: 'Malformed note id' };
      return null;
    case 'velocity':
      if (typeof mut.id !== 'string' || !mut.id) return { code: 'bad_note', message: 'Malformed note id' };
      if (mut.op === 'velocity' && !(typeof mut.velocity === 'number' && mut.velocity >= 0 && mut.velocity <= 1)) {
        return { code: 'bad_velocity', message: 'Velocity must be between 0 and 1' };
      }
      return null;
    case 'replace': {
      if (!Array.isArray(mut.notes)) return { code: 'bad_notes', message: 'Notes must be an array' };
      if (mut.notes.length > MAX_CHORD_SIZE * 64) {
        return { code: 'chord_too_large', message: 'Note list is unreasonably large' };
      }
      for (const n of mut.notes as Note[]) {
        if (!n || typeof n !== 'object') return { code: 'bad_note', message: 'Malformed note' };
        if (typeof n.id !== 'string' || !n.id) return { code: 'bad_note', message: 'Malformed note id' };
        if (!Number.isInteger(n.pitch) || n.pitch < PIANO_MIN_NOTE || n.pitch > PIANO_MAX_NOTE) {
          return { code: 'bad_note', message: `Pitch ${n.pitch} out of range` };
        }
        if (!inRange(n.startStep) || !Number.isInteger(n.len) || n.len < 1 || n.len > MAX_NOTE_LEN || n.startStep + n.len > steps) {
          return { code: 'bad_note', message: 'Note span out of range' };
        }
        if (typeof n.velocity !== 'number' || !Number.isFinite(n.velocity) || n.velocity < 0 || n.velocity > 1) {
          return { code: 'bad_velocity', message: 'Velocity must be between 0 and 1' };
        }
      }
      return null;
    }
    default:
      return { code: 'bad_note_op', message: 'Unknown note op' };
  }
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
        void this.store.saveRoom(room.state).catch((error) => {
          console.error(`[collab-server] failed to save room ${roomId}`, error);
        });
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
    if (typeof roomId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(roomId) || typeof user?.id !== 'string' || !user.id || user.id.length > 128) {
      this.error(conn, 'bad_join', 'Invalid room or user id');
      return null;
    }
    if (typeof user.name !== 'string' || user.name.length > 80) {
      this.error(conn, 'bad_join', 'Invalid user name');
      return null;
    }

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

      room = { state, members: new Map(), creatorId: user.id };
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
    conn.send({ type: 'room.sync', payload: { room: publicRoom(room.state), users: this.roster(room) } });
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
          void this.flushSave(roomId)
            .then(() => this.rooms.delete(roomId))
            .catch((error) => console.error(`[collab-server] failed to flush room ${roomId}`, error));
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
        if (room.creatorId !== by) {
          return this.error(conn, 'not_creator', 'Only the room creator can set the password');
        }

        if (msg.payload.password === null) {
          // Remove password
          delete room.state.password;
        } else {
          if (typeof msg.payload.password !== 'string' || msg.payload.password.length < 1 || msg.payload.password.length > 128) {
            return this.error(conn, 'bad_password', 'Password must be between 1 and 128 characters');
          }
          // Hash and store new password
          room.state.password = bcrypt.hashSync(msg.payload.password, 10);
        }

        room.state.version++;
        this.scheduleSave(roomId);
        this.broadcast(roomId, { type: 'room.state', payload: { room: publicRoom(room.state), version: room.state.version } });
        break;
      }

      case 'note.mutate': {
        const pattern = getCurrentPattern(room.state);
        const track = pattern.tracks.find((t) => t.id === msg.payload.trackId);
        if (!track) return this.error(conn, 'unknown_track', `No track ${msg.payload.trackId}`);
        const steps = totalSteps(pattern);
        const mut = msg.payload.mut;
        if (!mut || typeof mut !== 'object' || !('op' in mut)) return this.error(conn, 'bad_note_op', 'Missing note op');

        // Validate the op's own fields before touching state, so a malformed frame is
        // rejected rather than partially applied.
        const reject = validateNoteOp(mut, steps);
        if (reject) return this.error(conn, reject.code, reject.message);

        // Apply through the same pure mutator every client uses — one implementation
        // means the two sides cannot drift.
        const next = applyNoteOp(track.notes ?? [], mut, steps);

        // The mutators claim pitch rows, so an overlap here would mean a bug in them
        // rather than bad input. Assert it anyway: silent corruption is what this whole
        // redesign exists to end, and a loud rejection turns any future regression into
        // a visible error instead of a room that looks fine but plays wrong.
        const overlaps = findPitchOverlaps(next);
        if (overlaps.length > 0) {
          return this.error(conn, 'note_overlap', `Resulting notes overlap on pitch ${overlaps[0][0].pitch}`);
        }

        track.notes = next;
        room.state.version++;
        this.scheduleSave(roomId);
        // Broadcast a clone: sending the live array would let a receiver mutate state
        // the server still considers authoritative.
        this.broadcast(roomId, {
          type: 'note.mutate',
          payload: { trackId: msg.payload.trackId, mut: structuredClone(mut), version: room.state.version, by },
        });
        break;
      }

      case 'automation.set': {
        const pattern = getCurrentPattern(room.state);
        const track = pattern.tracks.find((t) => t.id === msg.payload.trackId);
        if (!track) return this.error(conn, 'unknown_track', `No track ${msg.payload.trackId}`);
        const lane = msg.payload.lane;
        const laneError = validateAutomationLane(lane, totalSteps(pattern));
        if (laneError) return this.error(conn, 'bad_automation', laneError);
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
        if (msg.payload.playing !== undefined) {
          if (typeof msg.payload.playing !== 'boolean') return this.error(conn, 'bad_transport', 'Playing must be boolean');
          t.playing = msg.payload.playing;
        }
        if (msg.payload.bpm !== undefined) {
          if (typeof msg.payload.bpm !== 'number' || !Number.isFinite(msg.payload.bpm)) {
            return this.error(conn, 'bad_transport', 'BPM must be finite');
          }
          t.bpm = Math.min(240, Math.max(40, msg.payload.bpm));
        }
        if (msg.payload.position !== undefined) {
          if (typeof msg.payload.position !== 'number' || !Number.isFinite(msg.payload.position) || msg.payload.position < 0) {
            return this.error(conn, 'bad_transport', 'Position must be a non-negative finite number');
          }
          t.position = msg.payload.position;
          t.anchoredAt = Date.now(); // re-anchor so peers resync their clocks
        }
        if (msg.payload.mode !== undefined) {
          if (msg.payload.mode !== 'loop' && msg.payload.mode !== 'song') return this.error(conn, 'bad_transport', 'Invalid playback mode');
          t.mode = msg.payload.mode;
        }
        if (msg.payload.currentPatternIndex !== undefined) {
          if (!Number.isInteger(msg.payload.currentPatternIndex) || msg.payload.currentPatternIndex < 0 || msg.payload.currentPatternIndex >= room.state.songOrder.length) {
            return this.error(conn, 'bad_transport', 'Pattern index out of range');
          }
          t.currentPatternIndex = msg.payload.currentPatternIndex;
        }
        if (msg.payload.loopRange !== undefined) {
          if (msg.payload.loopRange === null) {
            delete t.loopRange;
          } else {
            const range = msg.payload.loopRange;
            const steps = totalSteps(getCurrentPattern(room.state));
            if (!range || typeof range.start !== 'number' || typeof range.end !== 'number' ||
                !Number.isFinite(range.start) || !Number.isFinite(range.end) ||
                range.start < 0 || range.end > steps || range.end <= range.start) {
              return this.error(conn, 'bad_transport', 'Invalid loop range');
            }
            t.loopRange = { start: range.start, end: range.end };
            t.position = range.start;
            t.anchoredAt = Date.now();
          }
        }
        if (msg.payload.locators !== undefined) {
          if (!Array.isArray(msg.payload.locators)) return this.error(conn, 'bad_transport', 'Invalid locators');
          const steps = totalSteps(getCurrentPattern(room.state));
          const seen = new Set<string>();
          const locators = msg.payload.locators.map((locator) => {
            if (!locator || typeof locator.id !== 'string' || !locator.id || seen.has(locator.id) ||
                typeof locator.name !== 'string' || locator.name.length > 80 ||
                typeof locator.position !== 'number' || !Number.isFinite(locator.position) ||
                locator.position < 0 || locator.position >= steps) {
              throw new Error('invalid locator');
            }
            seen.add(locator.id);
            return { id: locator.id, name: locator.name, position: locator.position };
          });
          t.locators = locators;
        }
        room.state.version++;
        this.scheduleSave(roomId);
        this.broadcast(roomId, { type: 'transport.update', payload: { transport: { ...t }, version: room.state.version, by } });
        break;
      }

      case 'track.meta': {
        const pattern = getCurrentPattern(room.state);
        const track = pattern.tracks.find((t) => t.id === msg.payload.trackId);
        if (!track) return this.error(conn, 'unknown_track', `No track ${msg.payload.trackId}`);
        if (msg.payload.muted !== undefined) {
          if (typeof msg.payload.muted !== 'boolean') return this.error(conn, 'bad_track', 'Muted must be boolean');
          track.muted = msg.payload.muted;
        }
        if (msg.payload.solo !== undefined) {
          if (typeof msg.payload.solo !== 'boolean') return this.error(conn, 'bad_track', 'Solo must be boolean');
          track.solo = msg.payload.solo;
        }
        if (msg.payload.color !== undefined) {
          // null clears the color; a string sets it (bounded length to keep the
          // broadcast payload small).
          if (msg.payload.color === null) {
            track.color = undefined;
          } else if (typeof msg.payload.color !== 'string' || msg.payload.color.length > 32) {
            return this.error(conn, 'bad_track', 'Invalid color');
          } else {
            track.color = msg.payload.color;
          }
        }
        if (msg.payload.volume !== undefined) {
          if (typeof msg.payload.volume !== 'number' || !Number.isFinite(msg.payload.volume)) {
            return this.error(conn, 'bad_track', 'Volume must be finite');
          }
          track.volume = Math.min(1, Math.max(0, msg.payload.volume));
        }
        if (msg.payload.name !== undefined) {
          if (typeof msg.payload.name !== 'string' || msg.payload.name.length > 200) return this.error(conn, 'bad_track', 'Invalid track name');
          track.name = msg.payload.name;
        }
        room.state.version++;
        this.scheduleSave(roomId);
        // Rebuild the broadcast from validated fields only — spreading msg.payload
        // raw would leak unknown keys to every client.
        this.broadcast(roomId, { type: 'track.meta', payload: { trackId: track.id, muted: track.muted, solo: track.solo, color: track.color, volume: track.volume, name: track.name, version: room.state.version, by } });
        break;
      }

      case 'track.fx': {
        const pattern = getCurrentPattern(room.state);
        const track = pattern.tracks.find((t) => t.id === msg.payload.trackId);
        if (!track) return this.error(conn, 'unknown_track', `No track ${msg.payload.trackId}`);
        // Validate the fx config's own fields before touching state — same policy as
        // note ops: a malformed frame is rejected, not silently clamped into a
        // different sound than the client asked for.
        const fx = msg.payload.fx;
        if (!fx || typeof fx !== 'object' || !Array.isArray(fx.instances)) {
          return this.error(conn, 'bad_fx', 'Missing fx instances');
        }
        if (fx.instances.length > MAX_FX_PER_TRACK) {
          return this.error(conn, 'bad_fx', `Too many effects (${fx.instances.length} > ${MAX_FX_PER_TRACK})`);
        }
        const seenIds = new Set<string>();
        for (const inst of fx.instances) {
          if (!inst || typeof inst !== 'object' || typeof inst.id !== 'string' || typeof inst.type !== 'string') {
            return this.error(conn, 'bad_fx', 'Malformed effect instance');
          }
          if (seenIds.has(inst.id)) return this.error(conn, 'bad_fx', `Duplicate effect id ${inst.id}`);
          seenIds.add(inst.id);
          const err = validateFxParams(inst.type, inst.params);
          if (err) return this.error(conn, 'bad_fx', err);
        }
        track.fx = fx;
        room.state.version++;
        this.scheduleSave(roomId);
        this.broadcast(roomId, { type: 'track.fx', payload: { trackId: msg.payload.trackId, fx: structuredClone(fx), version: room.state.version, by } });
        break;
      }

      case 'track.settings': {
        const pattern = getCurrentPattern(room.state);
        const track = pattern.tracks.find((t) => t.id === msg.payload.trackId);
        if (!track) return this.error(conn, 'unknown_track', `No track ${msg.payload.trackId}`);
        const s = msg.payload.settings;
        if (s === null) {
          delete track.automationSettings;
        } else {
          if (!s || typeof s !== 'object' || typeof s.enabled !== 'boolean') {
            return this.error(conn, 'bad_settings', 'Malformed automation settings');
          }
          const validRes: SnapResolution[] = ['off', '16th', '8th', 'quarter'];
          if (!validRes.includes(s.resolution)) {
            return this.error(conn, 'bad_settings', `Unknown snap resolution ${s.resolution}`);
          }
          track.automationSettings = { enabled: s.enabled, resolution: s.resolution };
        }
        room.state.version++;
        this.scheduleSave(roomId);
        this.broadcast(roomId, { type: 'track.settings', payload: { trackId: msg.payload.trackId, settings: s === null ? null : { ...s }, version: room.state.version, by } });
        break;
      }

      case 'track.add': {
        const track = msg.payload.track;
        const trackError = validateTrackShape(track);
        if (trackError) return this.error(conn, 'bad_track', trackError);
        const pattern = getCurrentPattern(room.state);
        // Avoid id collisions.
        if (pattern.tracks.some((t) => t.id === track.id)) {
          return this.error(conn, 'duplicate_track', `Track ${track.id} already exists`);
        }
        const contentError = validateTrackContent(track, totalSteps(pattern));
        if (contentError) return this.error(conn, 'bad_track', contentError);
        // Bring the incoming notes into range for THIS pattern: a client that built the
        // track against a different bar count would otherwise add out-of-range notes.
        normalizeTrack(track, totalSteps(pattern));
        pattern.tracks.push(track);
        room.state.version++;
        this.scheduleSave(roomId);
        this.broadcast(roomId, { type: 'track.added', payload: { track: structuredClone(track), version: room.state.version, by } });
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
        if (typeof msg.payload.bars !== 'number' || !Number.isFinite(msg.payload.bars)) {
          return this.error(conn, 'bad_pattern', 'Bars must be finite');
        }
        const bars = Math.min(16, Math.max(1, Math.round(msg.payload.bars)));
        // Grid resolution may change at the same time (16 <-> 32 steps per bar).
        const stepsPerBar = 64;
        const validSnap: SnapResolution[] = ['off', '64th', '32nd', '16th', '8th', 'quarter'];
        const previousSnap = pattern.snapResolution;
        if (msg.payload.snapResolution !== undefined) {
          if (!validSnap.includes(msg.payload.snapResolution)) return this.error(conn, 'bad_pattern', 'Invalid snap resolution');
          pattern.snapResolution = msg.payload.snapResolution;
        }
        if (bars === pattern.bars && stepsPerBar === pattern.stepsPerBar && previousSnap === pattern.snapResolution) break;

        const oldStepsPerBar = pattern.stepsPerBar;
        pattern.bars = bars;
        pattern.stepsPerBar = stepsPerBar;
        const newLen = bars * stepsPerBar;
        for (const track of pattern.tracks) {
          // One shared implementation, so the server and clients cannot disagree about
          // what a resolution change does to a note's position or length.
          track.notes = resizePatternNotes(track.notes ?? [], oldStepsPerBar, stepsPerBar, newLen);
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
        if (!Array.isArray(msg.payload.tracks)) return this.error(conn, 'bad_pattern', 'Tracks must be an array');
        const seenIds = new Set<string>();
        for (const track of msg.payload.tracks) {
          const trackError = validateTrackShape(track);
          if (trackError) return this.error(conn, 'bad_track', trackError);
          if (seenIds.has(track.id)) return this.error(conn, 'bad_track', `Duplicate track id ${track.id}`);
          seenIds.add(track.id);
        }
        const pattern = getCurrentPattern(room.state);
        const existingIds = new Set(pattern.tracks.map((t) => t.id));
        if (seenIds.size !== existingIds.size || [...seenIds].some((id) => !existingIds.has(id))) {
          return this.error(conn, 'bad_track', 'Reordered tracks do not match the pattern');
        }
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
        if (pattern.tracks.length > 64) return this.error(conn, 'bad_pattern', 'Too many tracks');
        // Avoid id collisions.
        if (room.state.patterns.some((p) => p.id === pattern.id)) {
          return this.error(conn, 'duplicate_pattern', `Pattern ${pattern.id} already exists`);
        }
        // Normalize every track: a client-built pattern may carry stale notes from a
        // copied track, out-of-range steps, or missing defaultVelocity. Same guarantee
        // as load and snapshot restore — no code path has to remember to do it.
        const steps = totalSteps(pattern);
        for (const track of pattern.tracks) {
          const trackError = validateTrackShape(track);
          if (trackError) return this.error(conn, 'bad_track', trackError);
          const contentError = validateTrackContent(track, steps);
          if (contentError) return this.error(conn, 'bad_track', contentError);
          normalizeTrack(track, steps);
        }
        room.state.patterns.push(pattern);
        room.state.songOrder.push(pattern.id);
        room.state.version++;
        this.scheduleSave(roomId);
        this.broadcast(roomId, { type: 'room.state', payload: { room: publicRoom(room.state), version: room.state.version } });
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
        this.broadcast(roomId, { type: 'room.state', payload: { room: publicRoom(room.state), version: room.state.version } });
        break;
      }

      case 'song.reorder': {
        if (!Array.isArray(msg.payload.songOrder)) return this.error(conn, 'bad_pattern', 'Song order must be an array');
        // Validate that all IDs in songOrder exist.
        const validIds = new Set(room.state.patterns.map((p) => p.id));
        const seen = new Set<string>();
        for (const id of msg.payload.songOrder) {
          if (!validIds.has(id)) return this.error(conn, 'unknown_pattern', `Pattern ${id} not found`);
          if (seen.has(id)) return this.error(conn, 'bad_pattern', `Duplicate pattern ${id}`);
          seen.add(id);
        }
        if (seen.size !== validIds.size) return this.error(conn, 'bad_pattern', 'Song order must contain every pattern');
        room.state.songOrder = msg.payload.songOrder;
        room.state.version++;
        this.scheduleSave(roomId);
        this.broadcast(roomId, { type: 'room.state', payload: { room: publicRoom(room.state), version: room.state.version } });
        break;
      }

      case 'pattern.rename': {
        const pattern = room.state.patterns.find((p) => p.id === msg.payload.patternId);
        if (!pattern) return this.error(conn, 'unknown_pattern', `No pattern ${msg.payload.patternId}`);
        if (typeof msg.payload.name !== 'string' || msg.payload.name.trim().length === 0 || msg.payload.name.length > 200) {
          return this.error(conn, 'bad_pattern', 'Invalid pattern name');
        }
        pattern.name = msg.payload.name;
        room.state.version++;
        this.scheduleSave(roomId);
        this.broadcast(roomId, { type: 'room.state', payload: { room: publicRoom(room.state), version: room.state.version } });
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
          if (typeof msg.payload.trackId !== 'string' || !msg.payload.trackId ||
              typeof msg.payload.step !== 'number' || !Number.isFinite(msg.payload.step) || msg.payload.step < 0) {
            return this.error(conn, 'bad_cursor', 'Invalid cursor');
          }
          const pattern = getCurrentPattern(room.state);
          if (!pattern.tracks.some((track) => track.id === msg.payload.trackId) || msg.payload.step >= totalSteps(pattern)) {
            return this.error(conn, 'bad_cursor', 'Cursor out of range');
          }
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
        if (typeof msg.payload.snapshotId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(msg.payload.snapshotId)) {
          return this.error(conn, 'bad_snapshot', 'Invalid snapshot id');
        }
        const snap = await this.store.loadSnapshot(msg.payload.snapshotId);
        if (!snap) return this.error(conn, 'snapshot_not_found', `No snapshot ${msg.payload.snapshotId}`);
        // Load into the live room so everyone in it sees the change.
        const pattern = getCurrentPattern(room.state);
        Object.assign(pattern, structuredClone(snap.pattern));
        // A snapshot may predate the current model or have been saved against a
        // different bar count, so re-normalise every track rather than trusting it.
        const steps = totalSteps(pattern);
        for (const track of pattern.tracks) normalizeTrack(track, steps);
        room.state.transport = { ...room.state.transport, bpm: snap.transport.bpm, position: snap.transport.position, playing: false };
        room.state.version++;
        await this.store.saveRoom(room.state);
        this.broadcast(roomId, { type: 'snapshot.loaded', payload: { room: publicRoom(room.state) } });
        break;
      }

      case 'join':
      case 'leave':
        // Handled outside the message loop (connection lifecycle).
        break;

      default:
        // Unknown message type — a client built against an older protocol. Fail loudly:
        // silently dropping frames here is what made "clicks do nothing" undebuggable,
        // because a stale bundle's messages vanished with no reply at all.
        this.error(conn, 'unknown_message', `Unsupported message type: ${(msg as { type?: string }).type ?? 'unknown'}`);
        break;
    }

    // Persist lazily on mutation — cheap for memory store, the hook point for real DBs.
    void this.store.saveRoom(room.state).catch((error) => {
      console.error(`[collab-server] failed to save room ${roomId}`, error);
    });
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