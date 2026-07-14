interface QueueEntry<T> {
  value: T;
  sequence: number;
}

/** Stable binary min-heap used by the discrete-event engine. */
export class StablePriorityQueue<T> {
  private readonly heap: Array<QueueEntry<T>> = [];
  private nextSequence = 0;

  constructor(private readonly compareValues: (left: T, right: T) => number) {}

  get size(): number {
    return this.heap.length;
  }

  enqueue(value: T): void {
    const entry: QueueEntry<T> = { value, sequence: this.nextSequence++ };
    this.heap.push(entry);
    this.bubbleUp(this.heap.length - 1);
  }

  dequeue(): T | undefined {
    const first = this.heap[0];
    const last = this.heap.pop();
    if (!first) {
      return undefined;
    }
    if (last && this.heap.length > 0) {
      this.heap[0] = last;
      this.bubbleDown(0);
    }
    return first.value;
  }

  private compare(left: QueueEntry<T>, right: QueueEntry<T>): number {
    const compared = this.compareValues(left.value, right.value);
    return compared === 0 ? left.sequence - right.sequence : compared;
  }

  private bubbleUp(index: number): void {
    let current = index;
    while (current > 0) {
      const parent = Math.floor((current - 1) / 2);
      if (this.compare(this.heap[current]!, this.heap[parent]!) >= 0) {
        return;
      }
      [this.heap[current], this.heap[parent]] = [this.heap[parent]!, this.heap[current]!];
      current = parent;
    }
  }

  private bubbleDown(index: number): void {
    let current = index;
    while (true) {
      const left = current * 2 + 1;
      const right = left + 1;
      let smallest = current;
      if (left < this.heap.length && this.compare(this.heap[left]!, this.heap[smallest]!) < 0) {
        smallest = left;
      }
      if (right < this.heap.length && this.compare(this.heap[right]!, this.heap[smallest]!) < 0) {
        smallest = right;
      }
      if (smallest === current) {
        return;
      }
      [this.heap[current], this.heap[smallest]] = [this.heap[smallest]!, this.heap[current]!];
      current = smallest;
    }
  }
}
