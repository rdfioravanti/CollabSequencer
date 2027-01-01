/**
 * DockLayout — the docked window system's shell.
 *
 * Three regions: left (main workspace), right (inspector column, resizable via
 * a vertical divider), bottom (full-width row, resizable via a horizontal
 * divider). Each region renders its windows as tabs; only the active tab's
 * window is mounted (keeps heavy components like Piano Roll from rendering
 * offscreen). Divider drags use native pointer events — no library.
 *
 * Purely presentational: all state lives in the window manager hook owned by
 * App; this component receives it via props and calls back on changes.
 */

import { useCallback, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { DockRegion, WindowManagerState, WindowInstance } from '../../state/useWindowManager.js';
import { TabBar } from './TabBar.js';
import { Window } from './Window.js';

interface DockLayoutProps {
  state: WindowManagerState;
  onFocus: (region: DockRegion, id: string) => void;
  onClose: (id: string) => void;
  onMove: (id: string, toRegion: DockRegion) => void;
  onResizeRight: (width: number) => void;
  onResizeBottom: (height: number) => void;
  onFloatWindow: (id: string, bounds: { x: number; y: number; width: number; height: number }) => void;
  onDockWindow: (id: string, region: DockRegion) => void;
  onMaximizeWindow: (id: string) => void;
  onRestoreLayout: () => void;
  onPopoutWindow: (win: WindowInstance) => void;
  /** Renders the content for a window type. Provided by App via WindowContent. */
  renderContent: (windowId: string) => ReactNode;
}

/** Divider drag helper: tracks pointer movement and commits clamped sizes. */
function useDividerDrag(onDrag: (deltaX: number, deltaY: number, startEvent: PointerEvent) => void) {
  const dragging = useRef(false);

  const onPointerDown = useCallback(
    (e: React.PointerEvent) => {
      e.preventDefault();
      dragging.current = true;
      const startX = e.clientX;
      const startY = e.clientY;
      const move = (ev: PointerEvent) => {
        if (!dragging.current) return;
        onDrag(ev.clientX - startX, ev.clientY - startY, ev as unknown as PointerEvent);
      };
      const up = () => {
        dragging.current = false;
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
    },
    [onDrag],
  );

  return { onPointerDown, dragging };
}

export function DockLayout({ state, onFocus, onClose, onMove, onResizeRight, onResizeBottom, onFloatWindow, onDockWindow, onMaximizeWindow, onRestoreLayout, onPopoutWindow, renderContent }: DockLayoutProps) {
  const [dragGhost, setDragGhost] = useState<{ title: string; x: number; y: number } | null>(null);

  const handleTabDragStart = useCallback((win: WindowInstance, _region: DockRegion, e: React.PointerEvent) => {
    if (win.persistent) return;
    e.preventDefault();
    setDragGhost({ title: win.title, x: e.clientX, y: e.clientY });

    const onMove_ = (ev: PointerEvent) => {
      setDragGhost((g) => g ? { ...g, x: ev.clientX, y: ev.clientY } : null);
    };

    const onUp = (ev: PointerEvent) => {
      // Detect which region the pointer is over.
      const leftRegion = document.querySelector('.dock-left') as HTMLElement | null;
      const rightRegion = document.querySelector('.dock-right') as HTMLElement | null;
      const bottomRegion = document.querySelector('.dock-bottom') as HTMLElement | null;

      let targetRegion: DockRegion | null = null;
      if (leftRegion && isPointInRect(ev.clientX, ev.clientY, leftRegion.getBoundingClientRect())) {
        targetRegion = 'left';
      } else if (rightRegion && isPointInRect(ev.clientX, ev.clientY, rightRegion.getBoundingClientRect())) {
        targetRegion = 'right';
      } else if (bottomRegion && isPointInRect(ev.clientX, ev.clientY, bottomRegion.getBoundingClientRect())) {
        targetRegion = 'bottom';
      }

      if (targetRegion && targetRegion !== win.region) {
        onMove(win.id, targetRegion);
      }
      setDragGhost(null);
      window.removeEventListener('pointermove', onMove_);
      window.removeEventListener('pointerup', onUp);
    };

    window.addEventListener('pointermove', onMove_);
    window.addEventListener('pointerup', onUp);
  }, [onMove]);

  function isPointInRect(x: number, y: number, rect: DOMRect): boolean {
    return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
  }
  // Vertical divider (between left and right regions): dragging left grows the right column.
  const vDivider = useDividerDrag((deltaX) => {
    // Right width shrinks as you drag left; invert because we measure from the right edge.
    onResizeRight(state.rightWidth - deltaX);
  });

  // Horizontal divider (between top and bottom regions): dragging up grows the bottom row.
  const hDivider = useDividerDrag((_deltaX, deltaY) => {
    onResizeBottom(state.bottomHeight - deltaY);
  });

  const leftVisible = state.regions.left.length > 0;
  const rightVisible = state.regions.right.length > 0;
  const bottomVisible = state.regions.bottom.length > 0;
  const topVisible = leftVisible || rightVisible;
  const floatingWindows = Object.values(state.windows).filter((win) => win.floating);
  const maximized = state.maximized ? state.windows[state.maximized] : null;

  const renderRegion = (region: DockRegion) => {
    const ids = state.regions[region];
    const windows = ids.map((id) => state.windows[id]).filter(Boolean);
    const activeId = state.activeTab[region];
    const activeWin = windows.find((w) => w.id === activeId) ?? windows[0] ?? null;

    return (
      <div
        className={`dock-region dock-${region}`}
        style={region === 'right' ? { width: state.rightWidth } : undefined}
      >
        <TabBar
          windows={windows}
          activeId={activeWin?.id ?? null}
          onFocus={(id) => onFocus(region, id)}
          onClose={onClose}
          onDragStart={(win, e) => handleTabDragStart(win, region, e)}
          onFloat={(win) => onFloatWindow(win.id, { x: 120, y: 120, width: 640, height: 420 })}
          onMaximize={(win) => onMaximizeWindow(win.id)}
          onPopout={onPopoutWindow}
        />
        {activeWin && (
          <Window window={activeWin}>
            {renderContent(activeWin.id)}
          </Window>
        )}
      </div>
    );
  };

  return (
    <div className="dock-layout">
      {dragGhost && (
        <div
          className="drag-ghost"
          style={{ left: dragGhost.x, top: dragGhost.y }}
        >
          {dragGhost.title}
        </div>
      )}
      {maximized ? (
        <div className="dock-maximized">
          <div className="dock-maximized-toolbar">
            <span>{maximized.title}</span>
            <button onClick={onRestoreLayout}>Restore layout</button>
          </div>
          <Window window={maximized}>{renderContent(maximized.id)}</Window>
        </div>
      ) : topVisible && (
        <div className="dock-top">
          {leftVisible && renderRegion('left')}
          {leftVisible && rightVisible && (
            <div
              className="divider divider-vertical"
              onPointerDown={vDivider.onPointerDown}
              title="Drag to resize"
            />
          )}
          {rightVisible && renderRegion('right')}
        </div>
      )}
      {bottomVisible && (
        <>
          {topVisible && (
            <div
              className="divider divider-horizontal"
              onPointerDown={hDivider.onPointerDown}
              title="Drag to resize"
            />
          )}
          <div className="dock-bottom" style={{ height: state.bottomHeight }}>
            {renderRegion('bottom')}
          </div>
        </>
      )}
      {floatingWindows.map((win) => (
        <div
          key={win.id}
          className="floating-pane"
          style={{
            left: win.floating!.x,
            top: win.floating!.y,
            width: win.floating!.width,
            height: win.floating!.height,
          }}
        >
          <div className="floating-pane-toolbar">
            <span>{win.title}</span>
            <button onClick={() => onDockWindow(win.id, 'left')} title="Dock to left">Dock</button>
            <button onClick={() => onMaximizeWindow(win.id)} title={`Maximize ${win.title}`}>Maximize</button>
            <button onClick={() => onClose(win.id)} title={`Close ${win.title}`}>×</button>
          </div>
          <Window window={win}>{renderContent(win.id)}</Window>
        </div>
      ))}
    </div>
  );
}