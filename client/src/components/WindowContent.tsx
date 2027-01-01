/**
 * WindowContent — dispatches a window instance to its component.
 *
 * Kept separate from Window (the titlebar shell) so DockLayout stays generic:
 * it renders <Window>{renderContent(id)}</Window> without knowing what any
 * window contains. All room-state wiring lives in App, which passes this
 * dispatcher the callbacks it owns.
 */

import type { AutomationLane, NoteOp, Pattern, PresenceUser, SnapResolution, Track, TrackFx } from '@collab/shared';
import type { ChatMessage } from '@collab/shared';
import type { SequencerEngine } from '../audio/engine.js';
import type { WindowInstance } from '../state/useWindowManager.js';
import type { WindowType } from '../state/useWindowManager.js';
import { Timeline } from './timeline/Timeline.js';
import { PianoRoll } from './editors/PianoRoll.js';
import { AutomationEditor } from './AutomationEditor.js';
import { TrackFxPanel } from './TrackFxPanel.js';
import { SongList } from './SongList.js';
import { ChatPanel } from './ChatPanel.js';
import { Mixer } from './Mixer.js';

export interface WindowContentDeps {
  windows: Record<string, WindowInstance>;
  pattern: Pattern | null;
  selectedTrack: Track | null;
  steps: number;
  engine: SequencerEngine;
  users: PresenceUser[];
  currentUserId: string;
  chatMessages: ChatMessage[];
  // Room API callbacks (passed through from App — signatures mirror RoomApi)
  onAddTrack: (track: Track) => void;
  onRemoveTrack: (trackId: string) => void;
  onResizePattern: (bars: number) => void;
  onUpdateCursor: (trackId: string | null, step: number | null) => void;
  onChangeSnapResolution: (resolution: SnapResolution) => void;
  onSelectTrack: (trackId: string) => void;
  onMutateNotes: (trackId: string, mut: NoteOp) => void;
  onSetAutomation: (trackId: string, lane: AutomationLane) => void;
  onUpdateAutomationSettings: (trackId: string, settings: Track['automationSettings']) => void;
  onSetTrackMeta: (trackId: string, patch: { muted?: boolean; solo?: boolean; color?: string | null; volume?: number; name?: string }) => void;
  onFxChange: (trackId: string, fx: TrackFx) => void;
  onSendChat: (text: string) => void;
  patterns: Pattern[];
  songOrder: string[];
  currentPatternId: string | null;
  onAddPattern: () => void;
  onRemovePattern: (patternId: string) => void;
  onReorderSong: (newOrder: string[]) => void;
  onRenamePattern: (patternId: string, name: string) => void;
  onSeek: (position: number) => void;
  onLoopRangeChange: (range: { start: number; end: number } | null) => void;
  loopRange?: { start: number; end: number } | null;
  /** Report piano-roll selection so App can offer "Loop Selection". */
  onNoteSelectionChange?: (trackId: string, ids: string[]) => void;
  locators?: Array<{ id: string; name: string; position: number }>;
  onLocatorsChange?: (locators: Array<{ id: string; name: string; position: number }>) => void;
  followPlayhead?: boolean;
  /** Open a window (used by the "open another window" affordances inside windows). */
  onOpenWindow: (windowType: WindowType, trackId?: string) => void;
}

export function WindowContent({ win, deps }: { win: WindowInstance; deps: WindowContentDeps }) {
  const { pattern, selectedTrack } = deps;

  switch (win.type) {
    case 'timeline':
      if (!pattern) return <div className="window-placeholder">Loading…</div>;
      return (
        <Timeline
          pattern={pattern}
          engine={deps.engine}
          users={deps.users}
          currentUserId={deps.currentUserId}
          onAddTrack={deps.onAddTrack}
          onRemoveTrack={deps.onRemoveTrack}
          onResizePattern={deps.onResizePattern}
          onUpdateCursor={deps.onUpdateCursor}
          activeTrackId={selectedTrack?.id ?? null}
          onSelectTrack={deps.onSelectTrack}
          onRenameTrack={(trackId, name) => deps.onSetTrackMeta(trackId, { name })}
          onSetTrackMeta={deps.onSetTrackMeta}
          onSeek={deps.onSeek}
          onLoopRangeChange={deps.onLoopRangeChange}
          loopRange={deps.loopRange}
          locators={deps.locators}
          onLocatorsChange={deps.onLocatorsChange}
          followPlayhead={deps.followPlayhead}
        />
      );

    case 'pianoRoll':
      if (!pattern || !selectedTrack) {
        return <div className="window-placeholder">Select a track to edit notes.</div>;
      }
      return (
        <PianoRoll
          track={selectedTrack}
          pattern={pattern}
          engine={deps.engine}
          onMutateNotes={deps.onMutateNotes}
          onChangeSnapResolution={deps.onChangeSnapResolution}
          onSelectionChange={deps.onNoteSelectionChange}
        />
      );

    case 'fxRack': {
      const track = win.trackId ? pattern?.tracks.find((t) => t.id === win.trackId) : selectedTrack;
      if (!track) return <div className="window-placeholder">Track not found.</div>;
      return <TrackFxPanel track={track} onFxChange={deps.onFxChange} />;
    }

    case 'automationEditor':
      if (!selectedTrack) {
        return <div className="window-placeholder">Select a track to edit automation.</div>;
      }
      return (
        <AutomationEditor
          track={selectedTrack}
          steps={deps.steps}
          onSetLane={deps.onSetAutomation}
          onUpdateSettings={deps.onUpdateAutomationSettings}
        />
      );

    case 'songList':
      return (
        <SongList
          patterns={deps.patterns}
          songOrder={deps.songOrder}
          currentPatternId={deps.currentPatternId}
          onAddPattern={deps.onAddPattern}
          onRemovePattern={deps.onRemovePattern}
          onReorderSong={deps.onReorderSong}
          onRenamePattern={deps.onRenamePattern}
          onSelectPattern={() => {}}
        />
      );

    case 'chat':
      return <ChatPanel messages={deps.chatMessages} currentUserId={deps.currentUserId} onSend={deps.onSendChat} />;

    case 'mixer':
      if (!pattern) return <div className="window-placeholder">Loading…</div>;
      return (
        <Mixer
          tracks={pattern.tracks}
          onSetTrackMeta={deps.onSetTrackMeta}
          onFxChange={deps.onFxChange}
        />
      );

    default:
      return <div className="window-placeholder">Unknown window type.</div>;
  }
}