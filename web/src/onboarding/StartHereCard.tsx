import { Database, PlayCircle, Share2, X } from 'lucide-react'
import { useStarterNotebook } from './useStarterNotebook'
import { useTours } from './TourProvider'

interface StartHereCardProps {
  /** Org admins can connect a data source themselves; others are told to ask. */
  isAdmin: boolean
}

/**
 * The Files fallback for a first run: the starter notebook already exists, so
 * a card living only in the empty state would never be seen. Shown above the
 * listing until the notebook tour completes or the checklist is dismissed.
 */
export function StartHereCard({ isAdmin }: StartHereCardProps) {
  const { dismissChecklist } = useTours()
  const { open, pending, error } = useStarterNotebook()

  return (
    <section aria-label="Start here" style={styles.card}>
      <div style={styles.top}>
        <span style={styles.label}>Start here</span>
        <button
          type="button"
          aria-label="Dismiss start here"
          title="Dismiss"
          onClick={() => dismissChecklist()}
          style={styles.dismiss}
        >
          <X size={14} aria-hidden="true" />
        </button>
      </div>

      <h2 style={styles.title}>Your first notebook</h2>

      <ol style={styles.steps}>
        <li style={styles.step}>
          <span style={styles.number}>01</span>
          <Database size={15} aria-hidden="true" style={styles.icon} />
          <span style={styles.stepText}>
            <span>
              <span style={styles.stepTitle}>Connect your data</span>
              {!isAdmin && <span style={styles.stepHint}> — ask an admin</span>}
            </span>
            <span style={styles.stepBody}>Point a connector at the warehouse you query.</span>
          </span>
        </li>
        <li style={styles.step}>
          <span style={styles.number}>02</span>
          <PlayCircle size={15} aria-hidden="true" style={styles.icon} />
          <span style={styles.stepText}>
            <span style={styles.stepTitle}>Run a query</span>
            <span style={styles.stepBody}>Write SQL in a cell and run it against that connector.</span>
          </span>
        </li>
        <li style={styles.step}>
          <span style={styles.number}>03</span>
          <Share2 size={15} aria-hidden="true" style={styles.icon} />
          <span style={styles.stepText}>
            <span style={styles.stepTitle}>Share it</span>
            <span style={styles.stepBody}>Send the notebook or dashboard to your team.</span>
          </span>
        </li>
      </ol>

      <button
        type="button"
        onClick={() => { void open() }}
        disabled={pending}
        style={{ ...styles.cta, ...(pending ? styles.ctaPending : null) }}
      >
        {pending ? 'Opening…' : 'Open the sample notebook'}
      </button>
      {error && (
        <div role="status" style={styles.error}>{error}</div>
      )}
    </section>
  )
}

const styles: Record<string, React.CSSProperties> = {
  card: {
    background: 'var(--bg-card)',
    border: '1px solid var(--border)',
    borderRadius: 4,
    padding: 24,
    marginBottom: 20,
  },
  top: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12 },
  label: {
    fontFamily: 'var(--font-mono)',
    fontSize: 10,
    fontWeight: 700,
    textTransform: 'uppercase',
    letterSpacing: '0.08em',
    color: 'var(--text-muted)',
  },
  dismiss: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    background: 'none',
    border: 'none',
    padding: 2,
    margin: -2,
    cursor: 'pointer',
    color: 'var(--text-muted)',
  },
  title: {
    margin: '6px 0 16px',
    fontSize: 18,
    fontWeight: 700,
    color: 'var(--text-primary)',
  },
  steps: {
    display: 'flex',
    flexDirection: 'column',
    gap: 12,
    margin: '0 0 20px',
    padding: 0,
    listStyle: 'none',
  },
  step: { display: 'flex', alignItems: 'flex-start', gap: 8 },
  number: {
    flexShrink: 0,
    fontFamily: 'var(--font-mono)',
    fontSize: 10,
    fontWeight: 500,
    letterSpacing: '0.04em',
    color: 'var(--text-muted)',
    paddingTop: 2,
    fontVariantNumeric: 'tabular-nums',
  },
  icon: { flexShrink: 0, marginTop: 1, color: 'var(--accent)' },
  stepText: { display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 },
  stepTitle: { fontSize: 13, fontWeight: 600, color: 'var(--text-primary)' },
  stepHint: { fontSize: 12, fontWeight: 400, color: 'var(--text-muted)' },
  stepBody: { fontSize: 12, color: 'var(--text-secondary)' },
  cta: {
    padding: '8px 16px',
    background: 'var(--button-primary-bg)',
    color: 'var(--button-primary-text)',
    border: 'none',
    borderRadius: 4,
    fontSize: 13,
    fontWeight: 600,
    cursor: 'pointer',
  },
  ctaPending: { opacity: 0.6, cursor: 'default' },
  error: { marginTop: 8, fontSize: 12, color: 'var(--error)' },
}
