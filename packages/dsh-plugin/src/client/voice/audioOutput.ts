export class VoiceAudioOutput {
  private readonly elements = new Set<HTMLAudioElement>()
  private operation: Promise<void> = Promise.resolve()
  private deviceId = ''
  private switching = false
  private closed = false

  constructor(private readonly failed: () => void) {}

  attach(element: HTMLAudioElement) {
    if (this.closed) return () => undefined
    this.elements.add(element)
    // The untouched default route can play immediately. A new element must
    // stay silent until a custom route, including a pending choice, is known.
    if (!this.deviceId && !this.switching) return () => this.elements.delete(element)
    element.muted = true
    void this.enqueue(async () => {
      if (this.closed || !this.elements.has(element)) return
      try {
        if (this.deviceId) await element.setSinkId(this.deviceId)
        if (!this.closed && this.elements.has(element)) element.muted = false
      } catch {
        if (!this.closed && this.elements.has(element)) this.failed()
      }
    })
    return () => this.elements.delete(element)
  }

  select(deviceId: string): Promise<boolean> {
    return this.enqueue(async () => {
      if (this.closed) return false
      this.switching = true
      const previous = this.deviceId
      const outputs = [...this.elements]
      // Validate the sink even while the room is empty.
      if (!outputs.length) outputs.push(document.createElement('audio'))
      const mutedBefore = outputs.map((audio) => audio.muted)
      for (const audio of outputs) audio.muted = true
      try {
        const results = await Promise.allSettled(
          outputs.map(async (audio) => audio.setSinkId(deviceId)),
        )
        if (this.closed) return false
        if (results.some((result) => result.status === 'rejected')) {
          await Promise.allSettled(
            outputs.map(async (audio, index) => {
              if (results[index]?.status === 'fulfilled') await audio.setSinkId(previous)
              if (!this.closed && this.elements.has(audio)) audio.muted = !!mutedBefore[index]
            }),
          )
          return false
        }
        this.deviceId = deviceId
        for (const audio of outputs) if (this.elements.has(audio)) audio.muted = false
        return true
      } finally {
        this.switching = false
      }
    })
  }

  close() {
    this.closed = true
    for (const element of this.elements) element.muted = true
    this.elements.clear()
  }

  private enqueue<T>(next: () => Promise<T>): Promise<T> {
    const operation = this.operation.then(next)
    this.operation = operation.then(
      () => undefined,
      () => undefined,
    )
    return operation
  }
}
