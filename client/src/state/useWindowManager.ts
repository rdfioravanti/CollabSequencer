/**
 * useWindowManager — session-only state for the docked window system.
 *
 * Each "window" is a pane with a titlebar (close button) that lives in one of
 * three dock regions: left (main workspace), right (inspector), bottom
 * (piano roll area). Multiple windows can share a region — they render as tabs.
 *
 * Deliberately a plain useReducer hook: no store library, no persistence
 * (layout resets on reload by design — see plan). All window content is
 * rendered by WindowContent in components/, which dispatches on `type`.
 */

import { useCallback, useEffect, useMemo, useReducer } from 'react';

/** Dock regions. Left = main workspace, right = inspector column, bottom = full-width row. */
export type DockRegion = 'left' | 'right' | 'bottom';

/** Registered window types. Adding a type here + a case in WindowContent is all it takes. */
export type WindowType =
  | 'timeline'
  | 'pianoRoll'
  | 'fxRack'
  | 'automationEditor'
  | 'songList'
  | 'chat'
  | 'mixer';

export interface WindowInstance {
  id: string;
  type: WindowType;
  title: string;
  region: DockRegion;
  /** Track-scoped windows (fxRack) pin to this track; selection-following windows leave it null. */
  trackId?: string;
  /** Windows that cannot be closed (the step grid is the app). */
  persistent?: boolean;
  floating?: { x: number; y: number; width: number; height: number };
  popout?: boolean;
}

export interface LayoutPreset {
  id: string;
  name: string;
  regions: Record<DockRegion, string[]>;
  activeTab: Record<DockRegion, string | null>;
  rightWidth: number;
  bottomHeight: number;
}

export interface WindowManagerState {
  /** Ordered window ids per region — defines tab order within a region. */
  regions: Record<DockRegion, string[]>;
  windows: Record<string, WindowInstance>;
  /** Region -> active window id. */
  activeTab: Record<DockRegion, string | null>;
  /** Divider sizes in px: right column width, bottom row height. Left takes the remainder. */
  rightWidth: number;
  bottomHeight: number;
  floating: Record<string, { x: number; y: number; width: number; height: number }>;
  maximized: string | null;
  layoutPresets: LayoutPreset[];
}

export type WindowManagerAction =
  | { type: 'open'; windowType: WindowType; title: string; trackId?: string }
  | { type: 'close'; id: string }
  | { type: 'focus'; region: DockRegion; id: string }
  | { type: 'move'; id: string; toRegion: DockRegion }
  | { type: 'resizeRight'; width: number }
  | { type: 'resizeBottom'; height: number }
  | { type: 'float'; id: string; bounds: { x: number; y: number; width: number; height: number } }
  | { type: 'dock'; id: string; toRegion: DockRegion }
  | { type: 'maximize'; id: string }
  | { type: 'restore' }
  | { type: 'applyPreset'; preset: LayoutPreset }
  | { type: 'savePreset'; name: string }
  | { type: 'removePreset'; id: string };

let windowCounter = 0;
function newWindowId(): string {
  windowCounter++;
  return `win-${windowCounter}`;
}

/** Default region + persistence rules per window type. */
const WINDOW_DEFAULTS: Record<WindowType, { region: DockRegion; persistent?: boolean }> = {
  timeline: { region: 'left', persistent: true },
  pianoRoll: { region: 'bottom' },
  fxRack: { region: 'right' },
  automationEditor: { region: 'right' },
  songList: { region: 'right' },
  chat: { region: 'right' },
  mixer: { region: 'right' },
};

/** Which window types are single-instance-per-track (reopening focuses the existing one). */
const PER_TRACK_TYPES = new Set<WindowType>(['fxRack']);

/** Display titles per window type — used by the reopen menu and defaults. */
export const WINDOW_TITLES: Record<WindowType, string> = {
  timeline: 'Timeline',
  pianoRoll: 'Piano Roll',
  fxRack: 'FX Rack',
  automationEditor: 'Automation',
  songList: 'Patterns',
  chat: 'Chat',
  mixer: 'Mixer',
};

/** Window types that can be opened from the reopen menu (excludes the persistent step grid). */
export const REOPENABLE_TYPES: WindowType[] = ['pianoRoll', 'fxRack', 'automationEditor', 'songList', 'chat', 'mixer'];

function initialState(): WindowManagerState {
  const state: WindowManagerState = {
    regions: { left: [], right: [], bottom: [] },
    windows: {},
    activeTab: { left: null, right: null, bottom: null },
    rightWidth: 320,
    bottomHeight: 280,
    floating: {},
    maximized: null,
    layoutPresets: [],
  };
  // Default layout: step grid left; song list + chat tabbed right; piano roll bottom.
  for (const windowType of [
    'timeline',
    'songList',
    'chat',
    'pianoRoll',
  ] as WindowType[]) {
    const title = WINDOW_TITLES[windowType];
    const id = newWindowId();
    const defaults = WINDOW_DEFAULTS[windowType];
    state.windows[id] = { id, type: windowType, title, region: defaults.region, persistent: defaults.persistent };
    state.regions[defaults.region].push(id);
    state.activeTab[defaults.region] = id;
  }

  const idsByType = Object.fromEntries(Object.values(state.windows).map((win) => [win.type, win.id])) as Record<WindowType, string>;
  state.layoutPresets = [
    {
      id: 'preset-timeline',
      name: 'Timeline',
      regions: {
        left: [idsByType.timeline],
        right: [idsByType.songList, idsByType.chat].filter(Boolean),
        bottom: [],
      },
      activeTab: { left: idsByType.timeline, right: idsByType.chat, bottom: null },
      rightWidth: 320,
      bottomHeight: 280,
    },
    {
      id: 'preset-note-grid',
      name: 'Piano Roll',
      regions: {
        left: [idsByType.timeline],
        right: [],
        bottom: [idsByType.pianoRoll],
      },
      activeTab: { left: idsByType.timeline, right: null, bottom: idsByType.pianoRoll },
      rightWidth: 320,
      bottomHeight: 360,
    },
  ];
  return state;
}

function loadInitialState(): WindowManagerState {
  const fallback = initialState();
  try {
    const saved = localStorage.getItem('collab-layout');
    if (!saved) return fallback;
    const parsed = JSON.parse(saved) as WindowManagerState;
    for (const [oldRegion, ids] of Object.entries(parsed.regions ?? {})) {
      parsed.regions[oldRegion as DockRegion] = ids.map((id) => {
        const win = parsed.windows[id];
        if (win?.type === ('stepGrid' as unknown as WindowType)) {
          win.type = 'timeline';
          win.title = 'Timeline';
        }
        return id;
      });
    }
    if (!parsed.regions || !parsed.windows || !parsed.activeTab) return fallback;
    return {
      ...fallback,
      ...parsed,
      floating: parsed.floating ?? {},
      maximized: null,
      layoutPresets: parsed.layoutPresets?.length ? parsed.layoutPresets : fallback.layoutPresets,
    };
  } catch {
    return fallback;
  }
}

function reducer(state: WindowManagerState, action: WindowManagerAction): WindowManagerState {
  switch (action.type) {
    case 'open': {
      // Per-track types: focus the existing instance for that track instead of stacking duplicates.
      if (PER_TRACK_TYPES.has(action.windowType) && action.trackId) {
        const existing = Object.values(state.windows).find(
          (w) => w.type === action.windowType && w.trackId === action.trackId,
        );
        if (existing) {
          return { ...state, activeTab: { ...state.activeTab, [existing.region]: existing.id } };
        }
      }
      // Single-instance types (everything except per-track fx): focus if already open.
      const alreadyOpen = Object.values(state.windows).find((w) => w.type === action.windowType);
      if (alreadyOpen && !PER_TRACK_TYPES.has(action.windowType)) {
        return { ...state, activeTab: { ...state.activeTab, [alreadyOpen.region]: alreadyOpen.id } };
      }

      const id = newWindowId();
      const defaults = WINDOW_DEFAULTS[action.windowType];
      const win: WindowInstance = {
        id,
        type: action.windowType,
        title: action.title,
        region: defaults.region,
        trackId: action.trackId,
        persistent: defaults.persistent,
      };
      return {
        ...state,
        windows: { ...state.windows, [id]: win },
        regions: { ...state.regions, [defaults.region]: [...state.regions[defaults.region], id] },
        activeTab: { ...state.activeTab, [defaults.region]: id },
      };
    }

    case 'close': {
      const win = state.windows[action.id];
      if (!win || win.persistent) return state;
      const regionIds = state.regions[win.region].filter((id) => id !== action.id);
      const { [action.id]: _removed, ...restWindows } = state.windows;
      // Activate a neighbor: prefer the tab that took this one's place, else last remaining.
      let activeTab = state.activeTab[win.region];
      if (activeTab === action.id) {
        const idx = state.regions[win.region].indexOf(action.id);
        activeTab = regionIds[Math.min(idx, regionIds.length - 1)] ?? null;
      }
      return {
        ...state,
        windows: restWindows,
        regions: { ...state.regions, [win.region]: regionIds },
        activeTab: { ...state.activeTab, [win.region]: activeTab },
      };
    }

    case 'focus': {
      if (!state.regions[action.region].includes(action.id)) return state;
      return { ...state, activeTab: { ...state.activeTab, [action.region]: action.id } };
    }

    case 'move': {
      const win = state.windows[action.id];
      if (!win || win.region === action.toRegion) return state;
      // Remove from the old region's tab list.
      const fromIds = state.regions[win.region].filter((id) => id !== action.id);
      // Append to the new region's tab list and make it active there.
      return {
        ...state,
        windows: { ...state.windows, [action.id]: { ...win, region: action.toRegion } },
        regions: {
          ...state.regions,
          [win.region]: fromIds,
          [action.toRegion]: [...state.regions[action.toRegion], action.id],
        },
        activeTab: { ...state.activeTab, [action.toRegion]: action.id },
      };
    }

    case 'resizeRight':
      return { ...state, rightWidth: Math.max(200, Math.min(600, action.width)) };

    case 'resizeBottom':
      return { ...state, bottomHeight: Math.max(120, Math.min(Math.round(window.innerHeight * 0.6), action.height)) };

    case 'float': {
      const win = state.windows[action.id];
      if (!win || win.persistent) return state;
      const regionIds = state.regions[win.region].filter((id) => id !== action.id);
      return {
        ...state,
        regions: { ...state.regions, [win.region]: regionIds },
        activeTab: { ...state.activeTab, [win.region]: state.activeTab[win.region] === action.id ? regionIds[0] ?? null : state.activeTab[win.region] },
        windows: { ...state.windows, [action.id]: { ...win, floating: action.bounds } },
        floating: { ...state.floating, [action.id]: action.bounds },
      };
    }

    case 'dock': {
      const win = state.windows[action.id];
      if (!win) return state;
      const floating = { ...state.floating };
      delete floating[action.id];
      return {
        ...state,
        floating,
        windows: { ...state.windows, [action.id]: { ...win, floating: undefined, region: action.toRegion } },
        regions: {
          ...state.regions,
          [action.toRegion]: [...state.regions[action.toRegion], action.id],
        },
        activeTab: { ...state.activeTab, [action.toRegion]: action.id },
      };
    }

    case 'maximize':
      return state.windows[action.id] ? { ...state, maximized: action.id } : state;

    case 'restore':
      return { ...state, maximized: null };

    case 'applyPreset':
      return {
        ...state,
        regions: structuredClone(action.preset.regions),
        activeTab: structuredClone(action.preset.activeTab),
        rightWidth: action.preset.rightWidth,
        bottomHeight: action.preset.bottomHeight,
        floating: {},
        maximized: null,
      };

    case 'savePreset': {
      const id = `preset-${Date.now()}`;
      const preset: LayoutPreset = {
        id,
        name: action.name,
        regions: structuredClone(state.regions),
        activeTab: structuredClone(state.activeTab),
        rightWidth: state.rightWidth,
        bottomHeight: state.bottomHeight,
      };
      return { ...state, layoutPresets: [...state.layoutPresets, preset] };
    }

    case 'removePreset':
      return { ...state, layoutPresets: state.layoutPresets.filter((preset) => preset.id !== action.id) };

    default:
      return state;
  }
}

export interface WindowManagerApi {
  state: WindowManagerState;
  /** Open (or focus) a window. Returns nothing — the reducer handles dedupe/focus. */
  openWindow: (windowType: WindowType, title?: string, trackId?: string) => void;
  closeWindow: (id: string) => void;
  focusWindow: (region: DockRegion, id: string) => void;
  moveWindow: (id: string, toRegion: DockRegion) => void;
  resizeRight: (width: number) => void;
  resizeBottom: (height: number) => void;
  floatWindow: (id: string, bounds: { x: number; y: number; width: number; height: number }) => void;
  dockWindow: (id: string, toRegion: DockRegion) => void;
  maximizeWindow: (id: string) => void;
  restoreLayout: () => void;
  applyPreset: (preset: LayoutPreset) => void;
  savePreset: (name: string) => void;
  removePreset: (id: string) => void;
}

export function useWindowManager(): WindowManagerApi {
  const [state, dispatch] = useReducer(reducer, undefined, loadInitialState);

  useEffect(() => {
    localStorage.setItem('collab-layout', JSON.stringify(state));
  }, [state]);

  const openWindow = useCallback((windowType: WindowType, title?: string, trackId?: string) => {
    dispatch({ type: 'open', windowType, title: title ?? WINDOW_TITLES[windowType], trackId });
  }, []);
  const closeWindow = useCallback((id: string) => dispatch({ type: 'close', id }), []);
  const focusWindow = useCallback((region: DockRegion, id: string) => dispatch({ type: 'focus', region, id }), []);
  const moveWindow = useCallback((id: string, toRegion: DockRegion) => dispatch({ type: 'move', id, toRegion }), []);
  const resizeRight = useCallback((width: number) => dispatch({ type: 'resizeRight', width }), []);
  const resizeBottom = useCallback((height: number) => dispatch({ type: 'resizeBottom', height }), []);
  const floatWindow = useCallback((id: string, bounds: { x: number; y: number; width: number; height: number }) => dispatch({ type: 'float', id, bounds }), []);
  const dockWindow = useCallback((id: string, toRegion: DockRegion) => dispatch({ type: 'dock', id, toRegion }), []);
  const maximizeWindow = useCallback((id: string) => dispatch({ type: 'maximize', id }), []);
  const restoreLayout = useCallback(() => dispatch({ type: 'restore' }), []);
  const applyPreset = useCallback((preset: LayoutPreset) => dispatch({ type: 'applyPreset', preset }), []);
  const savePreset = useCallback((name: string) => dispatch({ type: 'savePreset', name }), []);
  const removePreset = useCallback((id: string) => dispatch({ type: 'removePreset', id }), []);

  return useMemo(
    () => ({ state, openWindow, closeWindow, focusWindow, moveWindow, resizeRight, resizeBottom, floatWindow, dockWindow, maximizeWindow, restoreLayout, applyPreset, savePreset, removePreset }),
    [state, openWindow, closeWindow, focusWindow, moveWindow, resizeRight, resizeBottom, floatWindow, dockWindow, maximizeWindow, restoreLayout, applyPreset, savePreset, removePreset],
  );
}