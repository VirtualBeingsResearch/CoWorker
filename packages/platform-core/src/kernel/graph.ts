/**
 * The references between objects.
 *
 * A link is one row: the object that refers, the object referred to, and the
 * relation between them. It names no host, so it outlives a Space that moves
 * to another one. A link is recorded once however many times it is made: a
 * document that mentions the same work item in ten places has one link to it,
 * with the first words it was said in.
 *
 * Two of the relations are one relation seen from each side, `blocks` and
 * `blocked_by`. The one the writer named is kept, and it is read as what it
 * is from the side of the object asked about.
 */
import { PlatformError } from '../errors.js'
import { newLinkId } from '../ids.js'
import {
  LINK_RELATIONS,
  MIRROR_RELATION,
  type LinkRelation,
  type ObjectLink,
} from '../storage/kernel.js'
import type { PlatformRepositories } from '../storage/store.js'
import { formatCanonicalUri, parseCanonicalUri } from '../uri.js'

const SNIPPET_MAX = 280
const BY_BYTES = (left: string, right: string) =>
  Buffer.compare(Buffer.from(left), Buffer.from(right))

export interface LinkInput {
  space_id: string
  source_uri: string
  target_uri: string
  relation: LinkRelation
  /** The words around the reference, for a list of backlinks. */
  context_snippet?: string | null
  created_by: string
}

export interface GraphEdge {
  link_id: string
  /** `out` when the object is the one that refers, `in` when it is referred to. */
  direction: 'out' | 'in'
  /** The relation as it is seen from the object asked about. */
  relation: LinkRelation
  /** The object on the other end of the link, canonical and without an anchor. */
  other_uri: string
  context_snippet: string | null
  created_by: string
  created_at: string
}

/** The canonical object URIs a text names, each once, in the order it names them. */
export function mentionedObjectUris(text: string): string[] {
  const found: string[] = []
  for (const match of text.matchAll(
    /obj:(?:im|doc|work|drive):[a-z0-9][a-z0-9_-]{0,47}:[A-Za-z0-9][A-Za-z0-9_-]{0,63}(?:#(?:msg_\d{1,15}|blk_[A-Za-z0-9_-]{1,40}))?/g,
  )) {
    const uri = parseCanonicalUri(match[0])
    // Only what the whole grammar accepts is a reference: a longer id is an id of something else.
    if (!uri || uri.kind !== 'object') continue
    const canonical = formatCanonicalUri(uri)
    if (!found.includes(canonical)) found.push(canonical)
  }
  return found
}

/** A work item's short key in a Space, with or without its `#`: `CORE-108`. It is resolved in the Space it is written in. */
const WORK_KEY = /(?<![A-Za-z0-9_#-])#?([A-Z][A-Z0-9]{0,15}-\d{1,7})(?![A-Za-z0-9_-])/g

/** The short keys of work items a text names, each once, in the order it names them. */
export function mentionedWorkKeys(text: string): string[] {
  const found: string[] = []
  for (const match of text.matchAll(WORK_KEY)) {
    const key = match[1]!
    if (!found.includes(key)) found.push(key)
  }
  return found
}

/** What a text says about the objects of its Space. */
export interface ReferenceIndex {
  space_id: string
  /** The object the text is part of. */
  source_uri: string
  text: string
  relation: LinkRelation
  created_by: string
}

/**
 * Records, as links, what the texts of the platform name.
 *
 * A reference is a canonical URI or a work item's short key. Whether what it
 * names is there is decided here and not by the writer: a key that is no
 * item's, and a URI that is of another Space, are passed over, and the text
 * is still written.
 */
export class ReferenceIndexer {
  constructor(
    private readonly graph: Pick<ObjectGraphService, 'link'>,
    /** The canonical URI of the work item a Space knows by a short key, or `null` when it has none. */
    private readonly itemOfKey: (spaceId: string, key: string) => Promise<string | null>,
  ) {}

  /** Makes a link from `source_uri` to each object the text names. Resolves how many links that made. */
  async index(input: ReferenceIndex): Promise<number> {
    // Each object named, by what named it in the text: the words kept with the link are those around that.
    const named = new Map<string, string>()
    for (const uri of mentionedObjectUris(input.text)) named.set(uri, uri)
    for (const key of mentionedWorkKeys(input.text)) {
      const uri = await this.itemOfKey(input.space_id, key)
      // A key is found as it was written, with its `#` or without.
      if (uri && !named.has(uri)) named.set(uri, input.text.includes(`#${key}`) ? `#${key}` : key)
    }
    let made = 0
    for (const [target, said] of named) {
      // An object does not refer to itself, and what is not this Space's object is not linked.
      if (target === input.source_uri) continue
      try {
        const link = await this.graph.link({
          space_id: input.space_id,
          source_uri: input.source_uri,
          target_uri: target,
          relation: input.relation,
          context_snippet: snippet(excerpt(input.text, said)),
          created_by: input.created_by,
        })
        if (link.created) made += 1
      } catch (error) {
        if (!(error instanceof PlatformError)) throw error
      }
    }
    return made
  }
}

/** The words around the first place a text names something, for a list of backlinks. */
const excerpt = (text: string, named: string): string => {
  const at = text.indexOf(named)
  if (at < 0) return ''
  const from = Math.max(0, at - 80)
  const to = Math.min(text.length, at + named.length + 80)
  return text.slice(from, to)
}

export class ObjectGraphService {
  constructor(
    private readonly repos: Pick<PlatformRepositories, 'links'>,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Records the link. Both objects have to be of the Space the link is in. */
  async link(input: LinkInput): Promise<{ created: boolean; link_id: string }> {
    const source = this.objectOf(input.space_id, input.source_uri, 'source_uri')
    const target = this.objectOf(input.space_id, input.target_uri, 'target_uri')
    if (source === target) throw PlatformError.invalid('target_uri', 'is_the_source')
    return this.repos.links.put({
      link_id: newLinkId(),
      space_id: input.space_id,
      source_uri: source,
      target_uri: target,
      relation_type: input.relation,
      context_snippet: snippet(input.context_snippet),
      created_by: input.created_by,
      created_at: this.now().toISOString(),
    })
  }

  unlink(spaceId: string, linkId: string): Promise<boolean> {
    return this.repos.links.delete(spaceId, linkId)
  }

  /** Removes every link that goes out of an object or leads to it, as it is deleted. */
  remove(spaceId: string, uri: string): Promise<number> {
    return this.repos.links.deleteObject(spaceId, this.objectOf(spaceId, uri, 'uri'))
  }

  /**
   * What an object refers to and what refers to it, oldest first. With
   * `canSee`, a link to an object the account may not see is left out, and so
   * is the fact that it is there.
   */
  async graph(
    spaceId: string,
    uri: string,
    canSee?: (otherUri: string) => Promise<boolean>,
  ): Promise<GraphEdge[]> {
    const object = this.objectOf(spaceId, uri, 'uri')
    const [outgoing, incoming] = await Promise.all([
      this.repos.links.listFrom(spaceId, object),
      this.repos.links.listTo(spaceId, object),
    ])
    const edge =
      (direction: GraphEdge['direction']) =>
      (link: ObjectLink): GraphEdge => ({
        link_id: link.link_id,
        direction,
        // A relation with another side is read as that side from here.
        relation:
          direction === 'in'
            ? (MIRROR_RELATION[link.relation_type] ?? link.relation_type)
            : link.relation_type,
        other_uri: direction === 'out' ? link.target_uri : link.source_uri,
        context_snippet: link.context_snippet,
        created_by: link.created_by,
        created_at: link.created_at,
      })
    const edges = [...incoming.map(edge('in')), ...outgoing.map(edge('out'))].sort((left, right) =>
      BY_BYTES(`${left.created_at}${left.link_id}`, `${right.created_at}${right.link_id}`),
    )
    if (!canSee) return edges
    // An object is asked about once, however many links lead to it.
    const seen = new Map<string, Promise<boolean>>()
    const visible = await Promise.all(
      edges.map((edge) => {
        let known = seen.get(edge.other_uri)
        if (!known) seen.set(edge.other_uri, (known = canSee(edge.other_uri).catch(() => false)))
        return known
      }),
    )
    return edges.filter((_, at) => visible[at])
  }

  /** Whether a relation is one the graph knows. */
  isRelation(relation: string): relation is LinkRelation {
    return (LINK_RELATIONS as readonly string[]).includes(relation)
  }

  /** The canonical object a URI names, checked to be of the Space. */
  private objectOf(spaceId: string, uri: string, parameter: string): string {
    const parsed = parseCanonicalUri(uri)
    if (!parsed || parsed.kind !== 'object')
      throw PlatformError.invalid(parameter, 'not_an_object_uri')
    if (parsed.space_id !== spaceId) throw PlatformError.invalid(parameter, 'not_in_this_space')
    return formatCanonicalUri(parsed)
  }
}

const snippet = (text: string | null | undefined): string | null => {
  if (!text) return null
  const flat = text.replaceAll(/\s+/gu, ' ').trim()
  return flat.length > SNIPPET_MAX ? `${flat.slice(0, SNIPPET_MAX)}…` : flat
}
