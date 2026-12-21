// Where the active session's terminal pane sits on screen, for the PTY size
// and mouse coordinates.

/** Columns taken by the sidebar when it shows. */
export const SIDEBAR_WIDTH = 24;

/** Below this width the sidebar turns into top tabs. */
const TOP_TABS_BELOW_COLUMNS = 100;

const STATUS_BAR_ROWS = 1;
const ATTENTION_BAND_ROWS = 1;
const TOP_TABS_ROWS = 3;
const PANE_HEADER_ROWS = 3;

export interface PaneLayout {
  width: number;
  rows: number;
  /** Columns before the pane (the sidebar). */
  left: number;
  /** Rows before the pane (top tabs, the attention band and the pane header). */
  top: number;
}

const usesTopTabs = (columns: number, sidebarVisible: boolean): boolean =>
  sidebarVisible && columns < TOP_TABS_BELOW_COLUMNS;

const topTabsRows = (columns: number, sidebarVisible: boolean): number =>
  usesTopTabs(columns, sidebarVisible) ? TOP_TABS_ROWS : 0;

export function shellMainHeight(columns: number, rows: number, sidebarVisible: boolean): number {
  return rows - STATUS_BAR_ROWS - ATTENTION_BAND_ROWS - topTabsRows(columns, sidebarVisible);
}

export function paneLayout(columns: number, rows: number, sidebarVisible: boolean): PaneLayout {
  const showSidebar = sidebarVisible && columns >= TOP_TABS_BELOW_COLUMNS;
  const mainHeight = shellMainHeight(columns, rows, sidebarVisible);
  return {
    width: (showSidebar ? columns - SIDEBAR_WIDTH : columns) - 2,
    rows: mainHeight - PANE_HEADER_ROWS,
    left: showSidebar ? SIDEBAR_WIDTH : 0,
    top: topTabsRows(columns, sidebarVisible) + ATTENTION_BAND_ROWS + PANE_HEADER_ROWS,
  };
}
