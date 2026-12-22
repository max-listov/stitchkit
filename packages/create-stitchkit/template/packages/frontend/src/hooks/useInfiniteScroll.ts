import { useCallback, useEffect, useRef } from 'react';

interface UseInfiniteScrollOptions {
  /** Loads the next page */
  fetchNextPage: () => void;
  /** Whether more pages exist */
  hasNextPage: boolean;
  /** Whether a load is in progress */
  isFetchingNextPage: boolean;
  /** Distance from the edge that triggers loading (default: 100px) */
  rootMargin?: string;
  /** Intersection threshold (default: 0) */
  threshold?: number;
}

/**
 * Hook for infinite scroll with IntersectionObserver
 *
 * @example
 * const { loadMoreRef } = useInfiniteScroll({
 *   fetchNextPage,
 *   hasNextPage,
 *   isFetchingNextPage,
 * });
 *
 * return (
 *   <div>
 *     {items.map(...)}
 *     <div ref={loadMoreRef} />
 *   </div>
 * );
 */
export function useInfiniteScroll({
  fetchNextPage,
  hasNextPage,
  isFetchingNextPage,
  rootMargin = '100px',
  threshold = 0,
}: UseInfiniteScrollOptions) {
  const loadMoreRef = useRef<HTMLDivElement>(null);

  const handleObserver = useCallback(
    (entries: IntersectionObserverEntry[]) => {
      const [entry] = entries;
      if (entry?.isIntersecting && hasNextPage && !isFetchingNextPage) {
        fetchNextPage();
      }
    },
    [hasNextPage, isFetchingNextPage, fetchNextPage],
  );

  useEffect(() => {
    const element = loadMoreRef.current;
    if (!element) return;

    const observer = new IntersectionObserver(handleObserver, {
      root: null,
      rootMargin,
      threshold,
    });

    observer.observe(element);
    return () => observer.disconnect();
  }, [handleObserver, rootMargin, threshold]);

  return { loadMoreRef };
}
