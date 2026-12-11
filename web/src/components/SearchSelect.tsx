import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { ChevronDown, Search } from 'lucide-react'

export interface SearchSelectOption {
  value: string
  label: string
  /** Muted right-hand hint (a count, a type, a status). */
  hint?: string
}

interface Props {
  ariaLabel: string
  options: SearchSelectOption[]
  value: string
  onChange: (value: string) => void
  /** Shown on the trigger when nothing is selected. */
  placeholder?: string
  loading?: boolean
  disabled?: boolean
  loadingLabel?: string
  noResultsLabel?: string
}

/**
 * Form-field select with a real search box. Native <select> type-ahead only
 * matches a prefix and is unreliable across platforms, which made long lists
 * (databases, schema sources) feel fragile; this matches on any substring of
 * the label or value, keeps full keyboard support (Arrow/Enter/Escape), and
 * exposes a listbox to assistive tech.
 */
export function SearchSelect({
  ariaLabel,
  options,
  value,
  onChange,
  placeholder = 'Select…',
  loading = false,
  disabled = false,
  loadingLabel = 'Loading…',
  noResultsLabel = 'No matches',
}: Props) {
  const baseId = useId()
  const listId = `${baseId}-listbox`
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const searchRef = useRef<HTMLInputElement | null>(null)
  const activeRef = useRef<HTMLDivElement | null>(null)

  const selected = options.find((option) => option.value === value)
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return options
    return options.filter(
      (option) => option.label.toLowerCase().includes(q) || option.value.toLowerCase().includes(q),
    )
  }, [options, query])

  // Focus is the one external-system side effect of opening; the query reset
  // happens in openPopover so React does not schedule a render from an effect.
  useEffect(() => {
    if (open) searchRef.current?.focus()
  }, [open])

  // Opening resets the query: the list always starts complete, and a stale
  // filter from a previous visit would hide the option the user came back for.
  function openPopover() {
    setQuery('')
    setActive(0)
    setOpen(true)
  }

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onPointerDown)
    return () => document.removeEventListener('mousedown', onPointerDown)
  }, [open])

  useEffect(() => {
    // jsdom has no scrollIntoView; keyboard scrolling is a progressive
    // enhancement, so its absence must not break rendering in tests.
    if (typeof activeRef.current?.scrollIntoView === 'function') {
      activeRef.current.scrollIntoView({ block: 'nearest' })
    }
  }, [active, open])

  function closeAndRestoreFocus() {
    setOpen(false)
    triggerRef.current?.focus()
  }

  function pick(next: string) {
    onChange(next)
    closeAndRestoreFocus()
  }

  function onSearchKeyDown(event: React.KeyboardEvent) {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setActive((i) => Math.min(i + 1, Math.max(filtered.length - 1, 0)))
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      setActive((i) => Math.max(i - 1, 0))
    } else if (event.key === 'Enter') {
      event.preventDefault()
      const option = filtered[active]
      if (option) pick(option.value)
    } else if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      closeAndRestoreFocus()
    } else if (event.key === 'Tab') {
      setOpen(false)
    }
  }

  const triggerLabel = loading ? loadingLabel : (selected?.label ?? placeholder)
  const isDisabled = disabled || loading

  return (
    <div ref={rootRef} style={styles.root}>
      <button
        ref={triggerRef}
        type="button"
        style={{ ...styles.trigger, ...(isDisabled ? styles.triggerDisabled : {}) }}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        disabled={isDisabled}
        onClick={() => (open ? setOpen(false) : openPopover())}
        onKeyDown={(event) => {
          if (!open && (event.key === 'ArrowDown' || event.key === 'Enter' || event.key === ' ')) {
            event.preventDefault()
            openPopover()
          }
        }}
      >
        <span style={selected || loading ? styles.triggerText : styles.triggerPlaceholder}>{triggerLabel}</span>
        <ChevronDown size={13} aria-hidden="true" style={styles.chevron} />
      </button>

      {open && (
        <div style={styles.popover}>
          <div style={styles.searchRow}>
            <Search size={12} aria-hidden="true" style={styles.searchIcon} />
            <input
              ref={searchRef}
              type="text"
              role="combobox"
              aria-expanded="true"
              aria-controls={listId}
              aria-autocomplete="list"
              aria-activedescendant={filtered[active] ? `${baseId}-option-${active}` : undefined}
              aria-label={`Search ${ariaLabel}`}
              autoComplete="off"
              placeholder="Search…"
              style={styles.search}
              value={query}
              onChange={(event) => {
                setQuery(event.target.value)
                setActive(0)
              }}
              onKeyDown={onSearchKeyDown}
            />
          </div>
          <div id={listId} role="listbox" aria-label={`${ariaLabel} options`} style={styles.list}>
            {filtered.length === 0 && <div style={styles.empty}>{noResultsLabel}</div>}
            {filtered.map((option, index) => {
              const isSelected = option.value === value
              return (
                <div
                  key={option.value}
                  id={`${baseId}-option-${index}`}
                  ref={index === active ? activeRef : undefined}
                  role="option"
                  aria-selected={isSelected}
                  style={{ ...styles.option, ...(index === active ? styles.optionActive : {}) }}
                  onMouseEnter={() => setActive(index)}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => pick(option.value)}
                  title={option.label}
                >
                  <span style={styles.optionLabel}>{option.label}</span>
                  {option.hint && <span style={styles.optionHint}>{option.hint}</span>}
                </div>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}

const styles: Record<string, React.CSSProperties> = {
  root: { position: 'relative', minWidth: 0 },
  trigger: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 6,
    width: '100%',
    padding: '6px 10px',
    border: '1px solid var(--border)',
    borderRadius: 4,
    fontSize: 13,
    background: 'var(--bg-input)',
    color: 'var(--text-primary)',
    textAlign: 'left',
    cursor: 'pointer',
    minWidth: 0,
  },
  triggerDisabled: { opacity: 0.6, cursor: 'not-allowed' },
  triggerText: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  triggerPlaceholder: { color: 'var(--text-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  chevron: { flexShrink: 0, color: 'var(--text-muted)' },
  popover: {
    position: 'absolute',
    zIndex: 40,
    top: 'calc(100% + 4px)',
    left: 0,
    right: 0,
    minWidth: 180,
    background: 'var(--bg-card)',
    border: '1px solid var(--border)',
    borderRadius: 6,
    boxShadow: 'var(--shadow-md, 0 8px 24px rgba(0,0,0,0.18))',
    overflow: 'hidden',
  },
  searchRow: {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    padding: '6px 8px',
    borderBottom: '1px solid var(--border-light)',
  },
  searchIcon: { color: 'var(--text-muted)', flexShrink: 0 },
  search: {
    flex: 1,
    minWidth: 0,
    border: 'none',
    outline: 'none',
    background: 'transparent',
    color: 'var(--text-primary)',
    fontFamily: 'var(--font-sans)',
    fontSize: 13,
    padding: 0,
  },
  list: { maxHeight: 240, overflowY: 'auto', padding: '4px 0' },
  option: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    padding: '5px 10px',
    fontSize: 13,
    color: 'var(--text-primary)',
    cursor: 'pointer',
  },
  optionActive: { background: 'var(--bg-secondary)' },
  optionLabel: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  optionHint: { fontSize: 11, color: 'var(--text-muted)', flexShrink: 0 },
  empty: { padding: '8px 10px', fontSize: 12, color: 'var(--text-muted)' },
}
