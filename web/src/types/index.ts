export interface User {
  user_id: string
  org_id: string
  role: string
}

export interface Parameter {
  name: string
  type: 'string' | 'number' | 'boolean' | 'date' | 'daterange'
  default: string
}

export interface Notebook {
  id: string
  org_id: string
  title: string
  description: string
  connector_id?: string
  folder_id?: string
  created_by: string
  created_at: string
  updated_at: string
  parameters?: Parameter[]
  owner_name?: string
  owner_email?: string
  can_edit?: boolean
  can_run?: boolean
}

export interface Cell {
  id: string
  notebook_id: string
  type: 'code' | 'text'
  language: string
  source: string
  outputs: Output[]
  position: number
  connector_id?: string
  created_at: string
  updated_at: string
  source_visible: boolean
  outputs_hidden?: boolean
  cell_collapsed: boolean
  slide_break?: boolean
  title?: string
  slug?: string
  parameters?: Parameter[]
  limit?: number | null
  metadata?: Record<string, unknown>
  agent_updated_at?: string
  duration_ms?: number
  /** Server timestamp of the cell's last completed run (survives reloads). */
  last_run_at?: string
  metrics?: {
    connect_time_ms: number
    query_time_ms: number
    render_time_ms: number
    total_time_ms: number
  }
}

/** Endpoint metadata attached to a warehouse-routed cell execution response. */
export interface ExecuteRouting {
  warehouse_id: string
  warehouse_name?: string
  connector_id: string
  connector_name: string
  ch_user?: string
}

export interface CellVersion {
  id: string
  cell_id: string
  source: string
  created_at: string
  created_by: string
  user?: { id: string; name: string; email: string }
}

export interface CellDiffLine {
  type: 'add' | 'del' | 'ctx'
  line: string
  old_num?: number
  new_num?: number
}

export interface CellDiff {
  cell_id: string
  position: number
  title?: string
  old_source: string
  new_source: string
  diff_lines: CellDiffLine[]
  summary: string
}

export interface CellChange {
  cell_id: string
  position: number
  old_position?: number
  title?: string
}

export interface SnapshotChanges {
  title_changed: boolean
  old_title: string
  new_title: string
  cells_added: CellChange[]
  cells_deleted: CellChange[]
  cells_modified: CellChange[]
  positions_changed: CellChange[]
  cell_diffs?: CellDiff[]
}

export interface NotebookSnapshot {
  id: string
  notebook_id: string
  name: string
  title: string
  cell_sources: Record<string, string>
  created_by: string
  created_at: string
  auto: boolean
  user?: { id: string; name: string; email: string }
  changes?: SnapshotChanges
}

export interface Output {
  type: 'table' | 'error' | 'text' | 'chart'
  data: unknown
}

export interface ResultSet {
  columns: Column[]
  rows: unknown[][]
  /** true when the result was cut at a row boundary by the per-cell byte cap */
  truncated?: boolean
  rows_included?: number
  /** -1 when the driver could not pre-count total rows */
  rows_total?: number
  /** cheap estimated size in bytes of the included rows (or stored column) */
  bytes?: number
}

export interface Column {
  name: string
  type: string
}

/** Read-path stub shape for a cell whose outputs were not inlined (budget
 * exhausted on notebook GET). data = { truncated: true, bytes: N }. */
export interface OutputStubData {
  truncated: boolean
  bytes: number
  rows_included?: number
  rows_total?: number
}

export interface Connector {
  id: string
  name: string
  type: string
  /** The built-in sample dataset: never a managed connector in the UI. */
  is_demo?: boolean
  is_default?: boolean
  folder_id?: string
  warehouse_id?: string | null
  created_by?: string
  created_at: string
  updated_at?: string
  can_use?: boolean
  is_provisioner?: boolean
  timeout_seconds?: number
  table_allowlist?: string[]
  table_denylist?: string[]
  /** Persisted connector health (V128): failure newer than success => Failed. */
  last_success_at?: string | null
  last_failure_at?: string | null
  /** Most recent connection-level failure message. */
  last_error?: string
  config?: {
    host?: string
    port?: number
    database?: string
    user?: string
    ssl_mode?: string
    use_tls?: boolean
    http_path?: string
    auth_type?: 'pat' | 'oauth_m2m'
    /** Returned as "***" once stored; never a real secret. */
    token?: string
    client_id?: string
    /** Returned as "***" once stored; never a real secret. */
    client_secret?: string
    catalog?: string
    schema?: string
    /** Manual idle threshold (minutes) for ClickHouse Cloud inference; absent = 15. */
    idle_timeout_minutes?: number
    cloud_org_id?: string
    cloud_service_id?: string
    cloud_key_id?: string
    /** Returned as "***" once stored; never a real secret. */
    cloud_key_secret?: string
  }
}

/** GET /api/v1/connectors/{id}/cloud-state response. */
export interface ConnectorCloudState {
  configured: boolean
  state?: string
  idle_scaling?: boolean
  idle_timeout_minutes?: number
  checked_at?: string
  error?: string
}

export interface SchemaColumn {
  name: string
  type: string
  description?: string
}

export interface SchemaTable {
  schema: string
  name: string
  description?: string
  columns: SchemaColumn[]
}

export interface ConnectorSchema {
  tables: SchemaTable[]
  /** Tables the server dropped because they match hidden patterns. */
  hidden_tables?: number
}

export type DashboardVariableType =
  | 'text'
  | 'number'
  | 'boolean'
  | 'date'
  | 'date_range'
  | 'single_select'
  | 'multi_select'

export interface DashboardVariableOption {
  label: string
  value: string
}

export interface DashboardVariableOptions {
  mode: 'static' | 'query'
  values?: DashboardVariableOption[]
  query?: { connector_id: string; sql: string }
  label_column?: string
  value_column?: string
}

export interface DashboardVariable {
  name: string
  label?: string
  type: DashboardVariableType
  default?: unknown
  required?: boolean
  options?: DashboardVariableOptions
  depends_on?: string[]
}

export interface WidgetQueryResult {
  outputs: Output[]
  metrics: { query_time_ms?: number; total_time_ms?: number }
  routing?: { warehouse_id?: string; connector_name?: string; ch_user?: string }
  cached: boolean
  cache_expires_at?: string
}

export interface DashboardAppTheme {
  accent?: string
  background?: string
  surface?: string
  text?: string
  border?: string
  radius?: number
  font_family?: 'dm-sans' | 'jetbrains-mono' | 'system'
  chart_palette?: string[]
  color_scheme?: 'auto' | 'light' | 'dark'
}

/**
 * Org-level branding (`orgs.settings.branding`), served as `org_branding` on
 * dashboard and public-dashboard responses. Every field is optional; absent
 * values keep the built-in app defaults.
 */
export interface OrgBranding {
  app_name?: string
  logo_attachment_id?: string
  accent_color?: string
  default_chart_palette?: string[]
}

export interface DashboardAppSettings {
  title?: string
  subtitle?: string
  logo_attachment_id?: string
  width?: 'fixed' | 'full'
  layout?: 'grid' | 'custom'
  filter_scope?: 'all' | 'tab'
  show_header?: boolean
  show_refresh?: boolean
  show_last_updated?: boolean
  theme?: DashboardAppTheme
}

export interface DashboardTab {
  id: string
  title: string
}

/** One published dashboard snapshot in the version history (summary only). */
export interface DashboardVersionSummary {
  version: number
  created_by_email: string
  created_at: string
  content_hash: string
}

/**
 * `GET /api/v1/dashboards/{id}/versions` body. `warnings` carries the draft's
 * widget projection warnings: a non-empty list means publish would refuse the
 * draft (and forces `has_unpublished_changes` server-side).
 */
export interface DashboardVersionsResponse {
  versions: DashboardVersionSummary[]
  latest: DashboardVersionSummary | null
  has_unpublished_changes: boolean
  draft_hash: string
  warnings?: string[]
}

export interface Dashboard {
  id: string
  org_id: string
  title: string
  settings: {
    auto_refresh_seconds?: number
    grid_cols?: number
    query_cache_seconds?: number
    public_live?: boolean
    variables?: DashboardVariable[]
    app?: DashboardAppSettings
    tabs?: DashboardTab[]
  }
  public_token?: string
  folder_id?: string
  created_by: string
  created_at: string
  updated_at: string
  widgets?: Widget[]
  can_view_with_data?: boolean
  can_edit?: boolean
  can_share?: boolean
  widgets_data?: Record<string, { cell_id: string; source: string; type: string; language: string; outputs: Output[]; metadata?: Record<string, unknown>; updated_at?: string }>
  /** Org-level branding (served on dashboard + public-dashboard GETs); app-theme fallback. */
  org_branding?: OrgBranding
  /** Resolved org switch for html panels (served on dashboard + public GETs). */
  html_panels_enabled?: boolean
  /** Resolved org switch for custom components (absent/off by default). */
  custom_code_enabled?: boolean
  /**
   * Set when the response served the latest published snapshot (never on a
   * draft read); identifies the version and its publish time.
   */
  published_version?: { version: number; created_at: string } | null
}

export interface WidgetLayout {
  row: number
  col: number
  width: number
  height: number
  tab?: string
}

export interface Widget {
  id: string
  dashboard_id: string
  notebook_id?: string | null
  cell_id?: string | null
  connector_id?: string | null
  query?: string | null
  language?: string
  type: 'chart' | 'table' | 'text' | 'metric' | 'html' | 'custom'
  layout: WidgetLayout
  config: Record<string, unknown>
  created_at: string
}

export interface Schedule {
  id: string
  notebook_id: string
  cron_expression: string
  enabled: boolean
  parameter_overrides: Record<string, string>
  next_run_at: string | null
  created_at: string
  updated_at: string
}

export interface AuditEntry {
  id: string
  org_id: string
  user_id: string
  user_email: string
  action: string
  resource_type: string
  resource_id: string
  resource_name: string
  resource_parent_name?: string
  metadata?: Record<string, unknown>
  created_at: string
}

export interface Member {
  user_id: string
  email: string
  name: string
  role: string
  joined_at: string
  groups?: Array<{ id: string; name: string }>
}

export interface Folder {
  id: string
  org_id: string
  parent_id?: string
  name: string
  is_home: boolean
  owner_id?: string
  created_by: string
  created_at: string
  updated_at: string
}

/** Names of the paginated sections of a folder listing. */
export type FolderSectionName = 'notebooks' | 'connectors' | 'dashboards'

/**
 * Load-more envelope for one folder section
 * (`GET /folders/contents` / `GET /folders/{id}/contents`).
 */
export interface FolderSection<T> {
  items: T[]
  total: number
  has_more: boolean
  offset: number
}

export interface FolderContents {
  folder?: Folder
  folders: (Folder & { can_edit?: boolean; can_delete?: boolean; can_share?: boolean })[]
  notebooks: (Notebook & { can_delete?: boolean; can_share?: boolean })[]
  connectors: Array<{
    id: string
    name: string
    type: string
    is_default?: boolean
    folder_id?: string
    created_by: string
    created_at: string
    updated_at?: string
    can_edit?: boolean
    can_delete?: boolean
    can_share?: boolean
  }>
  dashboards: (Dashboard & { can_edit?: boolean; can_delete?: boolean; can_share?: boolean })[]
  /** Exact visible totals per paginated section. Absent on older servers. */
  totals?: Partial<Record<FolderSectionName, number>>
  /** Whether the first page left visible rows behind. Absent on older servers. */
  has_more?: Partial<Record<FolderSectionName, boolean>>
}

/**
 * Catalog resource types that can be favorited, in the API's canonical group
 * order (folder → … → tool). Mirrors the backend's `favoriteResourceTypes`;
 * `FavoriteResourceType` derives from this tuple so the two cannot drift.
 */
export const FAVORITE_RESOURCE_TYPES = [
  'folder',
  'notebook',
  'dashboard',
  'connector',
  'agent',
  'model_config',
  'skill',
  'mcp_server',
  'tool',
] as const

export type FavoriteResourceType = (typeof FAVORITE_RESOURCE_TYPES)[number]

/**
 * One catalog resource summary row (mirrors the API's `resourceSummary`).
 * Favorites listings and search results share this shape.
 */
export interface ResourceSummary {
  id: string
  resource_type: FavoriteResourceType
  title: string
  subtitle: string
  /** Content-search context; favorites listings omit it. */
  snippet?: string
  /**
   * The matched cell for a notebook content hit, so the client can deep-link to
   * `/notebooks/{id}#cell-{cell_id}`. Absent for favorites, title-only hits,
   * and dashboard hits.
   */
  cell_id?: string
  folder_id?: string
  /** Resolved folder path; absent for root-level resources. */
  folder_path?: string
  updated_at: string
  is_favorite: boolean
  can_edit: boolean
}

/** The favorites-era name for {@link ResourceSummary}; kept for its call sites. */
export type FavoriteResult = ResourceSummary

/** Favorites grouped by resource type; the API omits empty groups. */
export interface FavoriteGroup {
  resource_type: FavoriteResourceType
  results: ResourceSummary[]
}

/** `GET /api/v1/favorites` payload, newest first within each group. */
export interface FavoritesResponse {
  groups: FavoriteGroup[]
}

/** Search results grouped by resource type; the API omits empty groups. */
export interface SearchGroup {
  resource_type: FavoriteResourceType
  /** The per-type candidate window held more results back than `results` shows. */
  has_more: boolean
  results: ResourceSummary[]
}

/** `GET /api/v1/search` payload, groups in the API's fixed type order. */
export interface SearchResponse {
  query: string
  groups: SearchGroup[]
}

/** One row of `GET /api/v1/recent` (a notebook, dashboard, or connector). */
export interface RecentItem {
  id: string
  type: string
  name: string
  updated_at: string
}

export interface Group {
  id: string
  org_id: string
  name: string
  display_name: string | null
  source: 'manual' | 'sso' | 'system'
  member_count: number
  created_at: string
}

export interface GroupMember {
  user_id: string
  email: string
  name: string
  /** How the membership was created: admin action, IdP sync, or system. */
  source?: 'manual' | 'sso' | 'system'
}

export interface PendingGroupMember {
  email: string
  created_by?: string
  created_at: string
}

export interface PendingGroupMemberResult {
  added: number
  skipped: { email: string; reason: string }[]
}

export interface ACLEntry {
  id: string
  org_id: string
  resource_type: string
  resource_id: string
  subject_type: 'user' | 'group' | 'org_role' | 'pending_user'
  subject_id: string
  actions: string[]
  created_at: string
  pending?: boolean
}

export interface SSOProvider {
  id: string
  scope: string
  scopes: string[]
  groups_claim: string
  group_prefix: string
  auto_sync_groups: boolean
  get_user_info: boolean
  sync_empty_groups: boolean
  strip_group_prefix: boolean
  debug_claims: boolean
  provisioning_mode?: 'create_org' | 'join_provider_org' | 'deny'
  default_role?: 'admin' | 'non-admin' | 'viewer'
  callback_url?: string
  org_id?: string
  name: string
  provider_type: string
  client_id: string
  discovery_url: string
  allowed_domains: string[]
  enabled: boolean
  created_at: string
  updated_at: string
}

export interface PlatformSSOProvider extends SSOProvider {
  enabled_for_org: boolean
}

// Redacted IDP payload captured while a provider's Debug Claims flag is on.
// Token strings are stripped server-side; claim JSON is served as-is.
export interface SSODebugCapture {
  captured_at: string
  provider_id: string
  subject: string
  email: string
  name: string
  granted_scopes: string[] | null
  id_token_claims: Record<string, unknown> | null
  user_info_claims?: Record<string, unknown> | null
  user_info_error?: string
  groups_claim: string
  groups_claim_value?: unknown
  parsed_groups: string[] | null
}

export interface SSOSettings {
  sso_password_login: boolean
}
