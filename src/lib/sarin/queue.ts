import {
  createOperationalCollector,
  type OperationalCollector,
  type WindowAggregate,
} from '../../../shared/operational-signals';

export type SarinPriority = 'CRITICAL' | 'NORMAL';
interface QueueOptions { signal?: AbortSignal; }
interface WaitingJob { start: () => void; cancel: (error: Error) => void; }

export type SarinQueueOperationalMetrics = {
  activeSlots: number;
  queuedRequests: number;
  criticalQueued: number;
  normalQueued: number;
  maxSlots: number;
  highWaterQueued: number;
  waitMsP50: number | null;
  waitMsP95: number | null;
  rejectedFull429: number;
  rejectedTimeout429: number;
  windows: {
    m5: WindowAggregate['queue'];
    m15: WindowAggregate['queue'];
    m60: WindowAggregate['queue'];
  };
};

const collectorState = globalThis as typeof globalThis & { __sarinOperationalCollector?: OperationalCollector };
export function getProcessOperationalCollector(): OperationalCollector {
  return collectorState.__sarinOperationalCollector ??= createOperationalCollector();
}
export function resetProcessOperationalCollector(collector?: OperationalCollector): OperationalCollector {
  collectorState.__sarinOperationalCollector = collector ?? createOperationalCollector();
  return collectorState.__sarinOperationalCollector;
}

export class QueueBusyError extends Error {
  readonly status = 429;
  constructor() { super('La cola está ocupada. Inténtalo de nuevo en un momento.'); }
}

/** One queue per server process. A slot is transferred synchronously, with no semaphore race. */
export class PriorityFifoQueue {
  private active = 0;
  private readonly waiting: Record<SarinPriority, WaitingJob[]> = { CRITICAL: [], NORMAL: [] };

  constructor(
    private readonly maxSlots = 4,
    private readonly maxQueued = 64,
    private readonly waitTimeoutMs = 120_000,
    private readonly customCollector?: OperationalCollector,
  ) {
    if (!Number.isInteger(maxSlots) || maxSlots < 1 || maxSlots > 4) throw new Error('La concurrencia debe estar entre 1 y 4.');
    if (!Number.isInteger(maxQueued) || maxQueued < 1 || !Number.isFinite(waitTimeoutMs) || waitTimeoutMs < 1) throw new Error('Configuración de cola no válida.');
  }

  private safeRecord(fn: (collector: OperationalCollector) => void): void {
    try { fn(this.customCollector ?? getProcessOperationalCollector()); }
    catch { /* Best-effort telemetry must never interfere with queue execution. */ }
  }

  run<T>(task: () => Promise<T>, priority: SarinPriority = 'NORMAL', options: QueueOptions = {}): Promise<T> {
    if (options.signal?.aborted) return Promise.reject(new DOMException('Solicitud cancelada.', 'AbortError'));
    const stats = this.stats();
    // A saturated public queue must still admit the Superadmin's next turn.
    // The extra admission is bounded to one reserved waiting position.
    const reservedVipPosition = priority === 'CRITICAL' && stats.criticalQueued === 0 && stats.queuedRequests === this.maxQueued;
    if (stats.queuedRequests >= this.maxQueued && !reservedVipPosition) {
      this.safeRecord((collector) => {
        collector.recordQueueDepth(stats.queuedRequests);
        collector.recordQueueRejection('full');
        collector.recordBoundaryError({ boundary: 'queue', errorClass: 'QUOTA_BUSY', httpStatus: 429, providerCode: 'QUEUE_FULL' });
      });
      return Promise.reject(new QueueBusyError());
    }
    return new Promise<T>((resolve, reject) => {
      const enqueuedAt = Date.now();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let waiting = true;
      const cleanup = () => { if (timer) clearTimeout(timer); options.signal?.removeEventListener('abort', abort); };
      const job: WaitingJob = {
        start: () => {
          waiting = false; cleanup(); this.active++;
          this.safeRecord((collector) => collector.recordQueueWait(Math.max(0, Date.now() - enqueuedAt)));
          void (async () => {
            try { resolve(await task()); } catch (error) { reject(error); }
            finally { this.active--; this.drain(); }
          })();
        },
        cancel: (error) => {
          if (!waiting) return;
          waiting = false; cleanup();
          const index = this.waiting[priority].indexOf(job);
          if (index !== -1) this.waiting[priority].splice(index, 1);
          reject(error);
        },
      };
      const abort = () => job.cancel(new DOMException('Solicitud cancelada.', 'AbortError'));
      this.waiting[priority].push(job);
      options.signal?.addEventListener('abort', abort, { once: true });
      timer = setTimeout(() => {
        if (waiting) {
          this.safeRecord((collector) => {
            collector.recordQueueWait(Math.max(this.waitTimeoutMs, Date.now() - enqueuedAt));
            collector.recordQueueRejection('timeout');
            collector.recordBoundaryError({ boundary: 'queue', errorClass: 'TIMEOUT', httpStatus: 429, providerCode: 'QUEUE_TIMEOUT' });
          });
        }
        job.cancel(new QueueBusyError());
      }, this.waitTimeoutMs);
      this.drain();
      this.safeRecord((collector) => collector.recordQueueDepth(this.waiting.CRITICAL.length + this.waiting.NORMAL.length));
    });
  }

  private drain() {
    while (this.active < this.maxSlots) {
      const job = this.waiting.CRITICAL.shift() ?? this.waiting.NORMAL.shift();
      if (!job) break;
      job.start();
    }
  }

  stats() { return { activeSlots: this.active, queuedRequests: this.waiting.CRITICAL.length + this.waiting.NORMAL.length,
    criticalQueued: this.waiting.CRITICAL.length, normalQueued: this.waiting.NORMAL.length, maxSlots: this.maxSlots }; }

  operationalMetrics(at?: number): SarinQueueOperationalMetrics {
    const snap = (this.customCollector ?? getProcessOperationalCollector()).snapshot(at);
    return {
      ...this.stats(),
      highWaterQueued: snap.windows.m15.queue.highWaterQueued,
      waitMsP50: snap.windows.m15.queue.waitP50Ms,
      waitMsP95: snap.windows.m15.queue.waitP95Ms,
      rejectedFull429: snap.windows.m15.queue.rejectedFull429,
      rejectedTimeout429: snap.windows.m15.queue.rejectedTimeout429,
      windows: {
        m5: snap.windows.m5.queue,
        m15: snap.windows.m15.queue,
        m60: snap.windows.m60.queue,
      },
    };
  }
}

const state = globalThis as typeof globalThis & { __sarinQueue?: PriorityFifoQueue };
function queue() {
  return state.__sarinQueue ??= new PriorityFifoQueue(Number(process.env.MAX_CONCURRENT_LLM_SLOTS ?? 4),
    Number(process.env.MAX_QUEUED_LLM_REQUESTS ?? 64), Number(process.env.LLM_QUEUE_TIMEOUT_MS ?? 120_000));
}
export function runInSarinQueue<T>(task: () => Promise<T>, priority: SarinPriority = 'NORMAL', options: QueueOptions = {}): Promise<T> {
  return queue().run(task, priority, options);
}
export function getSarinQueueStats() { return queue().stats(); }
export function getSarinQueueOperationalMetrics(at?: number): SarinQueueOperationalMetrics {
  return queue().operationalMetrics(at);
}
