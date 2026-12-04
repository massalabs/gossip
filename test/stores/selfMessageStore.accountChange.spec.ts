import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  Message,
  MessageDirection,
  MessageStatus,
  MessageType,
  SELF_CONTACT_ID,
  type Discussion,
} from '@massalabs/gossip-sdk';

/** A promise the test settles itself, to finish an SDK call late. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const mockSdk = {
  isSessionOpen: true,
  selfMessages: {
    getMessages: vi.fn(),
    send: vi.fn(),
    editMessage: vi.fn(),
    deleteMessage: vi.fn(),
    getReactions: vi.fn(),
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
      userProfile: { userId: 'first-account' },
    })),
  },
}));

import { useSelfMessageStore } from '../../src/stores/selfMessageStore';
import { useDiscussionStore } from '../../src/stores/discussionStore';

const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 10, minute));

function note(id: number, content: string, minute: number): Message {
  return {
    id,
    ownerUserId: 'first-account',
    contactUserId: SELF_CONTACT_ID,
    content,
    type: MessageType.TEXT,
    direction: MessageDirection.OUTGOING,
    status: MessageStatus.SENT,
    timestamp: at(minute),
  };
}

const SECRET = 'a note of the first account';

/** The next account's My Notes in the list: never written, no time. */
const nextAccountNotes = {
  id: 1,
  ownerUserId: 'next-account',
  contactUserId: SELF_CONTACT_ID,
  lastMessageContent: null,
  lastMessageTimestamp: null,
  createdAt: at(0),
  updatedAt: at(0),
  pinned: false,
  unreadCount: 0,
} as unknown as Discussion;

/** What the stores hold of the first account's note, as one string. */
const held = () =>
  JSON.stringify({
    notes: useSelfMessageStore.getState().messages,
    row: [...useDiscussionStore.getState().lastMessages.entries()],
    last: useDiscussionStore.getState().notesLastMessage,
  });

/** Logout, lock or import: the notes are cleared, the next account's list arrives. */
function changeAccount() {
  useSelfMessageStore.getState().clearMessages();
  useDiscussionStore.setState({
    discussions: [nextAccountNotes],
    lastMessages: new Map(),
    notesLastMessage: undefined,
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  useSelfMessageStore.getState().clearMessages();
  useDiscussionStore.setState({
    discussions: [],
    lastMessages: new Map(),
    notesLastMessage: undefined,
  });
});

describe('the notes of an account never reach the next account', () => {
  it('drops a load of the notes that finishes after the account changed', async () => {
    const load = deferred<Message[]>();
    mockSdk.selfMessages.getMessages.mockReturnValueOnce(load.promise);
    const loading = useSelfMessageStore.getState().loadMessages();
    changeAccount();
    load.resolve([note(1, SECRET, 1)]);
    await loading;
    expect(held()).not.toContain(SECRET);
    expect(useSelfMessageStore.getState().messages).toEqual([]);
    expect(useSelfMessageStore.getState().loaded).toBe(false);
  });

  it('does not put a note back when its deletion fails after the account changed', async () => {
    mockSdk.selfMessages.getMessages.mockResolvedValueOnce([
      note(1, SECRET, 1),
    ]);
    await useSelfMessageStore.getState().loadMessages();
    const del = deferred<boolean>();
    mockSdk.selfMessages.deleteMessage.mockReturnValueOnce(del.promise);
    const deleting = useSelfMessageStore.getState().deleteMessage(1);
    changeAccount();
    del.reject(new Error('session closed'));
    await deleting;
    expect(held()).not.toContain(SECRET);
  });

  it('does not put back the old text when an edit fails after the account changed', async () => {
    mockSdk.selfMessages.getMessages.mockResolvedValueOnce([
      note(1, SECRET, 1),
    ]);
    await useSelfMessageStore.getState().loadMessages();
    const edit = deferred<boolean>();
    mockSdk.selfMessages.editMessage.mockReturnValueOnce(edit.promise);
    const editing = useSelfMessageStore.getState().editMessage(1, 'edited');
    changeAccount();
    edit.reject(new Error('session closed'));
    await editing;
    expect(held()).not.toContain(SECRET);
    expect(useSelfMessageStore.getState().messages).toEqual([]);
  });

  it('does not add a note stored after the account changed', async () => {
    const send = deferred<Message>();
    mockSdk.selfMessages.send.mockReturnValueOnce(send.promise);
    const sending = useSelfMessageStore.getState().sendMessage(SECRET);
    changeAccount();
    send.resolve(note(2, SECRET, 2));
    await sending;
    expect(held()).not.toContain(SECRET);
  });

  it("leaves the next account's own load alone when the old one ends", async () => {
    const oldLoad = deferred<Message[]>();
    const newLoad = deferred<Message[]>();
    mockSdk.selfMessages.getMessages
      .mockReturnValueOnce(oldLoad.promise)
      .mockReturnValueOnce(newLoad.promise);
    const first = useSelfMessageStore.getState().loadMessages();
    changeAccount();
    const second = useSelfMessageStore.getState().loadMessages();
    oldLoad.resolve([note(1, SECRET, 1)]);
    await first;
    expect(useSelfMessageStore.getState().isLoading).toBe(true);
    newLoad.resolve([note(7, 'of the next account', 3)]);
    await second;
    expect(held()).not.toContain(SECRET);
    expect(useSelfMessageStore.getState().messages.map(m => m.content)).toEqual(
      ['of the next account']
    );
    expect(useSelfMessageStore.getState().isLoading).toBe(false);
  });
});
