/**
 * Window — content wrapper for docked panes.
 *
 * The titlebar is now handled by TabBar in DockLayout, so this component only
 * wraps the window content. Drag-to-move is initiated from the tab itself.
 */

import type { ReactNode } from 'react';
import type { WindowInstance } from '../../state/useWindowManager.js';

interface WindowProps {
  window: WindowInstance;
  children: ReactNode;
}

export function Window({ window: _win, children }: WindowProps) {
  // The note grid manages its own scrolling (keys strip + grid in lockstep),
  // so its pane must not scroll or pad — the inner .piano-roll-scroll owns both axes.
  const hostClass = _win.type === 'pianoRoll' ? 'window-content piano-roll-host' : 'window-content';
  return (
    <div className="window">
      <div className={hostClass}>{children}</div>
    </div>
  );
}