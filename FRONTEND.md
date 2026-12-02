# Frontend Visual Reference

## Design System

### Colors

All colors are defined as CSS variables in `web/src/styles/theme.css`:

**Backgrounds**
- `--bg-primary: #f5f5f5` - Page background, main canvas
- `--bg-secondary: #f9f9f9` - Secondary surfaces (toolbars, panels, card backgrounds)
- `--bg-cell-code: #f7f7f7` - Code cell background
- `--bg-cell-text: #ffffff` - Text cell background

**Text**
- `--text-primary: #111` - Headings, primary text
- `--text-secondary: #555` - Secondary text, descriptions
- `--text-muted: #6e6e6e` - Muted text, placeholders, timestamps

**Accent (Primary brand color)**
- `--accent: #7c6faa` - Primary actions, links, highlights (purple)
- `--accent-hover: #6a5e96` - Accent hover state (darker purple)
- `--accent-light: #f5f5f5` - Accent background for nav active state (light purple)

**Borders**
- `--border: #e8e8e8` - Primary border color
- `--border-light: #efefef` - Lighter borders for separators

**Status**
- `--success: #2e7d32` - Success states (green)
- `--error: #b85c5c` - Error states (red)
- `--warning: #b89a4a` - Warning states (amber)

**Navigation (Dark theme)**
- `--nav-bg: #1a1814` - Sidebar and topbar background
- `--nav-text: #e8e4dc` - Navigation text
- `--nav-border: #2e2a24` - Navigation borders

### Typography

**Font Stacks**
- `--font-sans: 'DM Sans', -apple-system, BlinkMacSystemFont, sans-serif` - UI text, headings, buttons
- `--font-mono: 'JetBrains Mono', 'Fira Code', ui-monospace, monospace` - Code, tables, type badges

**Body**
- `font-size: 14px` (base)
- `line-height: 1.5`
- `font-family: var(--font-sans)`

**Code/Tables**
- `font-size: 13px` (monospace)
- `font-family: var(--font-mono)`

### Spacing & Layout

**Common Padding Values**
- `16px` - Standard card/cell padding
- `12px` - Input padding, button padding
- `8px` - Small component padding
- `4px` - Tight padding for status bars

**Common Gap Values**
- `8px` - Standard gap between elements
- `10px` - Gap between toolbar items
- `12px` - Gap between list items

**Common Border Radius**
- `--radius: 4px` - Standard radius
- `--radius-sm: 4px` - Small radius
- `4px` - Cell/input border radius (most common)
- `3px` - Some input border radius
- `4px` - Badge/type icon radius
- `50%` - Avatar circle

### Shadows

- `--shadow-sm: none` - Cards, cells, elevated surfaces (no box-shadow, uses border)
- `--shadow-md: 0 4px 16px rgba(0,0,0,0.08), 0 2px 6px rgba(0,0,0,0.04)` - Dropdowns, modals
- `--shadow-lg: 0 8px 32px rgba(0,0,0,0.12)` - Large overlays
- `--shadow-overlay: 0 4px 24px rgba(0,0,0,0.16)` - Modal overlays

## Layout Components

### AppShell

**Purpose**: Root layout wrapper for all authenticated pages

**Visual**: 
- Flexbox column layout, min-height viewport
- TopBar fixed at top (52px height)
- Sidebar + main content in flex row
- Sidebar on left, main content fills remaining space

**States**:
- Default: Sidebar expanded (200px wide)
- Collapsed: Sidebar collapsed (48px wide)
- No padding: Pass `noPadding` prop to remove main area padding (used for presentation mode)

**Styling**:
```javascript
root: { display: 'flex', flexDirection: 'column', minHeight: '100vh', background: 'var(--bg-primary)' }
body: { display: 'flex', flex: 1, overflow: 'hidden' }
main: { flex: 1, overflow: 'auto', padding: '32px' } // or padding: 0 with noPadding
```

**Component**: `web/src/components/AppShell.tsx`

**Missing from docs** (features exist in code but not documented here): AI Agent Panel (docked/floating/minimized modes), MOTD (Message of the Day) banners, Keyboard shortcut `?` for shortcuts modal, Skip to content link for accessibility.

### TopBar

**Purpose**: Header with logo, org name, and user dropdown

**Visual**:
- Dark background (`var(--nav-bg)`)
- Height: 52px, fixed at top
- Left: SVG logo grid (rectangles), brand divider, "Aether" text
- Center: Spacer (flex: 1)
- Right: Org name, avatar circle with initials
- Hamburger menu button (mobile)
- Keyboard shortcuts button (`?`)
- API Documentation dropdown link
- Settings link (admins)
- Profile settings link
- Admin link visible to platform admins only

**States**:
- Default: Org name + avatar visible
- Dropdown open: White dropdown (200px width) with name, email, "Sign out" button
- Avatar: Circle button, 30x30, `var(--accent-light)` background, `var(--accent)` border/text, initials centered

**Interactions**:
- Click avatar → dropdown toggle
- Click outside → dropdown close
- "Sign out" button → logout

**Styling**:
```javascript
bar: { height: 52, background: 'var(--nav-bg)', borderBottom: '1px solid var(--nav-border)', display: 'flex', alignItems: 'center', padding: '0 16px 0 8px', gap: 12 }
avatar: { width: 30, height: 30, borderRadius: '50%', background: 'var(--accent-light)', border: '1.5px solid var(--accent)', color: 'var(--accent-hover)', fontSize: 13, fontWeight: 700 }
dropdown: { position: 'absolute', right: 0, top: 38, background: 'var(--bg-card)', border: '1px solid var(--border)', borderRadius: 8, boxShadow: '0 4px 16px rgba(0,0,0,0.12)', minWidth: 200 }
```

**Component**: `web/src/components/TopBar.tsx`

### Sidebar

**Purpose**: Left navigation rail

**Visual**:
- Dark background (`var(--nav-bg)`)
- Width: 48px collapsed | 200px expanded
- Transition: width 0.2s ease
- Nav items: vertical stack, icons centered, text appears on expand
- Bottom: Chevron toggle button (collapse/expand)

**Nav Items — Main section** (top to bottom):
1. Files / Notebooks (BookOpen icon) — routes to `/` (file browser)
2. Dashboards (LayoutDashboard icon)
3. Connectors (Database icon)
4. Members (UserCircle icon)
5. Groups (Users icon) — shows "Admin" pill badge when user is admin + sidebar is expanded
6. Audit (ClipboardList icon)
7. Trash (Trash2 icon)

**Nav Items — AI Agents section**:
8. Agents (Bot icon)
9. Models (Brain icon)
10. Tools (Wrench icon)
11. Skills (Zap icon)
12. MCPs (Puzzle icon)

**States**:
- Collapsed: Width 48px, icons only (centered), padding: 8px 0
- Expanded: Width 200px, icons + labels, padding: 8px 12px
- Hover: Background `var(--accent-light)` (subtle)
- Active: `background: var(--accent-light)`, `color: var(--accent)`, active link highlights current page
- Toggle button: Bottom, transparent background, border top, chevron icon (direction based on state)

**Interactions**:
- Click nav item → navigate to page
- Click toggle → expand/collapse sidebar
- State persisted in localStorage (`aether_sidebar_expanded`)

**Styling**:
```javascript
sidebar: { display: 'flex', flexDirection: 'column', background: 'var(--nav-bg)', borderRight: '1px solid var(--nav-border)', transition: 'width 0.2s ease' }
item: { display: 'flex', alignItems: 'center', gap: 10, padding: expanded ? '8px 12px' : '8px 0', fontWeight: 500, fontSize: 13, borderRadius: 6 }
toggle: { display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '12px', background: 'transparent', border: 'none', borderTop: '1px solid var(--nav-border)', color: 'var(--text-secondary)' }
```

**Component**: `web/src/components/Sidebar.tsx`

## Cell Components

### Cell (Code & Text)

**Purpose**: Combined SQL + Markdown editor cell with toolbar, header, editor, output, and status bar. Both code and text cells share the same `Cell.tsx` component — behavior is controlled by the `type` prop (`code` or `text`).

**Visual**:
- Card background (`var(--bg-card)`), `borderRadius: 4`, `border: 1px solid var(--border)`
- Vertical layout: Meta bar (toolbar) → Editor → Output → Footer

**Cell Parts** (all inline in `Cell.tsx`):
1. **Meta bar**: Run button, type badge, connector dropdown (code cells), action icons
2. **Title**: Inline editable input that appears onClick, supports markdown rendering
3. **Editor**: CodeMirror editor (code cells) or textarea + ReactMarkdown preview (text cells), padding 14x16px, min-height 72px
4. **Output**: Table or chart or error display (code cells only)
5. **Footer**: Timing/metrics info

**States**:
- **Default (editing)**: All parts visible
- **Running**: Spinner icon + "Running" text in run button
- **Collapsed**: `var(--bg-card)` background, compact height, title + "Expand" button
- **Source hidden**: Meta bar + output visible, editor hidden
- **Saving**: Footer shows "Saving…"
- **Saved**: Footer shows "Saved Xs ago"

**Interactions**:
- Ctrl+Enter / Cmd+Enter → Run cell
- Ctrl+Shift+F / Cmd+Shift+F → Format SQL
- Click cell → focused state (box-shadow border highlight)
- Editor auto-saves on every keystroke (debounced 1.5s)
- Image paste (text cells): Uploads to `/api/v1/notebooks/:id/attachments`

**Actions in meta bar**: Run, Duplicate, Copy link to cell, Merge with previous slide, Add to dashboard, Hide output (code only), LIMIT selector (code only), Cell number indicator, Move up/down, Toggle source, Toggle collapse, History, Delete

**Component**: `web/src/components/Cell.tsx`

### Cell Meta Bar

**Purpose**: Inline action bar for Cell (unified for code and text types). Not a separate component — embedded in `Cell.tsx`.

**Visual**:
- Background: `var(--bg-cell-code)` or `var(--bg-cell-text)`
- Min-height: 32px
- Border bottom: `1px solid var(--border-light)`
- Two sections: Left (actions) and Right (controls)

**Left Side** (actions):
- **Run button** (code cells only): Purple accent button, white text, 12px font, 600 weight, "Run" + Play icon
- **Type badge**: Small pill badge showing "SQL" or "MD", monospace font, 10px, 700 weight
- **Connector dropdown** (code cells only): Inline `<select>`, monospace, max-width 180px
- **LIMIT selector** (code cells only): Inline `<select>` for result row limit

**Right Side** (controls):
- Cell number indicator
- Duplicate, Copy link, Merge with previous slide, Add to dashboard, Hide output
- Move up/down, Toggle source, Toggle collapse, History, Delete

### Cell Title

**Purpose**: Inline editable title for cells. Not a separate component — embedded in `Cell.tsx`.

**Visual**:
- Inline `<input>` that appears onClick
- Supports markdown rendering in title
- Slug-based placeholder generator

### OutputRenderer

**Purpose**: Display cell execution results (table, chart, error, or text)

**Visual**:
- Container inside cell, border top divider
- No padding container, children provide their own

**Output Types**:

1. **Table** (type: 'table'):
   - **Header bar**: Row count + column count, "X rows · Y columns", monospace font, 11px, gray text
   - **View toggle**: Two buttons "Table" and "Chart" in segmented control (2px gap, gray background, white active)
   - **Table view**:
     - Sticky header (`position: sticky; top: 0`)
     - White header background, `border-bottom: 1px solid var(--border)`
     - Column names: Bold, 12px, monospace
     - Type badges: Small pill, 10px, background `var(--bg-primary)`, border `var(--border-light)`, shows type icon (e.g., "#", "Aa", calendar icon)
      - Rows: White background (no alternating row colors)
     - Max height: 340px, scroll horizontally and vertically
     - Cells: Monospace 13px, null values italicized and gray, JSON objects stringified
   - **Chart view**: Opens ChartView component (see below)

2. **Error** (type: 'error'):
   - **Visual**: Background `var(--error-light)`, border-color `var(--error-border)`, red text
   - **Label**: Bold "ERROR" uppercase, 11px, `var(--error-text)`
   - **Message**: Monospace, 13px, pre-wrap, preserves newlines
   - No table rows or charts

3. **Text** (type: 'text'):
   - **Visual**: Gray background (`var(--bg-secondary)`), monospace
   - **Styling**: `pre` tag, monospace 13px, padding 12x16px, border top

4. **Empty**:
   - **Visual**: "No results returned" text, gray, 13px, padding 12x16px

**Styling**:
```javascript
table: { width: '100%', borderCollapse: 'collapse', fontSize: 13, fontFamily: 'var(--font-mono)' }
th: { padding: '9px 16px', textAlign: 'left', background: 'var(--bg-card)', borderBottom: '1px solid var(--border)', position: 'sticky', top: 0 }
td: { padding: '7px 16px', borderBottom: '1px solid var(--border-light)', fontSize: 13 }

null: { color: 'var(--text-muted)', fontStyle: 'italic' }
badge: { fontSize: 10, background: 'var(--bg-primary)', border: '1px solid var(--border-light)', borderRadius: 4, padding: '1px 5px' }
```

**Component**: `web/src/components/OutputRenderer.tsx`

**Type Icons** (column type badges):
- **String** (string/varchar/text/char): "Aa"
- **Integer** (int/int2/int4/int8/bigint/smallint): "#"
- **Float** (float/float4/float8/double/decimal/numeric/real): "0.1"
- **Boolean** (bool/boolean): ToggleLeft icon
- **Date** (date): Calendar icon
- **Datetime** (datetime/timestamp/timestamptz): Clock icon
- **Time** (time): Timer icon
- **Interval** (interval): Sigma icon
- **Array** (array): "[]"
- **JSON** (json/jsonb): "{}"
- **UUID** (uuid): Fingerprint icon
- **Null** (null): Ban icon
- **Bytes** (bytes/bytea): Binary icon
- **Unknown**: "?"

**Missing from docs** (features exist but not documented): Row number column, detailed cell panel with navigation, sortable columns, CSV export, JSON export, resizable output height.

### ChartView (ECharts)

**Purpose**: ECharts visualization wrapper for table data. Each chart type lives in `web/src/charts/{Name}Chart.tsx` and exports a `ChartModule`.

**Positioning Convention (critical)**:
All ECharts-based charts must follow this layout pattern to prevent title/legend/grid overlap:

```
title: config.title ? { text: config.title, left: 'center', top: 8, textStyle: ... } : undefined,
legend: config.showLegend !== false ? { top: config.title ? 32 : 0, ... } : undefined,
grid:   { top: config.title ? 56 : (showLegend ? 30 : 8), ... }
```

For non-grid charts (pie, sankey, map geo), adjust series center/top:
```
pie center:    [x, config.title ? '58%' : '50%']
tree top:      config.title ? '16%' : '8%'
```

This matches all existing charts — see the JSDoc on `ChartModule` in `web/src/charts/types.ts`.

**Chart Types**:
- **Bar/Stacked Bar**: Vertical bars, X-axis bottom, Y-axis left, grid, tooltip
- **Line**: Lines with dots, smooth/connectNulls optional, dataZoom
- **Area**: Filled areas under lines
- **Scatter**: Dots, optional color/size columns for 3rd/4th dimensions, dataZoom always on
- **Pie/Donut**: Circular slices, roseType, startAngle, padAngle. Uses `labelColumn || xAxis` for names
- **Timeline**: Gantt-style (range mode) or event dots (point mode), swim lanes via groupBy
- **Sankey**: Flow diagram, auto-layout, nodeAlign/nodeWidth/nodeGap
- **Hierarchy Tree**: Parent-child tree, configurable layout/top-down
- **Big Number**: Plain HTML (no ECharts), valueColumn + label + prefix/suffix
- **Map**: Geo scatter (world map) or fallback axis scatter

**Colors** (7-color palette):
- `#6366f1` (indigo), `#22d3ee` (cyan), `#f59e0b` (amber), `#10b981` (emerald)
- `#ef4444` (red), `#8b5cf6` (violet), `#ec4899` (pink)

**Component**: `web/src/charts/index.tsx` (`ChartView`)

## UI Controls

### ConnectorSelector

**Purpose**: Dropdown input to select a database connector

**Visual**:
- Native `<select>` element
- Monospace font, 12px, font-weight 600
- Background: white, border: 1px solid var(--border), border-radius: 4px
- Padding: 4px 8px
- Max-width: 180px

**Options**:
- First option: "— Inherit from notebook —" (empty value, gray text)
- Connector options: Shows connector name

**States**:
- **Default**: Gray text if no connector selected (`var(--text-muted)`)
- **Selected**: Primary text color (`var(--text-primary)`)
- **Hidden stored reference**: The select falls back to its placeholder and a muted (11px `var(--text-muted)` DM Sans) "Current connector is unavailable" hint renders beside it (`ConnectorUnavailableHint.tsx`, referenced via `aria-describedby`); it appears whenever the current value is set but absent from the rendered options — e.g. a non-executable provisioner.

**Component**: `web/src/components/ConnectorSelector.tsx`

### ParametersBar

**Purpose**: Display and manage notebook-level SQL parameters

**Visual**:
- Background: `var(--bg-secondary)` (light gray)
- Border bottom: `1px solid var(--border-light)`
- Padding: 6px 40px
- Height: min 40px
- Horizontal layout, items wrap on narrow screens

**States**:

1. **Viewing mode** (default, parameters exist):
   - Info icon (?): Shows tooltip on hover about parameter syntax
   - Parameter inputs: Label (bold monospace) + input field, side-by-side
   - Settings gear icon button: Click to enter edit mode

2. **Edit mode** (managing parameters):
   - "Parameters" title, info icon, then parameter rows
   - Each row: Name input + Type dropdown + Default value input + X remove button
   - "Add" button (dashed border)
   - "Cancel" + "Save" buttons on right

**Parameter Types** (dropdown):
- string
- number
- boolean
- date
- daterange

**Styling**:
```javascript
bar: { background: 'var(--bg-secondary)', borderBottom: '1px solid var(--border-light)', padding: '6px 40px', display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8, minHeight: 40 }
paramField: { display: 'flex', alignItems: 'center', gap: 5, fontSize: 12 }
paramName: { fontFamily: 'var(--font-mono)', fontWeight: 700, color: 'var(--text-secondary)', fontSize: 11 }
paramInput: { padding: '2px 7px', border: '1px solid var(--border)', borderRadius: 4, fontSize: 12, fontFamily: 'var(--font-mono)', background: 'white', width: 110 }
manageBtn: { padding: '3px 8px', fontSize: 11, fontWeight: 600, background: 'var(--border)', border: '1px solid transparent', borderRadius: 4, cursor: 'pointer', color: 'var(--text-muted)' }
```

**Component**: `web/src/components/ParametersBar.tsx`

### SchemaBrowser

**Purpose**: Explore database tables, columns, and types

**Visual**:
- Left sidebar panel
- Tree structure with expansion arrows
- Tables > columns > types

**Interactions**:
- Click table → expand/collapse
- Click column → copy name to clipboard (?)

**Component**: `web/src/components/SchemaBrowser.tsx`

**Missing**: Search/filter input, loading/error states, TreeItem and PanelHeader subcomponents.

### FavoriteButton (bookmark toggle)

**Purpose**: Per-resource bookmark toggle, backed by the shared `['favorites']` cache (`useFavorites` / `useToggleFavorite`)

**Visual**:
- Built on the shared row-action metrics: 26×26px (36 on touch), 1px hairline border, 4px radius, 13px Lucide `Bookmark`
- Unfavorited: secondary ink, outline glyph. Favorited: amethyst ink (`row-action--pinned`), `fill="currentColor"`; the accent survives the generic hover ink swap
- `aria-pressed` carries the state; `aria-label`/`title` are "Add to favorites" / "Remove from favorites"; clicks `stopPropagation()` so row navigation never fires
- Disabled while the favorites listing is still loading (state unknown); a listing *error* keeps the button live (add-only fallback), so a transient failure never bricks it

**Reveal pattern (list rows)**: rows opt in with `.favorite-host`; the toggle wrapper carries `.favorite-reveal` and is hover/focus-revealed on fine pointers, always visible on coarse pointers and on grid cards. Hiding is opacity-only — never `display: none` — so the reserved space never shifts. The actions cell reserves the wider width with `.row-actions-cell--favorite`: 104px (75px grid + 26px bookmark + 3px gap) on fine pointers, 136px (96px grid + 36px bookmark + 4px gap) on coarse pointers. A pinned (`aria-pressed="true"`) toggle stays visible at rest.

**CSS caveat**: `.row-action:disabled` sets `opacity: 0.45` and out-specifies the hidden default, which would flash an unpressed, still-disabled bookmark into view while the favorites listing settles. The overriding rule (`.favorite-reveal:disabled:not([aria-pressed="true"]) { opacity: 0 }` inside `@media (pointer: fine)`) must stay declared *before* the hover rules — both are specificity (0,3,0), so the later `.favorite-host:hover .favorite-reveal` has to win or a bookmark being removed blinks out from under the cursor.

**Component**: `web/src/components/FavoriteButton.tsx`; shared state in `web/src/hooks/useFavorites.ts` (`useFavorites`, `useIsFavorite`, `useToggleFavorite`).

### Kbd (keyboard chip)

**Purpose**: The shared keyboard-hint chip — imported by the shortcuts modal, the search palette input/footer, and the top-bar search field

**Visual**:
- `<kbd>` in 11px JetBrains Mono, 3px radius, 2px 6px padding, secondary canvas fill with a hairline border, `nowrap`
- `tone: 'chrome'` swaps to the translucent white-on-dark treatment (`rgba(255,255,255,0.08)` fill / `0.18` border, `--nav-text` ink) for the always-dark navigation band, where the body tokens nearly vanish; the default body tone is byte-identical for palette/modal callers

**Component**: `web/src/components/Kbd.tsx`

## Page Components

### Resource catalog pages (shared pattern)

Connectors, Models, Tools, Skills, MCP Servers, Agents, Warehouses, and Dashboards manage a
resource list with the same interaction pattern, extracted from ConnectorsPage:

- **Create / Edit in a modal** — "+ New X" and the Edit row action open a centered `FormModal`
  (`web/src/components/FormModal.tsx`): a two-column field grid (`repeat(auto-fit, minmax(220px,
  1fr))`, `min(760px, 92vw)` wide by default) over a sticky footer with Cancel and the primary
  submit button. Errors render inline above the footer, `initialFocusRef` focuses the first field,
  and Escape / backdrop click close the dialog and return focus to the trigger. Forms never render
  inline in the page body.
- **Icon row actions** — the Actions column is right-aligned and uses `RowActions`
  (`web/src/components/RowActions.tsx`): 26×26px bordered icon buttons (36px on touch) with
  `row-action--accent` for Edit and `row-action--danger` for Delete (red only on hover).
  `RowActionsBreak` forces the next action onto a second line so actions stay in right-aligned
  pairs — Test + Edit on the first line, Permissions + Delete on the second. The header cell carries
  `row-actions-header` with an sr-only "Actions" label, and the column shrink-wraps to its buttons.
- **Test feedback** — resources with a test endpoint (connectors, models, tools, MCP servers) show a
  Status column with a `StatusBadge`: "Testing…" (neutral), "Connected" (check), "Failed" (X, with
  the full message in the tooltip), or an italic muted "Unknown — click Test". The Test row action
  spins while its request runs.
- **Bookmark toggle** — every catalog row carries the `FavoriteButton` bookmark immediately left of
  the icon-actions grid (hover-revealed on fine pointers, always visible on touch and on cards), in
  a cell widened by `.row-actions-cell--favorite` so revealing it never shifts the row. See
  FavoriteButton above.
- **Delete** — the danger Delete row action opens the shared `ConfirmDialog`; only its confirm
  button is destructive-styled.
- **Permissions** — the Permissions row action opens the `PermissionsPanel` overlay.

Agent create/edit uses the same modal principle with its own two-pane dialog (`AgentsPage.css`): a
summary rail on the left, configuration fields on the right, and a full-screen takeover below 768px.

### HomePage (File Browser)

**Purpose**: Filesystem browser — navigate folders and all resource types (notebooks, connectors, dashboards)

**Navigation**: Controlled by `?folder=<uuid>` query param. Absent = root level.

**Visual**:
- AppShell wrapper with TwoPanelLayout: left FolderTree sidebar + right content area
- **Breadcrumb** (top): "Files" root crumb (with Home icon) + clickable ancestor segments separated by "/"
- **Toolbar**: "+ New Folder", "+ New Notebook", "+ New Dashboard", "Import .ipynb" buttons
- **Search/filter**: Input field for filtering items
- **Inline create form**: Input + Create/Cancel buttons
- **Folders section**: Auto-fill grid, cards with folder icon + name + optional "home" badge
- **Notebooks / Connectors / Dashboards sections**: Vertical lists, rows with type icon + name + link
- **Recent items** section below folders
- **Bulk selection**: Checkboxes for batch operations
- **Empty state**: Folder icon, "This folder is empty"

**Context menu (`⋯` button on every item)**:
- Opens a fixed-position dropdown (z-index 1000)
- Items: Rename (folders + notebooks only), Duplicate (notebooks only), Move to…, Permissions, Delete
- Closes on outside click
- Menu clamps to viewport bottom edge

**Inline rename** (appears after clicking Rename):
- Input pre-filled with current name, replaces the name display
- Confirm on Enter or blur, cancel on Escape
- Calls `PUT /api/v1/folders/:id { name }` or `PUT /api/v1/notebooks/:id { title }`

**Move to… modal**:
- Centered overlay with semi-transparent backdrop
- Navigable folder tree with breadcrumb; "Move here" confirm button
- Calls appropriate `PUT` endpoint with `parent_id` or `folder_id` (null = move to root)

**Permissions**:
- Clicking "Permissions" in the `⋯` menu opens the `PermissionsPanel` dialog
- `permissionsTarget` state `{ type, id, name }` controls which panel is open

**Pagination**: each section shows a first page of 50 (server default) with an instrument-label counter (`50 of 1,247`) and a "Load more" button when `has_more`; load-more fetches `GET /folders/{id}/contents` (root: `GET /folders/contents`) and appends into local state — the first page wins after any invalidation, and appended ids are deduped

**Favorites view (`?fav=1`)**: a bookmark chip beside the filter input swaps the folder listing for a flat cross-folder favorites listing from `['favorites']`, grouped by type with folder paths; the chip is URL-synced (refresh/back keep it) and the local name filter applies to the loaded rows. While the local filter is active and items remain unloaded, a muted hint points at the palette. Errors follow the shared favorites policy (see Error below): cached rows win, and the error panel shows only when nothing has ever loaded

**Component**: `web/src/pages/HomePage.tsx`

### SearchPage (`/search`)

**Purpose**: Deep-linkable full search results — the palette's "View all results" destination

**Visual**:
- Standard `AppShell`; a large autofocused input when `q` is empty, then a filter chip row (All + the types present in results; the active chip takes the accent border + ink) and the Favorites chip
- Groups per type at `limit=20` (the API cap) with instrument-label section headers, accent type icons, highlighted title/snippet spans, two-line mono snippets when content matched, folder path + subtitle meta, and a `FavoriteButton` per row
- A muted "More matches — refine your search" line when the response's window-bounded `has_more` is set; nothing-found renders `No matches for “q”`; errors show a muted message plus Retry

**URL contract**: the URL is the state — `?q=` (trimmed query), `?type=` (one type chip; absent = All), `?favorites=1`. Typing debounces `q` into the URL replace-style (a search session cannot bury the back button); chip clicks push history so back/forward restores the filtered view. The page does not render the palette; Ctrl/Cmd+K still opens it anywhere (see AppShell shortcuts).

**Component**: `web/src/pages/SearchPage.tsx`; hook `web/src/hooks/useResourceSearch.ts` (debounce, abort, `keepPreviousData`).

### NotebookPage

**Purpose**: Main editing view for a single notebook

**Layout**:
- AppShell wrapper
- Top area: Back button (<), notebook title, connector selector (dropdown)
- Left sidebar (optional): Schema browser (toggle to show/hide)
- Right sidebar (optional): Parameters, schedules, history panels (toggle to show/hide)
- Center: Vertical stack of cells (CodeCell/TextCell components)
- Floating actions: + Add SQL cell / + Add Markdown cell buttons

**Sidebars**:
- **Schema Browser**: Right-side panel, shows tables/columns
- **Parameters Bar**: Top bar below notebook title, shows parameter inputs
- **Schedules Panel**: Right-side panel, manage scheduled runs
- **History Panel**: Right-side panel, version history for selected cell

**Cell Management**:
- Cells stack vertically, 16px gap between cells
- Add cell buttons: Bottom of page or floating
- Drag to reorder (dnd-kit) — implemented
- Keyboard shortcuts: Ctrl+Enter run, Ctrl+Shift+F format

**Visual**:
- Background: `var(--bg-primary)` (off-white)
- Cells: White cards, 10px radius, shadow
- Side panels: Light gray backgrounds, border left/right

**Component**: `web/src/pages/NotebookPage.tsx`

### DashboardsPage

**Purpose**: List all dashboards + create new

**Visual**:
- Similar to HomePage layout
- Grid/list toggle (same pattern, persisted in localStorage)
- "+ New Dashboard" opens a `FormModal` with a Title field
- Each list row / grid card has a danger icon Delete action (shared `RowActions`) that opens a `ConfirmDialog`; rows also carry the `FavoriteButton` (cards keep it always visible)
- Dashboard cards show title, edit date, optional Public badge
- A bookmark Favorites chip (URL-synced `?fav=1`, like the Files page) filters rows/cards client-side from `['favorites']`; filtering never runs against an unknown (still-loading) id set, and the count follows the filtered list

**Component**: `web/src/pages/DashboardsPage.tsx`

### DashboardPage (App surface)

**Purpose**: The full-bleed, chrome-free viewer for a dashboard — the App surface at `/dashboards/:id/view`

**Layout**:
- Bare `AppShell` (no rail or top bar): `AppHeader` masthead (title, subtitle, freshness, refresh) → quiet filter strip (`DashboardVariableBar`) → widget grid (react-grid-layout)
- Masthead content comes from `dashboards.settings.app`: `title`, `subtitle`, `width` (`fixed` = 1200px content column, `full` = viewport), and the `show_header` / `show_refresh` / `show_last_updated` toggles; `layout` (`grid` | `custom`) is reserved for a later wave
- **Chapters** — `settings.tabs` (≤10) renders a tab bar under the masthead; each widget belongs to a chapter via `widgets.layout.tab` (empty or unknown → the first tab), the active chapter rides `?tab=`, and each chapter's grid compacts its own rows. No tabs → a single implicit chapter and no bar
- **Filter scoping** — `settings.app.filter_scope: "tab"` shows each chapter only the filters its widgets use (plus the transitive option/depends_on closure); hidden pins stay in the URL and a muted "n filters set in other chapters" line names them. Inference: `web/src/utils/chapterFilters.ts`
- **Published vs draft** — viewers render the latest published snapshot (`published_version`) and never connect to the relay; editors get a `Preview draft` / `View published` toggle. `?preview=draft` connects the live document (LIVE chip + muted `Draft preview` badge) and is the only mode with auto-refresh controls
- **Theme** — the surface is wrapped in `AppThemeProvider`, which resolves `settings.app.theme` over `org_branding` over the defaults into scoped CSS variables on an `.app-theme` container (plus a chart-palette override); unreadable tokens fall back per field (WCAG guardrails in `web/src/utils/appTheme.ts`). Fonts are the curated self-hosted set (DM Sans / JetBrains Mono / system)
- The editor (`/dashboards/:id`, `DashboardEditorPage.tsx`) keeps the standard app shell; its **View** link opens this surface, its **App settings** panel edits `settings.app` (incl. the filter-scope toggle and field HelpTips) and the dashboard **Grid columns** (6–24; a change rescales widget layouts), and its **Review** button opens the App health drawer (the `review_dashboard` heuristics with jump-to-widget); its header carries the publish status chip (`vN` / `Not published`, amber dot on unpublished changes) + **Publish** button, with the version drawer for history + restore ("restore copies the version into the draft — publish to make it live"). The add-widget picker's notebook and cell pickers are searchable (the `VariableSelect` listbox) — long notebook lists filter as you type.
- The public dashboard page reuses the same renderer, with `public_live` gating live queries

**Widgets**:
- Cell-linked (table/chart output from a notebook cell; renders the notebook's current outputs — cells are not versioned) or query-backed (`widgets.connector_id/query/language`)
- **metric** — one reading computed client-side over the query's returned rows (`config.metric`: `value_column`, `aggregation`, `format`, optional `comparison` delta/percent, optional `sparkline`). Values use the reading type role (see DESIGN.md): JetBrains Mono, tabular numerals, `clamp(20px, 9cqw, 32px)` at 700 with -0.5px tracking, above a 10px uppercase tracked mono label; comparison deltas take semantic color + a direction icon on up/down moves
- **text** — markdown panel with `{{variable}}` interpolation; values insert as plain text and raw HTML never renders (no `rehypeRaw`), so interpolation cannot become a rendering surface
- **html** — script-free HTML/CSS panel (source-less), rendered by `HtmlWidget` (see below): sanitized markup in a `sandbox=""` frame with a CSP meta and the resolved app-theme tokens as CSS variables. The picker offers "HTML panel" only while the org switch is on; disabling shows `HTML panels are disabled for this organization.` in the app, public page, and editor, and blocks new panels
- **custom** — sandboxed HTML/CSS/JS component with data bindings (source-less), rendered by `CustomWidget` + `SandboxedFrame` (see below): the author bundle runs in an `allow-scripts` opaque-origin frame (`connect-src 'none'`) and receives bound widget data through a validated postMessage bridge. Only offered while `custom_code_enabled` is on; disabling shows `Custom code is disabled for this organization.` on every surface and blocks new components. `settings.app.layout: "custom"` renders the first component full-bleed; the others badge as "Data source" in the editor
- **Table column formats** — `config.table.columns` stores an array of `{ name, format: { style: number | currency | percent, currency, decimals, compact } }` entries; `tableConfigFrom` parses them into the name→format map applied in `OutputRenderer`'s table
- **Appearance** — every widget accepts `config.appearance`: `background` (`card` | `transparent`), `border` (drawn only on cards), outer `padding` (`none` | `sm` | `md`), `align` (`left` | `center` | `right`). The defaults reproduce the standard widget card exactly

**Component**: `web/src/pages/DashboardPage.tsx`

See also: `DashboardEditorPage.tsx` for the editor; `e2e/dashboard-app.spec.ts` for the App surface spec.

### HtmlWidget (HTML panel)

**Purpose**: Render a dashboard `html` widget — a script-free HTML/CSS panel — on the app, public, and editor surfaces.

**Visual**:
- The frame fills its widget card (`100% × 100%`, borderless); `sandbox=""` + `referrerPolicy="no-referrer"` + a CSP `<meta>` (`default-src 'none'`; images `data:`/origin; inline styles) means the panel cannot script, navigate, submit forms, or reach the parent
- **States**: the rendered frame; `HTML panels are disabled for this organization.` (org switch off — the same placeholder renders in the app, public page, and editor); `Empty HTML panel — edit it in the dashboard editor.` (no markup and no css)
- **Theme**: the resolved `AppThemeProvider` tokens inject as `:root` CSS variables plus body defaults, so `var(--accent)`, `var(--text-primary)`, … work inside the panel and follow `color_scheme`. The editor's grid cards and the drawer preview resolve the same dashboard theme locally (`useResolvedAppTheme`), so edit mode is a faithful preview of the published look; the editor chrome itself stays on the global theme
- **Scrollbars**: the frame restates the app's scrollbar language (7px, transparent track, subtle thumb) themed off the resolved text color, plus `color-scheme`, so the frame's native scrollbars follow the panel scheme instead of the browser default
- **Authoring preview**: the widget drawer renders the same component under the Panel HTML / Panel CSS editors (200px), resolved with the dashboard's app theme, so the preview is exactly what viewers get

**Component**: `web/src/components/HtmlWidget.tsx`; see also `web/src/components/WidgetConfigDrawer.tsx`, `e2e/html-panel.spec.ts`.

### SandboxedFrame + CustomWidget (custom component)

**Purpose**: Render a dashboard `custom` widget — an author's HTML/CSS/JS with data bindings — on the app, public, and editor surfaces, safely.

**Visual**:
- `SandboxedFrame` fills its container (`100% × 100%`, borderless) with `<iframe sandbox="allow-scripts" referrerPolicy="no-referrer" title="Custom component">` — **no** `allow-same-origin`, so the frame is an opaque origin: `document.cookie` and `localStorage` are unreachable, and every outbound request is blocked by the CSP `<meta>` (`default-src 'none'`; inline script/style only; `img-src`/`font-src` `data:` + origin; `connect-src 'none'`; `form-action 'none'`; `base-uri 'none'`). The author bundle is composed into one `srcdoc` document; `</script>`/`</style>` breakouts are neutralized, and the resolved app-theme tokens inject as `:root` variables plus body defaults
- **States**: the rendered frame; `Custom code is disabled for this organization.` (org switch off — app, public page, and editor); `Empty custom component — edit it in the dashboard editor.` (no html/css/js). A dangling binding renders as a per-key error inside the component, never a crash
- **Bridge**: frame→host `ready` / `request_data {key}` / `open_link {href}`; host→frame `init {theme, variables, bindings}` / `data {key, result}` / `error {key?, message}`; the host accepts a frame only when `event.source === iframe.contentWindow` and `event.origin === 'null'`, posts with `targetOrigin: '*'`, and ignores malformed frames. A request before its data resolves answers `error` — the host never pushes unsolicited, so components retry on error frames. `open_link` opens http(s) in a new tab with `noopener,noreferrer`
- **Data**: bound **query** widgets execute as the viewer through `POST /dashboards/{id}/execute` (or the public endpoint), inheriting published resolution, variables, connector selection, cache, and rate limits; bound **cell** widgets resolve their stored outputs (never executed). Requests answer `error` when the viewer lacks `view_with_data`, or on a non-live public page
- **Full custom page**: with `settings.app.layout: "custom"`, the app surface renders the first custom component full-bleed with no card chrome and hides every other widget (they remain available as bindings); the editor badges non-components "Data source"
- **Authoring preview**: the drawer renders the three editors (CodeMirror 6 via `CodeMirrorField`, lazy grammars, 600 ms debounce + unmount flush) + the binding picker under a live `SandboxedFrame` preview with no bound data — components move to the draft for review before publish

**Component**: `web/src/components/SandboxedFrame.tsx`, `web/src/components/sandboxedFrame.ts` (pure builders/parsers), `web/src/components/CustomWidget.tsx`, `web/src/components/CustomBindingQuery.tsx`; see also `web/src/components/WidgetConfigDrawer.tsx`, `e2e/custom-widget.spec.ts`.

### ConnectorsPage

**Purpose**: Manage database connections

**Visual**:
- List of connectors, each showing: Name, Type (Postgres/ClickHouse/OpenSearch/Databricks), database name, status
- "New Connector" button opens the shared create `FormModal` (with a Test Connection control in the modal footer); the Edit row action opens the same shell
- Per-row Status column: "Testing…", "Connected", "Failed" (message in tooltip), or "Unknown — click Test"
- Access-mode badge per connector ("Managed — table grants enforced/off" or "Shared credential — not table-scoped")
- **Reference implementation** of the shared resource catalog pattern above: `FormModal` create/edit, `RowActions` icon actions (Test, Edit, Permissions, Link/Unlink, Set default, Delete), `ConfirmDialog` delete, `PermissionsPanel`

**Form**:
- Name input
- Type dropdown (Postgres, ClickHouse, OpenSearch, Databricks)
- Connection details (host, port, database, credentials)
- Test connection button

**Component**: `web/src/pages/ConnectorsPage.tsx`

### MembersPage

**Purpose**: Manage organization members

**Visual**:
- List of members (name, email, role)
- Invite button
- Role change dropdown (viewer/editor/admin)
- Remove member button

**Special Note**:
- Hides top bar menu when viewing (different layout than other pages)
- Shows only name and back button

**Component**: `web/src/pages/MembersPage.tsx`

### AdminPage

**Purpose**: Platform admin controls (visible only to platform admins)

**Visual**:
- List of organizations
- User management across orgs
- Platform-wide audit log

**Component**: `web/src/pages/AdminPage.tsx`

### GroupsPage

**Purpose**: Manage org groups — view all groups, expand to see members, admin-only create/rename/delete

**Visual**:
- AppShell wrapper
- "+ New Group" button (admin only), inline create form with name input
- Group rows: accordion-style, clicking the row header expands/collapses
  - Collapsed: Group name + member count + (admin) Rename / Delete buttons
  - Expanded: Member list with × remove per member + Add member `<select>` + Add button
- Rename: inline edit input (same Enter/Escape pattern as HomePage)
- Delete: `window.confirm` before API call
- ErrorBanner on any mutation failure

**Auth gating**:
- Create / Rename / Delete group buttons hidden for non-admin users
- Add member / Remove member hidden for non-admin users
- Members query (`GET /api/v1/members`) only fires when user is admin (`enabled: isAdmin`)

**Component**: `web/src/pages/GroupsPage.tsx`

### ProfilePage

**Purpose**: User profile — name, status, theme toggle

**Visual**:
- Edit name and status inline
- Light/dark theme toggle (persisted to localStorage)

**Component**: `web/src/pages/ProfilePage.tsx`

## Overlay Components

### PermissionsPanel

**Purpose**: Centered dialog for managing per-resource ACL entries

**Trigger**: "Permissions" option in the `⋯` context menu on any file-browser item, a notebook's Share menu, a session's Share button

**Visual**:
- Centered modal dialog (max width 640px, max height 80vh), z-index 2000; body scrolls, header and draft footer stay fixed
- Semi-transparent backdrop (`--bg-overlay`), clicking it or pressing Escape requests close
- **Header**: "Permissions" title + resource name + resource-type instrument badge
- **Session sharing card** (`agent_session` only): chat link with Copy, notebook picker, notebook-viewer inheritance switch
- **Add composer**: dashed "Add people or groups…" trigger expands an inline searchable picker (People / Groups / Organization sections, avatars and emails). Picking a subject reveals the capability chips and the Add button; `view` is preselected as the least-privilege default
- **Capability chips**: one chip per grantable action, always visible on each row; selected chips are amethyst-filled, `delete` uses the destructive wash. Chips toggle a local draft
- **Direct access**: subject rows (avatar + name + email/type + chips + remove); inherited entries sit in a separate read-only section labeled with the parent folder name
- **Draft footer**: amber "Unsaved changes" + Discard + Save, shown only while a draft exists; closing with a draft asks for confirmation
- **Empty state**: instrument icon tile + "No direct access yet" + sharing hint

**Actions per resource type**:
- `folder`: view, create, edit, manage, delete
- `notebook`: view, run, edit, share, delete
- `connector`: view, use, edit, share, delete
- `dashboard`: view, edit, share, delete, view_with_data
- `agent`: view, edit, delete
- `model_config`: view, edit, delete
- `skill`: view, edit, delete
- `mcp_server`: view, edit, delete
- `tool`: view, use, edit, delete
- `agent_session`: view (read-only shares)

Folder grants are coarse and expand onto the items inside (mirroring the resolver's `folderActionImplications`): the read-only inherited section shows folder `edit` as also granting notebook `run`, connector/tool `use`, and dashboard `view_with_data`, and folder `manage` as also granting `share`. A full folder grant therefore displays every chip selected for the inherited entry, matching the access the API actually enforces.

**API calls**:
- `GET /api/v1/acl/:resource_type/:resource_id` — load entries
- `PUT /api/v1/acl/:resource_type/:resource_id` — replace full ACL (requires `manage`/`share` permission)
- `GET /api/v1/members`, `GET /api/v1/groups` — populate the subject picker
- `GET /api/v1/folders/:id` — resolve the parent folder name for inherited entries

**Props**:
```tsx
interface PermissionsPanelProps {
  resourceType: 'folder' | 'notebook' | 'connector' | 'dashboard' | 'agent' | 'model_config' | 'skill' | 'mcp_server' | 'tool' | 'agent_session'
  resourceId: string
  resourceName: string
  parentFolderId?: string
  resourceOwnerId?: string
  canEdit?: boolean
  sessionNotebookInheritance?: SessionNotebookInheritance
  sessionNotebookLink?: SessionNotebookLink
  onClose: () => void
}
```

**Component**: `web/src/components/PermissionsPanel.tsx`

### AppHealthPanel

**Purpose**: The editor's cohesion checklist — the same heuristics the agent's `review_dashboard` tool runs, with jump-to-widget

**Trigger**: The editor header's **Review** button (desktop, next to App; requires editing)

**Visual**:
- Right drawer (420px, same chrome as App settings / version history; portal + backdrop, Escape closes, focus trap)
- Note line: "The same composition checks the agent runs before publishing. Findings with a widget jump to it."
- Findings grouped by severity as instrument labels — **Errors (n) / Warnings (n) / Notes (n)** — each a recessed card: message, then a meta row with the chapter id (uppercase mono) and the fixing tool as an accent "Fix" hint ("Configure the widget", "Arrange the layout", "Open App settings", "Publish the draft")
- Widget-scoped rows are buttons: clicking scrolls to, focuses, and flashes the widget (`.dash-widget-highlight` forces the hover ring); a target in an inactive chapter asks the editor to switch chapters first, then retries
- Messages name widgets the editor way (config title/label, else "the metric"/"the table"/"the text panel"); widget IDs never surface in copy
- Empty state: "No issues found" + "Layout, content, and surface checks are clear."
- Every open re-checks (`staleTime: 0`, `refetchOnMount: 'always'`), so the app-wide 30s staleTime never serves a stale report

**API calls**: `GET /api/v1/dashboards/:id/review` (edit-gated; findings + view/preview/public links)

**Component**: `web/src/components/AppHealthPanel.tsx`

### HelpTip

**Purpose**: Accessible field help from the shared source (`web/src/app-builder/fieldHelp.ts`), used by the widget drawer and the App settings panel

**Visual**:
- A 16px muted ⓘ button beside a field label; a small popover (260px, card background, hairline, shadow) opens below it with the field label, one-line hint, and — where the value is subtle — a mono example chip
- Opens on click, Enter, or Space (explicit key handling cancels the native button activation so the toggle runs once); closes on Escape (focus returns to the trigger) or when focus leaves the tip; the trigger carries `aria-describedby` while open. Never hover-only, so keyboard and touch reach the same help

**Component**: `web/src/components/HelpTip.tsx`

### SearchPalette

**Purpose**: The Ctrl/Cmd+K command palette — debounced whole-catalog search over the search API

**Trigger**: Ctrl/Cmd+K (AppShell), the top-bar search field, or any "search everything" affordance

**Visual**:
- Portal overlay at `z-index: 1700` over the `--bg-overlay` scrim (the shared `scrim-enter` fade); the panel is `min(640px, 92vw)`, max-height 68vh, 8px radius, hairline border, floating-large shadow, offset 15vh from the top (8vh on mobile)
- A search-rows input with the magnifier, then grouped rows: instrument-label section headers with type icons, each row an accent icon + highlighted title + one-line highlighted snippet + `folder_path · subtitle` meta; a synthetic "View all results" row at the end; footer `Kbd` hints (`↑↓` navigate, `↵` open)
- Empty query renders Favorites and Recents sections instead of results; loading renders skeleton rows; a failed search shows one muted line + Retry; nothing found renders `No matches for “q”` with a refine hint

**Keyboard & a11y**:
- The panel is `role="dialog"` + `aria-modal` (labelled "Search palette") with a focus trap; Escape closes
- The input is the combobox: `role="combobox"`, `aria-expanded`, `aria-controls`, `aria-activedescendant` pointing at the active row, `aria-autocomplete="list"`; the results container is `role="listbox"` labelled "Search results" (the role is dropped when there are no rows) and every row is a `role="option"` with `aria-selected`
- ↑/↓/Home/End move the active row across all groups; Enter activates it (navigating per resource type, or "View all results" → `/search?q=`); Enter before the 150ms debounce settles flushes the input instead of activating a stale row

**Highlighting**: matches render as React `<mark class="search-hit">` nodes via `HighlightedText` (`web/src/utils/highlight.tsx`) — term-split (longest first), case-insensitive, never `dangerouslySetInnerHTML`

**Component**: `web/src/components/SearchPalette.tsx`

## Common Visual States

### Loading

**When**: Data fetching, API calls, creating items

**Visual**:
- Spinner: `Loader2` icon from lucide-react, 13px, animated rotation
- Color: Inherit from parent (usually `var(--text-muted)` or white)
- Button text: "Running" or "Saving…" next to spinner

**Examples**:
- Run button: `<Loader2 size={13} /> Running`
- Create notebook: Loading state while mutating

**Styling**:
```javascript
// Animation is automatic from lucide-react icon
// Just use: <Loader2 size={13} className="animate-spin" />
// Or in React inline: style={{ animation: 'spin 1s linear infinite' }}
```

### Empty

**When**: No notebooks, no connectors, no results, first-time user

**Visual**:
- Center-aligned column
- Icon circle: 56x56px, background (`var(--accent-light)`), border-radius 4px, border 1px solid var(--border)
- Title: Bold, 18px, primary text
- Description: 14px, secondary text
- CTA button: Primary action button

**Examples**:
- No notebooks: BookOpen icon, "No notebooks yet", "Create your first notebook" button
- No results: Empty output section

**Styling**:
```javascript
empty: { textAlign: 'center', padding: '80px 0', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 12 }
emptyIcon: { width: 56, height: 56, background: 'var(--accent-light)', borderRadius: 4, border: '1px solid var(--border)', display: 'flex', alignItems: 'center', justifyContent: 'center', marginBottom: 4 }
emptyTitle: { fontSize: 18, fontWeight: 700, color: 'var(--text-primary)' }
emptyText: { fontSize: 14, color: 'var(--text-secondary)', marginBottom: 8 }
```

### Error

**When**: API error, validation error, query execution error

**Visual**:
- **Inline error**: Red text (`var(--error)`), monospace font, 13px
- **Card error**: Light red background (`#fff5f5`), border top divider, "ERROR" label in bold uppercase red 11px
- **ErrorBanner**: Reusable error notification component at `web/src/components/ErrorBanner.tsx`

**Examples**:
- Cell output error: Red card with "Error" label + stack trace in monospace
- Create notebook error: `<p style={{ color: '#c0392b', fontSize: 12 }}>` (note: should use `var(--error)`)
- Save error: Status bar shows "Save failed: {error}" in red

**Shared favorites error policy (Files, Dashboards, Search)**: cached rows win — the error panel shows only when nothing has ever loaded (`isError && !hasData`). A failed *refetch* keeps the cached listing (even a cached empty one) on screen, and clicking Retry holds the panel up with a busy state until the retry settles (React Query reports a data-less refetch as a fresh load and clears the error flag).

**Styling**:
```javascript
errorWrap: { padding: '12px 16px', background: '#fff5f5', borderTop: '1px solid var(--border-light)', display: 'flex', flexDirection: 'column', gap: 6 }
errorLabel: { fontSize: 11, fontWeight: 700, color: 'var(--error)', textTransform: 'uppercase', letterSpacing: '0.06em' }
error: { color: 'var(--error)', fontSize: 13, fontFamily: 'var(--font-mono)', whiteSpace: 'pre-wrap', margin: 0 }
```

### Active/Selected

**When**: Active nav item, selected cell, focused input

**Visual**:
- **Nav item active**: Background `var(--accent-light)`, text `var(--accent)`
- **Cell focused**: Border highlight (not implemented, no special state)
- **Input focused**: Browser default focus ring (no custom outline)

**Nav Active State**:
```javascript
// In NavLink style function
background: isActive ? 'var(--accent-light)' : 'transparent'
color: isActive ? 'var(--accent)' : 'var(--text-muted)'
```

### Hover

**When**: Button hover, card hover, link hover

**Visual**:
- **Button hover**: Slight opacity change or border color shift
- **Card hover**: Box-shadow increase (not implemented)
- **Link hover**: Text underline

**Examples**:
- Nav item hover: Subtle background change (current: same as active)
- Avatar hover: ? (not defined)
- Delete button hover: ? (not defined)

**Note**: Most buttons don't have explicit hover states defined (only active/selected)

### Collapsed/Expanded

**When**: Sidebar toggle, cell collapse, panel collapse

**Visual**:
- **Sidebar collapsed**: Width 48px, icon-only, centered, no labels
- **Sidebar expanded**: Width 200px, icon + label, left-aligned
- **Cell collapsed**: Gray background (`var(--bg-secondary)`), compact height (26px), title + "Expand" button
- **Cell expanded**: White card, full height, all parts visible

**Interactions**:
- Sidebar: Click chevron at bottom to toggle
- Cell: Click chevron in toolbar (ChevronDown icon = expanded, ChevronRight icon = collapsed)

### Disabled

**When**: Button disabled, input disabled, action not available

**Visual**:
- **Button disabled**: Opacity lowered, cursor not-allowed, no hover effect
- **Input disabled**: Gray background, text muted, cursor not-allowed

**Examples**:
- Run button while running: `disabled={running}`, shows spinner
- Create button: `disabled={!newTitle.trim()}`

**Styling**:
```javascript
// Browser default disabled styles (opacity, cursor)
// No custom disabled styles defined
```

## UI Patterns

### Cards

**Purpose**: Container for notebook cards, dashboard cards, cells

**Pattern**:
```javascript
card: {
  background: 'white',
  borderRadius: 10,
  border: '1px solid var(--border)',
  overflow: 'hidden',
  boxShadow: 'var(--shadow-sm)',
}
```

**Variations**:
- **Notebook card**: Hover shadow increase (not implemented)
- **Cell card**: Same as above
- **Form card**: Purple left border accent for emphasis (``border: '1.5px solid var(--accent-light)'``)

### Buttons

**Primary Button**:
```javascript
{
  padding: '8px 18px',
  background: 'var(--accent)',
  color: 'white',
  border: 'none',
  borderRadius: 7,
  fontSize: 13,
  fontWeight: 600,
  cursor: 'pointer',
}
```

**Secondary Button**:
```javascript
{
  padding: '8px 16px',
  border: '1px solid var(--border)',
  borderRadius: 6,
  background: 'none',
  fontSize: 13,
  cursor: 'pointer',
  color: 'var(--text-secondary)',
}
```

**Icon Button**:
```javascript
{
  padding: '3px 7px',
  background: 'transparent',
  border: '1px solid var(--border)',
  borderRadius: 4,
  fontSize: 12,
  cursor: 'pointer',
  color: 'var(--text-secondary)',
}
```

**Row Action** (resource tables — `RowActions` component):
```javascript
{
  width: 26,          // 36 on touch devices
  height: 26,
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  border: '1px solid var(--border)',
  borderRadius: 4,
  background: 'none',
  color: 'var(--text-secondary)',
  // hover: color-mix(in srgb, var(--text-primary) 6%, transparent)
  // --accent for Edit; --error-full on --error-light hover for Delete
}
```

**Run Button** (accent):
```javascript
{
  padding: '4px 12px',
  background: 'var(--accent)',
  color: 'white',
  border: 'none',
  borderRadius: 5,
  fontSize: 12,
  fontWeight: 600,
}
```

### Forms

**Input Field**:
```javascript
{
  flex: 1,
  padding: '8px 12px',
  border: '1px solid var(--border)',
  borderRadius: 6,
  fontSize: 14,
  outline: 'none',
  background: 'var(--bg-primary)',
}
```

**Select/Dropdown**:
```javascript
{
  fontSize: 11,
  fontFamily: 'var(--font-mono)',
  fontWeight: 600,
  padding: '2px 6px',
  background: 'var(--bg-primary)',
  border: '1px solid var(--border)',
  borderRadius: 4,
  outline: 'none',
  maxWidth: 180,
}
```

**Focus State**:
- Browser default outline (no custom focus ring)
- Missing explicit focus styles

**Label**:
```javascript
{
  display: 'flex',
  alignItems: 'center',
  gap: 5,
  fontSize: 12,
}
```

### Typography

**Page Title**:
```javascript
{ fontSize: 22, fontWeight: 700, letterSpacing: '-0.3px', color: 'var(--text-primary)' }
```

**Section Title**:
```javascript
{ fontSize: 18, fontWeight: 700, letterSpacing: '-0.2px', color: 'var(--text-primary)' }
```

**Card Title**:
```javascript
{ fontSize: 15, fontWeight: 600, color: 'var(--text-primary)' }
```

**Body Text**:
```javascript
{ fontSize: 14, color: 'var(--text-primary)', lineHeight: 1.5 }
```

**Secondary Text**:
```javascript
{ fontSize: 13, color: 'var(--text-secondary)' }
```

**Muted Text**:
```javascript
{ fontSize: 12, color: 'var(--text-muted)' }
```

**Monospace**:
```javascript
{ fontFamily: 'var(--font-mono)', fontSize: 13 }
```

**Label/Badge**:
```javascript
{ fontSize: 10, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.08em', fontFamily: 'var(--font-mono)' }
```

## Accessibility

### Keyboard Navigation

- **Tab**: Navigate between interactive elements (buttons, inputs, selects)
- **Enter/Space**: Activate buttons, submit forms
- **Ctrl+Enter / Cmd+Enter**: Run cell (code cells)
- **Ctrl+Shift+F / Cmd+Shift+F**: Format SQL
- **Ctrl/Cmd+K**: Open the global search palette (works everywhere, including `/chats`; skipped while typing in inputs)
- **Ctrl/Cmd+J**: Toggle the agent panel (the FAB tooltip and ShortcutsModal list the same binding)
- **Escape**: Cancel inline forms (create notebook); closes overlays through the shared stacked-escape handling
- **Arrow keys**: Not implemented for cell reordering

### Focus States
- **Current**: Custom focus ring implemented in `theme.css` — `:focus-visible` with 2px outline, 2px offset, `var(--accent)` color
- **Override exceptions**: Buttons, inputs, selects, textareas, and links have specific focus styles

### ARIA Labels

- **Avatar button**: `aria-label="Profile menu"`
- **Missing**: Most buttons, inputs, and icons lack aria-labels
- **Recommendation**: Add aria-labels to icon-only buttons, input fields, and icon decorative elements

### Color Contrast

- **Accent on white**: AA pass (4.5:1+ contrast)
- **Text primary on bg-primary**: AA pass
- **Text muted on white**: May fail AA (needs review)
- **Recommendation**: Audit all text/background combinations for WCAG AA compliance

### Screen Readers

- **Missing**: Live region announcements for errors, loading states
- **Missing**: Descriptive labels for icons (using `aria-label` or visually hidden text)
- **Recommendation**: Add `aria-live="polite"` regions for dynamic content (errors, save status)

## Visual Regression Testing

**Note**: Playwright E2E visual tests are planned but not fully set up. The primary test runner is vitest (`npx vitest`). This section represents the target workflow once E2E tests are implemented.

### Running Tests

```bash
# Run all E2E tests including visual tests
npx playwright test

# Run specific test file
npx playwright test e2e/dashboard.spec.ts

# Run tests and update snapshots
npx playwright test --update-snapshots

# Run tests in UI mode (for debugging)
npx playwright test --ui
```

### When to Add Visual Tests

**Required**:
- New page-level component (add to `e2e/[page].spec.ts`)
- New major UI state (empty state, error state, loading state)
- Layout changes (grid to list, sidebar toggle)
- Critical user flows (create notebook, run cell, toggle view)

**Optional**:
- Minor component changes (button style, color tweak)
- Edge cases (long text overflow, single item vs multiple)

### Test Naming Convention

```typescript
// Use 'visual:' prefix for visual tests
test('visual: dashboard page', async ({ page }) => {
  await page.goto('/dashboards')
  await expect(page).toHaveScreenshot('dashboards-page.png')
})

// For different states
test('visual: dashboard empty state', async ({ page }) => {
  // Empty state setup
  await expect(page).toHaveScreenshot('dashboards-empty.png')
})

test('visual: dashboard with data', async ({ page }) => {
  // Seed data and setup
  await expect(page).toHaveScreenshot('dashboards-with-data.png')
})
```

### Snapshot Locations

- Snapshots: `e2e/snapshots/[test-name].png`
- Test results: `e2e/test-results/` (diff images on failure)

### Common Test Scenarios

**1. Empty State**:
```typescript
// No notebooks exist yet
test('visual: notebooks empty state', async ({ page }) => {
  await page.goto('/')
  await expect(page).toHaveScreenshot('notebooks-empty.png')
})
```

**2. Populated List**:
```typescript
// Multiple notebooks visible
test('visual: notebooks list view', async ({ page }) => {
  // Seed data via API
  await page.goto('/')
  await expect(page).toHaveScreenshot('notebooks-list.png')
})
```

**3. Grid vs List Layout**:
```typescript
test('visual: notebooks grid view', async ({ page }) => {
  await page.goto('/')
  await page.click('button[title="Switch to grid"]')
  await expect(page).toHaveScreenshot('notebooks-grid.png')
})
```

**4. Create Form**:
```typescript
test('visual: create notebook form', async ({ page }) => {
  await page.goto('/')
  await page.click('button:has-text("New Notebook")')
  await expect(page).toHaveScreenshot('create-notebook-form.png')
})
```

**5. Sidebar States**:
```typescript
test('visual: sidebar collapsed', async ({ page }) => {
  await page.goto('/')
  // Collapse sidebar (if expanded by default)
  await page.click('button[aria-label="Collapse sidebar"]')
  await expect(page).toHaveScreenshot('sidebar-collapsed.png')
})
```

**6. Cell States**:
```typescript
test('visual: code cell running', async ({ page }) => {
  // Setup cell and trigger run
  await expect(page).toHaveScreenshot('cell-running.png')
})
```

**7. Error State**:
```typescript
test('visual: cell error output', async ({ page }) => {
  // Trigger error in cell execution
  await expect(page).toHaveScreenshot('cell-error.png')
})
```

### Updating Snapshots

When visual changes are intentional:
1. Run tests with `--update-snapshots` flag
2. Review diff images in `e2e/test-results/`
3. Commit updated snapshots to git

### Debugging Failed Tests

1. Check diff image in `e2e/test-results/` for visual differences
2. Run in UI mode: `npx playwright test --ui` to step through
3. Check console errors: Logs appear in test output
4. Verify test setup: Ensure data/API is mocked correctly

## Development Workflow for AI Assistance

When working with an AI that cannot see images:

### Describing UI Changes

**Good Request**:
> "Update the Sidebar component. Current: 48px collapsed width, 200px expanded, dark background with nav items. Change: Increase collapsed width to 56px for better touch targets, keep expanded at 200px. Add hover highlight (lighter background) on nav items."

**Bad Request**:
> "Make the sidebar look better" (too vague)

### Component Description Template

When asking AI to implement a component:

```markdown
## Component: MyComponent

**Purpose**: One-line description

**Visual**:
- Shape: (card, row, panel, dropdown, etc.)
- Size: (width, height, padding)
- Background: (color or gradient)
- Border: (width, style, color, radius)
- Shadow: (shadow-sm, shadow-md, none)
- Typography: (font, size, weight, color)

**States**:
- **Default**: ...
- **Hover**: ...
- **Active**: ...
- **Disabled**: ...

**Interactions**:
- Click X → triggers Y
- Hover X → shows Y

**Layout**:
- Parent container: AppShell / Page
- Children: Sub-components
- Position: (fixed, absolute, relative, sticky)

**Examples**:
- Similar to: [existing component name]
- Differences: ...
```

### Testing Visual Changes

After making changes:
1. Run visual tests locally: `npx playwright test`
2. If tests fail, check diff images
3. If changes are intentional, update snapshots
4. Review in browser: `npx playwright test --ui`

### Common Pitfalls

- **Font**: Always use `var(--font-sans)` or `var(--font-mono)`, never hardcode font families
- **Colors**: Use CSS variables (`var(--accent)`), never hardcoded hex codes
- **Borders**: Use `var(--border)` / `var(--border-light)`, keep consistent width/style
- **Shadows**: Use `var(--shadow-sm)` / `var(--shadow-md)`, avoid custom shadow definitions
- **Radius**: Use 10px for cards/cells, 6px for inputs/buttons, 4px for small elements (badges, icons)

### When to Ask for Clarification

Ask the user to describe:
- Exact color values (if not in theme)
- Spacing/padding values (in pixels)
- Border radius values
- Font sizes (in pixels)
- Hover/active states (if not obvious)
- Layout changes (flexbox, grid, positioning)

## Onboarding & Guides

Tour anchors are `data-tour` attributes drawn from `web/src/onboarding/anchors.ts` (`TOUR_ANCHOR`). Components import the constant and tour definitions reference the same one, so a rename breaks compilation instead of silently disabling a step. A step whose anchor is missing — or not rendered yet — becomes a centered card; `TourOverlay` re-resolves late anchors with a `MutationObserver` and re-measures them with a `ResizeObserver`. Hover-only affordances inside the active anchor are forced visible via `[data-tour-active]`, so a step never spotlights an invisible control.

Progress lives in `users.onboarding` (GET/PATCH `/api/v1/onboarding`). Auto-start requires: unseen, not `legacy`, no active tour, no pending write, and `localStorage['aether:onboarding:disabled']` unset — the kill switch used by E2E fixtures and support. Auto-start goes through `useTours().tryAutoStart`, which refetches before deciding, so a stale cached `unseen` can never rewrite a durable skip. Every tour is replayable from Guides in the top bar; the first-run notebook is created by `POST /api/v1/onboarding/starter-notebook` and reached with `?tour=first-notebook`.

`TourProvider` is mounted above the routes (inside `ProtectedRoute`'s provider wrapper) so page-level `useTourAutoStart` works and a tour survives navigation; `TourHost` lives in `AppShell` and never mounts on the bare App surface.

Full per-step validation (anchors, cutouts, motion, reduced motion, a print per step):
`ONBOARDING_VALIDATION=1 npx playwright test onboarding-validation.spec.ts --workers=1` (opt-in; skipped in CI).