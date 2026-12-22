'use client';

import type { ReactNode } from 'react';

export interface CardDeckProps<T> {
  /** Items to display */
  items: T[];
  /** Render function for each card */
  renderCard: (item: T, index: number) => ReactNode;
  /** Gap between cards in px (negative to overlap) @default -10 */
  overlap?: number;
  /** Tilt step in degrees @default 3 */
  rotationStep?: number;
  /** Index of the center card (defaults to the middle of the array) */
  centerIndex?: number;
  /** Extra classes for the container */
  className?: string;
  /** Unique key for an item */
  keyExtractor?: (item: T, index: number) => string | number;
}

/**
 * Generic "deck of cards" component with a fan effect.
 *
 * Computes each card's tilt relative to the center automatically.
 * Cards overlap each other by the given overlap.
 *
 * @example
 * ```tsx
 * <CardDeck
 *   items={projects}
 *   renderCard={(project) => <ProjectCard project={project} />}
 *   overlap={-12}
 *   rotationStep={4}
 * />
 * ```
 */
export function CardDeck<T>({
  items,
  renderCard,
  overlap = -10,
  rotationStep = 3,
  centerIndex,
  className,
  keyExtractor,
}: CardDeckProps<T>) {
  // The center defaults to the middle of the array
  const center = centerIndex ?? Math.floor((items.length - 1) / 2);

  return (
    <div className={`flex justify-center ${className ?? ''}`}>
      {items.map((item, index) => {
        const rotation = (index - center) * rotationStep;
        const key = keyExtractor ? keyExtractor(item, index) : index;

        return (
          <div
            key={key}
            className='shrink-0 cursor-pointer group'
            style={{ marginLeft: index === 0 ? 0 : overlap }}
          >
            <div
              className='relative transition-[filter,opacity] duration-200 ease-in-out group-hover:z-50 group-hover:brightness-105'
              style={{ transform: `rotate(${rotation}deg)` }}
            >
              {renderCard(item, index)}
            </div>
          </div>
        );
      })}
    </div>
  );
}
