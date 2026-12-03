import { useLayoutEffect, useState } from 'react';

/**
 * The distance, in pixels, from the top of the content of `scrollParent` to
 * `anchor`, kept up to date: the `startMargin` of a virtua `Virtualizer`
 * placed right after `anchor` in a scroll container it shares with other
 * content.
 *
 * Virtua reads the scroll position of the container as the position inside
 * its own list. Without this margin, the rows it mounts are those as far
 * down the list as the content above it is tall, and the rows on screen are
 * left out: the list goes blank while scrolling. The content above changes
 * height (chats arrive, a banner shows, a filter or a search changes what
 * is listed), so the margin is measured again whenever it may have moved.
 */
export function useStartMargin(
  anchor: HTMLElement | null,
  scrollParent: HTMLElement | null
): number {
  const [margin, setMargin] = useState(0);

  useLayoutEffect(() => {
    if (!anchor || !scrollParent) return;
    const measure = () => {
      const next =
        anchor.getBoundingClientRect().top -
        scrollParent.getBoundingClientRect().top +
        scrollParent.scrollTop -
        scrollParent.clientTop;
      // Sub-pixel noise would re-render the list for nothing.
      setMargin(prev => (Math.abs(prev - next) < 0.5 ? prev : next));
    };
    measure();

    // A change of size of anything above the anchor moves it: every element
    // before it, at each level up to the scroll container, is watched.
    const resize =
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver(measure);
    const watchAbove = () => {
      if (!resize) return;
      resize.disconnect();
      for (
        let node: Element | null = anchor;
        node && node !== scrollParent;
        node = node.parentElement
      ) {
        for (
          let s = node.previousElementSibling;
          s;
          s = s.previousElementSibling
        )
          resize.observe(s);
      }
    };
    watchAbove();

    // An element added or removed above (a banner, a section) moves the
    // anchor without resizing what is watched. The rows mounted and
    // unmounted by the list itself, after the anchor, are left aside: they
    // change on every scroll and cannot move it.
    const list = anchor.nextElementSibling;
    const mutations = new MutationObserver(records => {
      if (list && records.every(r => list.contains(r.target))) return;
      watchAbove();
      measure();
    });
    mutations.observe(scrollParent, { childList: true, subtree: true });

    return () => {
      resize?.disconnect();
      mutations.disconnect();
    };
  }, [anchor, scrollParent]);

  return margin;
}
