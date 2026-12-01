import { useEffect, useRef, useState } from 'react'

interface Props extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'type'> {
  value: number | null | undefined
  onValueChange: (value: number | null) => void
  min?: number
  max?: number
  step?: number
}

function clamp(value: number, min?: number, max?: number): number {
  let next = value
  if (min != null) next = Math.max(min, next)
  if (max != null) next = Math.min(max, next)
  return next
}

/**
 * Numeric field that keeps a local text draft, so the user can clear it and
 * type a new value from scratch. A plain controlled `<input type="number">`
 * with `parseInt(...) || fallback` snaps the old number straight back (#325).
 *
 * Valid keystrokes are committed live so previews update; blur clamps to the
 * allowed range and an empty field commits `null`.
 */
export function NumberInput({ value, onValueChange, min, max, step, ...rest }: Props) {
  const [draft, setDraft] = useState(value == null ? '' : String(value))
  const focused = useRef(false)

  useEffect(() => {
    if (!focused.current) setDraft(value == null ? '' : String(value))
  }, [value])

  const commit = (raw: string) => {
    const trimmed = raw.trim()
    if (trimmed === '') {
      onValueChange(null)
      setDraft('')
      return
    }
    const parsed = Number(trimmed)
    if (!Number.isFinite(parsed)) {
      onValueChange(null)
      setDraft('')
      return
    }
    const next = clamp(parsed, min, max)
    onValueChange(next)
    setDraft(String(next))
  }

  return (
    <input
      {...rest}
      type="number"
      min={min}
      max={max}
      step={step}
      value={draft}
      onFocus={(e) => { focused.current = true; rest.onFocus?.(e) }}
      onBlur={(e) => { focused.current = false; commit(draft); rest.onBlur?.(e) }}
      onChange={(e) => {
        const raw = e.target.value
        setDraft(raw)
        if (raw.trim() === '') return
        const parsed = Number(raw)
        if (Number.isFinite(parsed)) onValueChange(clamp(parsed, min, max))
      }}
    />
  )
}
