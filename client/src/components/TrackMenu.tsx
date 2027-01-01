/**
 * TrackMenu — small context/dropdown menu for per-track actions.
 *
 * Used by Timeline: right-click a track row, or click the ▼ next to a track
 * name. Items are passed in; clicking one calls back and closes the menu.
 * Dismissal: outside click or Escape (the add-track menu in Timeline lacks
 * this, which is why this component exists separately).
 *
 * Positioned absolutely relative to its offsetParent — the caller wraps it in
 * a relatively-positioned container at the track row.
 */

import { useEffect, useRef } from 'react';

export interface TrackMenuItem {
  label: string;
  onClick: () => void;
  /** Render as a non-interactive separator line. */
  kind?: 'separator';
  /** Show a checkmark (for toggle-style items). */
  checked?: boolean;
  /** Disable the item (grayed out, not clickable). */
  disabled?: boolean;
}

interface TrackMenuProps {
  items: TrackMenuItem[];
  onClose: () => void;
}

export function TrackMenu({ items, onClose }: TrackMenuProps) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    // Defer so the opening click doesn't immediately close the menu.
    const t = window.setTimeout(() => {
      document.addEventListener('pointerdown', onPointerDown);
    }, 0);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      window.clearTimeout(t);
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [onClose]);

  return (
    <div className="track-menu" ref={ref} role="menu">
      {items.map((item, i) =>
        item.kind === 'separator' ? (
          <div key={`sep-${i}`} className="track-menu-separator" />
        ) : (
          <button
            key={`${i}-${item.label}`}
            className={`track-menu-item ${item.checked ? 'checked' : ''} ${item.disabled ? 'disabled' : ''}`}
            role="menuitem"
            disabled={item.disabled}
            onClick={() => {
              if (item.disabled) return;
              item.onClick();
              onClose();
            }}
          >
            {item.checked && <span className="track-menu-check">✓</span>}
            {item.label}
          </button>
        ),
      )}
    </div>
  );
}