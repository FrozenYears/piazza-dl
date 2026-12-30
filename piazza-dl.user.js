// ==UserScript==
// @name         Piazza Resources 批量下载
// @namespace    https://github.com/FrozenYears/piazza-dl
// @version      2.0.5
// @license      MIT
// @description  Piazza 课程 Resources 页面批量选择、展开分页、关键词快选、保存到本地目录、触发浏览器/IDM下载与解析直链
// @homepageURL  https://github.com/FrozenYears/piazza-dl
// @supportURL   https://github.com/FrozenYears/piazza-dl/issues
// @updateURL    https://raw.githubusercontent.com/FrozenYears/piazza-dl/main/piazza-dl.user.js
// @downloadURL  https://raw.githubusercontent.com/FrozenYears/piazza-dl/main/piazza-dl.user.js
// @match        https://piazza.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM.xmlHttpRequest
// @grant        GM_download
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_setClipboard
// @grant        unsafeWindow
// @connect      piazza.com
// @connect      amazonaws.com
// @connect      cloudfront.net
// @connect      *
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  const CONFIG_KEY = 'pzd_config_v2';
  const DEFAULT_CONFIG = {
    groupBySection: true,
    skipExisting: true,
    triggerMode: 'native', // 'native' = 浏览器原链接（适合 IDM 接管），'gm' = GM_download
    triggerDelayMs: 600,
    concurrency: 3,
    collapsed: false,
  };

  // 常见课程资源扩展名（仅作经典布局兜底匹配）
  const FILE_EXT_RE = /\.(pdf|zip|tar|gz|tgz|bz2|xz|rar|7z|pptx?|docx?|xlsx?|csv|tsv|txt|md|py|ipynb|c|cc|cpp|h|hpp|java|js|ts|go|rs|r|m|mat|tex|bib|sh|bat|ps1|json|xml|yaml|yml|html?|mp4|mov|mkv|webm|mp3|wav|png|jpe?g|gif|svg|webp)(?:$|[?#])/i;

  // 真实文件扩展名判断（排除 Lecture_12.2、SI140A.02 等纯数字后缀）
  const REAL_EXT_RE = /^\.(?:[a-z][a-z0-9]{0,9}|7z|3gp|3g2)$/i;

  // 资源下载端点特征
  const RESOURCE_URL_RE = /\/(?:class_profile\/get_resource|redirect\/s3|get_resource|file_download|attachment)(?:\/|$|\?)|[?&](?:get_resource|file|download)=|(?:s3[\w.-]*\.amazonaws\.com|cloudfront\.net)/i;

  // 站内非资源路径
  const EXCLUDED_PATH_RE = /^\/(?:careers|employers|statistics|login|logout|signup|support|legal|terms|privacy|account|help|about|press|contact|pricing|university|blog|professors|students|admin|school)(?:\/|$)/i;

  // 通用表头文字，不当作分组文件夹名
  const GENERIC_HEADER_RE = /^(?:name|title|file|files|filename|date|posted|updated|resource|resources|description|size|type|action|actions|download|link|links|select|all|文件名|名称|标题|日期|大小|操作|下载|全选)$/i;

  // MIME 转扩展名映射
  const MIME_EXT_MAP = {
    'application/pdf': '.pdf',
    'application/zip': '.zip',
    'application/x-zip-compressed': '.zip',
    'application/gzip': '.gz',
    'application/x-tar': '.tar',
    'application/x-7z-compressed': '.7z',
    'application/x-rar-compressed': '.rar',
    'application/vnd.rar': '.rar',
    'application/vnd.ms-powerpoint': '.ppt',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
    'application/msword': '.doc',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
    'application/vnd.ms-excel': '.xls',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
    'text/plain': '.txt',
    'text/markdown': '.md',
    'text/csv': '.csv',
    'application/json': '.json',
    'application/xml': '.xml',
    'text/xml': '.xml',
    'text/html': '.html',
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/gif': '.gif',
    'image/svg+xml': '.svg',
    'image/webp': '.webp',
    'video/mp4': '.mp4',
    'video/quicktime': '.mov',
    'video/webm': '.webm',
    'audio/mpeg': '.mp3',
    'audio/wav': '.wav',
    'application/x-python-code': '.py',
    'text/x-python': '.py',
    'application/x-ipynb+json': '.ipynb',
  };

  const WIN_RESERVED_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
  const pageWin = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;

  let config = loadConfig();
  let items = []; // { anchor, checkbox, rowEl, url, filename, section, sectionKey }
  let itemMap = new WeakMap();
  let sections = []; // { key, label, items[], toggleEl, checkbox, countEl, isModern }
  let lastClickedIndex = -1;
  let currentCourseKey = '';
  let activeJob = null; // { cancelled: boolean, aborters: Set<Function> }
  let lastFailedItems = [];
  let lastFailedAction = null; // 'dir' | 'trigger' | null
  let lastDirHandle = null;
  let statusAutoHideTimer = null;

  let observer = null;
  let scanTimer = null;
  let routeActive = false;
  let historyHooked = false;
  let themeMediaQuery = null;
  let themeObserver = null;

  let uiHost = null;
  let shadow = null;
  let ui = null;

  // ==================== 油猴 API 兼容与配置读写 ====================

  function getGmXhr() {
    if (typeof GM_xmlhttpRequest === 'function') return GM_xmlhttpRequest;
    if (typeof GM !== 'undefined' && GM && typeof GM.xmlHttpRequest === 'function') {
      return GM.xmlHttpRequest.bind(GM);
    }
    return null;
  }

  function getGmDownload() {
    return typeof GM_download === 'function' ? GM_download : null;
  }

  function getGmClipboard() {
    return typeof GM_setClipboard === 'function' ? GM_setClipboard : null;
  }

  function loadConfig() {
    try {
      let saved = null;
      if (typeof GM_getValue === 'function') {
        saved = GM_getValue(CONFIG_KEY, null);
      } else {
        const raw = localStorage.getItem(CONFIG_KEY);
        if (raw) saved = JSON.parse(raw);
      }
      if (saved && typeof saved === 'object') {
        return { ...DEFAULT_CONFIG, ...saved };
      }
    } catch {
      // 回退默认配置
    }
    return { ...DEFAULT_CONFIG };
  }

  function saveConfig(patch) {
    config = { ...config, ...patch };
    try {
      if (typeof GM_setValue === 'function') {
        GM_setValue(CONFIG_KEY, config);
      } else {
        localStorage.setItem(CONFIG_KEY, JSON.stringify(config));
      }
    } catch {
      // 忽略存储异常
    }
  }

  // ==================== 路由与生命周期 ====================

  function isResourcesUrl(pathname = location.pathname) {
    return /\/resources(?:\/|$)/i.test(pathname);
  }

  function isResourcesViewActive() {
    if (!isResourcesUrl()) return false;
    const modernRoot = document.getElementById('resources');
    if (modernRoot) {
      return modernRoot.getClientRects().length > 0;
    }
    // 如果存在 react-tabs 且当前没有可见的 #resources，说明切到了 Course Information 或 Staff
    if (document.querySelector('.react-tabs')) {
      return false;
    }
    return true;
  }

  function getCourseSlug() {
    const parts = location.pathname.split('/').filter(Boolean);
    const resIdx = parts.findIndex((p) => p.toLowerCase() === 'resources');
    if (resIdx > 0) {
      return sanitizeFolderName(parts[resIdx - 1]);
    }
    return 'piazza';
  }

  function hookHistory() {
    if (historyHooked) return;
    historyHooked = true;

    const hist = pageWin.history;
    if (hist) {
      for (const method of ['pushState', 'replaceState']) {
        const orig = hist[method];
        if (typeof orig !== 'function') continue;
        hist[method] = function (...args) {
          const result = orig.apply(this, args);
          setTimeout(onRouteChange, 60);
          return result;
        };
      }
    }
    window.addEventListener('popstate', () => setTimeout(onRouteChange, 60));
    window.addEventListener('hashchange', () => setTimeout(onRouteChange, 60));
  }

  function resetCourseStateIfNeeded() {
    const key = location.pathname.replace(/\/+$/, '').toLowerCase();
    if (currentCourseKey && currentCourseKey !== key) {
      lastClickedIndex = -1;
      lastFailedItems = [];
      lastFailedAction = null;
      lastDirHandle = null;
      if (ui) {
        clearStatus();
      }
    }
    currentCourseKey = key;
  }

  function onRouteChange() {
    resetCourseStateIfNeeded();
    const shouldWatch = isResourcesUrl();
    if (shouldWatch && !routeActive) {
      activate();
    } else if (!shouldWatch && routeActive) {
      deactivate();
    } else if (shouldWatch) {
      scheduleScan(80);
    }
  }

  function activate() {
    routeActive = true;
    resetCourseStateIfNeeded();
    ensurePageStyles();
    ensureToolbar();
    syncTheme();
    startObserver();
    startThemeWatch();
    scheduleScan(0);
  }

  function deactivate() {
    routeActive = false;
    stopObserver();
    stopThemeWatch();
    if (scanTimer) {
      clearTimeout(scanTimer);
      scanTimer = null;
    }
    closePopover();
    if (uiHost) {
      uiHost.hidden = true;
    }
  }

  // ==================== DOM 监听 ====================

  function isOwnNode(node) {
    if (!node) return false;
    if (node.nodeType === Node.ELEMENT_NODE) {
      if (node.hasAttribute('data-pzd-ui') || node.id === 'pzd-page-style') return true;
      return Boolean(node.closest && node.closest('[data-pzd-ui]'));
    }
    return Boolean(node.parentElement && node.parentElement.closest && node.parentElement.closest('[data-pzd-ui]'));
  }

  function startObserver() {
    if (observer || !document.body) return;
    observer = new MutationObserver((mutations) => {
      if (!routeActive) return;
      const hasExternal = mutations.some((m) => {
        if (isOwnNode(m.target)) return false;
        if (m.type === 'attributes') {
          const el = m.target;
          return Boolean(
            el.classList &&
            (el.classList.contains('react-tabs__tab-panel') || el.id === 'resources')
          );
        }
        if (m.addedNodes.length === 0 && m.removedNodes.length === 0) return false;
        return [...m.addedNodes, ...m.removedNodes].some((n) => !isOwnNode(n));
      });
      if (hasExternal) {
        scheduleScan(120);
      }
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'hidden', 'aria-selected'],
    });
  }

  function stopObserver() {
    if (observer) {
      observer.disconnect();
      observer = null;
    }
  }

  function scheduleScan(delay = 120) {
    if (!routeActive) return;
    if (scanTimer) clearTimeout(scanTimer);
    scanTimer = setTimeout(() => {
      scanTimer = null;
      if (!routeActive) return;
      syncVisibilityAndScan();
    }, delay);
  }

  function syncVisibilityAndScan() {
    const viewActive = isResourcesViewActive();
    if (!viewActive) {
      closePopover();
      if (uiHost) uiHost.hidden = true;
      return;
    }
    ensurePageStyles();
    ensureToolbar();
    uiHost.hidden = false;
    syncTheme();
    scanResources();
  }

  // ==================== 文件名、扩展名与关键词工具 ====================

  function stripIllegalChars(raw) {
    return String(raw || '')
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/[. ]+$/g, '');
  }

  function splitNameExt(filename) {
    const lastDot = filename.lastIndexOf('.');
    if (lastDot > 0 && lastDot < filename.length - 1) {
      const ext = filename.slice(lastDot);
      if (REAL_EXT_RE.test(ext)) {
        return { base: filename.slice(0, lastDot), ext };
      }
    }
    return { base: filename, ext: '' };
  }

  function sanitizeFilename(raw, fallback = 'resource_file') {
    let name = stripIllegalChars(raw);
    if (!name) name = fallback;
    if (WIN_RESERVED_RE.test(name)) {
      name = `_${name}`;
    }
    if (name.length > 180) {
      const { base, ext } = splitNameExt(name);
      name = base.slice(0, Math.max(1, 180 - ext.length)) + ext;
    }
    return name || fallback;
  }

  function sanitizeFolderName(raw, fallback = 'Resources') {
    let name = stripIllegalChars(raw);
    if (!name) name = fallback;
    if (WIN_RESERVED_RE.test(name)) {
      name = `_${name}`;
    }
    if (name.length > 80) {
      name = name.slice(0, 80).replace(/[. ]+$/g, '');
    }
    return name || fallback;
  }

  function getHeaderValue(headersText, headerName) {
    if (!headersText) return '';
    const target = headerName.toLowerCase();
    const lines = String(headersText).split(/\r?\n/);
    for (const line of lines) {
      const idx = line.indexOf(':');
      if (idx === -1) continue;
      if (line.slice(0, idx).trim().toLowerCase() === target) {
        return line.slice(idx + 1).trim();
      }
    }
    return '';
  }

  function parseContentDisposition(headersText) {
    const cd = getHeaderValue(headersText, 'content-disposition');
    if (!cd) return '';

    const starMatch = cd.match(/filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/i);
    if (starMatch) {
      try {
        return decodeURIComponent(starMatch[1].trim().replace(/^["']|["']$/g, ''));
      } catch {
        // 解析失败时继续尝试普通 filename
      }
    }

    const quotedMatch = cd.match(/filename\s*=\s*"([^"]+)"/i);
    if (quotedMatch) {
      return quotedMatch[1].trim();
    }

    const plainMatch = cd.match(/filename\s*=\s*([^;\s]+)/i);
    if (plainMatch) {
      return plainMatch[1].trim().replace(/^["']|["']$/g, '');
    }

    return '';
  }

  function extractExtFromUrl(urlStr) {
    try {
      const u = new URL(urlStr, location.href);
      const lastSeg = decodeURIComponent(u.pathname.split('/').pop() || '');
      return splitNameExt(lastSeg).ext;
    } catch {
      return '';
    }
  }

  function getMimeExt(contentType) {
    if (!contentType) return '';
    const mime = contentType.split(';')[0].trim().toLowerCase();
    return MIME_EXT_MAP[mime] || '';
  }

  function resolveFinalFilename(initialName, headersText, finalUrl) {
    const fromCd = sanitizeFilename(parseContentDisposition(headersText), '');
    const contentType = getHeaderValue(headersText, 'content-type');
    const safeInitial = sanitizeFilename(initialName, '');

    // 如果页面标题已经带真实扩展名，直接保留页面标题
    if (safeInitial && splitNameExt(safeInitial).ext) {
      return safeInitial;
    }

    // 如果页面标题为空或只是默认占位名，优先使用服务端文件名
    if (!safeInitial || safeInitial === 'resource_file') {
      if (fromCd) {
        const ext = splitNameExt(fromCd).ext || extractExtFromUrl(finalUrl) || getMimeExt(contentType);
        return sanitizeFilename(splitNameExt(fromCd).ext ? fromCd : fromCd + ext);
      }
      const urlSeg = (() => {
        try {
          return sanitizeFilename(decodeURIComponent(new URL(finalUrl, location.href).pathname.split('/').pop() || ''), '');
        } catch {
          return '';
        }
      })();
      if (urlSeg) {
        const ext = splitNameExt(urlSeg).ext || getMimeExt(contentType);
        return sanitizeFilename(splitNameExt(urlSeg).ext ? urlSeg : urlSeg + ext);
      }
      return sanitizeFilename(`resource_file${getMimeExt(contentType)}`);
    }

    // 页面标题可读但缺少扩展名（如 Lecture_12.2 或 SI 120 讲义），保留标题并补上真实扩展名
    const ext =
      (fromCd ? splitNameExt(fromCd).ext : '') ||
      extractExtFromUrl(finalUrl) ||
      getMimeExt(contentType);
    return sanitizeFilename(ext ? `${safeInitial}${ext}` : safeInitial);
  }

  function resolveUniqueFilename(dirKey, filename, usedMap) {
    if (!usedMap.has(dirKey)) {
      usedMap.set(dirKey, new Set());
    }
    const used = usedMap.get(dirKey);
    const lower = filename.toLowerCase();
    if (!used.has(lower)) {
      used.add(lower);
      return filename;
    }
    const { base, ext } = splitNameExt(filename);
    let seq = 2;
    while (seq < 10000) {
      const next = `${base} (${seq})${ext}`;
      if (!used.has(next.toLowerCase())) {
        used.add(next.toLowerCase());
        return next;
      }
      seq += 1;
    }
    return `${base} (${Date.now()})${ext}`;
  }

  function matchesKeywordQuery(item, query) {
    const tokens = String(query || '')
      .split(/[,，\s]+/)
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean);
    if (tokens.length === 0) return false;
    const haystack = `${item.filename} ${item.section}`.toLowerCase();
    return tokens.some((tok) => haystack.includes(tok));
  }

  // ==================== 资源链接与分组扫描 ====================

  function isCandidateResourceLink(anchor) {
    if (!anchor || anchor.hasAttribute('data-pzd-ui')) return false;
    if (anchor.closest('nav, header, footer, [role="navigation"], #top_bar, .navbar, [data-pzd-ui]')) {
      return false;
    }
    if (anchor.getClientRects().length === 0) return false;

    const rawHref = (anchor.getAttribute('href') || '').trim();
    if (!rawHref || rawHref.startsWith('#') || /^(?:javascript|mailto|tel):/i.test(rawHref)) {
      return false;
    }

    let url;
    try {
      url = new URL(rawHref, location.href);
    } catch {
      return false;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;

    const href = url.href;
    const path = url.pathname;

    if (url.origin === location.origin) {
      if (EXCLUDED_PATH_RE.test(path)) return false;
      if (!RESOURCE_URL_RE.test(href)) {
        const curPath = location.pathname.replace(/\/+$/, '');
        const linkPath = path.replace(/\/+$/, '');
        if (linkPath === curPath) return false;
        const courseBase = curPath.replace(/\/resources$/i, '');
        if (courseBase && (linkPath === courseBase || linkPath.startsWith(`${courseBase}/`))) {
          const text = (anchor.textContent || '').trim();
          if (!FILE_EXT_RE.test(href) && !FILE_EXT_RE.test(text)) return false;
        }
      }
    }

    if (RESOURCE_URL_RE.test(href)) return true;

    const inArea = Boolean(
      anchor.closest('#resources, .resource-section, [role="table"], table, [class*="resource"], [id*="resource"]')
    );
    if (!inArea) return false;

    const text = (anchor.textContent || '').trim();
    if (FILE_EXT_RE.test(href) || FILE_EXT_RE.test(text)) return true;
    if (anchor.classList.contains('resource_link') || anchor.id.startsWith('resourceLink_')) return true;

    return false;
  }

  function cleanNodeText(el) {
    if (!el) return '';
    const clone = el.cloneNode(true);
    clone.querySelectorAll('[data-pzd-ui]').forEach((n) => n.remove());
    return (clone.textContent || '').replace(/\s+/g, ' ').trim();
  }

  function isUsefulSectionLabel(text) {
    const clean = (text || '').replace(/\s+/g, ' ').trim();
    if (!clean || clean.length > 80) return false;
    if (GENERIC_HEADER_RE.test(clean)) return false;
    if (/^(?:全选|已选|已全选)/.test(clean)) return false;
    return true;
  }

  function extractInitialFilename(anchor, url) {
    const innerContent = anchor.querySelector('.render-html-content');
    const text = ((innerContent || anchor).textContent || '').replace(/\s+/g, ' ').trim();
    if (text) return sanitizeFilename(text);
    const dlAttr = (anchor.getAttribute('download') || '').trim();
    if (dlAttr) return sanitizeFilename(dlAttr);
    try {
      const seg = decodeURIComponent(new URL(url, location.href).pathname.split('/').pop() || '');
      if (seg && !/^[a-z0-9]{10,}$/i.test(seg)) return sanitizeFilename(seg);
    } catch {
      // 忽略异常
    }
    return 'resource_file';
  }

  function findPrecedingHeading(startEl) {
    let cur = startEl;
    for (let depth = 0; depth < 4 && cur; depth += 1) {
      let prev = cur.previousElementSibling;
      let steps = 0;
      while (prev && steps < 4) {
        if (!prev.hasAttribute('data-pzd-ui')) {
          if (/^H[1-5]$/.test(prev.tagName)) {
            const t = cleanNodeText(prev);
            if (isUsefulSectionLabel(t)) return { label: t, headerEl: prev };
          }
          const inner = prev.querySelector && prev.querySelector('h1, h2, h3, h4, h5, [class*="section_title"], [class*="header"]');
          if (inner) {
            const t = cleanNodeText(inner);
            if (isUsefulSectionLabel(t)) return { label: t, headerEl: inner };
          }
        }
        prev = prev.previousElementSibling;
        steps += 1;
      }
      cur = cur.parentElement;
    }
    return null;
  }

  function detectFallbackSection(anchor) {
    const table = anchor.closest('table');
    if (table) {
      const ths = Array.from(table.querySelectorAll('thead th, tr:first-child th'));
      for (const th of ths) {
        const t = cleanNodeText(th);
        if (isUsefulSectionLabel(t)) {
          return { key: table, label: t, headerEl: th };
        }
      }
      const found = findPrecedingHeading(table);
      if (found) return { key: table, label: found.label, headerEl: ths[0] || found.headerEl };
      return { key: table, label: 'Resources', headerEl: ths[0] || null };
    }
    const container = anchor.closest('[class*="resource_section"], section, ul, ol') || anchor.parentElement;
    const found = container ? findPrecedingHeading(container) : null;
    if (found) return { key: container, label: found.label, headerEl: found.headerEl };
    return { key: document.body, label: 'Resources', headerEl: null };
  }

  function mountCheckboxForAnchor(anchor, cb) {
    // 现代 Piazza 结构：作为 .title-student flex 容器首元素插入，保证与链接同行居中
    const titleFlex = anchor.closest('.title-student');
    if (titleFlex) {
      if (cb.parentNode !== titleFlex || titleFlex.firstChild !== cb) {
        titleFlex.insertBefore(cb, titleFlex.firstChild);
      }
      return;
    }
    if (anchor.parentNode && cb.nextSibling !== anchor) {
      anchor.parentNode.insertBefore(cb, anchor);
    }
  }

  function getRowElement(anchor) {
    return anchor.closest('[role="row"], tr, li, [class*="resource_item"], [class*="resource_row"]') || anchor.parentElement;
  }

  function getPaginatedButtons() {
    const root = document.getElementById('resources') || document;
    return Array.from(root.querySelectorAll('button[id^="seeAllResources_"]')).filter(
      (btn) => btn.getClientRects().length > 0 && !btn.disabled
    );
  }

  function scanResources() {
    const prevChecked = new Set();
    for (const it of items) {
      if (it.checkbox && it.checkbox.checked) {
        prevChecked.add(it.url);
      }
    }

    const entries = [];
    const modernRoot = document.getElementById('resources');
    const modernSections = modernRoot ? Array.from(modernRoot.querySelectorAll('.resource-section')) : [];

    if (modernSections.length > 0) {
      for (const secEl of modernSections) {
        const headingEl = secEl.querySelector('h2[id^="section_name_idx"], h2, h3');
        const label = headingEl ? cleanNodeText(headingEl) : 'Resources';
        const sortingLine = secEl.querySelector('.sorting-line');
        const anchors = Array.from(
          secEl.querySelectorAll('a[id^="resourceLink_"], a[href*="/class_profile/get_resource/"], a[href*="/redirect/s3"], [role="row"] a[href]')
        ).filter((a, idx, arr) => arr.indexOf(a) === idx && isCandidateResourceLink(a));

        for (const anchor of anchors) {
          entries.push({
            anchor,
            sectionKey: secEl,
            sectionLabel: label || 'Resources',
            headerEl: sortingLine || headingEl || null,
            isModern: Boolean(sortingLine),
          });
        }
      }
    } else {
      const anchors = Array.from(document.querySelectorAll('a[href]')).filter(isCandidateResourceLink);
      for (const anchor of anchors) {
        const sec = detectFallbackSection(anchor);
        entries.push({
          anchor,
          sectionKey: sec.key,
          sectionLabel: sec.label,
          headerEl: sec.headerEl,
          isModern: false,
        });
      }
    }

    const nextItems = [];
    const nextItemMap = new WeakMap();
    const sectionMap = new Map();

    for (const entry of entries) {
      const { anchor, sectionKey, sectionLabel, headerEl, isModern } = entry;
      const url = new URL(anchor.getAttribute('href'), location.href).href;
      const filename = extractInitialFilename(anchor, url);

      let item = itemMap.get(anchor);
      if (!item || !item.checkbox || !item.checkbox.isConnected) {
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.className = 'pzd-item-cb';
        cb.setAttribute('data-pzd-ui', '1');
        cb.setAttribute('aria-label', `选择 ${filename}`);
        if (prevChecked.has(url)) {
          cb.checked = true;
        }

        cb.addEventListener('click', (e) => {
          e.stopPropagation();
          const idx = items.indexOf(item);
          if (e.shiftKey && lastClickedIndex !== -1 && idx !== -1 && lastClickedIndex !== idx) {
            const start = Math.min(lastClickedIndex, idx);
            const end = Math.max(lastClickedIndex, idx);
            const targetState = cb.checked;
            for (let i = start; i <= end; i += 1) {
              items[i].checkbox.checked = targetState;
              updateRowHighlight(items[i]);
            }
          }
          if (idx !== -1) lastClickedIndex = idx;
          updateRowHighlight(item);
          syncSelectionUI();
        });

        cb.addEventListener('change', (e) => {
          e.stopPropagation();
          updateRowHighlight(item);
          syncSelectionUI();
        });

        anchor.setAttribute('data-pzd-bound', '1');
        item = {
          anchor,
          checkbox: cb,
          rowEl: getRowElement(anchor),
          url,
          filename,
          section: sectionLabel,
          sectionKey,
        };
      } else {
        item.url = url;
        item.filename = filename;
        item.section = sectionLabel;
        item.sectionKey = sectionKey;
        item.rowEl = getRowElement(anchor);
        item.checkbox.setAttribute('aria-label', `选择 ${filename}`);
      }

      mountCheckboxForAnchor(anchor, item.checkbox);
      updateRowHighlight(item);
      nextItems.push(item);
      nextItemMap.set(anchor, item);

      if (!sectionMap.has(sectionKey)) {
        sectionMap.set(sectionKey, {
          key: sectionKey,
          label: sectionLabel,
          headerEl,
          isModern,
          items: [],
          toggleEl: null,
          checkbox: null,
          textEl: null,
        });
      }
      sectionMap.get(sectionKey).items.push(item);
    }

    // 移除已不存在的旧复选框
    for (const oldItem of items) {
      if (!nextItemMap.has(oldItem.anchor) && oldItem.checkbox && oldItem.checkbox.isConnected) {
        if (oldItem.rowEl) oldItem.rowEl.removeAttribute('data-pzd-selected');
        oldItem.checkbox.remove();
      }
    }

    items = nextItems;
    itemMap = nextItemMap;

    // 清理失效或变空的分组全选控件
    for (const oldSec of sections) {
      const stillActive = sectionMap.has(oldSec.key) && sectionMap.get(oldSec.key).items.length > 0;
      if (!stillActive && oldSec.toggleEl && oldSec.toggleEl.isConnected) {
        oldSec.toggleEl.remove();
        if (oldSec.headerEl && oldSec.headerEl.classList) {
          oldSec.headerEl.classList.remove('pzd-sorting-line');
        }
      }
    }

    const nextSections = [];
    for (const sec of sectionMap.values()) {
      // 空分组（0 个文件）不挂全选框
      if (sec.items.length === 0) continue;

      const existing = sections.find((s) => s.key === sec.key && s.toggleEl && s.toggleEl.isConnected);
      if (existing) {
        sec.toggleEl = existing.toggleEl;
        sec.checkbox = existing.checkbox;
        sec.countEl = existing.countEl;
      } else if (sec.headerEl && sec.headerEl.isConnected) {
        sec.headerEl.querySelectorAll('.pzd-sec-toggle').forEach((n) => n.remove());
        if (sec.isModern) {
          sec.headerEl.classList.add('pzd-sorting-line');
        }

        const label = document.createElement('label');
        label.className = 'pzd-sec-toggle';
        label.setAttribute('data-pzd-ui', '1');
        label.addEventListener('click', (e) => e.stopPropagation());

        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.setAttribute('data-pzd-ui', '1');
        cb.setAttribute('aria-label', `全选 ${sec.label}`);
        cb.addEventListener('change', (e) => {
          e.stopPropagation();
          const checked = cb.checked;
          for (const it of sec.items) {
            it.checkbox.checked = checked;
            updateRowHighlight(it);
          }
          syncSelectionUI();
        });

        const text = document.createElement('span');
        text.textContent = '全选';

        const count = document.createElement('span');
        count.className = 'pzd-sec-count';
        count.textContent = String(sec.items.length);

        label.append(cb, text, count);
        sec.headerEl.appendChild(label);
        sec.toggleEl = label;
        sec.checkbox = cb;
        sec.countEl = count;
      }
      nextSections.push(sec);
    }

    sections = nextSections;
    syncSelectionUI();
  }

  function updateRowHighlight(item) {
    if (!item.rowEl) return;
    if (item.checkbox.checked) {
      item.rowEl.setAttribute('data-pzd-selected', 'true');
    } else {
      item.rowEl.removeAttribute('data-pzd-selected');
    }
  }

  function getSelectedItems() {
    return items.filter((it) => it.checkbox && it.checkbox.checked);
  }

  function syncSelectionUI() {
    for (const sec of sections) {
      if (!sec.checkbox) continue;
      const total = sec.items.length;
      const selected = sec.items.filter((it) => it.checkbox.checked).length;
      sec.checkbox.checked = total > 0 && selected === total;
      sec.checkbox.indeterminate = selected > 0 && selected < total;
      if (sec.countEl) {
        sec.countEl.textContent = selected > 0 && selected < total ? `${selected}/${total}` : String(total);
      }
    }

    if (!ui) return;
    const total = items.length;
    const selected = getSelectedItems().length;
    const busy = Boolean(activeJob);

    ui.countBadge.textContent = `${selected} / ${total}`;
    ui.countBadge.dataset.active = selected > 0 ? 'true' : 'false';
    ui.collapsedBadge.textContent = `${selected} / ${total}`;

    const disableDownload = selected === 0 || busy;
    for (const btn of [ui.btnSaveDir, ui.btnTrigger, ui.btnCopyLinks, ui.btnExportTxt]) {
      btn.setAttribute('aria-disabled', disableDownload ? 'true' : 'false');
    }
    ui.btnClear.setAttribute('aria-disabled', selected === 0 || busy ? 'true' : 'false');
    ui.btnAll.setAttribute('aria-disabled', total === 0 || busy ? 'true' : 'false');
    ui.btnInvert.setAttribute('aria-disabled', total === 0 || busy ? 'true' : 'false');

    ui.btnCancel.hidden = !busy;
    ui.btnCancel.setAttribute('aria-disabled', busy ? 'false' : 'true');

    const paginatedBtns = getPaginatedButtons();
    if (paginatedBtns.length > 0 && !busy) {
      ui.btnExpandPages.hidden = false;
      ui.btnExpandPages.textContent = `展开分页 (${paginatedBtns.length})`;
    } else {
      ui.btnExpandPages.hidden = true;
    }

    ui.btnRetry.hidden = busy || lastFailedItems.length === 0 || !lastFailedAction;
    if (!ui.btnRetry.hidden) {
      ui.btnRetry.textContent = `重试 (${lastFailedItems.length})`;
    }
    ui.btnDismissStatus.hidden = busy;
  }

  async function expandAllPaginatedSections() {
    const btns = getPaginatedButtons();
    if (!btns.length) {
      setStatus('当前没有被分页折叠的分组');
      return;
    }
    const count = btns.length;
    setStatus('正在展开分页...');
    for (const btn of btns) {
      btn.click();
    }
    await sleep(320);
    scanResources();
    const remain = getPaginatedButtons().length;
    if (remain === 0) {
      setStatus(`已展开 ${count} 个分页，共 ${items.length} 个文件`, 'ok', { autoHideMs: 4000 });
    } else {
      setStatus(`仍有 ${remain} 个分页待加载`, 'normal', { autoHideMs: 4000 });
    }
  }

  // ==================== 页面内样式（Light DOM） ====================

  function ensurePageStyles() {
    if (document.getElementById('pzd-page-style')) return;
    const style = document.createElement('style');
    style.id = 'pzd-page-style';
    style.setAttribute('data-pzd-ui', '1');
    style.textContent = `
      .pzd-item-cb {
        flex: 0 0 auto;
        inline-size: 15px;
        block-size: 15px;
        margin: 0;
        cursor: pointer;
        color-scheme: light;
        accent-color: #1365a8;
      }
      .pzd-sorting-line {
        display: flex !important;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
      }
      .pzd-sorting-line > :first-child {
        min-inline-size: 0;
        flex: 1 1 auto;
      }
      .pzd-sec-toggle {
        flex: 0 0 auto;
        display: inline-flex;
        align-items: center;
        gap: 6px;
        margin: 0 0 6px 0;
        padding: 3px 8px;
        border-radius: 6px;
        font-size: 12px;
        font-weight: 500;
        line-height: 1.3;
        font-variant-numeric: tabular-nums;
        cursor: pointer;
        user-select: none;
        color: inherit;
        opacity: 0.78;
        transition: background-color 140ms ease, opacity 140ms ease;
      }
      .pzd-sec-toggle:hover {
        opacity: 1;
        background-color: rgba(19, 101, 168, 0.08);
      }
      .pzd-sec-toggle input {
        inline-size: 14px;
        block-size: 14px;
        margin: 0;
        cursor: pointer;
        accent-color: #1365a8;
      }
      .pzd-sec-count {
        opacity: 0.65;
        font-variant-numeric: tabular-nums;
      }
      [data-pzd-selected="true"] {
        background-color: rgba(19, 101, 168, 0.09) !important;
      }
      [data-pzd-page-theme="dark"] .pzd-item-cb,
      [data-pzd-page-theme="dark"] .pzd-sec-toggle input {
        color-scheme: dark;
        accent-color: #3b8cd6;
      }
      [data-pzd-page-theme="dark"] .pzd-sec-toggle:hover {
        background-color: rgba(75, 147, 214, 0.16);
      }
      [data-pzd-page-theme="dark"] [data-pzd-selected="true"] {
        background-color: rgba(75, 147, 214, 0.16) !important;
      }
      @media (forced-colors: active) {
        [data-pzd-selected="true"] {
          outline: 2px solid Highlight;
          outline-offset: -2px;
        }
        .pzd-sec-toggle {
          outline: 1px solid ButtonBorder;
        }
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  // ==================== 主题与 Dark Reader 同步 ====================

  function parseRgb(colorStr) {
    const m = String(colorStr || '').match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
    if (!m) return null;
    const a = m[4] === undefined ? 1 : Number(m[4]);
    return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a };
  }

  function detectPageTheme() {
    for (const el of [document.body, document.documentElement]) {
      if (!el) continue;
      const bg = parseRgb(getComputedStyle(el).backgroundColor);
      if (bg && bg.a > 0.2) {
        const lum = 0.299 * bg.r + 0.587 * bg.g + 0.114 * bg.b;
        return lum < 128 ? 'dark' : 'light';
      }
    }
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }

  function syncTheme() {
    const theme = detectPageTheme();
    if (uiHost) {
      uiHost.setAttribute('data-theme', theme);
    }
    if (document.documentElement) {
      document.documentElement.setAttribute('data-pzd-page-theme', theme);
    }
  }

  function startThemeWatch() {
    if (!themeMediaQuery && window.matchMedia) {
      themeMediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
      if (typeof themeMediaQuery.addEventListener === 'function') {
        themeMediaQuery.addEventListener('change', syncTheme);
      }
    }
    if (!themeObserver && document.documentElement) {
      themeObserver = new MutationObserver(() => syncTheme());
      themeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-darkreader-scheme', 'data-darkreader-mode', 'class', 'style'],
      });
      if (document.body) {
        themeObserver.observe(document.body, {
          attributes: true,
          attributeFilter: ['class', 'style'],
        });
      }
    }
  }

  function stopThemeWatch() {
    if (themeMediaQuery && typeof themeMediaQuery.removeEventListener === 'function') {
      themeMediaQuery.removeEventListener('change', syncTheme);
      themeMediaQuery = null;
    }
    if (themeObserver) {
      themeObserver.disconnect();
      themeObserver = null;
    }
  }

  // ==================== Shadow DOM 悬浮工具栏（Operate 模式） ====================

  function createIcon(pathD, size = 15) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.8');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', pathD);
    svg.appendChild(path);
    return svg;
  }

  function makeBtn(label, title, cls = '') {
    const btn = document.createElement('button');
    btn.type = 'button';
    if (label) btn.textContent = label;
    if (title) btn.title = title;
    if (cls) btn.className = cls;
    return btn;
  }

  function makeSeparator() {
    const sep = document.createElement('span');
    sep.className = 'pzd-sep';
    sep.setAttribute('role', 'separator');
    sep.setAttribute('aria-orientation', 'vertical');
    return sep;
  }

  function makeSwitchRow(labelText, initialChecked, title, onToggle) {
    const row = document.createElement('div');
    row.className = 'pzd-pop-row';

    const lbl = document.createElement('span');
    lbl.className = 'pzd-pop-label';
    lbl.textContent = labelText;

    const sw = document.createElement('button');
    sw.type = 'button';
    sw.className = 'pzd-switch';
    sw.setAttribute('role', 'switch');
    sw.setAttribute('aria-checked', String(Boolean(initialChecked)));
    sw.setAttribute('aria-label', labelText);
    sw.title = title;

    const thumb = document.createElement('span');
    thumb.className = 'pzd-switch-thumb';
    sw.appendChild(thumb);

    sw.addEventListener('click', () => {
      const next = sw.getAttribute('aria-checked') !== 'true';
      sw.setAttribute('aria-checked', String(next));
      onToggle(next);
    });

    row.append(lbl, sw);
    return { row, sw };
  }

  function ensureToolbar() {
    if (uiHost && uiHost.isConnected) {
      return;
    }

    uiHost = document.createElement('div');
    uiHost.id = 'pzd-toolbar-host';
    uiHost.setAttribute('data-pzd-ui', '1');
    shadow = uiHost.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = `
      :host {
        all: initial;
        position: fixed;
        inset-block-end: 20px;
        inset-inline-end: 24px;
        z-index: 2147483640;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
        font-size: 13px;
        line-height: 1.4;
        color-scheme: light dark;

        --bg-light: #ffffff;
        --bg-dark: #1c2026;
        --surface-light: #f4f6f8;
        --surface-dark: #252b33;
        --hover-light: #e9eef3;
        --hover-dark: #2f3640;
        --border-light: #d5dde5;
        --border-dark: #343d49;
        --text-light: #1c2430;
        --text-dark: #e6edf3;
        --muted-light: #5a6675;
        --muted-dark: #8b949e;
        --accent-light: #1365a8;
        --accent-dark: #1e6fb8;
        --accent-hover-light: #0e528a;
        --accent-hover-dark: #287dca;
        --accent-tint-light: #eaf2fa;
        --accent-tint-dark: rgba(59, 140, 214, 0.2);
        --danger-light: #c62828;
        --danger-dark: #f07178;
        --ok-light: #1b7f46;
        --ok-dark: #4ec981;
        --shadow-light: 0 4px 16px rgba(15, 23, 42, 0.10);
        --shadow-dark: 0 6px 20px rgba(0, 0, 0, 0.38);

        --bg: var(--bg-light);
        --surface: var(--surface-light);
        --hover: var(--hover-light);
        --border: var(--border-light);
        --text: var(--text-light);
        --muted: var(--muted-light);
        --accent: var(--accent-light);
        --accent-hover: var(--accent-hover-light);
        --accent-tint: var(--accent-tint-light);
        --danger: var(--danger-light);
        --ok: var(--ok-light);
        --shadow: var(--shadow-light);
      }

      @media (prefers-color-scheme: dark) {
        :host {
          --bg: var(--bg-dark);
          --surface: var(--surface-dark);
          --hover: var(--hover-dark);
          --border: var(--border-dark);
          --text: var(--text-dark);
          --muted: var(--muted-dark);
          --accent: var(--accent-dark);
          --accent-hover: var(--accent-hover-dark);
          --accent-tint: var(--accent-tint-dark);
          --danger: var(--danger-dark);
          --ok: var(--ok-dark);
          --shadow: var(--shadow-dark);
        }
      }

      @supports (color: light-dark(white, black)) {
        :host {
          --bg: light-dark(var(--bg-light), var(--bg-dark));
          --surface: light-dark(var(--surface-light), var(--surface-dark));
          --hover: light-dark(var(--hover-light), var(--hover-dark));
          --border: light-dark(var(--border-light), var(--border-dark));
          --text: light-dark(var(--text-light), var(--text-dark));
          --muted: light-dark(var(--muted-light), var(--muted-dark));
          --accent: light-dark(var(--accent-light), var(--accent-dark));
          --accent-hover: light-dark(var(--accent-hover-light), var(--accent-hover-dark));
          --accent-tint: light-dark(var(--accent-tint-light), var(--accent-tint-dark));
          --danger: light-dark(var(--danger-light), var(--danger-dark));
          --ok: light-dark(var(--ok-light), var(--ok-dark));
          --shadow: light-dark(var(--shadow-light), var(--shadow-dark));
        }
      }

      :host([data-theme="dark"]) {
        color-scheme: dark;
      }
      :host([data-theme="light"]) {
        color-scheme: light;
      }
      :host([hidden]) {
        display: none;
      }

      * {
        box-sizing: border-box;
      }

      .pzd-shell {
        display: flex;
        flex-direction: column;
        align-items: flex-end;
        gap: 8px;
        max-inline-size: calc(100vw - 24px);
        color: var(--text);
        accent-color: var(--accent);
      }

      /* Popover 打开时暂时隐去状态卡片，防止半截遮挡露出孤立关闭按钮 */
      .pzd-shell[data-popover-open="true"] .pzd-status-card {
        visibility: hidden;
        pointer-events: none;
      }

      /* 状态栏与进度条（位于 role="toolbar" 之外） */
      .pzd-status-card {
        display: flex;
        flex-direction: column;
        gap: 6px;
        min-inline-size: 260px;
        max-inline-size: min(560px, calc(100vw - 32px));
        padding: 8px 10px 8px 12px;
        border: 1px solid var(--border);
        border-radius: 10px;
        background: var(--bg);
        color: var(--text);
        font-size: 12px;
        box-shadow: var(--shadow);
      }
      .pzd-status-card[data-empty="true"] {
        display: none;
      }

      .pzd-status-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
      }

      .pzd-status {
        margin: 0;
        flex: 1 1 auto;
        min-inline-size: 0;
        word-break: break-word;
      }
      .pzd-status[data-tone="error"] {
        color: var(--danger);
      }
      .pzd-status[data-tone="ok"] {
        color: var(--ok);
      }

      .pzd-status-actions {
        flex: 0 0 auto;
        display: inline-flex;
        align-items: center;
        gap: 4px;
      }

      .pzd-progress {
        inline-size: 100%;
        block-size: 3px;
        border-radius: 999px;
        overflow: hidden;
        background: var(--surface);
      }
      .pzd-progress[hidden] {
        display: none;
      }
      .pzd-progress-bar {
        block-size: 100%;
        inline-size: 0%;
        background: var(--accent);
      }

      .pzd-errors {
        font-size: 12px;
        color: var(--danger);
      }
      .pzd-errors[hidden] {
        display: none;
      }
      .pzd-errors summary {
        cursor: pointer;
        user-select: none;
      }
      .pzd-errors ul {
        margin: 4px 0 0;
        padding-inline-start: 16px;
        max-block-size: 112px;
        overflow-y: auto;
        color: var(--text);
      }

      /* 悬浮主工具栏 */
      .pzd-bar {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 4px;
        padding: 6px;
        border: 1px solid var(--border);
        border-radius: 10px;
        background: var(--bg);
        box-shadow: var(--shadow);
      }
      .pzd-bar[hidden] {
        display: none;
      }

      .pzd-group {
        display: inline-flex;
        align-items: center;
        gap: 3px;
      }

      .pzd-sep {
        display: inline-block;
        inline-size: 0;
        block-size: 18px;
        border-inline-start: 1px solid var(--border);
        margin-inline: 4px;
      }

      .pzd-count {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        min-inline-size: 52px;
        min-block-size: 30px;
        padding: 0 9px;
        border-radius: 7px;
        background: var(--surface);
        color: var(--muted);
        font-size: 12px;
        font-weight: 600;
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
      }
      .pzd-count[data-active="true"] {
        background: var(--accent-tint);
        color: var(--accent);
      }

      button {
        appearance: none;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 5px;
        min-inline-size: 30px;
        min-block-size: 30px;
        padding: 0 10px;
        border: 1px solid transparent;
        border-radius: 7px;
        background: transparent;
        color: var(--text);
        font: inherit;
        font-size: 12px;
        font-weight: 500;
        white-space: nowrap;
        cursor: pointer;
      }

      button.pzd-btn-primary {
        background: var(--accent);
        color: #ffffff;
      }
      button.pzd-btn-secondary {
        background: var(--surface);
        border-color: var(--border);
      }
      button.pzd-btn-tint {
        background: var(--accent-tint);
        color: var(--accent);
      }
      button.pzd-btn-danger {
        border-color: var(--danger);
        color: var(--danger);
      }
      button.pzd-icon-only {
        padding: 0 7px;
        color: var(--muted);
      }
      button.pzd-mini-btn {
        min-inline-size: 24px;
        min-block-size: 24px;
        padding: 0 6px;
        font-size: 12px;
        color: var(--muted);
      }

      button[aria-disabled="true"] {
        opacity: 0.42;
        cursor: not-allowed;
      }
      button[hidden] {
        display: none;
      }

      button:focus-visible,
      input:focus-visible {
        outline: 2px solid var(--accent);
        outline-offset: 2px;
      }

      @media (hover: hover) {
        button:not([aria-disabled="true"]):hover {
          background: var(--hover);
          color: var(--text);
        }
        button.pzd-btn-primary:not([aria-disabled="true"]):hover {
          background: var(--accent-hover);
          color: #ffffff;
        }
        button.pzd-btn-secondary:not([aria-disabled="true"]):hover {
          background: var(--hover);
          border-color: var(--muted);
        }
        button.pzd-btn-tint:not([aria-disabled="true"]):hover {
          background: var(--accent-tint);
          border-color: var(--accent);
          color: var(--accent);
        }
        button.pzd-btn-danger:not([aria-disabled="true"]):hover {
          background: var(--surface);
          color: var(--danger);
        }
      }

      button:not([aria-disabled="true"]):active {
        transform: translateY(0.5px);
      }

      @media (prefers-reduced-motion: no-preference) {
        button,
        .pzd-switch,
        .pzd-switch-thumb,
        .pzd-progress-bar {
          transition: background-color 140ms ease-out, border-color 140ms ease-out, color 140ms ease-out, transform 140ms ease-out, inline-size 180ms ease-out;
        }
      }

      @media (pointer: coarse) {
        button {
          min-inline-size: 36px;
          min-block-size: 36px;
        }
      }

      /* 收起态胶囊 */
      .pzd-fab {
        display: inline-flex;
        align-items: center;
        gap: 8px;
        min-block-size: 36px;
        padding: 0 12px;
        border: 1px solid var(--border);
        border-radius: 999px;
        background: var(--bg);
        color: var(--text);
        box-shadow: var(--shadow);
      }
      .pzd-fab[hidden] {
        display: none;
      }
      .pzd-fab-count {
        font-size: 12px;
        font-weight: 600;
        color: var(--accent);
        font-variant-numeric: tabular-nums;
      }

      /* Popover 设置与筛选面板 */
      #pzd-settings-popover {
        inset: auto;
        margin: 0;
        padding: 12px;
        inline-size: 292px;
        border: 1px solid var(--border);
        border-radius: 10px;
        background: var(--bg);
        color: var(--text);
        box-shadow: var(--shadow);
      }

      #pzd-settings-popover[popover] {
        inset-block-end: 72px;
        inset-inline-end: 24px;
      }

      @supports not (inset-inline-end: 24px) {
        #pzd-settings-popover {
          position: fixed;
          inset: auto;
          bottom: 72px;
          right: 24px;
        }
      }

      #pzd-settings-popover:not(:popover-open):not(.\:popover-open):not([data-open="true"]) {
        display: none;
      }

      .pzd-pop-body {
        display: flex;
        flex-direction: column;
        gap: 10px;
      }

      .pzd-pop-section-label {
        font-size: 11px;
        font-weight: 600;
        color: var(--muted);
        margin: 0 0 4px 0;
      }

      .pzd-filter-row {
        display: flex;
        align-items: center;
        gap: 6px;
      }
      .pzd-filter-input {
        flex: 1 1 auto;
        min-inline-size: 0;
        block-size: 30px;
        padding: 0 8px;
        border: 1px solid var(--border);
        border-radius: 7px;
        background: var(--surface);
        color: var(--text);
        font: inherit;
        font-size: 12px;
      }

      .pzd-pop-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
      }
      .pzd-pop-label {
        font-size: 12px;
        color: var(--text);
      }

      /* Pill Switch */
      .pzd-switch {
        position: relative;
        flex: 0 0 auto;
        inline-size: 34px;
        min-inline-size: 34px;
        block-size: 20px;
        min-block-size: 20px;
        padding: 0;
        border-radius: 999px;
        border: 1px solid var(--border);
        background: var(--surface);
      }
      .pzd-switch[aria-checked="true"] {
        background: var(--accent);
        border-color: var(--accent);
      }
      .pzd-switch-thumb {
        position: absolute;
        inset-block-start: 2px;
        inset-inline-start: 2px;
        inline-size: 14px;
        block-size: 14px;
        border-radius: 999px;
        background: #ffffff;
        box-shadow: 0 1px 2px rgba(0, 0, 0, 0.22);
      }
      .pzd-switch[aria-checked="true"] .pzd-switch-thumb {
        transform: translateX(14px);
      }

      /* 分段选择器 */
      .pzd-seg {
        display: flex;
        gap: 2px;
        padding: 2px;
        border-radius: 7px;
        background: var(--surface);
        border: 1px solid var(--border);
      }
      .pzd-seg button {
        flex: 1 1 0;
        min-inline-size: 0;
        min-block-size: 24px;
        padding: 0 6px;
        border-radius: 5px;
        font-size: 11px;
        color: var(--muted);
      }
      .pzd-seg button[aria-pressed="true"] {
        background: var(--bg);
        color: var(--text);
        border-color: var(--border);
        font-weight: 600;
      }

      .pzd-pop-divider {
        border: 0;
        border-block-start: 1px solid var(--border);
        margin: 0;
      }

      .pzd-pop-footer {
        display: flex;
        gap: 6px;
      }
      .pzd-pop-footer button {
        flex: 1 1 0;
      }

      @media (forced-colors: active) {
        .pzd-bar,
        .pzd-status-card,
        #pzd-settings-popover,
        .pzd-fab,
        button.pzd-btn-secondary {
          border-color: ButtonBorder;
        }
        .pzd-sep {
          border-inline-start-color: ButtonText;
        }
        .pzd-seg button[aria-pressed="true"],
        .pzd-switch[aria-checked="true"] {
          outline: 2px solid Highlight;
          outline-offset: -1px;
        }
      }
    `;

    const shell = document.createElement('div');
    shell.className = 'pzd-shell';

    // 状态条在 toolbar 外，确保读屏和视觉反馈都独立稳定
    const statusCard = document.createElement('div');
    statusCard.className = 'pzd-status-card';
    statusCard.dataset.empty = 'true';

    const statusHead = document.createElement('div');
    statusHead.className = 'pzd-status-head';

    const statusText = document.createElement('p');
    statusText.className = 'pzd-status';
    statusText.setAttribute('role', 'status');
    statusText.setAttribute('aria-live', 'polite');

    const statusActions = document.createElement('div');
    statusActions.className = 'pzd-status-actions';

    const btnRetry = makeBtn('重试', '', 'pzd-btn-secondary pzd-mini-btn');
    btnRetry.hidden = true;

    const btnDismissStatus = makeBtn('', '关闭提示', 'pzd-mini-btn');
    btnDismissStatus.setAttribute('aria-label', '关闭提示');
    btnDismissStatus.appendChild(createIcon('M18 6L6 18M6 6l12 12', 13));

    statusActions.append(btnRetry, btnDismissStatus);
    statusHead.append(statusText, statusActions);

    const progressWrap = document.createElement('div');
    progressWrap.className = 'pzd-progress';
    progressWrap.hidden = true;
    const progressBar = document.createElement('div');
    progressBar.className = 'pzd-progress-bar';
    progressWrap.appendChild(progressBar);

    const errorDetails = document.createElement('details');
    errorDetails.className = 'pzd-errors';
    errorDetails.hidden = true;
    const errorSummary = document.createElement('summary');
    const errorList = document.createElement('ul');
    errorDetails.append(errorSummary, errorList);

    statusCard.append(statusHead, progressWrap, errorDetails);

    // 主工具栏
    const bar = document.createElement('div');
    bar.className = 'pzd-bar';
    bar.setAttribute('role', 'toolbar');
    bar.setAttribute('focusgroup', 'toolbar wrap');
    bar.setAttribute('aria-label', 'Piazza 资源批量下载工具栏');

    const groupSelect = document.createElement('div');
    groupSelect.className = 'pzd-group';
    groupSelect.setAttribute('role', 'group');
    groupSelect.setAttribute('aria-label', '选择');

    const countBadge = document.createElement('span');
    countBadge.className = 'pzd-count';
    countBadge.dataset.active = 'false';
    countBadge.textContent = '0 / 0';

    const btnAll = makeBtn('全选', '');
    const btnInvert = makeBtn('反选', '');
    const btnClear = makeBtn('清空', '');
    const btnExpandPages = makeBtn('展开分页', '展开被分页折叠的分组', 'pzd-btn-tint');
    btnExpandPages.hidden = true;

    groupSelect.append(countBadge, btnAll, btnInvert, btnClear, btnExpandPages);

    const sep1 = makeSeparator();

    const groupActions = document.createElement('div');
    groupActions.className = 'pzd-group';
    groupActions.setAttribute('role', 'group');
    groupActions.setAttribute('aria-label', '下载操作');

    const btnSaveDir = makeBtn('保存到目录', '选择本地目录直接写入，不走浏览器下载队列', 'pzd-btn-primary');
    btnSaveDir.prepend(createIcon('M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z', 14));

    const btnTrigger = makeBtn('触发下载', '按间隔逐个触发下载，便于 IDM 浏览器扩展带 Cookie 接管', 'pzd-btn-secondary');
    btnTrigger.prepend(createIcon('M12 3v12m0 0l-4-4m4 4l4-4M4 19h16', 14));

    const btnCopyLinks = makeBtn('复制直链', '解析跳转后的直链并复制到剪贴板');
    btnCopyLinks.prepend(createIcon('M10 13a5 5 0 0 0 7.07 0l2.83-2.83a5 5 0 0 0-7.07-7.07L11 4m3 7a5 5 0 0 0-7.07 0L4.1 13.83a5 5 0 0 0 7.07 7.07L13 20', 14));

    const btnCancel = makeBtn('取消', '', 'pzd-btn-danger');
    btnCancel.hidden = true;

    groupActions.append(btnSaveDir, btnTrigger, btnCopyLinks, btnCancel);

    const sep2 = makeSeparator();

    const groupUtils = document.createElement('div');
    groupUtils.className = 'pzd-group';
    groupUtils.setAttribute('role', 'group');
    groupUtils.setAttribute('aria-label', '设置与收起');

    const btnMore = makeBtn('', '筛选与设置', 'pzd-icon-only');
    btnMore.setAttribute('aria-label', '筛选与设置');
    btnMore.setAttribute('aria-haspopup', 'menu');
    btnMore.setAttribute('aria-expanded', 'false');
    btnMore.appendChild(createIcon('M4 7h9m4 0h3M15 5v4M4 12h3m4 0h9M9 10v4M4 17h11m4 0h1M17 15v4', 15));

    const btnCollapse = makeBtn('', '收起工具栏', 'pzd-icon-only');
    btnCollapse.setAttribute('aria-label', '收起工具栏');
    btnCollapse.setAttribute('aria-pressed', String(Boolean(config.collapsed)));
    btnCollapse.appendChild(createIcon('M6 9l6 6 6-6', 15));

    groupUtils.append(btnMore, btnCollapse);
    bar.append(groupSelect, sep1, groupActions, sep2, groupUtils);

    // 收起态胶囊
    const fab = document.createElement('button');
    fab.type = 'button';
    fab.className = 'pzd-fab';
    fab.setAttribute('aria-label', '展开 Piazza 批量下载工具栏');
    fab.appendChild(createIcon('M12 3v12m0 0l-4-4m4 4l4-4M4 19h16', 14));
    const fabLabel = document.createElement('span');
    fabLabel.textContent = '批量下载';
    const collapsedBadge = document.createElement('span');
    collapsedBadge.className = 'pzd-fab-count';
    collapsedBadge.textContent = '0 / 0';
    fab.append(fabLabel, collapsedBadge);

    // 设置与关键词快选 Popover
    const popover = document.createElement('div');
    popover.id = 'pzd-settings-popover';
    const hasNativePopover = Object.hasOwn(HTMLElement.prototype, 'popover');
    if (hasNativePopover) {
      popover.setAttribute('popover', 'auto');
      btnMore.setAttribute('popovertarget', 'pzd-settings-popover');
    }

    const popBody = document.createElement('div');
    popBody.className = 'pzd-pop-body';

    // 关键词 / 后缀快选
    const filterBlock = document.createElement('div');
    const filterLabel = document.createElement('p');
    filterLabel.className = 'pzd-pop-section-label';
    filterLabel.textContent = '关键词筛选';
    const filterRow = document.createElement('div');
    filterRow.className = 'pzd-filter-row';
    const filterInput = document.createElement('input');
    filterInput.type = 'text';
    filterInput.className = 'pzd-filter-input';
    filterInput.placeholder = 'pdf, zip, quiz';
    filterInput.setAttribute('aria-label', '关键词筛选');
    const btnFilterMatch = makeBtn('勾选匹配', '', 'pzd-btn-secondary');
    filterRow.append(filterInput, btnFilterMatch);
    filterBlock.append(filterLabel, filterRow);

    const div1 = document.createElement('hr');
    div1.className = 'pzd-pop-divider';

    // 两个开关
    const swGroup = makeSwitchRow('按分组建子目录', config.groupBySection, '保存到目录时按页面分组建立子文件夹', (next) => {
      saveConfig({ groupBySection: next });
    });

    const swSkip = makeSwitchRow('跳过已有同名文件', config.skipExisting, '本地目录已存在同名非空文件时跳过', (next) => {
      saveConfig({ skipExisting: next });
    });

    // 触发方式分段选择
    const modeBlock = document.createElement('div');
    const modeLabel = document.createElement('p');
    modeLabel.className = 'pzd-pop-section-label';
    modeLabel.textContent = '触发下载方式';
    const modeSeg = document.createElement('div');
    modeSeg.className = 'pzd-seg';
    modeSeg.setAttribute('role', 'group');
    modeSeg.setAttribute('aria-label', '触发下载方式');

    const modeNativeBtn = makeBtn('浏览器原链接', '方便 IDM 浏览器扩展接管');
    const modeGmBtn = makeBtn('油猴托管下载', '由 Tampermonkey 托管下载，PDF 不会弹成预览页');
    const syncModeBtns = () => {
      modeNativeBtn.setAttribute('aria-pressed', String(config.triggerMode !== 'gm'));
      modeGmBtn.setAttribute('aria-pressed', String(config.triggerMode === 'gm'));
    };
    syncModeBtns();
    modeNativeBtn.addEventListener('click', () => {
      saveConfig({ triggerMode: 'native' });
      syncModeBtns();
    });
    modeGmBtn.addEventListener('click', () => {
      saveConfig({ triggerMode: 'gm' });
      syncModeBtns();
    });
    modeSeg.append(modeNativeBtn, modeGmBtn);
    modeBlock.append(modeLabel, modeSeg);

    // 触发间隔分段选择
    const delayBlock = document.createElement('div');
    const delayLabel = document.createElement('p');
    delayLabel.className = 'pzd-pop-section-label';
    delayLabel.textContent = '触发间隔';
    const delaySeg = document.createElement('div');
    delaySeg.className = 'pzd-seg';
    delaySeg.setAttribute('role', 'group');
    delaySeg.setAttribute('aria-label', '触发间隔');

    const delayBtns = [];
    for (const opt of [
      { ms: 300, text: '300ms' },
      { ms: 600, text: '600ms' },
      { ms: 1000, text: '1s' },
      { ms: 1500, text: '1.5s' },
    ]) {
      const b = makeBtn(opt.text, '');
      b.dataset.ms = String(opt.ms);
      b.addEventListener('click', () => {
        saveConfig({ triggerDelayMs: opt.ms });
        delayBtns.forEach((db) => db.setAttribute('aria-pressed', String(Number(db.dataset.ms) === opt.ms)));
      });
      delayBtns.push(b);
      delaySeg.appendChild(b);
    }
    delayBtns.forEach((db) => db.setAttribute('aria-pressed', String(Number(db.dataset.ms) === (config.triggerDelayMs || 600))));
    delayBlock.append(delayLabel, delaySeg);

    const div2 = document.createElement('hr');
    div2.className = 'pzd-pop-divider';

    const popFooter = document.createElement('div');
    popFooter.className = 'pzd-pop-footer';
    const btnExportTxt = makeBtn('导出直链 (.txt)', '导出 txt 供 IDM 批量导入', 'pzd-btn-secondary');
    const btnRescan = makeBtn('重新扫描', '', 'pzd-btn-secondary');
    popFooter.append(btnExportTxt, btnRescan);

    popBody.append(filterBlock, div1, swGroup.row, swSkip.row, modeBlock, delayBlock, div2, popFooter);
    popover.appendChild(popBody);

    shell.append(statusCard, bar, fab, popover);
    shadow.append(style, shell);
    document.documentElement.appendChild(uiHost);

    ui = {
      shell,
      statusCard,
      statusText,
      btnRetry,
      btnDismissStatus,
      progressWrap,
      progressBar,
      errorDetails,
      errorSummary,
      errorList,
      bar,
      fab,
      collapsedBadge,
      countBadge,
      btnAll,
      btnInvert,
      btnClear,
      btnExpandPages,
      btnSaveDir,
      btnTrigger,
      btnCopyLinks,
      btnCancel,
      btnMore,
      btnCollapse,
      popover,
      filterInput,
      btnFilterMatch,
      btnExportTxt,
      btnRescan,
    };

    applyCollapsedState(Boolean(config.collapsed));

    // 事件绑定
    btnAll.addEventListener('click', () => {
      if (btnAll.getAttribute('aria-disabled') === 'true') return;
      for (const it of items) {
        it.checkbox.checked = true;
        updateRowHighlight(it);
      }
      syncSelectionUI();
    });

    btnInvert.addEventListener('click', () => {
      if (btnInvert.getAttribute('aria-disabled') === 'true') return;
      for (const it of items) {
        it.checkbox.checked = !it.checkbox.checked;
        updateRowHighlight(it);
      }
      syncSelectionUI();
    });

    btnClear.addEventListener('click', () => {
      if (btnClear.getAttribute('aria-disabled') === 'true') return;
      for (const it of items) {
        it.checkbox.checked = false;
        updateRowHighlight(it);
      }
      lastClickedIndex = -1;
      syncSelectionUI();
      clearStatus();
    });

    btnExpandPages.addEventListener('click', () => {
      expandAllPaginatedSections();
    });

    btnSaveDir.addEventListener('click', () => {
      if (btnSaveDir.getAttribute('aria-disabled') === 'true') return;
      downloadToDirectory();
    });

    btnTrigger.addEventListener('click', () => {
      if (btnTrigger.getAttribute('aria-disabled') === 'true') return;
      triggerDownloads();
    });

    btnCopyLinks.addEventListener('click', () => {
      if (btnCopyLinks.getAttribute('aria-disabled') === 'true') return;
      resolveAndExportLinks('copy');
    });

    btnExportTxt.addEventListener('click', () => {
      if (btnExportTxt.getAttribute('aria-disabled') === 'true') return;
      closePopover();
      resolveAndExportLinks('txt');
    });

    btnRescan.addEventListener('click', () => {
      closePopover();
      scanResources();
      const paged = getPaginatedButtons().length;
      setStatus(paged > 0 ? `共 ${items.length} 个文件，${paged} 个分组有分页` : `共 ${items.length} 个文件`, 'normal', { autoHideMs: 4000 });
    });

    const applyFilter = () => {
      const q = filterInput.value.trim();
      if (!q) {
        filterInput.focus();
        return;
      }
      let matched = 0;
      for (const it of items) {
        if (matchesKeywordQuery(it, q)) {
          it.checkbox.checked = true;
          updateRowHighlight(it);
          matched += 1;
        }
      }
      syncSelectionUI();
      setStatus(matched > 0 ? `已勾选 ${matched} 个匹配项` : '无匹配项', 'normal', { autoHideMs: 4000 });
    };
    btnFilterMatch.addEventListener('click', applyFilter);
    filterInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        applyFilter();
      }
    });

    btnRetry.addEventListener('click', () => {
      if (activeJob || !lastFailedItems.length || !lastFailedAction) return;
      const retryList = [...lastFailedItems];
      if (lastFailedAction === 'dir') {
        downloadToDirectory(retryList, lastDirHandle);
      } else {
        triggerDownloads(retryList);
      }
    });

    btnDismissStatus.addEventListener('click', () => {
      clearStatus();
    });

    btnCancel.addEventListener('click', () => {
      if (!activeJob) return;
      activeJob.cancelled = true;
      for (const abortFn of activeJob.aborters) {
        try {
          abortFn();
        } catch {
          // 忽略已结束请求的 abort 异常
        }
      }
      setStatus('正在取消...');
    });

    btnCollapse.addEventListener('click', () => {
      saveConfig({ collapsed: true });
      applyCollapsedState(true);
      closePopover();
    });

    fab.addEventListener('click', () => {
      saveConfig({ collapsed: false });
      applyCollapsedState(false);
    });

    // Popover 状态同步（右缘对齐工具栏，避免压住状态条或边框贴死）
    if (hasNativePopover) {
      popover.addEventListener('toggle', ({ newState }) => {
        const isOpen = newState === 'open';
        btnMore.setAttribute('aria-expanded', String(isOpen));
        shell.dataset.popoverOpen = String(isOpen);
        if (isOpen) {
          positionPopoverAboveBar(bar, popover);
        }
      });
    } else {
      btnMore.addEventListener('click', (e) => {
        e.stopPropagation();
        const isOpen = popover.dataset.open === 'true';
        if (isOpen) {
          closePopover();
        } else {
          popover.dataset.open = 'true';
          btnMore.setAttribute('aria-expanded', 'true');
          shell.dataset.popoverOpen = 'true';
          positionPopoverAboveBar(bar, popover);
        }
      });
      document.addEventListener('click', (e) => {
        if (popover.dataset.open === 'true' && !e.composedPath().includes(popover) && !e.composedPath().includes(btnMore)) {
          closePopover();
        }
      });
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && popover.dataset.open === 'true') {
          closePopover();
          btnMore.focus();
        }
      });
    }

    // 仅在不支持原生 focusgroup 时安装 roving tabindex
    if (!('focusGroup' in HTMLElement.prototype)) {
      installRovingTabindex(bar);
    }

    syncSelectionUI();
  }

  function closePopover() {
    if (!ui) return;
    if (Object.hasOwn(HTMLElement.prototype, 'popover') && ui.popover.matches(':popover-open')) {
      ui.popover.hidePopover();
    } else {
      delete ui.popover.dataset.open;
      ui.btnMore.setAttribute('aria-expanded', 'false');
    }
    if (ui.shell) {
      ui.shell.dataset.popoverOpen = 'false';
    }
  }

  function positionPopoverAboveBar(bar, popover) {
    const b = bar.getBoundingClientRect();
    const gap = 10;
    popover.style.position = 'fixed';
    popover.style.insetBlockStart = 'auto';
    popover.style.insetInlineStart = 'auto';
    popover.style.insetBlockEnd = `${Math.max(12, Math.round(window.innerHeight - b.top + gap))}px`;
    popover.style.insetInlineEnd = `${Math.max(12, Math.round(window.innerWidth - b.right))}px`;
  }

  function installRovingTabindex(bar) {
    const getControls = () => Array.from(bar.querySelectorAll('button:not([hidden])'));
    getControls().forEach((b, i) => {
      b.tabIndex = i === 0 ? 0 : -1;
    });

    bar.addEventListener('focusin', ({ target }) => {
      const list = getControls();
      if (!list.includes(target)) return;
      list.forEach((b) => {
        b.tabIndex = b === target ? 0 : -1;
      });
    });

    bar.addEventListener('keydown', (e) => {
      const list = getControls();
      if (!list.length) return;
      const idx = list.indexOf(shadow.activeElement);
      if (idx === -1) return;

      const rtl = getComputedStyle(bar).direction === 'rtl';
      const steps = {
        ArrowRight: rtl ? -1 : 1,
        ArrowLeft: rtl ? 1 : -1,
      };

      let nextIdx = -1;
      if (e.key in steps) {
        nextIdx = (idx + steps[e.key] + list.length) % list.length;
      } else if (e.key === 'Home') {
        nextIdx = 0;
      } else if (e.key === 'End') {
        nextIdx = list.length - 1;
      } else {
        return;
      }

      e.preventDefault();
      list[nextIdx].focus();
    });
  }

  function applyCollapsedState(collapsed) {
    if (!ui) return;
    ui.bar.hidden = collapsed;
    ui.fab.hidden = !collapsed;
    ui.btnCollapse.setAttribute('aria-pressed', String(collapsed));
  }

  function setStatus(message, tone = 'normal', options = {}) {
    if (!ui) return;
    if (statusAutoHideTimer) {
      clearTimeout(statusAutoHideTimer);
      statusAutoHideTimer = null;
    }
    ui.statusText.textContent = message || '';
    ui.statusText.dataset.tone = tone;
    ui.statusCard.dataset.empty = message ? 'false' : 'true';
    if (message && options.autoHideMs > 0) {
      statusAutoHideTimer = setTimeout(() => {
        statusAutoHideTimer = null;
        if (!activeJob) {
          clearStatus();
        }
      }, options.autoHideMs);
    }
  }

  function clearStatus() {
    if (statusAutoHideTimer) {
      clearTimeout(statusAutoHideTimer);
      statusAutoHideTimer = null;
    }
    if (!ui) return;
    ui.statusText.textContent = '';
    ui.statusCard.dataset.empty = 'true';
    ui.errorDetails.hidden = true;
    ui.errorList.innerHTML = '';
    lastFailedItems = [];
    lastFailedAction = null;
    syncSelectionUI();
  }

  function formatSaveSummary(done, total, ok, skipped, failedCount, dirName, phase) {
    if (phase === 'progress') {
      let text = `保存中 ${done} / ${total}`;
      if (skipped > 0) text += ` · 跳过 ${skipped}`;
      if (failedCount > 0) text += ` · 失败 ${failedCount}`;
      return text;
    }
    if (phase === 'cancelled') {
      const parts = [];
      if (ok > 0) parts.push(`已完成 ${ok}`);
      if (skipped > 0) parts.push(`跳过 ${skipped}`);
      if (failedCount > 0) parts.push(`失败 ${failedCount}`);
      return parts.length > 0 ? `已取消，${parts.join('，')}` : '已取消';
    }
    if (ok === 0 && skipped === 0 && failedCount > 0) {
      return `${failedCount} 个文件保存失败`;
    }
    const parts = [];
    if (ok > 0) parts.push(`已存 ${ok} 个`);
    if (skipped > 0) parts.push(`跳过 ${skipped} 个`);
    if (failedCount > 0) parts.push(`${failedCount} 个失败`);
    const body = parts.join('，');
    return failedCount === 0 && dirName ? `${body}（${dirName}）` : body;
  }

  function setProgress(done, total) {
    if (!ui) return;
    if (total <= 0) {
      ui.progressWrap.hidden = true;
      ui.progressBar.style.inlineSize = '0%';
      return;
    }
    ui.progressWrap.hidden = false;
    const pct = Math.max(0, Math.min(100, Math.round((done / total) * 100)));
    ui.progressBar.style.inlineSize = `${pct}%`;
  }

  function showErrors(errors) {
    if (!ui) return;
    if (!errors || errors.length === 0) {
      ui.errorDetails.hidden = true;
      ui.errorList.innerHTML = '';
      return;
    }
    ui.errorSummary.textContent = `失败明细 (${errors.length})`;
    ui.errorList.innerHTML = '';
    for (const err of errors) {
      const li = document.createElement('li');
      li.textContent = `${err.name}: ${err.reason}`;
      ui.errorList.appendChild(li);
    }
    ui.errorDetails.hidden = false;
  }

  // ==================== 任务与网络 ====================

  function beginJob() {
    if (activeJob) return null;
    activeJob = { cancelled: false, aborters: new Set() };
    lastFailedItems = [];
    lastFailedAction = null;
    showErrors([]);
    syncSelectionUI();
    return activeJob;
  }

  function endJob() {
    activeJob = null;
    setProgress(0, 0);
    syncSelectionUI();
  }

  async function runPool(list, concurrency, worker) {
    let cursor = 0;
    const size = Math.max(1, Math.min(concurrency, list.length));
    await Promise.all(
      Array.from({ length: size }, async () => {
        while (cursor < list.length) {
          if (activeJob && activeJob.cancelled) return;
          const idx = cursor;
          cursor += 1;
          await worker(list[idx], idx);
        }
      })
    );
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function serializeFetchHeaders(headers) {
    const lines = [];
    if (!headers || typeof headers.get !== 'function') return '';
    for (const key of ['content-disposition', 'content-type']) {
      const val = headers.get(key);
      if (val) lines.push(`${key}: ${val}`);
    }
    return lines.join('\n');
  }

  function gmFetchBlob(url, job) {
    const gmXhr = getGmXhr();
    if (!gmXhr) {
      if (job.cancelled) {
        return Promise.reject(new Error('已取消'));
      }
      const controller = new AbortController();
      const onAbort = () => controller.abort();
      job.aborters.add(onAbort);
      return fetch(url, {
        method: 'GET',
        credentials: 'include',
        signal: controller.signal,
      }).then(async (res) => {
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const blob = await res.blob();
        return {
          blob,
          headers: serializeFetchHeaders(res.headers),
          finalUrl: res.url || url,
        };
      }).catch((err) => {
        if (err && err.name === 'AbortError') {
          throw new Error('已取消');
        }
        if (err instanceof TypeError) {
          throw new Error('缺少 GM_xmlhttpRequest 权限且跨域被拦截（请确认用 Tampermonkey 安装，且顶部没残留 @grant none）');
        }
        throw err;
      }).finally(() => {
        job.aborters.delete(onAbort);
      });
    }

    return new Promise((resolve, reject) => {
      if (job.cancelled) {
        reject(new Error('已取消'));
        return;
      }
      let settled = false;
      let req = null;
      const onAbort = () => {
        if (!settled && req && typeof req.abort === 'function') req.abort();
      };
      job.aborters.add(onAbort);

      const finish = (fn, val) => {
        if (settled) return;
        settled = true;
        job.aborters.delete(onAbort);
        fn(val);
      };

      req = gmXhr({
        method: 'GET',
        url,
        responseType: 'blob',
        anonymous: false,
        timeout: 120000,
        onload(res) {
          if (res.status >= 200 && res.status < 300) {
            finish(resolve, {
              blob: res.response,
              headers: res.responseHeaders || '',
              finalUrl: res.finalUrl || url,
            });
          } else {
            finish(reject, new Error(`HTTP ${res.status}`));
          }
        },
        onerror() {
          finish(reject, new Error('请求失败或被拦截'));
        },
        ontimeout() {
          finish(reject, new Error('请求超时'));
        },
        onabort() {
          finish(reject, new Error('已取消'));
        },
      });
    });
  }

  function resolveDirectUrl(url, job) {
    const gmXhr = getGmXhr();
    if (!gmXhr) {
      if (job.cancelled) {
        return Promise.resolve({ url, ok: false });
      }
      const controller = new AbortController();
      const onAbort = () => controller.abort();
      job.aborters.add(onAbort);
      return fetch(url, {
        method: 'GET',
        headers: { Range: 'bytes=0-0' },
        credentials: 'include',
        signal: controller.signal,
      }).then((res) => {
        const finalUrl = res.url || url;
        controller.abort();
        return { url: finalUrl, ok: res.status >= 200 && res.status < 400 };
      }).catch(() => {
        return { url, ok: false, fallbackMissingGm: true };
      }).finally(() => {
        job.aborters.delete(onAbort);
      });
    }

    return new Promise((resolve) => {
      if (job.cancelled) {
        resolve({ url, ok: false });
        return;
      }
      let settled = false;
      let req = null;
      const finish = (finalUrl, ok) => {
        if (settled) return;
        settled = true;
        job.aborters.delete(onAbort);
        resolve({ url: finalUrl || url, ok });
      };
      const onAbort = () => {
        if (!settled && req && typeof req.abort === 'function') req.abort();
        finish(url, false);
      };
      job.aborters.add(onAbort);

      // S3 预签名 GET URL 常拒 HEAD，用 Range: bytes=0-0 在拿到跳转后的响应头后立刻中断
      req = gmXhr({
        method: 'GET',
        url,
        headers: { Range: 'bytes=0-0' },
        anonymous: false,
        timeout: 20000,
        onreadystatechange(res) {
          if (res.readyState === 2 && res.finalUrl && res.finalUrl !== url) {
            const captured = res.finalUrl;
            try {
              req.abort();
            } catch {
              // 忽略
            }
            finish(captured, true);
          }
        },
        onload(res) {
          finish(res.finalUrl || url, res.status >= 200 && res.status < 400);
        },
        onerror(res) {
          finish((res && res.finalUrl) || url, false);
        },
        ontimeout() {
          finish(url, false);
        },
        onabort() {
          finish(url, false);
        },
      });
    });
  }

  async function fileExistsNonEmpty(dirHandle, filename) {
    try {
      const fh = await dirHandle.getFileHandle(filename);
      const file = await fh.getFile();
      return file.size > 0;
    } catch {
      return false;
    }
  }

  // ==================== 模式 A：保存到本地目录 ====================

  async function downloadToDirectory(overrideList = null, reuseHandle = null) {
    const selected = overrideList || getSelectedItems();
    if (!selected.length) return;

    let rootHandle = reuseHandle;
    if (!rootHandle) {
      const hasWinPicker = typeof window.showDirectoryPicker === 'function';
      const hasUnsafePicker = typeof pageWin.showDirectoryPicker === 'function';
      const pickerFn = hasWinPicker ? window.showDirectoryPicker : hasUnsafePicker ? pageWin.showDirectoryPicker : null;
      const pickerCtx = hasWinPicker ? window : pageWin;

      if (!pickerFn) {
        setStatus('当前浏览器不支持直接选择本地目录，可改用「触发下载」或「复制直链」。', 'error');
        return;
      }

      try {
        rootHandle = await pickerFn.call(pickerCtx, { mode: 'readwrite' });
      } catch (err) {
        if (err && err.name === 'AbortError') return;
        setStatus(`没打开目录选择器：${err && err.message ? err.message : err}`, 'error');
        return;
      }
    }

    lastDirHandle = rootHandle;
    const job = beginJob();
    if (!job) return;

    const dirCache = new Map();
    const usedNames = new Map();
    const errors = [];
    const failed = [];
    let done = 0;
    let ok = 0;
    let skipped = 0;

    setStatus(formatSaveSummary(0, selected.length, 0, 0, 0, rootHandle.name, 'progress'));
    setProgress(0, selected.length);

    async function getTargetDir(sectionLabel) {
      if (!config.groupBySection) {
        return { key: '__root__', handle: rootHandle };
      }
      const folderName = sanitizeFolderName(sectionLabel);
      if (dirCache.has(folderName)) {
        return { key: folderName, handle: dirCache.get(folderName) };
      }
      const sub = await rootHandle.getDirectoryHandle(folderName, { create: true });
      dirCache.set(folderName, sub);
      return { key: folderName, handle: sub };
    }

    try {
      await runPool(selected, config.concurrency || 3, async (item) => {
        if (job.cancelled) return;
        const initialName = sanitizeFilename(item.filename);

        try {
          const { key: dirKey, handle: dirHandle } = await getTargetDir(item.section);

          // 只有初始标题确实带真实文件扩展名时，才提前跳过本地同名非空文件
          if (config.skipExisting && splitNameExt(initialName).ext) {
            if (await fileExistsNonEmpty(dirHandle, initialName)) {
              skipped += 1;
              done += 1;
              setProgress(done, selected.length);
              setStatus(formatSaveSummary(done, selected.length, ok, skipped, errors.length, rootHandle.name, 'progress'));
              return;
            }
          }

          const res = await gmFetchBlob(item.url, job);
          if (job.cancelled) return;

          const contentType = getHeaderValue(res.headers, 'content-type').toLowerCase();
          const finalNameRaw = resolveFinalFilename(initialName, res.headers, res.finalUrl);
          const expectExt = splitNameExt(initialName).ext.toLowerCase();
          const expectBinary = Boolean(expectExt && expectExt !== '.html' && expectExt !== '.htm');

          if (expectBinary && contentType.includes('text/html')) {
            throw new Error('返回了网页，登录可能已过期或无权限');
          }

          if (config.skipExisting && finalNameRaw !== initialName) {
            if (await fileExistsNonEmpty(dirHandle, finalNameRaw)) {
              skipped += 1;
              done += 1;
              setProgress(done, selected.length);
              setStatus(formatSaveSummary(done, selected.length, ok, skipped, errors.length, rootHandle.name, 'progress'));
              return;
            }
          }

          const safeName = resolveUniqueFilename(dirKey, finalNameRaw, usedNames);
          const fh = await dirHandle.getFileHandle(safeName, { create: true });
          const writable = await fh.createWritable();
          await writable.write(res.blob);
          await writable.close();
          ok += 1;
        } catch (err) {
          if (!job.cancelled) {
            failed.push(item);
            errors.push({
              name: initialName,
              reason: err && err.message ? err.message : String(err),
            });
          }
        } finally {
          if (!job.cancelled) {
            done += 1;
            setProgress(done, selected.length);
            setStatus(formatSaveSummary(done, selected.length, ok, skipped, errors.length, rootHandle.name, 'progress'));
          }
        }
      });

      if (job.cancelled) {
        setStatus(formatSaveSummary(done, selected.length, ok, skipped, errors.length, rootHandle.name, 'cancelled'));
      } else if (errors.length > 0) {
        lastFailedItems = failed;
        lastFailedAction = 'dir';
        setStatus(formatSaveSummary(done, selected.length, ok, skipped, errors.length, rootHandle.name, 'done'), 'error');
      } else {
        setStatus(formatSaveSummary(done, selected.length, ok, skipped, 0, rootHandle.name, 'done'), 'ok', { autoHideMs: 5000 });
      }
      showErrors(errors);
    } finally {
      endJob();
    }
  }

  // ==================== 模式 B：触发浏览器 / IDM 下载 ====================

  async function triggerDownloads(overrideList = null) {
    const selected = overrideList || getSelectedItems();
    if (!selected.length) return;

    const job = beginJob();
    if (!job) return;

    const delayMs = Number(config.triggerDelayMs) || 600;
    const errors = [];
    const failed = [];
    let done = 0;

    try {
      if (config.triggerMode === 'gm') {
        const gmDl = getGmDownload();
        if (!gmDl) {
          setStatus('缺少油猴托管下载权限（请确认没有残留 @grant none，或切回「浏览器原链接」）', 'error');
          return;
        }
        setStatus(`触发下载 0 / ${selected.length}`);
        setProgress(0, selected.length);

        const usedNames = new Map();
        for (const item of selected) {
          if (job.cancelled) break;
          const baseName = sanitizeFilename(item.filename);
          const dirKey = config.groupBySection ? sanitizeFolderName(item.section) : '__root__';
          const uniqueName = resolveUniqueFilename(dirKey, baseName, usedNames);
          const targetName = config.groupBySection ? `${dirKey}/${uniqueName}` : uniqueName;

          await new Promise((resolve) => {
            let settled = false;
            const finish = () => {
              if (!settled) {
                settled = true;
                resolve();
              }
            };
            const dl = gmDl({
              url: item.url,
              name: targetName,
              saveAs: false,
              onload: finish,
              onerror(err) {
                failed.push(item);
                errors.push({
                  name: baseName,
                  reason: (err && err.error) ? `${err.error}（可将 Tampermonkey 下载模式设为 Browser API）` : '油猴托管下载失败',
                });
                finish();
              },
              ontimeout() {
                failed.push(item);
                errors.push({ name: baseName, reason: '下载超时' });
                finish();
              },
            });
            if (dl && typeof dl.abort === 'function') {
              job.aborters.add(() => dl.abort());
            }
            setTimeout(finish, Math.max(delayMs, 250));
          });

          done += 1;
          setProgress(done, selected.length);
          setStatus(`触发下载 ${done} / ${selected.length}`);
        }
      } else {
        setStatus(`触发下载 0 / ${selected.length}`);
        setProgress(0, selected.length);

        for (let i = 0; i < selected.length; i += 1) {
          if (job.cancelled) break;
          const item = selected[i];
          const a = document.createElement('a');
          a.href = item.url;
          a.download = sanitizeFilename(item.filename);
          a.rel = 'noopener';
          a.style.display = 'none';
          a.setAttribute('data-pzd-ui', '1');
          document.body.appendChild(a);
          a.click();
          setTimeout(() => a.remove(), 120);

          done += 1;
          setProgress(done, selected.length);
          setStatus(`触发下载 ${done} / ${selected.length}`);

          if (i < selected.length - 1 && !job.cancelled) {
            await sleep(delayMs);
          }
        }
      }

      if (job.cancelled) {
        setStatus(done > 0 ? `已取消，已触发 ${done} 个` : '已取消');
      } else if (errors.length > 0) {
        lastFailedItems = failed;
        lastFailedAction = 'trigger';
        setStatus(`${done} 个已触发，${errors.length} 个失败`, 'error');
      } else {
        setStatus(`已触发 ${done} 个下载`, 'ok', { autoHideMs: 4000 });
      }
      showErrors(errors);
    } finally {
      endJob();
    }
  }

  // ==================== 模式 C：解析直链并复制 / 导出 txt ====================

  async function resolveAndExportLinks(mode) {
    const selected = getSelectedItems();
    if (!selected.length) return;

    const job = beginJob();
    if (!job) return;

    const results = new Array(selected.length);
    let done = 0;
    let missingGmFallback = false;

    setStatus(`解析直链 0 / ${selected.length}`);
    setProgress(0, selected.length);

    try {
      await runPool(selected, 4, async (item, idx) => {
        if (job.cancelled) return;
        const resolved = await resolveDirectUrl(item.url, job);
        if (resolved.fallbackMissingGm) missingGmFallback = true;
        results[idx] = resolved.url;
        done += 1;
        setProgress(done, selected.length);
        setStatus(`解析直链 ${done} / ${selected.length}`);
      });

      if (job.cancelled) {
        setStatus('已取消');
        return;
      }

      const urls = results.filter(Boolean);
      const text = urls.join('\n');
      const fallbackNote = missingGmFallback ? '（未获取到 GM_xmlhttpRequest，部分为原链接；请检查脚本头部是否有残留 @grant none）' : '';

      if (mode === 'copy') {
        let copied = false;
        try {
          if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            await navigator.clipboard.writeText(text);
            copied = true;
          }
        } catch {
          copied = false;
        }
        if (!copied) {
          const gmClip = getGmClipboard();
          if (gmClip) {
            try {
              gmClip(text, 'text');
              copied = true;
            } catch {
              copied = false;
            }
          }
        }
        if (copied) {
          setStatus(
            `已复制 ${urls.length} 条直链到剪贴板${fallbackNote}`,
            missingGmFallback ? 'normal' : 'ok',
            missingGmFallback ? {} : { autoHideMs: 4000 }
          );
        } else {
          setStatus('无法写入剪贴板，请改用「导出直链 (.txt)」', 'error');
        }
      } else {
        const dateStr = new Date().toISOString().slice(0, 10);
        const filename = `piazza-links-${getCourseSlug()}-${dateStr}.txt`;
        const blob = new Blob([`${text}\n`], { type: 'text/plain;charset=utf-8' });
        const blobUrl = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = blobUrl;
        a.download = filename;
        a.setAttribute('data-pzd-ui', '1');
        document.body.appendChild(a);
        a.click();
        setTimeout(() => {
          a.remove();
          URL.revokeObjectURL(blobUrl);
        }, 500);
        setStatus(
          `已导出 ${urls.length} 条直链到 ${filename}${fallbackNote}`,
          missingGmFallback ? 'normal' : 'ok',
          missingGmFallback ? {} : { autoHideMs: 4000 }
        );
      }
    } finally {
      endJob();
    }
  }

  // ==================== 启动 ====================

  hookHistory();
  if (isResourcesUrl()) {
    activate();
  }
})();
