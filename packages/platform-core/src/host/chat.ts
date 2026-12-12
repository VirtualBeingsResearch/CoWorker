/**
 * The chats of the rooms a host keeps, for the platform's `im` module.
 *
 * A host that keeps rooms — a desktop application, a CoWorker, a server with
 * a node of its own — reads what was said in a chat from the room itself, as
 * the account asking sees it, and says something in it as that account's
 * actor. `im-proto` keeps every word; the platform keeps none.
 *
 * An account speaks in a chat only on the node that is its platform, as it
 * opens and governs a Space only there (see `spaces.ts`).
 */
import { RoomError, type RoomMessage, type RoomService } from '@virtualbeings/im-proto/node'
import type { ActorContext } from '../account.js'
import type { AccountService } from '../auth/accounts.js'
import { PlatformError } from '../errors.js'
import type { ImMessage, ImModuleOptions } from '../im/module.js'
import type { SpaceNaming } from '../permission/model.js'

export interface ChatHost {
  /** The node's rooms. */
  rooms: () => RoomService
  /** The node whose rooms these are. */
  node_id: string
  /**
   * How the node names the accounts it is the platform of, when it does not
   * name them by their account ids (see SpaceNaming). Left out, an account
   * acts under its own id.
   */
  naming?: SpaceNaming
  /** The accounts of the host, for what a speaker is called. Left out, a speaker is called as the room calls it. */
  accounts?: Pick<AccountService, 'resolve'>
}

/** The name im-proto knows the account by on this node. */
const actorName = (host: ChatHost, actor: ActorContext): string =>
  host.naming?.actorOf(actor.account_id) ?? actor.account_id

/** The actor an account speaks as, or nobody: an account is an actor of the node that is its platform alone. */
const speakerOf = (host: ChatHost, actor: ActorContext): string | undefined =>
  actor.home_platform_node_id === host.node_id ? actorName(host, actor) : undefined

/**
 * One message of a room as the platform tells it. A speaker of this node that
 * is an account is that account — called by the id unless the node names its
 * accounts otherwise — and anybody else is named as the network names them,
 * `<actor>@<node>`, which is an address and nobody's account here.
 */
const messageOf = (message: RoomMessage, host: ChatHost): ImMessage => {
  const account =
    message.speaker_node_id === host.node_id
      ? (host.naming?.accountOf(message.speaker_actor) ?? message.speaker_actor)
      : undefined
  return {
    seq: message.seq,
    at: message.created_at,
    actor_id: account ?? `${message.speaker_actor}@${message.speaker_node_id}`,
    text: message.content,
    actor_name: message.speaker_name || message.speaker_actor,
    message_id: message.message_id,
    ...(message.recalled_at ? { recalled_at: message.recalled_at } : {}),
  }
}

/** What `im-proto` refused a message with, in the platform's own words — a room that is closed to words, slow, or moving says its own reason. Anything else is not ours to put words to. */
function unsaid(error: unknown): PlatformError {
  if (!(error instanceof RoomError)) throw error
  switch (error.code) {
    case 'unknown_local_actor':
    case 'forbidden':
    case 'not_room_member':
      return PlatformError.denied('im.send')
    case 'host_disabled':
      return new PlatformError('host_capability_unavailable', {
        details: { capability: 'im.send' },
      })
    case 'room_not_found':
    case 'room_deleted':
    case 'wrong_host':
    case 'room_migrated':
    case 'space_not_chat':
      return new PlatformError('not_found')
    case 'upstream_unreachable':
      return new PlatformError('upstream_unreachable')
    case 'invalid_params':
      return PlatformError.invalid('text', 'refused')
    default:
      return PlatformError.invalid('text', error.code)
  }
}

/** The `im` module's options for a host that keeps its rooms: what was said in a chat is read from the room, and what an account says is posted to it. */
export function chatOf(host: ChatHost): ImModuleOptions {
  return {
    history: async (_spaceId, roomId, { since_seq, limit, host_node_id }, actor) => {
      // As the account sees the chat: a member's own view of the room, which holds what that member may read.
      const view = host.rooms().peek(roomId, host_node_id, actorName(host, actor))
      if (!view) return { messages: [], latest_seq: null }
      // From where it is asked of, forward, at most `limit` of them; asked of a chat from
      // the start, it is the newest that are wanted, and the oldest a chat has to scroll back to.
      // What was taken back is not kept, and takes no place among the newest.
      const standing = view.messages.filter(({ recalled_at }) => !recalled_at)
      const after = since_seq === null ? standing : standing.filter(({ seq }) => seq > since_seq)
      const shown = since_seq === null ? after.slice(-limit) : after.slice(0, limit)
      return {
        messages: shown.map((message) => messageOf(message, host)),
        latest_seq: view.latest_seq,
      }
    },
    async send(_spaceId, roomId, actor, { host_node_id, text }) {
      const speaker = speakerOf(host, actor)
      if (speaker === undefined) throw PlatformError.denied('im.send')
      const named = await host.accounts?.resolve(actor.account_id).catch(() => undefined)
      let answer: Record<string, unknown>
      try {
        answer = await host.rooms().post({
          host_node_id,
          room_id: roomId,
          speaker_actor: speaker,
          speaker_name: named?.display_name || speaker,
          content: text,
          // Declared as the node's own clients declare a message: said by an agent, or by a person.
          extra: { auto_generated: actor.kind === 'agent' },
        })
      } catch (error) {
        throw unsaid(error)
      }
      // `im-proto` answers a refusal as data, and does not throw it; and a host that has not
      // answered yet — a room kept on another device that is silent — leaves the message waiting.
      const { status, error_code } = answer
      if (status === 'rejected')
        throw unsaid(new RoomError(typeof error_code === 'string' ? error_code : 'invalid_params'))
      if (status === 'pending') throw new PlatformError('upstream_unreachable')
      const kept = host
        .rooms()
        .peek(roomId, host_node_id, speaker)
        ?.messages.find(({ message_id }) => message_id === answer.message_id)
      if (kept) return messageOf(kept, host)
      return {
        seq: Number(answer.seq),
        at: String(answer.accepted_at),
        actor_id: actor.account_id,
        text,
        ...(typeof answer.message_id === 'string' ? { message_id: answer.message_id } : {}),
        ...(named ? { actor_name: named.display_name } : {}),
      }
    },
  }
}
