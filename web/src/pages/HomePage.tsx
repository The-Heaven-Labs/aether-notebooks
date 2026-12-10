import { useEffect, useMemo, useRef, useState, useCallback } from 'react'
import { Link, useSearchParams, useNavigate } from 'react-router-dom'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { api } from '../api/client'
import { FAVORITE_RESOURCE_TYPES } from '../types'
import type { Cell, Folder, FolderContents, Notebook } from '../types'
import { useAuth } from '../hooks/useAuth'
import { favoritesQueryKey, useFavorites } from '../hooks/useFavorites'
import { useFolderSectionPager } from '../hooks/useFolderSectionPager'
import { isApplePlatform } from '../utils/platform'
import { isKnownType, resourceHref, TYPE_ICONS, TYPE_LABELS } from '../utils/resources'
import { AppShell } from '../components/AppShell'
import { EmptyState } from '../components/EmptyState'
import { ErrorBanner } from '../components/ErrorBanner'
import { FavoriteButton } from '../components/FavoriteButton'
import { FolderTree } from '../components/FolderTree'
import { useFolderActions, useFolderMutations, type FolderActionKey } from '../components/FolderActions'
import { PermissionsPanel } from '../components/PermissionsPanel'
import { TwoPanelLayout } from '../components/TwoPanelLayout'
import { Skeleton } from '../components/Skeleton'
import { Folder as FolderIcon, BookOpen, Bookmark, LayoutDashboard, Database, Home } from 'lucide-react'
import { ConfirmDialog } from '../components/ConfirmDialog'
import { resolveInitialHomeFolder } from '../utils/homeFolder'
import { formatFolderPath } from '../utils/folderPath'
import { StartHereCard } from '../onboarding/StartHereCard'
import { onboardingDisabled } from '../onboarding/killSwitch'
import { TOUR_ANCHOR } from '../onboarding/anchors'
import { useTours } from '../onboarding/TourProvider'
import { useTourAutoStart } from '../onboarding/useTourAutoStart'

// ─── Types ───────────────────────────────────────────────────────────────────

type ResourceType = 'folder' | 'notebook' | 'connector' | 'dashboard'

interface MenuTarget {
  type: ResourceType
  id: string
  name: string
}

interface RenameTarget {
  type: 'folder' | 'notebook'
  id: string
  currentName: string
}

interface MoveTarget {
  type: ResourceType
  id: string
  name: string
}

interface PermissionsTarget {
  type: ResourceType
  id: string
  name: string
}

// ─── ContextMenu ─────────────────────────────────────────────────────────────

interface ContextMenuProps {
  target: MenuTarget
  onRename: (t: RenameTarget) => void
  onMove: (t: MoveTarget) => void
  onPermissions: (t: PermissionsTarget) => void
  onDelete: (type: ResourceType, id: string, name: string) => void
  onEdit: (type: ResourceType, id: string) => void
  onDuplicate: (type: ResourceType, id: string, name: string) => void
  onClose: () => void
  canEdit?: boolean
  canDelete?: boolean
  canShare?: boolean
}

function ContextMenu({ target, onRename, onMove, onPermissions, onDelete, onEdit, onDuplicate, onClose, canEdit, canDelete: canDeletePerm, canShare }: ContextMenuProps) {
  const ref = useRef<HTMLDivElement>(null)
  // Folder items come from the shared action source (same list as the
  // folder-tree sidebar menu); other resource types keep their own items.
  const folderActs = useFolderActions({ can_edit: canEdit, can_delete: canDeletePerm, can_share: canShare })
  const showRename = target.type === 'folder' || target.type === 'notebook'
  const showDelete = target.type === 'folder' || target.type === 'notebook'
  const renameDisabled = !canEdit
  const deleteDisabled = !canDeletePerm

  useEffect(() => {
    function handleClick(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        onClose()
      }
    }
    function handleKey(e: KeyboardEvent) {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('mousedown', handleClick)
    document.addEventListener('keydown', handleKey)
    return () => {
      document.removeEventListener('mousedown', handleClick)
      document.removeEventListener('keydown', handleKey)
    }
  }, [onClose])

  const disabledStyle = { opacity: 0.4, cursor: 'default' }

  if (target.type === 'folder') {
    const runFolderAction = (key: FolderActionKey) => {
      if (key === 'rename') onRename({ type: 'folder', id: target.id, currentName: target.name })
      else if (key === 'move') onMove({ type: target.type, id: target.id, name: target.name })
      else if (key === 'permissions') onPermissions({ type: target.type, id: target.id, name: target.name })
      else onDelete(target.type, target.id, target.name)
      onClose()
    }
    return (
      <div ref={ref} style={ms.menu}>
        {folderActs.actions.map((a) => (
          <button
            key={a.key}
            style={a.disabled ? { ...ms.item, ...(a.danger ? { color: 'var(--error)' } : {}), ...disabledStyle } : { ...ms.item, ...(a.danger ? { color: 'var(--error)' } : {}) }}
            disabled={a.disabled}
            onClick={a.disabled ? undefined : () => runFolderAction(a.key)}
          >{a.label}</button>
        ))}
      </div>
    )
  }

  return (
    <div ref={ref} style={ms.menu}>
      {showRename && (
        <button style={renameDisabled ? { ...ms.item, ...disabledStyle } : ms.item} disabled={renameDisabled} onClick={() => {
          if (renameDisabled) return
          onRename({ type: target.type as 'folder' | 'notebook', id: target.id, currentName: target.name })
          onClose()
        }}>Rename</button>
      )}
      <button style={ms.item} onClick={() => {
        onMove({ type: target.type, id: target.id, name: target.name })
        onClose()
      }}>Move to…</button>
      {target.type === 'notebook' && (
        <button style={ms.item} onClick={() => {
          onDuplicate(target.type, target.id, target.name)
          onClose()
        }}>Duplicate</button>
      )}
      {target.type === 'connector' ? (
        <>
          <button style={canEdit === false ? { ...ms.item, ...disabledStyle } : ms.item} disabled={canEdit === false} onClick={() => {
            if (canEdit === false) return
            onEdit(target.type, target.id); onClose()
          }}>Edit</button>
          <button style={canShare === false ? { ...ms.item, ...disabledStyle } : ms.item} disabled={canShare === false} onClick={() => {
            if (canShare === false) return
            onPermissions({ type: target.type, id: target.id, name: target.name }); onClose()
          }}>Permissions</button>
        </>
      ) : (
        <button style={canShare === false ? { ...ms.item, ...disabledStyle } : ms.item} disabled={canShare === false} onClick={() => {
          if (canShare === false) return
          onPermissions({ type: target.type, id: target.id, name: target.name })
          onClose()
        }}>Permissions</button>
      )}
      {showDelete ? (
        <button style={deleteDisabled ? { ...ms.item, color: 'var(--error)', ...disabledStyle } : { ...ms.item, color: 'var(--error)' }} disabled={deleteDisabled} onClick={() => {
          if (deleteDisabled) return
          onDelete(target.type, target.id, target.name)
          onClose()
        }}>Delete</button>
      ) : (
        <button style={{ ...ms.item, color: 'var(--error)' }} onClick={() => {
          if (target.type === 'connector') { onEdit(target.type, target.id) }
          onClose()
        }}>Delete</button>
      )}
    </div>
  )
}

// ─── InlineRename ─────────────────────────────────────────────────────────────

interface InlineRenameProps {
  initialValue: string
  onConfirm: (name: string) => void
  onCancel: () => void
}

function InlineRename({ initialValue, onConfirm, onCancel }: InlineRenameProps) {
  const [value, setValue] = useState(initialValue)
  const confirmed = useRef(false)

  function handleKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Enter' && value.trim()) {
      confirmed.current = true
      onConfirm(value.trim())
    }
    if (e.key === 'Escape') onCancel()
  }

  return (
    <input
      style={s.renameInput}
      value={value}
      autoFocus
      onChange={(e) => setValue(e.target.value)}
      onKeyDown={handleKeyDown}
      onBlur={() => {
        if (confirmed.current) return
        if (value.trim()) onConfirm(value.trim()); else onCancel()
      }}
    />
  )
}

// ─── MoveModal ────────────────────────────────────────────────────────────────

interface MoveModalProps {
  target: MoveTarget
  onConfirm: (destFolderID: string | null) => void
  onClose: () => void
}

function MoveModal({ target, onConfirm, onClose }: MoveModalProps) {
  const [pickerFolderID, setPickerFolderID] = useState<string | null>(null)
  const [pickerAncestors, setPickerAncestors] = useState<Array<{ id: string; name: string }>>([])

  const isRoot = pickerFolderID === null

  const { data, isLoading } = useQuery<FolderContents>({
    queryKey: ['move-picker', pickerFolderID ?? 'root'],
    queryFn: () => pickerFolderID
      ? api.get<FolderContents>(`/api/v1/folders/${pickerFolderID}`)
      : api.get<FolderContents>('/api/v1/folders'),
  })

  const { data: homeFolders } = useQuery<Array<{ id: string; name: string }>>({
    queryKey: ['move-picker-home'],
    queryFn: () => api.get('/api/v1/home'),
    enabled: isRoot,
  })

  const allFolders = isRoot && homeFolders
    ? [...(data?.folders ?? []), ...homeFolders]
    : data?.folders

  function navigateTo(folder: { id: string; name: string }) {
    setPickerAncestors(prev => [...prev, folder])
    setPickerFolderID(folder.id)
  }

  function navigateToAncestor(idx: number) {
    if (idx < 0) {
      setPickerAncestors([])
      setPickerFolderID(null)
    } else {
      const ancestor = pickerAncestors[idx]
      setPickerAncestors(prev => prev.slice(0, idx + 1))
      setPickerFolderID(ancestor.id)
    }
  }

  return (
    <div style={ms.backdrop} onClick={onClose}>
      <div style={ms.modal} onClick={(e) => e.stopPropagation()}>
        <div style={ms.modalHeader}>
          <span style={ms.modalTitle}>Move "{target.name}" to folder</span>
          <button style={ms.closeBtn} onClick={onClose}>×</button>
        </div>

        {/* Breadcrumb */}
        <div style={ms.pickerCrumb}>
          <button style={ms.crumbLink} onClick={() => navigateToAncestor(-1)}>Root</button>
          {pickerAncestors.map((a, idx) => (
            <span key={a.id} style={{ display: 'flex', alignItems: 'center' }}>
              <span style={{ color: 'var(--text-muted)', margin: '0 4px' }}>/</span>
              <button style={ms.crumbLink} onClick={() => navigateToAncestor(idx)}>{a.name}</button>
            </span>
          ))}
        </div>

        <div style={ms.folderList}>
          {isLoading && <Skeleton count={3} height={24} />}
          {!isLoading && allFolders && allFolders.length === 0 && (
            <div style={ms.emptyText}>No subfolders here.</div>
          )}
          {allFolders?.map((f) => (
            <button key={f.id} style={ms.folderRow} onClick={() => navigateTo({ id: f.id, name: f.name })}>
              <FolderIcon size={14} style={{ color: 'var(--accent)', flexShrink: 0, marginRight: 8 }} />
              <span style={{ flex: 1, textAlign: 'left', fontSize: 13 }}>{f.name}</span>
              <span style={ms.drillArrow}>›</span>
            </button>
          ))}
        </div>

        <div style={ms.modalFooter}>
          <button style={ms.moveHereBtn} onClick={() => onConfirm(pickerFolderID)}>
            Move here
          </button>
          <button style={s.cancelBtn} onClick={onClose}>Cancel</button>
        </div>
      </div>
    </div>
  )
}

// ─── MetaLine ─────────────────────────────────────────────────────────────────

function MetaLine({ createdBy, createdAt, updatedAt }: { createdBy: string; createdAt: string; updatedAt?: string }) {
  const created = new Date(createdAt)
  const updated = updatedAt ? new Date(updatedAt) : null
  const fmt = (d: Date) => isNaN(d.getTime()) ? '' : d.toLocaleString([], { month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' })
  const showUpdated = updated && !isNaN(updated.getTime()) && updated.getTime() - created.getTime() > 60_000
  return (
    <span style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2, display: 'block', lineHeight: 1.4 }}>
      {createdBy} · {fmt(created)}{showUpdated && <> · Updated {fmt(updated!)}</>}
    </span>
  )
}

// ─── BulkMoveModal ───────────────────────────────────────────────────────────

function BulkMoveModal({ count, onConfirm, onClose }: { count: number; onConfirm: (destFolderID: string | null) => void; onClose: () => void }) {
  const [pickerFolderID, setPickerFolderID] = useState<string | null>(null)
  const [pickerAncestors, setPickerAncestors] = useState<Array<{ id: string; name: string }>>([])

  const isRoot = pickerFolderID === null

  const { data, isLoading } = useQuery<FolderContents>({
    queryKey: ['bulk-move-picker', pickerFolderID ?? 'root'],
    queryFn: () => pickerFolderID
      ? api.get<FolderContents>(`/api/v1/folders/${pickerFolderID}`)
      : api.get<FolderContents>('/api/v1/folders'),
  })

  const { data: homeFolders } = useQuery<Array<{ id: string; name: string }>>({
    queryKey: ['bulk-move-picker-home'],
    queryFn: () => api.get('/api/v1/home'),
    enabled: isRoot,
  })

  const allFolders = isRoot && homeFolders
    ? [...(data?.folders ?? []), ...homeFolders]
    : data?.folders

  function navigateTo(folder: { id: string; name: string }) {
    setPickerAncestors(prev => [...prev, folder])
    setPickerFolderID(folder.id)
  }

  function navigateToAncestor(idx: number) {
    if (idx < 0) {
      setPickerAncestors([])
      setPickerFolderID(null)
    } else {
      const ancestor = pickerAncestors[idx]
      setPickerAncestors(prev => prev.slice(0, idx + 1))
      setPickerFolderID(ancestor.id)
    }
  }

  return (
    <div style={ms.backdrop} onClick={onClose}>
      <div style={ms.modal} onClick={(e) => e.stopPropagation()}>
        <div style={ms.modalHeader}>
          <span style={ms.modalTitle}>Move {count} item(s) to folder</span>
          <button style={ms.closeBtn} onClick={onClose}>×</button>
        </div>
        <div style={ms.pickerCrumb}>
          <button style={ms.crumbLink} onClick={() => navigateToAncestor(-1)}>Root</button>
          {pickerAncestors.map((a, idx) => (
            <span key={a.id} style={{ display: 'flex', alignItems: 'center' }}>
              <span style={{ color: 'var(--text-muted)', margin: '0 4px' }}>/</span>
              <button style={ms.crumbLink} onClick={() => navigateToAncestor(idx)}>{a.name}</button>
            </span>
          ))}
        </div>
        <div style={ms.folderList}>
          {isLoading && <div style={ms.loadingText}>Loading…</div>}
          {!isLoading && allFolders && allFolders.length === 0 && (
            <div style={ms.emptyText}>No subfolders here.</div>
          )}
          {allFolders?.map((f) => (
            <button key={f.id} style={ms.folderRow} onClick={() => navigateTo({ id: f.id, name: f.name })}>
              <FolderIcon size={14} style={{ color: 'var(--accent)', flexShrink: 0, marginRight: 8 }} />
              <span style={{ flex: 1, textAlign: 'left', fontSize: 13 }}>{f.name}</span>
              <span style={ms.drillArrow}>›</span>
            </button>
          ))}
        </div>
        <div style={ms.modalFooter}>
          <button style={ms.moveHereBtn} onClick={() => onConfirm(pickerFolderID)}>
            Move here
          </button>
          <button style={s.cancelBtn} onClick={onClose}>Cancel</button>
        </div>
      </div>
    </div>
  )
}

// ─── BulkPermissionsModal ────────────────────────────────────────────────────

function BulkPermissionsModal({ count, items, onClose, onApplied }: {
  count: number
  items: Array<{ type: ResourceType; id: string }>
  onClose: () => void
  onApplied: () => void
}) {
  const [level, setLevel] = useState<'view' | 'edit' | 'admin'>('view')
  const [applying, setApplying] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const presets: Record<string, string[]> = {
    folder: ['view', 'create', 'edit', 'manage', 'delete'],
    notebook: ['view', 'run', 'edit', 'share', 'delete'],
    connector: ['view', 'use', 'edit', 'share', 'delete'],
    dashboard: ['view', 'edit', 'share', 'delete'],
  }

  async function handleApply() {
    setApplying(true)
    setError(null)
    try {
      await Promise.all(items.map(async ({ type, id }) => {
        let actions: string[]
        if (level === 'view') {
          actions = ['view']
        } else if (level === 'edit') {
          const p = presets[type] ?? ['view']
          actions = p.filter(a => a !== 'delete' && a !== 'manage' && a !== 'share')
        } else {
          actions = presets[type] ?? ['view']
        }
        await api.put(`/api/v1/acl/${type}/${id}`, {
          entries: [{ subject_type: 'org_role', subject_id: 'everyone', actions }],
        })
      }))
      onApplied()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to apply permissions')
    } finally {
      setApplying(false)
    }
  }

  return (
    <div style={ms.backdrop} onClick={onClose}>
      <div style={{ ...ms.modal, width: 380 }} onClick={(e) => e.stopPropagation()}>
        <div style={ms.modalHeader}>
          <span style={ms.modalTitle}>Set permissions for {count} item(s)</span>
          <button style={ms.closeBtn} onClick={onClose}>×</button>
        </div>
        <div style={{ padding: '20px 18px', display: 'flex', flexDirection: 'column', gap: 12 }}>
          <p style={{ fontSize: 13, color: 'var(--text-secondary)', margin: 0 }}>
            This will set permissions for all {count} selected items. Existing permissions will be replaced. This grants access to <strong>Everyone (all members)</strong>.
          </p>
          <label style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)' }}>
            Permission level
            <select
              style={{ width: '100%', padding: '8px 10px', border: '1px solid var(--border)', borderRadius: 4, fontSize: 13, marginTop: 4, background: 'var(--bg-input)', color: 'var(--text-primary)' }}
              value={level}
              onChange={e => setLevel(e.target.value as 'view' | 'edit' | 'admin')}
            >
              <option value="view">View — can view only</option>
              <option value="edit">Edit — can view and edit</option>
              <option value="admin">Admin — full access including delete</option>
            </select>
          </label>
          {error && <p style={{ color: 'var(--error)', fontSize: 12, margin: 0 }}>{error}</p>}
        </div>
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, padding: '12px 18px', borderTop: '1px solid var(--border)' }}>
          <button style={s.cancelBtn} onClick={onClose}>Cancel</button>
          <button
            style={{ ...s.newBtn, opacity: applying ? 0.6 : 1 }}
            onClick={handleApply}
            disabled={applying}
          >
            {applying ? 'Applying…' : 'Apply'}
          </button>
        </div>
      </div>
    </div>
  )
}

// ─── Folder section pagination ───────────────────────────────────────────────

/** Stable empty first page, so pager inputs keep identity while data is absent. */
const NO_ITEMS: never[] = []

/**
 * Instrument-label counter: `50 of 1,247` while rows remain unloaded, the
 * plain count once everything is loaded, and nothing when the server did not
 * report a total (older fixture) — callers must degrade, not guess.
 */
function sectionCounter(loaded: number, total: number | null): string | null {
  if (typeof total !== 'number') return null
  if (loaded < total) {
    return `${loaded.toLocaleString('en-US')} of ${total.toLocaleString('en-US')}`
  }
  return loaded.toLocaleString('en-US')
}

/** sessionStorage throws in some private-mode browsers; treat it as absent. */
function readHomeFolderID(): string | null {
  try {
    return sessionStorage.getItem('aether_home_folder_id')
  } catch {
    return null
  }
}

// ─── HomePage ────────────────────────────────────────────────────────────────

export function HomePage() {
  const [searchParams, setSearchParams] = useSearchParams()
  const folderID = searchParams.get('folder')
  // The favorites view (`?fav=1`) is a flat cross-folder listing; it coexists
  // with `folder` so leaving the view returns to the folder you were in.
  const favoritesOnly = searchParams.get('fav') === '1'
  const navigate = useNavigate()
  const qc = useQueryClient()
  const importRef = useRef<HTMLInputElement>(null)
  const { user } = useAuth()
  const [searchQuery, setSearchQuery] = useState('')

  const { data: recentItems = [] } = useQuery<Array<{
    id: string; type: string; name: string; updated_at: string
  }>>({
    queryKey: ['recent'],
    queryFn: () => api.get('/api/v1/recent'),
  })

  const [creating, setCreating] = useState<null | 'folder' | 'notebook' | 'dashboard'>(null)
  const [newName, setNewName] = useState('')
  const [error, setError] = useState<string | null>(null)

  // Context menu
  const [openMenu, setOpenMenu] = useState<MenuTarget | null>(null)
  const [menuPos, setMenuPos] = useState<{ top: number; left: number }>()

  // Rename
  const [renaming, setRenaming] = useState<RenameTarget | null>(null)

  // Move modal
  const [moving, setMoving] = useState<MoveTarget | null>(null)

  // Permissions modal — wired up via permissionsTarget state
  const [permissionsTarget, setPermissionsTarget] = useState<PermissionsTarget | null>(null)

  // Bulk selection
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [bulkMoving, setBulkMoving] = useState(false)
  const [bulkPermissions, setBulkPermissions] = useState(false)
  const [bulkDeleteConfirm, setBulkDeleteConfirm] = useState(false)

  const contentsKey = ['folder-contents', folderID ?? 'root']

  // The root listing is shared with the sidebar tree (same key), so the two
  // views fetch /api/v1/folders once; folder-contents invalidations refresh
  // both. The paginated sections start from the first page this query returns
  // and extend it with load-more pages (see useFolderSectionPager).
  const { data, isLoading, dataUpdatedAt } = useQuery<FolderContents>({
    queryKey: contentsKey,
    queryFn: () => folderID
      ? api.get<FolderContents>(`/api/v1/folders/${folderID}`)
      : api.get<FolderContents>('/api/v1/folders'),
  })

  const sectionOnError = (e: Error) => setError(e.message)
  const notebooksPager = useFolderSectionPager<FolderContents['notebooks'][number]>({
    kind: 'notebook',
    folderID: folderID ?? null,
    firstPage: data?.notebooks ?? NO_ITEMS,
    firstPageTotal: data?.totals?.notebooks ?? null,
    firstPageHasMore: data?.has_more?.notebooks === true,
    generation: dataUpdatedAt,
    contentsKey,
    onError: sectionOnError,
  })
  const connectorsPager = useFolderSectionPager<FolderContents['connectors'][number]>({
    kind: 'connector',
    folderID: folderID ?? null,
    firstPage: data?.connectors ?? NO_ITEMS,
    firstPageTotal: data?.totals?.connectors ?? null,
    firstPageHasMore: data?.has_more?.connectors === true,
    generation: dataUpdatedAt,
    contentsKey,
    onError: sectionOnError,
  })
  const dashboardsPager = useFolderSectionPager<FolderContents['dashboards'][number]>({
    kind: 'dashboard',
    folderID: folderID ?? null,
    firstPage: data?.dashboards ?? NO_ITEMS,
    firstPageTotal: data?.totals?.dashboards ?? null,
    firstPageHasMore: data?.has_more?.dashboards === true,
    generation: dataUpdatedAt,
    contentsKey,
    onError: sectionOnError,
  })

  // ── Favorites view (F3) ──
  // One shared listing drives every bookmark on the page. The favorites view
  // renders it through the live id sets so an un-favorite drops the row
  // immediately (the groups catch up on the invalidation refetch); a favorite
  // added from another surface heals the same way, one round-trip behind.
  const {
    groups: favoriteGroups,
    ids: favoriteIds,
    isLoading: favoritesLoading,
    isError: favoritesError,
    hasData: favoritesHasData,
    isFetching: favoritesFetching,
  } = useFavorites()
  // A data-less refetch flips the query back to "loading" and clears the
  // error, so the flag keeps the error panel (and its pending feedback) up
  // from the Retry click until the retry settles.
  const [favoritesRetrying, setFavoritesRetrying] = useState(false)

  // Default to user's home folder if no folder param is set. This must keep
  // waiting while /api/v1/home and the session user load: a cold login renders
  // before either resolves, and consuming the one-shot flag on mount left the
  // page at the org root (#315).
  const homeAppliedRef = useRef(false)
  const { data: homeFolders } = useQuery<Array<{ id: string; name: string; is_home: boolean; owner_id: string }>>({
    queryKey: ['folder-home'],
    queryFn: () => api.get('/api/v1/home'),
  })

  useEffect(() => {
    if (homeAppliedRef.current) return
    const homeID = resolveInitialHomeFolder({
      folderID,
      favoritesOnly,
      homeFolders,
      userID: user?.user_id,
    })
    if (homeID === undefined) return
    homeAppliedRef.current = true
    if (homeID) {
      setSearchParams({ folder: homeID }, { replace: true })
    }
  }, [folderID, favoritesOnly, homeFolders, setSearchParams, user?.user_id])

  // Expose home folder ID for Sidebar/TopBar navigation
  useEffect(() => {
    if (homeFolders && homeFolders.length > 0) {
      const myHome = homeFolders.find(h => h.owner_id === user?.user_id)
      if (myHome) {
        sessionStorage.setItem('aether_home_folder_id', myHome.id)
      }
    }
  }, [homeFolders, user?.user_id])

  

  const { data: ancestors = [] } = useQuery<Array<{ id: string; name: string }>>({
    queryKey: ['folder-ancestors', folderID],
    queryFn: () => api.get(`/api/v1/folders/${folderID}/ancestors`),
    enabled: !!folderID,
  })
  // Full location of the listed items, shown on row hover (#310). Search
  // results can span folders, so they are excluded.
  const locationPath = useMemo(() => formatFolderPath(ancestors), [ancestors])

  const { data: members = [] } = useQuery<Array<{ user_id: string; name: string }>>({
    queryKey: ['members'],
    queryFn: () => api.get('/api/v1/members'),
  })
  const memberName = (userId: string) =>
    members.find(m => m.user_id === userId)?.name ?? userId.slice(0, 8)

  useEffect(() => {
    if (favoritesOnly) {
      document.title = 'Favorites — Aether'
      return
    }
    const name = data?.folder?.name
    document.title = name ? `${name} — Aether` : "Files — Aether"
  }, [data?.folder?.name, favoritesOnly])

  // ── Mutations ──

  const createFolder = useMutation({
    mutationFn: (name: string) =>
      api.post<Folder>('/api/v1/folders', { name, ...(folderID ? { parent_id: folderID } : {}) }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['folder-contents'] })
      qc.invalidateQueries({ queryKey: ['folder-home'] })
      setCreating(null)
      setNewName('')
    },
    onError: (e: Error) => setError(e.message),
  })

  const createNotebook = useMutation({
    mutationFn: (title: string) =>
      api.post<{ id: string }>('/api/v1/notebooks', { title, ...(folderID ? { folder_id: folderID } : {}) }),
    onSuccess: (nb) => {
      qc.invalidateQueries({ queryKey: ['folder-contents'] })
      qc.invalidateQueries({ queryKey: ['folder-home'] })
      if (folderID) sessionStorage.setItem('aether_last_folder', folderID)
      navigate(`/notebooks/${nb.id}`)
    },
    onError: (e: Error) => setError(e.message),
  })

  const createDashboard = useMutation({
    mutationFn: (title: string) =>
      api.post<{ id: string }>('/api/v1/dashboards', { title, ...(folderID ? { folder_id: folderID } : {}) }),
    onSuccess: (d) => {
      qc.invalidateQueries({ queryKey: ['folder-contents'] })
      qc.invalidateQueries({ queryKey: ['folder-home'] })
      if (folderID) sessionStorage.setItem('aether_last_folder', folderID)
      navigate(`/dashboards/${d.id}`)
    },
    onError: (e: Error) => setError(e.message),
  })

  const folderMutations = useFolderMutations({
    onError: (e: Error) => setError(e.message),
    onRenamed: () => setRenaming(null),
  })
  const deleteFolder = folderMutations.remove
  const renameFolder = folderMutations.rename

  const deleteNotebook = useMutation({
    mutationFn: (id: string) => api.delete(`/api/v1/notebooks/${id}`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['folder-contents'] })
      qc.invalidateQueries({ queryKey: ['folder-home'] })
    },
    onError: (e: Error) => setError(e.message),
  })

  const renameNotebook = useMutation({
    mutationFn: ({ id, title }: { id: string; title: string }) =>
      api.put(`/api/v1/notebooks/${id}`, { title }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['folder-contents'] })
      qc.invalidateQueries({ queryKey: ['folder-home'] })
      setRenaming(null)
    },
    onError: (e: Error) => setError(e.message),
  })

  const duplicateNotebook = useMutation({
    mutationFn: ({ id, title, folderID }: { id: string; title?: string; folderID?: string }) =>
      api.post<{ notebook: Notebook; cells: Cell[] }>(`/api/v1/notebooks/${id}/clone`, { title, folder_id: folderID }),
    onSuccess: (result) => {
      qc.invalidateQueries({ queryKey: ['folder-contents'] })
      qc.invalidateQueries({ queryKey: ['folder-home'] })
      if (folderID) sessionStorage.setItem('aether_last_folder', folderID)
      navigate(`/notebooks/${result.notebook.id}`)
    },
    onError: (e: Error) => setError(e.message),
  })

  const moveItem = useMutation({
    mutationFn: ({ type, id, destFolderID }: { type: ResourceType; id: string; destFolderID: string | null }) => {
      if (type === 'folder') {
        return api.put(`/api/v1/folders/${id}`, { parent_id: destFolderID })
      } else if (type === 'notebook') {
        return api.put(`/api/v1/notebooks/${id}`, { folder_id: destFolderID })
      } else if (type === 'connector') {
        return api.put(`/api/v1/connectors/${id}`, { folder_id: destFolderID })
      } else {
        return api.put(`/api/v1/dashboards/${id}`, { folder_id: destFolderID })
      }
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['folder-contents'] })
      qc.invalidateQueries({ queryKey: ['folder-home'], exact: false, refetchType: 'all' })
      setMoving(null)
    },
    onError: (e: Error) => setError(e.message),
  })

  // ── Handlers ──

  const q = searchQuery.trim().toLowerCase()
  const searchFolders = q
    ? (data?.folders ?? []).filter(f => f.name.toLowerCase().includes(q))
    : data?.folders ?? []
  const searchNotebooks = q
    ? notebooksPager.items.filter(nb => nb.title.toLowerCase().includes(q))
    : notebooksPager.items
  const searchConnectors = q
    ? connectorsPager.items.filter(c => c.name.toLowerCase().includes(q))
    : connectorsPager.items
  const searchDashboards = q
    ? dashboardsPager.items.filter(d => d.title.toLowerCase().includes(q))
    : dashboardsPager.items

  // Favorites view rows: canonical type order, entries the live id set still
  // holds (optimistic removals), then the local name filter. Retired types
  // are skipped defensively — no icon and no route exist for them.
  const liveFavoriteGroups = favoriteGroups
    .filter((group) => isKnownType(group.resource_type))
    .map((group) => ({
      ...group,
      results: group.results.filter((result) =>
        isKnownType(result.resource_type) && favoriteIds[result.resource_type].has(result.id)),
    }))
    .filter((group) => group.results.length > 0)
    .sort((a, b) =>
      FAVORITE_RESOURCE_TYPES.indexOf(a.resource_type) - FAVORITE_RESOURCE_TYPES.indexOf(b.resource_type))
  const filteredFavoriteGroups = q
    ? liveFavoriteGroups
        .map((group) => ({
          ...group,
          results: group.results.filter((result) => result.title.toLowerCase().includes(q)),
        }))
        .filter((group) => group.results.length > 0)
    : liveFavoriteGroups
  const favoriteCount = liveFavoriteGroups.reduce((count, group) => count + group.results.length, 0)
  // Only a data-less failure is an error state: a failed refetch keeps the
  // cached listing (even a cached *empty* one) on screen, and the panel stays
  // up through a retry, which React Query reports as a fresh load.
  const favoritesUnavailable = !favoritesHasData && (favoritesError || favoritesRetrying)

  // Instrument-label counters (null when the server reported no totals).
  const notebookCounter = sectionCounter(notebooksPager.items.length, notebooksPager.total)
  const connectorCounter = sectionCounter(connectorsPager.items.length, connectorsPager.total)
  const dashboardCounter = sectionCounter(dashboardsPager.items.length, dashboardsPager.total)

  // The name filter only sees loaded rows: while a folder section still has
  // unloaded rows, say so and point at the palette, which searches everything.
  // The favorites listing has no pagination, but is capped server-side at 500
  // rows, so filtering it is still a loaded-items-only operation.
  const showFilterHint = q !== '' && (favoritesOnly ||
    notebooksPager.hasMore || connectorsPager.hasMore || dashboardsPager.hasMore)
  const searchShortcutHint = isApplePlatform() ? '⌘K' : 'Ctrl K'

  // Unfiltered content signals. A section must stay on screen — header,
  // counter, and Load-more included — whenever the folder still holds rows the
  // local name filter has not loaded or is hiding; hiding the section would
  // strand the pager and flip the page to a false "empty" state.
  const foldersHaveContent = (data?.folders ?? []).length > 0
  const notebooksHaveContent =
    notebooksPager.items.length > 0 || (notebooksPager.total ?? 0) > 0 || notebooksPager.hasMore
  const connectorsHaveContent =
    connectorsPager.items.length > 0 || (connectorsPager.total ?? 0) > 0 || connectorsPager.hasMore
  const dashboardsHaveContent =
    dashboardsPager.items.length > 0 || (dashboardsPager.total ?? 0) > 0 || dashboardsPager.hasMore

  const isEmpty = data &&
    !foldersHaveContent &&
    !notebooksHaveContent &&
    !connectorsHaveContent &&
    !dashboardsHaveContent

  // The first-run fallback for a user who left the tour early: the starter
  // notebook already lives in the home folder, so the card belongs above the
  // listing rather than inside the empty state it would never reach.
  const { doc, status, ready } = useTours()
  // Only at the root or the user's own home folder: the card points at the
  // starter notebook, which does not exist anywhere else.
  const atHomeOrRoot = !folderID || folderID === readHomeFolderID()
  // Once the user skipped the notebook tour (or disabled onboarding locally),
  // the fallback card is nagging, not helping.
  const startHereStatus = status('notebook')
  const showStartHere =
    !!doc &&
    !doc.legacy &&
    !doc.checklist_dismissed &&
    startHereStatus !== 'completed' &&
    startHereStatus !== 'skipped' &&
    !onboardingDisabled() &&
    atHomeOrRoot

  // The notebook tour goes first: a brand-new user meets the sample notebook
  // before being shown around the listing they will come back to later.
  useTourAutoStart(
    'files',
    ready && !isLoading && !!data && status('notebook') !== 'unseen',
  )

  // The chip toggles the view in place: every other param (notably `folder`)
  // rides along, so leaving the view lands back where the user was.
  function toggleFavoritesView() {
    setSearchParams((current) => {
      const params = new URLSearchParams(current)
      if (params.get('fav') === '1') params.delete('fav')
      else params.set('fav', '1')
      return params
    })
  }

  function retryFavorites() {
    setFavoritesRetrying(true)
    void qc.invalidateQueries({ queryKey: favoritesQueryKey })
      // The failure is already rendered from the query state; the promise is
      // only the settle signal for the flag.
      .catch(() => {})
      .finally(() => setFavoritesRetrying(false))
  }

  const handleCreate = () => {
    if (!newName.trim()) return
    if (creating === 'folder') createFolder.mutate(newName.trim())
    else if (creating === 'notebook') createNotebook.mutate(newName.trim())
    else if (creating === 'dashboard') createDashboard.mutate(newName.trim())
  }

  function handleMenuOpen(e: React.MouseEvent, target: MenuTarget) {
    e.stopPropagation()
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
    const menuHeight = 160 // approximate; menu items are ~36px each × 4 items
    const top = rect.bottom + 4 + menuHeight > window.innerHeight
      ? rect.top - menuHeight - 4
      : rect.bottom + 4
    setMenuPos({ top, left: rect.left })
    setOpenMenu(target)
  }

  const [deleteConfirm, setDeleteConfirm] = useState<{ type: ResourceType; id: string; name: string } | null>(null)

  function handleDelete(type: ResourceType, id: string, name?: string) {
    setDeleteConfirm({ type, id, name: name || type })
  }

  function confirmDelete() {
    if (!deleteConfirm) return
    const { type, id } = deleteConfirm
    if (type === 'folder') deleteFolder.mutate(id)
    else if (type === 'notebook') deleteNotebook.mutate(id)
    setDeleteConfirm(null)
  }

  function handleRenameConfirm(newValue: string) {
    if (!renaming) return
    if (renaming.type === 'folder') {
      renameFolder.mutate({ id: renaming.id, name: newValue })
    } else {
      renameNotebook.mutate({ id: renaming.id, title: newValue })
    }
  }

  function handleMoveConfirm(destFolderID: string | null) {
    if (!moving) return
    moveItem.mutate({ type: moving.type, id: moving.id, destFolderID })
  }

  function handlePermissions(t: PermissionsTarget) {
    setPermissionsTarget(t)
  }

  function handleMoveFolder(folder: Folder) {
    setMoving({ type: 'folder', id: folder.id, name: folder.name })
  }

  function handlePermissionsFolder(folder: Folder) {
    setPermissionsTarget({ type: 'folder', id: folder.id, name: folder.name })
  }

  function handleEdit(type: ResourceType, id: string) {
    if (type === 'connector') navigate(`/connectors?edit=${id}`)
  }

  function handleDuplicate(_type: ResourceType, id: string, _name: string) {
    duplicateNotebook.mutate({ id, folderID: folderID ?? undefined })
  }

  // ── Bulk selection helpers ──

  const toggleSelect = useCallback((type: string, id: string) => {
    const key = `${type}:${id}`
    setSelected(prev => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }, [])

  const selectAll = useCallback(() => {
    const allIds = [
      ...(data?.folders ?? []).map(f => `folder:${f.id}`),
      ...notebooksPager.items.map(nb => `notebook:${nb.id}`),
      ...connectorsPager.items.map(c => `connector:${c.id}`),
      ...dashboardsPager.items.map(d => `dashboard:${d.id}`),
    ]
    setSelected(new Set(allIds))
  }, [data, notebooksPager.items, connectorsPager.items, dashboardsPager.items])

  const clearSelection = useCallback(() => {
    setSelected(new Set())
  }, [])

  const isSelected = useCallback((type: string, id: string) => {
    return selected.has(`${type}:${id}`)
  }, [selected])

  const selectedItems = Array.from(selected).map(key => {
    const [type, id] = key.split(':') as [ResourceType, string]
    return { type, id }
  })

  // Clear selection on Escape
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && selected.size > 0) {
        clearSelection()
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [selected.size, clearSelection])

  // ── Bulk mutations ──

  const bulkDelete = useMutation({
    mutationFn: async () => {
      const promises = selectedItems.map(({ type, id }) => {
        if (type === 'folder') return api.delete(`/api/v1/folders/${id}?force=true`)
        if (type === 'notebook') return api.delete(`/api/v1/notebooks/${id}`)
        return Promise.resolve()
      })
      await Promise.all(promises)
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['folder-contents'] })
      qc.invalidateQueries({ queryKey: ['folder-home'] })
      clearSelection()
    },
    onError: (e: Error) => setError(e.message),
  })

  const bulkMove = useMutation({
    mutationFn: async (destFolderID: string | null) => {
      const promises = selectedItems.map(({ type, id }) => {
        if (type === 'folder') return api.put(`/api/v1/folders/${id}`, { parent_id: destFolderID })
        if (type === 'notebook') return api.put(`/api/v1/notebooks/${id}`, { folder_id: destFolderID })
        if (type === 'connector') return api.put(`/api/v1/connectors/${id}`, { folder_id: destFolderID })
        if (type === 'dashboard') return api.put(`/api/v1/dashboards/${id}`, { folder_id: destFolderID })
        return Promise.resolve()
      })
      await Promise.all(promises)
    },
      onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['folder-contents'] })
      qc.invalidateQueries({ queryKey: ['folder-home'], exact: false, refetchType: 'all' })
      clearSelection()
    },
    onError: (e: Error) => setError(e.message),
  })

  return (
    <AppShell>
      <TwoPanelLayout
        leftPanel={
          <FolderTree
            onSelectFolder={(id) => setSearchParams(id ? { folder: id } : {})}
            selectedFolderId={folderID}
            onMoveFolder={handleMoveFolder}
            onPermissionsFolder={handlePermissionsFolder}
            onRenameFolder={(f) => setRenaming({ type: 'folder', id: f.id, currentName: f.name })}
            onDeleteFolder={(f) => handleDelete('folder', f.id, f.name)}
          />
        }
        rightPanel={
          <div style={{ maxWidth: 1280, margin: '0 auto', position: 'relative' }}>
            {/* Search bar + favorites view chip */}
            <div style={{ marginBottom: 12 }}>
              <div style={s.searchRow}>
                <input
                  style={s.searchInput}
                  type="search"
                  placeholder="Search by name…"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      setSearchQuery('');
                      (e.target as HTMLInputElement).blur();
                    }
                  }}
                  aria-label="Search files"
                />
                <button
                  type="button"
                  style={{ ...s.viewChip, ...(favoritesOnly ? s.viewChipActive : {}) }}
                  aria-pressed={favoritesOnly}
                  title={favoritesOnly ? 'Return to the folder view' : 'Show favorites across folders'}
                  onClick={toggleFavoritesView}
                >
                  <Bookmark size={12} fill={favoritesOnly ? 'currentColor' : 'none'} aria-hidden="true" />
                  Favorites
                </button>
              </div>
              {showFilterHint && (
                <div style={s.filterHint}>
                  Filtering loaded items — press <kbd style={s.hintKbd}>{searchShortcutHint}</kbd> to search everything
                </div>
              )}
            </div>

            {favoritesOnly ? (
              /* Files → Favorites: one flat listing across folders and types,
                 grouped in the canonical type order. */
              <section style={s.section}>
                <div style={s.sectionHeader}>
                  <span style={{ ...s.sectionLabel, marginBottom: 0 }}>Favorites</span>
                  {!favoritesLoading && !favoritesUnavailable && (
                    <span style={s.sectionCount}>{favoriteCount.toLocaleString('en-US')}</span>
                  )}
                </div>
                {favoritesUnavailable ? (
                  <div role="alert" style={s.favoritesError}>
                    <span>Couldn't load favorites.</span>
                    <button
                      type="button"
                      style={{ ...s.retryBtn, ...(favoritesFetching || favoritesRetrying ? s.retryBtnBusy : {}) }}
                      disabled={favoritesFetching || favoritesRetrying}
                      onClick={retryFavorites}
                    >
                      {favoritesFetching || favoritesRetrying ? 'Retrying…' : 'Retry'}
                    </button>
                  </div>
                ) : favoritesLoading ? (
                  <div style={{ padding: '8px 0' }}>
                    <Skeleton count={4} height={40} />
                  </div>
                ) : liveFavoriteGroups.length === 0 ? (
                  <EmptyState
                    icon={<Bookmark size={32} />}
                    title="No favorites yet"
                    text="Bookmark anything with the bookmark icon."
                  />
                ) : filteredFavoriteGroups.length === 0 ? (
                  <EmptyState
                    icon={<Bookmark size={32} />}
                    title={`No favorites match “${searchQuery.trim()}”`}
                    text="Clear the filter to see all of your favorites."
                  />
                ) : (
                  filteredFavoriteGroups.map((group) => (
                    <section key={group.resource_type} style={{ marginBottom: 20 }}>
                      <h3 style={s.favoriteGroupHeader}>
                        {TYPE_LABELS[group.resource_type]} · {group.results.length}
                      </h3>
                      <div style={s.list}>
                        {group.results.map((result) => {
                          const Icon = TYPE_ICONS[result.resource_type]
                          return (
                            <div
                              key={`${result.resource_type}:${result.id}`}
                              style={s.item}
                              className="card-hover favorite-host"
                            >
                              <Link to={resourceHref(result.resource_type, result.id)} style={s.itemLink}>
                                <Icon size={15} style={{ color: 'var(--accent)', flexShrink: 0 }} aria-hidden="true" />
                                <div style={{ flex: 1, minWidth: 0 }}>
                                  <span style={s.itemName}>{result.title}</span>
                                  {result.folder_path && <span style={s.favoritePath}>{result.folder_path}</span>}
                                </div>
                              </Link>
                              <FavoriteButton
                                resourceType={result.resource_type}
                                resourceId={result.id}
                                className="favorite-reveal"
                              />
                            </div>
                          )
                        })}
                      </div>
                    </section>
                  ))
                )}
              </section>
            ) : (
              <>
            {/* Hover-visible checkbox style */}
            <style>{`
              .file-list-item .file-checkbox { opacity: 0; transition: opacity 0.15s; }
              .file-list-item:hover .file-checkbox { opacity: 1; }
              .file-list-item .file-checkbox.checked { opacity: 1; }
            `}</style>

            {/* Bulk selection toolbar */}
            {selected.size > 0 && (
              <div style={s.bulkToolbar}>
                <label style={s.bulkCheckLabel}>
                  <input
                    type="checkbox"
                    checked={selected.size > 0 && selected.size === (
                      (data?.folders?.length ?? 0) +
                      notebooksPager.items.length +
                      connectorsPager.items.length +
                      dashboardsPager.items.length
                    )}
                    onChange={(e) => e.target.checked ? selectAll() : clearSelection()}
                  />
                </label>
                <span style={s.bulkCount}>
                  {selected.size} item{selected.size !== 1 ? 's' : ''} selected
                </span>
                <div style={{ flex: 1 }} />
                <button
                  style={s.bulkBtn}
                  onClick={() => setBulkPermissions(true)}
                >
                  Permissions
                </button>
                <button
                  style={s.bulkBtn}
                  onClick={() => setBulkMoving(true)}
                >
                  Move to…
                </button>
                <button
                  style={{ ...s.bulkBtn, color: 'var(--error)', borderColor: 'var(--error)' }}
                  onClick={() => setBulkDeleteConfirm(true)}
                  disabled={bulkDelete.isPending}
                >
                  {bulkDelete.isPending ? 'Deleting…' : 'Delete'}
                </button>
                <button style={s.bulkCancelBtn} onClick={clearSelection}>
                  Clear
                </button>
              </div>
            )}

            {/* Breadcrumb */}
            <div style={s.breadcrumb}>
              <button style={{
                ...s.crumbBtn,
                ...(!folderID ? { color: 'var(--text-primary)', fontWeight: 600, background: 'var(--bg-elevated)' } : {}),
              }} onClick={() => setSearchParams({})}>
                <Home size={13} style={{ marginRight: 4 }} />
                Files
              </button>
              {folderID && ancestors.map((a) => (
                <span key={a.id} style={{ display: 'flex', alignItems: 'center' }}>
                  <span style={s.sep}>/</span>
                  <button style={s.crumbBtn} onClick={() => setSearchParams({ folder: a.id })}>
                    {a.name}
                  </button>
                </span>
              ))}
            </div>

            {/* Recent section — show in all folders when no search */}
            {!searchQuery && recentItems.length > 0 && (
              <section style={{ ...s.section, marginBottom: 20 }}>
                <div style={s.sectionLabel}>Recent</div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  {recentItems.slice(0, 5).map((item) => {
                    const href = item.type === 'notebook'
                      ? `/notebooks/${item.id}`
                      : item.type === 'dashboard'
                      ? `/dashboards/${item.id}`
                      : `/connectors`
                    const icon = item.type === 'notebook'
                      ? <BookOpen size={12} style={{ flexShrink: 0 }} />
                      : item.type === 'dashboard'
                      ? <LayoutDashboard size={12} style={{ flexShrink: 0 }} />
                      : <Database size={12} style={{ flexShrink: 0 }} />
                    return (
                      <button
                        key={`${item.type}-${item.id}`}
                        style={s.recentChip}
                        onClick={() => {
                          if (folderID) sessionStorage.setItem('aether_last_folder', folderID)
                          navigate(href)
                        }}
                        title={item.name}
                      >
                        {icon}
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' as const, maxWidth: 160 }}>
                          {item.name}
                        </span>
                      </button>
                    )
                  })}
                </div>
              </section>
            )}

            {/* Toolbar — content actions first (Notebook is the primary one),
                folder creation last. */}
            <div style={s.toolbar} data-tour={TOUR_ANCHOR.files.toolbar}>
              {folderID && (
                <>
                  <button style={s.newBtn} onClick={() => { setCreating('notebook'); setNewName('') }}>
                    + New Notebook
                  </button>
                  <button style={s.newBtn} onClick={() => { setCreating('dashboard'); setNewName('') }}>
                    + New Dashboard
                  </button>
                  <input
                    ref={importRef}
                    type="file"
                    accept=".ipynb"
                    style={{ display: 'none' }}
                    onChange={async (e) => {
                      const file = e.target.files?.[0]
                      if (!file) return
                      const form = new FormData()
                      form.append('file', file)
                      if (folderID) form.append('folder_id', folderID)
                      try {
                        const token = localStorage.getItem('aether_token')
                        const res = await fetch('/api/v1/notebooks/import', {
                          method: 'POST',
                          headers: { Authorization: `Bearer ${token}` },
                          body: form,
                        })
                        if (!res.ok) throw new Error('Import failed')
                        const result = await res.json()
                        if (folderID) sessionStorage.setItem('aether_last_folder', folderID)
                        navigate(`/notebooks/${result.id}`)
                      } catch (err) {
                        console.error('Import failed:', err)
                      }
                      e.target.value = ''
                    }}
                  />
                  <button style={s.newBtn} onClick={() => importRef.current?.click()}>
                    Import .ipynb
                  </button>
                </>
              )}
              <button style={s.newBtn} onClick={() => { setCreating('folder'); setNewName('') }}>
                + New Folder
              </button>
            </div>

            {showStartHere && <StartHereCard isAdmin={user?.role === 'admin'} />}

            {/* Inline create form */}
            {creating && (
              <div style={s.createForm}>
                <input
                  style={s.input}
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder={
                    creating === 'folder' ? 'Folder name…'
                    : creating === 'notebook' ? 'Notebook title…'
                    : 'Dashboard title…'
                  }
                  autoFocus
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleCreate()
                    if (e.key === 'Escape') { setCreating(null); setNewName('') }
                  }}
                />
                <button style={s.createBtn} disabled={!newName.trim()} title={!newName.trim() ? 'Name is required' : undefined} onClick={handleCreate}>Create</button>
                <button style={s.cancelBtn} onClick={() => { setCreating(null); setNewName('') }}>Cancel</button>
              </div>
            )}

            {error && <ErrorBanner message={error} onDismiss={() => setError(null)} />}

            {isLoading && (
              <div style={{ padding: '8px 0' }}>
                <Skeleton width={200} height={12} style={{ marginBottom: 16 }} />
                <Skeleton count={4} height={40} />
              </div>
            )}

            {!isLoading && isEmpty && !creating && (
              <EmptyState
                icon={<FolderIcon size={32} />}
                title="This folder is empty"
                text="Use the buttons above to create a folder, notebook, or dashboard."
              />
            )}

            {/* Folders — unpaginated, so the section renders whenever the
                folder listing has rows; a filter that hides them all gets a
                no-match line instead of silently dropping the section. */}
            {data && foldersHaveContent && (
              <section style={s.section}>
                <div style={s.sectionLabel}>Folders</div>
                {searchFolders.length > 0 ? (
                <div style={s.folderGrid}>
                  {searchFolders.map((f, i) => (
                    <div key={f.id} style={{
                      ...s.folderCard,
                      ...(isSelected('folder', f.id) ? { borderColor: 'var(--accent)', background: 'var(--accent-light)' } : {}),
                    }} className="card-hover file-list-item" data-tour={i === 0 ? TOUR_ANCHOR.files.row : undefined}>
                      <div className={`file-checkbox${isSelected('folder', f.id) ? ' checked' : ''}`} style={s.hoverCheckbox}>
                        <input
                          type="checkbox"
                          checked={isSelected('folder', f.id)}
                          onChange={() => toggleSelect('folder', f.id)}
                          onClick={(e) => e.stopPropagation()}
                        />
                      </div>
                      {renaming?.id === f.id ? (
                        <div style={{ flex: 1, padding: '4px 8px' }}>
                          <InlineRename
                            initialValue={renaming.currentName}
                            onConfirm={handleRenameConfirm}
                            onCancel={() => setRenaming(null)}
                          />
                        </div>
                      ) : (
                        <button style={s.folderBtn} onClick={() => setSearchParams({ folder: f.id })} title={searchQuery ? undefined : `${locationPath} / ${f.name}`}>
                          <FolderIcon size={16} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                              <span style={s.folderName}>{f.name}</span>
                              {f.is_home && <span style={s.badge}>home</span>}
                            </div>
                            <MetaLine createdBy={memberName(f.created_by)} createdAt={f.created_at} updatedAt={f.updated_at} />
                          </div>
                        </button>
                      )}
                      <FavoriteButton resourceType="folder" resourceId={f.id} />
                      <button
                        style={s.menuBtn}
                        title="More options"
                        aria-label="More options"
                        onClick={(e) => handleMenuOpen(e, { type: 'folder', id: f.id, name: f.name })}
                      >⋯</button>
                      {openMenu?.id === f.id && menuPos && (
                        <div style={{ position: 'fixed', top: menuPos.top, left: menuPos.left, zIndex: 1000 }}>
                          <ContextMenu
                            target={openMenu}
                            onRename={setRenaming}
                            onMove={setMoving}
                            onPermissions={handlePermissions}
                            onDelete={handleDelete}
                            onEdit={handleEdit}
                            onDuplicate={handleDuplicate}
                            onClose={() => setOpenMenu(null)}
                            canEdit={f.can_edit}
                            canDelete={f.can_delete}
                            canShare={f.can_share}
                          />
                        </div>
                      )}
                    </div>
                  ))}
                </div>
                ) : (
                  q !== '' && <div style={s.noMatch}>No folders match</div>
                )}
              </section>
            )}

            {/* Notebooks */}
            {data && notebooksHaveContent && (
              <section style={s.section}>
                <div style={s.sectionHeader}>
                  <span style={{ ...s.sectionLabel, marginBottom: 0 }}>Notebooks</span>
                  {notebookCounter !== null && <span style={s.sectionCount}>{notebookCounter}</span>}
                </div>
                {searchNotebooks.length > 0 ? (
                <div style={s.list}>
                  {searchNotebooks.map((nb, i) => (
                    <div key={nb.id} style={{
                      ...s.item,
                      ...(isSelected('notebook', nb.id) ? { borderColor: 'var(--accent)', background: 'var(--accent-light)' } : {}),
                    }} className="file-list-item favorite-host" data-tour={i === 0 ? TOUR_ANCHOR.files.row : undefined}>
                      <div className={`file-checkbox${isSelected('notebook', nb.id) ? ' checked' : ''}`} style={s.hoverCheckbox}>
                        <input
                          type="checkbox"
                          checked={isSelected('notebook', nb.id)}
                          onChange={() => toggleSelect('notebook', nb.id)}
                          onClick={(e) => e.stopPropagation()}
                        />
                      </div>
                      {renaming?.id === nb.id ? (
                        <div style={{ flex: 1 }}>
                          <InlineRename
                            initialValue={renaming.currentName}
                            onConfirm={handleRenameConfirm}
                            onCancel={() => setRenaming(null)}
                          />
                        </div>
                      ) : (
                        <Link to={`/notebooks/${nb.id}`} style={s.itemLink} title={searchQuery ? undefined : locationPath} onClick={() => { if (folderID) sessionStorage.setItem('aether_last_folder', folderID) }}>
                          <BookOpen size={15} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <span style={s.itemName}>{nb.title}</span>
                            <MetaLine createdBy={memberName(nb.created_by)} createdAt={nb.created_at} updatedAt={nb.updated_at} />
                          </div>
                        </Link>
                      )}
                      <FavoriteButton resourceType="notebook" resourceId={nb.id} className="favorite-reveal" />
                      <div style={{ position: 'relative' }}>
                        <button
                          style={s.menuBtn}
                          title="More options"
                          aria-label="More options"
                          onClick={(e) => handleMenuOpen(e, { type: 'notebook', id: nb.id, name: nb.title })}
                        >⋯</button>
                        {openMenu?.id === nb.id && menuPos && (
                          <div style={{ position: 'fixed', top: menuPos.top, left: menuPos.left, zIndex: 1000 }}>
                            <ContextMenu
                              target={openMenu}
                              onRename={setRenaming}
                              onMove={setMoving}
                              onPermissions={handlePermissions}
                              onDelete={handleDelete}
                              onEdit={handleEdit}
                              onDuplicate={handleDuplicate}
                              onClose={() => setOpenMenu(null)}
                              canEdit={nb.can_edit}
                              canDelete={nb.can_delete}
                              canShare={nb.can_share}
                            />
                          </div>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
                ) : (
                  q !== '' && <div style={s.noMatch}>No loaded items match</div>
                )}
                {notebooksPager.hasMore && !notebooksPager.stopped && (
                  <button
                    type="button"
                    style={s.loadMoreBtn}
                    onClick={notebooksPager.loadMore}
                    disabled={notebooksPager.loading}
                    aria-busy={notebooksPager.loading}
                    aria-label="Load more notebooks"
                  >
                    {notebooksPager.loading ? 'Loading…' : 'Load more'}
                  </button>
                )}
              </section>
            )}

            {/* Connectors */}
            {data && connectorsHaveContent && (
              <section style={s.section}>
                <div style={s.sectionHeader}>
                  <span style={{ ...s.sectionLabel, marginBottom: 0 }}>Connectors</span>
                  {connectorCounter !== null && <span style={s.sectionCount}>{connectorCounter}</span>}
                </div>
                {searchConnectors.length > 0 ? (
                <div style={s.list}>
                  {searchConnectors.map((c, i) => (
                    <div key={c.id} style={{
                      ...s.item,
                      ...(isSelected('connector', c.id) ? { borderColor: 'var(--accent)', background: 'var(--accent-light)' } : {}),
                    }} className="file-list-item favorite-host" data-tour={i === 0 ? TOUR_ANCHOR.files.row : undefined}>
                      <div className={`file-checkbox${isSelected('connector', c.id) ? ' checked' : ''}`} style={s.hoverCheckbox}>
                        <input
                          type="checkbox"
                          checked={isSelected('connector', c.id)}
                          onChange={() => toggleSelect('connector', c.id)}
                          onClick={(e) => e.stopPropagation()}
                        />
                      </div>
                      <Link to={`/connectors?edit=${c.id}`} style={s.itemLink} title={searchQuery ? undefined : locationPath}>
                        <Database size={15} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                            <span style={s.itemName}>{c.name}</span>
                            {c.is_default && <span style={s.badge}>default</span>}
                          </div>
                          <MetaLine createdBy={memberName(c.created_by)} createdAt={c.created_at} updatedAt={c.updated_at} />
                        </div>
                      </Link>
                      <FavoriteButton resourceType="connector" resourceId={c.id} className="favorite-reveal" />
                      <div style={{ position: 'relative' }}>
                        <button
                          style={s.menuBtn}
                          title="More options"
                          aria-label="More options"
                          onClick={(e) => handleMenuOpen(e, { type: 'connector', id: c.id, name: c.name })}
                        >⋯</button>
                        {openMenu?.id === c.id && menuPos && (
                          <div style={{ position: 'fixed', top: menuPos.top, left: menuPos.left, zIndex: 1000 }}>
                            <ContextMenu
                              target={openMenu}
                              onRename={setRenaming}
                              onMove={setMoving}
                              onPermissions={handlePermissions}
                              onDelete={handleDelete}
                              onEdit={handleEdit}
                              onDuplicate={handleDuplicate}
                              onClose={() => setOpenMenu(null)}
                              canEdit={c.can_edit}
                              canDelete={c.can_delete}
                              canShare={c.can_share}
                            />
                          </div>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
                ) : (
                  q !== '' && <div style={s.noMatch}>No loaded items match</div>
                )}
                {connectorsPager.hasMore && !connectorsPager.stopped && (
                  <button
                    type="button"
                    style={s.loadMoreBtn}
                    onClick={connectorsPager.loadMore}
                    disabled={connectorsPager.loading}
                    aria-busy={connectorsPager.loading}
                    aria-label="Load more connectors"
                  >
                    {connectorsPager.loading ? 'Loading…' : 'Load more'}
                  </button>
                )}
              </section>
            )}

            {/* Dashboards */}
            {data && dashboardsHaveContent && (
              <section style={s.section}>
                <div style={s.sectionHeader}>
                  <span style={{ ...s.sectionLabel, marginBottom: 0 }}>Dashboards</span>
                  {dashboardCounter !== null && <span style={s.sectionCount}>{dashboardCounter}</span>}
                </div>
                {searchDashboards.length > 0 ? (
                <div style={s.list}>
                  {searchDashboards.map((d, i) => (
                    <div key={d.id} style={{
                      ...s.item,
                      ...(isSelected('dashboard', d.id) ? { borderColor: 'var(--accent)', background: 'var(--accent-light)' } : {}),
                    }} className="file-list-item favorite-host" data-tour={i === 0 ? TOUR_ANCHOR.files.row : undefined}>
                      <div className={`file-checkbox${isSelected('dashboard', d.id) ? ' checked' : ''}`} style={s.hoverCheckbox}>
                        <input
                          type="checkbox"
                          checked={isSelected('dashboard', d.id)}
                          onChange={() => toggleSelect('dashboard', d.id)}
                          onClick={(e) => e.stopPropagation()}
                        />
                      </div>
                      <Link to={`/dashboards/${d.id}`} style={s.itemLink} title={searchQuery ? undefined : locationPath} onClick={() => { if (folderID) sessionStorage.setItem('aether_last_folder', folderID) }}>
                        <LayoutDashboard size={15} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <span style={s.itemName}>{d.title}</span>
                          <MetaLine createdBy={memberName(d.created_by)} createdAt={d.created_at} updatedAt={d.updated_at} />
                        </div>
                      </Link>
                      <FavoriteButton resourceType="dashboard" resourceId={d.id} className="favorite-reveal" />
                      <div style={{ position: 'relative' }}>
                        <button
                          style={s.menuBtn}
                          title="More options"
                          aria-label="More options"
                          onClick={(e) => handleMenuOpen(e, { type: 'dashboard', id: d.id, name: d.title })}
                        >⋯</button>
                        {openMenu?.id === d.id && menuPos && (
                          <div style={{ position: 'fixed', top: menuPos.top, left: menuPos.left, zIndex: 1000 }}>
                            <ContextMenu
                              target={openMenu}
                              onRename={setRenaming}
                              onMove={setMoving}
                              onPermissions={handlePermissions}
                              onDelete={handleDelete}
                              onEdit={handleEdit}
                              onClose={() => setOpenMenu(null)}
                              onDuplicate={handleDuplicate}
                              canEdit={d.can_edit}
                              canDelete={d.can_delete}
                              canShare={d.can_share}
                            />
                          </div>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
                ) : (
                  q !== '' && <div style={s.noMatch}>No loaded items match</div>
                )}
                {dashboardsPager.hasMore && !dashboardsPager.stopped && (
                  <button
                    type="button"
                    style={s.loadMoreBtn}
                    onClick={dashboardsPager.loadMore}
                    disabled={dashboardsPager.loading}
                    aria-busy={dashboardsPager.loading}
                    aria-label="Load more dashboards"
                  >
                    {dashboardsPager.loading ? 'Loading…' : 'Load more'}
                  </button>
                )}
              </section>
            )}
              </>
            )}

            {/* Move modal */}
            {moving && (
              <MoveModal
                target={moving}
                onConfirm={handleMoveConfirm}
                onClose={() => setMoving(null)}
              />
            )}

            {/* Bulk move modal */}
            {bulkMoving && (
              <BulkMoveModal
                count={selected.size}
                onConfirm={(destFolderID) => {
                  bulkMove.mutate(destFolderID)
                  setBulkMoving(false)
                }}
                onClose={() => setBulkMoving(false)}
              />
            )}

            {/* Bulk permissions modal */}
            {bulkPermissions && (
              <BulkPermissionsModal
                count={selected.size}
                items={selectedItems}
                onClose={() => setBulkPermissions(false)}
                onApplied={() => {
                  setBulkPermissions(false)
                  clearSelection()
                }}
              />
            )}

            {/* Permissions panel */}
            {permissionsTarget && (
              <PermissionsPanel
                resourceType={permissionsTarget.type}
                resourceId={permissionsTarget.id}
                resourceName={permissionsTarget.name}
                parentFolderId={
                  permissionsTarget.type === 'folder' && permissionsTarget.id === folderID
                    ? data?.folder?.parent_id ?? undefined
                    : folderID ?? undefined
                }
                resourceOwnerId={
                  permissionsTarget.type === 'folder' ? data?.folder?.created_by :
                  permissionsTarget.type === 'notebook' ? notebooksPager.items.find(nb => nb.id === permissionsTarget.id)?.created_by :
                  permissionsTarget.type === 'connector' ? connectorsPager.items.find(c => c.id === permissionsTarget.id)?.created_by :
                  permissionsTarget.type === 'dashboard' ? dashboardsPager.items.find(d => d.id === permissionsTarget.id)?.created_by :
                  undefined
                }
                canEdit={
                  permissionsTarget.type === 'folder' && data?.folder ? (data.folder as any).can_share :
                  permissionsTarget.type === 'notebook' ? notebooksPager.items.find(nb => nb.id === permissionsTarget.id)?.can_share :
                  permissionsTarget.type === 'connector' ? connectorsPager.items.find(c => c.id === permissionsTarget.id)?.can_share :
                  permissionsTarget.type === 'dashboard' ? dashboardsPager.items.find(d => d.id === permissionsTarget.id)?.can_share :
                  undefined
                }
                onClose={() => setPermissionsTarget(null)}
              />
            )}

            {/* Delete confirm dialogs */}
            <ConfirmDialog
              open={!!deleteConfirm}
              title="Delete item"
              message={`Delete "${deleteConfirm?.name}"? It will be moved to trash and automatically deleted after 7 days.`}
              confirmLabel="Delete"
              destructive
              onConfirm={confirmDelete}
              onCancel={() => setDeleteConfirm(null)}
            />
            <ConfirmDialog
              open={bulkDeleteConfirm}
              title="Delete items"
              message={`Delete ${selected.size} item(s)? They will be moved to trash and automatically deleted after 7 days.`}
              confirmLabel="Delete"
              destructive
              onConfirm={() => { bulkDelete.mutate(); setBulkDeleteConfirm(false) }}
              onCancel={() => setBulkDeleteConfirm(false)}
            />
          </div>
        }
      />
    </AppShell>
  )
}

// ─── Styles ──────────────────────────────────────────────────────────────────

const s: Record<string, React.CSSProperties> = {
  breadcrumb: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 2, marginBottom: 20 },
  crumbBtn: { display: 'flex', alignItems: 'center', background: 'none', border: 'none', cursor: 'pointer', color: 'var(--accent)', fontSize: 13, fontWeight: 500, padding: '2px 6px', borderRadius: 3 },
  sep: { color: 'var(--text-muted)', margin: '0 2px', fontSize: 13 },
  toolbar: { display: 'flex', flexWrap: 'wrap', gap: 10, marginBottom: 20 },
  newBtn: { padding: '7px 14px', background: 'var(--button-primary-bg)', color: 'var(--button-primary-text)', border: 'none', borderRadius: 4, fontSize: 13, fontWeight: 600, cursor: 'pointer' },
  createForm: { display: 'flex', gap: 10, marginBottom: 20, padding: 16, background: 'var(--bg-card)', borderRadius: 4, border: '1px solid var(--border)', alignItems: 'center' },
  input: { flex: 1, padding: '8px 12px', border: '1px solid var(--border)', borderRadius: 4, fontSize: 14, outline: 'none', background: 'var(--bg-input)', color: 'var(--text-primary)' },
  createBtn: { padding: '7px 14px', background: 'var(--button-primary-bg)', color: 'var(--button-primary-text)', border: 'none', borderRadius: 4, fontSize: 13, fontWeight: 600, cursor: 'pointer' },
  cancelBtn: { padding: '7px 14px', border: '1px solid var(--border)', borderRadius: 4, background: 'none', fontSize: 13, cursor: 'pointer', color: 'var(--text-secondary)' },
  section: { marginBottom: 28 },
  sectionLabel: { fontSize: 11, fontWeight: 700, letterSpacing: '0.08em', textTransform: 'uppercase' as const, color: 'var(--text-muted)', marginBottom: 8 },
  sectionHeader: { display: 'flex', alignItems: 'baseline', gap: 8, marginBottom: 8 },
  sectionCount: { fontFamily: 'var(--font-mono)', fontSize: 10, fontWeight: 500, letterSpacing: '0.04em', color: 'var(--text-muted)', fontVariantNumeric: 'tabular-nums' },
  loadMoreBtn: { marginTop: 10, padding: '7px 16px', background: 'transparent', border: '1px solid var(--border)', borderRadius: 6, color: 'var(--text-secondary)', fontSize: 13, fontWeight: 600, transition: 'opacity 0.15s' },
  noMatch: { fontSize: 13, color: 'var(--text-muted)', padding: '2px 2px 4px' },
  filterHint: { marginTop: 6, fontSize: 12, color: 'var(--text-muted)' },
  hintKbd: { fontFamily: 'var(--font-mono)', fontSize: 10, background: 'var(--bg-secondary)', border: '1px solid var(--border)', borderRadius: 3, padding: '1px 4px', color: 'var(--text-primary)' },
  folderGrid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))', gap: 8 },
  folderCard: { display: 'flex', alignItems: 'center', background: 'var(--bg-card)', border: '1px solid var(--border)', borderRadius: 4, overflow: 'visible', transition: 'border-color 0.15s', position: 'relative' },
  folderBtn: { flex: 1, display: 'flex', alignItems: 'center', gap: 7, padding: '9px 12px', background: 'none', border: 'none', cursor: 'pointer', textAlign: 'left' as const, minWidth: 0 },
  folderName: { fontSize: 13, fontWeight: 500, color: 'var(--text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' as const, flex: 1 },
  badge: { fontSize: 10, fontWeight: 700, background: 'var(--accent-light)', color: 'var(--accent)', borderRadius: 3, padding: '1px 5px', letterSpacing: '0.04em', flexShrink: 0 },
  menuBtn: { background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', fontSize: 18, padding: '0 8px', flexShrink: 0, lineHeight: 1, letterSpacing: 1 },
  list: { display: 'flex', flexDirection: 'column', gap: 6 },
  item: { display: 'flex', alignItems: 'center', background: 'var(--bg-card)', border: '1px solid var(--border)', borderRadius: 4, padding: '8px 14px', gap: 10 },
  itemLink: { flex: 1, display: 'flex', alignItems: 'center', gap: 10, textDecoration: 'none', minWidth: 0 },
  itemName: { fontSize: 14, fontWeight: 500, color: 'var(--text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' as const, flex: 1 },
  renameInput: { width: '100%', padding: '5px 8px', border: '1px solid var(--accent)', borderRadius: 3, fontSize: 13, outline: 'none' },
  searchInput: { width: '100%', maxWidth: 320, padding: '7px 12px', border: '1px solid var(--border)', borderRadius: 4, fontSize: 13, outline: 'none', background: 'var(--bg-input)', color: 'var(--text-primary)' },
  searchRow: { display: 'flex', alignItems: 'center', gap: 8 },
  // Quiet accent for the active chip: accent ink on a hairline, no fill
  // (matches the search page's filter chips).
  viewChip: { display: 'inline-flex', alignItems: 'center', gap: 6, padding: '4px 12px', background: 'none', borderWidth: 1, borderStyle: 'solid', borderColor: 'var(--border)', borderRadius: 999, color: 'var(--text-secondary)', fontSize: 12, fontWeight: 500, cursor: 'pointer', whiteSpace: 'nowrap' as const, flexShrink: 0 },
  viewChipActive: { borderColor: 'var(--accent)', color: 'var(--accent)' },
  favoriteGroupHeader: { margin: '0 0 8px', fontFamily: 'var(--font-mono)', fontSize: 10, fontWeight: 700, letterSpacing: '0.08em', textTransform: 'uppercase' as const, color: 'var(--text-muted)' },
  favoritePath: { display: 'block', marginTop: 2, fontSize: 11, fontFamily: 'var(--font-mono)', color: 'var(--text-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' as const },
  favoritesError: { display: 'flex', alignItems: 'center', gap: 12, padding: '16px', background: 'var(--bg-card)', border: '1px solid var(--border)', borderRadius: 4, fontSize: 13, color: 'var(--text-secondary)' },
  retryBtn: { background: 'none', border: '1px solid var(--border)', borderRadius: 4, color: 'var(--text-secondary)', cursor: 'pointer', fontSize: 12, padding: '3px 10px' },
  retryBtnBusy: { opacity: 0.6, cursor: 'default' },
  recentChip: { display: 'inline-flex', alignItems: 'center', gap: 5, padding: '4px 10px', borderRadius: 20, fontSize: 12, fontWeight: 500, border: '1px solid var(--border)', background: 'var(--bg-card)', color: 'var(--text-primary)', cursor: 'pointer' },
  bulkToolbar: {
    display: 'flex',
    alignItems: 'center',
    gap: 12,
    padding: '10px 16px',
    background: 'var(--accent-light)',
    border: '1px solid var(--accent)',
    borderRadius: 4,
    marginBottom: 16,
  },
  bulkCheckLabel: {
    display: 'flex',
    alignItems: 'center',
    cursor: 'pointer',
  },
  bulkCount: {
    fontSize: 13,
    fontWeight: 600,
    color: 'var(--text-primary)',
  },
  bulkBtn: {
    padding: '5px 14px',
    border: '1px solid var(--border)',
    borderRadius: 4,
    background: 'var(--bg-card)',
    fontSize: 12,
    fontWeight: 600,
    cursor: 'pointer',
    color: 'var(--text-primary)',
  },
  bulkCancelBtn: {
    padding: '5px 14px',
    border: 'none',
    borderRadius: 4,
    background: 'none',
    fontSize: 12,
    cursor: 'pointer',
    color: 'var(--text-muted)',
  },
  hoverCheckbox: {
    flexShrink: 0,
    display: 'flex',
    alignItems: 'center',
    paddingLeft: 4,
  },
}

// ─── Context menu + modal styles ─────────────────────────────────────────────

const ms: Record<string, React.CSSProperties> = {
  menu: { background: 'var(--bg-card)', border: '1px solid var(--border)', borderRadius: 6, boxShadow: 'var(--shadow-md)', minWidth: 160, padding: '4px 0', display: 'flex', flexDirection: 'column' },
  item: { background: 'none', border: 'none', cursor: 'pointer', textAlign: 'left', padding: '8px 16px', fontSize: 13, color: 'var(--text-primary)', width: '100%' },
  backdrop: { position: 'fixed', inset: 0, background: 'var(--bg-overlay)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 2000 },
  modal: { background: 'var(--bg-card)', borderRadius: 8, boxShadow: 'var(--shadow-lg)', width: 400, maxHeight: '80vh', display: 'flex', flexDirection: 'column', overflow: 'hidden' },
  modalHeader: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '14px 18px', borderBottom: '1px solid var(--border)' },
  modalTitle: { fontSize: 14, fontWeight: 600, color: 'var(--text-primary)' },
  closeBtn: { background: 'none', border: 'none', cursor: 'pointer', fontSize: 20, color: 'var(--text-muted)', lineHeight: 1, padding: '0 4px' },
  pickerCrumb: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', padding: '8px 16px', borderBottom: '1px solid var(--border-light)', fontSize: 12, gap: 2 },
  crumbLink: { background: 'none', border: 'none', cursor: 'pointer', color: 'var(--accent)', fontSize: 12, fontWeight: 500, padding: '2px 4px', borderRadius: 3 },
  folderList: { flex: 1, overflowY: 'auto', padding: '8px 0', minHeight: 120, maxHeight: 300 },
  folderRow: { display: 'flex', alignItems: 'center', width: '100%', background: 'none', border: 'none', cursor: 'pointer', padding: '9px 16px', textAlign: 'left', borderBottom: '1px solid var(--border-light)', color: 'var(--text-primary)' },
  drillArrow: { color: 'var(--text-muted)', fontSize: 16, marginLeft: 4 },
  loadingText: { padding: '16px', color: 'var(--text-muted)', fontSize: 13, textAlign: 'center' },
  emptyText: { padding: '16px', color: 'var(--text-muted)', fontSize: 13, textAlign: 'center' },
  modalFooter: { display: 'flex', gap: 10, padding: '12px 16px', borderTop: '1px solid var(--border)', justifyContent: 'flex-end' },
  moveHereBtn: { padding: '7px 16px', background: 'var(--button-primary-bg)', color: 'var(--button-primary-text)', border: 'none', borderRadius: 4, fontSize: 13, fontWeight: 600, cursor: 'pointer' },
}
