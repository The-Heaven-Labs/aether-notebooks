import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { NumberInput } from './NumberInput'

function Harness({
  initial,
  min,
  max,
  onValueChange,
}: {
  initial: number | null
  min?: number
  max?: number
  onValueChange?: (v: number | null) => void
}) {
  const [value, setValue] = useState<number | null>(initial)
  return (
    <>
      <NumberInput
        aria-label="amount"
        value={value}
        min={min}
        max={max}
        onValueChange={(v) => { setValue(v); onValueChange?.(v) }}
      />
      <span data-testid="value">{String(value)}</span>
    </>
  )
}

const input = () => screen.getByRole('spinbutton', { name: 'amount' }) as HTMLInputElement

describe('NumberInput', () => {
  it('lets the user clear the field instead of snapping back (#325)', () => {
    render(<Harness initial={90} />)
    expect(input().value).toBe('90')

    fireEvent.change(input(), { target: { value: '' } })

    expect(input().value).toBe('')
  })

  it('accepts a new number typed from an empty field', () => {
    const onChange = vi.fn()
    render(<Harness initial={90} onValueChange={onChange} />)

    fireEvent.change(input(), { target: { value: '' } })
    fireEvent.change(input(), { target: { value: '12' } })

    expect(input().value).toBe('12')
    expect(onChange).toHaveBeenLastCalledWith(12)
  })

  it('commits null when the field is left empty', () => {
    const onChange = vi.fn()
    render(<Harness initial={90} onValueChange={onChange} />)

    fireEvent.change(input(), { target: { value: '' } })
    fireEvent.blur(input())

    expect(onChange).toHaveBeenLastCalledWith(null)
  })

  it('clamps to the allowed range on blur', () => {
    const onChange = vi.fn()
    render(<Harness initial={8} min={0} max={24} onValueChange={onChange} />)

    fireEvent.change(input(), { target: { value: '999' } })
    fireEvent.blur(input())

    expect(onChange).toHaveBeenLastCalledWith(24)
    expect(input().value).toBe('24')
  })

  it('adopts a new external value while unfocused', () => {
    const { rerender } = render(
      <NumberInput aria-label="amount" value={1} onValueChange={() => {}} />,
    )
    rerender(<NumberInput aria-label="amount" value={5} onValueChange={() => {}} />)
    expect(input().value).toBe('5')
  })
})
