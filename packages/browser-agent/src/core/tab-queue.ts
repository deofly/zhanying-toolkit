import { setTimeout as delay } from 'node:timers/promises'
import { AgentError } from '../contracts'

/** FIFO ownership lasts until the active operation unwinds, even after cancellation. */
export class TabQueue {
  private readonly controller = new AbortController()
  private tail: Promise<void> = Promise.resolve()
  private lastFinished = -Infinity
  constructor(readonly intervalMs: number) {
    if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0 || intervalMs > 2147483647) {
      throw new AgentError('INTERVAL_REQUIRED')
    }
  }
  run<T>(action: (signal: AbortSignal) => Promise<T>, parent?: AbortSignal, intervalMs?: number): Promise<T> {
    const signal = parent ? AbortSignal.any([this.controller.signal, parent]) : this.controller.signal
    const task = this.tail.then(async () => {
      signal.throwIfAborted()
      const wait = this.lastFinished + Math.max(this.intervalMs, intervalMs ?? this.intervalMs) - performance.now()
      if (wait > 0) await delay(Math.ceil(wait), undefined, { signal })
      signal.throwIfAborted()
      try {
        const result = await action(signal)
        signal.throwIfAborted()
        return result
      } finally { this.lastFinished = performance.now() }
    })
    this.tail = task.then(() => {}, () => {})
    return new Promise<T>((resolve, reject) => {
      const cancel = () => reject(signal.reason)
      if (signal.aborted) cancel()
      else signal.addEventListener('abort', cancel, { once: true })
      task.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel))
    })
  }
  async stop() {
    this.controller.abort(new AgentError('SESSION_CLOSED'))
    await this.tail
  }
}
