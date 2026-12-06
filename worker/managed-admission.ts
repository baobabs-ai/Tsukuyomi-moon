import { delayAbortable } from '../src/utils/abortable-operation';
import { jsonResponse } from './http';
import type { ManagedQueueDecision, ManagedQueueRpc, WorkerExecutionContext } from './types';

export function managedErrorResponse(
  status: number,
  code: string,
  message: string,
  errorType: string,
  extra?: Record<string, unknown>,
  extraHeaders?: Record<string, string>,
): Response {
  return jsonResponse(
    { code, message, error: { code, message, type: errorType }, ...extra },
    status,
    extraHeaders,
  );
}

export interface ManagedCompletion {
  response: Response;
  /** Settles when the upstream stream ends or the downstream reader cancels. */
  finished?: Promise<unknown>;
}

interface Admission {
  queue: ManagedQueueRpc;
  reader: string;
  ticket: string;
  model: string;
  signal: AbortSignal;
  ctx: WorkerExecutionContext;
}

async function awaitTurn({ queue, reader, ticket, model, signal }: Admission) {
  let turn = await queue.enter(reader, ticket, model);
  while (turn.status === 'waiting') {
    await delayAbortable(2000, signal);
    turn = await queue.claim(ticket);
  }
  return turn;
}

/** Long generations retain their slot. If the Worker disappears the durable lease expires. */
function keepLease(
  queue: ManagedQueueRpc,
  ticket: string,
  expires: number,
  controller: AbortController,
) {
  let stopped = false;
  let renewal: ReturnType<typeof setTimeout>;
  let expiry: ReturnType<typeof setTimeout>;
  function clearTimers() {
    clearTimeout(renewal);
    clearTimeout(expiry);
  }
  function schedule(until: number) {
    clearTimers();
    const remaining = Math.max(0, until - Date.now());
    expiry = setTimeout(() => controller.abort(), remaining);
    renewal = setTimeout(
      () => {
        void queue
          .renew(ticket)
          .then((next) => {
            if (stopped || controller.signal.aborted) return;
            if (next === null) controller.abort();
            else if (next > until) schedule(next);
          })
          .catch(() => controller.abort());
      },
      Math.floor(remaining / 2),
    );
  }
  schedule(expires);
  return () => {
    stopped = true;
    clearTimers();
  };
}

function retryAt(response: Response): number {
  if (response.status !== 429) return 0;
  const value = response.headers.get('retry-after')?.trim() ?? '';
  const now = Date.now();
  const until = /^\d+$/.test(value) ? now + Number(value) * 1000 : Date.parse(value);
  return Number.isFinite(until)
    ? Math.min(now + 86_400_000, Math.max(now + 1000, until))
    : now + 3000;
}

function queueUnavailable(): Response {
  return managedErrorResponse(
    503,
    'MANAGED_QUEUE_UNAVAILABLE',
    'The Managed AI queue is temporarily unavailable. Please retry shortly.',
    'upstream_error',
    undefined,
    { 'Retry-After': '3' },
  );
}

export async function runInManagedQueue(
  request: Admission,
  run: (controller: AbortController) => Promise<ManagedCompletion>,
): Promise<Response> {
  const { queue, ticket, signal, ctx } = request;
  if (signal.aborted) return new Response(null, { status: 499 });
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener('abort', abort, { once: true });
  let stopLease: (() => void) | undefined;
  let streamOwnsSlot = false;
  let cooldown = 0;
  function release() {
    signal.removeEventListener('abort', abort);
    stopLease?.();
    return queue.leave(ticket, cooldown).catch(() => {
      console.warn('[managed-ai] Queue release unavailable; ticket will expire.');
    });
  }
  try {
    let turn: Exclude<ManagedQueueDecision, { status: 'waiting' }>;
    try {
      turn = await awaitTurn(request);
    } catch {
      if (signal.aborted) return new Response(null, { status: 499 });
      return queueUnavailable();
    }
    if (signal.aborted) return new Response(null, { status: 499 });
    if (turn.status === 'busy') {
      return managedErrorResponse(
        429,
        'MANAGED_QUEUE_BUSY',
        'Managed AI is busy. Please retry shortly.',
        'rate_limit_error',
        undefined,
        { 'Retry-After': String(turn.retryAfter) },
      );
    }
    if (turn.expires <= Date.now()) return queueUnavailable();
    stopLease = keepLease(queue, ticket, turn.expires, controller);
    const { response, finished } = await run(controller);
    cooldown = retryAt(response);
    if (finished) {
      ctx.waitUntil(finished.finally(release));
      streamOwnsSlot = true;
    }
    return response;
  } finally {
    if (!streamOwnsSlot) ctx.waitUntil(release());
  }
}
