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
 * see StepGrid.tsx. Automation drags update a local ref and throttle-send,
 * so dragging doesn't re-render the grid either.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { applyStepNotes, applyStepNotesBatch, getCurrentPattern, mergeNotes, noteLen, resampleNotes, resizeNotes } from '@collab/shared';
import type {
  AutomationLane,
  ChatMessage,
  PresenceUser,
  RoomState,
  ServerMessage,
  StepNote,
  Track,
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
  /** Server-reported error (e.g. join rejected for a bad password). Null when healthy. */
  error: string | null;
  /** Chat messages for this room session (ephemeral, capped at MAX_CHAT). */
  chatMessages: ChatMessage[];
  sendChat: (text: string) => void;
  /** Latest snapshot id saved by this client (null until first save). */
  snapshotId: string | null;
  /** Send a step toggle. `on` omitted = flip. */
  toggleStep: (trackId: string, step: number, on?: boolean) => void;
  setVelocity: (trackId: string, step: number, velocity: number) => void;
  /** Replace the full note list starting at one step of a pitched track. */
  setStepNotes: (trackId: string, step: number, notes: StepNote[]) => void;
  /**
   * Commit a changed note layout for a piano track — used by the piano roll's
   * edge-resize drag, which can move several start steps at once. `next` is the
   * complete per-step note list; every step whose list differs gets a note.set.
   */
  setTrackNotes: (trackId: string, next: StepNote[][]) => void;
  setAutomation: (trackId: string, lane: AutomationLane) => void;
  updateAutomationSettings: (trackId: string, settings: Track['automationSettings']) => void;
  updateTransport: (patch: Partial<Pick<TransportState, 'playing' | 'bpm' | 'position' | 'mode'>>) => void;
  setTrackMeta: (trackId: string, patch: { muted?: boolean; volume?: number; name?: string }) => void;
  addTrack: (track: Track) => void;
  removeTrack: (trackId: string) => void;
  resizePattern: (bars: number) => void;
  changeResolution: (stepsPerBar: number) => void;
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
  type: 'step.toggle' | 'velocity.set' | 'note.set' | 'note.set.batch' | 'track.add' | 'track.remove' | 'pattern.resize' | 'pattern.reordered';
  before: RoomState;
  after: RoomState;
  payload: any; // Original message payload for redo
  /**
   * For note.set: the prior note list of every step the change touched. A single
   * edge-resize can move several start steps, so undo has to restore all of them.
   */
  undoNotes?: { step: number; notes: StepNote[] }[];
  /** True when the entry changes grid resolution — undo/redo can't invert it server-side. */
  skipServerSync?: boolean;
}

/** Resize an array to `len`, padding with `fill` or truncating. */
function resizeArray<T>(arr: T[], len: number, fill: T): T[] {
  if (arr.length === len) return arr;
  if (arr.length < len) return [...arr, ...Array.from({ length: len - arr.length }, () => fill)];
  return arr.slice(0, len);
}

export function useRoom(roomId: string, userId: string, userName: string, password?: string): RoomApi {
  const [room, setRoom] = useState<RoomState | null>(null);
  const [users, setUsers] = useState<PresenceUser[]>([]);
  const [status, setStatus] = useState<ConnectionStatus>('connecting');
  const [error, setError] = useState<string | null>(null);
  const [snapshotId, setSnapshotId] = useState<string | null>(null);
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const socketRef = useRef<SyncSocket | null>(null);
  // Mirror of `room` for use inside socket callbacks (which close over state).
  const roomRef = useRef<RoomState | null>(null);

  // Undo/redo history (client-side only, tracks local actions)
  const historyRef = useRef<HistoryEntry[]>([]);
  const historyIndexRef = useRef(-1);
  const MAX_HISTORY = 50;
  // Flag to ignore the next broadcast that matches our undo/redo action
  const ignoreNextBroadcastRef = useRef(false);

  useEffect(() => {
    roomRef.current = null;
    // Don't connect until the user has committed a name + room code (landing gate).
    if (!roomId || !userName) {
      setStatus('closed');
      setError(null);
      return;
    }
    // Fresh attempt: clear any error from a previous connection.
    setError(null);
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
          case 'step.toggle':
            setRoom((prev) => {
              if (!prev) return prev;
              // Record in history if this was our action (and not an undo/redo response)
              if (msg.payload.by === userId && prev && !ignoreNextBroadcastRef.current) {
                recordHistory('step.toggle', prev, msg.payload);
              }
              ignoreNextBroadcastRef.current = false;
              const next = structuredClone(prev);
              const pattern = getCurrentPattern(next);
              const track = pattern.tracks.find((t) => t.id === msg.payload.trackId);
              if (track) track.steps[msg.payload.step] = msg.payload.on ?? !track.steps[msg.payload.step];
              next.version = msg.payload.version;
              return next;
            });
            break;
          case 'velocity.set':
            setRoom((prev) => {
              if (!prev) return prev;
              // Record in history if this was our action (and not an undo/redo response)
              if (msg.payload.by === userId && prev && !ignoreNextBroadcastRef.current) {
                recordHistory('velocity.set', prev, msg.payload);
              }
              ignoreNextBroadcastRef.current = false;
              const next = structuredClone(prev);
              const pattern = getCurrentPattern(next);
              const track = pattern.tracks.find((t) => t.id === msg.payload.trackId);
              if (track) track.velocities[msg.payload.step] = msg.payload.velocity;
              next.version = msg.payload.version;
              return next;
            });
            break;
          case 'note.set':
            setRoom((prev) => {
              if (!prev) return prev;
              // Record in history if this was our action (and not an undo/redo response)
              if (msg.payload.by === userId && prev && !ignoreNextBroadcastRef.current) {
                const pattern = getCurrentPattern(prev);
                const track = pattern.tracks.find((t) => t.id === msg.payload.trackId);
                const priorNotes = track?.notes?.[msg.payload.step] ?? [];
                recordHistory('note.set', prev, msg.payload, [{ step: msg.payload.step, notes: priorNotes }]);
              }
              ignoreNextBroadcastRef.current = false;
              const next = structuredClone(prev);
              const pattern = getCurrentPattern(next);
              const track = pattern.tracks.find((t) => t.id === msg.payload.trackId);
              if (track && track.kind === 'piano') {
                applyStepNotes(track, msg.payload.step, msg.payload.notes);
              }
              next.version = msg.payload.version;
              return next;
            });
            break;
          case 'note.set.batch':
            setRoom((prev) => {
              if (!prev) return prev;
              if (msg.payload.by === userId && !ignoreNextBroadcastRef.current) {
                const pattern = getCurrentPattern(prev);
                const track = pattern.tracks.find((t) => t.id === msg.payload.trackId);
                const prior = msg.payload.changes.map((c: { step: number }) => ({
                  step: c.step,
                  notes: track?.notes?.[c.step] ?? [],
                }));
                recordHistory('note.set.batch', prev, msg.payload, prior);
              }
              ignoreNextBroadcastRef.current = false;
              const next = structuredClone(prev);
              const pattern = getCurrentPattern(next);
              const track = pattern.tracks.find((t) => t.id === msg.payload.trackId);
              if (track && track.kind === 'piano') {
                applyStepNotesBatch(track, msg.payload.changes);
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
                if (msg.payload.volume !== undefined) track.volume = msg.payload.volume;
                if (msg.payload.name !== undefined) track.name = msg.payload.name;
              }
              next.version = msg.payload.version;
              return next;
            });
            break;
          case 'track.added':
            setRoom((prev) => {
              if (!prev) return prev;
              // Record in history if this was our action (and not an undo/redo response)
              if (msg.payload.by === userId && prev && !ignoreNextBroadcastRef.current) {
                recordHistory('track.add', prev, msg.payload);
              }
              ignoreNextBroadcastRef.current = false;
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
              if (msg.payload.by === userId && prev && !ignoreNextBroadcastRef.current) {
                recordHistory('track.remove', prev, msg.payload);
              }
              ignoreNextBroadcastRef.current = false;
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
              if (msg.payload.by === userId && prev && !ignoreNextBroadcastRef.current) {
                recordHistory('pattern.resize', prev, msg.payload);
                // Resolution changes can't be inverted by the server (it would
                // re-resample an already-resampled pattern), so mark them.
                const newRes = msg.payload.pattern?.stepsPerBar;
                const oldRes = getCurrentPattern(prev).stepsPerBar;
                if (newRes !== undefined && newRes !== oldRes) {
                  historyRef.current[historyRef.current.length - 1].skipServerSync = true;
                }
              }
              ignoreNextBroadcastRef.current = false;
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
              if (msg.payload.by === userId && prev && !ignoreNextBroadcastRef.current) {
                recordHistory('pattern.reordered', prev, msg.payload);
              }
              ignoreNextBroadcastRef.current = false;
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
          case 'error':
            // Server rejected something — most importantly a join (bad/missing
            // password). Surface it instead of hanging on "Connecting…".
            setError(msg.payload.message || msg.payload.code);
            // A failed join means we never got into the room; stop pretending to
            // connect. Transient errors after a successful join keep the socket
            // open and leave status alone.
            if (!roomRef.current) {
              setStatus('closed');
              socket.close(); // no point staying connected when we were rejected
            }
            break;
          default:
            break;
        }
      },
    });
    socketRef.current = socket;
    socket.connect();
    return () => {
      roomRef.current = null;
      socket.close();
    };
  }, [roomId, userId, userName]);

  const send = useCallback((msg: Parameters<SyncSocket['send']>[0]) => {
    socketRef.current?.send(msg);
  }, []);

  const toggleStep = useCallback((trackId: string, step: number, on?: boolean) => {
    send({ type: 'step.toggle', payload: { trackId, step, on } });
  }, [send]);

  const setVelocity = useCallback((trackId: string, step: number, velocity: number) => {
    send({ type: 'velocity.set', payload: { trackId, step, velocity } });
  }, [send]);

  const setStepNotes = useCallback((trackId: string, step: number, notes: StepNote[]) => {
    send({ type: 'note.set', payload: { trackId, step, notes } });
  }, [send]);

  /**
   * Commit a whole note layout as ONE batched message. Diffing against the
   * current list means an edge-resize that only changed one note's length still
   * sends exactly the steps it touched — no flooding the server (and history)
   * with unchanged ones.
   *
   * Batched rather than one `note.set` per step because a resize can move a
   * note's start backwards, which clears one step and writes another. Applied
   * separately those leave the mirrored grid lit over steps no note covers (the
   * original note appears to survive underneath); applied together the mirror is
   * recomputed once over the whole affected range.
   */
  const setTrackNotes = useCallback((trackId: string, next: StepNote[][]) => {
    const pattern = roomRef.current ? getCurrentPattern(roomRef.current) : null;
    const track = pattern?.tracks.find((t) => t.id === trackId);
    if (!track || track.kind !== 'piano') return;
    const changes: { step: number; notes: StepNote[] }[] = [];
    for (let step = 0; step < next.length; step++) {
      const before = track.notes?.[step] ?? [];
      const after = next[step]!;
      if (JSON.stringify(before) === JSON.stringify(after)) continue;
      changes.push({ step, notes: after });
    }
    if (changes.length === 0) return;
    send({ type: 'note.set.batch', payload: { trackId, changes } });
  }, [send]);

  const setAutomation = useCallback((trackId: string, lane: AutomationLane) => {
    send({ type: 'automation.set', payload: { trackId, lane } });
  }, [send]);

  const updateAutomationSettings = useCallback((trackId: string, settings: Track['automationSettings']) => {
    // Update local room state optimistically.
    // TODO: Add server message type for cross-client sync in future iteration.
    if (!room) return;

    const pattern = getCurrentPattern(room);
    const trackIndex = pattern.tracks.findIndex(t => t.id === trackId);
    if (trackIndex === -1) return;

    // Create updated room state with new automation settings.
    const updatedTracks = pattern.tracks.map((t, i) =>
      i === trackIndex ? { ...t, automationSettings: settings } : t
    );

    const updatedPattern = { ...pattern, tracks: updatedTracks };
    const updatedPatterns = room.patterns.map(p =>
      p.id === pattern.id ? updatedPattern : p
    );

    // Update local state (this will trigger re-render).
    setRoom(prev => prev ? {
      ...prev,
      patterns: updatedPatterns,
      version: prev.version + 1
    } : null);
  }, [room, setRoom]);

  const updateCursor = useCallback((trackId: string | null, step: number | null) => {
    send({ type: 'cursor.update', payload: { trackId, step } });
  }, [send]);

  const sendChat = useCallback((text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    send({ type: 'chat.send', payload: { text: trimmed.slice(0, 280) } });
  }, [send]);

  const updateTransport = useCallback((patch: Partial<Pick<TransportState, 'playing' | 'bpm' | 'position'>>) => {
    send({ type: 'transport.update', payload: patch });
  }, [send]);

  const setTrackMeta = useCallback((trackId: string, patch: { muted?: boolean; volume?: number; name?: string }) => {
    send({ type: 'track.meta', payload: { trackId, ...patch } });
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

  const changeResolution = useCallback((stepsPerBar: number) => {
    if (!room) return;
    const pattern = getCurrentPattern(room);
    if (pattern.stepsPerBar === stepsPerBar) return;

    // Optimistic local update — the server applies the same stretch/decimate
    // and broadcasts 'pattern.resized' back to everyone.
    setRoom((prev) => {
      if (!prev) return prev;
      const next = structuredClone(prev);
      const pat = getCurrentPattern(next);

      const oldStepsPerBar = pat.stepsPerBar;
      const newTotalSteps = pat.bars * stepsPerBar;

      // Mirrors the server's pattern.resize handling exactly — note lengths and
      // merges included. Keep the two in sync or peers see different patterns.
      for (const track of pat.tracks) {
        const prevLen = track.steps.length;
        if (stepsPerBar > oldStepsPerBar) {
          // Upsample: insert empty steps between existing ones, stretching note
          // lengths by the same ratio so held notes keep their musical span.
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

          track.steps = resizeArray(newSteps, newTotalSteps, false);
          track.velocities = resizeArray(newVels, newTotalSteps, 0.8);
          if (track.kind === 'piano') track.notes = resizeNotes(newNotes, newTotalSteps);
        } else {
          // Downsample: a new step is active if any source step in its range was.
          const ratio = oldStepsPerBar / stepsPerBar;
          const newSteps: boolean[] = [];
          const newVels: number[] = [];
          const newNotes: StepNote[][] = [];

          for (let i = 0; i < newTotalSteps; i++) {
            const startIdx = i * ratio;
            const endIdx = Math.min(startIdx + ratio, prevLen);

            let isActive = false;
            let totalVel = 0;
            let count = 0;
            const source: StepNote[][] = [];
            for (let j = startIdx; j < endIdx; j++) {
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
          if (track.kind === 'piano') track.notes = resizeNotes(newNotes, newTotalSteps);
        }
      }

      pat.stepsPerBar = stepsPerBar;
      next.version++;
      return next;
    });

    // Sync to the server so every user's dropdown follows.
    send({ type: 'pattern.resize', payload: { bars: pattern.bars, stepsPerBar } });
  }, [room, send]);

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

  const addPattern = useCallback(() => {
    if (!room) return;
    const newPattern = {
      id: `pattern_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      name: `Pattern ${room.patterns.length + 1}`,
      bars: 2,
      stepsPerBar: 16,
      tracks: room.patterns[0]?.tracks.map((t) => ({
        ...t,
        id: `track_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        steps: new Array(t.steps.length).fill(false),
        velocities: new Array(t.velocities.length).fill(0.8),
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
   * `undoNotes` records the prior note list(s) so undo can invert a change. For
   * note.set it is one entry per touched step — an edge-resize can move several.
   */
  const recordHistory = (
    type: HistoryEntry['type'],
    before: RoomState,
    payload: any,
    undoNotes?: { step: number; notes: StepNote[] }[],
  ) => {
    // Truncate any redo history beyond current index
    historyRef.current = historyRef.current.slice(0, historyIndexRef.current + 1);

    // Compute the "after" state by applying the action to "before"
    const after = structuredClone(before);
    switch (type) {
      case 'step.toggle': {
        const pattern = getCurrentPattern(after);
        const track = pattern.tracks.find((t) => t.id === payload.trackId);
        if (track) track.steps[payload.step] = payload.on ?? !track.steps[payload.step];
        break;
      }
      case 'velocity.set': {
        const pattern = getCurrentPattern(after);
        const track = pattern.tracks.find((t) => t.id === payload.trackId);
        if (track) track.velocities[payload.step] = payload.velocity;
        break;
      }
      case 'note.set': {
        const pattern = getCurrentPattern(after);
        const track = pattern.tracks.find((t) => t.id === payload.trackId);
        if (track && track.kind === 'piano') applyStepNotes(track, payload.step, payload.notes);
        break;
      }
      case 'note.set.batch': {
        const pattern = getCurrentPattern(after);
        const track = pattern.tracks.find((t) => t.id === payload.trackId);
        if (track && track.kind === 'piano') applyStepNotesBatch(track, payload.changes);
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

    historyRef.current.push({ type, before: structuredClone(before), after: structuredClone(after), payload, undoNotes });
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

    // Set flag to ignore the broadcast that will result from our inverse action
    ignoreNextBroadcastRef.current = true;

    // Resolution changes are restored locally only — sending a bars-only
    // resize would re-resample the pattern against the server's current grid.
    if (entry.skipServerSync) return;

    // Send the inverse action to the server
    switch (entry.type) {
      case 'step.toggle':
        send({ type: 'step.toggle', payload: { trackId: entry.payload.trackId, step: entry.payload.step, on: !entry.payload.on } });
        break;
      case 'velocity.set':
        // We don't have the old velocity stored, so we can't perfectly undo this. Skip for now.
        break;
      case 'note.set':
      case 'note.set.batch':
        // Restore every step the change touched, not just the first — and as one
        // batch, so undoing a resize can't leave the mirror stale either.
        send({ type: 'note.set.batch', payload: { trackId: entry.payload.trackId, changes: entry.undoNotes ?? [] } });
        break;
      case 'track.add':
        send({ type: 'track.remove', payload: { trackId: entry.payload.track.id } });
        break;
      case 'track.remove':
        // We'd need to store the full track object to re-add it. Skip for now.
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

    // Set flag to ignore the broadcast that will result from our re-sent action
    ignoreNextBroadcastRef.current = true;

    // Resolution changes are restored locally only (see undo).
    if (entry.skipServerSync) return;

    // Re-send the original action to the server
    switch (entry.type) {
      case 'step.toggle':
        send({ type: 'step.toggle', payload: entry.payload });
        break;
      case 'velocity.set':
        send({ type: 'velocity.set', payload: entry.payload });
        break;
      case 'note.set':
        send({ type: 'note.set', payload: entry.payload });
        break;
      case 'note.set.batch':
        send({ type: 'note.set.batch', payload: entry.payload });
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

  return { room, users, status, error, snapshotId, chatMessages, sendChat, toggleStep, setVelocity, setStepNotes, setTrackNotes, setAutomation, updateAutomationSettings, updateCursor, updateTransport, setTrackMeta, addTrack, removeTrack, resizePattern, changeResolution, reorderTrack, saveSnapshot, loadSnapshot, addPattern, removePattern, reorderSong, renamePattern, undo, redo };
}

/** Stable per-tab user id (survives reloads via sessionStorage). */
export function getOrCreateUserId(): string {
  const key = 'collab-user-id';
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