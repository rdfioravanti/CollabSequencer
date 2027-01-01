/**
 * App — composition root. Wires together:
 *  - the landing gate (name + room code) before any network connection
 *  - the engine (created once, held in a ref — never re-created on re-render)
 *  - the room state hook (network bridge)
 *  - the UI components
 *
 * Flow: on first load we check for a stored name and a room code (from the URL
 * or sessionStorage). If either is missing we show the LandingPage; once the
 * user commits a name + code we connect. Arriving via a share link pre-fills
 * the code so the user only types their name.
 *
 * The engine <-> React boundary: the engine is created in a ref and pushed
 * state via effects. Components receive it as a prop but only ever call its
 * methods — they never subscribe to it in render. The one exception is the
 * Playhead component inside Timeline, which subscribes imperatively (see there).
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { totalSteps, getCurrentPattern, hasNotes } from '@collab/shared';
import { SequencerEngine } from './audio/engine.js';
import { TransportBar } from './components/TransportBar.js';
import { PresenceBar } from './components/PresenceBar.js';
import { ShareBar } from './components/ShareBar.js';
import { LandingPage } from './components/LandingPage.js';
import { DockLayout } from './components/layout/DockLayout.js';
import { WindowContent } from './components/WindowContent.js';
import type { WindowContentDeps } from './components/WindowContent.js';
import { useWindowManager, WINDOW_TITLES, REOPENABLE_TYPES } from './state/useWindowManager.js';
import type { WindowType } from './state/useWindowManager.js';
import {
  getRoomCodeFromUrl,
  getOrCreateUserId,
  getStoredUserName,
  setRoomCodeInUrl,
  setStoredUserName,
  useRoom,
} from './state/useRoom.js';

export default function App() {
  const popoutParams = new URLSearchParams(location.search);
  const popoutType = popoutParams.get('popout') as WindowType | null;
  const popoutTrackId = popoutParams.get('track');
  const userId = useRef(getOrCreateUserId()).current;

  // Gate state: null until the user has committed a name (+ room code).
  const [userName, setUserName] = useState<string | null>(() => getStoredUserName() ?? popoutParams.get('popoutName'));
  const [roomCode, setRoomCode] = useState<string | null>(() => getRoomCodeFromUrl());

  // Engine lives in a ref: created once, survives re-renders, never touched
  // by the React render cycle itself. Created lazily only once we're in a room
  // (no point spinning up an AudioContext on the landing page).
  const engineRef = useRef<SequencerEngine | null>(null);
  if (roomCode && userName && !engineRef.current) {
    engineRef.current = new SequencerEngine();
  }
  const engine = engineRef.current;

  // Retrieve password from sessionStorage if available (set during room entry)
  const roomPassword = typeof window !== 'undefined' ? sessionStorage.getItem('collab-room-password') ?? undefined : undefined;

  const { room, users, status, error: roomError, notice, snapshotId, chatMessages, sendChat, mutateNotes, setAutomation, updateAutomationSettings, updateCursor, updateTransport, setTrackMeta, setTrackFx, addTrack, removeTrack, resizePattern, changeSnapResolution, reorderTrack, saveSnapshot, loadSnapshot, addPattern, removePattern, reorderSong, renamePattern, undo, redo } =
    useRoom(roomCode ?? '', userId, userName ?? '', roomPassword);

  const [selectedTrackId, setSelectedTrackId] = useState<string | null>(() => popoutTrackId);
  const windowManager = useWindowManager();
  const [showWindowMenu, setShowWindowMenu] = useState(false);
  const [followPlayhead, setFollowPlayhead] = useState(false);
  // Piano-roll note selection, reported up so "Loop Selection" (L) can act on it.
  const [noteSelection, setNoteSelection] = useState<{ trackId: string; ids: string[] }>({ trackId: '', ids: [] });

  // Helper for cycling through tracks with Tab/Shift+Tab
  const cycleTrack = useCallback((direction: number) => {
    if (!room) return;
    const pattern = getCurrentPattern(room);
    if (pattern.tracks.length === 0) return;
    const currentIndex = pattern.tracks.findIndex(t => t.id === selectedTrackId);
    let nextIndex = currentIndex + direction;
    if (nextIndex < 0) nextIndex = pattern.tracks.length - 1;
    if (nextIndex >= pattern.tracks.length) nextIndex = 0;
    setSelectedTrackId(pattern.tracks[nextIndex].id);
  }, [room, selectedTrackId]);

  // Push room state into the engine whenever it changes. The engine diffs
  // internally (setTransport re-anchors only on real changes), so this is cheap.
  useEffect(() => {
    if (!room || !engine) return;
    const pattern = getCurrentPattern(room);
    engine.setPattern(pattern);
    engine.setTransport(room.transport);
  }, [room, engine]);

  // Snapshot share links: /?snapshot=<id> or /snapshot/<id> (redirected by the server).
  useEffect(() => {
    if (!roomCode) return;
    const snap = new URLSearchParams(location.search).get('snapshot');
    if (snap) loadSnapshot(snap);
  }, [roomCode, loadSnapshot]);

  const handleEnterRoom = (name: string, code: string, password?: string) => {
    setStoredUserName(name);
    setRoomCodeInUrl(code);
    // Store the password for this session — or clear any stale one from a
    // previous room so a leftover password can't reject this join.
    if (password) sessionStorage.setItem('collab-room-password', password);
    else sessionStorage.removeItem('collab-room-password');
    setUserName(name);
    setRoomCode(code);
  };

  // Derived room state (null-safe so it's fine before the landing gate)
  const pattern = room ? getCurrentPattern(room) : null;
  const selectedTrack = pattern?.tracks.find((t) => t.id === selectedTrackId) ?? null;
  const steps = pattern ? totalSteps(pattern) : 32;

  const handleSelectTrack = useCallback((trackId: string) => {
    setSelectedTrackId(trackId);
    // Selection is per-track; drop the old one so "Loop Selection" can't act on
    // a stale track's notes after switching.
    setNoteSelection({ trackId: '', ids: [] });
  }, []);

  // Open a window (from the Timeline context menu / dropdown). Track-scoped
  // types also select the track so selection-following windows stay in sync.
  const handleOpenWindow = useCallback((windowType: WindowType, trackId?: string) => {
    if (trackId) setSelectedTrackId(trackId);
    windowManager.openWindow(windowType, undefined, trackId);
  }, [windowManager]);

  // Build the deps object for WindowContent — all room callbacks in one place.
  const windowContentDeps: WindowContentDeps = {
    windows: windowManager.state.windows,
    pattern,
    selectedTrack,
    steps,
    engine: engine!, // non-null asserted — landing gate guarantees this
    users,
    currentUserId: userId,
    chatMessages,
    onAddTrack: addTrack,
    onRemoveTrack: removeTrack,
    onResizePattern: resizePattern,
    onChangeSnapResolution: changeSnapResolution,
    onUpdateCursor: updateCursor,
    onSelectTrack: handleSelectTrack,
    onMutateNotes: mutateNotes,
    onSetAutomation: setAutomation,
    onUpdateAutomationSettings: updateAutomationSettings,
    onSetTrackMeta: setTrackMeta,
    onFxChange: setTrackFx,
    onSendChat: sendChat,
    patterns: room?.patterns ?? [],
    songOrder: room?.songOrder ?? [],
    currentPatternId: pattern?.id ?? null,
    onAddPattern: addPattern,
    onRemovePattern: removePattern,
    onReorderSong: reorderSong,
    onRenamePattern: renamePattern,
    onSeek: (position) => updateTransport({ position }),
    onLoopRangeChange: (range) => updateTransport({ loopRange: range }),
    loopRange: room?.transport.loopRange,
    onNoteSelectionChange: (trackId, ids) => setNoteSelection({ trackId, ids }),
    locators: room?.transport.locators,
    onLocatorsChange: (locators) => updateTransport({ locators }),
    followPlayhead,
    onOpenWindow: handleOpenWindow,
  };

  if (popoutType) {
    return (
      <div className="popout-pane">
        <WindowContent
          win={{ id: 'popout', type: popoutType, title: popoutType, region: 'left' }}
          deps={windowContentDeps}
        />
      </div>
    );
  }

  // Keyboard shortcuts: comprehensive control for power users
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;
      // Inside the piano roll, only the selection-scoped shortcuts apply — the
      // rest are handled by the editor itself (and would fight its own keys).
      const inPianoRoll = !!(e.target as HTMLElement)?.closest('.piano-roll-editor');
      if (inPianoRoll && e.key !== 'l') return;

      // Undo/Redo
      if ((e.ctrlKey || e.metaKey) && e.key === 'z' && !e.shiftKey) {
        e.preventDefault();
        undo();
      } else if ((e.ctrlKey || e.metaKey) && (e.key === 'Z' || e.key === 'y')) {
        e.preventDefault();
        redo();
      }
      // Play/Pause (Space)
      else if (e.key === ' ' && room) {
        e.preventDefault();
        updateTransport({ playing: !room.transport.playing });
      }
      // Rewind to start
      else if (e.key === 'Home' || ((e.ctrlKey || e.metaKey) && e.key === 'Backspace')) {
        e.preventDefault();
        updateTransport({ position: 0 });
      }
      // Seek back one bar
      else if (e.key === 'ArrowLeft' && room) {
        e.preventDefault();
        const newPos = Math.max(0, room.transport.position - 16);
        updateTransport({ position: newPos });
      }
      // Seek forward one bar
      else if (e.key === 'ArrowRight' && room) {
        e.preventDefault();
        const pattern = getCurrentPattern(room);
        const steps = totalSteps(pattern);
        const newPos = Math.min(steps - 1, room.transport.position + 16);
        updateTransport({ position: newPos });
      }
      // Mute/unmute selected track
      else if (e.key === 'm' && selectedTrack) {
        e.preventDefault();
        setTrackMeta(selectedTrack.id, { muted: !selectedTrack.muted });
      }
      // Solo/unsolo selected track
      else if (e.key === 's' && selectedTrack) {
        e.preventDefault();
        setTrackMeta(selectedTrack.id, { solo: !selectedTrack.solo });
      }
      // Loop Selection — set loop range from the piano roll's note selection
      else if (e.key === 'l' && room && noteSelection.ids.length > 0) {
        e.preventDefault();
        const pattern = getCurrentPattern(room);
        const notes = pattern?.tracks.find((t) => t.id === noteSelection.trackId)?.notes ?? [];
        const selected = notes.filter((n) => noteSelection.ids.includes(n.id));
        if (selected.length > 0) {
          const start = Math.min(...selected.map((n) => n.startStep));
          const end = Math.max(...selected.map((n) => n.startStep + n.len));
          updateTransport({ loopRange: { start, end } });
        }
      }
      // Delete selected track
      else if ((e.key === 'Delete' || e.key === 'Backspace') && selectedTrack) {
        e.preventDefault();
        removeTrack(selectedTrack.id);
      }
      // Decrease pattern bars
      else if (e.key === '[' && room) {
        e.preventDefault();
        const pattern = getCurrentPattern(room);
        const newBars = Math.max(1, pattern.bars - 1);
        resizePattern(newBars);
      }
      // Increase pattern bars
      else if (e.key === ']' && room) {
        e.preventDefault();
        const pattern = getCurrentPattern(room);
        const newBars = Math.min(16, pattern.bars + 1);
        resizePattern(newBars);
      }
      // Cycle tracks forward
      else if (e.key === 'Tab' && !e.shiftKey) {
        e.preventDefault();
        cycleTrack(1);
      }
      // Cycle tracks backward
      else if (e.key === 'Tab' && e.shiftKey) {
        e.preventDefault();
        cycleTrack(-1);
      }
      // Move selected track up
      else if (e.altKey && e.key === 'ArrowUp' && selectedTrack) {
        e.preventDefault();
        reorderTrack(selectedTrack.id, 'up');
      }
      // Move selected track down
      else if (e.altKey && e.key === 'ArrowDown' && selectedTrack) {
        e.preventDefault();
        reorderTrack(selectedTrack.id, 'down');
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [undo, redo, room, selectedTrack, updateTransport, setTrackMeta, removeTrack, resizePattern, reorderTrack, cycleTrack, noteSelection]);

  // --- Landing gate -----------------------------------------------------------
  // Must come AFTER every hook — React requires a stable hook order across
  // renders, and entering a room flips this condition.
  if (!userName || !roomCode || !engine) {
    return <LandingPage initialCode={getRoomCodeFromUrl() ?? ''} onEnter={handleEnterRoom} />;
  }

  return (
    <div className="app">
      <header className="app-header">
        <div className="app-header-brand">
          <h1>Collab Sequencer</h1>
          <div className="app-header-divider" />
          <span className="room-code" title="Share this code to invite others">
            {roomCode}
          </span>
        </div>
        <div className="app-header-actions">
        <div className="window-menu-wrap">
          <button
            className="btn-window-menu"
            onClick={() => setShowWindowMenu((v) => !v)}
            title="Open or restore a window"
          >
            ▦ Windows
          </button>
          {showWindowMenu && (
            <div className="window-menu">
              {REOPENABLE_TYPES.map((type) => (
                <button
                  key={type}
                  className="window-menu-item"
                  onClick={() => {
                    handleOpenWindow(type);
                    setShowWindowMenu(false);
                  }}
                >
                  {WINDOW_TITLES[type]}
                </button>
              ))}
              <div className="window-menu-divider" />
              <button
                className="window-menu-item"
                onClick={() => {
                  const name = prompt('Layout name');
                  if (name?.trim()) windowManager.savePreset(name.trim());
                  setShowWindowMenu(false);
                }}
              >
                Save Layout
              </button>
              {windowManager.state.layoutPresets.map((preset) => (
                <button
                  key={preset.id}
                  className="window-menu-item"
                  onClick={() => {
                    windowManager.applyPreset(preset);
                    setShowWindowMenu(false);
                  }}
                >
                  {preset.name}
                </button>
              ))}
            </div>
          )}
        </div>
        <button
          className="btn-leave-room"
          onClick={() => {
            // Warn if any track actually has notes placed.
            const pattern = room ? getCurrentPattern(room) : null;
            const hasNotesPlaced = pattern?.tracks.some(t => hasNotes(t.notes)) ?? false;
            if (hasNotesPlaced) {
              if (!confirm('Leaving the room will not save your changes. Continue?')) {
                return;
              }
            }
            // Clear URL params and reload to return to landing page.
            window.location.href = window.location.pathname;
          }}
          title="Leave this room"
        >
          Leave Room
        </button>
        </div>
        <PresenceBar users={users} status={status} />
      </header>

      {/* Transient server rejections (note_overlap, unknown_track, …). Without this,
          a rejected action looked identical to a dead UI — the user's "cannot place
          notes" report had no visible cause. Auto-dismisses after 5s (see useRoom). */}
      {notice && (
        <div className="notice-banner" role="alert">
          {notice}
        </div>
      )}

      {room ? (
        <>
          <TransportBar
            transport={room.transport}
            engine={engine}
            onTogglePlay={() => updateTransport({ playing: !room.transport.playing })}
            onBpmChange={(bpm) => updateTransport({ bpm })}
            onSeek={(position) => updateTransport({ position })}
            onModeChange={(mode) => updateTransport({ mode })}
            onLoopRangeChange={(range) => updateTransport({ loopRange: range })}
            follow={followPlayhead}
            onFollowChange={setFollowPlayhead}
            steps={steps}
          />

          <DockLayout
            state={windowManager.state}
            onFocus={windowManager.focusWindow}
            onClose={windowManager.closeWindow}
            onMove={windowManager.moveWindow}
            onResizeRight={windowManager.resizeRight}
            onResizeBottom={windowManager.resizeBottom}
            onFloatWindow={windowManager.floatWindow}
            onDockWindow={windowManager.dockWindow}
            onMaximizeWindow={windowManager.maximizeWindow}
            onRestoreLayout={windowManager.restoreLayout}
            onPopoutWindow={(win) => {
              const params = new URLSearchParams(location.search);
              params.set('popout', win.type);
              if (win.trackId) params.set('track', win.trackId);
              params.set('popoutName', userName ?? '');
              params.set('popoutUser', `${userId}-popout-${Date.now()}`);
              window.open(`${location.pathname}?${params.toString()}`, '_blank', 'popup=yes,width=900,height=600');
            }}
            renderContent={(windowId) => {
              const win = windowManager.state.windows[windowId];
              if (!win) return null;
              return <WindowContent win={win} deps={windowContentDeps} />;
            }}
          />

          <ShareBar engine={engine} onSaveSnapshot={() => saveSnapshot()} snapshotId={snapshotId} />
        </>
      ) : (
        <div className="loading">
          {roomError ? (
            <>
              <span className="loading-error">{roomError}</span>
              <button
                className="btn-leave-room"
                onClick={() => {
                  sessionStorage.removeItem('collab-room-password');
                  window.location.href = window.location.pathname;
                }}
              >
                Back to landing page
              </button>
            </>
          ) : (
            <>Connecting to room {roomCode}…</>
          )}
        </div>
      )}
    </div>
  );
}