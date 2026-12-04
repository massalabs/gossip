/**
 * Message Reception Service
 *
 * Handles fetching encrypted messages from the protocol and decrypting them.
 * This service works both in host app contexts and SDK/automation context.
 */

import {
  type Message,
  MessageDirection,
  MessageStatus,
  MessageType,
  MESSAGE_ID_SIZE,
} from '../db/index.js';
import { type MessageRow } from '../db/index.js';
import { decodeUserId } from '../utils/userId.js';
import {
  IMessageProtocol,
  EncryptedMessage,
  type SendOutcome,
  type TransportConnectivity,
} from '../api/messageProtocol/index.js';
import { SessionStatus } from '../wasm/bindings.js';
import { SessionModule } from '../wasm/index.js';
import {
  serializeKeepAliveMessage,
  deserializeMessage,
  isGroupMessage,
} from '../utils/messageSerialization.js';
import * as schema from '../db/schema/index.js';
import { encodeToBase64, decodeFromBase64 } from '../utils/base64.js';
import { Result } from '../utils/type.js';
import {
  sessionStatusToString,
  SessionMessageTooLargeError,
} from '../wasm/session.js';
import { Logger, isLogEnabled } from '../utils/logs.js';
import { SdkConfig, defaultSdkConfig } from '../config/sdk.js';
import { NETWORK_RETENTION_MS } from '../config/protocol.js';
import { SdkEventEmitter, SdkEventType } from '../core/SdkEventEmitter.js';
import { Queries } from '../db/queries/index.js';
import { QueueManager } from '../utils/queue.js';
import { and, eq, sql } from 'drizzle-orm';
import { GossipSqliteTx } from '../db/sqlite.js';
import { POST_MESSAGE_TYPES } from '../utils/message.js';
import { isSeekerConflict } from '../api/errors.js';
import { sendTracked } from '../api/messageProtocol/composite.js';
import type { SeekerConflictHandler } from './seekerConflicts.js';
import { debugLogEnabled, dlog } from '../utils/debugLog.js';
import { errFields, hex, shortId, since } from '../utils/debugFields.js';

/** Options for the simplified sendText method */
export interface SendTextOptions {
  /** Reply to an existing message */
  replyTo?: { originalMsgId: Uint8Array };
  /** Arbitrary metadata to attach */
  metadata?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// JSON serialization helpers for message fields stored as text in SQLite
// ---------------------------------------------------------------------------

/** Serialize replyTo to JSON string for SQLite storage.
 *  Uint8Array fields are base64-encoded. */
function serializeReplyTo(
  replyTo: { originalMsgId: Uint8Array } | undefined
): string | null {
  if (!replyTo) return null;
  return JSON.stringify({
    originalMsgId: encodeToBase64(replyTo.originalMsgId),
  });
}

/** Deserialize replyTo from JSON string. */
function deserializeReplyTo(
  json: string | null
): { originalMsgId: Uint8Array } | undefined {
  if (!json) return undefined;
  const parsed = JSON.parse(json);
  return {
    originalMsgId: decodeFromBase64(parsed.originalMsgId),
  };
}

/** Serialize forwardOf to JSON string for SQLite storage. */
function serializeForwardOf(
  forwardOf:
    | { originalContent?: string; originalContactId?: Uint8Array }
    | undefined
): string | null {
  if (!forwardOf) return null;
  return JSON.stringify({
    originalContent: forwardOf.originalContent,
    originalContactId: forwardOf.originalContactId
      ? encodeToBase64(forwardOf.originalContactId)
      : undefined,
  });
}

/** Deserialize forwardOf from JSON string. */
function deserializeForwardOf(
  json: string | null
): { originalContent?: string; originalContactId?: Uint8Array } | undefined {
  if (!json) return undefined;
  const parsed = JSON.parse(json);
  return {
    originalContent: parsed.originalContent ?? undefined,
    originalContactId: parsed.originalContactId
      ? decodeFromBase64(parsed.originalContactId)
      : undefined,
  };
}

/** Serialize deleteOf to JSON string for SQLite storage. */
function serializeDeleteOf(
  deleteOf: { originalMsgId: Uint8Array } | undefined
): string | null {
  if (!deleteOf) return null;
  return JSON.stringify({
    originalMsgId: encodeToBase64(deleteOf.originalMsgId),
  });
}

/** Deserialize deleteOf from JSON string. */
function deserializeDeleteOf(
  json: string | null
): { originalMsgId: Uint8Array } | undefined {
  if (!json) return undefined;
  const parsed = JSON.parse(json);
  return {
    originalMsgId: decodeFromBase64(parsed.originalMsgId),
  };
}

function serializeEditOf(
  editOf: { originalMsgId: Uint8Array } | undefined
): string | null {
  if (!editOf) return null;
  return JSON.stringify({
    originalMsgId: encodeToBase64(editOf.originalMsgId),
  });
}

function deserializeEditOf(
  json: string | null
): { originalMsgId: Uint8Array } | undefined {
  if (!json) return undefined;
  const parsed = JSON.parse(json);
  return {
    originalMsgId: decodeFromBase64(parsed.originalMsgId),
  };
}

function serializeReactionOf(
  reactionOf: { originalMsgId: Uint8Array } | undefined
): string | null {
  if (!reactionOf) return null;
  return JSON.stringify({
    originalMsgId: encodeToBase64(reactionOf.originalMsgId),
  });
}

function deserializeReactionOf(
  json: string | null
): { originalMsgId: Uint8Array } | undefined {
  if (!json) return undefined;
  const parsed = JSON.parse(json);
  return {
    originalMsgId: decodeFromBase64(parsed.originalMsgId),
  };
}

/** Serialize metadata to JSON string. */
function serializeMetadata(
  metadata: Record<string, unknown> | undefined
): string | null {
  if (!metadata) return null;
  return JSON.stringify(metadata);
}

/** Deserialize metadata from JSON string. */
function deserializeMetadata(
  json: string | null
): Record<string, unknown> | undefined {
  if (!json) return undefined;
  return JSON.parse(json);
}

/** Convert a SQLite row from the messages table to a Message object. */
export function rowToMessage(row: MessageRow): Message {
  return {
    id: row.id,
    messageId: row.messageId ?? undefined,
    ownerUserId: row.ownerUserId,
    contactUserId: row.contactUserId,
    content: row.content,
    serializedContent: row.serializedContent ?? undefined,
    type: row.type as MessageType,
    direction: row.direction as MessageDirection,
    status: row.status as MessageStatus,
    timestamp: row.timestamp,
    metadata: deserializeMetadata(row.metadata),
    seeker: row.seeker ?? undefined,
    replyTo: deserializeReplyTo(row.replyTo),
    forwardOf: deserializeForwardOf(row.forwardOf),
    deleteOf: deserializeDeleteOf(row.deleteOf ?? null),
    editOf: deserializeEditOf(row.editOf ?? null),
    reactionOf: deserializeReactionOf(row.reactionOf ?? null),
    encryptedMessage: row.encryptedMessage ?? undefined,
    whenToSend: row.whenToSend ?? undefined,
  };
}

export interface MessageResult {
  success: boolean;
  newMessagesCount: number;
  error?: string;
}

export interface SendMessageResult {
  success: boolean;
  message?: Message;
  error?: string;
}

/**
 * An incoming message read this long after its sender dated it is marked
 * `delayed` in its metadata: it travelled by store-and-forward (a mesh, a
 * bridge) or sat on a node while we were offline.
 */
const DELAYED_MESSAGE_MS = 10 * 60 * 1000;

/**
 * Clock skew tolerated before a sender's date is treated as ahead of ours.
 * Beyond it, or when the session flags the message stale (dated before the
 * previous one, or past the age window), the message is placed at the time
 * we read it: otherwise the sender's clock alone would decide where it lands
 * in the conversation, anywhere in the past or pinned below later messages.
 */
const FUTURE_DATED_MESSAGE_MS = 60 * 1000;

/**
 * Where an incoming message sits in the conversation, and whether to mark it
 * delayed. `now` is when we read it.
 */
export function placeIncomingMessage(
  sentAt: Date,
  stale: boolean,
  now: number
): { timestamp: Date; delayed: boolean; untrustedSentAt: boolean } {
  const untrustedSentAt =
    stale || sentAt.getTime() > now + FUTURE_DATED_MESSAGE_MS;
  return {
    timestamp: untrustedSentAt ? new Date(now) : sentAt,
    delayed: untrustedSentAt || now - sentAt.getTime() > DELAYED_MESSAGE_MS,
    untrustedSentAt,
  };
}

/**
 * The error of a send in the earlier one-to-one format (§2.1): conversations
 * are groups, and nothing of that format is sent any more.
 */
export const LEGACY_FORMAT_NOT_SENT =
  'The one-to-one format is no longer sent: conversations are groups';

const sleep = (ms: number) => new Promise(res => setTimeout(res, ms));

/**
 * How long a pushed message waits for its seeker to come up: the sessions'
 * maximum message age, past which nobody could still send it.
 */
const PUSHED_MESSAGE_TTL_MS = NETWORK_RETENTION_MS;

const logger = new Logger('MessageService');
export class MessageService {
  private messageProtocol: IMessageProtocol;
  private session: SessionModule;
  private eventEmitter: SdkEventEmitter;
  private config: SdkConfig;
  private queueManager?: QueueManager;
  private processingContacts = new Set<string>();
  /** The fetch running now, if any. */
  private fetching: Promise<MessageResult> | null = null;
  /** The fetch queued to start once the running one ends (one at most). */
  private fetchAgain: Promise<MessageResult> | null = null;
  /** The read seekers last given to the wanted-seekers updater, base64. */
  private lastWanted = new Set<string>();
  /**
   * Gives the transports that wait on seekers (a mesh node's wanted list)
   * the seekers read now, without waiting for the fetch to end.
   */
  private wantedSeekersUpdater: ((seekers: Uint8Array[]) => void) | null = null;
  private queries: Queries;
  /**
   * Message ids currently being sent via `sendMessageFastPath`. The row is
   * WAITING_SESSION in the DB while the fast path runs INSERT + encrypt +
   * POST in parallel. Without this guard, a concurrent `stateUpdate` could
   * pick up the same WAITING_SESSION row via `processSendQueueForContact`
   * and send a duplicate.
   */
  private inFlightFastPath = new Set<number>();
  /**
   * Force-fire the SDK's pending session-blob persist. Wired by
   * `GossipSdk.openSession` via `setPersistFlusher`. Used by the send
   * hot path to run persist in parallel with the network write so the
   * PQ counter is durable on disk before the relay confirms receipt
   * (otherwise a crash between encrypt and the next debounced flush
   * would leak an advanced in-RAM counter, leading to a re-used
   * counter on the next send → peer collision).
   *
   * No-op (`async () => {}`) until the SDK calls the setter, which
   * keeps unit tests of MessageService that don't bring up the full
   * SDK working without extra plumbing.
   */
  private persistFlusher: () => Promise<void> = async () => {};

  /**
   * Receives the group plaintexts of the session messages of the group type:
   * the sender's 32-byte user ID and the plaintext. Set by
   * `GossipSdk.openSession`.
   */
  private groupPlaintextHandler:
    | ((from: Uint8Array, plaintext: Uint8Array) => Promise<void>)
    | null = null;

  setGroupPlaintextHandler(
    handler: ((from: Uint8Array, plaintext: Uint8Array) => Promise<void>) | null
  ): void {
    this.groupPlaintextHandler = handler;
  }

  setPersistFlusher(flusher: () => Promise<void>): void {
    this.persistFlusher = flusher;
  }

  /** Renews a session whose seekers the server already holds (409). */
  private seekerConflicts?: SeekerConflictHandler;

  /** See `wantedSeekersUpdater`. */
  setWantedSeekersUpdater(
    updater: ((seekers: Uint8Array[]) => void) | null
  ): void {
    this.wantedSeekersUpdater = updater;
  }

  /**
   * Tells the transports that wait on seekers the ones read now: called when
   * they change outside a fetch (a session created or renewed, a login).
   */
  announceWantedSeekers(): void {
    if (!this.session || !this.wantedSeekersUpdater) return;
    const seekers = this.session.getMessageBoardReadKeys();
    // A mesh node pushes only what it stores after a seeker is wanted: a blob
    // it took before (the account was locked, the seeker not predicted yet,
    // a relay) is only found by asking it. A new seeker is read at once.
    if (this.giveWanted(seekers) && this.messageProtocol.isMeshEnabled?.()) {
      void this.fetchMessages().catch(() => undefined);
    }
  }

  /**
   * Gives `seekers` to the wanted-seekers updater; returns whether one of
   * them was not given before.
   */
  private giveWanted(seekers: Uint8Array[]): boolean {
    const keys = new Set(seekers.map(s => encodeToBase64(s)));
    const added = [...keys].some(k => !this.lastWanted.has(k));
    this.lastWanted = keys;
    if (debugLogEnabled()) {
      dlog('sdk', 'mesh.wanted.updated', {
        count: keys.size,
        added,
        updater: this.wantedSeekersUpdater !== null,
      });
    }
    this.wantedSeekersUpdater?.(seekers);
    return added;
  }
  setSeekerConflictHandler(handler: SeekerConflictHandler): void {
    this.seekerConflicts = handler;
  }

  /**
   * A message refused because the server holds another value at its seeker.
   * Resolves `true` when the session was renewed: the peer's queue now waits
   * for the new session (and the caller stops sending to it on the old
   * one). Otherwise the message failed for good: it is never retried.
   */
  private async seekerConflict(
    contactUserId: string,
    messageId: number
  ): Promise<boolean> {
    if (await this.seekerConflicts?.handle(contactUserId)) return true;
    const latest = await this.queries.messages.getById(messageId);
    if (latest) {
      await this.queries.messages.updateById(messageId, {
        status: MessageStatus.FAILED,
        encryptedMessage: null,
        seeker: null,
        whenToSend: null,
      });
    }
    return false;
  }

  constructor(
    messageProtocol: IMessageProtocol,
    session: SessionModule,
    eventEmitter: SdkEventEmitter,
    config: SdkConfig = defaultSdkConfig,
    queries: Queries
  ) {
    this.messageProtocol = messageProtocol;
    this.session = session;
    this.eventEmitter = eventEmitter;
    this.config = config;
    this.queries = queries;
  }

  /**
   * Accepts messages a transport pushed instead of being polled for (a mesh
   * node). They are kept until the fetch loop reaches their seeker, so one
   * that arrives before its predecessor is not lost. Returns how many were new.
   */
  /**
   * Seekers a pushed message may sit at: the next one of each peer, the ones
   * after it, and where peers would address a re-announcement to us.
   */
  private wantedSeekers(): Uint8Array[] {
    if (!this.session) return [];
    return [
      ...this.session.getMessageBoardReadKeys(),
      ...this.session.getMessageBoardLookaheadKeys(),
      ...this.session.getReannouncementMailboxKeys(),
    ];
  }

  async ingestMessages(messages: EncryptedMessage[]): Promise<number> {
    // anything at another seeker is not for us, or no longer readable
    const wanted = new Set(this.wantedSeekers().map(s => encodeToBase64(s)));
    const kept = messages.filter(m => wanted.has(encodeToBase64(m.seeker)));
    const added = await this.queries.pendingEncryptedMessages.insertNew(kept);
    if (debugLogEnabled()) {
      dlog('sdk', 'message.pushed', {
        offered: messages.length,
        wanted: kept.length,
        added,
        seekers: kept.map(m => shortId(m.seeker)),
      });
    }
    // A fetch running now may have read the inbox already: fetchMessages
    // then reads it again once that one ends.
    if (added > 0) await this.fetchMessages();
    return added;
  }

  /** What the transports can reach; transports that cannot tell are taken as online. */
  getConnectivity(): TransportConnectivity {
    return this.messageProtocol.getConnectivity?.() ?? 'internet';
  }

  setQueueManager(queueManager: QueueManager): void {
    this.queueManager = queueManager;
  }

  /**
   * Reads the messages at the seekers the sessions wait on, round after
   * round while they move on. A call made while a fetch runs gets one fetch
   * that starts after that one ends (shared by every such call): what
   * arrived meanwhile (a push, a late answer, a new wanted seeker) is read
   * then, not at the next poll.
   */
  fetchMessages(): Promise<MessageResult> {
    if (this.fetching) {
      dlog('sdk', 'message.fetch.again', {
        queued: this.fetchAgain !== null,
      });
      this.fetchAgain ??= this.fetching.then(() => {
        this.fetchAgain = null;
        return this.fetchMessages();
      });
      return this.fetchAgain;
    }
    const run = this.runFetch().finally(() => {
      if (this.fetching === run) this.fetching = null;
    });
    this.fetching = run;
    return run;
  }

  private async runFetch(): Promise<MessageResult> {
    const log = logger.forMethod('fetchMessages');

    try {
      if (!this.session) throw new Error('Session module not initialized');

      let previousSeekers = new Set<string>();
      let iterations = 0;
      const newMessagesCount = 0;
      let seekers: Uint8Array[] = [];
      // every seeker waited on during this fetch, to drop pushed messages once read
      const waitedSeekers = new Map<string, Uint8Array>();

      while (true) {
        seekers = this.session.getMessageBoardReadKeys();
        if (seekers.length === 0) return { success: true, newMessagesCount: 0 };

        const currentSeekers = new Set(seekers.map(s => encodeToBase64(s)));

        const allSame =
          seekers.length === previousSeekers.size &&
          [...currentSeekers].every(s => previousSeekers.has(s));

        const maxIterations = this.config.messages.maxFetchIterations;
        if (allSame || iterations >= maxIterations) {
          if (iterations >= maxIterations) {
            log.warn('fetch loop stopped due to max iterations', {
              iterations,
              maxIterations,
            });
          }
          break;
        }

        for (const seeker of seekers) {
          waitedSeekers.set(encodeToBase64(seeker), seeker);
        }

        // The seekers moved on (a message was read): a mesh node waits on
        // the new ones from now, rather than from the end of this fetch,
        // which waits for every transport. Until then the next message sits
        // on the phones that hold it, since a blob nobody asked for only
        // travels toward a peer that wants it. The local-only rules apply as
        // at the end of a fetch (same updater).
        if (iterations > 0) this.giveWanted(seekers);

        // Messages pushed by a transport wait in the inbox until their seeker
        // comes up; they are read after the fetched ones, so the first copy of a
        // message the network served is offered first.
        let encryptedMessages: EncryptedMessage[] = [];
        let networkError: unknown;
        const fetchStarted = performance.now();
        try {
          encryptedMessages = await this.messageProtocol.fetchMessages(seekers);
        } catch (error) {
          networkError = error;
        }
        const pushed =
          await this.queries.pendingEncryptedMessages.getBySeekers(seekers);
        if (debugLogEnabled()) {
          dlog(
            'sdk',
            'message.fetch',
            {
              iteration: iterations,
              seekers: seekers.length,
              fetched: encryptedMessages.length,
              pushed: pushed.length,
              ...(networkError !== undefined && errFields(networkError)),
            },
            {
              lvl: networkError !== undefined ? 'warn' : 'debug',
              dur: since(fetchStarted),
            }
          );
          for (const m of encryptedMessages) {
            dlog('sdk', 'message.received', {
              seeker: shortId(m.seeker),
              size: m.ciphertext.length,
              via: 'fetch',
            });
          }
          for (const m of pushed) {
            dlog('sdk', 'message.received', {
              seeker: shortId(m.seeker),
              size: m.ciphertext.length,
              via: 'push',
            });
          }
        }
        if (networkError !== undefined && pushed.length === 0) {
          if (iterations === 0) throw networkError;
          break;
        }
        encryptedMessages = encryptedMessages.concat(
          pushed.map(row => ({
            seeker: row.seeker,
            ciphertext: row.ciphertext,
          }))
        );
        previousSeekers = currentSeekers;

        if (encryptedMessages.length === 0) {
          iterations++;
          await sleep(this.config.messages.fetchDelayMs);
          continue;
        }

        const { acknowledgedSeekers } =
          await this.decryptMessages(encryptedMessages);

        // Guarded: sensitive arguments, see `isLogEnabled`.
        if (isLogEnabled('info')) {
          log.info('acknowledged seekers', {
            acknowledgedSeekers: Array.from(acknowledgedSeekers),
          });
        }
        if (acknowledgedSeekers.size > 0 && debugLogEnabled()) {
          dlog('sessions', 'message.acknowledged', {
            count: acknowledgedSeekers.size,
            seekers: [...acknowledgedSeekers].map(s =>
              shortId(decodeFromBase64(s))
            ),
          });
        }

        if (acknowledgedSeekers.size > 0) {
          log.info('processing acknowledged seekers', {
            count: acknowledgedSeekers.size,
          });
          await this.acknowledgeMessages(
            acknowledgedSeekers,
            this.session.userIdEncoded
          );
        }

        iterations++;
        await sleep(this.config.messages.fetchDelayMs);
      }

      try {
        await this.queries.activeSeekers.replaceAll(seekers);
        this.lastWanted = new Set(seekers.map(s => encodeToBase64(s)));
        this.eventEmitter.emit(SdkEventType.SEEKERS_UPDATED, seekers);
      } catch (error) {
        log.error('failed to update active seekers', error);
      }

      try {
        // a seeker waited on and then left behind has been read
        for (const seeker of seekers) {
          waitedSeekers.delete(encodeToBase64(seeker));
        }
        await this.queries.pendingEncryptedMessages.deleteBySeekers([
          ...waitedSeekers.values(),
        ]);
        // a lookahead seeker the sender did not use after all (it drew a
        // fresh one) is no longer wanted: what was pushed there goes too
        await this.queries.pendingEncryptedMessages.deleteExceptSeekers(
          this.wantedSeekers()
        );
        await this.queries.pendingEncryptedMessages.deleteFetchedBefore(
          new Date(Date.now() - PUSHED_MESSAGE_TTL_MS)
        );
      } catch (error) {
        log.error('failed to clean pushed messages', error);
      }

      if (newMessagesCount > 0) {
        log.info(`fetch completed — ${newMessagesCount} new messages received`);
      }

      return { success: true, newMessagesCount };
    } catch (err) {
      log.error('fetch failed', err);
      dlog('sdk', 'message.fetch.failed', errFields(err), { lvl: 'error' });
      return {
        success: false,
        newMessagesCount: 0,
        error: err instanceof Error ? err.message : 'Unknown error',
      };
    }
  }

  /**
   * Add a message to SQLite and update the corresponding discussion.
   */
  private async addMessageAndUpdateDiscussion(
    message: Omit<Message, 'id'>,
    parentTx?: GossipSqliteTx
  ): Promise<number> {
    const result = await (parentTx ?? this.queries.conn.db).transaction(
      async (tx: GossipSqliteTx) => {
        const messageId = await this.queries.messages.insert(
          {
            messageId: message.messageId,
            ownerUserId: message.ownerUserId,
            contactUserId: message.contactUserId,
            content: message.content,
            serializedContent: message.serializedContent,
            type: message.type,
            direction: message.direction,
            status: message.status,
            timestamp: message.timestamp,
            metadata: serializeMetadata(message.metadata),
            seeker: message.seeker,
            replyTo: serializeReplyTo(message.replyTo),
            forwardOf: serializeForwardOf(message.forwardOf),
            deleteOf: serializeDeleteOf(message.deleteOf),
            editOf: serializeEditOf(message.editOf),
            reactionOf: serializeReactionOf(message.reactionOf),
            encryptedMessage: message.encryptedMessage,
            whenToSend: message.whenToSend,
          },
          tx
        );

        const discussion = await this.queries.discussions.getByOwnerAndContact(
          message.ownerUserId,
          message.contactUserId,
          tx
        );

        if (
          discussion &&
          POST_MESSAGE_TYPES.includes(message.type) &&
          !message.editOf
        ) {
          await this.queries.discussions.updateById(
            discussion.id,
            {
              lastMessageId: messageId,
              lastMessageContent: message.content,
              lastMessageTimestamp: message.timestamp,
              updatedAt: new Date(),
            },
            tx
          );

          if (message.direction === MessageDirection.INCOMING) {
            await this.queries.discussions.incrementUnreadCount(
              discussion.id,
              tx
            );
          }

          return { messageId, updatedDiscussionId: discussion?.id };
        }

        return { messageId, updatedDiscussionId: null };
      }
    );

    if (result.updatedDiscussionId && !parentTx) {
      this.eventEmitter.emit(
        SdkEventType.DISCUSSION_UPDATED,
        result.updatedDiscussionId
      );
    }

    return result.messageId;
  }

  /**
   * Decrypts what the board holds for us. A session message is read for the
   * session (its acknowledgements) and then by its type only (§2.1, §13.1): a
   * group plaintext goes to the group engine, a keep-alive carries nothing,
   * and anything else, the earlier one-to-one format and types this release
   * does not know included, is ignored: no row, no event, no log of it.
   */
  private async decryptMessages(encrypted: EncryptedMessage[]): Promise<{
    acknowledgedSeekers: Set<string>;
  }> {
    const log = logger.forMethod('decryptMessages');

    const acknowledgedSeekers: Set<string> = new Set();

    for (const msg of encrypted) {
      const started = performance.now();
      try {
        const out = await this.session.feedIncomingMessageBoardRead(
          msg.seeker,
          msg.ciphertext
        );
        if (!out) {
          dlog(
            'sessions',
            'message.decrypt.none',
            { seeker: shortId(msg.seeker), size: msg.ciphertext.length },
            { dur: since(started) }
          );
          continue;
        }

        // Acknowledgements belong to the session, whatever the message holds.
        out.acknowledged_seekers.forEach((seeker: Uint8Array) =>
          acknowledgedSeekers.add(encodeToBase64(seeker))
        );

        let deserialized: ReturnType<typeof deserializeMessage>;
        try {
          deserialized = deserializeMessage(out.message);
        } catch (error) {
          dlog(
            'sessions',
            'message.decrypted',
            {
              seeker: shortId(msg.seeker),
              from: shortId(out.user_id),
              size: out.message.length,
              kind: 'undecodable',
              acked: out.acknowledged_seekers.length,
              ...errFields(error),
            },
            {
              lvl: 'warn',
              dur: since(started),
              c: debugLogEnabled() ? { message: hex(out.message) } : undefined,
            }
          );
          continue;
        }
        if (debugLogEnabled()) {
          dlog(
            'sessions',
            'message.decrypted',
            {
              seeker: shortId(msg.seeker),
              from: shortId(out.user_id),
              size: out.message.length,
              kind: isGroupMessage(deserialized)
                ? 'group'
                : String(deserialized.type),
              acked: out.acknowledged_seekers.length,
            },
            { dur: since(started) }
          );
        }

        // A group message is handed to the group engine, which keeps its
        // own records; nothing about it is stored or logged here.
        if (isGroupMessage(deserialized)) {
          if (deserialized.groupPlaintext && this.groupPlaintextHandler) {
            try {
              await this.groupPlaintextHandler(
                out.user_id,
                deserialized.groupPlaintext
              );
            } catch (error) {
              log.error('group plaintext not processed');
              dlog(
                'engine',
                'engine.plaintext.failed',
                { from: shortId(out.user_id), ...errFields(error) },
                { lvl: 'error' }
              );
            }
          }
        }
        // Keep-alives only keep the session alive; every other type is
        // ignored.
      } catch (e) {
        // Guarded: sensitive arguments, see `isLogEnabled`.
        if (isLogEnabled('error')) {
          log.error('decryption failed', {
            error: e instanceof Error ? e.message : 'Unknown error',
            seeker: encodeToBase64(msg.seeker),
          });
        }
        if (debugLogEnabled()) {
          dlog(
            'sessions',
            'message.decrypt.failed',
            {
              seeker: shortId(msg.seeker),
              size: msg.ciphertext.length,
              ...errFields(e),
            },
            {
              lvl: 'error',
              dur: since(started),
              s: {
                seeker: hex(msg.seeker),
                ciphertext: hex(msg.ciphertext),
              },
            }
          );
        }
      }
    }

    return { acknowledgedSeekers };
  }

  /**
   * Metadata marking `msg` as sent over the mesh only (no internet node took
   * it), for the UI to show it waits for a bridge; undefined otherwise.
   */
  private meshOnlyMetadata(
    msg: Message,
    outcome: SendOutcome
  ): Record<string, unknown> | undefined {
    if (outcome.acceptedBy.includes('internet')) return undefined;
    return { ...(msg.metadata ?? {}), via: 'mesh' };
  }

  /**
   * The backend's answer to a send that a mesh took first, which came after
   * the message was marked sent: a 409 renews the session, as when the send
   * fails with it, but the message stays sent (the mesh took it and may
   * deliver it; it is never marked failed); a backend that took it clears
   * the mesh mark, as `repostMeshOnly` would. Never rejects.
   */
  private watchLateAnswer(
    contactUserId: string,
    messageId: number,
    outcome: SendOutcome
  ): void {
    if (outcome.acceptedBy.includes('internet')) return;
    void outcome.settled
      .then(async settled => {
        const conflict = settled.failures.find(
          f => f.kind === 'internet' && isSeekerConflict(f.error)
        );
        dlog('sdk', 'message.send.settled', {
          row: messageId,
          to: shortId(contactUserId),
          by: settled.acceptedBy,
          failed: settled.failures.map(f => f.kind),
          conflict: conflict !== undefined,
        });
        if (conflict) {
          await this.seekerConflicts?.handle(contactUserId);
          return;
        }
        if (!settled.acceptedBy.includes('internet')) return;
        const latest = await this.queries.messages.getById(messageId);
        if (!latest || latest.status !== MessageStatus.SENT) return;
        await this.clearMeshMark(latest, true);
      })
      .catch(() => undefined);
  }

  async findMessageByMsgId(
    messageId: Uint8Array,
    ownerUserId: string,
    contactUserId?: string
  ): Promise<Message | undefined> {
    if (!contactUserId) {
      return undefined;
    }
    const row = await this.queries.messages.findByMessageId(
      ownerUserId,
      contactUserId,
      messageId
    );
    return row ? rowToMessage(row) : undefined;
  }

  private async acknowledgeMessages(
    seekers: Set<string>,
    userId: string
  ): Promise<void> {
    if (seekers.size === 0) return;

    // Find SENT outgoing messages, then filter by seeker match
    const candidates =
      await this.queries.messages.getOutgoingSentByOwner(userId);

    const toUpdate = candidates.filter(
      m => m.seeker != null && seekers.has(encodeToBase64(m.seeker))
    );

    // Mark matching OUTGOING SENT messages as DELIVERED and clear encrypted data
    for (const m of toUpdate) {
      await this.queries.messages.updateById(m.id, {
        status: MessageStatus.DELIVERED,
        encryptedMessage: null,
        serializedContent: null,
        seeker: null,
        whenToSend: null,
      });
      this.eventEmitter.emit(SdkEventType.MESSAGE_ACKNOWLEDGED, {
        contactUserId: m.contactUserId,
        messageDbId: m.id,
      });
    }

    // After marking as DELIVERED, clean up DELIVERED keep-alive messages
    await this.queries.messages.deleteDeliveredKeepAlive(userId);

    if (toUpdate.length > 0) {
      logger
        .forMethod('acknowledgeMessages')
        .info(`acknowledged ${toUpdate.length} messages`);
    }
  }

  async sendMessage(
    message: Message,
    parentTx?: GossipSqliteTx
  ): Promise<SendMessageResult> {
    const log = logger.forMethod('sendMessage');
    log.info('queueing message', {
      messageType: message.type,
    });

    // §2.1: the earlier one-to-one format is no longer sent; only the
    // session's own keep-alives go through this queue.
    if (message.type !== MessageType.KEEP_ALIVE) {
      return { success: false, error: LEGACY_FORMAT_NOT_SENT };
    }

    const peerId = decodeUserId(message.contactUserId);
    if (peerId.length !== 32) {
      return {
        success: false,
        error: 'Invalid contact userId (must be 32 bytes)',
      };
    }

    // Look up discussion
    const discussion = await this.queries.discussions.getByOwnerAndContact(
      message.ownerUserId,
      message.contactUserId,
      parentTx
    );
    if (!discussion) {
      return { success: false, error: 'Discussion not found' };
    }

    // Generate a random messageId for deduplication (not for keep-alive or retention policy)
    // Skip if already provided (e.g., from optimistic send)
    if (!message.messageId) {
      const randomMessageId =
        message.type !== MessageType.KEEP_ALIVE &&
        message.type !== MessageType.RETENTION_POLICY
          ? crypto.getRandomValues(new Uint8Array(MESSAGE_ID_SIZE))
          : undefined;
      message.messageId = randomMessageId;
    }

    let messageIdDb: number;
    try {
      messageIdDb = await this.addMessageAndUpdateDiscussion(
        {
          ...message,
          status: MessageStatus.WAITING_SESSION,
        },
        parentTx
      );
    } catch (error) {
      return {
        success: false,
        error: 'Failed to add message to database, got error: ' + error,
      };
    }

    if (parentTx) {
      // When called inside an existing SQL transaction, avoid lock re-entry
      // (queue processing + plain read paths run through conn.db/execRaw queue).
      return {
        success: true,
        message: {
          ...message,
          id: messageIdDb,
        },
      };
    }

    /*
    Trigger a sending queue state update for contact in order to send the new message.
    If the processSendQueueForContact function is already running, it will be skipped.
    */
    await this.processSendQueueForContact(message.contactUserId);

    const messageDb = await this.queries.messages.getById(messageIdDb);
    if (!messageDb) {
      return {
        success: false,
        error: 'Could not retrieve message after adding it to the database',
      };
    }

    return {
      success: true,
      message: rowToMessage(messageDb),
    };
  }

  /**
   * The session message of a queued row. Only keep-alives are queued now
   * (§2.1); a row of the earlier one-to-one format is never serialized again.
   */
  private async serializeMessage(
    message: Message
  ): Promise<Result<Uint8Array, string>> {
    if (message.type === MessageType.KEEP_ALIVE) {
      return { success: true, data: serializeKeepAliveMessage() };
    }
    return { success: false, error: LEGACY_FORMAT_NOT_SENT };
  }

  /**
   * Process the send queue for a single contact.
   * Handles WAITING_SESSION -> READY encryption and READY -> SENT delivery.
   */
  async processSendQueueForContact(
    contactUserId: string
  ): Promise<Result<number, Error>> {
    const log = logger.forMethod('processSendQueueForContact');
    const ownerUserId = this.session.userIdEncoded;

    if (this.processingContacts.has(contactUserId)) {
      log.info('send queue already processing, skipping', { contactUserId });
      return { success: true, data: 0 };
    }

    this.processingContacts.add(contactUserId);
    try {
      const discussion = await this.queries.discussions.getByOwnerAndContact(
        ownerUserId,
        contactUserId
      );
      const weAccepted = discussion?.weAccepted;
      if (!discussion || !weAccepted) {
        return {
          success: false,
          error: new Error(
            'Discussion not found or we did not accept the discussion'
          ),
        };
      }

      const peerId = decodeUserId(contactUserId);
      const sessionStatus = this.session.peerSessionStatus(peerId);
      if (
        ![
          SessionStatus.Active,
          // saturated sessions can't send messages on session manager but it's still possible to send on network msg that have already been encrypted if any
          SessionStatus.Saturated,
        ].includes(sessionStatus)
      ) {
        log.info('session neither active nor saturated, skipping send queue', {
          contactUserId,
          sessionStatus: sessionStatusToString(sessionStatus),
        });
        return {
          success: false,
          error: new Error('Session neither active nor saturated'),
        };
      }

      // retrieve all messages in send queue that need to be updated for this contact
      const pendingMessages = (
        await this.queries.messages.getSendQueue(ownerUserId, contactUserId)
      ).map(rowToMessage);

      // Guarded: sensitive arguments, see `isLogEnabled`.
      if (isLogEnabled('debug')) {
        log.debug('pending messages', {
          pendingMessages: pendingMessages.map(msg => ({
            id: msg.id,
            status: msg.status,
            timestamp: msg.timestamp,
            content: msg.content,
            type: msg.type,
            direction: msg.direction,
          })),
        });
      }

      if (pendingMessages.length === 0) {
        return { success: true, data: 0 };
      }

      let sentCount = 0;

      for (const msg of pendingMessages) {
        if (!msg.id) continue;
        if (this.inFlightFastPath.has(msg.id)) continue;

        const currentStatus = msg.status;
        let encryptedMessage = msg.encryptedMessage;
        let seeker = msg.seeker;
        const whenToSend = msg.whenToSend;

        // Happy path: WAITING_SESSION + Active session.
        // Encrypt → network → SENT directly, skipping the intermediate
        // READY SQL write. The READY block below still handles retries
        // (delayed sends, post-failure retries), where the encrypted
        // bytes need to survive a restart.
        // A row of the earlier one-to-one format that was never encrypted is
        // never sent (§2.1): it stays in its archive, unsent. One encrypted
        // before (READY) is sent as stored below: the session already moved
        // for it, and the peer's chain of seekers needs it.
        if (
          currentStatus === MessageStatus.WAITING_SESSION &&
          msg.type !== MessageType.KEEP_ALIVE
        ) {
          continue;
        }

        if (
          currentStatus === MessageStatus.WAITING_SESSION &&
          sessionStatus === SessionStatus.Active
        ) {
          let serializedContent = msg.serializedContent;
          if (!serializedContent) {
            const serializeResult = await this.serializeMessage(msg);
            if (!serializeResult.success) {
              log.error('failed to serialize queued message', {
                messageId: msg.id,
                error: serializeResult.error,
              });
              continue;
            }
            serializedContent = serializeResult.data;
          }

          /* Encrypt message*/
          let sendOutput: Awaited<ReturnType<SessionModule['sendMessage']>>;
          try {
            sendOutput = await this.session.sendMessage(
              peerId,
              serializedContent
            );
          } catch (error) {
            // Refused before encryption: it may not fit one packet (§13.10).
            if (!(error instanceof SessionMessageTooLargeError)) throw error;
            log.error('queued message too large to encrypt', {
              messageId: msg.id,
            });
            continue;
          }
          if (!sendOutput) {
            log.info(
              'session manager returned null for queued message; will retry later',
              {
                messageId: msg.id,
              }
            );
            // Treat as transient and keep message in WAITING_SESSION.
            continue;
          }

          encryptedMessage = sendOutput.data;
          seeker = sendOutput.seeker;

          // Run persist and the wire write in PARALLEL.
          //
          // The encrypt above advanced the PQ session counter in RAM.
          // Persist must capture that mutation durably, but it does
          // NOT depend on the network result, and the network
          // publish only needs the (seeker, ciphertext) pair — also
          // independent of persist. Awaiting them sequentially
          // (persist → network) costs `persist + network` (≈ 500 ms
          // on Android); awaiting them in parallel costs
          // `max(persist, network)` (≈ 350 ms — persist hides under
          // the network round-trip).
          //
          // Crash-safety analysis (verified against the gossip
          // session manager in `wasm/sessions/src/session_manager.rs`
          // and `session.rs`):
          //   - Window where network landed but persist did NOT:
          //     on A's restart, state is restored to the pre-crash
          //     ratchet and the row (still WAITING_SESSION) is
          //     re-encrypted. The seeker comes from the restored seeker
          //     keypair, so it is the SAME seeker with DIFFERENT bytes
          //     (and a different next seeker inside).
          //     * If B already read the first copy, B has moved on and
          //       ignores the second: no session kill. But A's chain now
          //       continues from the second copy, which B never read, so
          //       B stops finding A's messages until a re-announcement.
          //     * If B has not read it yet, which copy B sees depends on
          //       the store: one value per seeker on a single node, but
          //       a mesh can carry both. B reads whichever comes first.
          //     A durable persist before the network write would close
          //     this window at the cost of latency; READY retries below
          //     already resend the stored bytes unchanged.
          //
          // Promise.all rejects on either failure:
          //   - Network failed → caught below, row → READY with
          //     ciphertext kept (avoids re-encrypt on retry).
          //   - Persist failed → bubbles up, row stays
          //     WAITING_SESSION (no SENT update). The next session
          //     activation re-runs the loop.
          const sendStarted = performance.now();
          let freshOutcome: SendOutcome;
          try {
            [freshOutcome] = await Promise.all([
              sendTracked(this.messageProtocol, {
                seeker,
                ciphertext: encryptedMessage,
              }),
              this.persistFlusher(),
            ]);
            dlog(
              'sdk',
              'message.sent',
              {
                row: msg.id,
                type: msg.type,
                to: shortId(contactUserId),
                seeker: shortId(seeker),
                size: encryptedMessage.length,
                retry: false,
                by: freshOutcome.acceptedBy,
              },
              { dur: since(sendStarted) }
            );
          } catch (error) {
            dlog(
              'sdk',
              'message.send.failed',
              {
                row: msg.id,
                type: msg.type,
                to: shortId(contactUserId),
                seeker: shortId(seeker),
                conflict: isSeekerConflict(error),
                ...errFields(error),
              },
              { lvl: 'warn', dur: since(sendStarted) }
            );
            log.error('network send failed for fresh message', {
              messageId: msg.id,
              error,
            });
            if (isSeekerConflict(error)) {
              if (await this.seekerConflict(contactUserId, msg.id)) break;
              continue;
            }
            await this.queries.messages.updateById(msg.id, {
              status: MessageStatus.READY,
              encryptedMessage,
              seeker,
              whenToSend: new Date(
                Date.now() + this.config.messages.retryDelayMs
              ),
              serializedContent,
            });
            continue;
          }

          // Network success. Race-check: most resets only touch
          // READY/SENT rows so they leave us alone, but the discussion
          // could have been deleted while we were on the wire — bail
          // out if the row is gone or has moved to a non-WAITING state.
          const latestRow = await this.queries.messages.getById(msg.id);
          if (
            !latestRow ||
            latestRow.status !== MessageStatus.WAITING_SESSION
          ) {
            log.debug(
              'message gone or status changed during network send, skipping SENT update',
              {
                messageId: msg.id,
                currentStatus: latestRow?.status,
              }
            );
            continue;
          }

          // Network success. Emit MESSAGE_SENT and bump counters
          // BEFORE awaiting the SQL UPDATE so the UI flips to ✓ as
          // soon as the wire write returns (saves ~150 ms of
          // encrypted-VFS commit on the user-perceived path). The
          // UPDATE itself fires in the background through the same
          // runTransaction queue as everything else, so subsequent
          // sends still see ordered persistence.
          //
          // TODO check: duplicate-send risk on crash.
          //   - If the process dies between network success and the
          //     async UPDATE landing, the row stays WAITING_SESSION.
          //     At next boot `processSendQueueForContact` will pick
          //     it up, re-encrypt (advancing the PQ counter) and
          //     re-send. The peer should dedupe on `seeker` (each
          //     message has a unique seeker bound to the original
          //     ciphertext) — VERIFY relay/peer dedup behaviour and
          //     decide whether the dup-window is acceptable for
          //     the protocol's `messageId` semantics.
          //
          // TODO check: race against external row resetters.
          //   - The `latestRow.status !== WAITING_SESSION` guard
          //     above protects against another flow flipping the
          //     row mid-send, but only at the moment of the check.
          //     If a reset path runs AFTER we read but BEFORE the
          //     async UPDATE lands, we'd overwrite their reset
          //     with SENT. Today no SDK code path resets a SENT
          //     row, so the race is theoretical — but if a future
          //     "delete account" or "wipe history" flow targets
          //     SENT rows, revisit this.
          //
          // TODO check: ordering with subsequent sends.
          //   - The fire-and-forget UPDATE goes through the same
          //     runTransaction queue, so a follow-up send's
          //     addMessage waits for it implicitly. That preserves
          //     "row exists before next op" but means the gain is
          //     mostly in tap-to-sent perception, not raw
          //     throughput on rapid bursts.
          sentCount++;
          const freshMeshMetadata = this.meshOnlyMetadata(msg, freshOutcome);
          // Guarded: sensitive arguments, see `isLogEnabled`.
          if (isLogEnabled('debug')) {
            log.debug('message sent (skipped READY)', {
              messageId: msg.id,
              status: MessageStatus.SENT,
              content: msg.content,
              type: msg.type,
              direction: msg.direction,
            });
          }
          const isControlMessage = !!(msg.deleteOf || msg.editOf);
          if (!isControlMessage) {
            try {
              this.eventEmitter.emit(SdkEventType.MESSAGE_SENT, {
                ...msg,
                status: MessageStatus.SENT,
                ...(freshMeshMetadata && { metadata: freshMeshMetadata }),
              });
            } catch (error) {
              log.error('failed to emit message sent event', {
                messageId: msg.id,
                error,
              });
            }
          }

          // Fire-and-forget persistence. Failures are logged but
          // never abort the send — the message is already on the
          // relay; locally retrying the UPDATE on the next tick is
          // safe because runTransaction serialises ordering.
          const msgId = msg.id;
          void this.queries.messages
            .updateById(msgId!, {
              status: MessageStatus.SENT,
              seeker,
              // only a mesh took it: kept for a server (repostMeshOnly)
              encryptedMessage: freshMeshMetadata ? encryptedMessage : null,
              serializedContent: null,
              whenToSend: null,
              ...(freshMeshMetadata && {
                metadata: serializeMetadata(freshMeshMetadata),
              }),
            })
            .catch(error => {
              log.error(
                'background SENT-status persist failed (message is on relay; will retry on next session activation)',
                { messageId: msgId, error }
              );
            });
          this.watchLateAnswer(contactUserId, msgId!, freshOutcome);
          continue;
        }

        if (currentStatus === MessageStatus.READY) {
          const sendAt = whenToSend ?? new Date();
          if (sendAt.getTime() > Date.now()) {
            // Guarded: sensitive arguments, see `isLogEnabled`.
            if (isLogEnabled('debug')) {
              log.debug('message not ready to send, skipping', {
                messageId: msg.id,
                status: currentStatus,
                content: msg.content,
                type: msg.type,
                direction: msg.direction,
                whenToSend: sendAt,
              });
            }
            continue;
          }

          if (!encryptedMessage || !seeker) {
            await this.queries.messages.updateById(msg.id, {
              status: MessageStatus.WAITING_SESSION,
              encryptedMessage: null,
              seeker: null,
              whenToSend: null,
            });
            // Guarded: sensitive arguments, see `isLogEnabled`.
            if (isLogEnabled('debug')) {
              log.debug(
                'message has no encryptedMessage or seeker, updated to WAITING_SESSION',
                {
                  messageId: msg.id,
                  status: currentStatus,
                  content: msg.content,
                  type: msg.type,
                  direction: msg.direction,
                  whenToSend: whenToSend,
                  encryptedMessage: encryptedMessage,
                  seeker: seeker,
                }
              );
            }
            continue;
          }

          /* Sending on network */
          const sendStarted = performance.now();
          try {
            const queuedOutcome = await sendTracked(this.messageProtocol, {
              seeker,
              ciphertext: encryptedMessage,
            });
            dlog(
              'sdk',
              'message.sent',
              {
                row: msg.id,
                type: msg.type,
                to: shortId(contactUserId),
                seeker: shortId(seeker),
                size: encryptedMessage.length,
                retry: true,
                by: queuedOutcome.acceptedBy,
              },
              { dur: since(sendStarted) }
            );

            // update the db — check latest state to avoid race conditions
            const latestRow = await this.queries.messages.getById(msg.id);

            let sent = false;
            const queuedMeshMetadata = this.meshOnlyMetadata(
              msg,
              queuedOutcome
            );
            if (
              latestRow && // ensure the discussion has not been deleted
              latestRow.status === MessageStatus.READY // ensure the discussion has not been reset with all pending messages reset to WAITING_SESSION
            ) {
              await this.queries.messages.updateById(msg.id, {
                status: MessageStatus.SENT,
                // only a mesh took it: kept for a server (repostMeshOnly)
                encryptedMessage: queuedMeshMetadata ? encryptedMessage : null,
                serializedContent: null,
                whenToSend: null,
                ...(queuedMeshMetadata && {
                  metadata: serializeMetadata(queuedMeshMetadata),
                }),
              });
              sent = true;
              this.watchLateAnswer(contactUserId, msg.id, queuedOutcome);
            }

            if (sent) {
              sentCount++;
              // Guarded: sensitive arguments, see `isLogEnabled`.
              if (isLogEnabled('debug')) {
                log.debug('message sent', {
                  messageId: msg.id,
                  status: MessageStatus.SENT,
                  content: msg.content,
                  type: msg.type,
                  direction: msg.direction,
                });
              }
              // Skip emitting MESSAGE_SENT for control messages (delete/edit).
              // These are internal transport details; the semantic optimistic
              // events already handle UI state.
              const isControlMessage = !!(msg.deleteOf || msg.editOf);
              if (!isControlMessage) {
                try {
                  this.eventEmitter.emit(SdkEventType.MESSAGE_SENT, {
                    ...msg,
                    status: MessageStatus.SENT,
                    ...(queuedMeshMetadata && { metadata: queuedMeshMetadata }),
                  });
                } catch (error) {
                  log.error('failed to emit message sent event', {
                    messageId: msg.id,
                    error,
                  });
                }
              }
            }
          } catch (error) {
            dlog(
              'sdk',
              'message.send.failed',
              {
                row: msg.id,
                type: msg.type,
                to: shortId(contactUserId),
                seeker: shortId(seeker),
                retry: true,
                conflict: isSeekerConflict(error),
                ...errFields(error),
              },
              { lvl: 'warn', dur: since(sendStarted) }
            );
            log.error('network send failed for queued message', {
              messageId: msg.id,
              error,
            });
            if (isSeekerConflict(error)) {
              // Retried as stored, it would be refused for ever.
              if (await this.seekerConflict(contactUserId, msg.id)) break;
              continue;
            }
            const latestRow = await this.queries.messages.getById(msg.id);
            if (
              latestRow && // ensure the discussion has not been deleted
              latestRow.status === MessageStatus.READY // ensure the discussion has not been reset with all pending messages reset to WAITING_SESSION
            ) {
              await this.queries.messages.updateById(msg.id, {
                whenToSend: new Date(
                  Date.now() + this.config.messages.retryDelayMs
                ),
              });
            }
          }
        }
      }

      return { success: true, data: sentCount };
    } finally {
      this.processingContacts.delete(contactUserId);
    }
  }

  /**
   * Posts to a server the sent messages that only a mesh took, so that they
   * reach the peer even when no bridge carries them; a mesh node uploads
   * nothing unless it bridges. Their ciphertext stays in the account's own
   * storage until then (and goes once the peer acknowledges them). Stops at
   * the first failure: no server answers. Returns how many were posted.
   */
  async repostMeshOnly(): Promise<number> {
    const log = logger.forMethod('repostMeshOnly');
    const ownerUserId = this.session.userIdEncoded;
    if (!ownerUserId || this.getConnectivity() === 'offline') return 0;
    const rows = await this.queries.messages.getMeshOnlySent(ownerUserId);
    let posted = 0;
    for (const row of rows) {
      if (!row.seeker || !row.encryptedMessage) continue;
      // a 4xx but 429 is final: the server never takes it. A 409 means it
      // holds another value at the seeker (an identical one is accepted):
      // the session is behind what was already published, and is renewed.
      let onServer = true;
      const repostStarted = performance.now();
      try {
        await this.messageProtocol.sendMessage(
          { seeker: row.seeker, ciphertext: row.encryptedMessage },
          { internetOnly: true }
        );
      } catch (error) {
        dlog(
          'sdk',
          'message.repost',
          {
            row: row.id,
            to: shortId(row.contactUserId),
            result: 'failed',
            ...errFields(error),
          },
          { lvl: 'warn', dur: since(repostStarted) }
        );
        const reason = error instanceof Error ? error.message : '';
        if (!/HTTP 4(?!29)\d\d/.test(reason)) {
          log.info('no server took a mesh-only message; retried later', {
            messageId: row.id,
            error,
          });
          break;
        }
        onServer = false;
        // Renewed: the message waits for the new session and is sent again.
        if (
          isSeekerConflict(error) &&
          (await this.seekerConflicts?.handle(row.contactUserId))
        ) {
          continue;
        }
      }
      if (onServer) {
        dlog(
          'sdk',
          'message.repost',
          { row: row.id, to: shortId(row.contactUserId), result: 'sent' },
          { dur: since(repostStarted) }
        );
      }
      const latest = await this.queries.messages.getById(row.id);
      if (!latest || latest.status !== MessageStatus.SENT) continue;
      await this.clearMeshMark(latest, onServer);
      if (onServer) posted++;
    }
    return posted;
  }

  /**
   * Drops the ciphertext a sent message kept for a server, and its mesh mark
   * when a server took it (`onServer`).
   */
  private async clearMeshMark(
    row: { id: number; metadata: string | null },
    onServer: boolean
  ): Promise<void> {
    const metadata = deserializeMetadata(row.metadata) ?? {};
    if (onServer) delete metadata.via;
    await this.queries.messages.updateById(row.id, {
      encryptedMessage: null,
      metadata: serializeMetadata(
        Object.keys(metadata).length > 0 ? metadata : undefined
      ),
    });
    const updated = await this.queries.messages.getById(row.id);
    if (updated) {
      this.eventEmitter.emit(SdkEventType.MESSAGE_UPDATED, {
        messages: [rowToMessage(updated)],
      });
    }
  }

  /**
   * Count the outgoing messages for a contact that will still be sent
   * (WAITING_SESSION/READY): a row of the earlier one-to-one format never
   * encrypted stays unsent in its archive (§2.1) and does not count.
   */
  async getPendingSendCount(contactUserId: string): Promise<number> {
    const ownerUserId = this.session.userIdEncoded;
    const rows = await this.queries.messages.getSendQueue(
      ownerUserId,
      contactUserId
    );
    return rows.filter(
      r =>
        r.type === MessageType.KEEP_ALIVE ||
        r.status !== MessageStatus.WAITING_SESSION
    ).length;
  }

  // ─────────────────────────────────────────────────────────────────
  // Consumer-facing convenience methods
  // ─────────────────────────────────────────────────────────────────

  /** Get a message by its database ID */
  async get(id: number): Promise<Message | undefined> {
    const row = await this.queries.messages.getById(id);
    return row ? rowToMessage(row) : undefined;
  }

  /** Get all messages for a contact (using session owner).
   *  NOTE: This returns raw rows without UI-level filtering.
   */
  async getMessages(contactUserId: string): Promise<Message[]> {
    const rows = await this.queries.messages.getByOwnerAndContact(
      this.session.userIdEncoded,
      contactUserId
    );
    return rows.map(rowToMessage);
  }

  /** Get only user-visible messages for a contact (filtered + ordered). */
  async getVisibleMessages(contactUserId: string): Promise<Message[]> {
    const rows = await this.queries.messages.getVisibleByOwnerAndContact(
      this.session.userIdEncoded,
      contactUserId
    );
    return rows.map(rowToMessage);
  }

  /** Get all non-deleted reaction messages for a contact. */
  async getReactions(contactUserId: string): Promise<Message[]> {
    const rows = await this.queries.messages.getReactionsByOwnerAndContact(
      this.session.userIdEncoded,
      contactUserId
    );
    return rows.map(rowToMessage);
  }

  /** Send a message and await the full DB write + queue pipeline. */
  async send(message: Omit<Message, 'id'>): Promise<SendMessageResult> {
    if (this.queueManager) {
      return this.queueManager.enqueue(message.contactUserId, () =>
        this.sendMessage(message)
      );
    }
    return this.sendMessage(message);
  }

  /**
   * Send a text message (simplified).
   * Builds the Message internally, sends it via queue, and triggers state update.
   */
  async sendText(
    contactUserId: string,
    text: string,
    options?: SendTextOptions
  ): Promise<SendMessageResult> {
    const message: Omit<Message, 'id'> = {
      ownerUserId: this.session.userIdEncoded,
      contactUserId,
      content: text,
      type: MessageType.TEXT,
      direction: MessageDirection.OUTGOING,
      status: MessageStatus.WAITING_SESSION,
      timestamp: new Date(),
      ...(options?.replyTo && { replyTo: options.replyTo }),
      ...(options?.metadata && { metadata: options.metadata }),
    };
    const result = await this.send(message);
    return result;
  }

  /** Fetch and decrypt messages from the protocol (alias) */
  async fetch(): Promise<MessageResult> {
    return this.fetchMessages();
  }

  private async PerformDeleteMessage(
    message: Message,
    parentTx?: GossipSqliteTx
  ): Promise<Result<(() => void) | null, Error>> {
    if (!message.id) {
      return { success: false, error: new Error('Message ID is required') };
    }
    if (message.type === MessageType.REACTION) {
      // Reaction delete: hard-delete the row, not "[Message deleted]"
      try {
        await this.queries.messages.deleteById(message.id, parentTx);
        return {
          success: true,
          data: () => {
            this.eventEmitter.emit(SdkEventType.MESSAGE_DELETED, {
              messages: [message],
            });
          },
        };
      } catch (error) {
        return {
          success: false,
          error:
            error instanceof Error
              ? error
              : new Error(
                  'Unknown error occurred while deleting reaction message'
                ),
        };
      }
    }

    let deletedMessages: Message[] = [];
    let updatedMessages: Message[] = [];
    let discussionUpdated = false;
    const discussion = await this.queries.discussions.getByOwnerAndContact(
      message.ownerUserId,
      message.contactUserId,
      parentTx
    );
    if (!discussion) {
      return { success: false, error: new Error('Discussion not found') };
    }

    await (parentTx ?? this.queries.conn.db).transaction(
      async (trx: GossipSqliteTx) => {
        // delete the message : MessageType.DELETED '[Message deleted]' in  db
        await this.queries.messages.updateById(
          message.id!, // message.id is guaranteed to be not null because we checked it above
          {
            content: '[Message deleted]',
            type: MessageType.DELETED,
          },
          trx
        );

        if (POST_MESSAGE_TYPES.includes(message.type)) {
          // If the message to delete is the last text message in the discussion, update the discussion to the previous last text message
          if (discussion.lastMessageId === message.id) {
            const lastMessage =
              await this.queries.discussions.getLastTextMessage(
                message.contactUserId,
                trx
              );
            await this.queries.discussions.updateById(
              discussion.id,
              {
                lastMessageId: lastMessage?.id ?? null,
                lastMessageContent: lastMessage?.content ?? null,
                lastMessageTimestamp: lastMessage?.timestamp ?? null,
                updatedAt: new Date(),
              },
              trx
            );
            discussionUpdated = true;
          }

          // If deleted message is not read yet, decrement the discussion unread count
          if (
            message.status !== MessageStatus.READ &&
            message.direction === MessageDirection.INCOMING
          ) {
            await this.queries.discussions.decrementUnreadCount(
              discussion.id,
              trx
            );
            discussionUpdated = true;
          }

          // Delete all REACTION messages for this contact referencing this message
          const deletedReactionMessages = await trx
            .delete(schema.messages)
            .where(
              and(
                eq(schema.messages.contactUserId, message.contactUserId),
                eq(schema.messages.type, MessageType.REACTION),
                sql`json_extract(${schema.messages.reactionOf}, '$.originalMsgId') = ${encodeToBase64(message.messageId!)}`
              )
            )
            .returning();
          deletedMessages = deletedReactionMessages.map(rowToMessage);

          // Also update all messages REPLYING to this message by setting their replyTo to null
          const updatedMessagesDb = await trx
            .update(schema.messages)
            .set({ replyTo: null })
            .where(
              and(
                eq(schema.messages.contactUserId, message.contactUserId),
                sql`json_extract(${schema.messages.replyTo}, '$.originalMsgId') = ${encodeToBase64(message.messageId!)}`
              )
            )
            .returning();
          updatedMessages = updatedMessagesDb.map(row =>
            rowToMessage(row as MessageRow)
          );
        }
      }
    );

    // function to be called after the db transaction is committed.
    // Send events only when we are sure corresponding operation are saved in db
    const postDbCommit = () => {
      this.eventEmitter.emit(SdkEventType.MESSAGE_DELETED, {
        messages: [message, ...deletedMessages],
      });
      if (updatedMessages.length > 0) {
        this.eventEmitter.emit(SdkEventType.MESSAGE_UPDATED, {
          messages: updatedMessages,
        });
      }
      if (discussionUpdated) {
        this.eventEmitter.emit(SdkEventType.DISCUSSION_UPDATED, discussion.id);
      }
    };

    if (!parentTx) {
      // if we are not in a db transaction, we can just emit the event and return
      postDbCommit();
      return { success: true, data: null };
    } else {
      // if we are in a db transaction, we need to return a function that will be called after the transaction is committed
      return { success: true, data: postDbCommit };
    }
  }

  /**
   * Deleting a message of an archive for everyone would send the earlier
   * one-to-one format (§2.1): refused, nothing changes. Returns false.
   */
  async deleteMessage(id: number): Promise<boolean> {
    void id;
    return false;
  }

  async sendReaction(
    contactUserId: string,
    emoji: string,
    originalMsgId: Uint8Array
  ): Promise<SendMessageResult> {
    const message: Omit<Message, 'id'> = {
      ownerUserId: this.session.userIdEncoded,
      contactUserId,
      content: emoji,
      type: MessageType.REACTION,
      direction: MessageDirection.OUTGOING,
      status: MessageStatus.WAITING_SESSION,
      timestamp: new Date(),
      reactionOf: { originalMsgId },
    };
    const result = await this.send(message);
    return result;
  }

  /**
   * Editing a message of an archive would send the earlier one-to-one format
   * (§2.1): refused, nothing changes. Returns false.
   */
  async editMessage(id: number, newContent: string): Promise<boolean> {
    void id;
    void newContent;
    return false;
  }

  /**
   * Hard-delete messages that have exceeded their discussion retention duration.
   * Called periodically from the background refresh cycle.
   * Emits MESSAGE_RECEIVED if any messages were deleted to trigger UI refresh.
   */
  async deleteExpiredMessages(ownerUserId: string): Promise<void> {
    const allRows = await this.queries.discussions.getByOwner(ownerUserId);
    const withRetention = allRows.filter(
      d => d.messageRetentionDuration != null && d.messageRetentionDuration > 0
    );
    if (withRetention.length === 0) return;

    const expiredRows = await this.queries.messages.getExpiredByOwner(
      ownerUserId,
      withRetention
    );
    if (expiredRows.length === 0) return;

    await Promise.all(
      expiredRows.map(async row => {
        const result = await this.PerformDeleteMessage(rowToMessage(row));
        if (!result.success) {
          throw result.error ?? new Error('Failed to delete expired message');
        }
      })
    );
  }

  // Mark a message as read. Returns true if the message has been marked as read, false if it was already marked as read or doesn't exist.
  async markAsRead(id: number): Promise<boolean> {
    // Check current message status from DB to avoid race conditions
    const row = await this.queries.messages.getById(id);

    if (!row || row.status !== MessageStatus.DELIVERED) {
      // Message was already marked as read or doesn't exist
      return false;
    }

    const message = rowToMessage(row);

    // Perform message status update and unread count decrement atomically in a transaction
    const discussionId = await this.queries.conn.withTransaction(async tx => {
      // Update message status
      await this.queries.messages.updateById(
        id,
        { status: MessageStatus.READ },
        tx
      );

      // Atomically decrement discussion unread count
      const discussion = await this.queries.discussions.getByOwnerAndContact(
        message.ownerUserId,
        message.contactUserId,
        tx
      );
      if (!discussion || !discussion.id) {
        throw new Error('Discussion not found');
      }

      if (discussion) {
        await this.queries.discussions.decrementUnreadCount(discussion.id, tx);
      }
      return discussion.id;
    }, 'immediate');

    this.eventEmitter.emit(SdkEventType.MESSAGE_READ, id);
    this.eventEmitter.emit(SdkEventType.DISCUSSION_UPDATED, discussionId);

    return true;
  }
}
