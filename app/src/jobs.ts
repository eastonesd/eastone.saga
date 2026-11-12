import type { Db } from './db.js';

export type JobKind = 'plan' | 'section' | 'render' | 'marketing';

export interface Job {
  id: string;
  product_id: string;
  kind: JobKind;
  payload: Record<string, unknown>;
  dedupe_key: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed';
  attempts: number;
  max_attempts: number;
  last_error: string | null;
}

/** 任務失敗時拋出：retryable=false 代表重試也沒用（例如 API 金鑰錯誤），直接標記失敗。 */
export class JobError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

/**
 * 排入任務。若同一個 dedupe_key 已有排隊中或執行中的任務，就不重複建立，回傳 null。
 * 這是防止「連點兩次產生兩份企劃」的關鍵。
 */
export async function enqueue(
  db: Pick<Db, 'query'>,
  job: { productId: string; kind: JobKind; dedupeKey: string; payload?: Record<string, unknown>; maxAttempts?: number },
): Promise<string | null> {
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO jobs (product_id, kind, dedupe_key, payload, max_attempts)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (dedupe_key) WHERE status IN ('queued', 'running') DO NOTHING
     RETURNING id`,
    [job.productId, job.kind, job.dedupeKey, JSON.stringify(job.payload ?? {}), job.maxAttempts ?? 3],
  );
  return rows[0]?.id ?? null;
}

/** 取出下一個可執行的任務並標記為執行中。多個工作者同時取也不會拿到同一筆。 */
export async function claimNext(db: Db): Promise<Job | null> {
  const { rows } = await db.query<Job>(
    `UPDATE jobs SET status = 'running', attempts = attempts + 1, updated_at = now()
     WHERE id = (
       SELECT id FROM jobs WHERE status = 'queued' AND run_after <= now()
       ORDER BY run_after, id FOR UPDATE SKIP LOCKED LIMIT 1
     )
     RETURNING id::text, product_id, kind, payload, dedupe_key, status, attempts, max_attempts, last_error`,
  );
  return rows[0] ?? null;
}

/** 重試間隔：第 1 次失敗等 5 秒，第 2 次 20 秒，第 3 次 80 秒… */
export const backoffSeconds = (attempt: number) => 5 * 4 ** Math.max(0, attempt - 1);

export async function completeJob(db: Db, job: Job): Promise<void> {
  await db.query(`UPDATE jobs SET status = 'succeeded', last_error = NULL, updated_at = now() WHERE id = $1`, [job.id]);
}

/** 記錄失敗：還有重試次數且錯誤可重試 → 延後重排；否則標記為失敗。回傳是否已最終失敗。 */
export async function failJob(db: Db, job: Job, err: unknown): Promise<boolean> {
  const message = err instanceof Error ? err.message : String(err);
  const retryable = err instanceof JobError ? err.retryable : true;
  const final = !retryable || job.attempts >= job.max_attempts;
  await db.query(
    `UPDATE jobs SET status = $2, last_error = $3, updated_at = now(),
       run_after = now() + make_interval(secs => $4)
     WHERE id = $1`,
    [job.id, final ? 'failed' : 'queued', message.slice(0, 2000), final ? 0 : backoffSeconds(job.attempts)],
  );
  return final;
}

/** 服務重啟時，把上次中斷、停在「執行中」的任務放回佇列。 */
export async function requeueStale(db: Db): Promise<number> {
  const { rowCount } = await db.query(
    `UPDATE jobs SET status = 'queued', run_after = now(), updated_at = now() WHERE status = 'running'`,
  );
  return rowCount ?? 0;
}

export type JobHandler = (job: Job) => Promise<void>;
export type JobHandlers = Record<JobKind, JobHandler>;
/** 處理器可以分模組提供；沒有對應處理器的任務會直接標記失敗（不重試）。 */
export type PartialJobHandlers = Partial<JobHandlers>;

/** 處理一筆任務；佇列中沒有可執行的任務時回傳 false。 */
export async function processNext(db: Db, handlers: PartialJobHandlers, log: (msg: string) => void = () => {}): Promise<boolean> {
  const job = await claimNext(db);
  if (!job) return false;
  try {
    const handler = handlers[job.kind];
    if (!handler) throw new JobError(`沒有處理「${job.kind}」任務的程式`, false);
    await handler(job);
    await completeJob(db, job);
    log(`任務 ${job.id}（${job.kind}）完成`);
  } catch (err) {
    const final = await failJob(db, job, err);
    log(`任務 ${job.id}（${job.kind}）失敗${final ? '，不再重試' : '，稍後重試'}：${(err as Error).message}`);
  }
  return true;
}

/**
 * 在背景持續處理任務。單一程序內同時處理 concurrency 個任務。
 * 回傳 stop()，關閉服務時呼叫以等待進行中的任務結束。
 */
export function startWorker(
  db: Db,
  handlers: PartialJobHandlers,
  opts: { concurrency?: number; idleMs?: number; log?: (msg: string) => void } = {},
): { stop: () => Promise<void> } {
  const concurrency = opts.concurrency ?? 2;
  const idleMs = opts.idleMs ?? 1000;
  const log = opts.log ?? (() => {});
  let running = true;
  const runOne = () => processNext(db, handlers, log);

  const loop = async () => {
    while (running) {
      let worked = false;
      try {
        worked = await runOne();
      } catch (err) {
        log(`任務佇列錯誤：${(err as Error).message}`);
      }
      if (!worked && running) await new Promise((r) => setTimeout(r, idleMs));
    }
  };

  const loops = Array.from({ length: concurrency }, () => loop());
  return {
    stop: async () => {
      running = false;
      await Promise.all(loops);
    },
  };
}
