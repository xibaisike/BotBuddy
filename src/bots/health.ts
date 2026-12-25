/** The Bots module's health entries: each one reports its state, its skipped reasons and the last problem it saw. */
import type { HealthEntry } from '../infra/health.ts'
import type { Health } from '../sources/host.ts'

/**
 * A Bots health entry that remembers the last problem reported to it: an entry whose current cycle reports none still names
 * what last went wrong, so a problem is never lost by the next clean cycle.
 */
export class BotsHealthEntry implements HealthEntry {
  private lastProblem?: string
  constructor(private readonly entry: HealthEntry) {}
  get(): Health | undefined { return this.entry.get() }
  /** Records `health`; an `error` detail becomes the last problem, and any other state names it after its own detail. */
  set(health: Health): void {
    if (health.state === 'error') {
      this.lastProblem = health.detail
      this.entry.set(health)
      return
    }
    const problem = this.lastProblem
    const detail = problem && !health.detail.includes(problem) ? `${health.detail}; last problem: ${problem}` : health.detail
    this.entry.set({ ...health, detail })
  }
  release(): void { this.entry.release() }
}
