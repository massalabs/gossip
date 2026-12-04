import { Queries } from '../db/queries/index.js';
import type { GossipSqliteTx } from '../db/sqlite.js';
import type { EncryptionKey } from '../wasm/encryption.js';
import {
  decryptAead,
  encryptAead,
  nonceFromBytes,
} from '../wasm/encryption.js';
import {
  type Message,
  MessageDirection,
  MessageStatus,
  MessageType,
} from '../db/db.js';
import { and, eq } from 'drizzle-orm';
import { discussions, messages } from '../db/schema/index.js';
import { encodeToBase64, decodeFromBase64 } from '../utils/base64.js';

export const SELF_CONTACT_ID = '__self__';

const AAD_EMPTY = new Uint8Array(0);
const ZERO_NONCE_BYTES = new Uint8Array(16);

/**
 * Re-encrypt every note-to-self of `ownerUserId` from `oldKey` to `newKey`,
 * in one transaction.
 *
 * Notes are the only message content encrypted under the account's profile
 * key, so they must follow that key whenever it changes (password change or
 * key refresh). Without this they stay in the database but can never be
 * read again.
 *
 * A row that does not open under `oldKey` is left exactly as it is: it was
 * already unreadable, and rewriting it could only destroy what a correct key
 * might still recover. Returns how many rows were rewritten and how many
 * were left alone.
 */
export async function reencryptSelfMessages(
  queries: Queries,
  ownerUserId: string,
  oldKey: EncryptionKey,
  newKey: EncryptionKey
): Promise<{ rewritten: number; unreadable: number }> {
  const nonce = await nonceFromBytes(ZERO_NONCE_BYTES);
  return queries.conn.withTransaction(async tx => {
    const rows = await tx
      .select({ id: messages.id, content: messages.content })
      .from(messages)
      .where(
        and(
          eq(messages.ownerUserId, ownerUserId),
          eq(messages.contactUserId, SELF_CONTACT_ID)
        )
      )
      .all();

    let rewritten = 0;
    let unreadable = 0;
    for (const row of rows) {
      let plaintext: Uint8Array | undefined;
      try {
        plaintext = await decryptAead(
          oldKey,
          nonce,
          decodeFromBase64(row.content),
          AAD_EMPTY
        );
      } catch {
        plaintext = undefined;
      }
      if (!plaintext) {
        unreadable += 1;
        continue;
      }
      const ciphertext = await encryptAead(newKey, nonce, plaintext, AAD_EMPTY);
      plaintext.fill(0);
      await tx
        .update(messages)
        .set({ content: encodeToBase64(ciphertext) })
        .where(eq(messages.id, row.id));
      rewritten += 1;
    }
    return { rewritten, unreadable };
  });
}

export class SelfMessageService {
  constructor(
    private readonly queries: Queries,
    private readonly ownerUserId: string,
    private readonly encryptionKey: EncryptionKey
  ) {}

  async ensureDiscussionExists(): Promise<void> {
    const existing = await this.queries.discussions.getByOwnerAndContact(
      this.ownerUserId,
      SELF_CONTACT_ID
    );

    if (existing) return;

    const now = new Date();

    await this.queries.discussions.insert({
      ownerUserId: this.ownerUserId,
      contactUserId: SELF_CONTACT_ID,
      weAccepted: true,
      sendAnnouncement: null,
      direction: 'initiated',
      nextSeeker: null,
      initiationAnnouncement: null,
      announcementMessage: null,
      lastSyncTimestamp: null,
      customName: null,
      lastMessageId: null,
      lastMessageContent: null,
      lastMessageTimestamp: null,
      unreadCount: 0,
      pinned: false,
      killedNextRetryAt: null,
      saturatedRetryAt: null,
      saturatedRetryDone: false,
      createdAt: now,
      updatedAt: now,
    } as typeof discussions.$inferInsert);
  }

  private async encryptContent(plaintext: string): Promise<string> {
    const nonce = await nonceFromBytes(ZERO_NONCE_BYTES);
    const ciphertext = await encryptAead(
      this.encryptionKey,
      nonce,
      new TextEncoder().encode(plaintext),
      AAD_EMPTY
    );

    // Store only ciphertext; nonce is a fixed zero value for all messages.
    return encodeToBase64(ciphertext);
  }

  private async decryptContent(content: string): Promise<string> {
    const cipherBytes = decodeFromBase64(content);
    const nonce = await nonceFromBytes(ZERO_NONCE_BYTES);
    const plaintextBytes = await decryptAead(
      this.encryptionKey,
      nonce,
      cipherBytes,
      AAD_EMPTY
    );

    if (!plaintextBytes) {
      throw new Error('Failed to decrypt self message');
    }

    return new TextDecoder().decode(plaintextBytes);
  }

  async send(content: string): Promise<Message> {
    const encryptedContent = await this.encryptContent(content);
    const now = new Date();

    const id = await this.queries.messages.insert({
      ownerUserId: this.ownerUserId,
      contactUserId: SELF_CONTACT_ID,
      content: encryptedContent,
      type: MessageType.TEXT,
      direction: MessageDirection.OUTGOING,
      status: MessageStatus.SENT,
      timestamp: now,
    });

    const discussion = await this.queries.discussions.getByOwnerAndContact(
      this.ownerUserId,
      SELF_CONTACT_ID
    );

    if (discussion?.id != null) {
      await this.queries.discussions.updateById(discussion.id, {
        lastMessageId: id,
        lastMessageContent: null,
        lastMessageTimestamp: now,
        updatedAt: now,
      });
    }

    return {
      id,
      ownerUserId: this.ownerUserId,
      contactUserId: SELF_CONTACT_ID,
      content,
      type: MessageType.TEXT,
      direction: MessageDirection.OUTGOING,
      status: MessageStatus.SENT,
      timestamp: now,
    };
  }

  async getMessages(): Promise<Message[]> {
    const rows = await this.queries.messages.getVisibleByOwnerAndContact(
      this.ownerUserId,
      SELF_CONTACT_ID
    );

    const result: Message[] = [];

    for (const row of rows) {
      try {
        const plaintext = await this.decryptContent(row.content);
        result.push({
          id: row.id,
          ownerUserId: row.ownerUserId,
          contactUserId: row.contactUserId,
          content: plaintext,
          type: row.type,
          direction: MessageDirection.OUTGOING,
          status: row.status,
          timestamp: row.timestamp,
        });
      } catch {
        // Skip messages that cannot be decrypted
      }
    }

    return result;
  }

  async editMessage(id: number, newContent: string): Promise<void> {
    const row = await this.queries.messages.getById(id);
    if (!row) return;

    const encryptedContent = await this.encryptContent(newContent);
    const existingMetadata = row.metadata
      ? JSON.parse(row.metadata as string)
      : {};

    await this.queries.messages.updateById(id, {
      content: encryptedContent,
      metadata: JSON.stringify({ ...existingMetadata, edited: true }),
    });
  }

  /**
   * Sets what the discussion row saves about the last note (its id and its
   * time) from the notes that remain, or clears it when none remains. Called
   * after a note is removed: otherwise the row keeps the time of a note that
   * no longer exists, which the list shows again after a restart and which
   * stays in the database as a trace of the removed note.
   */
  private async refreshLastNote(tx: GossipSqliteTx): Promise<void> {
    const discussion = await this.queries.discussions.getByOwnerAndContact(
      this.ownerUserId,
      SELF_CONTACT_ID,
      tx
    );
    if (discussion?.id == null) return;
    const last = await this.queries.messages.getLastTextByOwnerAndContact(
      this.ownerUserId,
      SELF_CONTACT_ID,
      tx
    );
    const lastId = last?.id ?? null;
    const lastTime = last?.timestamp ?? null;
    if (
      discussion.lastMessageId === lastId &&
      (discussion.lastMessageTimestamp?.getTime() ?? null) ===
        (lastTime?.getTime() ?? null)
    )
      return;
    await this.queries.discussions.updateById(
      discussion.id,
      {
        lastMessageId: lastId,
        // Never the text: a note's content is stored encrypted only.
        lastMessageContent: null,
        lastMessageTimestamp: lastTime,
      },
      tx
    );
  }

  async deleteMessage(id: number): Promise<void> {
    // Delete any reactions that reference this message via metadata.originalMessageId
    const reactions = await this.queries.messages.getReactionsByOwnerAndContact(
      this.ownerUserId,
      SELF_CONTACT_ID
    );

    const toDelete = reactions.filter(row => {
      if (!row.metadata) return false;
      try {
        const meta = JSON.parse(row.metadata as string);
        return meta?.originalMessageId === id;
      } catch {
        return false;
      }
    });

    // One transaction: the note, its reactions and the discussion's saved
    // last note change together or not at all.
    await this.queries.conn.withTransaction(async tx => {
      for (const reaction of toDelete) {
        await this.queries.messages.deleteById(reaction.id, tx);
      }
      await this.queries.messages.deleteById(id, tx);
      await this.refreshLastNote(tx);
    });
  }

  async sendReaction(
    emoji: string,
    originalMessageDbId: number
  ): Promise<{ id: number; emoji: string; originalMessageId: number }> {
    const encryptedEmoji = await this.encryptContent(emoji);
    const now = new Date();

    const id = await this.queries.messages.insert({
      ownerUserId: this.ownerUserId,
      contactUserId: SELF_CONTACT_ID,
      content: encryptedEmoji,
      type: MessageType.REACTION,
      direction: MessageDirection.OUTGOING,
      status: MessageStatus.SENT,
      timestamp: now,
      metadata: JSON.stringify({ originalMessageId: originalMessageDbId }),
    });

    return { id, emoji, originalMessageId: originalMessageDbId };
  }

  async removeReaction(reactionId: number): Promise<void> {
    await this.queries.messages.deleteById(reactionId);
  }

  async getRetentionInfo(): Promise<{
    duration: number | null;
    setAt: number | null;
  }> {
    const row = await this.queries.discussions.getByOwnerAndContact(
      this.ownerUserId,
      SELF_CONTACT_ID
    );
    return {
      duration: row?.messageRetentionDuration ?? null,
      setAt: row?.retentionPolicySetAt ?? null,
    };
  }

  async setRetentionPolicy(durationSeconds: number | null): Promise<void> {
    const duration =
      durationSeconds != null && durationSeconds > 0 ? durationSeconds : null;
    await this.queries.discussions.updateByOwnerAndContact(
      this.ownerUserId,
      SELF_CONTACT_ID,
      {
        messageRetentionDuration: duration,
        retentionPolicySetAt: duration ? Date.now() : null,
      }
    );
  }

  async getReactions(): Promise<
    { id: number; emoji: string; originalMessageId: number }[]
  > {
    const rows = await this.queries.messages.getReactionsByOwnerAndContact(
      this.ownerUserId,
      SELF_CONTACT_ID
    );

    const result: { id: number; emoji: string; originalMessageId: number }[] =
      [];

    for (const row of rows) {
      try {
        const emoji = await this.decryptContent(row.content);
        const meta = row.metadata ? JSON.parse(row.metadata as string) : null;
        const originalMessageId = meta?.originalMessageId;
        if (typeof originalMessageId === 'number') {
          result.push({ id: row.id, emoji, originalMessageId });
        }
      } catch {
        // Skip reactions that cannot be decrypted
      }
    }

    return result;
  }
}
