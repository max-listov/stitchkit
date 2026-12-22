'use client';

import { useEffect, useState } from 'react';

/**
 * Detects a touch device
 *
 * Checks:
 * - ontouchstart in window
 * - navigator.maxTouchPoints
 * - media query (pointer: coarse)
 */
export function useIsTouchDevice() {
  const [isTouch, setIsTouch] = useState(false);

  useEffect(() => {
    setIsTouch(
      'ontouchstart' in window ||
        navigator.maxTouchPoints > 0 ||
        window.matchMedia('(pointer: coarse)').matches,
    );
  }, []);

  return isTouch;
}
