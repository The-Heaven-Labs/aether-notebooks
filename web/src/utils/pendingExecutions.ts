/**
 * Tracks the cell runs this client is waiting on. The caller registers an
 * execution id before sending the request, so a WebSocket result that arrives
 * before the HTTP response is still recognised as its own (and one that belongs
 * to a collaborator is not).
 */
export class PendingExecutions {
  private readonly byId = new Map<string, string>() // executionId -> cellId
  private readonly byCell = new Set<string>() // cells with a run in flight
  private readonly waiters = new Map<string, Array<() => void>>()

  start(executionId: string, cellId: string): void {
    this.byId.set(executionId, cellId)
    this.byCell.add(cellId)
  }

  /** True when this execution id (or, without one, this cell) is ours. */
  isOwn(executionId: string | undefined, cellId: string): boolean {
    if (executionId) return this.byId.get(executionId) === cellId
    return this.byCell.has(cellId)
  }

  has(cellId: string): boolean {
    return this.byCell.has(cellId)
  }

  /** Resolves when the matching run reports a result. */
  wait(executionId: string): Promise<void> {
    return new Promise((resolve) => {
      const list = this.waiters.get(executionId) ?? []
      list.push(resolve)
      this.waiters.set(executionId, list)
    })
  }

  finish(executionId: string | undefined, cellId: string): void {
    if (executionId) {
      this.byId.delete(executionId)
      const list = this.waiters.get(executionId)
      this.waiters.delete(executionId)
      list?.forEach((resolve) => resolve())
    }
    this.byCell.delete(cellId)
  }

  clear(): void {
    this.byId.clear()
    this.byCell.clear()
    this.waiters.forEach((list) => list.forEach((resolve) => resolve()))
    this.waiters.clear()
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
