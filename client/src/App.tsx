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
 * Playhead component inside StepGrid, which subscribes imperatively (see there).
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { SongList } from './components/SongList.js';
import { SwingEditor } from './components/SwingEditor.js';
import { ChatPanel } from './components/ChatPanel.js';
import { totalSteps, getCurrentPattern } from '@collab/shared';
import { SequencerEngine } from './audio/engine.js';
import { StepGrid } from './components/StepGrid.js';
import { AutomationEditor } from './components/AutomationEditor.js';
import { TransportBar } from './components/TransportBar.js';
import { PresenceBar } from './components/PresenceBar.js';
import { ShareBar } from './components/ShareBar.js';
import { LandingPage } from './components/LandingPage.js';
import {
  getRoomCodeFromUrl,
  getOrCreateUserId,
  getStoredUserName,
  setRoomCodeInUrl,
  setStoredUserName,
  useRoom,
} from './state/useRoom.js';

export default function App() {
  const userId = useRef(getOrCreateUserId()).current;

  // Gate state: null until the user has committed a name (+ room code).
  const [userName, setUserName] = useState<string | null>(() => getStoredUserName());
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

  const { room, users, status, error: roomError, snapshotId, chatMessages, sendChat, toggleStep, setVelocity, setAutomation, updateAutomationSettings, updateMeasureSwing, resetSwingToGlobal, updateCursor, updateTransport, setTrackMeta, addTrack, removeTrack, resizePattern, changeResolution, reorderTrack, saveSnapshot, loadSnapshot, addPattern, removePattern, reorderSong, renamePattern, undo, redo } =
    useRoom(roomCode ?? '', userId, userName ?? '', roomPassword);

  const [selectedTrackId, setSelectedTrackId] = useState<string | null>(null);
  const [swingEditMode, setSwingEditMode] = useState(false);
  const [selectedMeasureIndex, setSelectedMeasureIndex] = useState<number | null>(null);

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
  const selectedTrack = pattern?.tracks.find((t) => t.id === selectedTrackId) ?? pattern?.tracks[0] ?? null;
  const steps = pattern ? totalSteps(pattern) : 32;

  // Keyboard shortcuts: comprehensive control for power users
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;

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
  }, [undo, redo, room, selectedTrack, updateTransport, setTrackMeta, removeTrack, resizePattern, reorderTrack, cycleTrack]);

  // --- Landing gate -----------------------------------------------------------
  // Must come AFTER every hook — React requires a stable hook order across
  // renders, and entering a room flips this condition.
  if (!userName || !roomCode || !engine) {
    return <LandingPage initialCode={getRoomCodeFromUrl() ?? ''} onEnter={handleEnterRoom} />;
  }

  return (
    <div className="app">
      <header className="app-header">
        <h1>Collab Sequencer</h1>
        <span className="room-code" title="Share this code to invite others">
          {roomCode}
        </span>
        <button
          className="btn-leave-room"
          onClick={() => {
            // Warn if there are any tracks with active steps.
            const pattern = room ? getCurrentPattern(room) : null;
            const hasActiveSteps = pattern?.tracks.some(t => t.steps.some(s => s)) ?? false;
            if (hasActiveSteps) {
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
        <PresenceBar users={users} status={status} />
      </header>

      {room ? (
        <>
          <TransportBar
            transport={room.transport}
            engine={engine}
            onTogglePlay={() => updateTransport({ playing: !room.transport.playing })}
            onBpmChange={(bpm) => updateTransport({ bpm })}
            onSeek={(position) => updateTransport({ position })}
            onSwingChange={(swing) => updateTransport({ swing })}
            onModeChange={(mode) => updateTransport({ mode })}
          />

          <main className="app-main">
            {pattern && (
              <StepGrid
                pattern={pattern}
                engine={engine}
                users={users}
                currentUserId={userId}
                onToggleStep={toggleStep}
                onSetVelocity={setVelocity}
                onAddTrack={addTrack}
                onRemoveTrack={removeTrack}
                onResizePattern={resizePattern}
                onUpdateCursor={updateCursor}
                swingEditMode={swingEditMode}
                selectedMeasureIndex={selectedMeasureIndex}
                onSelectMeasure={(idx) => {
                  setSelectedMeasureIndex(idx);
                  setSwingEditMode(idx !== null);
                }}
                onChangeResolution={changeResolution}
              />
            )}

            <aside className="side-panel">
              {room && (
                <SongList
                  patterns={room.patterns}
                  songOrder={room.songOrder}
                  currentPatternId={pattern?.id ?? null}
                  onAddPattern={addPattern}
                  onRemovePattern={removePattern}
                  onReorderSong={reorderSong}
                  onRenamePattern={renamePattern}
                  onSelectPattern={() => {}}
                />
              )}

              {room && pattern && (
                <SwingEditor
                  pattern={pattern}
                  selectedMeasureIndex={selectedMeasureIndex}
                  globalSwing={room.transport.swing ?? 0}
                  onSwingChange={updateMeasureSwing}
                  onResetToGlobal={resetSwingToGlobal}
                />
              )}

              <div className="track-picker">
                {pattern?.tracks.map((t) => (
                  <button
                    key={t.id}
                    className={t.id === selectedTrack?.id ? 'active' : ''}
                    onClick={() => setSelectedTrackId(t.id)}
                  >
                    {t.name}
                  </button>
                ))}
              </div>

              {selectedTrack && (
                <AutomationEditor
                  track={selectedTrack}
                  steps={steps}
                  onSetLane={(trackId, lane) => setAutomation(trackId, lane)}
                  onUpdateSettings={(trackId, settings) => updateAutomationSettings(trackId, settings)}
                />
              )}

              {selectedTrack && (
                <div className="track-controls">
                  <label>
                    <input
                      type="checkbox"
                      checked={selectedTrack.muted}
                      onChange={(e) => setTrackMeta(selectedTrack.id, { muted: e.target.checked })}
                    />
                    Mute
                  </label>
                  <label>
                    Vol
                    <input
                      type="range"
                      min={0}
                      max={1}
                      step={0.01}
                      value={selectedTrack.volume}
                      onChange={(e) => setTrackMeta(selectedTrack.id, { volume: Number(e.target.value) })}
                    />
                  </label>
                </div>
              )}

              <ChatPanel messages={chatMessages} currentUserId={userId} onSend={sendChat} />
            </aside>
          </main>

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