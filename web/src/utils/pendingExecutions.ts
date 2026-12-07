/**
 * Tracks the cell runs this client is waiting on. The caller registers an
 * execution id before sending the request, so a WebSocket result that arrives
 * before the HTTP response is still recognised as its own (and one that belongs
 * to a collaborator is not).
 *
 * A cell may have more than one run recorded — a double-click, or "run all"
 * firing again — and each is keyed by its execution id. The cell entry
 * disappears only when its last run finishes.
 */
export class PendingExecutions {
  private readonly byCell = new Map<string, Set<string>>() // cellId -> execution ids
  private readonly waiters = new Map<string, Array<() => void>>()

  start(executionId: string, cellId: string): void {
    const ids = this.byCell.get(cellId) ?? new Set<string>()
    ids.add(executionId)
    this.byCell.set(cellId, ids)
  }

  /**
   * True when this execution id belongs to a run this client started, or — when
   * the server sends no id — when this cell has a run in flight. The fallback is
   * a compatibility trade-off: against such a server, a collaborator's id-less
   * result for the same cell is indistinguishable from ours.
   */
  isOwn(executionId: string | undefined, cellId: string): boolean {
    const ids = this.byCell.get(cellId)
    if (!ids) return false
    if (executionId) return ids.has(executionId)
    return true
  }

  has(cellId: string): boolean {
    const ids = this.byCell.get(cellId)
    return ids !== undefined && ids.size > 0
  }

  /**
   * Resolves when the matching run reports a result. It resolves immediately for
   * an id this client is not tracking — already finished, or never started — so a
   * caller waiting on a lost broadcast cannot hang.
   */
  wait(executionId: string): Promise<void> {
    if (!this.isTracked(executionId)) {
      return Promise.resolve()
    }
    return new Promise((resolve) => {
      const list = this.waiters.get(executionId) ?? []
      list.push(resolve)
      this.waiters.set(executionId, list)
    })
  }

  /**
   * Records that a run reported a result. With no execution id the message
   * cannot be attributed, so every run recorded for the cell is cleared — the
   * deliberate trade-off of supporting a server that sends no id.
   */
  finish(executionId: string | undefined, cellId: string): void {
    const ids = this.byCell.get(cellId)
    const finishing = executionId ? [executionId] : ids ? Array.from(ids) : []
    if (ids) {
      for (const id of finishing) ids.delete(id)
      if (ids.size === 0) this.byCell.delete(cellId)
    }
    for (const id of finishing) this.resolveWaiters(id)
  }

  clear(): void {
    this.byCell.clear()
    this.waiters.forEach((list) => list.forEach((resolve) => resolve()))
    this.waiters.clear()
  }

  private isTracked(executionId: string): boolean {
    for (const ids of this.byCell.values()) {
      if (ids.has(executionId)) return true
    }
    return false
  }

  private resolveWaiters(executionId: string): void {
    const list = this.waiters.get(executionId)
    this.waiters.delete(executionId)
    list?.forEach((resolve) => resolve())
  }
}

/**
 * A UUID v4 for `X-Aether-Execution-Id`. `crypto.randomUUID` needs a secure
 * context; fall back to a spec-shaped random value elsewhere (tests, plain-HTTP
 * development).
 */
export function newExecutionId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (char) => {
    const random = (Math.random() * 16) | 0
    const value = char === 'x' ? random : (random & 0x3) | 0x8
    return value.toString(16)
  })
}
