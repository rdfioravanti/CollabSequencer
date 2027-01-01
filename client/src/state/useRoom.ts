/**
 * useRoom — the single bridge between the network and React.
 *
 * Owns: the SyncSocket, the local RoomState mirror, presence, and connection
 * status. Components read state from here and send mutations through the
 * returned `send` helpers; they never touch the socket directly.
 *
 * Render-isolation note: this hook re-renders on every mutation event (that's
 * inherent to shared state), but the *grid* is split so that only the active
 * step highlight subscribes to the engine's high-frequency playhead events —
 * see Timeline.tsx. Automation drags update a local ref and throttle-send,
 * so dragging doesn't re-render the grid either.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { applyNoteOp, getCurrentPattern, totalSteps } from '@collab/shared';
import type {
  AutomationLane,
  ChatMessage,
  NoteOp,
  PresenceUser,
  RoomState,
  ServerMessage,
  Track,
  TrackFx,
  TransportState,
} from '@collab/shared';
import { createDefaultPattern, createDefaultTransport } from '@collab/shared';
import { SyncSocket } from '../net/socket.js';

export type ConnectionStatus = 'connecting' | 'open' | 'closed';

/** Cap on in-memory chat history (oldest messages are dropped). */
const MAX_CHAT_MESSAGES = 100;

export interface RoomApi {
  room: RoomState | null;
  users: PresenceUser[];
  status: ConnectionStatus;
  /** Fatal server-reported error (e.g. join rejected for a bad password). Null when healthy. */
  error: string | null;
  /** Transient server rejection during a live session (e.g. note_overlap, unknown_track). Auto-dismisses. */
  notice: string | null;
  /** Chat messages for this room session (ephemeral, capped at MAX_CHAT). */
  chatMessages: ChatMessage[];
  sendChat: (text: string) => void;
  /** Latest snapshot id saved by this client (null until first save). */
  snapshotId: string | null;
  /**
   * The one way to edit notes. Every gesture in every editor — place, drag-move,
   * resize, delete, velocity — ends here as a single op. The server applies it with
   * the same `applyNoteOp` this client does, so peers cannot diverge.
   */
  mutateNotes: (trackId: string, mut: NoteOp) => void;
  setAutomation: (trackId: string, lane: AutomationLane) => void;
  updateAutomationSettings: (trackId: string, settings: Track['automationSettings']) => void;
  updateTransport: (patch: Partial<Pick<TransportState, 'playing' | 'bpm' | 'position' | 'mode' | 'loopRange' | 'locators'>>) => void;
  setTrackMeta: (trackId: string, patch: { muted?: boolean; solo?: boolean; color?: string | null; volume?: number; name?: string }) => void;
  /** Replace a track's effects configuration (reverb send, …). */
  setTrackFx: (trackId: string, fx: TrackFx) => void;
  addTrack: (track: Track) => void;
  removeTrack: (trackId: string) => void;
  resizePattern: (bars: number) => void;
  changeSnapResolution: (resolution: import('@collab/shared').SnapResolution) => void;
  reorderTrack: (trackId: string, direction: 'up' | 'down') => void;
  saveSnapshot: () => void;
  loadSnapshot: (snapshotId: string) => void;
  addPattern: () => void;
  removePattern: (patternId: string) => void;
  reorderSong: (newOrder: string[]) => void;
  renamePattern: (patternId: string, name: string) => void;
  updateCursor: (trackId: string | null, step: number | null) => void;
  undo: () => void;
  redo: () => void;
}

interface HistoryEntry {
  type: 'note.mutate' | 'track.add' | 'track.remove' | 'pattern.resize' | 'pattern.reordered';
  before: RoomState;
  after: RoomState;
  payload: any; // Original message payload for redo
  removedTrack?: Track;
  /** True when the entry changes grid resolution — undo/redo can't invert it server-side. */
  skipServerSync?: boolean;
  /** Timestamp of last record — used for time-window merge (one gesture = one undo step). */
  timestamp?: number;
}

export function useRoom(roomId: string, userId: string, userName: string, password?: string): RoomApi {
  const [room, setRoom] = useState<RoomState | null>(null);
  const [users, setUsers] = useState<PresenceUser[]>([]);
  const [status, setStatus] = useState<ConnectionStatus>('connecting');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // Auto-dismiss timer for transient notices (see the 'error' handler below).
  const noticeTimerRef = useRef<number | null>(null);
  const [snapshotId, setSnapshotId] = useState<string | null>(null);
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const socketRef = useRef<SyncSocket | null>(null);
  // Mirror of `room` for use inside socket callbacks (which close over state).
  const roomRef = useRef<RoomState | null>(null);

  // Keep the ref in lockstep with `room` so callbacks that read it (like
  // resolution changes never see a stale snapshot. Incremental handlers update
  // state via setRoom without touching this ref, which used to leave it stuck
  // at the last full sync — making resolution changes no-ops after any edit.
  useEffect(() => {
    roomRef.current = room;
  }, [room]);

  // Undo/redo history (client-side only, tracks local actions)
  const historyRef = useRef<HistoryEntry[]>([]);
  const historyIndexRef = useRef(-1);
  const MAX_HISTORY = 50;
  // Counter instead of boolean: a concurrent peer's broadcast can consume a
  // single boolean flag meant for our own action, causing spurious or missed
  // history entries. A counter survives N interleaved broadcasts.
  const ignoreBroadcastCountRef = useRef(0);

  useEffect(() => {
    roomRef.current = null;
    // Don't connect until the user has committed a name + room code (landing gate).
    if (!roomId || !userName) {
      setStatus('closed');
      setError(null);
      return;
    }
    // Fresh attempt: clear any error/notice from a previous connection.
    setError(null);
    setNotice(null);
    const socket = new SyncSocket(roomId, userId, userName, password, {
      onRoomSync: (state: RoomState) => {
        roomRef.current = state;
        setRoom(state);
      },
      onStatus: setStatus,
      onMessage: (msg: ServerMessage) => {
        switch (msg.type) {
          case 'presence.update':
            setUsers(msg.payload.users);
            break;
          case 'chat':
            setChatMessages((prev) => {
              const next = [...prev, msg.payload.message];
              return next.length > MAX_CHAT_MESSAGES ? next.slice(next.length - MAX_CHAT_MESSAGES) : next;
            });
            break;
          case 'note.mutate':
            setRoom((prev) => {
              if (!prev) return prev;
              // Record in history if this was our action (and not an undo/redo response).
              // The "before" snapshot already holds the prior note list, so undo is a
              // single `replace` — no per-step bookkeeping needed any more.
              if (msg.payload.by === userId && ignoreBroadcastCountRef.current > 0) {
                ignoreBroadcastCountRef.current--;
              } else if (msg.payload.by === userId) {
                recordHistory('note.mutate', prev, msg.payload);
              }
              const next = structuredClone(prev);
              const pattern = getCurrentPattern(next);
              const track = pattern.tracks.find((t) => t.id === msg.payload.trackId);
              if (track) {
                // Same function the server ran. Applying it here rather than trusting
                // a payload is what keeps the two sides from drifting apart.
                track.notes = applyNoteOp(track.notes ?? [], msg.payload.mut, totalSteps(pattern));
              }
              next.version = msg.payload.version;
              return next;
            });
            break;
          case 'automation.set':
            setRoom((prev) => {
              if (!prev) return prev;
              const next = structuredClone(prev);
              const pattern = getCurrentPattern(next);
              const track = pattern.tracks.find((t) => t.id === msg.payload.trackId);
              if (track) {
                const idx = track.automation.findIndex((l) => l.param === msg.payload.lane.param);
                if (idx >= 0) track.automation[idx] = msg.payload.lane;
                else track.automation.push(msg.payload.lane);
              }
              next.version = msg.payload.version;
              return next;
            });
            break;
          case 'transport.update':
            setRoom((prev) => {
              if (!prev) return prev;
              const next = structuredClone(prev);
              next.transport = msg.payload.transport;
              next.version = msg.payload.version;
              return next;
            });
            break;
          case 'track.meta':
            setRoom((prev) => {
              if (!prev) return prev;
              const next = structuredClone(prev);
              const pattern = getCurrentPattern(next);
              const track = pattern.tracks.find((t) => t.id === msg.payload.trackId);
              if (track) {
                if (msg.payload.muted !== undefined) track.muted = msg.payload.muted;
                if (msg.payload.solo !== undefined) track.solo = msg.payload.solo;
                // color: `null` clears it (the picker's × button); a string sets it.
                if (msg.payload.color !== undefined) track.color = msg.payload.color ?? undefined;
                if (msg.payload.volume !== undefined) track.volume = msg.payload.volume;
                if (msg.payload.name !== undefined) track.name = msg.payload.name;
              }
              next.version = msg.payload.version;
              return next;
            });
            break;
          case 'track.fx':
            setRoom((prev) => {
              if (!prev) return prev;
              const next = structuredClone(prev);
              const pattern = getCurrentPattern(next);
              const track = pattern.tracks.find((t) => t.id === msg.payload.trackId);
              if (track) track.fx = msg.payload.fx;
              next.version = msg.payload.version;
              return next;
            });
            break;
          case 'track.settings':
            setRoom((prev) => {
              if (!prev) return prev;
              const next = structuredClone(prev);
              const pattern = getCurrentPattern(next);
              const track = pattern.tracks.find((t) => t.id === msg.payload.trackId);
              if (track) {
                if (msg.payload.settings === null) delete track.automationSettings;
                else track.automationSettings = msg.payload.settings;
              }
              next.version = msg.payload.version;
              return next;
            });
            break;
          case 'track.added':
            setRoom((prev) => {
              if (!prev) return prev;
              // Record in history if this was our action (and not an undo/redo response)
              if (msg.payload.by === userId && prev && ignoreBroadcastCountRef.current > 0) {
                ignoreBroadcastCountRef.current--;
              } else if (msg.payload.by === userId && prev) {
                recordHistory('track.add', prev, msg.payload);
              }
              const next = structuredClone(prev);
              const pattern = getCurrentPattern(next);
              // Avoid duplicates (e.g. after resync).
              if (!pattern.tracks.some((t) => t.id === msg.payload.track.id)) {
                pattern.tracks.push(msg.payload.track);
              }
              next.version = msg.payload.version;
              return next;
            });
            break;
          case 'track.removed':
            setRoom((prev) => {
              if (!prev) return prev;
              // Record in history if this was our action (and not an undo/redo response)
              if (msg.payload.by === userId && prev && ignoreBroadcastCountRef.current > 0) {
                ignoreBroadcastCountRef.current--;
              } else if (msg.payload.by === userId && prev) {
                recordHistory('track.remove', prev, msg.payload);
              }
              const next = structuredClone(prev);
              const pattern = getCurrentPattern(next);
              pattern.tracks = pattern.tracks.filter((t) => t.id !== msg.payload.trackId);
              next.version = msg.payload.version;
              return next;
            });
            break;
          case 'pattern.resized':
            setRoom((prev) => {
              if (!prev) return prev;
              // Record in history if this was our action (and not an undo/redo response)
              if (msg.payload.by === userId && prev && ignoreBroadcastCountRef.current > 0) {
                ignoreBroadcastCountRef.current--;
              } else if (msg.payload.by === userId && prev) {
                recordHistory('pattern.resize', prev, msg.payload);
                // Resolution changes can't be inverted by the server (it would
                // re-resample an already-resampled pattern), so mark them.
                const newRes = msg.payload.pattern?.stepsPerBar;
                const oldRes = getCurrentPattern(prev).stepsPerBar;
                if (newRes !== undefined && newRes !== oldRes) {
                  historyRef.current[historyRef.current.length - 1].skipServerSync = true;
                }
              }
              const next = structuredClone(prev);
              // Update the first pattern in place (song mode may have multiple)
              const pattern = getCurrentPattern(next);
              Object.assign(pattern, msg.payload.pattern);
              next.version = msg.payload.version;
              return next;
            });
            break;
          case 'pattern.reordered':
            setRoom((prev) => {
              if (!prev) return prev;
              // Record in history if this was our action (and not an undo/redo response)
              if (msg.payload.by === userId && prev && ignoreBroadcastCountRef.current > 0) {
                ignoreBroadcastCountRef.current--;
              } else if (msg.payload.by === userId && prev) {
                recordHistory('pattern.reordered', prev, msg.payload);
              }
              const next = structuredClone(prev);
              const pattern = getCurrentPattern(next);
              pattern.tracks = msg.payload.tracks;
              next.version = msg.payload.version;
              return next;
            });
            break;
          case 'snapshot.saved':
            setSnapshotId(msg.payload.snapshotId);
            break;
          case 'snapshot.loaded':
            roomRef.current = msg.payload.room;
            setRoom(msg.payload.room);
            break;
          case 'room.state':
            // Full state push (pattern add/remove/rename, song reorder, password).
            roomRef.current = msg.payload.room;
            setRoom(msg.payload.room);
            break;
          case 'error': {
            // Server rejected something. Two distinct cases:
            //  - Join failed (bad/missing password): fatal — surface it instead of
            //    hanging on "Connecting…", and close the socket.
            //  - Rejection mid-session (e.g. note_overlap, unknown_track): transient —
            //    show a self-dismissing notice so the user sees WHY their action did
            //    nothing. This used to be invisible: `error` was only rendered when
            //    room === null, so a rejected placement looked identical to a dead UI.
            const text = msg.payload.message || msg.payload.code;
            if (!roomRef.current) {
              setError(text);
              setStatus('closed');
              socket.close(); // no point staying connected when we were rejected
            } else {
              setNotice(text);
              if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
              noticeTimerRef.current = window.setTimeout(() => {
                setNotice(null);
                noticeTimerRef.current = null;
              }, 5000);
            }
            break;
          }
          default:
            break;
        }
      },
    });
    socketRef.current = socket;
    socket.connect();
    return () => {
      roomRef.current = null;
      if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
      socket.close();
    };
  }, [roomId, userId, userName]);

  const send = useCallback((msg: Parameters<SyncSocket['send']>[0]) => {
    socketRef.current?.send(msg);
  }, []);

  const mutateNotes = useCallback((trackId: string, mut: NoteOp) => {
    send({ type: 'note.mutate', payload: { trackId, mut } });
  }, [send]);

  const setAutomation = useCallback((trackId: string, lane: AutomationLane) => {
    send({ type: 'automation.set', payload: { trackId, lane } });
  }, [send]);

  /**
   * Update a track's automation settings (snap quantization). Server-authoritative:
   * this used to mutate local state only with a bumped version, which left peers
   * on stale settings and desynced the version counter. The broadcast applies it
   * everywhere exactly once.
   */
  const updateAutomationSettings = useCallback((trackId: string, settings: Track['automationSettings']) => {
    send({ type: 'track.settings', payload: { trackId, settings: settings ?? null } });
  }, [send]);

  const updateCursor = useCallback((trackId: string | null, step: number | null) => {
    send({ type: 'cursor.update', payload: { trackId, step } });
  }, [send]);

  const sendChat = useCallback((text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    send({ type: 'chat.send', payload: { text: trimmed.slice(0, 280) } });
  }, [send]);

  const updateTransport = useCallback((patch: Partial<Pick<TransportState, 'playing' | 'bpm' | 'position' | 'mode' | 'loopRange' | 'locators'>>) => {
    send({ type: 'transport.update', payload: patch });
  }, [send]);

  const setTrackMeta = useCallback((trackId: string, patch: { muted?: boolean; solo?: boolean; color?: string | null; volume?: number; name?: string }) => {
    send({ type: 'track.meta', payload: { trackId, ...patch } });
  }, [send]);

  const setTrackFx = useCallback((trackId: string, fx: TrackFx) => {
    send({ type: 'track.fx', payload: { trackId, fx } });
  }, [send]);

  const addTrack = useCallback((track: Track) => {
    send({ type: 'track.add', payload: { track } });
  }, [send]);

  const removeTrack = useCallback((trackId: string) => {
    send({ type: 'track.remove', payload: { trackId } });
  }, [send]);

  const resizePattern = useCallback((bars: number) => {
    send({ type: 'pattern.resize', payload: { bars } });
  }, [send]);

  const changeSnapResolution = useCallback((resolution: import('@collab/shared').SnapResolution) => {
    if (!roomRef.current) return;
    const pattern = getCurrentPattern(roomRef.current);
    send({ type: 'pattern.resize', payload: { bars: pattern.bars, snapResolution: resolution } });
  }, [send]);

  const reorderTrack = useCallback((trackId: string, direction: 'up' | 'down') => {
    if (!room) return;
    const pattern = getCurrentPattern(room);
    const tracks = [...pattern.tracks];
    const currentIndex = tracks.findIndex(t => t.id === trackId);
    if (currentIndex === -1) return;

    const targetIndex = direction === 'up' ? currentIndex - 1 : currentIndex + 1;
    if (targetIndex < 0 || targetIndex >= tracks.length) return; // Can't move past boundaries

    // Swap tracks in the array
    [tracks[currentIndex], tracks[targetIndex]] = [tracks[targetIndex], tracks[currentIndex]];

    send({ type: 'pattern.reordered', payload: { by: userId, tracks } });
  }, [room, userId, send]);

  const saveSnapshot = useCallback(() => {
    send({ type: 'snapshot.save', payload: {} });
  }, [send]);

  const loadSnapshot = useCallback((snapshotId: string) => {
    send({ type: 'snapshot.load', payload: { snapshotId } });
  }, [send]);

  // --- Song Mode Actions ---------------------------------------------------

  /**
   * Duplicate the current track layout into a fresh empty pattern. Notes are reset
   * explicitly — this used to clear `steps`/`velocities` but not `notes`, so a new
   * pattern silently inherited pattern 1's piano notes.
   */
  const addPattern = useCallback(() => {
    if (!room) return;
    const stamp = () => `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const newPattern = {
      id: `pattern_${stamp()}`,
      name: `Pattern ${room.patterns.length + 1}`,
      bars: 2,
      stepsPerBar: 16,
      tracks: room.patterns[0]?.tracks.map((t) => ({
        ...t,
        id: `track_${stamp()}`,
        notes: [],
      })) ?? [],
    };
    send({ type: 'pattern.add', payload: { pattern: newPattern } });
  }, [room, send]);

  const removePattern = useCallback((patternId: string) => {
    send({ type: 'pattern.remove', payload: { patternId } });
  }, [send]);

  const reorderSong = useCallback((newOrder: string[]) => {
    send({ type: 'song.reorder', payload: { songOrder: newOrder } });
  }, [send]);

  const renamePattern = useCallback((patternId: string, name: string) => {
    send({ type: 'pattern.rename', payload: { patternId, name } });
  }, [send]);

  // --- Undo/Redo -----------------------------------------------------------

  /**
   * Record a local action so undo can invert it. The "after" state is computed by
   * running the same mutator the server ran, which for notes is one line — there is
   * no separate per-step undo shape to maintain any more.
   */
  const recordHistory = (type: HistoryEntry['type'], before: RoomState, payload: any) => {
    // Truncate any redo history beyond current index
    historyRef.current = historyRef.current.slice(0, historyIndexRef.current + 1);

    // Compute the "after" state by applying the action to "before"
    const after = structuredClone(before);
    switch (type) {
      case 'note.mutate': {
        const pattern = getCurrentPattern(after);
        const track = pattern.tracks.find((t) => t.id === payload.trackId);
        if (track) track.notes = applyNoteOp(track.notes ?? [], payload.mut, totalSteps(pattern));
        break;
      }
      case 'track.add': {
        const pattern = getCurrentPattern(after);
        pattern.tracks.push(payload.track);
        break;
      }
      case 'track.remove': {
        const pattern = getCurrentPattern(after);
        pattern.tracks = pattern.tracks.filter((t) => t.id !== payload.trackId);
        break;
      }
      case 'pattern.resize': {
        const pattern = getCurrentPattern(after);
        Object.assign(pattern, payload.pattern);
        break;
      }
      case 'pattern.reordered': {
        const pattern = getCurrentPattern(after);
        pattern.tracks = payload.tracks;
        break;
      }
    }

    // Deduplicate: skip if the last entry is identical (can happen with StrictMode double-mounts)
    const lastEntry = historyRef.current[historyRef.current.length - 1];
    if (lastEntry && lastEntry.type === type && JSON.stringify(lastEntry.payload) === JSON.stringify(payload)) {
      return; // Already recorded this exact action
    }

    // Time-window merge: if the last entry is the same type and track, and was
    // recorded < 400ms ago, overwrite its `after` instead of pushing a new entry.
    // This makes one continuous gesture (paint drag, move drag) into one undo step
    // instead of flooding the 50-entry stack with one entry per cell crossed.
    const now = Date.now();
    if (lastEntry
      && lastEntry.type === type
      && payload.trackId === lastEntry.payload?.trackId
      && now - (lastEntry.timestamp ?? 0) < 400) {
      lastEntry.after = after;
      lastEntry.payload = payload;
      lastEntry.timestamp = now;
      return;
    }

    const removedTrack = type === 'track.remove'
      ? getCurrentPattern(before).tracks.find((t) => t.id === payload.trackId)
      : undefined;
    historyRef.current.push({ type, before: structuredClone(before), after: structuredClone(after), payload, removedTrack: removedTrack ? structuredClone(removedTrack) : undefined, timestamp: now });
    historyIndexRef.current = historyRef.current.length - 1;

    // Cap history size
    if (historyRef.current.length > MAX_HISTORY) {
      historyRef.current.shift();
      historyIndexRef.current--;
    }
  };

  const undo = useCallback(() => {
    if (historyIndexRef.current < 0) return;
    const entry = historyRef.current[historyIndexRef.current];
    if (!entry) return;

    // Restore the "before" state locally
    setRoom(entry.before);
    historyIndexRef.current--;

    // Increment counter so the broadcast from our inverse action is ignored.
    ignoreBroadcastCountRef.current++;

    // Resolution changes are restored locally only — sending a bars-only
    // resize would re-resample the pattern against the server's current grid.
    if (entry.skipServerSync) return;

    // Send the inverse action to the server
    switch (entry.type) {
      case 'note.mutate': {
        // One `replace` restores the whole list. The prior notes live in `before`,
        // so this needs no extra bookkeeping — and it is exact, where inverting each
        // op individually would have to guess at what claiming removed.
        const before = getCurrentPattern(entry.before);
        const track = before.tracks.find((t) => t.id === entry.payload.trackId);
        if (track) {
          send({ type: 'note.mutate', payload: { trackId: track.id, mut: { op: 'replace', notes: track.notes } } });
        }
        break;
      }
      case 'track.add':
        send({ type: 'track.remove', payload: { trackId: entry.payload.track.id } });
        break;
      case 'track.remove':
        if (entry.removedTrack) {
          send({ type: 'track.add', payload: { track: structuredClone(entry.removedTrack) } });
        }
        break;
      case 'pattern.resize':
        // Carry the resolution too, or undoing a 16↔32 switch would leave the
        // server on the new grid while this client shows the old one.
        send({ type: 'pattern.resize', payload: { bars: getCurrentPattern(entry.before).bars, stepsPerBar: getCurrentPattern(entry.before).stepsPerBar } });
        break;
      case 'pattern.reordered':
        // Send the original tracks array (before state) to restore order
        send({ type: 'pattern.reordered', payload: { by: userId, tracks: getCurrentPattern(entry.before).tracks } });
        break;
    }
  }, [send, userId]);

  const redo = useCallback(() => {
    if (historyIndexRef.current >= historyRef.current.length - 1) return;
    historyIndexRef.current++;
    const entry = historyRef.current[historyIndexRef.current];
    if (!entry) return;

    // Restore the "after" state locally
    setRoom(entry.after);

    // Increment counter so the broadcast from our re-sent action is ignored.
    ignoreBroadcastCountRef.current++;

    // Resolution changes are restored locally only (see undo).
    if (entry.skipServerSync) return;

    // Re-send the original action to the server
    switch (entry.type) {
      case 'note.mutate':
        send({ type: 'note.mutate', payload: entry.payload });
        break;
      case 'track.add':
        send({ type: 'track.add', payload: { track: entry.payload.track } });
        break;
      case 'track.remove':
        send({ type: 'track.remove', payload: { trackId: entry.payload.trackId } });
        break;
      case 'pattern.resize':
        send({ type: 'pattern.resize', payload: { bars: getCurrentPattern(entry.after).bars, stepsPerBar: getCurrentPattern(entry.after).stepsPerBar } });
        break;
      case 'pattern.reordered':
        // Re-send the reordered tracks array
        send({ type: 'pattern.reordered', payload: entry.payload });
        break;
    }
  }, [send]);

  return { room, users, status, error, notice, snapshotId, chatMessages, sendChat, mutateNotes, setAutomation, updateAutomationSettings, updateCursor, updateTransport, setTrackMeta, setTrackFx, addTrack, removeTrack, resizePattern, changeSnapResolution, reorderTrack, saveSnapshot, loadSnapshot, addPattern, removePattern, reorderSong, renamePattern, undo, redo };
}

/** Stable per-tab user id (survives reloads via sessionStorage). */
export function getOrCreateUserId(): string {
  const key = 'collab-user-id';
  const popoutUser = new URLSearchParams(location.search).get('popoutUser');
  if (popoutUser) {
    sessionStorage.setItem(key, popoutUser);
  }
  let id = sessionStorage.getItem(key);
  if (!id) {
    id = `user_${Math.random().toString(36).slice(2, 10)}`;
    sessionStorage.setItem(key, id);
  }
  return id;
}

/**
 * Room code from the URL (?room=XXX), if present. This is the "share code" —
 * the same 6-char string that appears in share links. Returns null when there
 * is no code in the URL (fresh visit / landing page).
 */
export function getRoomCodeFromUrl(): string | null {
  const fromUrl = new URLSearchParams(location.search).get('room');
  return fromUrl ? fromUrl.toUpperCase() : null;
}

/** Persist the active room code and put it in the URL so the address bar is shareable. */
export function setRoomCodeInUrl(code: string): void {
  const params = new URLSearchParams(location.search);
  params.set('room', code);
  history.replaceState(null, '', `${location.pathname}?${params}`);
}

/** Stable per-tab display name (survives reloads via sessionStorage). */
export function getStoredUserName(): string | null {
  return sessionStorage.getItem('collab-user-name');
}

export function setStoredUserName(name: string): void {
  sessionStorage.setItem('collab-user-name', name);
}

export { createDefaultPattern, createDefaultTransport };