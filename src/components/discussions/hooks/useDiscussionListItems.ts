import { useMemo } from 'react';
import {
  Contact,
  DiscussionDirection,
  SessionStatus,
  SELF_CONTACT_ID,
} from '@massalabs/gossip-sdk';
import type { Discussion } from '@massalabs/gossip-sdk';
import { useDiscussionStore } from '../../../stores/discussionStore';
import { LastMessageInfo } from '../DiscussionListItem';
import { DiscussionFilter } from '../../../stores/discussionStore';
import i18n from '../../../i18n';

// =============================================================================
// Types
// =============================================================================

/**
 * Where an item goes when My Notes and the contact requests open the list:
 * above the other chats, outside the virtualized part (`DiscussionList`).
 * Unset: in the virtualized part.
 */
export type ItemPlace = 'notes' | 'requests';

export type HeaderItem = {
  type: 'header';
  /** i18n key (discussions namespace) — translated in the renderer. */
  labelKey: string;
  key: string;
  place?: ItemPlace;
};

export type DiscussionItem = {
  type: 'discussion';
  discussion: Discussion;
  contact: Contact;
  lastMessage: LastMessageInfo;
  isSelected: boolean;
  place?: ItemPlace;
};

export type ContactItem = {
  type: 'contact';
  contact: Contact;
  /** Search results only: always in the virtualized part. */
  place?: never;
};

export type VirtualItem = HeaderItem | DiscussionItem | ContactItem;

// =============================================================================
// Hooks
// =============================================================================

/**
 * Creates a Map for O(1) contact lookup by userId
 */
export function useContactsMap(contacts: Contact[]): Map<string, Contact> {
  return useMemo(() => {
    const map = new Map<string, Contact>();
    contacts.forEach(contact => map.set(contact.userId, contact));
    return map;
  }, [contacts]);
}

/**
 * Filters discussions based on search query
 */
export function useFilteredDiscussions(
  discussions: Discussion[],
  contactsMap: Map<string, Contact>,
  searchQuery: string
): Discussion[] {
  return useMemo(() => {
    // No search query - return all open discussions
    if (!searchQuery.trim()) {
      return discussions;
    }

    // Filter by search query
    const query = searchQuery.toLowerCase().trim();
    return discussions.filter(discussion => {
      const contact = contactsMap.get(discussion.contactUserId);

      let displayName = '';
      let userId = '';

      if (!contact) {
        // Special-case self discussion: it has no contact entry but should still
        // be searchable by its localized title ("My Notes", etc.).
        if (discussion.contactUserId !== SELF_CONTACT_ID) {
          return false;
        }
        displayName = i18n.t('discussions:selfDiscussion.title') ?? '';
        userId = SELF_CONTACT_ID;
      } else {
        displayName = discussion.customName || contact.name || '';
        userId = contact.userId || '';
      }

      const nameLc = displayName.toLowerCase();
      const userIdLc = userId.toLowerCase();

      return nameLc.includes(query) || userIdLc.includes(query);
    });
  }, [discussions, contactsMap, searchQuery]);
}

/**
 * Filters contacts based on search query
 */
export function useFilteredContacts(
  contacts: Contact[],
  searchQuery: string
): Contact[] {
  return useMemo(() => {
    const query = searchQuery.toLowerCase().trim();
    if (!query) return [];

    return contacts.filter(contact => {
      const name = (contact.name || '').toLowerCase();
      const userId = (contact.userId || '').toLowerCase();
      return name.includes(query) || userId.includes(query);
    });
  }, [contacts, searchQuery]);
}

/**
 * The order of contact requests: received first, then sent, the newest
 * activity first in each.
 */
function compareRequests(a: Discussion, b: Discussion): number {
  const dirRank = (d: Discussion) =>
    d.direction === DiscussionDirection.RECEIVED ? 0 : 1;
  const dirDiff = dirRank(a) - dirRank(b);
  if (dirDiff !== 0) return dirDiff;
  const time = (d: Discussion) =>
    d.lastMessageTimestamp?.getTime() ||
    d.updatedAt?.getTime() ||
    d.createdAt.getTime();
  // Newer (larger) timestamps first.
  return time(b) - time(a);
}

/**
 * Builds the virtualized item list from filtered discussions and contacts
 *
 * With `notesAndRequestsFirst` (the main list, filter "all", no search), My
 * Notes comes first whatever its last activity and whether it is pinned,
 * then the contact requests, and only then the pinned and the other
 * discussions (product owner's order). Those first items carry a `place`.
 */
export function useVirtualItems(
  filteredDiscussions: Discussion[],
  filteredContacts: Contact[],
  contactsMap: Map<string, Contact>,
  lastMessages: Map<string, LastMessageInfo>,
  activeUserId: string | undefined,
  isSearching: boolean,
  filter: DiscussionFilter = 'all',
  notesAndRequestsFirst = false
): VirtualItem[] {
  const sessionsStatuses = useDiscussionStore(s => s.sessionsStatuses);
  return useMemo(() => {
    const items: VirtualItem[] = [];

    const getContactForDiscussion = (
      discussion: Discussion
    ): Contact | undefined => {
      const existing = contactsMap.get(discussion.contactUserId);
      if (existing) return existing;
      if (discussion.contactUserId === SELF_CONTACT_ID) {
        // Synthetic contact for self-discussion; UI ignores name and avatar and
        // uses i18n + special rendering instead.
        return {
          ownerUserId: discussion.ownerUserId,
          userId: SELF_CONTACT_ID,
          name: '',
          avatar: null,
          publicKeys: new Uint8Array(0),
          isOnline: false,
          lastSeen: discussion.updatedAt ?? discussion.createdAt,
          createdAt: discussion.createdAt,
        } as Contact;
      }
      return undefined;
    };

    // In search mode, show sections for discussions and contacts
    if (isSearching) {
      // Discussions section
      if (filteredDiscussions.length > 0) {
        items.push({
          type: 'header',
          labelKey: 'list.sections.discussions',
          key: 'header-discussions',
        });

        filteredDiscussions.forEach(discussion => {
          const contact = getContactForDiscussion(discussion);
          if (contact) {
            items.push({
              type: 'discussion',
              discussion,
              contact,
              lastMessage: lastMessages.get(discussion.contactUserId),
              isSelected: discussion.contactUserId === activeUserId,
            });
          }
        });
      }

      // Contacts section
      if (filteredContacts.length > 0) {
        items.push({
          type: 'header',
          labelKey: 'list.sections.contacts',
          key: 'header-contacts',
        });

        filteredContacts.forEach(contact => {
          items.push({ type: 'contact', contact });
        });
      }
    } else {
      // Normal mode - filter discussions based on selected filter
      let discussionsToShow: Discussion[] = [];

      if (filter === 'pending') {
        // Show only pending discussions
        // Sort by direction: RECEIVED first, then INITIATED.
        // Within each direction group, sort by latest activity time (newest first)
        // to maintain the intended ordering from the store.
        discussionsToShow = filteredDiscussions.filter(d => {
          const status = sessionsStatuses.get(d.contactUserId);
          return (
            status != null &&
            [SessionStatus.SelfRequested, SessionStatus.PeerRequested].includes(
              status
            )
          );
        });

        discussionsToShow.sort(compareRequests);
      } else if (filter === 'unread') {
        // Show only unread active discussions
        discussionsToShow = filteredDiscussions.filter(d => {
          const status = sessionsStatuses.get(d.contactUserId);
          return (
            status != null &&
            [
              SessionStatus.Active,
              SessionStatus.Saturated,
              SessionStatus.Killed,
            ].includes(status) &&
            d.unreadCount > 0
          );
        });

        // Sort by latest message timestamp (newest first)
        discussionsToShow.sort((a, b) => {
          const hasMessageA = !!a.lastMessageTimestamp;
          const hasMessageB = !!b.lastMessageTimestamp;
          if (hasMessageA && !hasMessageB) return -1;
          if (!hasMessageA && hasMessageB) return 1;
          const timeA =
            a.lastMessageTimestamp?.getTime() ||
            a.updatedAt?.getTime() ||
            a.createdAt.getTime();
          const timeB =
            b.lastMessageTimestamp?.getTime() ||
            b.updatedAt?.getTime() ||
            b.createdAt.getTime();
          return timeB - timeA;
        });
      } else {
        // 'all' - show all discussions respecting the store's sorting order
        // The store already sorts by pinned, then status priority (PENDING first), then activity time
        // We separate into sections while preserving that order
        const pinnedDiscussions: Discussion[] = [];
        const pendingDiscussions: Discussion[] = [];
        const activeDiscussions: Discussion[] = [];
        let notes: Discussion | undefined;

        // filteredDiscussions is already sorted by the store
        filteredDiscussions.forEach(discussion => {
          // Taken out before the pinned ones: My Notes is shown once, first.
          if (
            notesAndRequestsFirst &&
            discussion.contactUserId === SELF_CONTACT_ID
          ) {
            notes = discussion;
            return;
          }
          if (discussion.pinned) {
            pinnedDiscussions.push(discussion);
            return;
          }
          if (discussion.contactUserId === SELF_CONTACT_ID) {
            activeDiscussions.push(discussion);
            return;
          }
          const status = sessionsStatuses.get(discussion.contactUserId);
          if (
            status != null &&
            [SessionStatus.SelfRequested, SessionStatus.PeerRequested].includes(
              status
            )
          ) {
            pendingDiscussions.push(discussion);
          } else if (
            status != null &&
            [
              SessionStatus.Active,
              SessionStatus.Saturated,
              SessionStatus.Killed,
            ].includes(status)
          ) {
            activeDiscussions.push(discussion);
          }
        });

        const pushRow = (discussion: Discussion, place?: ItemPlace) => {
          const contact = getContactForDiscussion(discussion);
          if (!contact) return;
          items.push({
            type: 'discussion',
            discussion,
            contact,
            lastMessage: lastMessages.get(discussion.contactUserId),
            isSelected: discussion.contactUserId === activeUserId,
            ...(place ? { place } : {}),
          });
        };
        const pushSection = (
          name: 'pinned' | 'pending' | 'active',
          list: Discussion[],
          place?: ItemPlace
        ) => {
          if (list.length === 0) return;
          items.push({
            type: 'header',
            labelKey: `list.sections.${name}`,
            key: `header-${name}`,
            ...(place ? { place } : {}),
          });
          list.forEach(discussion => pushRow(discussion, place));
        };

        // Sorted here rather than kept in the store's order: the store sorts
        // with the statuses it knew when it fetched, and a request whose
        // status arrived later (a request received while the list is open)
        // would stay last among them.
        pendingDiscussions.sort(compareRequests);

        if (notesAndRequestsFirst) {
          // My Notes, without a header: the first row of the list.
          if (notes) pushRow(notes, 'notes');
          pushSection('pending', pendingDiscussions, 'requests');
          pushSection('pinned', pinnedDiscussions);
        } else {
          pushSection('pinned', pinnedDiscussions);
          pushSection('pending', pendingDiscussions);
        }
        pushSection('active', activeDiscussions);
      }

      // For 'pending' and 'unread' filters, show discussions directly without headers
      discussionsToShow.forEach(discussion => {
        const contact = getContactForDiscussion(discussion);
        if (contact) {
          items.push({
            type: 'discussion',
            discussion,
            contact,
            lastMessage: lastMessages.get(discussion.contactUserId),
            isSelected: discussion.contactUserId === activeUserId,
          });
        }
      });
    }

    return items;
  }, [
    filteredDiscussions,
    filteredContacts,
    contactsMap,
    lastMessages,
    activeUserId,
    isSearching,
    filter,
    sessionsStatuses,
    notesAndRequestsFirst,
  ]);
}
