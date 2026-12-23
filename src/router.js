/**
 * 面板内分流：决定一条连接是「直连」还是「交给 V2RayN 走节点」。
 *
 * 优先级（与 V2RayN 的写法习惯一致）：
 *   0. failClosedDomains（绝不直连，始终走代理，不受分流总开关、应急模式与全局 failOpen 影响）
 *   1. emergencyDirect（应急直连：除保护域名外一律直连，直连失败不回退代理）
 *   2. proxyDomains（显式走代理，如 anthropic / cursor）
 *   3. directDomains（显式直连，如微软系）
 *   4. proxyCategories（geosite 分类，如 google）
 *   5. directCategories（geosite 分类，如 cn / private）
 *   6. 默认走代理
 */
import { statSync } from 'node:fs';
import { loadGeosite, buildMatcher } from './geo.js';
import { DEFAULT_FAIL_CLOSED, normalizeFailClosedDomains } from './settings.js';

const CACHE = { file: '', mtime: 0, size: 0, sites: null };

function loadCached(file) {
  const stat = statSync(file);
  if (CACHE.sites && CACHE.file === file && CACHE.mtime === stat.mtimeMs && CACHE.size === stat.size) {
    return CACHE.sites;
  }
  const sites = loadGeosite(file);
  CACHE.file = file;
  CACHE.mtime = stat.mtimeMs;
  CACHE.size = stat.size;
  CACHE.sites = sites;
  return sites;
}

/** 规范化用于匹配的 host：去空白、小写、去端口、忽略尾点 */
function normalizeHost(host) {
  let h = String(host ?? '').trim().toLowerCase();
  if (h.startsWith('[')) {
    const end = h.indexOf(']');
    if (end > 0) h = h.slice(1, end);
  } else {
    const idx = h.lastIndexOf(':');
    if (idx > 0 && h.indexOf(':') === idx && /^\d+$/.test(h.slice(idx + 1))) h = h.slice(0, idx);
  }
  return h.replace(/\.$/, '');
}

/** 匹配显式域名列表：`example.com` 与 `*.example.com` 都按后缀匹配 */
export function matchDomainList(list, host) {
  if (!Array.isArray(list) || list.length === 0) return false;
  const h = normalizeHost(host);
  for (const raw of list) {
    const pat = String(raw).trim().toLowerCase();
    if (!pat) continue;
    const base = pat.startsWith('*.') ? pat.slice(2) : pat;
    if (h === base || h.endsWith(`.${base}`)) return true;
  }
  return false;
}

export class Router {
  constructor() {
    this.settings = null;
    this.emergencyDirect = false;
    this.failClosedDomains = [...DEFAULT_FAIL_CLOSED];
    this.directMatcher = null;
    this.proxyMatcher = null;
    this.file = '';
    this.error = null;
    this.loadedAt = 0;
  }

  /** 按设置（重新）加载规则；解析失败只记录错误，不影响走代理的兜底 */
  configure(settings) {
    const routing = settings?.routing ?? {};
    this.settings = routing;
    this.emergencyDirect = settings?.emergencyDirect === true;
    this.failClosedDomains = normalizeFailClosedDomains(routing.failClosedDomains);
    this.error = null;

    if (!routing.enabled) {
      this.directMatcher = null;
      this.proxyMatcher = null;
      return this.status();
    }

    const file = routing.geositePath;
    if (!file) {
      this.error = '未找到 geosite.dat，跳过分类规则（只按显式域名列表分流）';
      this.directMatcher = null;
      this.proxyMatcher = null;
      return this.status();
    }

    try {
      const sites = loadCached(file);
      this.directMatcher = buildMatcher(sites, routing.directCategories ?? []);
      this.proxyMatcher = buildMatcher(sites, routing.proxyCategories ?? []);
      this.file = file;
      this.loadedAt = Date.now();
    } catch (err) {
      this.error = `加载 geosite 失败：${err.message}`;
      this.directMatcher = null;
      this.proxyMatcher = null;
    }
    return this.status();
  }

  /** host 是否命中「绝不直连」保护列表 */
  isFailClosed(host) {
    return matchDomainList(this.failClosedDomains, host);
  }

  /** 是否处于应急直连模式 */
  isEmergencyDirect() {
    return this.emergencyDirect;
  }

  decide(host) {
    const h = normalizeHost(host);
    if (this.isFailClosed(h)) return 'proxy';
    if (this.emergencyDirect) return 'direct';

    const routing = this.settings;
    if (!routing || !routing.enabled) return 'proxy';

    if (matchDomainList(routing.proxyDomains, h)) return 'proxy';
    if (matchDomainList(routing.directDomains, h)) return 'direct';
    if (this.proxyMatcher?.match(h)) return 'proxy';
    if (this.directMatcher?.match(h)) return 'direct';
    return 'proxy';
  }

  /**
   * 按 host 判断上游不可用时是否允许回退直连，并给出可区分的原因：
   *  - protected-domain：命中「绝不直连」保护列表（永远禁止）
   *  - fail-open-disabled：未命中保护，但全局 failOpen 关闭
   *  - allowed：允许回退直连
   */
  failOpenDecision(host) {
    if (this.isFailClosed(host)) return { allowed: false, reason: 'protected-domain' };
    if (!this.settings?.failOpen) return { allowed: false, reason: 'fail-open-disabled' };
    return { allowed: true, reason: 'allowed' };
  }

  /** 按 host 判断上游不可用时是否允许回退直连：保护域名永远禁止 */
  canFailOpen(host) {
    return this.failOpenDecision(host).allowed;
  }

  /**
   * 按 host 判断直连失败时是否允许回退代理：
   * 应急直连模式下所有直连都不得回退 V2RayN（避免卡在坏节点上）；普通模式保持允许。
   */
  allowsDirectFallback(_host) {
    return !this.emergencyDirect;
  }

  status() {
    return {
      enabled: Boolean(this.settings?.enabled),
      emergencyDirect: this.emergencyDirect,
      file: this.file,
      error: this.error,
      loaded: Boolean(this.directMatcher || this.proxyMatcher),
      loadedAt: this.loadedAt,
      failClosedDomains: [...this.failClosedDomains],
      direct: this.directMatcher
        ? { categories: this.directMatcher.categories, size: this.directMatcher.size, counts: this.directMatcher.counts }
        : null,
      proxy: this.proxyMatcher
        ? { categories: this.proxyMatcher.categories, size: this.proxyMatcher.size, counts: this.proxyMatcher.counts }
        : null,
    };
  }
}
