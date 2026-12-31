/**
 * WebSocket message shapes for room sync. Every message is a discriminated
 * union on `type`. Client -> Server messages are "commands"; Server -> Client
 * messages are "events". Keeping both directions in one file makes the protocol
 * easy to audit and keeps client/server from drifting apart.
 */

import type { AutomationLane, Pattern, PresenceUser, RoomState, StepNote, Track, TransportState } from './model.js';

/** Message envelope: every frame carries a type and an optional correlation id. */
export interface Envelope<T extends string, P> {
  type: T;
  payload: P;
  /** Echoed back on the response so clients can match request -> ack. */
  reqId?: string;
}

// ---------------------------------------------------------------------------
// Client -> Server commands
// ---------------------------------------------------------------------------

export interface JoinPayload {
  roomId: string;
  user: { id: string; name: string };
  /** Optional password — required if room has password set. */
  password?: string;
}

export interface LeavePayload {
  roomId: string;
}

/** Set or change the room password (room creator only). null removes password. */
export interface RoomPasswordPayload {
  password: string | null;
}

/** Toggle/flip a single step. `on` may be omitted to flip the current value. */
export interface StepTogglePayload {
  trackId: string;
  step: number;
  on?: boolean;
}

/** Set velocity for one step (e.g. from a drag or accent). */
export interface VelocitySetPayload {
  trackId: string;
  step: number;
  velocity: number; // 0..1
}

/** Replace the full note list at one step of a pitched track. Empty array = remove all notes. */
export interface NoteSetPayload {
  trackId: string;
  step: number;
  notes: StepNote[];
}

/**
 * Replace several steps' note lists in one message.
 *
 * A single edge-resize can move a note's start backwards, which means clearing
 * the old start step and writing a new one. Sent as two separate `note.set`s
 * those apply in an order that leaves the mirrored grid lit over steps no note
 * covers — the original note appears to survive underneath the resized one. One
 * message applies them together and recomputes the mirror once, so ordering can't
 * matter.
 */
export interface NoteSetBatchPayload {
  trackId: string;
  changes: { step: number; notes: StepNote[] }[];
}

/** Replace an entire automation lane (points array) for a track/param. */
export interface AutomationSetPayload {
  trackId: string;
  lane: AutomationLane;
}

export interface TransportUpdatePayload {
  /** Partial — only fields that changed are sent. */
  playing?: boolean;
  bpm?: number;
  /** Absolute step position to seek to (also restarts alignment). */
  position?: number;
  /** Playback mode: 'loop' or 'song'. */
  mode?: 'loop' | 'song';
  /** Index in songOrder (song mode only). */
  currentPatternIndex?: number;
}

export interface TrackMetaPayload {
  trackId: string;
  muted?: boolean;
  volume?: number;
  name?: string;
}

/** Add a new track to the pattern. Client generates the full Track object. */
export interface TrackAddPayload {
  track: Track;
}

/** Remove an existing track by id. */
export interface TrackRemovePayload {
  trackId: string;
}

/** Change the number of bars and/or steps per bar (grid resolution). Server resizes all step arrays. */
export interface PatternResizePayload {
  bars: number;
  /** Optional new grid resolution (16 or 32 steps per bar). Omit to keep current. */
  stepsPerBar?: number;
}

/** Reorder tracks in the pattern (full array after swap). */
export interface PatternReorderedPayload {
  by: string;
  tracks: Track[];
}

/** Add a new pattern to the room. */
export interface PatternAddPayload {
  pattern: Pattern;
}

/** Remove a pattern from the room. */
export interface PatternRemovePayload {
  patternId: string;
}

/** Reorder patterns in the song playlist. */
export interface SongReorderPayload {
  songOrder: string[];
}

/** Rename a pattern. */
export interface PatternRenamePayload {
  patternId: string;
  name: string;
}

/** Update cursor position for presence display. */
export interface CursorUpdatePayload {
  trackId: string | null; // null = not hovering over grid
  step: number | null;
}

/** Send a chat message (text or emoji) to the room. */
export interface ChatSendPayload {
  text: string; // max 280 chars, validated server-side
}

/** Ask the server to persist the current room state and return a snapshot id. */
export interface SnapshotSavePayload {}

export interface SnapshotLoadPayload {
  snapshotId: string;
}

export type ClientMessage =
  | Envelope<'join', JoinPayload>
  | Envelope<'leave', LeavePayload>
  | Envelope<'room.password', RoomPasswordPayload>
  | Envelope<'pattern.add', PatternAddPayload>
  | Envelope<'pattern.remove', PatternRemovePayload>
  | Envelope<'song.reorder', SongReorderPayload>
  | Envelope<'pattern.rename', PatternRenamePayload>
  | Envelope<'cursor.update', CursorUpdatePayload>
  | Envelope<'chat.send', ChatSendPayload>
  | Envelope<'step.toggle', StepTogglePayload>
  | Envelope<'velocity.set', VelocitySetPayload>
  | Envelope<'note.set', NoteSetPayload>
  | Envelope<'note.set.batch', NoteSetBatchPayload>
  | Envelope<'automation.set', AutomationSetPayload>
  | Envelope<'transport.update', TransportUpdatePayload>
  | Envelope<'track.meta', TrackMetaPayload>
  | Envelope<'track.add', TrackAddPayload>
  | Envelope<'track.remove', TrackRemovePayload>
  | Envelope<'pattern.resize', PatternResizePayload>
  | Envelope<'pattern.reordered', PatternReorderedPayload>
  | Envelope<'snapshot.save', SnapshotSavePayload>
  | Envelope<'snapshot.load', SnapshotLoadPayload>;

export type ClientMessageType = ClientMessage['type'];

// ---------------------------------------------------------------------------
// Server -> Client events
// ---------------------------------------------------------------------------

/** Sent once on join: full room state + current presence roster. */
export interface RoomSyncPayload {
  room: RoomState;
  users: PresenceUser[];
}

/** Broadcast whenever the roster changes (join/leave). */
export interface PresenceUpdatePayload {
  users: PresenceUser[];
}

/** A single chat message in the room. */
export interface ChatMessage {
  id: string;
  userId: string;
  userName: string;
  color: string; // sender's presence color, for name coloring
  text: string;
  at: number; // wall-clock ms when sent
}

/** Broadcast when a user sends a chat message. */
export interface ChatEvent {
  message: ChatMessage;
}

/**
 * Incremental mutation events. Clients apply these to their local state and
 * re-render only the affected region. `version` lets clients detect gaps and
 * request a full resync.
 */
export interface StepToggleEvent extends StepTogglePayload {
  version: number;
  by: string; // user id
}

export interface VelocitySetEvent extends VelocitySetPayload {
  version: number;
  by: string;
}

export interface NoteSetEvent extends NoteSetPayload {
  version: number;
  by: string;
}

export interface NoteSetBatchEvent extends NoteSetBatchPayload {
  version: number;
  by: string;
}

export interface AutomationSetEvent {
  trackId: string;
  lane: AutomationLane;
  version: number;
  by: string;
}

export interface TransportUpdateEvent {
  transport: TransportState;
  version: number;
  by: string;
}

export interface TrackMetaEvent extends TrackMetaPayload {
  version: number;
  by: string;
}

/** Broadcast when a new track is added to the pattern. */
export interface TrackAddedEvent {
  track: Track;
  version: number;
  by: string;
}

/** Broadcast when a track is removed from the pattern. */
export interface TrackRemovedEvent {
  trackId: string;
  version: number;
  by: string;
}

/** Broadcast when the pattern bar count or grid resolution changes (full pattern push since arrays resize). */
export interface PatternResizedEvent {
  pattern: Pattern;
  version: number;
  by: string;
}

/** Broadcast when tracks are reordered. */
export interface PatternReorderedEvent {
  tracks: Track[];
  version: number;
  by: string;
}

/** Full state push — used on join, resync, and snapshot load. */
export interface RoomStateChangedPayload {
  room: RoomState;
  version: number;
}

export interface SnapshotSavedPayload {
  snapshotId: string;
  /** Shareable URL path, e.g. "/snapshot/abc123". Client builds the absolute link. */
  path: string;
}

export interface SnapshotLoadedPayload {
  room: RoomState;
}

export interface ErrorPayload {
  code: string;
  message: string;
}

export type ServerMessage =
  | Envelope<'room.sync', RoomSyncPayload>
  | Envelope<'presence.update', PresenceUpdatePayload>
  | Envelope<'chat', ChatEvent>
  | Envelope<'step.toggle', StepToggleEvent>
  | Envelope<'velocity.set', VelocitySetEvent>
  | Envelope<'note.set', NoteSetEvent>
  | Envelope<'note.set.batch', NoteSetBatchEvent>
  | Envelope<'automation.set', AutomationSetEvent>
  | Envelope<'transport.update', TransportUpdateEvent>
  | Envelope<'track.meta', TrackMetaEvent>
  | Envelope<'track.added', TrackAddedEvent>
  | Envelope<'track.removed', TrackRemovedEvent>
  | Envelope<'pattern.resized', PatternResizedEvent>
  | Envelope<'pattern.reordered', PatternReorderedEvent>
  | Envelope<'room.state', RoomStateChangedPayload>
  | Envelope<'snapshot.saved', SnapshotSavedPayload>
  | Envelope<'snapshot.loaded', SnapshotLoadedPayload>
  | Envelope<'error', ErrorPayload>;

export type ServerMessageType = ServerMessage['type'];

// ---------------------------------------------------------------------------
// Snapshots
// ---------------------------------------------------------------------------

/** A persisted, shareable copy of a room's pattern + transport. */
export interface Snapshot {
  id: string;
  createdAt: number;
  /** The full pattern (tracks, steps, automation) at save time. */
  pattern: Pattern;
  /** Transport settings (bpm, position) — playing state is NOT restored. */
  transport: Pick<TransportState, 'bpm' | 'position'>;
}

/** URL scheme for sharing: /?room=<id> joins a live room, /snapshot/<id> loads a snapshot. */
export function shareUrlForSnapshot(snapshotId: string, origin = window.location.origin): string {
  return `${origin}/snapshot/${snapshotId}`;
}

export function roomIdFromQuery(search: string): string | null {
  return new URLSearchParams(search).get('room');
}