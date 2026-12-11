/**
 * Search over everything a Space holds, answered for one account.
 *
 * The index is asked first, and only for candidates: it knows nothing of who
 * may see what. Every candidate is then put to the decision a request to read
 * it would get, and one the account may not see is left out. It is left out
 * of the count as well: a search says nothing about an object the account may
 * not see, not even how many there are.
 */
import type { ActorContext } from '../account.js'
import type { SearchHit } from '../storage/search.js'
import type { SearchIndex } from '../storage/search.js'
import { tokenize } from '../tokenizer.js'
import type { PlatformModule } from '../uri.js'
import { spaceIdOf } from '../uri.js'
import { PlatformError } from '../errors.js'
import type { ObjectAccess } from './modules.js'

export interface SearchRequest {
  space_id: string
  q: string
  modules?: readonly PlatformModule[]
  limit?: number
  /** Star the last word, so a word still being typed finds what completes it. */
  prefix_last?: boolean
}

export interface SearchAnswer {
  hits: SearchHit[]
  /** How many of the answers the account may see. The rest were never answers. */
  total: number
}

const DEFAULT_LIMIT = 50
const MAX_LIMIT = 200
const QUERY_MAX = 500
/** How many candidates are asked for per answer shown: some of them will be left out. */
const CANDIDATES_PER_ANSWER = 4

export class SearchService {
  constructor(
    private readonly index: Pick<SearchIndex, 'search'>,
    private readonly access: ObjectAccess,
  ) {}

  async search(actor: ActorContext, request: SearchRequest): Promise<SearchAnswer> {
    if (spaceIdOf(`space:${request.space_id}`) === null)
      throw PlatformError.invalid('space_id', 'not_a_space_id')
    if (typeof request.q !== 'string') throw PlatformError.invalid('q', 'not_text')
    if (request.q.length > QUERY_MAX) throw PlatformError.invalid('q', 'too_long')
    const asked = request.limit ?? DEFAULT_LIMIT
    if (!Number.isSafeInteger(asked) || asked < 1)
      throw PlatformError.invalid('limit', 'not_a_number')
    const limit = Math.min(asked, MAX_LIMIT)
    const candidates = await this.index.search({
      space_id: request.space_id,
      tokens: tokenize(request.q),
      ...(request.modules ? { modules: request.modules } : {}),
      terms: { prefixLast: request.prefix_last === true },
      limit: limit * CANDIDATES_PER_ANSWER,
    })
    // The second pass, object by object. A question that cannot be answered is a no.
    const may = await Promise.all(
      candidates.map((hit) => this.access.can(actor, hit.object_uri, 'view').catch(() => false)),
    )
    const hits = candidates.filter((_, at) => may[at]).slice(0, limit)
    return { hits, total: hits.length }
  }
}
