/**
 * One thing at a time, by name.
 *
 * What is done to one document — keeping what an editor wrote, deciding a
 * suggestion, patching blocks — must not interleave with itself. A lock is
 * taken for the document's name, held for as long as the work takes, and
 * whatever is asked for the same name waits its turn. Nothing waits forever
 * for what it holds itself: the lock is taken outside the transaction, never
 * inside one, and whoever holds it is given what it holds, to work on
 * directly instead of asking for it again.
 */
export class KeyedMutex {
  private readonly tails = new Map<string, Promise<void>>()

  /**
   * Runs `work` once everything asked for `key` before it has finished,
   * whether or not it succeeded, and gives `work` what it is that was waited for.
   */
  hold<T>(key: string, work: () => Promise<T>): Promise<T> {
    const before = this.tails.get(key) ?? Promise.resolve()
    const done = before.then(work, work)
    const tail = done.then(
      () => undefined,
      () => undefined,
    )
    this.tails.set(key, tail)
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key)
    })
    return done
  }
}
