/**
 * WebSocket message shapes for room sync. Every message is a discriminated
 * union on `type`. Client -> Server messages are "commands"; Server -> Client
 * messages are "events". Keeping both directions in one file makes the protocol
 * easy to audit and keeps client/server from drifting apart.
 */

import type { AutomationLane, AutomationSettings, Pattern, PresenceUser, PublicRoomState, SnapResolution, Track, TrackFx, TransportState } from './model.js';
import type { Note } from './notes.js';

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

/**
 * One note edit. A single op type rather than several narrow messages, because
 * client and server both apply it through `applyNoteOp` in shared/src/notes.ts —
 * one code path means the two sides cannot drift apart, and undo has one replay
 * shape instead of one per operation.
 */
export type NoteOp =
  | { op: 'place'; note: { id?: string; pitch: number; startStep: number; len: number; velocity: number } }
  | { op: 'move'; id: string; startStep: number }
  | { op: 'resize'; id: string; len: number }
  | { op: 'delete'; id: string }
  | { op: 'velocity'; id: string; velocity: number }
  /** Replace the track's whole note list — paste, and undo of a bulk change. */
  | { op: 'replace'; notes: Note[] };

export interface NoteMutatePayload {
  trackId: string;
  mut: NoteOp;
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
  loopRange?: { start: number; end: number } | null;
  locators?: Array<{ id: string; name: string; position: number }>;
}

export interface TrackMetaPayload {
  trackId: string;
  muted?: boolean;
  solo?: boolean;
  /** `null` clears the color; a CSS color string sets it. */
  color?: string | null;
  volume?: number;
  name?: string;
}

/** Replace a track's effects configuration (the full rack of effect instances). */
export interface TrackFxPayload {
  trackId: string;
  fx: TrackFx;
}

/** Replace or clear a track's automation settings (snap quantization). null removes them. */
export interface TrackSettingsPayload {
  trackId: string;
  settings: AutomationSettings | null;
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
  snapResolution?: SnapResolution;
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
  | Envelope<'note.mutate', NoteMutatePayload>
  | Envelope<'automation.set', AutomationSetPayload>
  | Envelope<'transport.update', TransportUpdatePayload>
  | Envelope<'track.meta', TrackMetaPayload>
  | Envelope<'track.fx', TrackFxPayload>
  | Envelope<'track.settings', TrackSettingsPayload>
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
  room: PublicRoomState;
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
export interface NoteMutateEvent extends NoteMutatePayload {
  version: number;
  by: string; // user id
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

/** Broadcast when a track's effects configuration changes. */
export interface TrackFxEvent extends TrackFxPayload {
  version: number;
  by: string;
}

/** Broadcast when a track's automation settings change. */
export interface TrackSettingsEvent extends TrackSettingsPayload {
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
  room: PublicRoomState;
  version: number;
}

export interface SnapshotSavedPayload {
  snapshotId: string;
  /** Shareable URL path, e.g. "/snapshot/abc123". Client builds the absolute link. */
  path: string;
}

export interface SnapshotLoadedPayload {
  room: PublicRoomState;
}

export interface ErrorPayload {
  code: string;
  message: string;
}

export type ServerMessage =
  | Envelope<'room.sync', RoomSyncPayload>
  | Envelope<'presence.update', PresenceUpdatePayload>
  | Envelope<'chat', ChatEvent>
  | Envelope<'note.mutate', NoteMutateEvent>
  | Envelope<'automation.set', AutomationSetEvent>
  | Envelope<'transport.update', TransportUpdateEvent>
  | Envelope<'track.meta', TrackMetaEvent>
  | Envelope<'track.fx', TrackFxEvent>
  | Envelope<'track.settings', TrackSettingsEvent>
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