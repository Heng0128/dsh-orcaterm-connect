/**
 * 重试退避与可中断等待。
 *
 * 从 index.js 抽出（P1-1），零依赖：
 *   - backoffMs：指数退避，600ms 起，封顶 8s；
 *   - delay：可被 AbortSignal 打断的等待，避免用户取消后仍挂着计时器。
 */

/** 第 attempt 次（0 基）重试前应等待的毫秒数。 */
export function backoffMs(attempt) {
  return Math.min(8000, 600 * 2 ** attempt);
}

/** 等待 ms 毫秒；signal 中止时立即 resolve，让上层走取消分支。 */
export function delay(ms, signal) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener?.("abort", finish, { once: true });
  });
}
