// Where the active session's terminal pane sits on screen, for the PTY size
// and mouse coordinates.

/** Columns taken by the sidebar when it shows. */
export const SIDEBAR_WIDTH = 24;

/** Below this width the sidebar turns into top tabs. */
const TOP_TABS_BELOW_COLUMNS = 100;

export interface PaneLayout {
  width: number;
  rows: number;
  /** Columns before the pane (the sidebar). */
  left: number;
  /** Rows before the pane (top tabs and the pane header). */
  top: number;
}

export function paneLayout(columns: number, rows: number, sidebarVisible: boolean): PaneLayout {
  const useTopTabs = columns < TOP_TABS_BELOW_COLUMNS;
  const showSidebar = sidebarVisible && !useTopTabs;
  // statusBar(1) + mainPaneHeader(3, bordered) + topTabs(conditional 3 for bordered tabs)
  const chromeRows = 1 + 3 + (sidebarVisible && useTopTabs ? 3 : 0);
  return {
    width: (showSidebar ? columns - SIDEBAR_WIDTH : columns) - 2,
    rows: rows - chromeRows,
    left: showSidebar ? SIDEBAR_WIDTH : 0,
    top: chromeRows - 1,
  };
}
