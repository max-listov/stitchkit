const SHRINK_THRESHOLD = 64;

function nextPowerOfTwo(minimum: number): number {
  if (minimum <= 1) return 1;
  let capacity = 1;
  while (capacity < minimum) capacity *= 2;
  return capacity;
}

/**
 * Dynamic power-of-two circular queue with O(1) amortised `push`, O(1) `shift`,
 * `peek`, `replaceHead`, and `clear`. Starts unallocated so a large configured
 * ceiling costs nothing until items are queued, clears vacated slots for immediate
 * GC, and releases oversized backing arrays once drained empty.
 */
export class RingQueue<T> {
  private readonly initialCapacity: number;
  private buffer: Array<T | undefined> = [];
  private head = 0;
  private count = 0;

  constructor(initialCapacity = 16) {
    this.initialCapacity = nextPowerOfTwo(initialCapacity);
  }

  get size(): number {
    return this.count;
  }

  peek(): T | undefined {
    return this.count === 0 ? undefined : this.buffer[this.head];
  }

  replaceHead(value: T): T | undefined {
    if (this.count === 0) return undefined;
    const previous = this.buffer[this.head];
    this.buffer[this.head] = value;
    return previous;
  }

  push(value: T): void {
    if (this.buffer.length === 0) {
      this.buffer = new Array<T | undefined>(this.initialCapacity);
    } else if (this.count === this.buffer.length) {
      this.grow();
    }
    const tail = (this.head + this.count) & (this.buffer.length - 1);
    this.buffer[tail] = value;
    this.count += 1;
  }

  shift(): T | undefined {
    if (this.count === 0) return undefined;
    const value = this.buffer[this.head];
    this.buffer[this.head] = undefined;
    this.count -= 1;
    if (this.count === 0) {
      this.head = 0;
      if (this.buffer.length > SHRINK_THRESHOLD) this.buffer = [];
    } else {
      this.head = (this.head + 1) & (this.buffer.length - 1);
    }
    return value;
  }

  clear(): void {
    this.buffer = [];
    this.head = 0;
    this.count = 0;
  }

  private grow(): void {
    const oldLength = this.buffer.length;
    const oldMask = oldLength - 1;
    const next = new Array<T | undefined>(oldLength * 2);
    for (let index = 0; index < this.count; index += 1) {
      next[index] = this.buffer[(this.head + index) & oldMask];
    }
    this.buffer = next;
    this.head = 0;
  }
}
