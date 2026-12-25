import type { Dispose, EventToken, PluginLogger } from '@coworker/plugin-sdk'

interface EventListenerEntry {
  readonly id: number
  readonly pluginId: string
  readonly listener: (payload: unknown) => unknown
}

export class PluginEventBus {
  private readonly listeners = new Map<string, EventListenerEntry[]>()
  private nextId = 1

  constructor(private readonly logger: PluginLogger) {}

  on<TPayload, TResult>(
    pluginId: string,
    token: EventToken<TPayload, TResult>,
    listener: (payload: TPayload) => TResult | Promise<TResult>,
  ): Dispose {
    const entry: EventListenerEntry = {
      id: this.nextId++,
      pluginId,
      listener: listener as (payload: unknown) => unknown,
    }
    const list = this.listeners.get(token.id) ?? []
    list.push(entry)
    this.listeners.set(token.id, list)

    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      const current = this.listeners.get(token.id)
      if (!current) return
      const idx = current.findIndex((item) => item.id === entry.id)
      if (idx >= 0) current.splice(idx, 1)
      if (current.length === 0) this.listeners.delete(token.id)
    }
  }

  emit<TPayload>(token: EventToken<TPayload, void>, payload: TPayload): void {
    const current = [...(this.listeners.get(token.id) ?? [])]
    for (const entry of current) {
      try {
        const result = entry.listener(payload)
        if (result && typeof (result as Promise<unknown>).then === 'function') {
          void (result as Promise<unknown>).catch((error) => {
            this.logger.warn(
              `Event "${token.id}" async listener in plugin "${entry.pluginId}" failed:`,
              error,
            )
          })
        }
      } catch (error) {
        this.logger.warn(
          `Event "${token.id}" listener in plugin "${entry.pluginId}" failed:`,
          error,
        )
      }
    }
  }

  async emitAsync<TPayload>(token: EventToken<TPayload, void>, payload: TPayload): Promise<void> {
    const current = [...(this.listeners.get(token.id) ?? [])]
    await Promise.all(
      current.map(async (entry) => {
        try {
          await entry.listener(payload)
        } catch (error) {
          this.logger.warn(
            `Event "${token.id}" async listener in plugin "${entry.pluginId}" failed:`,
            error,
          )
        }
      }),
    )
  }

  async bailAsync<TPayload, TResult>(
    token: EventToken<TPayload, TResult | undefined>,
    payload: TPayload,
  ): Promise<TResult | undefined> {
    const current = [...(this.listeners.get(token.id) ?? [])]
    for (const entry of current) {
      try {
        const result = (await entry.listener(payload)) as TResult | undefined
        if (result !== undefined) {
          return result
        }
      } catch (error) {
        this.logger.warn(
          `Bail event "${token.id}" listener in plugin "${entry.pluginId}" failed:`,
          error,
        )
      }
    }
    return undefined
  }
}
