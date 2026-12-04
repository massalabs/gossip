import { logger } from '../utils/logger.ts';
import React, {
  useCallback,
  useEffect,
  useRef,
  useState,
  useMemo,
} from 'react';
import { useTranslation } from 'react-i18next';
import DiscussionListPanel from '../components/discussions/DiscussionList';
import DiscussionFilterButtons from '../components/discussions/DiscussionFilterButtons';
import GroupListSection from '../components/groups/GroupListSection';
import ArchivedChatsRow from '../components/discussions/ArchivedChatsRow';
import { useAccountStore } from '../stores/accountStore';
import { useAppStore } from '../stores/appStore';
import { useNavigate } from 'react-router-dom';
import { Plus, X, Settings, Lock, Globe } from 'react-feather';
import Button from '../components/ui/Button';
import SearchBar from '../components/ui/SearchBar';
import { useSearch } from '../hooks/useSearch';
import { PrivacyGraphic } from '../components/graphics';
import PageLayout from '../components/ui/Layout/PageLayout';
import UserProfileAvatar from '../components/avatar/UserProfileAvatar';
import QrCodeIcon from '../components/ui/customIcons/QrCodeIcon';
import ThreeDotMenu, { MenuItem } from '../components/ui/ThreeDotMenu';
import { ROUTES } from '../constants/routes';
import { useDiscussionStore } from '../stores/discussionStore';
import { useGossipSdk } from '../hooks/useGossipSdk';
import { SessionStatus, SELF_CONTACT_ID } from '@massalabs/gossip-sdk';
import { useOnlineStore } from '../stores/useOnlineStore';
import { useOfflineLabel } from '../hooks/useMeshLinks';
import { useSwipeFilter } from '../hooks/useSwipeFilter';
import { useUiStore } from '../stores/uiStore';
import { prewarmShareQR } from '../components/settings/shareContactQrCache';
import { generateDeepLinkUrl } from '../utils/invite';
import { useGroupStore } from '../stores/groupStore';
import { useOpenChat } from '../hooks/useOpenChat';
import { isConversationRow } from '../utils/conversations';

const Discussions: React.FC = () => {
  const { t } = useTranslation('discussions');
  const gossip = useGossipSdk();
  const navigate = useNavigate();
  const isLoading = useAccountStore(s => s.isLoading);
  const username = useAccountStore(s => s.userProfile?.username);
  const userId = useAccountStore(s => s.userProfile?.userId);
  const logout = useAccountStore(s => s.logout);

  // Pre-warm the share-contact QR code in the background so opening the share
  // page from the header feels instant. Re-runs when username changes.
  useEffect(() => {
    if (!userId || !username) return;
    const deepLinkUrl = generateDeepLinkUrl(userId, username);
    void prewarmShareQR(deepLinkUrl);
  }, [userId, username]);
  const pendingSharedContent = useAppStore(s => s.pendingSharedContent);
  const setPendingSharedContent = useAppStore(s => s.setPendingSharedContent);
  const pendingForwardMessageId = useAppStore(s => s.pendingForwardMessageId);
  const setPendingForwardMessageId = useAppStore(
    s => s.setPendingForwardMessageId
  );
  const allDiscussions = useDiscussionStore(s => s.discussions);
  const contacts = useDiscussionStore(s => s.contacts);
  const groups = useGroupStore(s => s.groups);
  const openChat = useOpenChat();
  // The discussions shown as conversations (§5.12), outside the archived list.
  const { discussions, archivedCount, archivedUnread } = useMemo(() => {
    const held = new Set(groups.map(g => g.summary.groupId));
    const rows = allDiscussions.filter(d =>
      isConversationRow(
        d,
        contacts.find(c => c.userId === d.contactUserId),
        held
      )
    );
    // Archived chats stay archived when a message arrives (product owner,
    // closer to Telegram): the row of the archived list shows a dot instead.
    const archivedRows = rows.filter(d => d.archived);
    const archivedGroups = groups.filter(
      g => g.archived && g.summary.status !== 'dissolved-deleted'
    );
    return {
      discussions: rows.filter(d => !d.archived),
      archivedCount: archivedRows.length + archivedGroups.length,
      archivedUnread:
        archivedRows.some(d => d.unreadCount > 0) ||
        archivedGroups.some(g => g.unread),
    };
  }, [allDiscussions, contacts, groups]);
  const filter = useDiscussionStore(s => s.filter);
  const setFilter = useDiscussionStore(s => s.setFilter);
  const sessionsStatuses = useDiscussionStore(s => s.sessionsStatuses);
  const isOnline = useOnlineStore(s => s.isOnline);
  const offline = useOfflineLabel();
  const headerIsScrolled = useUiStore(s => s.headerIsScrolled);
  const showBottomNav = useUiStore(s => s.showBottomNav);
  const swipeHandlers = useSwipeFilter(filter, setFilter);
  // Callback ref: triggers re-render when scroll container is mounted
  const [scrollContainer, setScrollContainer] = useState<HTMLDivElement | null>(
    null
  );

  // Prevent double navigation (two discussions opening on top of each other)
  const isNavigatingRef = useRef(false);

  const handleSelectDiscussion = useCallback(
    (contactUserId: string) => {
      if (isNavigatingRef.current) return;
      isNavigatingRef.current = true;
      // Reset after animation completes so user can navigate again on return
      setTimeout(() => {
        isNavigatingRef.current = false;
      }, 600);

      if (contactUserId === SELF_CONTACT_ID) {
        if (pendingForwardMessageId != null) {
          navigate(ROUTES.selfDiscussion(), {
            // forwardNonce identifies THIS navigation: forwarding the same
            // message twice must be handled twice, while remounts of the
            // same history entry must be handled once.
            state: {
              forwardFromMessageId: pendingForwardMessageId,
              forwardNonce: Date.now(),
            },
            replace: false,
          });
          setPendingSharedContent(null);
          setPendingForwardMessageId(null);
        } else {
          navigate(ROUTES.selfDiscussion());
        }
        return;
      }
      // The conversation with a contact is its direct chat (§5.12), or its
      // archive, request or pending request while there is none.
      if (pendingSharedContent) {
        const state =
          pendingForwardMessageId != null
            ? { forwardFromMessageId: pendingForwardMessageId }
            : { prefilledMessage: pendingSharedContent };
        void openChat(contactUserId, { state, replace: false });
        setPendingSharedContent(null);
        setPendingForwardMessageId(null);
      } else {
        void openChat(contactUserId);
      }
    },
    [
      navigate,
      openChat,
      pendingSharedContent,
      pendingForwardMessageId,
      setPendingSharedContent,
      setPendingForwardMessageId,
    ]
  );

  const handleCancelShare = useCallback(() => {
    setPendingSharedContent(null);
    setPendingForwardMessageId(null);
  }, [setPendingSharedContent, setPendingForwardMessageId]);

  const {
    query: searchQuery,
    debouncedQuery: debouncedSearchQuery,
    setQuery,
  } = useSearch({
    debounceMs: 300,
  });

  // Calculate filter counts
  const filterCounts = useMemo(() => {
    if (!gossip.isSessionOpen) {
      return { all: 0, unread: 0, pending: 0 };
    }
    const allCount = discussions.length;
    const unreadCount = discussions.filter(d => {
      const status = sessionsStatuses.get(d.contactUserId);
      return (
        status != null &&
        [SessionStatus.Active, SessionStatus.Killed].includes(status) &&
        d.unreadCount > 0
      );
    }).length;
    const pendingCount = discussions.filter(d => {
      const status = sessionsStatuses.get(d.contactUserId);
      return (
        status != null &&
        [SessionStatus.PeerRequested, SessionStatus.SelfRequested].includes(
          status
        )
      );
    }).length;

    return {
      all: allCount,
      unread: unreadCount,
      pending: pendingCount,
    };
  }, [discussions, gossip.isSessionOpen, sessionsStatuses]);

  const menuItems: MenuItem[] = useMemo(
    () => [
      {
        label: t('settings:title'),
        icon: <Settings className="w-5 h-5" />,
        onClick: () => navigate(ROUTES.settings()),
      },
      {
        label: t('settings:menu.language'),
        icon: <Globe className="w-5 h-5" />,
        onClick: () => navigate(ROUTES.settingsLanguage()),
      },
      { type: 'separator' as const },
      {
        label: t('lock_account'),
        icon: <Lock className="w-5 h-5" />,
        danger: true,
        onClick: () => {
          logout().catch(e => logger.error('Failed to lock app:', e));
        },
      },
    ],
    [navigate, logout, t]
  );

  if (isLoading || !gossip.isSessionOpen) {
    return (
      <div className="bg-background flex items-center justify-center h-full">
        <PrivacyGraphic size={120} loading={true} />
        <p className="text-muted-foreground mt-4">{t('common:loading')}</p>
      </div>
    );
  }

  const headerContent = (
    <div className="flex items-center justify-between w-full">
      <div className="flex items-center gap-3">
        {isOnline && <UserProfileAvatar name={username} size={10} />}
        {isOnline ? (
          <h1 className="text-2xl font-bold text-foreground">{t('title')}</h1>
        ) : (
          <h1
            className={`font-bold text-accent-soft-foreground ${
              offline.mesh ? 'text-lg' : 'text-2xl'
            }`}
          >
            {offline.label}
          </h1>
        )}
      </div>
      <div className="flex items-center gap-2">
        <button
          onClick={() => navigate(ROUTES.settingsShareContact())}
          aria-label={t('share_contact')}
          title={t('share_contact')}
          className="w-8 h-8 flex items-center justify-center rounded-full hover:opacity-70 active:opacity-50"
        >
          <QrCodeIcon className="w-5 h-5 text-accent-soft-foreground" />
        </button>
        <ThreeDotMenu items={menuItems} />
      </div>
    </div>
  );

  const subHeaderContent = (
    <div className="-mt-4 pt-2 px-6 flex flex-col gap-3">
      <SearchBar
        value={searchQuery}
        onChange={setQuery}
        placeholder={t('common:search')}
        aria-label={t('common:search')}
        inputBgClass={headerIsScrolled ? 'bg-card' : 'bg-muted'}
      />
      {!searchQuery.trim() && (
        <DiscussionFilterButtons
          filter={filter}
          onFilterChange={setFilter}
          filterCounts={filterCounts}
        />
      )}
    </div>
  );

  return (
    <PageLayout
      header={headerContent}
      subHeader={subHeaderContent}
      className="relative"
      contentClassName="px-2 pb-4 flex flex-col"
      onScrollContainerRef={setScrollContainer}
    >
      {/* Show banner when there's pending shared content */}
      {pendingSharedContent && (
        <div className="mx-2 mb-4 p-4 bg-accent/50 border border-border rounded-lg">
          <div className="flex items-start justify-between gap-3">
            <div className="flex-1 min-w-0">
              <p className="text-sm font-medium text-foreground mb-1">
                {t('share_to_discussion')}
              </p>
              <p className="text-xs text-muted-foreground">
                {t('share_select')}
              </p>
            </div>
            <button
              onClick={handleCancelShare}
              className="shrink-0 p-1 hover:bg-accent rounded transition-colors"
              aria-label={t('cancel_sharing')}
            >
              <X className="w-4 h-4 text-muted-foreground" />
            </button>
          </div>
        </div>
      )}
      {/* Swipe left/right to change filter */}
      <div className="flex-1 min-h-0" {...swipeHandlers}>
        {scrollContainer && (
          // The product owner's order, with the filter "all" and no search:
          // My Notes, the "Archived chats" row, the contact requests, the
          // invitations to chats and the current chats, then the earlier
          // chats. The list places the rows given here between its own.
          <DiscussionListPanel
            onSelect={handleSelectDiscussion}
            headerVariant="link"
            searchQuery={debouncedSearchQuery}
            scrollParent={scrollContainer}
            filter={filter}
            notesAndRequestsFirst
            afterNotes={
              // Always there, also with no archived chat: the row is the only
              // way to learn that chats can be archived and where they go.
              // The archived page says "No archived chats" when it is empty.
              filter === 'all' &&
              !searchQuery.trim() && (
                <ArchivedChatsRow
                  count={archivedCount}
                  unread={archivedUnread}
                  onOpen={() => navigate(ROUTES.archivedChats())}
                />
              )
            }
            afterRequests={
              filter !== 'pending' && (
                <GroupListSection
                  searchQuery={debouncedSearchQuery}
                  unreadOnly={filter === 'unread'}
                />
              )
            }
          />
        )}
      </div>
      {/* Floating button positioned above bottom nav */}
      <Button
        onClick={() => navigate(ROUTES.newDiscussion())}
        variant="soft"
        size="custom"
        className={`absolute right-4 h-14 w-14 rounded-full flex items-center gap-2 shadow-lg hover:shadow-xl transition-[box-shadow,transform] active:scale-90 z-50 ${
          showBottomNav ? 'bottom-3' : 'bottom-[calc(0.75rem+var(--sab))]'
        }`}
        title={t('start_new')}
      >
        <Plus className="text-accent-soft-foreground shrink-0" />
      </Button>
    </PageLayout>
  );
};

export default Discussions;
