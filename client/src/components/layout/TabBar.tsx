/**
 * TabBar — horizontal tab strip for windows sharing a dock region.
 * One tab per window in the region; clicking focuses it. The active tab is
 * highlighted. Always rendered (even for a single window) so the titlebar
 * doubles as the tab strip.
 */

import type { WindowInstance } from '../../state/useWindowManager.js';
import { useEffect, useRef, useState } from 'react';

interface TabBarProps {
  windows: WindowInstance[];
  activeId: string | null;
  onFocus: (id: string) => void;
  onClose: (id: string) => void;
  onDragStart?: (win: WindowInstance, e: React.PointerEvent) => void;
  onFloat?: (win: WindowInstance) => void;
  onPopout?: (win: WindowInstance) => void;
  onMaximize?: (win: WindowInstance) => void;
}

export function TabBar({ windows, activeId, onFocus, onClose, onDragStart, onFloat, onPopout, onMaximize }: TabBarProps) {
  const [menuId, setMenuId] = useState<string | null>(null);
  const [menuPosition, setMenuPosition] = useState({ x: 0, y: 0 });
  const closeTimerRef = useRef<number | null>(null);

  useEffect(() => {
    const closeMenu = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuId(null);
    };
    window.addEventListener('keydown', closeMenu);
    return () => window.removeEventListener('keydown', closeMenu);
  }, []);

  const cancelClose = () => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };

  const scheduleClose = () => {
    cancelClose();
    closeTimerRef.current = window.setTimeout(() => setMenuId(null), 180);
  };

  useEffect(() => () => {
    if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
  }, []);
  return (
    <div className="tab-bar" role="tablist">
      {windows.map((w) => (
        <div key={w.id} className="tab-wrapper">
          <button
            role="tab"
            aria-selected={w.id === activeId}
            className={w.id === activeId ? 'tab active' : 'tab'}
            onClick={() => onFocus(w.id)}
            onPointerDown={(e) => onDragStart?.(w, e)}
          >
            {w.title}
          </button>
          <div
            className="tab-menu-wrap"
            onPointerEnter={cancelClose}
            onPointerLeave={scheduleClose}
          >
            <button
              className="tab-menu-button"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                const rect = e.currentTarget.getBoundingClientRect();
                setMenuPosition({ x: Math.max(8, rect.right - 160), y: rect.bottom + 4 });
                setMenuId((current) => current === w.id ? null : w.id);
              }}
              title={`${w.title} pane options`}
              aria-label={`${w.title} pane options`}
            >
              ⋯
            </button>
            {menuId === w.id && (
              <div
                className="tab-menu"
                style={{ left: menuPosition.x, top: menuPosition.y, right: 'auto' }}
                onPointerEnter={cancelClose}
                onPointerLeave={scheduleClose}
              >
                <button onClick={() => { onMaximize?.(w); setMenuId(null); }}>Maximize / restore</button>
                {!w.persistent && (
                  <>
                    <button onClick={() => { onFloat?.(w); setMenuId(null); }}>Float pane</button>
                    <button onClick={() => { onPopout?.(w); setMenuId(null); }}>Open in new window</button>
                    <button className="danger" onClick={() => { onClose(w.id); setMenuId(null); }}>Close pane</button>
                  </>
                )}
                {w.persistent && <span className="tab-menu-note">Primary workspace</span>}
              </div>
            )}
          </div>
          {!w.persistent && (
            <div className="tab-menu-wrap">
              <button className="tab-close" onClick={(e) => { e.stopPropagation(); onClose(w.id); }} title={`Close ${w.title}`} aria-label={`Close ${w.title}`}>×</button>
            </div>
          )}
        </div>
      ))}
    </div>
  );
}