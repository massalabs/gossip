import '../components/groups/matchMedia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React, { act } from 'react';
import {
  DiscussionDirection,
  SELF_CONTACT_ID,
  SessionStatus,
  type Discussion,
  type GossipSdk,
} from '@massalabs/gossip-sdk';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { createRoot } from 'react-dom/client';
import Discussions from '../../src/pages/Discussions';
import { useDiscussionStore } from '../../src/stores/discussionStore';
import { useSdkStore } from '../../src/stores/sdkStore';
import { useGroupStore } from '../../src/stores/groupStore';
import { useAccountStore } from '../../src/stores/accountStore';
import { useSelfMessageStore } from '../../src/stores/selfMessageStore';
import { flush, makeFakeGroups, summary } from '../helpers/fakeGroups';
import { click } from '../components/groups/render';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: '3rdParty', init: () => {} },
  Trans: ({ i18nKey }: { i18nKey: string }) => i18nKey,
}));
// The page layout persists scroll state through localStorage, which this
// environment lacks; the page is tested without it.
vi.mock('../../src/components/ui/Layout/PageLayout', () => ({
  default: ({
    header,
    subHeader,
    children,
    onScrollContainerRef,
  }: {
    header: React.ReactNode;
    subHeader?: React.ReactNode;
    children: React.ReactNode;
    onScrollContainerRef?: (node: HTMLDivElement | null) => void;
  }) => (
    <div>
      {header}
      {subHeader}
      <div ref={onScrollContainerRef}>{children}</div>
    </div>
  ),
}));
// The virtualized list measures its rows, which this environment cannot:
// every row is rendered.
vi.mock('virtua', () => ({
  Virtualizer: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

const NOTES = 'selfDiscussion.title';

function discussion(
  contactUserId: string,
  minutesAgo: number,
  over: Partial<Discussion> = {}
): Discussion {
  const at = new Date(Date.UTC(2026, 0, 1) - minutesAgo * 60_000);
  return {
    id: contactUserId.length + minutesAgo,
    ownerUserId: 'me',
    contactUserId,
    weAccepted: true,
    direction: DiscussionDirection.INITIATED,
    customName: null,
    lastMessageContent: `last of ${contactUserId}`,
    lastMessageTimestamp: at,
    unreadCount: 0,
    pinned: false,
    isArchive: true,
    archived: false,
    linkedGroupId: null,
    createdAt: at,
    updatedAt: at,
    ...over,
  } as unknown as Discussion;
}

describe('the order of the conversation list', () => {
  let unmount: () => Promise<void> = async () => {};
  let container: HTMLDivElement;

  let fake: ReturnType<typeof makeFakeGroups>;

  beforeEach(() => {
    fake = makeFakeGroups();
    useSdkStore.setState({ sdk: fake.sdk as unknown as GossipSdk });
    useAccountStore.setState({
      isLoading: false,
      userProfile: { userId: 'me', username: 'Me' } as never,
    });
    useGroupStore.setState({
      available: true,
      invitations: [
        {
          epochId: 'e-inv',
          name: 'Invited chat',
          members: ['me', 'zoe'],
          owner: 'zoe',
          receivedFrom: null,
          closedBefore: false,
          rejoins: null,
          migrateFrom: null,
        },
      ],
      groups: [
        {
          summary: summary({ groupId: 'g1', name: 'Current chat' }),
          lastMessage: null,
          unread: false,
        },
      ],
    } as never);
    // In the store's order: pinned first (My Notes is pinned and the oldest),
    // then the requests, then by last activity.
    const discussions = [
      discussion(SELF_CONTACT_ID, 500, {
        pinned: true,
        lastMessageContent: null,
      }),
      discussion('pinned-peer', 400, { pinned: true }),
      discussion('asker', 3, {
        isArchive: false,
        direction: DiscussionDirection.RECEIVED,
      }),
      discussion('asked', 2, { isArchive: false }),
      discussion('earlier', 1),
      discussion('stored', 1, { archived: true }),
    ];
    useDiscussionStore.setState({
      discussions,
      contacts: discussions
        .filter(d => d.contactUserId !== SELF_CONTACT_ID)
        .map(d => ({
          ownerUserId: 'me',
          userId: d.contactUserId,
          name: `Name of ${d.contactUserId}`,
        })) as never,
      lastMessages: new Map(),
      sessionsStatuses: new Map([
        ['pinned-peer', SessionStatus.Active],
        ['asker', SessionStatus.PeerRequested],
        ['asked', SessionStatus.SelfRequested],
        ['earlier', SessionStatus.Active],
        ['stored', SessionStatus.Active],
      ]),
      filter: 'all',
    });
  });

  afterEach(async () => {
    await unmount();
    unmount = async () => {};
    useSdkStore.setState({ sdk: null });
    useGroupStore.setState({ groups: [], invitations: [] } as never);
    useDiscussionStore.setState({
      discussions: [],
      contacts: [],
      sessionsStatuses: new Map(),
      filter: 'all',
    });
  });

  async function renderList() {
    container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={['/']}>
          <Routes>
            <Route path="/" element={<Discussions />} />
            <Route
              path="/self-discussion"
              element={<div data-testid="notes-page" />}
            />
            <Route path="*" element={<div data-testid="elsewhere" />} />
          </Routes>
        </MemoryRouter>
      );
    });
    await act(flush);
    unmount = async () => {
      await act(async () => root.unmount());
      container.remove();
    };
  }

  /** How many times `text` appears in the page. */
  const count = (text: string) =>
    (container.textContent ?? '').split(text).length - 1;

  it('puts My Notes first, then the archived chats, requests, invitations, current chats and earlier chats', async () => {
    await renderList();
    const text = container.textContent ?? '';
    const markers = [
      NOTES,
      'archived.title',
      'list.sections.pending',
      'Name of asker',
      'Name of asked',
      'list.invitations_title',
      'Invited chat',
      'list.section_title',
      'Current chat',
      'list.sections.pinned',
      'Name of pinned-peer',
      'list.sections.active',
      'Name of earlier',
    ];
    const positions = markers.map(m => text.indexOf(m));
    expect(positions.every(p => p >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    // Pinned by the user, My Notes is still shown once, first, and not
    // among the pinned chats.
    expect(count(NOTES)).toBe(1);
    expect(text.indexOf(NOTES)).toBeLessThan(
      text.indexOf('list.sections.pinned')
    );
  });

  it('shows a request received while the list is open first among the requests', async () => {
    await renderList();
    // The store sorted the new discussion before its status was known: it
    // comes last in the store's order, and its status arrives afterwards.
    const late = discussion('late', 0, {
      isArchive: false,
      direction: DiscussionDirection.RECEIVED,
    });
    await act(async () => {
      useDiscussionStore.setState(state => ({
        discussions: [...state.discussions, late],
        contacts: [
          ...state.contacts,
          { ownerUserId: 'me', userId: 'late', name: 'Name of late' },
        ] as never,
      }));
    });
    await act(async () => {
      useDiscussionStore.setState(state => ({
        sessionsStatuses: new Map(state.sessionsStatuses).set(
          'late',
          SessionStatus.PeerRequested
        ),
      }));
    });
    const text = container.textContent ?? '';
    const order = [
      'list.sections.pending',
      'Name of late',
      'Name of asker',
      'Name of asked',
      'list.invitations_title',
    ].map(m => text.indexOf(m));
    expect(order.every(p => p >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('keeps the "Archived chats" row, without a number, when no chat is archived', async () => {
    useDiscussionStore.setState({
      discussions: useDiscussionStore
        .getState()
        .discussions.filter(d => !d.archived),
    });
    await renderList();
    const row = container.querySelector('[data-testid="archived-chats-row"]');
    expect(row).not.toBeNull();
    expect(
      container.querySelector('[data-testid="archived-chats-count"]')
    ).toBeNull();
    await click(row);
    expect(container.querySelector('[data-testid="elsewhere"]')).not.toBeNull();
  });

  it('shows how many chats are archived on the row', async () => {
    await renderList();
    expect(
      container.querySelector('[data-testid="archived-chats-count"]')
        ?.textContent
    ).toBe('1');
  });

  it('still opens My Notes from its first row', async () => {
    await renderList();
    const title = Array.from(container.querySelectorAll('h3')).find(
      h => h.textContent === NOTES
    );
    await click(title?.closest('[role="button"]'));
    expect(
      container.querySelector('[data-testid="notes-page"]')
    ).not.toBeNull();
  });

  it('shows My Notes neither under "Requests" nor, with nothing unread in it, under "Unread"', async () => {
    useDiscussionStore.setState({ filter: 'pending' });
    await renderList();
    expect(count(NOTES)).toBe(0);
    expect(count('Name of asker')).toBe(1);
    await unmount();

    useDiscussionStore.setState({ filter: 'unread' });
    await renderList();
    expect(count(NOTES)).toBe(0);
  });

  it("refreshes My Notes' row as soon as a note is sent", async () => {
    Object.assign(fake.sdk, {
      selfMessages: {
        send: vi.fn(async (content: string) => ({
          id: 7,
          ownerUserId: 'me',
          contactUserId: SELF_CONTACT_ID,
          content,
          timestamp: new Date(),
        })),
      },
    });
    await renderList();
    const notesRow = () =>
      Array.from(container.querySelectorAll('h3'))
        .find(h => h.textContent === NOTES)
        ?.closest('.rounded-2xl');
    expect(notesRow()?.textContent).not.toContain('Buy milk');
    await act(async () => {
      await useSelfMessageStore.getState().sendMessage('Buy milk');
    });
    expect(notesRow()?.textContent).toContain('Buy milk');
    useSelfMessageStore.getState().clearMessages();
  });
});
