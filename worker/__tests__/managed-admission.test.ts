import { afterEach, describe, expect, it, vi } from 'vitest';
import { runInManagedQueue } from '../managed-admission';
import type { ManagedQueueRpc } from '../types';

function admission() {
  const queue = {
    enter: vi.fn<ManagedQueueRpc['enter']>().mockResolvedValue({
      status: 'ready',
      expires: Date.now() + 10_000,
    }),
    claim: vi.fn<ManagedQueueRpc['claim']>(),
    renew: vi.fn<ManagedQueueRpc['renew']>(),
    leave: vi.fn<ManagedQueueRpc['leave']>().mockResolvedValue(undefined),
  };
  const background: Promise<unknown>[] = [];
  const request = {
    queue,
    reader: 'reader',
    ticket: 'ticket',
    model: 'fast',
    signal: new AbortController().signal,
    ctx: { waitUntil: (promise: Promise<unknown>) => background.push(promise) },
  };
  return { request, queue, background };
}

describe('Managed request admission', () => {
  afterEach(() => vi.useRealTimers());

  it('renews a live stream and aborts it at the final lease deadline', async () => {
    vi.useFakeTimers();
    const { request, queue, background } = admission();
    const deadline = Date.now() + 15_000;
    queue.renew.mockResolvedValue(deadline);
    const aborted = vi.fn();
    const response = await runInManagedQueue(request, (controller) => {
      const finished = new Promise<void>((resolve) => {
        controller.signal.addEventListener('abort', () => {
          aborted();
          resolve();
        });
      });
      return Promise.resolve({ response: new Response(), finished });
    });
    expect(response.ok).toBe(true);
    await vi.advanceTimersByTimeAsync(10_001);
    expect(queue.renew).toHaveBeenCalledWith('ticket');
    expect(queue.leave).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(4999);
    await Promise.all(background);
    expect(aborted).toHaveBeenCalledOnce();
    expect(queue.leave).toHaveBeenCalledExactlyOnceWith('ticket', 0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('honors an HTTP-date Retry-After and releases the ticket after an upstream 429', async () => {
    vi.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z') });
    const { request, queue, background } = admission();
    const date = new Date(Date.now() + 20_000);
    const response = await runInManagedQueue(request, () =>
      Promise.resolve({
        response: new Response(null, {
          status: 429,
          headers: { 'Retry-After': date.toUTCString() },
        }),
      }),
    );
    expect(response.status).toBe(429);
    await Promise.all(background);
    expect(queue.leave).toHaveBeenCalledWith('ticket', date.getTime());
  });

  it('skips the provider if admission fails or its lease has already expired', async () => {
    const { request, queue, background } = admission();
    queue.enter.mockRejectedValueOnce(new Error('unavailable'));
    queue.enter.mockResolvedValueOnce({ status: 'ready', expires: Date.now() - 1 });
    const run = vi.fn();
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await runInManagedQueue(request, run);
      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe('3');
    }
    await Promise.all(background);
    expect(run).not.toHaveBeenCalled();
    expect(queue.leave).toHaveBeenCalledTimes(2);
  });
});
