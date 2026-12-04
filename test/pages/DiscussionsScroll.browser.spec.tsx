// Runs in BROWSER mode (real Chromium via Playwright)
// The conversation list scrolls as one page: the current chats (not
// virtualized) and the earlier chats (virtualized) share one scroll
// container. Scrolling through a long list must show every row, and never
// leave the screen blank where rows should be.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { render, cleanup } from 'vitest-browser-react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import {
  DiscussionDirection,
  SessionStatus,
  type Discussion,
  type GossipSdk,
} from '@massalabs/gossip-sdk';

// The app's styles: the scroll container and the rows are made of its classes.
import '../../src/index.css';
import Discussions from '../../src/pages/Discussions';
import { useSdkStore } from '../../src/stores/sdkStore';
import { useGroupStore } from '../../src/stores/groupStore';
import { useAccountStore } from '../../src/stores/accountStore';
import { useDiscussionStore } from '../../src/stores/discussionStore';
import { makeFakeGroups, summary } from '../helpers/fakeGroups';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en' },
  }),
  initReactI18next: { type: '3rdParty', init: () => {} },
  Trans: ({ i18nKey }: { i18nKey: string }) => i18nKey,
}));

const CHATS = 60;
const EARLIER = 30;
const chatName = (i: number) => `Chat ${String(i).padStart(2, '0')}`;
const contactName = (i: number) => `Contact ${String(i).padStart(2, '0')}`;
const EXPECTED = [
  ...Array.from({ length: CHATS }, (_, i) => chatName(i)),
  ...Array.from({ length: EARLIER }, (_, i) => contactName(i)),
];

/** An earlier chat with contact `i`, whose last message was `i` minutes ago. */
function earlierChat(i: number): Discussion {
  const at = new Date(Date.UTC(2026, 0, 1) - i * 60_000);
  return {
    id: i + 1,
    ownerUserId: 'me',
    contactUserId: `contact-${i}`,
    weAccepted: true,
    sendAnnouncement: null,
    direction: DiscussionDirection.INITIATED,
    nextSeeker: null,
    initiationAnnouncement: null,
    announcementMessage: null,
    lastSyncTimestamp: null,
    customName: null,
    lastMessageId: null,
    lastMessageContent: `Message ${i}`,
    lastMessageTimestamp: at,
    unreadCount: 0,
    pinned: false,
    isArchive: true,
    archived: false,
    linkedGroupId: null,
    createdAt: at,
    updatedAt: at,
  } as unknown as Discussion;
}

/** Waits for the scroll event, virtua's update and React's render. */
async function settle() {
  for (let i = 0; i < 3; i++) {
    await new Promise(r => requestAnimationFrame(() => r(null)));
  }
  await new Promise(r => setTimeout(r, 20));
}

/** The card of each named row in the DOM, by its name. */
function rowCards(): Map<string, Element> {
  const cards = new Map<string, Element>();
  for (const h3 of document.querySelectorAll('h3')) {
    const name = h3.textContent?.trim() ?? '';
    const card = h3.closest('.rounded-2xl');
    if (card) cards.set(name, card);
  }
  return cards;
}

/** `count` current chats, the most recent first. */
const currentChats = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    summary: summary({
      groupId: `g${i}`,
      currentEpoch: `g${i}`,
      name: chatName(i),
    }),
    lastMessage: null,
    unread: false,
  }));

async function renderList(): Promise<HTMLElement> {
  await render(
    <div style={{ height: 700, width: 400 }}>
      <MemoryRouter>
        <Routes>
          <Route path="/" element={<Discussions />} />
        </Routes>
      </MemoryRouter>
    </div>
  );
  await vi.waitFor(() => {
    expect(rowCards().has(chatName(0))).toBe(true);
  });
  const scroller = rowCards()
    .get(chatName(0))!
    .closest('.overflow-y-auto') as HTMLElement;
  expect(scroller).not.toBeNull();
  await settle();
  return scroller;
}

/**
 * Scrolls `scroller` from top to bottom by half screens. Returns the rows
 * never seen on screen, and each step where the screen was blank where rows
 * should be.
 */
async function scrollThrough(
  scroller: HTMLElement
): Promise<{ missing: string[]; blanks: string[] }> {
  const seen = new Set<string>();
  const blanks: string[] = [];
  const step = Math.floor(scroller.clientHeight / 2);
  const last = EXPECTED[EXPECTED.length - 1];
  for (let top = 0; top < 50_000; top += step) {
    scroller.scrollTop = top;
    scroller.dispatchEvent(new Event('scroll'));
    await settle();
    const view = scroller.getBoundingClientRect();
    // The rows on screen, top to bottom.
    const visible: { name: string; top: number; bottom: number }[] = [];
    for (const [name, card] of rowCards()) {
      if (!EXPECTED.includes(name)) continue;
      const r = card.getBoundingClientRect();
      if (r.bottom > view.top && r.top < view.bottom) {
        visible.push({ name, top: r.top, bottom: r.bottom });
        seen.add(name);
      }
    }
    visible.sort((a, b) => a.top - b.top);
    // The largest stretch of the screen with no row in it, the space below
    // the last row of the list left aside. Section headers and margins
    // stay well under this bound.
    let cursor = view.top;
    let widest = 0;
    for (const row of visible) {
      widest = Math.max(widest, row.top - cursor);
      cursor = Math.max(cursor, row.bottom);
    }
    if (!visible.some(r => r.name === last)) {
      widest = Math.max(widest, view.bottom - cursor);
    }
    if (widest > 120) {
      blanks.push(`${widest.toFixed(0)}px blank at scrollTop ${top}`);
    }
    if (scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight)
      break;
  }
  return { missing: EXPECTED.filter(name => !seen.has(name)), blanks };
}

describe('the conversation list scrolled from top to bottom', () => {
  beforeEach(() => {
    const fake = makeFakeGroups();
    useSdkStore.setState({ sdk: fake.sdk as unknown as GossipSdk });
    useAccountStore.setState({
      isLoading: false,
      userProfile: { userId: 'me', username: 'Me' } as never,
    });
    useGroupStore.setState({
      available: true,
      invitations: [],
      groups: currentChats(CHATS),
    } as never);
    const discussions = Array.from({ length: EARLIER }, (_, i) =>
      earlierChat(i)
    );
    useDiscussionStore.setState({
      discussions,
      contacts: discussions.map((d, i) => ({
        ownerUserId: 'me',
        userId: d.contactUserId,
        name: contactName(i),
        avatar: null,
        publicKeys: new Uint8Array(0),
        isOnline: false,
        lastSeen: d.createdAt,
        createdAt: d.createdAt,
      })) as never,
      lastMessages: new Map(
        discussions.map(d => [
          d.contactUserId,
          {
            content: d.lastMessageContent as string,
            timestamp: d.lastMessageTimestamp as Date,
          },
        ])
      ),
      sessionsStatuses: new Map(
        discussions.map(d => [d.contactUserId, SessionStatus.Active])
      ),
      filter: 'all',
    });
  });

  afterEach(() => {
    cleanup();
    useSdkStore.setState({ sdk: null });
    useGroupStore.setState({ groups: [], invitations: [] } as never);
    useDiscussionStore.setState({
      discussions: [],
      contacts: [],
      lastMessages: new Map(),
      sessionsStatuses: new Map(),
    });
  });

  it('shows every row at some point, and never a blank screen where rows should be', async () => {
    const scroller = await renderList();
    expect(await scrollThrough(scroller)).toEqual({ missing: [], blanks: [] });
  });

  it('still does once more chats arrive above the earlier chats', async () => {
    useGroupStore.setState({ groups: currentChats(5) } as never);
    const scroller = await renderList();
    // Scrolled down into the earlier chats when the chats arrive.
    scroller.scrollTop = scroller.scrollHeight;
    scroller.dispatchEvent(new Event('scroll'));
    await settle();
    useGroupStore.setState({ groups: currentChats(CHATS) } as never);
    await settle();
    expect(await scrollThrough(scroller)).toEqual({ missing: [], blanks: [] });
  });
});
