import { Database } from 'lucide-react'
import { useStarterNotebook } from '../onboarding/useStarterNotebook'

/**
 * The one place the built-in demo dataset appears on the Connectors page. It is
 * deliberately not a managed row: no edit, delete, permissions, or health, just
 * the way into the sample notebook that already queries it.
 */
export function DemoConnectorCard() {
  const { open, pending, error } = useStarterNotebook()

  return (
    <section aria-label="Sample data" style={styles.card}>
      <span style={styles.badge}>Sample</span>
      <Database size={14} aria-hidden="true" style={styles.icon} />
      <div style={styles.copy}>
        <div style={styles.title}>Built-in sample dataset</div>
        <div style={styles.description}>
          A small retail dataset for learning. Not a real connection, and never shown in connector pickers.
        </div>
        {error && <div role="status" style={styles.error}>{error}</div>}
      </div>
      <button
        type="button"
        onClick={() => { void open() }}
        disabled={pending}
        style={{ ...styles.action, ...(pending ? styles.actionPending : null) }}
      >
        {pending ? 'Opening…' : 'Open the sample notebook'}
      </button>
    </section>
  )
}

const styles: Record<string, React.CSSProperties> = {
  card: {
    display: 'flex',
    alignItems: 'center',
    gap: 12,
    padding: '10px 14px',
    marginTop: 16,
    background: 'var(--bg-card)',
    border: '1px solid var(--border)',
    borderRadius: 4,
  },
  badge: {
    flexShrink: 0,
    fontFamily: 'var(--font-mono)',
    fontSize: 10,
    fontWeight: 600,
    textTransform: 'uppercase',
    letterSpacing: '0.08em',
    color: 'var(--text-muted)',
    border: '1px solid var(--border)',
    borderRadius: 3,
    padding: '2px 5px',
  },
  icon: { flexShrink: 0, color: 'var(--text-muted)' },
  copy: { flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 },
  title: { fontSize: 13, fontWeight: 600, color: 'var(--text-primary)' },
  description: { fontSize: 12, color: 'var(--text-secondary)' },
  error: { fontSize: 12, color: 'var(--error)' },
  action: {
    flexShrink: 0,
    padding: '6px 12px',
    background: 'none',
    border: '1px solid var(--border)',
    borderRadius: 4,
    fontSize: 12,
    fontWeight: 600,
    color: 'var(--text-secondary)',
    cursor: 'pointer',
  },
  actionPending: { opacity: 0.6, cursor: 'default' },
}
