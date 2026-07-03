import { describe, expect, it, vi } from 'vitest';
import { CardSendWaiters } from '../../../src/card/card-send-waiter.js';

describe('CardSendWaiters', () => {
  it('set/get/delete round-trips', () => {
    const w = new CardSendWaiters();
    const resolve = vi.fn();
    const reject = vi.fn();
    const timer = setTimeout(() => {}, 100_000);
    w.set('oc_1', 'om_1', { resolve, reject, timer, firstClickWon: false, card: {} });

    expect(w.get('oc_1', 'om_1')).toBeDefined();
    expect(w.get('oc_1', 'om_other')).toBeUndefined();
    expect(w.get('oc_other', 'om_1')).toBeUndefined();

    w.delete('oc_1', 'om_1');
    expect(w.get('oc_1', 'om_1')).toBeUndefined();
    // Inner map is cleaned up when empty.
    w.set('oc_1', 'om_2', { resolve, reject, timer, firstClickWon: false, card: {} });
    expect(w.get('oc_1', 'om_2')).toBeDefined();
  });

  it('tryResolve: first click wins, second is ignored', () => {
    const w = new CardSendWaiters();
    const resolve = vi.fn();
    const reject = vi.fn();
    const timer = setTimeout(() => {}, 100_000);
    w.set('oc_1', 'om_1', { resolve, reject, timer, firstClickWon: false, card: {} });

    expect(w.tryResolve('oc_1', 'om_1', { choice: 'a' })).toBe(true);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledWith({ choice: 'a' });
    expect(w.get('oc_1', 'om_1')).toBeUndefined();

    expect(w.tryResolve('oc_1', 'om_1', { choice: 'b' })).toBe(false);
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it('tryResolve on never-registered waiter returns false', () => {
    const w = new CardSendWaiters();
    expect(w.tryResolve('oc_1', 'om_1', {})).toBe(false);
  });

  it('rejectAll rejects every pending waiter and clears the map', () => {
    const w = new CardSendWaiters();
    const r1 = vi.fn();
    const r2 = vi.fn();
    w.set('oc_1', 'om_1', { resolve: vi.fn(), reject: r1, timer: setTimeout(() => {}, 100_000), firstClickWon: false, card: {} });
    w.set('oc_1', 'om_2', { resolve: vi.fn(), reject: r2, timer: setTimeout(() => {}, 100_000), firstClickWon: false, card: {} });

    const err = new Error('shutdown');
    const n = w.rejectAll(err);
    expect(n).toBe(2);
    expect(r1).toHaveBeenCalledWith(err);
    expect(r2).toHaveBeenCalledWith(err);
    expect(w.get('oc_1', 'om_1')).toBeUndefined();
    expect(w.get('oc_1', 'om_2')).toBeUndefined();
  });

  it('timeout path: caller clears timer + deletes + rejects via stored reject', () => {
    const w = new CardSendWaiters();
    const reject = vi.fn();
    const resolve = vi.fn();
    vi.useFakeTimers();
    const timer = setTimeout(() => {
      const waiter = w.get('oc_1', 'om_1');
      if (waiter) {
        clearTimeout(waiter.timer);
        w.delete('oc_1', 'om_1');
        waiter.reject(new Error('timeout'));
      }
    }, 5_000);
    w.set('oc_1', 'om_1', { resolve, reject, timer, firstClickWon: false, card: {} });

    vi.advanceTimersByTime(5_000);
    expect(reject).toHaveBeenCalledWith(new Error('timeout'));
    expect(w.get('oc_1', 'om_1')).toBeUndefined();
    vi.useRealTimers();
  });
});
