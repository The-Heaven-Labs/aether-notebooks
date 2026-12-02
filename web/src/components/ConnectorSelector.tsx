import { useId } from 'react'
import { useQuery } from '@tanstack/react-query'
import { api } from '../api/client'
import { ConnectorUnavailableHint } from './ConnectorUnavailableHint'
import { demoConnectorOptions, executableConnectorOptions, connectorOptionLabel, isHiddenSelection } from '../utils/connectors'

interface ConnectorItem {
  id: string
  name: string
  type: string
  is_demo?: boolean
  can_use?: boolean
  is_provisioner?: boolean
}

interface ConnectorSelectorProps {
  value: string | null
  onChange: (id: string | null) => void
  placeholder?: string
  allowClear?: boolean
  style?: React.CSSProperties
  /** When set, only connectors of these types render. */
  types?: string[]
  disabled?: boolean
}

export function ConnectorSelector({
  value,
  onChange,
  placeholder = 'Select connector',
  allowClear = false,
  style,
  types,
  disabled = false,
}: ConnectorSelectorProps) {
  // Shares the ['connectors'] query with the sidebar and page queries so the
  // list is fetched once per cache window instead of once per consumer.
  const { data: connectors = [], isSuccess } = useQuery<ConnectorItem[]>({
    queryKey: ['connectors'],
    queryFn: () => api.get<ConnectorItem[]>('/api/v1/connectors'),
  })
  const visible = types ? connectors.filter(c => types.includes(c.type)) : connectors
  // Two picker rules compose: the demo is hidden unless it is the current
  // value (or the only fallback for a brand-new org), and a blocked
  // provisioner never appears. Order matters — the demo rule counts real,
  // executable connectors, so the provisioner filter runs after it.
  const options = executableConnectorOptions(demoConnectorOptions(visible, value))
  // A stored reference to a hidden connector must not blank or mismatch the
  // select: fall back to the placeholder (the reference itself stays on the
  // resource until the user picks another connector). The hint explains it.
  const selectedVisible = value != null && options.some(c => c.id === value)
  const hintId = useId()
  // The hint only speaks for a stored value the settled catalog no longer
  // contains: before the list loads, every value looks "hidden" and claiming
  // "unavailable" would be wrong.
  const valueHidden = isSuccess && isHiddenSelection(value, options)

  return (
    <span style={styles.wrap}>
      <select
        aria-label={placeholder}
        aria-describedby={valueHidden ? hintId : undefined}
        style={{
          border: '1px solid var(--border)',
          borderRadius: 4,
          padding: '4px 8px',
          fontSize: 12,
          fontFamily: 'var(--font-mono)',
          background: 'var(--bg-input)',
          color: 'var(--text-primary)',
          ...style,
        }}
        value={selectedVisible ? value : ''}
        disabled={disabled}
        onChange={e => onChange(e.target.value || null)}
      >
        <option value="" disabled={!allowClear || !selectedVisible}>{allowClear && selectedVisible ? 'Clear selection' : placeholder}</option>
        {options.map(c => (
          <option key={c.id} value={c.id} disabled={c.can_use === false}>
            {connectorOptionLabel(c)}
          </option>
        ))}
      </select>
      {valueHidden && <ConnectorUnavailableHint id={hintId} />}
    </span>
  )
}

const styles: Record<string, React.CSSProperties> = {
  wrap: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    minWidth: 0,
  },
}
