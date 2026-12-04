import React, { useState } from 'react';
import { useMinuteTick } from '../../hooks/useMinuteTick';
import { useTranslation } from 'react-i18next';
import { Contact, SessionStatus, SELF_CONTACT_ID } from '@massalabs/gossip-sdk';
import type { Discussion } from '@massalabs/gossip-sdk';
import { Archive, BellOff, Bookmark, Edit2 } from 'react-feather';
import ContactAvatar from '../avatar/ContactAvatar';
import { BookOpen } from 'react-feather';
import { formatRelativeTime } from '../../utils/timeUtils';
import { formatUserId } from '@massalabs/gossip-sdk';
import ContactNameModal from '../ui/ContactNameModal';
import type { GroupInvitation, LeaveChoice } from '@massalabs/gossip-sdk';
import LeaveGroupSheet from '../groups/LeaveGroupSheet';
import ContextMenu from '../ui/ContextMenu';
import Button from '../ui/Button';
import { useDiscussionStore } from '../../stores/discussionStore';
import { useLongPress } from '../../hooks/useLongPress';

export type LastMessageInfo = { content: string; timestamp: Date } | undefined;

interface DiscussionListItemProps {
  discussion: Discussion;
  contact: Contact;
  lastMessage: LastMessageInfo;
  onSelect: (discussion: Discussion) => void;
  /** Kept for callers; a contact request is answered on its own screen. */
  onAccept?: (discussion: Discussion, newName?: string) => void;
  onRefuse?: (discussion: Discussion) => void;
  /** The peer's migration of this archive, pending (§5.12). */
  migrationInvitation?: GroupInvitation;
  /** The contact started the pair's chat; its invitation waits (§5.12). */
  chatInvitation?: boolean;
  onAcceptMigration?: (invitation: GroupInvitation) => Promise<void>;
  onDeclineMigration?: (
    invitation: GroupInvitation,
    choice: LeaveChoice
  ) => Promise<void>;
  /** Opens the invitation screen of a contact request. */
  onOpenInvitation?: (discussion: Discussion) => void;
  onEditName?: (discussion: Discussion, newName: string) => void;
  onTogglePin?: (discussion: Discussion) => void;
  /** Moves an archive to the archived list, or back (Lucas's screen 14). */
  onToggleArchived?: (discussion: Discussion) => void;
}

const DiscussionListItem: React.FC<DiscussionListItemProps> = ({
  discussion,
  contact,
  lastMessage,
  onSelect,
  migrationInvitation,
  chatInvitation = false,
  onAcceptMigration,
  onDeclineMigration,
  onOpenInvitation,
  onEditName,
  onTogglePin,
  onToggleArchived,
}) => {
  const { t } = useTranslation('discussions');
  const [isContextMenuOpen, setIsContextMenuOpen] = useState(false);
  const [isEditNameModalOpen, setIsEditNameModalOpen] = useState(false);
  const [declining, setDeclining] = useState(false);
  const [busy, setBusy] = useState(false);
  // Shared once-a-minute re-render to refresh the relative time display
  useMinuteTick();

  const sessionsStatuses = useDiscussionStore(s => s.sessionsStatuses);
  // A contact request is answered on the invitation screen (§5.12).
  const isPendingIncoming =
    sessionsStatuses.get(discussion.contactUserId) ===
    SessionStatus.PeerRequested;

  const answerMigration = async (fn?: () => Promise<void>) => {
    if (!fn) return;
    setBusy(true);
    try {
      await fn();
    } finally {
      setBusy(false);
    }
  };
  const isPendingOutgoing =
    sessionsStatuses.get(discussion.contactUserId) ===
    SessionStatus.SelfRequested;

  const isPending = isPendingIncoming || isPendingOutgoing;
  // A contact with no chat (§5.12): adding a contact starts none. Its row
  // says so, or that the contact invites to the pair's chat, rather than
  // the request's message, which belongs to the request only.
  const noChat =
    discussion.contactUserId !== SELF_CONTACT_ID &&
    !discussion.isArchive &&
    !isPending;

  const longPress = useLongPress({
    onLongPress: () => setIsContextMenuOpen(true),
    disabled: isPending,
  });

  const handleClick = () => {
    if (longPress.longPressTriggered.current) return;
    onSelect(discussion);
  };

  return (
    <div className="w-full text-left bg-card rounded-2xl shadow-sm dark:shadow-none dark:border dark:border-border/60 mb-2 hover:bg-muted/60 hover:shadow-md dark:hover:border-border active:scale-[0.99] transition-all">
      <div
        className={`${
          isPendingIncoming ? 'cursor-not-allowed opacity-95' : 'cursor-pointer'
        } p-4 transition-colors `}
        {...(!isPendingIncoming
          ? {
              onClick: handleClick,
              role: 'button',
              tabIndex: 0,
            }
          : {})}
        onTouchStart={longPress.onTouchStart}
        onTouchMove={longPress.onTouchMove}
        onTouchEnd={longPress.onTouchEnd}
        onContextMenu={longPress.onContextMenu}
      >
        <div className="flex items-center space-x-3">
          {discussion.contactUserId === SELF_CONTACT_ID ? (
            <div className="w-12 h-12 rounded-full bg-[#e8e3db] dark:bg-[#3d3a33] flex items-center justify-center">
              <BookOpen className="w-6 h-6 text-foreground" />
            </div>
          ) : (
            <ContactAvatar contact={contact} size={12} />
          )}
          <div className="flex-1 min-w-0">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-medium text-foreground truncate">
                {discussion.contactUserId === SELF_CONTACT_ID
                  ? t('selfDiscussion.title')
                  : discussion.customName || contact.name}
              </h3>
              <div className="flex items-center gap-1.5 shrink-0">
                {discussion.mutedNotifications && (
                  <BellOff
                    data-testid="mute-icon"
                    className="w-3.5 h-3.5 text-muted-foreground/70"
                  />
                )}
                {discussion.pinned && (
                  <Bookmark
                    data-testid="pin-icon"
                    className="w-3.5 h-3.5 text-muted-foreground/70 fill-muted-foreground/30"
                  />
                )}
                {discussion.isArchive && (
                  <span className="inline-flex items-center px-2 rounded-full text-[10px] font-medium bg-badge text-badge-foreground border border-badge-border">
                    {t('groups:archive.badge')}
                  </span>
                )}
                {isPendingOutgoing && (
                  <span className="inline-flex items-center px-2 rounded-full text-[10px] font-medium bg-badge text-badge-foreground border border-badge-border">
                    {t('header.waiting_approval')}
                  </span>
                )}
                {lastMessage && (
                  <p className="text-xs text-muted-foreground">
                    {formatRelativeTime(lastMessage.timestamp)}
                  </p>
                )}
              </div>
            </div>
            {isPendingIncoming ? (
              <>
                {discussion.lastAnnouncementMessage && (
                  <div className="mt-2 p-2.5 bg-muted/50 border border-border rounded-lg">
                    <p className="text-sm text-foreground whitespace-pre-wrap wrap-break-word">
                      {discussion.lastAnnouncementMessage}
                    </p>
                  </div>
                )}
                <p className="mt-2 text-[11px] text-muted-foreground">
                  <span className="whitespace-nowrap">{t('list.user_id')}</span>{' '}
                  <span className="break-all">
                    {formatUserId(contact.userId)}
                  </span>
                </p>
                <div className="mt-2 flex items-center gap-2">
                  <Button
                    onClick={() => onOpenInvitation?.(discussion)}
                    variant="primary"
                    size="custom"
                    className="px-2.5 py-1 text-xs font-medium rounded border border-accent-soft-foreground/40 text-accent-soft-foreground hover:bg-accent-soft"
                    data-testid="open-invitation"
                  >
                    {t('groups:invite.open')}
                  </Button>
                  {discussion.unreadCount > 0 && (
                    <span className="ml-auto inline-flex items-center justify-center px-2 py-1 text-[10px] font-bold leading-none text-accent-soft-foreground bg-accent-soft rounded-full animate-badge-pop">
                      {discussion.unreadCount}
                    </span>
                  )}
                </div>
              </>
            ) : migrationInvitation ? (
              <div
                className="mt-2 flex items-center gap-2"
                onClick={e => e.stopPropagation()}
                data-testid="migration-row-actions"
              >
                <Button
                  onClick={() =>
                    answerMigration(
                      onAcceptMigration &&
                        (() => onAcceptMigration(migrationInvitation))
                    )
                  }
                  disabled={busy}
                  variant="primary"
                  size="custom"
                  className="px-2.5 py-1 text-xs font-medium rounded border border-accent-soft-foreground/40 text-accent-soft-foreground hover:bg-accent-soft"
                >
                  {t('groups:invitation.accept')}
                </Button>
                <Button
                  onClick={() => setDeclining(true)}
                  disabled={busy}
                  variant="outline"
                  size="custom"
                  className="px-2.5 py-1 text-xs font-medium rounded border border-border text-foreground hover:bg-accent"
                >
                  {t('groups:invitation.decline')}
                </Button>
                <LeaveGroupSheet
                  isOpen={declining}
                  mode="decline"
                  onClose={() => setDeclining(false)}
                  onAction={action => {
                    setDeclining(false);
                    if (action.type !== 'decline') return;
                    void answerMigration(
                      onDeclineMigration &&
                        (() =>
                          onDeclineMigration(
                            migrationInvitation,
                            action.choice
                          ))
                    );
                  }}
                />
              </div>
            ) : (
              <div className="flex items-center justify-between mt-1">
                {noChat ? (
                  <p
                    className="text-sm text-muted-foreground truncate"
                    data-testid="no-chat-yet"
                  >
                    {chatInvitation
                      ? t('list_item.chat_invitation')
                      : t('list_item.no_chat')}
                  </p>
                ) : (
                  // My Notes too: its last note, once the notes were read
                  // in this session (the SDK keeps no text of them on the
                  // discussion), as a conversation shows its last message.
                  <p className="text-sm text-muted-foreground truncate">
                    {lastMessage?.content || ''}
                  </p>
                )}
                {discussion.unreadCount > 0 && (
                  <span className="inline-flex items-center justify-center px-2 py-1 text-xs font-bold leading-none text-accent-soft-foreground bg-accent-soft rounded-full animate-badge-pop">
                    {discussion.unreadCount}
                  </span>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Long-press context menu */}
      <ContextMenu
        items={[
          {
            label: discussion.pinned
              ? t('list_item.unpin_discussion')
              : t('list_item.pin_discussion'),
            icon: <Bookmark className="w-4 h-4" />,
            onClick: () => onTogglePin?.(discussion),
          },
          {
            label: t('list_item.edit_name'),
            icon: <Edit2 className="w-4 h-4" />,
            onClick: () => setIsEditNameModalOpen(true),
          },
          ...(discussion.isArchive && onToggleArchived
            ? [
                {
                  label: discussion.archived
                    ? t('groups:archive.unarchive')
                    : t('groups:archive.archive'),
                  icon: <Archive className="w-4 h-4" />,
                  onClick: () => onToggleArchived(discussion),
                },
              ]
            : []),
        ]}
        isOpen={isContextMenuOpen}
        onClose={() => setIsContextMenuOpen(false)}
      />

      {/* Edit name modal */}
      <ContactNameModal
        isOpen={isEditNameModalOpen}
        onClose={() => setIsEditNameModalOpen(false)}
        title={t('list_item.edit_name_title')}
        initialName={discussion.customName || contact.name}
        confirmLabel={t('common:save')}
        allowEmpty
        onConfirm={name => {
          setIsEditNameModalOpen(false);
          if (onEditName) {
            onEditName(discussion, name?.trim() || '');
          }
        }}
      />
    </div>
  );
};

// Memoized: one row per discussion — store updates elsewhere in the list
// shouldn't re-render every row (each carries modals and a context menu).
export default React.memo(DiscussionListItem);
