import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  Message,
  MessageDirection,
  MessageStatus,
  MessageType,
  SELF_CONTACT_ID,
  type Discussion,
} from '@massalabs/gossip-sdk';

let resolveSend: ((message: Message) => void) | null = null;
let stored: Message[] = [];

const mockSdk = {
  isSessionOpen: true,
  selfMessages: {
    getMessages: vi.fn(async () => stored),
    send: vi.fn(
      () =>
        new Promise<Message>(resolve => {
          resolveSend = resolve;
        })
    ),
    editMessage: vi.fn(async () => true),
    deleteMessage: vi.fn(async () => true),
  },
};

vi.mock('../../src/stores/sdkStore', () => ({
  useSdkStore: {
    getState: vi.fn(() => ({ sdk: mockSdk, setSdk: vi.fn() })),
    use: { sdk: () => mockSdk },
  },
  getSdk: () => mockSdk,
}));

vi.mock('../../src/stores/accountStore', () => ({
  useAccountStore: {
    getState: vi.fn(() => ({
      userProfile: { userId: 'test-user-id' },
    })),
  },
}));

import { useSelfMessageStore } from '../../src/stores/selfMessageStore';
import { useDiscussionStore } from '../../src/stores/discussionStore';

const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 10, minute));

function note(id: number, content: string, minute: number): Message {
  return {
    id,
    ownerUserId: 'test-user-id',
    contactUserId: SELF_CONTACT_ID,
    content,
    type: MessageType.TEXT,
    direction: MessageDirection.OUTGOING,
    status: MessageStatus.SENT,
    timestamp: at(minute),
  };
}

/** My Notes in the list as the SDK gives it: a time, no text. */
const notesDiscussion = {
  id: 1,
  ownerUserId: 'test-user-id',
  contactUserId: SELF_CONTACT_ID,
  lastMessageContent: null,
  lastMessageTimestamp: at(1),
  createdAt: at(0),
  updatedAt: at(1),
  pinned: false,
  unreadCount: 0,
} as unknown as Discussion;

const notesRow = () => ({
  last: useDiscussionStore.getState().lastMessages.get(SELF_CONTACT_ID),
  discussion: useDiscussionStore
    .getState()
    .discussions.find(d => d.contactUserId === SELF_CONTACT_ID),
});

beforeEach(() => {
  vi.clearAllMocks();
  resolveSend = null;
  stored = [note(1, 'first', 0), note(2, 'second', 1)];
  useDiscussionStore.setState({
    discussions: [notesDiscussion],
    lastMessages: new Map(),
    notesLastMessage: undefined,
    // As a fetch of the list leaves it: the SDK's own values for My Notes.
    notesSaved: {
      lastMessageTimestamp: notesDiscussion.lastMessageTimestamp,
      updatedAt: notesDiscussion.updatedAt,
    },
  });
  useSelfMessageStore.setState({
    messages: [],
    reactions: new Map(),
    isLoading: false,
    loaded: false,
  });
});

describe("the list's My Notes row follows the notes", () => {
  it('shows the last note once the notes are read', async () => {
    await useSelfMessageStore.getState().loadMessages();
    expect(notesRow().last).toEqual({ content: 'second', timestamp: at(1) });
    expect(notesRow().discussion?.lastMessageTimestamp).toEqual(at(1));
  });

  it('shows a note sent at once, before the SDK has stored it, and keeps it once stored', async () => {
    await useSelfMessageStore.getState().loadMessages();
    const sending = useSelfMessageStore.getState().sendMessage('third');
    expect(notesRow().last?.content).toBe('third');
    const sentAt = notesRow().last!.timestamp;
    expect(notesRow().discussion?.lastMessageTimestamp).toEqual(sentAt);
    resolveSend!({ ...note(3, 'third', 2), timestamp: sentAt });
    await sending;
    expect(notesRow().last).toEqual({ content: 'third', timestamp: sentAt });
  });

  it('goes back to the previous note when sending fails', async () => {
    await useSelfMessageStore.getState().loadMessages();
    mockSdk.selfMessages.send.mockRejectedValueOnce(new Error('no'));
    await useSelfMessageStore.getState().sendMessage('lost');
    expect(notesRow().last).toEqual({ content: 'second', timestamp: at(1) });
  });

  it('shows the last note edited', async () => {
    await useSelfMessageStore.getState().loadMessages();
    await useSelfMessageStore.getState().editMessage(2, 'second, edited');
    expect(notesRow().last).toEqual({
      content: 'second, edited',
      timestamp: at(1),
    });
  });

  it('shows the note before when the last one is deleted, and none when all are', async () => {
    await useSelfMessageStore.getState().loadMessages();
    await useSelfMessageStore.getState().deleteMessage(2);
    expect(notesRow().last).toEqual({ content: 'first', timestamp: at(0) });
    expect(notesRow().discussion?.lastMessageTimestamp).toEqual(at(0));
    await useSelfMessageStore.getState().deleteMessage(1);
    expect(notesRow().last).toBeUndefined();
    expect(notesRow().discussion?.lastMessageTimestamp).toBeNull();
  });

  it('goes back to the time the SDK keeps when a note fails to send before the notes were read', async () => {
    mockSdk.selfMessages.send.mockRejectedValueOnce(new Error('no'));
    const sending = useSelfMessageStore.getState().sendMessage('lost');
    // While it is being sent, the row shows the new note.
    expect(notesRow().last?.content).toBe('lost');
    expect(notesRow().discussion?.lastMessageTimestamp).not.toEqual(at(1));
    await sending;
    // Not stored: the row shows the last stored note's time again, not the
    // failed note's.
    expect(notesRow().last).toEqual({ content: '', timestamp: at(1) });
    expect(notesRow().discussion?.lastMessageTimestamp).toEqual(at(1));
    expect(notesRow().discussion?.updatedAt).toEqual(at(1));
  });

  it('keeps to the time the SDK keeps once the notes are cleared', async () => {
    await useSelfMessageStore.getState().loadMessages();
    useSelfMessageStore.getState().clearMessages();
    // The discussion's time is the last note's again, without its text.
    expect(notesRow().last).toEqual({ content: '', timestamp: at(1) });
  });
});
