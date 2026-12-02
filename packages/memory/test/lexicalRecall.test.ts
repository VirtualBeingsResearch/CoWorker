import { afterEach, describe, expect, it } from 'vitest'
import { MemoryEngine, NoopEmbedder, InMemoryMemoryStore } from '../src/index.js'

describe('lexical recall without an embedder', () => {
  const stores: InMemoryMemoryStore[] = []

  afterEach(async () => {
    while (stores.length > 0) await stores.pop()?.close()
  })

  it('keeps every ranked hit up to top_k and never returns unrelated memories', async () => {
    const store = new InMemoryMemoryStore()
    stores.push(store)
    const engine = new MemoryEngine({ store, embedder: new NoopEmbedder() })
    await engine.init()
    for (const content of [
      'The user likes hiking in the mountains on weekends',
      'A short note about coffee',
      'Completely unrelated text about taxes',
    ]) {
      await engine.write(content)
    }

    // No threshold is given: a small corpus must not hide partial matches.
    const hits = await engine.search({ query: 'mountains' })
    expect(hits.map((h) => h.content)).toEqual([
      'The user likes hiking in the mountains on weekends',
    ])
    const many = await engine.search({ query: 'coffee note', top_k: 3 })
    expect(many.map((h) => h.content)).toContain('A short note about coffee')
    expect(many.map((h) => h.content)).not.toContain('Completely unrelated text about taxes')
  })
})
