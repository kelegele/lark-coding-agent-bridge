export interface CardSendWaiter {
  resolve: (payload: object) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  firstClickWon: boolean;
  /** The signed card (post signCardButtons) — used by the dispatcher to
   * patch the card face immediately on click, disabling buttons so the user
   * sees instant feedback before the agent updates it to "已选". */
  card: unknown;
}

/**
 * In-memory registry of card-send waiters, keyed by (resolvedScope, messageId).
 * First valid click wins; later clicks are ignored. Callers own timeout/reject
 * wiring — this class only indexes waiters and serializes resolution.
 *
 * Not persisted: on daemon restart all waiters are lost. The CLI's IPC
 * connection breaks and it exits non-124 immediately (see spec §5.4).
 */
export class CardSendWaiters {
  private readonly map = new Map<string, Map<string, CardSendWaiter>>();

  set(scope: string, messageId: string, w: CardSendWaiter): void {
    let inner = this.map.get(scope);
    if (!inner) {
      inner = new Map();
      this.map.set(scope, inner);
    }
    inner.set(messageId, w);
  }

  get(scope: string, messageId: string): CardSendWaiter | undefined {
    return this.map.get(scope)?.get(messageId);
  }

  delete(scope: string, messageId: string): void {
    const inner = this.map.get(scope);
    if (!inner) return;
    inner.delete(messageId);
    if (inner.size === 0) this.map.delete(scope);
  }

  /**
   * First-click-wins resolution. Returns true if this caller won the race,
   * false if the waiter is absent or already resolved. On a win: clears the
   * timeout timer, removes the waiter, and invokes resolve with payload.
   */
  tryResolve(scope: string, messageId: string, payload: object): boolean {
    const w = this.get(scope, messageId);
    if (!w || w.firstClickWon) return false;
    w.firstClickWon = true;
    clearTimeout(w.timer);
    this.delete(scope, messageId);
    w.resolve(payload);
    return true;
  }

  /**
   * Reject every pending waiter (daemon shutdown). Clears the timer and the
   * map. Returns the count rejected. Used in process exit / SIGTERM paths.
   */
  rejectAll(err: Error): number {
    let n = 0;
    for (const inner of this.map.values()) {
      for (const w of inner.values()) {
        clearTimeout(w.timer);
        w.reject(err);
        n++;
      }
    }
    this.map.clear();
    return n;
  }
}
