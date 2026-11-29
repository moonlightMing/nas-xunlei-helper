import { isInlineDownloadableLink } from '@/utils/links';
import type { SendLinksMessage, SendLinksResponse } from '@/utils/messaging';
import {
  COMPACT_STYLES,
  inlineButtonStyleOrDefault,
  renderInlineButtonContent,
  type InlineButtonStyle,
} from '@/utils/inlineButtonRender';

const SETTINGS_KEY = 'nas_xunlei_settings';
const BUTTON_CLASS = 'nh-inline-download';
const MARK_ATTR = 'data-nh-inline';
const POS_ATTR = 'data-nh-pos';
const ISO_ATTR = 'data-nh-iso';
const BUSY_ATTR = 'data-nh-busy';

/** 与 utils/settings.ts 的默认值保持一致（内容脚本不引入设置模块，避免打包无关依赖） */
const DEFAULT_ENABLED = false;
const DEFAULT_STYLE: InlineButtonStyle = 'text';

type ToastKind = 'ok' | 'warn' | 'error';

const TOAST_COLORS: Record<ToastKind, string> = {
  ok: '#16a34a',
  warn: '#d97706',
  error: '#dc2626',
};

export default defineContentScript({
  matches: ['<all_urls>'],
  runAt: 'document_idle',
  main() {
    let enabled = false;
    let buttonStyle: InlineButtonStyle = DEFAULT_STYLE;
    let scanTimer: number | undefined;

    void syncSettings();

    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes[SETTINGS_KEY]) void syncSettings();
    });

    // SPA / 无限滚动页面会持续追加链接，防抖后补加按钮（已加过的锚点有标记会跳过）
    const observer = new MutationObserver(scheduleScan);
    observer.observe(document.documentElement, { childList: true, subtree: true });

    // 字体加载、图片撑高、窗口缩放都会挪动文字位置：重新量一次文本末尾
    window.addEventListener('resize', scheduleReposition, { passive: true });
    window.addEventListener('load', scheduleReposition, { passive: true });
    const fonts = (document as Document & { fonts?: FontFaceSet }).fonts;
    if (fonts?.ready) void fonts.ready.then(scheduleReposition).catch(() => {});

    let repositionTimer: number | undefined;

    function scheduleReposition(): void {
      if (repositionTimer !== undefined) return;
      repositionTimer = window.setTimeout(() => {
        repositionTimer = undefined;
        repositionAll();
      }, 300);
    }

    async function syncSettings(): Promise<void> {
      let base = '';
      let inlineEnabled = DEFAULT_ENABLED;
      let nextStyle: InlineButtonStyle = DEFAULT_STYLE;
      try {
        const stored = await chrome.storage.local.get(SETTINGS_KEY);
        const value = stored?.[SETTINGS_KEY] as
          | { xunleiUrl?: unknown; inlineDownloadButton?: unknown; inlineButtonStyle?: unknown }
          | undefined;
        if (typeof value?.xunleiUrl === 'string') base = value.xunleiUrl.trim();
        if (typeof value?.inlineDownloadButton === 'boolean') inlineEnabled = value.inlineDownloadButton;
        nextStyle = inlineButtonStyleOrDefault(value?.inlineButtonStyle);
      } catch {
        base = '';
        inlineEnabled = DEFAULT_ENABLED;
        nextStyle = DEFAULT_STYLE;
      }
      // 开关默认关闭；开启后还需已配置 NAS 地址，且不在迅雷页面本身注入
      const next = inlineEnabled && Boolean(base) && !isSameXunleiPage(base);
      const wasEnabled = enabled;
      const styleChanged = nextStyle !== buttonStyle;
      enabled = next;
      buttonStyle = nextStyle;
      if (!enabled) {
        removeButtons();
        return;
      }
      if (styleChanged) restyleButtons();
      if (!wasEnabled || styleChanged) scan();
      else scheduleScan();
    }

    function isSameXunleiPage(base: string): boolean {
      try {
        const target = new URL(base);
        return location.origin === target.origin && location.pathname === target.pathname;
      } catch {
        return false;
      }
    }

    function scheduleScan(): void {
      if (!enabled || scanTimer !== undefined) return;
      scanTimer = window.setTimeout(() => {
        scanTimer = undefined;
        scan();
      }, 300);
    }

    function scan(): void {
      if (!enabled) return;
      for (const anchor of document.querySelectorAll<HTMLAnchorElement>('a[href]')) {
        // 按钮绝对定位悬浮，不进入文档流、不改变页面排版
        if (anchor.hasAttribute(MARK_ATTR)) {
          const existing = anchor.querySelector<HTMLButtonElement>(`.${BUTTON_CLASS}`);
          if (!existing) {
            // 页面重绘把按钮抹掉了，但锚点标记仍在：补回，避免永久失效
            ensureAnchorStyle(anchor);
            const button = createButton(anchor);
            anchor.appendChild(button);
            positionButton(anchor, button);
          }
          continue;
        }
        const link = anchor.href;
        if (!link || !isInlineDownloadableLink(link, anchor.hasAttribute('download'))) continue;
        anchor.setAttribute(MARK_ATTR, '1');
        ensureAnchorStyle(anchor);
        const button = createButton(anchor);
        anchor.appendChild(button);
        positionButton(anchor, button);
      }
    }

    /** 文字/字体/图片加载会挪动文本位置，重新量一次（按钮仍是绝对定位，不改排版） */
    function repositionAll(): void {
      if (!enabled) return;
      for (const button of document.querySelectorAll<HTMLButtonElement>(`.${BUTTON_CLASS}`)) {
        const anchor = button.parentElement;
        if (anchor instanceof HTMLAnchorElement) positionButton(anchor, button);
      }
    }

    function removeButtons(): void {
      document.querySelectorAll(`.${BUTTON_CLASS}`).forEach((node) => node.remove());
      for (const anchor of document.querySelectorAll<HTMLElement>(`a[${MARK_ATTR}]`)) {
        anchor.removeAttribute(MARK_ATTR);
        restoreAnchorStyle(anchor);
      }
    }

    /**
     * 绝对定位需要一个定位父级：只在锚点自身是 static 时改成 relative，并记住原值以便还原。
     * 同时把锚点设为 isolation: isolate，让按钮的超高 z-index 只作用在锚点自己的层叠上下文里——
     * 否则它会跑到根上下文与页面遮罩/弹窗抢层级，页面弹出遮罩时按钮会浮在遮罩之上（0.15.1 修）。
     */
    function ensureAnchorStyle(anchor: HTMLElement): void {
      if (!anchor.hasAttribute(POS_ATTR)) {
        if (getComputedStyle(anchor).position === 'static') {
          anchor.setAttribute(POS_ATTR, anchor.style.position);
          anchor.style.position = 'relative';
        } else {
          anchor.setAttribute(POS_ATTR, 'keep');
        }
      }
      if (!anchor.hasAttribute(ISO_ATTR)) {
        anchor.setAttribute(ISO_ATTR, anchor.style.getPropertyValue('isolation'));
        anchor.style.setProperty('isolation', 'isolate');
      }
    }

    function restoreAnchorStyle(anchor: HTMLElement): void {
      const saved = anchor.getAttribute(POS_ATTR);
      anchor.removeAttribute(POS_ATTR);
      if (saved !== null && saved !== 'keep') anchor.style.position = saved;
      const savedIsolation = anchor.getAttribute(ISO_ATTR);
      anchor.removeAttribute(ISO_ATTR);
      if (savedIsolation !== null) anchor.style.setProperty('isolation', savedIsolation);
    }

    /** 设置页切换样式后，已注入的按钮就地重绘并按文字末尾重新定位（发送中的按钮等回复再重绘） */
    function restyleButtons(): void {
      for (const button of document.querySelectorAll<HTMLButtonElement>(`.${BUTTON_CLASS}`)) {
        if (button.hasAttribute(BUSY_ATTR)) continue;
        renderInlineButtonContent(button, buttonStyle);
        repositionAfter(button);
      }
    }

    async function sendLink(link: string, button: HTMLButtonElement): Promise<void> {
      if (!link) return;
      setBusy(button, true);
      try {
        const message: SendLinksMessage = {
          type: 'download',
          action: 'sendLinks',
          data: { links: [link], source: 'inline', immediate: true },
        };
        const response = (await chrome.runtime.sendMessage(message)) as
          | SendLinksResponse
          | undefined;
        if (!response) {
          toast('发送失败：扩展后台无响应', 'error');
        } else {
          const kind: ToastKind = response.ok ? (response.paused ? 'warn' : 'ok') : 'error';
          toast(response.message || (response.ok ? '已发送到 NAS 迅雷' : '发送失败'), kind);
        }
      } catch (error) {
        toast(`发送失败：${(error as Error)?.message || '无法连接扩展后台'}`, 'error');
      } finally {
        setBusy(button, false);
      }
    }

    function createButton(anchor: HTMLAnchorElement): HTMLButtonElement {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = BUTTON_CLASS;
      // 外观（配色/边框/字体/高度/内容）在 renderInlineButtonContent 里统一渲染；
      // 这里只负责定位与交互类样式（与设置页预览的唯一差别）
      Object.assign(button.style, {
        position: 'absolute',
        zIndex: '999999',
        cursor: 'pointer',
        boxShadow: '0 1px 3px rgba(0, 0, 0, 0.12)',
        pointerEvents: 'auto',
      });
      renderInlineButtonContent(button, buttonStyle);
      button.addEventListener('click', (event) => {
        // 阻止冒泡与默认动作，避免顺带触发链接跳转 / 页面自身的点击下载
        event.preventDefault();
        event.stopPropagation();
        void sendLink(anchor.href, button);
      });
      button.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        event.stopPropagation();
        button.click();
      });
      return button;
    }

    function setBusy(button: HTMLButtonElement, busy: boolean): void {
      if (busy) {
        button.setAttribute(BUSY_ATTR, '1');
        button.textContent = COMPACT_STYLES.has(buttonStyle) ? '…' : '发送中…';
        button.style.opacity = '0.6';
        button.style.pointerEvents = 'none';
        repositionAfter(button);
        return;
      }
      button.removeAttribute(BUSY_ATTR);
      button.style.opacity = '';
      button.style.pointerEvents = '';
      renderInlineButtonContent(button, buttonStyle);
      repositionAfter(button);
    }

    /** 按钮宽度变了（文字/图标/发送中）就要重新按文字末尾定位一次 */
    function repositionAfter(button: HTMLButtonElement): void {
      const anchor = button.parentElement;
      if (anchor instanceof HTMLAnchorElement) positionButton(anchor, button);
    }
  },
});

const BUTTON_HEIGHT = 18;
const TEXT_GAP = 4;

/**
 * 把按钮放到链接内文字末尾的右侧（绝对定位，不占文档流）。
 * 文字位置用 Range 量：取链接内第一段可见文字（通常是标题），最后一行的右端即落点。
 */
function positionButton(anchor: HTMLAnchorElement, button: HTMLButtonElement): void {
  const box = anchor.getBoundingClientRect();
  const textEnd = box.width > 0 && box.height > 0 ? measureTextEnd(anchor) : null;
  if (textEnd) {
    const desired = textEnd.right - box.left + TEXT_GAP;
    // 块级容器里文字几乎顶满时收在容器内，宁可轻微压字也不溢出到卡片外；
    // 行内链接的「容器」就是链接本身，收进来反而会盖住自己的文字，让它挂在文字末尾右侧
    const inlineBox = getComputedStyle(anchor).display === 'inline';
    const maxLeft = inlineBox ? Number.POSITIVE_INFINITY : Math.max(0, box.width - button.offsetWidth - 2);
    button.style.left = `${Math.round(Math.min(desired, maxLeft))}px`;
    button.style.top = `${Math.round(textEnd.top - box.top + textEnd.height / 2 - BUTTON_HEIGHT / 2)}px`;
    button.style.right = 'auto';
    button.style.marginLeft = '0';
    button.style.transform = 'none';
    return;
  }
  // 量不到文字（纯图片链接、隐藏元素等）：行内链接挂右侧，块级链接贴右上角
  if (getComputedStyle(anchor).display === 'inline') {
    button.style.left = '100%';
    button.style.top = '50%';
    button.style.right = 'auto';
    button.style.marginLeft = '3px';
    button.style.transform = 'translateY(-50%)';
    return;
  }
  button.style.left = 'auto';
  button.style.top = '2px';
  button.style.right = '2px';
  button.style.marginLeft = '0';
  button.style.transform = 'none';
}

/** 链接内第一段非空可见文字的末尾矩形；跳过脚本/样式/按钮等非正文内容 */
function measureTextEnd(anchor: HTMLElement): DOMRect | null {
  const walker = document.createTreeWalker(anchor, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const data = (node as Text).data;
      if (!data || !/\S/.test(data)) return NodeFilter.FILTER_REJECT;
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      const tag = parent.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE' || tag === 'BUTTON') {
        return NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  const first = walker.nextNode();
  if (!first) return null;
  const range = document.createRange();
  range.selectNode(first);
  const rects = Array.from(range.getClientRects());
  for (let i = rects.length - 1; i >= 0; i -= 1) {
    const rect = rects[i];
    if (rect && rect.width > 0 && rect.height > 0) return rect;
  }
  return null;
}

let toastEl: HTMLDivElement | null = null;
let toastTimer: number | undefined;

/** 页面内结果提示：右下角单条消息，成功 4 秒、暂停/失败 8 秒后淡出 */
function toast(text: string, kind: ToastKind): void {
  if (!toastEl || !toastEl.isConnected) {
    toastEl = document.createElement('div');
    toastEl.id = 'nh-inline-toast';
    Object.assign(toastEl.style, {
      position: 'fixed',
      right: '16px',
      bottom: '16px',
      zIndex: '2147483647',
      maxWidth: '360px',
      padding: '10px 14px',
      borderRadius: '8px',
      color: '#fff',
      fontSize: '13px',
      lineHeight: '20px',
      boxShadow: '0 6px 24px rgba(0, 0, 0, 0.2)',
      fontFamily: 'system-ui, -apple-system, "Segoe UI", sans-serif',
      wordBreak: 'break-word',
      pointerEvents: 'none',
      opacity: '0',
      transform: 'translateY(8px)',
      transition: 'opacity 0.2s ease, transform 0.2s ease',
    });
    document.documentElement.appendChild(toastEl);
  }
  const el = toastEl;
  el.textContent = text;
  el.style.background = TOAST_COLORS[kind];
  requestAnimationFrame(() => {
    el.style.opacity = '1';
    el.style.transform = 'translateY(0)';
  });
  if (toastTimer !== undefined) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(
    () => {
      el.style.opacity = '0';
      el.style.transform = 'translateY(8px)';
    },
    kind === 'ok' ? 4000 : 8000,
  );
}