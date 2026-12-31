/**
 * SongList — playlist management UI for song mode.
 *
 * Shows all patterns in the room with reorder controls, add/remove buttons,
 * and rename functionality. The current pattern (being edited) is highlighted.
 */

import { useState } from 'react';
import type { Pattern } from '@collab/shared';

interface SongListProps {
  patterns: Pattern[];
  songOrder: string[];
  currentPatternId: string | null;
  onAddPattern: () => void;
  onRemovePattern: (patternId: string) => void;
  onReorderSong: (newOrder: string[]) => void;
  onRenamePattern: (patternId: string, name: string) => void;
  onSelectPattern: (patternId: string) => void;
}

export function SongList({
  patterns,
  songOrder,
  currentPatternId,
  onAddPattern,
  onRemovePattern,
  onReorderSong,
  onRenamePattern,
  onSelectPattern,
}: SongListProps) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState('');

  // Map songOrder to actual pattern objects (filter out any stale IDs).
  const orderedPatterns = songOrder
    .map((id) => patterns.find((p) => p.id === id))
    .filter((p): p is Pattern => p !== undefined);

  const handleMoveUp = (index: number) => {
    if (index === 0) return;
    const newOrder = [...songOrder];
    [newOrder[index - 1], newOrder[index]] = [newOrder[index], newOrder[index - 1]];
    onReorderSong(newOrder);
  };

  const handleMoveDown = (index: number) => {
    if (index === orderedPatterns.length - 1) return;
    const newOrder = [...songOrder];
    [newOrder[index + 1], newOrder[index]] = [newOrder[index], newOrder[index + 1]];
    onReorderSong(newOrder);
  };

  const handleStartRename = (pattern: Pattern) => {
    setEditingId(pattern.id);
    setEditingName(pattern.name);
  };

  const handleFinishRename = () => {
    if (editingId && editingName.trim()) {
      onRenamePattern(editingId, editingName.trim());
    }
    setEditingId(null);
    setEditingName('');
  };

  return (
    <div className="song-list">
      <div className="song-list-header">
        <h3>Song Playlist</h3>
        <button className="btn-add-pattern" onClick={onAddPattern}>
          + Add Pattern
        </button>
      </div>

      <div className="song-list-items">
        {orderedPatterns.map((pattern, index) => (
          <div
            key={pattern.id}
            className={`song-list-item ${pattern.id === currentPatternId ? 'active' : ''}`}
          >
            <div className="song-list-controls">
              <button
                className="btn-icon"
                onClick={() => handleMoveUp(index)}
                disabled={index === 0}
                title="Move up"
              >
                ↑
              </button>
              <button
                className="btn-icon"
                onClick={() => handleMoveDown(index)}
                disabled={index === orderedPatterns.length - 1}
                title="Move down"
              >
                ↓
              </button>
            </div>

            <div className="song-list-info">
              {editingId === pattern.id ? (
                <input
                  type="text"
                  value={editingName}
                  onChange={(e) => setEditingName(e.target.value)}
                  onBlur={handleFinishRename}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleFinishRename();
                    if (e.key === 'Escape') {
                      setEditingId(null);
                      setEditingName('');
                    }
                  }}
                  autoFocus
                  className="song-list-rename-input"
                />
              ) : (
                <button
                  className="song-list-name"
                  onClick={() => onSelectPattern(pattern.id)}
                  onDoubleClick={() => handleStartRename(pattern)}
                >
                  {pattern.name}
                </button>
              )}
            </div>

            <div className="song-list-actions">
              <button
                className="btn-icon"
                onClick={() => handleStartRename(pattern)}
                title="Rename"
              >
                ✎
              </button>
              <button
                className="btn-icon btn-remove"
                onClick={() => onRemovePattern(pattern.id)}
                disabled={patterns.length <= 1}
                title="Remove pattern"
              >
                ×
              </button>
            </div>
          </div>
        ))}
      </div>

      {orderedPatterns.length === 0 && (
        <div className="song-list-empty">No patterns yet. Add one to get started!</div>
      )}
    </div>
  );
}