import { describe, it, expect, vi } from 'vitest'
import { PendingExecutions, newExecutionId } from './pendingExecutions'

describe('PendingExecutions', () => {
  it('recognises its own execution id and ignores foreign ones', () => {
    const pending = new PendingExecutions()
    pending.start('exec-1', 'cell-1')

    expect(pending.isOwn('exec-1', 'cell-1')).toBe(true)
    expect(pending.isOwn('exec-2', 'cell-1')).toBe(false)
    expect(pending.isOwn(undefined, 'cell-1')).toBe(true) // marker without an id
    expect(pending.has('cell-1')).toBe(true)
  })

  it('stops recognising a run once it finishes', () => {
    const pending = new PendingExecutions()
    pending.start('exec-1', 'cell-1')
    pending.finish('exec-1', 'cell-1')

    expect(pending.isOwn('exec-1', 'cell-1')).toBe(false)
    expect(pending.has('cell-1')).toBe(false)
  })

  it('does not treat another cell as the same run', () => {
    const pending = new PendingExecutions()
    pending.start('exec-1', 'cell-1')
    expect(pending.isOwn('exec-1', 'cell-2')).toBe(false)
  })

  it('resolves awaiters when the run finishes', async () => {
    const pending = new PendingExecutions()
    pending.start('exec-1', 'cell-1')
    const done = pending.wait('exec-1')
    pending.finish('exec-1', 'cell-1')
    await expect(done).resolves.toBeUndefined()
  })

  it('clears state and releases every waiter', async () => {
    const pending = new PendingExecutions()
    pending.start('exec-1', 'cell-1')
    const done = pending.wait('exec-1')
    pending.clear()

    await expect(done).resolves.toBeUndefined()
    expect(pending.has('cell-1')).toBe(false)
  })

  it('generates a UUID v4-shaped id', () => {
    expect(newExecutionId()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
  })

  it('finish without an id clears every run recorded for the cell', () => {
    const pending = new PendingExecutions()
    pending.start('exec-1', 'cell-1')
    pending.finish(undefined, 'cell-1')

    expect(pending.has('cell-1')).toBe(false)
    expect(pending.isOwn('exec-1', 'cell-1')).toBe(false)
  })

  it('finishing one run keeps a sibling run on the same cell', () => {
    const pending = new PendingExecutions()
    pending.start('exec-1', 'cell-1')
    pending.start('exec-2', 'cell-1')
    pending.finish('exec-1', 'cell-1')

    expect(pending.has('cell-1')).toBe(true)
    expect(pending.isOwn('exec-2', 'cell-1')).toBe(true)
    expect(pending.isOwn('exec-1', 'cell-1')).toBe(false)
  })

  it('resolves immediately when waiting on a run that already finished', async () => {
    const pending = new PendingExecutions()
    pending.start('exec-1', 'cell-1')
    pending.finish('exec-1', 'cell-1')

    await expect(pending.wait('exec-1')).resolves.toBeUndefined()
  })

  it('releases every waiter when finishing without an id', async () => {
    const pending = new PendingExecutions()
    pending.start('exec-1', 'cell-1')
    pending.start('exec-2', 'cell-1')
    const first = pending.wait('exec-1')
    const second = pending.wait('exec-2')

    pending.finish(undefined, 'cell-1')

    await expect(Promise.all([first, second])).resolves.toEqual([undefined, undefined])
  })

  it('generates a v4-shaped id without crypto.randomUUID', () => {
    vi.stubGlobal('crypto', {})
    try {
      expect(newExecutionId()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
