import { describe, expect, it } from 'vitest'
import { isNormalized, normalizeVector, OpenAICompatEmbedder, vectorNorm } from '../src/index.js'

describe('vector helpers', () => {
  it('measures Euclidean length and normalizes to a unit vector', () => {
    expect(vectorNorm([3, 4])).toBe(5)
    expect(normalizeVector([3, 4])).toEqual([0.6, 0.8])
    expect(vectorNorm(normalizeVector([0, 2, 0, 0]))).toBeCloseTo(1, 12)
    expect(isNormalized([0.6, 0.8])).toBe(true)
  })

  it('leaves a zero vector unchanged instead of producing NaN', () => {
    expect(normalizeVector([0, 0, 0])).toEqual([0, 0, 0])
    expect(isNormalized([0, 0, 0])).toBe(false)
    expect(normalizeVector([])).toEqual([])
    expect(vectorNorm([])).toBe(0)
  })

  it('accepts a small numeric tolerance and rejects short or long vectors', () => {
    expect(isNormalized([0.6, 0.8])).toBe(true)
    expect(isNormalized([0.6005, 0.7996])).toBe(true)
    expect(isNormalized([2, 0])).toBe(false)
    expect(isNormalized([0.6, 0.8], 1e-12)).toBe(true)
    expect(isNormalized([0.6005, 0.7996], 1e-12)).toBe(false)
  })
})

describe('OpenAICompatEmbedder', () => {
  it('normalizes every non-null embedding before returning it', async () => {
    const fakeFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          data: [
            { index: 1, embedding: [0, 5] },
            { index: 0, embedding: [3, 4] },
          ],
        }),
        { status: 200 },
      )
    const embedder = new OpenAICompatEmbedder({
      baseUrl: 'http://embed.test/v1',
      model: 'demo',
      fetchImpl: fakeFetch,
    })
    const vectors = await embedder.embedBatch(['first', 'second'])
    expect(vectors).toEqual([
      [0.6, 0.8],
      [0, 1],
    ])
    expect(vectors.every((vector) => vector !== null && isNormalized(vector))).toBe(true)
  })

  it('keeps a missing embedding null', async () => {
    const fakeFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ data: [] }), { status: 200 })
    const embedder = new OpenAICompatEmbedder({
      baseUrl: 'http://embed.test/v1',
      model: 'demo',
      fetchImpl: fakeFetch,
    })
    await expect(embedder.embed('anything')).resolves.toBeNull()
  })
})
