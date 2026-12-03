import { logger } from './utils/logs.js';
/**
 * GossipSdk - SDK with clean lifecycle API
 *
 * @example
 * ```typescript
 * import { gossipSdk } from '@massalabs/gossip-sdk';
 *
 * // Initialize once at app startup
 * await gossipSdk.init({
 *   protocolBaseUrl: 'https://api.example.com',
 *   storage: { type: 'idb', name: 'gossip-db' },
 * });
 *
 * // Open session (login)
 * await gossipSdk.openSession({
 *   mnemonic: 'word1 word2 ...',
 *   onPersist: async (blob) => { /* save to db *\/ },
 * });
 *
 * // Service API — ownerUserId handled internally via session
 * await gossipSdk.contacts.add(userId, 'Bob');              // fetches keys automatically
 * await gossipSdk.discussions.startByUserId(userId, 'Bob'); // add + start + send
 * await gossipSdk.messages.sendText(contactId, 'Hello!');   // build + send + flush
 * const contacts = await gossipSdk.contacts.list();         // ownerUserId inferred
 * const discussions = await gossipSdk.discussions.list();   // ownerUserId inferred
 *
 * // Events
 * gossipSdk.on(SdkEventType.MESSAGE_RECEIVED, (msg) => { ... });
 * gossipSdk.on(SdkEventType.SESSION_REQUESTED, (discussion, contact) => { ... });
 *
 * // Logout
 * await gossipSdk.closeSession();
 * ```
 */
import {
  IMessageProtocol,
  createMessageProtocol,
} from './api/messageProtocol/index.js';
import { createAuthProtocol } from './api/authProtocol.js';
import { setProtocolBaseUrl } from './config/protocol.js';
import {
  type SdkConfig,
  type DeepPartial,
  defaultSdkConfig,
  mergeConfig,
} from './config/sdk.js';
import {
  startWasmInitialization,
  ensureWasmInitialized,
} from './wasm/loader.js';
import { generateUserKeys } from './wasm/userKeys.js';
import { SessionModule, type SessionConfigSource } from './wasm/session.js';
import {
  EncryptionKey,
  generateEncryptionKeyFromSeed,
} from './wasm/encryption.js';
import { AnnouncementService } from './services/announcement.js';
import { DiscussionService } from './services/discussion.js';
import { MessageService } from './services/message.js';
import { RefreshService } from './services/refresh.js';
import {
  AuthService,
  PUBLIC_KEY_REPUBLISH_INTERVAL_MS,
} from './services/auth.js';
import { ProfileService } from './services/profile.js';
import { ContactService } from './services/contact.js';
import { GroupService } from './services/groups.js';
import { ConversationService } from './services/conversations.js';
import { SeekerConflictHandler } from './services/seekerConflicts.js';
import {
  SELF_CONTACT_ID,
  SelfMessageService,
  reencryptSelfMessages,
} from './services/selfMessage.js';
import {
  validateUserIdFormat,
  type ValidationResult,
} from './utils/validation.js';
import { QueueManager } from './utils/queue.js';
import { encodeUserId, decodeUserId } from './utils/userId.js';
import {
  IDENTITY_DERIVATION_VERSION,
  type StorageConfig,
  MessageStatus,
} from './db/index.js';
import {
  DatabaseConnection,
  SESSION_BLOB_NAMESPACE,
  SQL_NAMESPACE,
  type AccountGenerationState,
  type SecureStorageState,
} from './db/sqlite.js';
import { Queries } from './db/queries/index.js';
import {
  type UserPublicKeys,
  SessionManagerWrapper,
  SessionStatus,
} from './wasm/bindings.js';
import {
  SdkEventEmitter,
  SdkEventType,
  type SdkEvents,
} from './core/SdkEventEmitter.js';
import { SdkPolling } from './core/SdkPolling.js';
import { debugLogEnabled, dlog } from './utils/debugLog.js';
import { errFields, hex, shortId, since } from './utils/debugFields.js';
import type {
  PortableChunkWriter,
  PortableProgressCallback,
} from './db/secure-storage-native.js';
import type { ImportedAccountPreview } from './db/secure-storage-worker-api.js';

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

export type PortableImportAuthorization = () => boolean;

export class UnreadableMessagingSessionError extends Error {
  constructor() {
    super(
      '[GossipSdk] Failed to load encrypted session. Please provide a valid encryptedSession and encryptionKey.'
    );
    this.name = 'UnreadableMessagingSessionError';
  }
}

export class MessagingSessionRecoveryRequiredError extends Error {
  constructor(readonly reason: 'missing' | 'unreadable') {
    super('Messaging sessions could not be restored');
    this.name = 'MessagingSessionRecoveryRequiredError';
  }
}

export class PortableImportTerminalError extends Error {
  readonly cause: unknown;

  constructor(message: string, options?: { cause?: unknown }) {
    super(message);
    this.name = 'PortableImportTerminalError';
    this.cause = options?.cause;
  }
}

export interface PortableImportCandidate {
  push(chunk: Uint8Array): Promise<void>;
  finishValidation(): Promise<void>;
  authenticate(password: Uint8Array): Promise<ImportedAccountPreview | null>;
  install(
    admitPasswords: (
      admit: (password: Uint8Array) => Promise<void>
    ) => void | Promise<void>
  ): Promise<void>;
  abort(): Promise<void>;
}

export enum SdkStatus {
  UNINITIALIZED = 'uninitialized',
  INITIALIZED = 'initialized',
  SESSION_OPEN = 'session_open',
}

async function generateIdentityUserKeysV1(mnemonic: string) {
  return generateUserKeys(mnemonic);
}

async function generateVersionedIdentityUserKeys(
  mnemonic: string,
  identityDerivationVersion: number
) {
  if (identityDerivationVersion !== IDENTITY_DERIVATION_VERSION) {
    throw new Error('Unsupported identity derivation version');
  }
  return generateIdentityUserKeysV1(mnemonic);
}

export interface GossipSdkInitOptions {
  /** Protocol API base URL (shorthand for config.protocol.baseUrl) */
  protocolBaseUrl?: string;
  /** SDK configuration (optional - uses defaults if not provided) */
  config?: DeepPartial<SdkConfig>;
  /** SQLite storage backend. Defaults to in-memory. */
  storage?: StorageConfig;
  /**
   * Transport for messages and announcements. Defaults to the REST node at
   * the configured base URL; pass a CompositeMessageProtocol to add others.
   */
  messageProtocol?: IMessageProtocol;
}

export interface OpenSessionOptions {
  /** BIP39 mnemonic phrase */
  mnemonic: string;
  /** Frozen mnemonic-to-identity derivation suite. */
  identityDerivationVersion?: number;
  /** Existing encrypted session blob (for restoring session) */
  encryptedSession?: Uint8Array;
  /** Encryption key for decrypting session and storage. Will be created if not provided. */
  encryptionKey?: EncryptionKey;
  /** Callback when session state changes (for persistence) */
  onPersist?: (
    encryptedBlob: Uint8Array,
    encryptionKey: EncryptionKey
  ) => Promise<void>;
  /**
   * Custom session configuration (optional, uses defaults if not provided).
   * Pass a function to have it applied to restored sessions as well.
   */
  sessionConfig?: SessionConfigSource;
  /**
   * Auto-start the polling loop (messages / announcements / session
   * refresh) after the session is open. Defaults to `true` for
   * backwards compatibility. Pass `false` during multi-step flows
   * like secure-storage onboarding, where the app opens several
   * sessions in sequence and must not poll until the user is fully
   * authenticated.
   */
  autoStartPolling?: boolean;
  /**
   * The account comes from a copy of its storage imported into a new
   * generation (a backup): the sessions of `encryptedSession` may have moved
   * on elsewhere, and their next seekers be already used. Every session is
   * given up as the state is loaded, before anything can be sent, except
   * the contact requests still waiting for this user's answer; then call
   * `rebuildMessagingSessions`.
   */
  sessionReset?: boolean;
  /**
   * Publish the session public key while opening. Defaults to `true`.
   * Set to `false` only for tentative in-memory/onboarding sessions whose
   * identity must not become externally visible before a later durable commit.
   */
  publishPublicKey?: boolean;
}

// ─────────────────────────────────────────────────────────────────────────────
// SDK State
// ─────────────────────────────────────────────────────────────────────────────

type SdkStateUninitialized = { status: SdkStatus.UNINITIALIZED };

type SdkStateInitialized = {
  status: SdkStatus.INITIALIZED;
  messageProtocol: IMessageProtocol;
  config: SdkConfig;
};

type SdkStateSessionOpen = {
  status: SdkStatus.SESSION_OPEN;
  messageProtocol: IMessageProtocol;
  config: SdkConfig;
  session: SessionModule;
  encryptionKey?: EncryptionKey;
  onPersist?: (
    encryptedBlob: Uint8Array,
    encryptionKey: EncryptionKey
  ) => Promise<void>;
};

type SdkState =
  | SdkStateUninitialized
  | SdkStateInitialized
  | SdkStateSessionOpen;

// ─────────────────────────────────────────────────────────────────────────────
// SDK Class
// ─────────────────────────────────────────────────────────────────────────────

class GossipSdk {
  private state: SdkState = { status: SdkStatus.UNINITIALIZED };

  // Database — each instance owns its own connection + query set
  private _conn: DatabaseConnection | null = null;
  private _queries: Queries | null = null;

  // Core components
  private eventEmitter = new SdkEventEmitter();
  private pollingManager = new SdkPolling();
  private messageQueues = new QueueManager();

  // Services — profile is created at init(), others at openSession()
  private _auth: AuthService | null = null;
  private _profile: ProfileService | null = null;
  private _announcement: AnnouncementService | null = null;
  private _discussion: DiscussionService | null = null;
  private _message: MessageService | null = null;
  private _refresh: RefreshService | null = null;
  /** Announces the wanted seekers again when a session changes. */
  private _seekersChangedListener: (() => void) | null = null;
  private _wantedSeekersListener: ((seekers: Uint8Array[]) => void) | null =
    null;
  private _contact: ContactService | null = null;
  private _selfMessage: SelfMessageService | null = null;
  private _groups: GroupService | null = null;
  private _conversations: ConversationService | null = null;

  private createProfileService(queries: Queries): ProfileService {
    return new ProfileService(queries, async userId => {
      try {
        await this._auth?.persistPendingPublicationTimestamp(userId, queries);
      } catch (error) {
        // The profile upsert is already durable. Keep the confirmed timestamp
        // pending for the publication scheduler instead of falsely rejecting
        // a successful public profile mutation.
        this.eventEmitter.emit(SdkEventType.ERROR, {
          error: error instanceof Error ? error : new Error(String(error)),
          context: 'persistPublicKeyPublicationTimestamp',
        });
      }
    });
  }

  // Public-key publication is session-scoped. One immediate attempt is
  // followed by due-time refreshes; failed attempts retry and the browser's
  // online event triggers an immediate opportunity.
  private static readonly PUBLIC_KEY_PUBLICATION_RETRY_MS = 60_000;
  private _publicKeyPublicationTimer: ReturnType<typeof setTimeout> | null =
    null;
  private _publicKeyOnlineHandler: (() => void) | null = null;
  private _publicKeyPublicationGeneration = 0;

  // ─── Session persist debouncer ──────────────────────────────────
  //
  // The SessionModule WASM calls our persist callback before every network
  // send. Each persist writes the (growing) session blob to userProfile via
  // the encrypted SQLite VFS, which costs 400-500 ms per call. Awaiting it
  // synchronously inside sendMessage adds ~1.4 s of latency per message.
  //
  // Instead, we coalesce: the callback returns immediately, marks the
  // state dirty, and schedules a flush 500 ms later. The latest blob
  // overrides any previous queued blob (debouncing), so a burst of N
  // sendMessage calls produces at most one persist per 500 ms window.
  //
  // `closeSession()` calls `flushSessionPersistSync()` to drain the
  // pending state synchronously before destroying the session, so we
  // never lose data on a graceful shutdown. On a crash, we lose at most
  // 500 ms of session state — recoverable via re-fetching announcements.
  private static readonly DEFAULT_PERSIST_DEBOUNCE_MS = 500;
  /** Initial back-off after a failed persist (doubles up to the cap). */
  private static readonly PERSIST_RETRY_BASE_MS = 500;
  /** Cap for the exponential persist back-off. */
  private static readonly PERSIST_RETRY_MAX_MS = 30_000;
  /**
   * Maximum drain iterations in `flushSessionPersistSync`. Bounds the
   * worst case at ~16 * 500 ms = 8 s, which covers any realistic
   * graceful-shutdown re-dirty cascade. The bound is a bug-guard
   * (defends against a persist callback that itself dirties state in
   * a loop), not a steady-state path.
   */
  private static readonly MAX_PERSIST_DRAIN_LOOPS = 16;
  private _persistDebounceMs = GossipSdk.DEFAULT_PERSIST_DEBOUNCE_MS;
  private _persistDirty = false;
  private _persistInFlight = false;
  private _persistTimer: ReturnType<typeof setTimeout> | null = null;
  private _persistInFlightPromise: Promise<void> | null = null;
  /** Back-off state after a failed persist; reset on every success. */
  private _persistBackoffMs = 0;
  /** Single-flight latch for `init()` — see `init` for the rationale. */
  private _initPromise: Promise<GossipSdk> | null = null;
  private _portableExportActive = false;
  private _portableExportTerminal = false;
  private _portableImportActive = false;
  private _portableImportTerminal = false;
  private _portableImportStartupCleanup = false;
  private _portableImportBeginActive = false;
  private _lifecycleCloseActive = false;
  private _accountLifecycleActive = false;

  private reserveAccountLifecycle(): () => void {
    if (this._portableExportActive || this._portableExportTerminal) {
      throw new Error(
        'This SDK runtime ended for portable export; reload first'
      );
    }
    if (this._portableImportActive || this._portableImportTerminal) {
      throw new Error(
        'This SDK runtime ended for portable import; reload first'
      );
    }
    if (this._lifecycleCloseActive || this._accountLifecycleActive) {
      throw new Error('SDK account lifecycle operation is already active');
    }
    this._accountLifecycleActive = true;
    return () => {
      this._accountLifecycleActive = false;
    };
  }

  // ─────────────────────────────────────────────────────────────────
  // Lifecycle
  // ─────────────────────────────────────────────────────────────────

  /**
   * Initialize the SDK. Call once at app startup.
   */
  async init(options: GossipSdkInitOptions): Promise<GossipSdk> {
    if (this.state.status !== SdkStatus.UNINITIALIZED) {
      if (import.meta.env?.DEV) {
        logger.warn('[GossipSdk] Already initialized');
      }
      return this;
    }

    // Single-flight latch. `this.state.status` only flips to INITIALIZED
    // after the `await DatabaseConnection.create()` in `_doInit`, so two
    // init() calls racing on the SAME instance would both pass the guard
    // above and each open the DB — which native secure-storage rejects via
    // redb's exclusive lock (DatabaseAlreadyOpen). Assigning the promise
    // synchronously, before any await, closes that window; concurrent
    // callers await the one init.
    //
    // Scope: this only dedupes concurrent inits on one instance. It does
    // NOT cover a fresh WebView/Activity reusing a still-open
    // process-global native handle (the notification-relaunch case) — a new
    // instance has its own latch. That case is handled in the native
    // layer's idempotent `init_native`.
    if (this._initPromise) {
      return this._initPromise;
    }
    const initPromise = this._doInit(options);
    this._initPromise = initPromise;
    try {
      return await initPromise;
    } catch (err) {
      // A failed init must not poison retries — clear the latch. Guarded
      // by identity: if a destroy() + fresh init() interleaved between
      // the rejection and this catch, the latch now belongs to the newer
      // init and must survive.
      if (this._initPromise === initPromise) {
        this._initPromise = null;
      }
      throw err;
    }
  }

  private async _doInit(options: GossipSdkInitOptions): Promise<GossipSdk> {
    if (import.meta.env?.DEV) {
      logger.info('[GossipSdk] Initializing SDK');
    }

    // Merge config with defaults
    const config = mergeConfig(options.config);

    // Configure protocol URL (prefer explicit option, then config)
    const baseUrl = options.protocolBaseUrl ?? config.protocol.baseUrl;
    if (baseUrl) {
      setProtocolBaseUrl(baseUrl);
    }

    // Start WASM initialization
    startWasmInitialization();

    if (import.meta.env?.DEV) {
      logger.info('[GossipSdk] Initializing SQLite');
    }
    this._conn = await DatabaseConnection.create({ storage: options.storage });

    try {
      // Defer queries/profile when the database needs an unlock first.
      if (this._conn.isOpen) {
        this._queries = new Queries(this._conn);
      }

      if (import.meta.env?.DEV) {
        logger.info('[GossipSdk] SQLite initialized');
      }
      // Create message protocol
      const messageProtocol =
        options.messageProtocol ?? createMessageProtocol();

      // Create services that don't need a session
      this._auth = new AuthService(createAuthProtocol());
      this._profile = this._queries
        ? this.createProfileService(this._queries)
        : null;

      this.state = {
        status: SdkStatus.INITIALIZED,
        messageProtocol,
        config,
      };

      // Transports that ask other nodes for our messages (a mesh node's
      // wanted list) follow the seekers the message fetch settles on.
      if (messageProtocol.setWantedSeekers) {
        this._wantedSeekersListener = seekers => {
          // also the seekers peers will most likely use next, so a slow
          // transport can bring several messages in one round trip, and
          // where peers would address a re-announcement to us
          const session =
            this.state.status === SdkStatus.SESSION_OPEN
              ? this.state.session
              : undefined;
          // both only for a mesh: they would let an internet node link
          // contacts, and polling serves the next seeker alone well enough
          const meshExtras =
            session && messageProtocol.isMeshEnabled?.()
              ? [
                  ...session.getMessageBoardLookaheadKeys(),
                  ...session.getReannouncementMailboxKeys(),
                ]
              : [];
          // local-only on the mesh, so that no bridge asks the internet
          messageProtocol
            .setWantedSeekers?.(seekers, meshExtras)
            .catch(error => {
              logger.warn('[GossipSdk] failed to update wanted seekers', error);
            });
        };
        this.eventEmitter.on(
          SdkEventType.SEEKERS_UPDATED,
          this._wantedSeekersListener
        );
      }

      return this;
    } catch (err) {
      // A failure after the DB opened must release the handle before the
      // error propagates: `init()` clears its latch on failure, and the
      // retry's `DatabaseConnection.create()` would otherwise hit the
      // still-open handle — the same DatabaseAlreadyOpen boot error the
      // single-flight latch exists to prevent. `_queries` is reset too:
      // a retry on locked storage (`isOpen === false`) skips reassigning
      // it and must not keep queries bound to the released connection.
      const conn = this._conn;
      this._conn = null;
      this._queries = null;
      if (conn) {
        try {
          await conn.close();
        } catch {
          // Best effort — the original init failure is the actionable
          // error, not the close's.
        }
      }
      throw err;
    }
  }

  /**
   * Open a session (login).
   * Generates keys from mnemonic and initializes session.
   */
  /**
   * Testing hook: shorten or lengthen the session-persist debounce window.
   * Must be called while no session is open.
   */
  setPersistDebounceMsForTesting(ms: number): void {
    if (this.state.status === SdkStatus.SESSION_OPEN) {
      throw new Error('Cannot change persist debounce while a session is open');
    }
    this._persistDebounceMs = ms;
  }

  async openSession(options: OpenSessionOptions): Promise<void> {
    if (this._portableImportActive || this._portableImportTerminal) {
      throw new Error('Cannot open a session during or after portable import');
    }
    if (this._portableExportTerminal) {
      throw new Error(
        'This SDK runtime ended for portable export; reload first'
      );
    }
    if (this.state.status === SdkStatus.UNINITIALIZED) {
      throw new Error('SDK not initialized. Call init() first.');
    }

    if (this.state.status === SdkStatus.SESSION_OPEN) {
      throw new Error('Session already open. Call closeSession() first.');
    }

    // Invariant: a session can only be opened when secure storage is
    // unlocked (or when the connection is not a secure-storage one, in
    // which case storageState is null). Without this guard, the first
    // query after openSession would crash on a locked DB - and worse,
    // we would reach SESSION_OPEN + storageState='locked', a state the
    // rest of the SDK assumes unreachable.
    const storageState = this._conn?.storageState;
    if (storageState === 'locked' || storageState === 'empty') {
      throw new Error(
        'Secure storage must be unlocked before opening a session. ' +
          'Call secureStorageUnlock() or secureStorageCreate() first.'
      );
    }

    const identityDerivationVersion =
      options.identityDerivationVersion ?? IDENTITY_DERIVATION_VERSION;
    if (identityDerivationVersion !== IDENTITY_DERIVATION_VERSION) {
      throw new Error('Unsupported identity derivation version');
    }

    const releaseLifecycle = this.reserveAccountLifecycle();
    const openStarted = performance.now();
    const initializedState = this.state;
    const ownsEncryptionKey = options.encryptionKey === undefined;
    let encryptionKey: EncryptionKey | undefined;
    let session: SessionModule | undefined;
    let committed = false;

    try {
      // Derive encryption key from mnemonic when not provided.
      encryptionKey =
        options.encryptionKey ??
        (await generateEncryptionKeyFromSeed(
          options.mnemonic,
          new Uint8Array(32).fill(0)
        ));

      const { messageProtocol } = initializedState;

      // Ensure WASM is ready
      await ensureWasmInitialized();

      // Validate that encryptedSession can be decrypted with the provided key
      if (options.encryptedSession) {
        try {
          const sessionManager = SessionManagerWrapper.from_encrypted_blob(
            options.encryptedSession,
            encryptionKey
          );
          // We only create this wrapper for validation, free it immediately
          sessionManager.free();
        } catch {
          throw new UnreadableMessagingSessionError();
        }
      }

      // Generate keys from mnemonic
      const keysStarted = performance.now();
      const userKeys = await generateVersionedIdentityUserKeys(
        options.mnemonic,
        identityDerivationVersion
      );
      if (debugLogEnabled()) {
        try {
          const pk = userKeys.public_keys();
          const sk = userKeys.secret_keys();
          const userId = pk.derive_id();
          dlog(
            'crypto',
            'account.keys',
            {
              user: shortId(userId),
              derivation: identityDerivationVersion,
              restoredSession: !!options.encryptedSession,
              sessionReset: !!options.sessionReset,
            },
            {
              lvl: 'info',
              dur: since(keysStarted),
              c: { userId: hex(userId) },
              s: {
                mnemonic: options.mnemonic,
                storageKey: hex(encryptionKey.to_bytes()),
                publicKeys: hex(pk.to_bytes()),
                secretKeys: hex(sk.to_bytes()),
              },
            }
          );
          pk.free();
          sk.free();
        } catch {
          // Only a log.
        }
      }

      // Create session with persistence callback.
      //
      // The callback is awaited by the session module before each network
      // send. We coalesce persists into a 500 ms-debounced background flush
      // so the await resolves instantly: `handleSessionPersist` only marks
      // the state dirty and schedules the actual write. See the
      // `_persistDirty`/`flushPersist` machinery below and `closeSession`
      // for the synchronous drain.
      try {
        session = new SessionModule(
          userKeys,
          async () => {
            this.handleSessionPersist();
          },
          options.sessionConfig
        );
      } finally {
        // SessionModule extracts independent key wrappers; the combined bundle
        // contains a second serialized copy of the secret identity material.
        userKeys.free();
      }

      // Restore existing session state if provided
      if (options.encryptedSession) {
        session.load(options.encryptedSession, encryptionKey);
      }
      if (options.sessionReset) {
        for (const peer of session.peerList()) {
          if (session.peerSessionStatus(peer) !== SessionStatus.PeerRequested) {
            await session.peerDiscard(peer);
          }
        }
      }

      // Get config from initialized state
      const { config } = this.state;

      // Create services with config (refreshService will be set after creation)
      const queries = this._queries!;

      this._announcement = new AnnouncementService(
        messageProtocol,
        session,
        this.eventEmitter,
        config,
        queries
      );

      this._discussion = new DiscussionService(
        this._announcement,
        session,
        this.eventEmitter,
        queries
      );

      this._message = new MessageService(
        messageProtocol,
        session,
        this.eventEmitter,
        config,
        queries
      );
      // Wire the immediate-persist callback so the send hot path can
      // run the session-blob persist in parallel with the network write
      // (see `MessageService.processSendQueueForContact`). Done as a
      // setter rather than a constructor arg to avoid a circular
      // dependency on `this` during MessageService construction.
      this._message.setPersistFlusher(() => this.awaitPendingPersist());
      // A send refused at a seeker the server already holds renews the
      // session with that peer (one-to-one and group sends alike).
      const seekerConflicts = new SeekerConflictHandler(
        session,
        queries,
        this._discussion,
        this.eventEmitter
      );
      this._message.setSeekerConflictHandler(seekerConflicts);

      // Same plumbing for the incoming-announcement path: forces the
      // session-blob persist between the Rust state mutation and the
      // SQL inserts so a crash in between can't leave an orphan
      // Discussion. See `AnnouncementService._processIncomingAnnouncement`
      // for rationale.
      this._announcement.setPersistFlusher(() => this.awaitPendingPersist());

      this._refresh = new RefreshService(
        this._message,
        this._discussion,
        this._announcement,
        session,
        this.eventEmitter,
        queries,
        this.config
      );

      this._selfMessage = new SelfMessageService(
        queries,
        session.userIdEncoded,
        encryptionKey
      );
      await this._selfMessage.ensureDiscussionExists();

      // Now set refreshService on services (circular dependency resolved via setter)
      this._discussion.setRefreshService(this._refresh);
      this._announcement.setRefreshService(this._refresh);

      // Reset any messages stuck in SENDING status to WAITING_SESSION
      // This handles app crash/close during message send
      await this.resetStuckSendingMessages(session.userIdEncoded);

      // Update SDK state to reflect the newly opened session.
      this.state = {
        status: SdkStatus.SESSION_OPEN,
        messageProtocol,
        config,
        session,
        encryptionKey,
        onPersist: options.onPersist,
      };

      // Wire up cross-service dependencies
      this._contact = new ContactService(
        session,
        queries,
        this._auth!,
        this.eventEmitter
      );
      this._message.setQueueManager(this.messageQueues);
      this._discussion.setAuthService(this._auth!);

      // Group chats: the engine opens from the account's group records. A
      // failure leaves groups unavailable without failing the login.
      const groups = new GroupService(
        session,
        messageProtocol,
        queries,
        this.eventEmitter,
        config,
        () => this.persistSessionDurably()
      );
      groups.setSeekerConflictHandler(seekerConflicts);
      try {
        await groups.open();
        this._groups = groups;
        this._message.setGroupPlaintextHandler((from, plaintext) =>
          groups.handlePlaintext(from, plaintext)
        );
        // Conversations: archives, direct chats and connections (§5.12).
        const discussions = this._discussion;
        const conversations = new ConversationService(
          session,
          queries,
          this.eventEmitter,
          groups,
          discussions
        );
        this._conversations = conversations;
        discussions.setOnContactAccepted(peer =>
          conversations.contactRequestAccepted(peer)
        );
        this._announcement.setConnectionPolicy({
          isCoMember: peer => conversations.isCoMember(peer),
          accept: async peer => {
            await discussions.createSessionForContact(peer, new Uint8Array(0));
          },
          // A contact request founds no chat (§5.12): nothing to do once
          // an announcement is read.
          processed: async () => undefined,
        });
        void conversations.start();
      } catch (error) {
        dlog('engine', 'engine.open.failed', errFields(error), {
          lvl: 'error',
        });
        await groups.close();
        // A generic error: the engine's own message may name records.
        this.eventEmitter.emit(SdkEventType.ERROR, {
          error: new Error('The group engine could not be opened'),
          context: 'groups.open',
        });
      }

      // Auto-start polling if enabled in config AND the caller didn't opt
      // out via `autoStartPolling: false`. The opt-out is used by the app
      // during multi-account onboarding, where we open each account's
      // session just long enough to write its profile — polling during
      // that window would race with session switches.
      // What a transport answers after its fetch returned (a slow backend
      // while the mesh answered) is taken like what a mesh node pushes.
      messageProtocol.onLateMessages?.(messages => {
        this._message?.ingestMessages(messages).catch(() => undefined);
      });

      // A mesh node waits on the seekers it was given: they are given again
      // as soon as they change, not at the end of the next message fetch,
      // which may wait for a slow backend. The same listener applies the
      // local-only rules as after a fetch.
      if (this._wantedSeekersListener) {
        this._message.setWantedSeekersUpdater(this._wantedSeekersListener);
        const message = this._message;
        this._seekersChangedListener = () => message.announceWantedSeekers();
        this.eventEmitter.on(
          SdkEventType.SESSION_STATUS_CHANGED,
          this._seekersChangedListener
        );
        this.eventEmitter.on(
          SdkEventType.SESSION_RENEWED,
          this._seekersChangedListener
        );
        // at login too, unless the caller opens the session only briefly
        // (multi-account onboarding), when nothing must run in the background
        if (options.autoStartPolling !== false) message.announceWantedSeekers();
      }

      if (config.polling.enabled && options.autoStartPolling !== false) {
        this.startPolling();
      }

      // Start publication only after every fallible session-opening step has
      // committed. Tentative onboarding explicitly opts out and the app starts
      // it after its own profile save has committed.
      if (options.publishPublicKey !== false) {
        this.startPublicKeyPublication();
      }
      committed = true;
      dlog(
        'sdk',
        'session.open',
        {
          user: shortId(session.userId),
          groups: this._groups !== null,
          polling: config.polling.enabled && options.autoStartPolling !== false,
        },
        { lvl: 'info', dur: since(openStarted) }
      );
    } catch (error) {
      dlog('sdk', 'session.open.failed', errFields(error), {
        lvl: 'error',
        dur: since(openStarted),
      });
      if (!committed) {
        this.stopPublicKeyPublication();
        this.pollingManager.stop();
        initializedState.messageProtocol.onLateMessages?.(null);
        this.stopSeekersChangedListener();
        session?.dispose();
        if (ownsEncryptionKey) encryptionKey?.free();
        this._announcement = null;
        this._discussion = null;
        this._message = null;
        this._refresh = null;
        this._contact = null;
        this._selfMessage = null;
        this._conversations?.stop();
        this._conversations = null;
        await this._groups?.close();
        this._groups = null;
        this.messageQueues.clear();
        if (this._persistTimer !== null) {
          clearTimeout(this._persistTimer);
          this._persistTimer = null;
        }
        this._persistDirty = false;
        this._persistInFlight = false;
        this._persistInFlightPromise = null;
        this._persistBackoffMs = 0;
        this.state = initializedState;
      }
      throw error;
    } finally {
      releaseLifecycle();
    }
  }

  private stopSeekersChangedListener(): void {
    if (!this._seekersChangedListener) return;
    this.eventEmitter.off(
      SdkEventType.SESSION_STATUS_CHANGED,
      this._seekersChangedListener
    );
    this.eventEmitter.off(
      SdkEventType.SESSION_RENEWED,
      this._seekersChangedListener
    );
    this._seekersChangedListener = null;
  }

  /**
   * Tells the SDK that the device's network changed (a connection came or
   * went), from the platform's network observer. A backend skipped after a
   * network failure while the mesh carried the traffic is asked again at
   * once, and what only the mesh took is posted to it now rather than at its
   * next retry. Does nothing without an open session but the first part.
   */
  networkChanged(): void {
    if (this.state.status === SdkStatus.UNINITIALIZED) return;
    this.state.messageProtocol.networkChanged?.();
    void this._groups?.networkChanged().catch(() => undefined);
  }

  /**
   * Start the session-scoped public-key publisher after consumer-side login
   * persistence has committed. Safe to call more than once: prior timers and
   * listeners are replaced, while AuthService coalesces any in-flight post.
   */
  startPublicKeyPublication(): void {
    const state = this.requireSession();
    this.stopPublicKeyPublication();

    const generation = this._publicKeyPublicationGeneration;
    const publicKeyBytes = new Uint8Array(state.session.ourPk.to_bytes());
    const userId = state.session.userIdEncoded;
    const queries = this._queries!;

    const schedule = (delayMs: number) => {
      if (
        generation !== this._publicKeyPublicationGeneration ||
        this.state.status !== SdkStatus.SESSION_OPEN
      ) {
        return;
      }
      if (this._publicKeyPublicationTimer !== null) {
        clearTimeout(this._publicKeyPublicationTimer);
      }
      const delay = Number.isFinite(delayMs)
        ? Math.max(0, delayMs)
        : PUBLIC_KEY_REPUBLISH_INTERVAL_MS;
      const timer = setTimeout(() => {
        this._publicKeyPublicationTimer = null;
        void publish();
      }, delay);
      this._publicKeyPublicationTimer = timer;

      // A session may be used by short-lived Node automation with polling
      // disabled. Keep publication scheduled while the process has other work,
      // but do not let this timer alone keep Node alive for up to 24 hours.
      const nodeTimer = timer as typeof timer & { unref?: () => void };
      nodeTimer.unref?.();
    };

    const publish = async () => {
      if (
        generation !== this._publicKeyPublicationGeneration ||
        this.state.status !== SdkStatus.SESSION_OPEN ||
        this.state.session.userIdEncoded !== userId
      ) {
        return;
      }

      try {
        const nextDelay = await this._auth!.publishPublicKeyBytes(
          publicKeyBytes,
          userId,
          queries
        );
        schedule(nextDelay);
      } catch (error) {
        this.eventEmitter.emit(SdkEventType.ERROR, {
          error: error instanceof Error ? error : new Error(String(error)),
          context: 'publishPublicKey',
        });
        schedule(GossipSdk.PUBLIC_KEY_PUBLICATION_RETRY_MS);
      }
    };

    this._publicKeyOnlineHandler = () => {
      if (this._publicKeyPublicationTimer !== null) {
        clearTimeout(this._publicKeyPublicationTimer);
        this._publicKeyPublicationTimer = null;
      }
      void publish();
    };
    if (typeof globalThis.addEventListener === 'function') {
      globalThis.addEventListener('online', this._publicKeyOnlineHandler);
    }
    void publish();
  }

  private stopPublicKeyPublication(): void {
    this._publicKeyPublicationGeneration += 1;
    if (this._publicKeyPublicationTimer !== null) {
      clearTimeout(this._publicKeyPublicationTimer);
      this._publicKeyPublicationTimer = null;
    }
    if (
      this._publicKeyOnlineHandler &&
      typeof globalThis.removeEventListener === 'function'
    ) {
      globalThis.removeEventListener('online', this._publicKeyOnlineHandler);
    }
    this._publicKeyOnlineHandler = null;
  }

  /**
   * Close the current session (logout).
   * The database connection is kept open so a new session can be opened.
   * Call `destroy()` to release the database connection entirely.
   */
  private async closeSessionInternal(
    forceSecureNamespacePersistence = false
  ): Promise<void> {
    if (this.state.status !== SdkStatus.SESSION_OPEN) {
      return;
    }

    // Stop session-scoped background work first.
    this.stopPublicKeyPublication();
    this.pollingManager.stop();
    this.state.messageProtocol.onLateMessages?.(null);
    this._message?.setWantedSeekersUpdater(null);
    this.stopSeekersChangedListener();

    // The group engine before the session state is drained or frozen: its
    // last operation may still encrypt and persist (bounded wait), and it
    // frees its copy of the signing key. `close` never throws.
    this._message?.setGroupPlaintextHandler(null);
    this._conversations?.stop();
    this._conversations = null;
    this._discussion?.setOnContactAccepted(undefined);
    this._announcement?.setConnectionPolicy(undefined);
    await this._groups?.close();
    this._groups = null;

    if (forceSecureNamespacePersistence && this._conn?.isSecureStorage) {
      let persistedStableState = false;
      for (
        let attempt = 0;
        attempt < GossipSdk.MAX_PERSIST_DRAIN_LOOPS;
        attempt++
      ) {
        if (this._persistTimer !== null) {
          clearTimeout(this._persistTimer);
          this._persistTimer = null;
        }
        if (this._persistInFlightPromise) {
          await this._persistInFlightPromise;
        }
        // Any SessionModule callback that lands while the async namespace write
        // is in flight sets this flag again, forcing another exact snapshot.
        this._persistDirty = false;
        const { encryptionKey, session } = this.state;
        if (!encryptionKey) {
          throw new Error('Cannot export without a messaging-session key');
        }
        const blob = session.toEncryptedBlob(encryptionKey);
        try {
          await this._conn.secureStorageReplaceNamespaceData(
            SESSION_BLOB_NAMESPACE,
            blob
          );
        } finally {
          blob.fill(0);
        }
        if (!this._persistDirty && this._persistInFlightPromise === null) {
          persistedStableState = true;
          break;
        }
      }
      if (!persistedStableState) {
        throw new Error(
          'Unable to freeze the latest messaging session state for export'
        );
      }
    } else {
      // Ordinary logout retains consumer callback semantics and drains its
      // debounced writes before tearing down the session.
      await this.flushSessionPersistSync();
    }

    // Cleanup the manager and both identity-key wrappers deterministically.
    this.state.session.dispose();

    // Free the encryption key WASM object to zero its memory before dropping
    this.state.encryptionKey?.free();

    // Clear services
    this._announcement = null;
    this._discussion = null;
    this._message = null;
    this._refresh = null;
    this._contact = null;
    this._selfMessage = null;

    // Clear message queues
    this.messageQueues.clear();

    // Stop asking other nodes for the closed account's messages
    this.state.messageProtocol.setWantedSeekers?.([]).catch(error => {
      logger.warn('[GossipSdk] failed to clear wanted seekers', error);
    });

    // Reset to initialized state
    this.state = {
      status: SdkStatus.INITIALIZED,
      messageProtocol: this.state.messageProtocol,
      config: this.state.config,
    };
  }

  async closeSession(): Promise<void> {
    if (this._portableImportActive) {
      throw new Error('Cannot close a session during portable import');
    }
    if (this._portableExportActive) {
      throw new Error('Cannot close session during portable export');
    }
    if (this._lifecycleCloseActive || this._accountLifecycleActive) {
      throw new Error('SDK lifecycle operation is already active');
    }
    this._lifecycleCloseActive = true;
    try {
      await this.closeSessionInternal();
    } finally {
      this._lifecycleCloseActive = false;
    }
  }

  /**
   * Close the session and release the database connection.
   * After calling this, the instance cannot be reused — create a new one.
   */
  async destroy(): Promise<void> {
    if (this._portableImportActive) {
      throw new Error('Cannot destroy SDK during portable import');
    }
    if (this._portableExportActive) {
      throw new Error('Cannot destroy SDK during portable export');
    }
    if (this._lifecycleCloseActive || this._accountLifecycleActive) {
      throw new Error('SDK lifecycle operation is already active');
    }
    this._lifecycleCloseActive = true;
    try {
      await this.closeSessionInternal();
      if (this._wantedSeekersListener) {
        this.eventEmitter.off(
          SdkEventType.SEEKERS_UPDATED,
          this._wantedSeekersListener
        );
        this._wantedSeekersListener = null;
      }
      this._queries = null;
      if (this._conn) {
        await this._conn.close();
        this._conn = null;
      }
      this.state = { status: SdkStatus.UNINITIALIZED };
    } finally {
      this._lifecycleCloseActive = false;
    }
    this._initPromise = null;
  }

  // ─────────────────────────────────────────────────────────────────
  // Session Info
  // ─────────────────────────────────────────────────────────────────

  /** Current user ID (encoded). Throws if no session is open. */
  get userId(): string {
    const state = this.requireSession();
    return state.session.userIdEncoded;
  }

  /** Current user ID (raw bytes). Throws if no session is open. */
  get userIdBytes(): Uint8Array {
    const state = this.requireSession();
    return state.session.userId;
  }

  /**
   * User's public keys, borrowed from the active session.
   *
   * The returned WASM wrapper remains valid only until `closeSession()` or
   * `destroy()` begins disposing that session. Callers must not retain or use
   * it after logout and must not free it themselves.
   *
   * @throws If no session is open.
   */
  get publicKeys(): UserPublicKeys {
    const state = this.requireSession();
    return state.session.ourPk;
  }

  /** Whether a session is currently open */
  get isSessionOpen(): boolean {
    return this.state.status === SdkStatus.SESSION_OPEN;
  }

  /** Whether SDK is initialized */
  get isInitialized(): boolean {
    return this.state.status !== SdkStatus.UNINITIALIZED;
  }

  get queries(): Queries {
    if (!this._queries) {
      if (this._conn?.storageState === 'locked') {
        throw new Error(
          'Secure storage is locked. Call secureStorageUnlock() first.'
        );
      }
      throw new Error('SDK not initialized. Call init() first.');
    }
    return this._queries;
  }

  /** Clear all database tables. */
  async clearAllTables(): Promise<void> {
    if (!this._conn) {
      throw new Error('SDK not initialized. Call init() first.');
    }
    await this._conn.clearAllTables();
  }

  /** Delete only the data belonging to a specific account. */
  async clearAccountData(userId: string): Promise<void> {
    if (!this._conn) {
      throw new Error('SDK not initialized. Call init() first.');
    }
    await this._conn.clearAccountData(userId);
  }

  /** Clear only conversation-related tables (messages, discussions, contacts). */
  async clearConversationTables(): Promise<void> {
    if (!this._conn) {
      throw new Error('SDK not initialized. Call init() first.');
    }
    await this._conn.clearConversationTables();
  }

  /**
   * Get encrypted session blob for persistence.
   * Throws if no session is open.
   */
  getEncryptedSession(): Uint8Array {
    const state = this.requireSession();
    if (!state.encryptionKey) {
      throw new Error('No encryption key found. Call openSession() first.');
    }
    return state.session.toEncryptedBlob(state.encryptionKey);
  }

  /**
   * Opens a new session with every peer a discussion was accepted with (the
   * contacts and the automatic connections), with a new announcement to
   * each, after the sessions were given up (`sessionReset`) or lost. Queued
   * messages are kept and sent once each session is active. The caller
   * persists the session state afterwards.
   */
  async rebuildMessagingSessions(): Promise<void> {
    const owner = this.requireSession().session.userIdEncoded;
    for (const discussion of await this.queries.discussions.getByOwner(owner)) {
      if (
        !discussion.weAccepted ||
        discussion.contactUserId === SELF_CONTACT_ID
      ) {
        continue;
      }
      const reopened = await this.discussions.createSessionForContact(
        discussion.contactUserId,
        new Uint8Array(0),
        { resetQueue: false, triggerRefresh: false }
      );
      if (!reopened.success) throw reopened.error;
    }
  }

  // ─────────────────────────────────────────────────────────────────
  // Secure storage
  // ─────────────────────────────────────────────────────────────────

  get isSecureStorage(): boolean {
    return this._conn?.isSecureStorage ?? false;
  }

  /**
   * True when migrations have run and Drizzle is ready to query. False
   * when secure storage is locked, even if the queries object is still
   * around: post-`secureStorageLock` we null `_queries`, but a future
   * change might keep it cached, and the lock check here keeps the
   * invariant `dbReady === true` => `storageState !== 'locked'` honest
   * for callers gating UI on this getter.
   */
  get dbReady(): boolean {
    return this._conn?.isOpen === true && this._queries !== null;
  }

  /**
   * Lifecycle of the secure-storage session.
   * - `'empty'`: decoy slots provisioned, no committed account generation.
   *   UI should route to signup. Consumers must begin one atomic onboarding
   *   candidate before calling `secureStorageCreate(slot, password)`.
   * - `'locked'`: real session exists, encrypted, key not in memory.
   *   UI should route to login; consumer calls `secureStorageUnlock(password)`.
   * - `'unlocked'`: session key remains available. During retryable lock
   *   recovery the database may already be closed, so use `dbReady` before
   *   accessing `queries` or `profiles`.
   * - `null`: not a secure-storage connection (other backend selected).
   */
  get storageState(): SecureStorageState | null {
    return this._conn?.storageState ?? null;
  }

  get accountGenerationState(): AccountGenerationState | null {
    return this._conn?.accountGenerationState ?? null;
  }

  /**
   * Source-neutral identifier for the active committed account generation.
   * Every onboarding and portable-import commit receives a fresh epoch; an
   * empty generation has no epoch.
   */
  get accountGenerationEpoch(): string | null {
    return this._conn?.accountGenerationEpoch ?? null;
  }

  /** Re-read source-neutral generation metadata after an ambiguous commit. */
  async refreshAccountGenerationState(): Promise<AccountGenerationState | null> {
    return this.requireConn().refreshSecureStorageAccountGeneration();
  }

  private requireConn(): DatabaseConnection {
    if (!this._conn) {
      throw new Error('SDK not initialized. Call init() first.');
    }
    return this._conn;
  }

  /**
   * Create the decoy session keypairs in storage. This is a no-op unless
   * secure-storage is still empty; once a real slot exists, provisioning
   * is intentionally skipped because rewriting slot keypairs would make
   * existing accounts unreachable. Normally not needed at the app level:
   * `init()` provisions decoys automatically when storage is empty.
   */
  async secureStorageProvision(): Promise<void> {
    const releaseLifecycle = this.reserveAccountLifecycle();
    try {
      await this.requireConn().secureStorageProvision();
    } finally {
      releaseLifecycle();
    }
  }

  /**
   * Begin a bounded in-memory onboarding generation. Create and lock every
   * account inside this candidate, then commit the complete generation once or
   * abort it. Direct creation against fresh durable storage is forbidden.
   */
  async secureStorageBeginOnboardingCandidate(): Promise<void> {
    const releaseLifecycle = this.reserveAccountLifecycle();
    try {
      await this.requireConn().secureStorageBeginOnboardingCandidate();
    } finally {
      releaseLifecycle();
    }
  }

  /** Commit the complete candidate atomically. Call `closeSession()` first. */
  async secureStorageCommitOnboardingCandidate(): Promise<void> {
    const releaseLifecycle = this.reserveAccountLifecycle();
    try {
      if (this.state.status === SdkStatus.SESSION_OPEN) {
        throw new Error(
          'SESSION_OPEN: cannot commit an onboarding candidate while a session is open. ' +
            'Call closeSession() first.'
        );
      }
      await this.requireConn().secureStorageCommitOnboardingCandidate();
      this._queries = null;
      this._profile = null;
    } finally {
      releaseLifecycle();
    }
  }

  /** Discard the candidate from memory. Call `closeSession()` first. */
  async secureStorageAbortOnboardingCandidate(): Promise<void> {
    const releaseLifecycle = this.reserveAccountLifecycle();
    try {
      if (this.state.status === SdkStatus.SESSION_OPEN) {
        throw new Error(
          'SESSION_OPEN: cannot abort an onboarding candidate while a session is open. ' +
            'Call closeSession() first.'
        );
      }
      await this.requireConn().secureStorageAbortOnboardingCandidate();
      this._queries = null;
      this._profile = null;
    } finally {
      releaseLifecycle();
    }
  }

  /**
   * Re-encrypt the notes-to-self of `ownerUserId` from `oldKey` to `newKey`.
   * Needs unlocked storage but no open session, so it can run inside a rekey
   * candidate. Whoever replaces an account's profile key must call this, or
   * the notes become unreadable.
   */
  async reencryptSelfMessages(
    ownerUserId: string,
    oldKey: EncryptionKey,
    newKey: EncryptionKey
  ): Promise<{ rewritten: number; unreadable: number }> {
    if (!this._queries) {
      throw new Error('Storage is locked');
    }
    return reencryptSelfMessages(this._queries, ownerUserId, oldKey, newKey);
  }

  /**
   * Start fetching the current bulletin counter. Needs no open session, so
   * account creation can issue the request up front and hand the promise to
   * `announcements.skipHistorical(...)` once the account exists. The returned
   * promise never rejects unhandled; a failure surfaces when it is awaited.
   */
  prefetchBulletinCounter(): Promise<string> {
    if (this.state.status === SdkStatus.UNINITIALIZED) {
      return Promise.reject(new Error('SDK not initialized'));
    }
    const request = this.state.messageProtocol.fetchBulletinCounter();
    request.catch(() => {});
    return request;
  }

  /**
   * Start an in-place rekey: re-encrypt the whole store into a new
   * generation, to set or change an account password or simply to refresh
   * every key. Storage must be locked and no session open.
   *
   * Sequence:
   *  1. `secureStorageBeginRekey()`
   *  2. `secureStorageAdmitRekey(password, newPassword?)` once per account to
   *     keep. Accounts that are not admitted are erased by the commit.
   *     Optionally `secureStorageAdmitRekeyNew(password)` to create one new
   *     account in a free slot.
   *  3. `secureStorageBuildRekeyCandidate()`. From here `secureStorageUnlock`,
   *     `queries`, `profiles`, session-blob calls and `secureStorageLock` act
   *     on the in-memory candidate, so account contents can be rewritten
   *     before anything durable changes.
   *  4. `secureStorageCommitRekeyCandidate()`, or `secureStorageAbortRekey()`
   *     at any point before it.
   *
   * Until the commit resolves, the durable store is only read.
   */
  async secureStorageBeginRekey(): Promise<void> {
    const releaseLifecycle = this.reserveAccountLifecycle();
    try {
      if (this.state.status === SdkStatus.SESSION_OPEN) {
        throw new Error(
          'SESSION_OPEN: cannot rekey while a session is open. ' +
            'Call closeSession() first.'
        );
      }
      await this.requireConn().secureStorageBeginRekey();
    } finally {
      releaseLifecycle();
    }
  }

  /**
   * Admit one account to the active rekey. Resolves `false` when the
   * passwords are not acceptable; it never says why, and never which account
   * (if any) a password belongs to.
   */
  async secureStorageAdmitRekey(
    password: string,
    newPassword?: string
  ): Promise<boolean> {
    const releaseLifecycle = this.reserveAccountLifecycle();
    try {
      return await this.requireConn().secureStorageAdmitRekey(
        password,
        newPassword
      );
    } finally {
      releaseLifecycle();
    }
  }

  /**
   * Admit a new, empty account to the active rekey (at most one). It is
   * created in a free slot when the candidate is built, and is never
   * reported. Resolves `false` when the password is not acceptable, without
   * saying why: it opens an existing account, or another admitted account
   * ends up with it.
   */
  async secureStorageAdmitRekeyNew(password: string): Promise<boolean> {
    const releaseLifecycle = this.reserveAccountLifecycle();
    try {
      return await this.requireConn().secureStorageAdmitRekeyNew(password);
    } finally {
      releaseLifecycle();
    }
  }

  async secureStorageBuildRekeyCandidate(): Promise<void> {
    const releaseLifecycle = this.reserveAccountLifecycle();
    try {
      await this.requireConn().secureStorageBuildRekeyCandidate();
      this._queries = null;
      this._profile = null;
    } finally {
      releaseLifecycle();
    }
  }

  /** Commit the rekey candidate atomically. Lock the candidate first. */
  async secureStorageCommitRekeyCandidate(): Promise<void> {
    const releaseLifecycle = this.reserveAccountLifecycle();
    try {
      if (this.state.status === SdkStatus.SESSION_OPEN) {
        throw new Error(
          'SESSION_OPEN: cannot commit a rekey candidate while a session is open. ' +
            'Call closeSession() first.'
        );
      }
      await this.requireConn().secureStorageCommitRekeyCandidate();
      this._queries = null;
      this._profile = null;
    } finally {
      releaseLifecycle();
    }
  }

  /** Abandon the rekey. Nothing durable has changed. */
  async secureStorageAbortRekey(): Promise<void> {
    const releaseLifecycle = this.reserveAccountLifecycle();
    try {
      await this.requireConn().secureStorageAbortRekey();
      this._queries = null;
      this._profile = null;
    } finally {
      releaseLifecycle();
    }
  }

  /**
   * Open a brand-new encrypted session in the given slot, deriving the key
   * from `password`. Fresh storage requires an active onboarding candidate;
   * finish all account writes and locks before committing that candidate.
   * Transitions state to `'unlocked'` on success and makes `queries` /
   * `profiles` available.
   *
   * @param slot - Session slot index, integer in `[0, SESSION_COUNT - 1]`.
   *   Identifies which of the secure-storage partitions this account
   *   claims. Out-of-range values throw before crossing the WASM boundary.
   * @param password - Non-empty user password. Used to derive the AEAD
   *   key for this slot. The plaintext is zeroed in memory after the
   *   call regardless of success or failure.
   * @throws if slot is out of range, if password is empty, or if the
   *   underlying allocation fails.
   */
  async secureStorageCreate(slot: number, password: string): Promise<void> {
    const releaseLifecycle = this.reserveAccountLifecycle();
    const started = performance.now();
    try {
      const conn = this.requireConn();
      await conn.secureStorageCreate(slot, password);
      if (!this._queries) {
        this._queries = new Queries(conn);
        this._profile = this.createProfileService(this._queries);
      }
      // Guarded: the password is not passed to the call without a sink.
      if (debugLogEnabled()) {
        dlog(
          'storage',
          'storage.create',
          { slot },
          { lvl: 'info', dur: since(started), s: { password } }
        );
      }
    } catch (error) {
      // Guarded: the password is not passed to the call without a sink.
      if (debugLogEnabled()) {
        dlog(
          'storage',
          'storage.create.failed',
          { slot, ...errFields(error) },
          { lvl: 'error', dur: since(started), s: { password } }
        );
      }
      throw error;
    } finally {
      releaseLifecycle();
    }
  }

  /**
   * Unlock an existing encrypted session. Use during login, when
   * `storageState === 'locked'`. On success, transitions state to
   * `'unlocked'` and makes `queries` / `profiles` available.
   *
   * @param password - Non-empty user password. Zeroed in memory after
   *   the call regardless of success or failure.
   * @returns `true` if the password was correct and a session was
   *   opened, `false` if the password was wrong (state stays
   *   `'locked'`). Throws on infrastructure errors (worker crash,
   *   storage IO failure, empty password).
   */
  async secureStorageUnlock(password: string): Promise<boolean> {
    const releaseLifecycle = this.reserveAccountLifecycle();
    const started = performance.now();
    try {
      const conn = this.requireConn();
      const ok = await conn.secureStorageUnlock(password);
      if (ok && !this._queries) {
        this._queries = new Queries(conn);
        this._profile = this.createProfileService(this._queries);
      }
      // Guarded: the password is not passed to the call without a sink.
      if (debugLogEnabled()) {
        dlog(
          'storage',
          'storage.unlock',
          { ok },
          { lvl: 'info', dur: since(started), s: { password } }
        );
      }
      return ok;
    } catch (error) {
      // Guarded: the password is not passed to the call without a sink.
      if (debugLogEnabled()) {
        dlog('storage', 'storage.unlock.failed', errFields(error), {
          lvl: 'error',
          dur: since(started),
          s: { password },
        });
      }
      throw error;
    } finally {
      releaseLifecycle();
    }
  }

  /**
   * Close the encrypted session in memory and transition state to
   * `'locked'`. The encrypted data stays on disk and a future
   * `secureStorageUnlock(password)` reopens it.
   *
   * Must be called only when no session is open at the SDK level
   * (`status !== SESSION_OPEN`); otherwise throws and the caller
   * must `closeSession()` first. This is the SESSION_OPEN-implies-
   * unlocked invariant other parts of the SDK rely on.
   */
  async secureStorageLock(): Promise<void> {
    const releaseLifecycle = this.reserveAccountLifecycle();
    try {
      // Invariant: locking storage while a session is open would leave
      // the SDK in SESSION_OPEN + storageState='locked', which the data
      // services do not expect (they assume SESSION_OPEN implies
      // unlocked storage and only check session status). Force the
      // caller to closeSession first.
      if (this.state.status === SdkStatus.SESSION_OPEN) {
        throw new Error(
          'Cannot lock secure storage while a session is open. ' +
            'Call closeSession() first.'
        );
      }
      // The connection closes Drizzle before its fallible durable flush.
      this._queries = null;
      this._profile = null;
      await this.requireConn().secureStorageLock();
    } finally {
      releaseLifecycle();
    }
  }

  /**
   * Permanently destroy the currently unlocked slot's data.
   *
   * Atomically: rotates the slot's keypair to a fresh dummy (so the
   * old secret stops unlocking anything — the deleted-account-still-
   * unlockable trap goes away) and overwrites the slot's data
   * blockstreams with cover blocks under the new PK. Block-count
   * parity across slots is preserved: snapshots before and after
   * look like a routine cover-traffic burst.
   *
   * Same `closeSession()` precondition as `secureStorageLock` —
   * destroying with an open SDK session would leave the SDK in
   * SESSION_OPEN + 'locked', a state the data services would crash
   * on. After this resolves, storageState is 'locked'.
   */
  async secureStorageDestroy(): Promise<void> {
    const releaseLifecycle = this.reserveAccountLifecycle();
    try {
      if (this.state.status === SdkStatus.SESSION_OPEN) {
        throw new Error(
          'Cannot destroy secure storage while a session is open. ' +
            'Call closeSession() first.'
        );
      }
      await this.requireConn().secureStorageDestroy([
        SQL_NAMESPACE,
        SESSION_BLOB_NAMESPACE,
      ]);
      this._queries = null;
      this._profile = null;
    } finally {
      releaseLifecycle();
    }
  }

  /** Force-flush dirty encrypted blocks to the backing store. */
  async flush(): Promise<void> {
    const releaseLifecycle = this.reserveAccountLifecycle();
    try {
      if (this._conn?.isSecureStorage) {
        await this._conn.secureStorageFlush();
      }
    } finally {
      releaseLifecycle();
    }
  }

  /**
   * End the current runtime session, force its debounced SessionManager state
   * through namespace 1, lock storage, and stream one portable snapshot.
   *
   * This is intentionally one-way for this SDK runtime. Success, destination
   * failure, and cancellation all leave storage locked; callers must route to
   * login/reload rather than reopen stale services.
   */
  async exportPortableV1(
    write: PortableChunkWriter,
    onProgress?: PortableProgressCallback,
    signal?: AbortSignal
  ): Promise<void> {
    if (signal?.aborted) {
      throw new DOMException('Backup cancelled', 'AbortError');
    }
    if (this._portableImportActive || this._portableImportTerminal) {
      throw new Error('Cannot export during or after portable import');
    }
    if (this._portableExportActive) {
      throw new Error('Portable export is already active');
    }
    if (this._lifecycleCloseActive || this._accountLifecycleActive) {
      throw new Error('SDK lifecycle operation is already active');
    }
    this._portableExportActive = true;
    try {
      const conn = this.requireConn();
      if (!conn.isSecureStorage) {
        throw new Error('Portable export requires secure storage');
      }
      if (conn.storageState === 'empty') {
        throw new Error(
          'Portable export requires an existing locked installation'
        );
      }
      this._portableExportTerminal = true;
      await this.closeSessionInternal(true);
      if (conn.storageState === 'unlocked') {
        this._queries = null;
        this._profile = null;
        await conn.secureStorageLock();
      }
      if (conn.storageState !== 'locked') {
        throw new Error(
          'Portable export requires an existing locked installation'
        );
      }
      await conn.secureStorageExportPortableV1(write, onProgress, signal);
    } finally {
      this._portableExportActive = false;
    }
  }

  /**
   * Start one replacement-only portable import under an application-owned
   * onboarding authorization check. The returned object is the sole runtime
   * capability for the candidate and serializes every operation.
   */
  async beginPortableImport(
    isAuthorized: PortableImportAuthorization
  ): Promise<PortableImportCandidate> {
    if (this._portableImportBeginActive) {
      throw new Error('Portable import startup is already active');
    }
    this._portableImportBeginActive = true;
    try {
      return await this.beginPortableImportInternal(isAuthorized);
    } finally {
      this._portableImportBeginActive = false;
    }
  }

  private async beginPortableImportInternal(
    isAuthorized: PortableImportAuthorization
  ): Promise<PortableImportCandidate> {
    if (this._portableImportStartupCleanup) {
      await this.requireConn().secureStorageAbortPortableImport();
      this._portableImportStartupCleanup = false;
      this._portableImportActive = false;
    }
    if (this._portableImportActive || this._portableImportTerminal) {
      throw new Error('Portable import is already active or completed');
    }
    if (this._portableExportActive || this._portableExportTerminal) {
      throw new Error('Portable import is unavailable after export');
    }
    if (this._lifecycleCloseActive || this._accountLifecycleActive) {
      throw new Error('SDK lifecycle operation is already active');
    }
    if (this.state.status !== SdkStatus.INITIALIZED) {
      throw new Error('Portable import requires an initialized SDK');
    }
    const conn = this.requireConn();
    if (
      !conn.isSecureStorage ||
      (conn.storageState !== 'empty' && conn.storageState !== 'locked')
    ) {
      throw new Error('Portable import requires replaceable secure storage');
    }
    if (!isAuthorized()) {
      throw new Error('Portable import is not currently authorized');
    }

    this._portableImportActive = true;
    try {
      await conn.secureStorageBeginPortableImport();
    } catch (error) {
      this._portableImportActive = false;
      throw error;
    }
    let authorizedAfterStart: boolean;
    try {
      authorizedAfterStart = isAuthorized();
    } catch (error) {
      try {
        await conn.secureStorageAbortPortableImport();
        this._portableImportActive = false;
      } catch {
        this._portableImportStartupCleanup = true;
      }
      throw error;
    }
    if (!authorizedAfterStart) {
      try {
        await conn.secureStorageAbortPortableImport();
        this._portableImportActive = false;
      } catch (error) {
        this._portableImportStartupCleanup = true;
        throw error;
      }
      throw new Error('Portable import is not currently authorized');
    }

    type ImportStage = 'receiving' | 'validated' | 'ready' | 'closed';
    let stage: ImportStage = 'receiving';
    let closing = false;
    let operationTail = Promise.resolve();
    const enqueue = <T>(operation: () => Promise<T>): Promise<T> => {
      const result = operationTail.then(operation, operation);
      operationTail = result.then(
        () => undefined,
        () => undefined
      );
      return result;
    };
    const closeCandidate = async (): Promise<void> => {
      if (stage === 'closed') return;
      closing = true;
      await conn.secureStorageAbortPortableImport();
      stage = 'closed';
      this._portableImportActive = false;
    };
    let authorizationDenied = false;
    const requireAuthorization = (): void => {
      if (authorizationDenied) {
        throw new Error('Portable import is not currently authorized');
      }
      try {
        if (!isAuthorized()) {
          authorizationDenied = true;
          throw new Error('Portable import is not currently authorized');
        }
      } catch (error) {
        authorizationDenied = true;
        throw error;
      }
    };

    return Object.freeze({
      push: (chunk: Uint8Array) =>
        enqueue(async () => {
          if (closing || stage !== 'receiving') {
            throw new Error('Portable import is not receiving data');
          }
          try {
            requireAuthorization();
            await conn.secureStoragePushPortableImportChunk(chunk);
          } catch (error) {
            await closeCandidate().catch(() => {});
            throw error;
          }
        }),
      finishValidation: () =>
        enqueue(async () => {
          if (closing || stage !== 'receiving') {
            throw new Error('Portable import cannot be validated');
          }
          try {
            requireAuthorization();
            await conn.secureStorageValidatePortableImport();
            stage = 'validated';
          } catch (error) {
            await closeCandidate().catch(() => {});
            throw error;
          }
        }),
      authenticate: (password: Uint8Array) =>
        enqueue(async () => {
          if (closing || stage !== 'validated') {
            throw new Error('Portable import is not validated');
          }
          try {
            requireAuthorization();
          } catch (error) {
            await closeCandidate().catch(() => {});
            throw error;
          }
          let preview: ImportedAccountPreview | null;
          try {
            preview =
              await conn.secureStorageAuthenticatePortableImportCandidate(
                password
              );
          } catch (error) {
            try {
              requireAuthorization();
            } catch (authorizationError) {
              await closeCandidate().catch(() => {});
              throw authorizationError;
            }
            throw error;
          }
          try {
            requireAuthorization();
          } catch (error) {
            await closeCandidate().catch(() => {});
            throw error;
          }
          return preview;
        }),
      install: (
        admitPasswords: Parameters<PortableImportCandidate['install']>[0]
      ) =>
        enqueue(async () => {
          if (closing || (stage !== 'validated' && stage !== 'ready')) {
            throw new Error('Portable import cannot be installed');
          }
          try {
            requireAuthorization();
          } catch (error) {
            await closeCandidate().catch(() => {});
            throw error;
          }

          if (stage === 'validated') {
            await conn.secureStorageBeginPortableOuterMigration();
            let accepting = true;
            let admitActive = false;
            const admissions: Promise<void>[] = [];
            const admit = (password: Uint8Array): Promise<void> => {
              if (!accepting || admitActive) {
                const rejected = Promise.reject<void>(
                  new Error('Portable import password admission is invalid')
                );
                admissions.push(rejected);
                return rejected;
              }
              requireAuthorization();
              admitActive = true;
              const admission =
                conn.secureStorageAdmitPortableOuterMigrationPassword(password);
              admissions.push(admission);
              void admission.then(
                () => {
                  admitActive = false;
                },
                () => {
                  admitActive = false;
                }
              );
              return admission;
            };
            try {
              await admitPasswords(admit);
              accepting = false;
              await Promise.all(admissions);
              if (admissions.length === 0) {
                throw new Error('Portable import requires an admitted account');
              }
            } catch (error) {
              accepting = false;
              await closeCandidate().catch(() => {});
              throw new PortableImportTerminalError(
                'Portable import password admission failed',
                { cause: error }
              );
            }
            try {
              requireAuthorization();
            } catch (error) {
              await closeCandidate().catch(() => {});
              throw error;
            }
            try {
              await conn.secureStorageFinishPortableOuterMigration();
              stage = 'ready';
            } catch (error) {
              // Finalization failures restore the exact validated source, so
              // retained application-owned passwords can retry.
              stage = 'validated';
              throw error;
            }
          }

          try {
            requireAuthorization();
          } catch (error) {
            await closeCandidate().catch(() => {});
            throw error;
          }
          await conn.secureStorageInstallPortableImport();
          stage = 'closed';
          this._portableImportActive = false;
          this._portableImportTerminal = true;
        }),
      abort: () => enqueue(closeCandidate),
    });
  }

  // ─────────────────────────────────────────────────────────────────
  // Session blob persistence (secure-storage namespace fast path)
  // ─────────────────────────────────────────────────────────────────
  //
  // On the secureStorage backend, the session blob lives in its own
  // block-level namespace (SESSION_BLOB_NAMESPACE = 1) instead of being
  // stored as a column in the userProfile SQL row. This bypasses
  // SQLite/Drizzle/page-management on every persist and lets the blob
  // grow without inflating the SQL row size.
  //
  // On the wa-sqlite path these methods return null/undefined and
  // callers must continue to use `userProfile.session` round-tripping.

  /**
   * True when the SDK should route session blob persistence through
   * the secure-storage namespace API instead of the SQL profile row.
   */
  get usesSessionBlobNamespace(): boolean {
    return this._conn?.isSecureStorage ?? false;
  }

  /**
   * Persist the encrypted session blob into the secure-storage session
   * blob namespace. No-op on the wa-sqlite backend (caller is expected
   * to fall back to `profiles.save` with `session` set).
   *
   * The full blob replaces any previous content (write at offset 0 +
   * truncate the namespace if the new blob is shorter).
   *
   * The `blob` buffer is transferred across the worker boundary (zero-
   * copy), so it is detached after this call returns. Callers that
   * need to reuse the bytes must clone before calling.
   */
  async persistSessionBlob(blob: Uint8Array): Promise<void> {
    if (this._portableExportTerminal) {
      throw new Error(
        'This SDK runtime ended for portable export; reload first'
      );
    }
    const conn = this._conn;
    if (!conn?.isSecureStorage) return;
    // The debounce + dirty-flag coalescing infrastructure already lives
    // upstream in `handleSessionPersist` / `flushPersist` (defaults to
    // 500ms). This method is the leaf write; running it directly is
    // safe because by the time we get here the upstream coalescer has
    // already collapsed any rapid-fire mutations into a single blob.
    await conn.secureStorageReplaceNamespaceData(SESSION_BLOB_NAMESPACE, blob);
  }

  /**
   * Read the encrypted session blob from the secure-storage namespace.
   *
   * Returns `null` in two distinct cases that the caller treats the
   * same way (no blob to restore, fall back to the legacy SQL
   * `userProfile.session` column if applicable):
   *
   * 1. The connection is not a secure-storage one (`isSecureStorage`
   *    is false on wa-sqlite/IDB/OPFS backends).
   * 2. The connection is secure-storage but the namespace is empty
   *    (length 0), e.g. a fresh install or after `clearSessionBlob`.
   *
   * If a future use case needs to distinguish the two, this method
   * should be split or extended to return a richer discriminant.
   */
  async readSessionBlob(): Promise<Uint8Array | null> {
    const conn = this._conn;
    if (!conn?.isSecureStorage) return null;
    const len = await conn.secureStorageNamespaceDataLength(
      SESSION_BLOB_NAMESPACE
    );
    if (len === 0) return null;
    return conn.secureStorageReadNamespaceData(SESSION_BLOB_NAMESPACE, 0, len);
  }

  /** Truncate the session blob namespace (e.g. on account reset). */
  async clearSessionBlob(): Promise<void> {
    if (this._portableExportTerminal) {
      throw new Error(
        'This SDK runtime ended for portable export; reload first'
      );
    }
    const conn = this._conn;
    if (!conn?.isSecureStorage) return;
    await conn.secureStorageClearNamespace(SESSION_BLOB_NAMESPACE);
  }

  // ─────────────────────────────────────────────────────────────────
  // Services (accessible only when session is open)
  // ─────────────────────────────────────────────────────────────────

  /** Auth service (available after init, before session) */
  get auth(): AuthService {
    if (!this._auth) {
      throw new Error('SDK not initialized');
    }
    return this._auth;
  }

  /** User profile management (available after init, before session) */
  get profiles(): ProfileService {
    if (!this._profile) {
      if (this._conn?.storageState === 'locked') {
        throw new Error(
          'Secure storage is locked. Call secureStorageUnlock() first.'
        );
      }
      throw new Error('SDK not initialized. Call init() first.');
    }
    return this._profile;
  }

  /** Message service */
  get messages(): MessageService {
    this.requireSession();
    if (!this._message) {
      throw new Error('Message service not initialized');
    }
    return this._message;
  }

  /** Discussion service */
  get discussions(): DiscussionService {
    this.requireSession();
    if (!this._discussion) {
      throw new Error('Discussion service not initialized');
    }
    return this._discussion;
  }

  /** Announcement service */
  get announcements(): AnnouncementService {
    this.requireSession();
    if (!this._announcement) {
      throw new Error('Announcement service not initialized');
    }
    return this._announcement;
  }

  /** Contact management */
  /**
   * Conversations (§5.12): archives, direct chats and connections. Throws
   * when the group engine could not be opened.
   */
  get conversations(): ConversationService {
    this.requireSession();
    if (!this._conversations) {
      throw new Error('Conversation service not initialized');
    }
    return this._conversations;
  }

  /** Group chats. Throws when the group engine could not be opened. */
  get groups(): GroupService {
    this.requireSession();
    if (!this._groups) {
      throw new Error('Group service not initialized');
    }
    return this._groups;
  }

  get contacts(): ContactService {
    this.requireSession();
    if (!this._contact) {
      throw new Error('Contact service not initialized');
    }
    return this._contact;
  }

  /** Self-message service */
  get selfMessages(): SelfMessageService {
    this.requireSession();
    if (!this._selfMessage) {
      throw new Error('Self-message service not initialized');
    }
    return this._selfMessage;
  }

  /**
   * Update state for all discussions:
   * - Cleanup orphaned peers
   * - Refresh sessions and trigger create_session for lost sessions
   * - Send queued announcements
   * - Send queued messages and keep-alives
   */
  async updateState(): Promise<void> {
    this.requireSession();
    if (!this._refresh) {
      throw new Error('Refresh service not initialized');
    }
    await this._refresh.stateUpdate();
  }

  /** Utility functions (pure — no DB access) */
  get utils(): SdkUtils {
    return {
      validateUserId: validateUserIdFormat,
      encodeUserId,
      decodeUserId,
    };
  }

  /** Current SDK configuration (read-only) */
  get config(): SdkConfig {
    if (this.state.status === SdkStatus.UNINITIALIZED) {
      return defaultSdkConfig;
    }
    return this.state.config;
  }

  /** Polling control API */
  get polling(): PollingAPI {
    return {
      start: () => this.startPolling(),
      stop: () => this.pollingManager.stop(),
      isRunning: this.pollingManager.isRunning(),
    };
  }

  // ─────────────────────────────────────────────────────────────────
  // Polling
  // ─────────────────────────────────────────────────────────────────

  /**
   * Start polling for messages, announcements, and session refresh.
   * Uses intervals from config.polling.
   */
  private startPolling(): void {
    if (this.state.status !== SdkStatus.SESSION_OPEN) {
      logger.warn('[GossipSdk] Cannot start polling - no session open');
      return;
    }

    const { config } = this.state;

    this.pollingManager.start(
      config,
      {
        fetchMessages: async () => {
          await this._message?.fetchMessages();
        },
        fetchAnnouncements: async () => {
          await this._announcement?.fetchAndProcessAnnouncements();
        },
        handleSessionRefresh: async () => {
          await this.updateState();
        },
        refreshSessionsStatusEvent: async () => {
          await this._refresh?.refreshSessionsStatusEvent();
        },
      },
      this.eventEmitter
    );
  }

  // ─────────────────────────────────────────────────────────────────
  // Events
  // ─────────────────────────────────────────────────────────────────

  /**
   * Register an event handler
   */
  on<K extends SdkEventType>(
    event: K,
    handler: (payload: SdkEvents[K]) => void
  ): void {
    this.eventEmitter.on(event, handler);
  }

  /**
   * Remove an event handler
   */
  off<K extends SdkEventType>(
    event: K,
    handler: (payload: SdkEvents[K]) => void
  ): void {
    this.eventEmitter.off(event, handler);
  }

  // ─────────────────────────────────────────────────────────────────
  // Private Helpers
  // ─────────────────────────────────────────────────────────────────

  private requireSession(): SdkStateSessionOpen {
    if (this._portableExportTerminal) {
      throw new Error(
        'This SDK runtime ended for portable export; reload first'
      );
    }
    if (this.state.status !== SdkStatus.SESSION_OPEN) {
      throw new Error('No session open. Call openSession() first.');
    }
    return this.state;
  }

  /**
   * Mark the session state dirty and schedule a debounced background
   * flush. Returns synchronously — the caller (`SessionModule` callback)
   * does NOT wait for the actual persist to complete.
   *
   * Behaviour:
   *   * If a flush is already in flight, just mark dirty; the in-flight
   *     handler will reschedule itself when it completes.
   *   * If a timer is already pending, do nothing — the next tick will
   *     pick up the latest state.
   *   * Otherwise, arm a timer for `PERSIST_DEBOUNCE_MS` and return.
   */
  private handleSessionPersist(): void {
    if (this.state.status !== SdkStatus.SESSION_OPEN) return;

    // A/B test escape hatch: skip the entire pipeline if the debug flag
    // is set from browser developer tools. WARNING: if the app
    // crashes/reloads while this is on, the session state is lost. Gated
    // on DEV so that a production XSS cannot silently disable session
    // persistence.
    if (
      import.meta.env?.DEV &&
      typeof globalThis !== 'undefined' &&
      (globalThis as { __DISABLE_SESSION_PERSIST?: boolean })
        .__DISABLE_SESSION_PERSIST
    ) {
      return;
    }

    this._persistDirty = true;

    if (this._persistInFlight) return;
    if (this._persistTimer !== null) return;

    this._persistTimer = setTimeout(() => {
      this._persistTimer = null;
      void this.flushPersist();
    }, this._persistDebounceMs);
  }

  /**
   * Run a single persist cycle: snapshot the latest blob, write it
   * through `onPersist`, and reschedule another flush if more changes
   * arrived during the write.
   */
  private async flushPersist(): Promise<boolean> {
    if (this.state.status !== SdkStatus.SESSION_OPEN) return false;
    if (!this._persistDirty) return true;

    this._persistInFlight = true;
    this._persistDirty = false;

    let failed = false;
    const promise = (async () => {
      if (this.state.status !== SdkStatus.SESSION_OPEN) return;
      const { onPersist, encryptionKey, session } = this.state;
      if (!onPersist || !encryptionKey) return;

      try {
        const blob = session.toEncryptedBlob(encryptionKey);
        await onPersist(blob, encryptionKey);
      } catch (error) {
        failed = true;
        // Re-mark dirty so the next tick retries.
        this._persistDirty = true;
        this.eventEmitter.emit(SdkEventType.ERROR, {
          error: error instanceof Error ? error : new Error(String(error)),
          context: 'session_persist',
        });
      }
    })();

    this._persistInFlightPromise = promise;
    await promise;
    this._persistInFlightPromise = null;
    this._persistInFlight = false;

    if (failed) {
      // Exponential back-off, doubles each failure, capped.
      //
      // TODO (PD): the 500ms/1s/2s/4s/... retry cadence is observable to
      // anyone watching disk writes and is unique to real slots (dummies
      // never persist, only cover-traffic ticks). An observer can
      // fingerprint a real session by the exponential pattern. Mitigation:
      // align retries on cover-tick boundaries so real-slot writes are
      // indistinguishable from the random [10s,30s] cover schedule.
      this._persistBackoffMs = Math.min(
        this._persistBackoffMs === 0
          ? GossipSdk.PERSIST_RETRY_BASE_MS
          : this._persistBackoffMs * 2,
        GossipSdk.PERSIST_RETRY_MAX_MS
      );
    } else {
      // Reset the ladder on a successful persist so the next failure
      // starts at PERSIST_RETRY_BASE_MS again, not at the last value
      // we left it at.
      this._persistBackoffMs = 0;
    }
    const ok = !failed;

    // If state changed during the flush, schedule another tick.
    if (
      this._persistDirty &&
      this._persistTimer === null &&
      this.state.status === SdkStatus.SESSION_OPEN
    ) {
      const delay = failed ? this._persistBackoffMs : this._persistDebounceMs;
      this._persistTimer = setTimeout(() => {
        this._persistTimer = null;
        void this.flushPersist();
      }, delay);
    }
    return ok;
  }

  /**
   * Drain any pending persist synchronously. Called by `closeSession`
   * before destroying session state to guarantee durability on graceful
   * shutdown. Cancels any pending timer, awaits the in-flight write
   * (if any), and runs one final synchronous flush if state is still
   * dirty.
   */
  private async flushSessionPersistSync(): Promise<void> {
    // Loop until we observe a stable "nothing pending" state: another
    // persist callback may have fired between the await below and the
    // dirty-flag check, re-arming the flush. Capped to defend against
    // a persist callback that is itself the source of further dirty
    // updates (would indicate a bug elsewhere).
    for (let i = 0; i < GossipSdk.MAX_PERSIST_DRAIN_LOOPS; i++) {
      if (this._persistTimer !== null) {
        clearTimeout(this._persistTimer);
        this._persistTimer = null;
      }
      if (this._persistInFlightPromise) {
        await this._persistInFlightPromise;
      }
      if (!this._persistDirty && this._persistTimer === null) {
        return;
      }
      if (this._persistDirty) {
        await this.flushPersist();
      }
    }
    if (
      !this._persistDirty &&
      this._persistTimer === null &&
      this._persistInFlightPromise === null
    ) {
      return;
    }
    throw new Error(
      'Unable to durably persist the latest messaging session state'
    );
  }

  /**
   * Force-fire the pending session-blob persist immediately and await
   * its completion. Used by the message-send hot path to durably
   * persist the new PQ counter BEFORE we publish the encrypted message
   * to the relay — without this, a crash window between encrypt and
   * the next debounced flush would leave the in-RAM counter advanced
   * past the on-disk one, and the next send would re-use a counter
   * already on the wire.
   *
   * Behaviour:
   *   - If a flush is already in-flight, returns its Promise.
   *   - If a flush is scheduled (timer pending), cancels the timer
   *     and runs `flushPersist` immediately.
   *   - If state is clean (`!_persistDirty`), resolves immediately.
   *
   * The caller is expected to `Promise.all` this with the network
   * call so the persist runs in parallel with the wire write — the
   * total tap-to-sent time stays bounded by `max(network, persist)`
   * rather than serially summed.
   */
  /**
   * Persists the session state as it is now, durably, or throws: a flush
   * that started after this call is awaited and its failure is surfaced. A
   * flush already in flight may have snapshotted an older state, so it is
   * awaited and followed by another one when the state changed since.
   *
   * The group service calls it between encrypting a plaintext and storing
   * the ciphertext, so that a crash never restarts the session from a state
   * whose ciphertext was already stored for sending.
   */
  async persistSessionDurably(): Promise<void> {
    for (let i = 0; i < GossipSdk.MAX_PERSIST_DRAIN_LOOPS; i++) {
      if (this.state.status !== SdkStatus.SESSION_OPEN) {
        throw new Error('The messaging session is closed');
      }
      if (this._persistInFlightPromise) {
        await this._persistInFlightPromise;
        continue;
      }
      if (!this._persistDirty) return;
      if (this._persistTimer !== null) {
        clearTimeout(this._persistTimer);
        this._persistTimer = null;
      }
      if (!(await this.flushPersist())) {
        throw new Error('The messaging session state was not persisted');
      }
    }
    throw new Error('The messaging session state was not persisted');
  }

  async awaitPendingPersist(): Promise<void> {
    if (this._persistInFlightPromise) {
      await this._persistInFlightPromise;
      return;
    }
    if (this._persistDirty) {
      if (this._persistTimer !== null) {
        clearTimeout(this._persistTimer);
        this._persistTimer = null;
      }
      await this.flushPersist();
    }
  }

  /**
   * Reset messages stuck in SENDING status to WAITING_SESSION.
   *
   * Per spec: SENDING is a transient state that should never be persisted.
   * If the app crashes/closes during a send, the message would be stuck forever.
   *
   * By resetting to WAITING_SESSION:
   * - Message will be re-encrypted with current session keys
   * - Message will be automatically sent when session is active
   * - No manual user intervention required
   *
   * We also clear encryptedMessage and seeker since they may be stale.
   */
  private async resetStuckSendingMessages(ownerUserId: string): Promise<void> {
    try {
      const q = this._queries!;
      const stuck = await q.messages.getByStatus(
        ownerUserId,
        MessageStatus.SENDING
      );

      for (const m of stuck) {
        await q.messages.updateById(m.id, {
          status: MessageStatus.WAITING_SESSION,
          encryptedMessage: null,
          seeker: null,
        });
      }

      if (stuck.length > 0 && import.meta.env?.DEV) {
        logger.info(
          `[GossipSdk] Reset ${stuck.length} stuck SENDING message(s) to WAITING_SESSION for auto-retry`
        );
      }
    } catch (error) {
      logger.error('[GossipSdk] Failed to reset stuck messages:', error);
    }
  }
}

interface SdkUtils {
  /** Validate a user ID format */
  validateUserId(userId: string): ValidationResult;
  /** Encode raw bytes to user ID string */
  encodeUserId(rawId: Uint8Array): string;
  /** Decode user ID string to raw bytes */
  decodeUserId(encodedId: string): Uint8Array;
}

interface PollingAPI {
  /** Start polling for messages, announcements, and session refresh */
  start(): void;
  /** Stop all polling */
  stop(): void;
  /** Whether polling is currently running */
  isRunning: boolean;
}

// ─────────────────────────────────────────────────────────────────────────────
// Exports
// ─────────────────────────────────────────────────────────────────────────────

/** A convenience singleton for apps that only need one SDK instance. */
export const gossipSdk = new GossipSdk();

export { GossipSdk, SdkEventType };
