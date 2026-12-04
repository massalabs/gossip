import { logger } from '../utils/logger.ts';
import { create } from 'zustand';
import {
  Message,
  MessageDirection,
  MessageStatus,
  MessageType,
} from '@massalabs/gossip-sdk';
import { createSelectors } from './utils/createSelectors';
import { getSdk } from './sdkStore';
import { useAccountStore } from './accountStore';
import { useDiscussionStore } from './discussionStore';
import {
  groupReactions,
  addOptimisticReaction,
  replaceReactionId,
  decrementReaction,
  findReactionById,
  restoreReactionGroup,
  type ReactionsMap,
} from './selfMessageStore.helpers';

interface SelfMessageStore {
  messages: Message[];
  reactions: ReactionsMap;
  isLoading: boolean;
  /** All the notes were read (`loadMessages`), not only those sent since. */
  loaded: boolean;
  loadMessages: () => Promise<void>;
  loadReactions: () => Promise<void>;
  sendMessage: (content: string) => Promise<void>;
  editMessage: (id: number, newContent: string) => Promise<void>;
  deleteMessage: (id: number) => Promise<void>;
  sendReaction: (emoji: string, messageDbId: number) => Promise<void>;
  removeReaction: (reactionId: number) => Promise<void>;
  clearMessages: () => void;
}

/** The latest of `messages`, as the list shows it; null when there is none. */
function lastNote(
  messages: Message[]
): { content: string; timestamp: Date } | null {
  let last: Message | null = null;
  for (const m of messages) {
    if (!last || m.timestamp.getTime() >= last.timestamp.getTime()) last = m;
  }
  return last ? { content: last.content, timestamp: last.timestamp } : null;
}

/**
 * Counts the times the notes were cleared (lock, logout, account import or
 * switch). An operation notes the number before it waits for the SDK and
 * drops its result when the number changed meanwhile: without this, a load or
 * a failed write finishing late would put the PREVIOUS account's notes back
 * in this store, and their last text on the next account's list.
 */
let clearedCount = 0;

const useSelfMessageStoreBase = create<SelfMessageStore>((set, get) => ({
  messages: [],
  reactions: new Map(),
  isLoading: false,
  loaded: false,

  loadMessages: async () => {
    const sdk = getSdk();
    if (!sdk.isSessionOpen) return;

    const startedAt = clearedCount;
    set({ isLoading: true });
    try {
      const messages = await sdk.selfMessages.getMessages();
      if (startedAt !== clearedCount) return;
      // Preserve any in-flight optimistic messages (no id yet) so a concurrent
      // send isn't wiped by this load.
      set(state => {
        const optimistic = state.messages.filter(m => m.id == null);
        return { messages: [...messages, ...optimistic], loaded: true };
      });
    } catch (error) {
      logger.error('Failed to load self messages', error);
    } finally {
      // After a clear, `isLoading` belongs to the next account's load.
      if (startedAt === clearedCount) set({ isLoading: false });
    }
  },

  loadReactions: async () => {
    const sdk = getSdk();
    if (!sdk.isSessionOpen) return;

    const startedAt = clearedCount;
    try {
      const raw = await sdk.selfMessages.getReactions();
      if (startedAt !== clearedCount) return;
      set({ reactions: groupReactions(raw) });
    } catch (error) {
      logger.error('Failed to load self reactions', error);
    }
  },

  sendMessage: async (content: string) => {
    const trimmed = content.trim();
    if (!trimmed) return;

    const sdk = getSdk();
    if (!sdk.isSessionOpen) return;
    const userProfile = useAccountStore.getState().userProfile;
    if (!userProfile?.userId) return;

    // Client-generated messageId so the React key (msg-${messageId}) stays
    // stable across the optimistic → persisted patch. The SDK itself doesn't
    // store messageId for self-messages, so we preserve ours after the write.
    const localMessageId = crypto.getRandomValues(new Uint8Array(12));
    const optimistic: Message = {
      ownerUserId: userProfile.userId,
      contactUserId: '__self__',
      content: trimmed,
      type: MessageType.TEXT,
      direction: MessageDirection.OUTGOING,
      status: MessageStatus.SENT,
      timestamp: new Date(),
      messageId: localMessageId,
    };
    set(state => ({ messages: [...state.messages, optimistic] }));

    const startedAt = clearedCount;
    try {
      const message = await sdk.selfMessages.send(trimmed);
      if (startedAt !== clearedCount) return;
      set(state => ({
        messages: state.messages.map(m =>
          m === optimistic ? { ...message, messageId: localMessageId } : m
        ),
      }));
    } catch (error) {
      logger.error('Failed to send self message', error);
      if (startedAt !== clearedCount) return;
      set(state => ({
        messages: state.messages.filter(m => m !== optimistic),
      }));
    }
  },

  editMessage: async (id: number, newContent: string) => {
    const sdk = getSdk();
    if (!sdk.isSessionOpen) return;

    const original = get().messages.find(m => m.id === id);
    if (!original) return;

    set(state => ({
      messages: state.messages.map(m =>
        m.id === id
          ? {
              ...m,
              content: newContent,
              metadata: { ...(m.metadata as object), edited: true },
            }
          : m
      ),
    }));

    const startedAt = clearedCount;
    try {
      await sdk.selfMessages.editMessage(id, newContent);
    } catch (error) {
      logger.error('Failed to edit self message', error);
      if (startedAt !== clearedCount) return;
      // Revert just this message in-place so concurrent optimistic sends
      // aren't wiped by a full reload.
      set(state => ({
        messages: state.messages.map(m => (m.id === id ? original : m)),
      }));
    }
  },

  deleteMessage: async (id: number) => {
    const sdk = getSdk();
    if (!sdk.isSessionOpen) return;

    const removed = get().messages.find(m => m.id === id);
    const removedReactions = get().reactions.get(id);
    set(state => {
      const nextReactions = new Map(state.reactions);
      nextReactions.delete(id);
      return {
        messages: state.messages.filter(m => m.id !== id),
        reactions: nextReactions,
      };
    });

    const startedAt = clearedCount;
    try {
      await sdk.selfMessages.deleteMessage(id);
    } catch (error) {
      logger.error('Failed to delete self message', error);
      if (removed && startedAt === clearedCount) {
        set(state => {
          const nextReactions = new Map(state.reactions);
          if (removedReactions) nextReactions.set(id, removedReactions);
          return {
            messages: [...state.messages, removed].sort(
              (a, b) => a.timestamp.getTime() - b.timestamp.getTime()
            ),
            reactions: nextReactions,
          };
        });
      }
    }
  },

  sendReaction: async (emoji: string, messageDbId: number) => {
    const sdk = getSdk();
    if (!sdk.isSessionOpen) return;

    const tempId = -Date.now();
    set(state => ({
      reactions: addOptimisticReaction(
        state.reactions,
        messageDbId,
        emoji,
        tempId
      ),
    }));

    const startedAt = clearedCount;
    try {
      const reaction = await sdk.selfMessages.sendReaction(emoji, messageDbId);
      if (startedAt !== clearedCount) return;
      set(state => ({
        reactions: replaceReactionId(
          state.reactions,
          messageDbId,
          tempId,
          reaction.id
        ),
      }));
    } catch (error) {
      logger.error('Failed to send self reaction', error);
      if (startedAt !== clearedCount) return;
      set(state => ({
        reactions: decrementReaction(
          state.reactions,
          messageDbId,
          g => g.myReactionId === tempId
        ),
      }));
    }
  },

  removeReaction: async (reactionId: number) => {
    const sdk = getSdk();
    if (!sdk.isSessionOpen) return;

    const revertInfo = findReactionById(get().reactions, reactionId);
    if (!revertInfo) return;

    set(state => ({
      reactions: decrementReaction(
        state.reactions,
        revertInfo.messageId,
        g => g.myReactionId === reactionId
      ),
    }));

    const startedAt = clearedCount;
    try {
      await sdk.selfMessages.removeReaction(reactionId);
    } catch (error) {
      logger.error('Failed to remove self reaction', error);
      if (startedAt !== clearedCount) return;
      set(state => ({
        reactions: restoreReactionGroup(
          state.reactions,
          revertInfo.messageId,
          revertInfo.group
        ),
      }));
    }
  },

  clearMessages: () => {
    clearedCount += 1;
    set({
      messages: [],
      reactions: new Map(),
      loaded: false,
      isLoading: false,
    });
  },
}));

// The list's My Notes row follows the notes as they change, sent, edited or
// deleted, optimistic or not, the way a conversation's row follows its
// messages: the SDK sends no event for the notes. Before the notes are read,
// a note sent is still the last one, but no note known does not mean none:
// the list then keeps to what the SDK keeps (on locking or importing an
// account too, which clears the notes).
useSelfMessageStoreBase.subscribe((state, prev) => {
  if (state.messages === prev.messages) return;
  const last = lastNote(state.messages);
  useDiscussionStore
    .getState()
    .setNotesLastMessage(last ?? (state.loaded ? null : undefined));
});

export const useSelfMessageStore = createSelectors(useSelfMessageStoreBase);
