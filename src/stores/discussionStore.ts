import { logger } from '../utils/logger.ts';
import { create } from 'zustand';
import { Contact, SessionStatus, SELF_CONTACT_ID } from '@massalabs/gossip-sdk';
import type { Discussion } from '@massalabs/gossip-sdk';
import { getSdk } from './sdkStore';
import { createDiscussionEventHandlers } from './discussionStore.events';
import { createSelectors } from './utils/createSelectors';
import { shownStatus } from '../utils/conversations';
import { useAccountStore } from './accountStore';

/** The last note of My Notes, as the list shows it. */
export type NotesLastMessage = { content: string; timestamp: Date };

/** `archived`: the archives the user moved out of the list (§5.12), on their own page. */
export type DiscussionFilter = 'all' | 'unread' | 'pending' | 'archived';

interface DiscussionStoreState {
  discussions: Discussion[];
  sessionsStatuses: Map<string, SessionStatus>;
  contacts: Contact[];
  lastMessages: Map<string, { content: string; timestamp: Date }>;
  openNameModals: Set<number>;
  cleanupFn: (() => void) | null;
  isInitializing: boolean;
  filter: DiscussionFilter;
  /**
   * The last note of My Notes, known once the notes were read in this
   * session (`selfMessageStore`); null when there is none; undefined when
   * not known yet. The SDK keeps no text of the notes on their discussion,
   * only the time of the last one sent, and tells nothing when a note is
   * sent, edited or deleted: the notes' store tells this store instead.
   */
  notesLastMessage: NotesLastMessage | null | undefined;
  /**
   * What the SDK itself saves on the My Notes discussion, from the last
   * fetch. `notesLastMessage` is written over the row of the list, so the
   * SDK's own values are kept here to return to them when the last note is
   * not known any more (a first note whose sending failed, before the notes
   * were read): otherwise the row would keep the time of that failed note.
   */
  notesSaved: NotesSaved | undefined;

  init: () => void;
  cleanup: () => void;
  setModalOpen: (discussionId: number, isOpen: boolean) => void;
  isModalOpen: (discussionId: number) => boolean;
  setFilter: (filter: DiscussionFilter) => void;
  patchDiscussion: (discussionId: number, patch: Partial<Discussion>) => void;
  /** Called by the notes' store whenever its notes change. */
  setNotesLastMessage: (last: NotesLastMessage | null | undefined) => void;
}

/** The fields of the My Notes discussion that the last note is written over. */
type NotesSaved = Pick<Discussion, 'lastMessageTimestamp' | 'updatedAt'>;

/**
 * The discussions and last messages with My Notes' last note applied, when
 * it is known, the way the SDK fills them for another conversation.
 */
function withNotesLastMessage(
  discussions: Discussion[],
  lastMessages: Map<string, NotesLastMessage>,
  last: NotesLastMessage | null | undefined,
  saved: NotesSaved | undefined
): { discussions: Discussion[]; lastMessages: Map<string, NotesLastMessage> } {
  const notes = discussions.find(d => d.contactUserId === SELF_CONTACT_ID);
  const nextMessages = new Map(lastMessages);
  if (last === undefined) {
    // Not read yet in this session: the time of the last note sent, which
    // the SDK keeps, without its text. The row goes back to the SDK's own
    // values, in case a note that was never stored was shown on it.
    const savedTime = saved
      ? saved.lastMessageTimestamp
      : (notes?.lastMessageTimestamp ?? null);
    nextMessages.delete(SELF_CONTACT_ID);
    if (savedTime)
      nextMessages.set(SELF_CONTACT_ID, { content: '', timestamp: savedTime });
    return {
      discussions:
        notes && saved
          ? discussions.map(d => (d === notes ? { ...d, ...saved } : d))
          : discussions,
      lastMessages: nextMessages,
    };
  }
  if (last) nextMessages.set(SELF_CONTACT_ID, last);
  else nextMessages.delete(SELF_CONTACT_ID);
  return {
    discussions: notes
      ? discussions.map(d =>
          d === notes
            ? {
                ...d,
                lastMessageTimestamp: last?.timestamp ?? null,
                updatedAt: last?.timestamp ?? d.updatedAt,
              }
            : d
        )
      : discussions,
    lastMessages: nextMessages,
  };
}

const useDiscussionStoreBase = create<DiscussionStoreState>((set, get) => ({
  discussions: [],
  sessionsStatuses: new Map<string, SessionStatus>(),
  contacts: [],
  lastMessages: new Map(),
  openNameModals: new Set<number>(),
  cleanupFn: null,
  isInitializing: false,
  filter: 'all',
  notesLastMessage: undefined,
  notesSaved: undefined,

  init: () => {
    const ownerUserId = useAccountStore.getState().userProfile?.userId;

    if (!ownerUserId || get().cleanupFn || get().isInitializing) return;

    set({ isInitializing: true });

    // Set by cleanup() so an in-flight fetch can't repopulate the store
    // with the previous account's data after logout.
    let disposed = false;
    let isFetching = false;
    // Peers whose status is shown as a request waiting (`shownStatus`).
    const shownAsRequest = new Set<string>();
    const fetchData = async () => {
      if (isFetching || disposed) return;
      isFetching = true;
      try {
        const sdk = getSdk();
        const isSessionOpen = sdk.isSessionOpen;

        // Fetch discussions
        const discussionsList = isSessionOpen
          ? await sdk.discussions.list()
          : [];
        if (disposed) return;

        // Fetch contacts
        let contactsList: Contact[] = [];
        if (isSessionOpen) {
          contactsList = await sdk.contacts.list();
        }
        if (disposed) return;
        const contactOf = new Map(contactsList.map(c => [c.userId, c]));

        // Initialize sessionsStatuses map if empty. The request of a member
        // of a shared chat is shown as a request waiting, its connection
        // open or not (§5.12); once answered, its live status again.
        if (isSessionOpen) {
          const initial = get().sessionsStatuses.size === 0;
          const statusMap = new Map(get().sessionsStatuses);
          for (const d of discussionsList) {
            if (d.contactUserId === SELF_CONTACT_ID) continue;
            const contact = contactOf.get(d.contactUserId);
            const isRequest = contact?.connection === 'requested';
            if (!initial && !isRequest && !shownAsRequest.has(d.contactUserId))
              continue;
            if (isRequest) shownAsRequest.add(d.contactUserId);
            else shownAsRequest.delete(d.contactUserId);
            statusMap.set(
              d.contactUserId,
              shownStatus(sdk.discussions.getStatus(d.contactUserId), contact)
            );
          }
          set({ sessionsStatuses: statusMap });
        }

        // Sort discussions. Snapshot the statuses once instead of re-reading
        // the store inside the comparator (O(n log n) store reads otherwise).
        const statuses = get().sessionsStatuses;
        const isRequested = (status: SessionStatus | undefined): boolean =>
          status === SessionStatus.SelfRequested ||
          status === SessionStatus.PeerRequested;

        const getActivityTime = (discussion: Discussion): number => {
          if (discussion.lastMessageTimestamp) {
            return discussion.lastMessageTimestamp.getTime();
          }
          const status = statuses.get(discussion.contactUserId);
          if (isRequested(status) && discussion.updatedAt) {
            return discussion.updatedAt.getTime();
          }
          return discussion.createdAt.getTime();
        };

        const getStatusPriority = (
          status: SessionStatus | undefined
        ): number => {
          if (isRequested(status)) return 0;
          if (status === SessionStatus.Active) return 1;
          return 2;
        };

        const getPinnedPriority = (discussion: Discussion): number =>
          discussion.pinned ? 0 : 1;

        // Sort a copy — the SDK owns the array returned by list().
        const sortedDiscussions = [...discussionsList].sort((a, b) => {
          const pinnedDiff = getPinnedPriority(a) - getPinnedPriority(b);
          if (pinnedDiff !== 0) return pinnedDiff;

          if (isSessionOpen) {
            const statusDiff =
              getStatusPriority(statuses.get(a.contactUserId)) -
              getStatusPriority(statuses.get(b.contactUserId));
            if (statusDiff !== 0) return statusDiff;
          }

          return getActivityTime(b) - getActivityTime(a);
        });

        // Derive lastMessages
        const messagesMap = new Map<
          string,
          { content: string; timestamp: Date }
        >();
        sortedDiscussions.forEach(discussion => {
          if (
            discussion.lastMessageContent &&
            discussion.lastMessageTimestamp
          ) {
            messagesMap.set(discussion.contactUserId, {
              content: discussion.lastMessageContent,
              timestamp: discussion.lastMessageTimestamp,
            });
          }
        });

        // Fresh from the SDK: its own values for My Notes, before the last
        // note known here is written over them.
        const notesRow = sortedDiscussions.find(
          d => d.contactUserId === SELF_CONTACT_ID
        );
        const notesSaved = notesRow && {
          lastMessageTimestamp: notesRow.lastMessageTimestamp,
          updatedAt: notesRow.updatedAt,
        };
        set({
          ...withNotesLastMessage(
            sortedDiscussions,
            messagesMap,
            get().notesLastMessage,
            notesSaved
          ),
          notesSaved,
          contacts: contactsList,
        });
      } catch (error) {
        logger.error('Discussion/contacts fetch error:', error);
      } finally {
        isFetching = false;
      }
    };

    // Initial fetch
    fetchData();

    const sdk = getSdk();
    const removeEventHandlers = createDiscussionEventHandlers(
      sdk,
      set,
      fetchData
    );
    const cleanupFn = () => {
      disposed = true;
      removeEventHandlers();
    };

    set({ cleanupFn, isInitializing: false });
  },

  cleanup: () => {
    get().cleanupFn?.();
    set({
      sessionsStatuses: new Map<string, SessionStatus>(),
      cleanupFn: null,
      isInitializing: false,
      discussions: [],
      contacts: [],
      lastMessages: new Map(),
      notesLastMessage: undefined,
      notesSaved: undefined,
    });
  },

  setModalOpen: (discussionId: number, isOpen: boolean) => {
    const currentModals = get().openNameModals;
    const currentlyOpen = currentModals.has(discussionId);

    if (isOpen === currentlyOpen) return;

    const openModals = new Set(currentModals);
    if (isOpen) {
      openModals.add(discussionId);
    } else {
      openModals.delete(discussionId);
    }
    set({ openNameModals: openModals });
  },

  isModalOpen: (discussionId: number) => {
    return get().openNameModals.has(discussionId);
  },

  setFilter: (filter: DiscussionFilter) => {
    set({ filter });
  },

  patchDiscussion: (discussionId: number, patch: Partial<Discussion>) => {
    set(state => ({
      discussions: state.discussions.map(d =>
        d.id === discussionId ? { ...d, ...patch } : d
      ),
    }));
  },

  setNotesLastMessage: last => {
    set(state => ({
      notesLastMessage: last,
      ...withNotesLastMessage(
        state.discussions,
        state.lastMessages,
        last,
        state.notesSaved
      ),
    }));
  },
}));

export const useDiscussionStore = createSelectors(useDiscussionStoreBase);
