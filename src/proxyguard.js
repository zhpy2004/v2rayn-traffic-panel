/**
 * 系统代理重新接管守卫。
 *
 * 面板已接管系统代理（存在 proxy.original 备份）后，V2RayN 可能又把系统代理
 * 改回自己的入站地址（如 127.0.0.1:10808）。守卫每 8 秒检查一次：
 * 只有当前系统代理已启用且 ProxyServer 正好等于 V2RayN 上游地址时才重新接管；
 * 用户手动还原（备份被删除）、关闭系统代理或改成其它地址时都不抢。
 *
 * 未接管时（无备份）守卫不读取也不改写系统代理。
 * 面板还原系统代理期间会 suspend 守卫，避免慢速 WinINet 通知窗口内重新接管。
 */
export const PROXY_GUARD_INTERVAL_MS = 8000;

export function createProxyGuard({
  store,
  readProxy,
  recapture,
  upstream,
  isCaptured,
  intervalMs = PROXY_GUARD_INTERVAL_MS,
  log = () => {},
}) {
  let busy = false;
  let suspended = false;
  let stopped = false;
  const captured =
    typeof isCaptured === 'function'
      ? isCaptured
      : () => Boolean(store?.meta?.get('proxy.original'));

  async function check() {
    if (busy || suspended || stopped) return;
    if (!captured()) return;
    busy = true;
    try {
      const proxy = await readProxy();
      // 等待 readProxy 期间可能已开始还原（suspend/stop 或标记被清除），再确认一次
      if (suspended || stopped || !captured()) return;
      if (proxy.enabled && proxy.server === upstream) {
        await recapture();
        log('[guard] 系统代理被改回 V2RayN，已重新接管');
      }
    } catch {
      /* 忽略单次失败，下一个周期继续检查 */
    } finally {
      busy = false;
    }
  }

  const timer = setInterval(check, intervalMs);
  timer.unref?.();
  return {
    check,
    suspend() {
      suspended = true;
    },
    resume() {
      if (!stopped) suspended = false;
    },
    stop() {
      stopped = true;
      suspended = true;
      clearInterval(timer);
    },
  };
}
