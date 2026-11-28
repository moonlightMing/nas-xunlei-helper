/**
 * 页面内联按钮的样式定义与外观渲染：content script（真实按钮）与
 * 设置页（样式预览）共用，保证预览与实物完全一致。
 * 纯 DOM 渲染、无扩展 API 依赖——content script 不能 import
 * utils/settings（会拖进 storage 运行时代码），所以类型、白名单、
 * 标签说明与渲染都定义在这里，由 settings.ts re-export。
 */

/** 页面内联按钮的样式，按「宽→窄、醒目→轻量」梯度 */
export type InlineButtonStyle = 'text' | 'iconText' | 'icon' | 'iconSolid' | 'plus' | 'arrow';

export const INLINE_BUTTON_STYLES: readonly InlineButtonStyle[] = [
  'text',
  'iconText',
  'icon',
  'iconSolid',
  'plus',
  'arrow',
];

export const INLINE_BUTTON_STYLE_LABELS: Record<InlineButtonStyle, string> = {
  text: '文字按钮',
  iconText: '图标加文字',
  icon: '图标按钮',
  iconSolid: '实色图标',
  plus: '加号',
  arrow: '箭头',
};

/** 各样式的简短说明（设置页样式选择器的预览卡片用） */
export const INLINE_BUTTON_STYLE_NOTES: Record<InlineButtonStyle, string> = {
  text: '完整文字，最醒目，占位最宽',
  iconText: '图标加短文字，紧凑且醒目',
  icon: '单个图标角标，省空间',
  iconSolid: '蓝底白图标，深色页面更清楚',
  plus: '一个加号，极简轻量',
  arrow: '一个箭头，极简轻量',
};

/** 紧凑样式（只占一个小角标）：发送中显示「…」；宽样式显示「发送中…」 */
export const COMPACT_STYLES: ReadonlySet<InlineButtonStyle> = new Set([
  'icon',
  'iconSolid',
  'plus',
  'arrow',
]);

/** 存储读回时的样式白名单校验：非法值回落默认文字按钮 */
export function inlineButtonStyleOrDefault(value: unknown): InlineButtonStyle {
  return INLINE_BUTTON_STYLES.includes(value as InlineButtonStyle)
    ? (value as InlineButtonStyle)
    : 'text';
}

export const INLINE_BUTTON_HINT = '发送到 NAS 迅雷（直接创建任务）';

/** 各样式的图标路径（viewBox 24、描边风格，颜色跟 currentColor） */
const STYLE_ICON_PATHS: Record<'icon' | 'plus' | 'arrow', string> = {
  icon: 'M12 4v10m0 0 4-4m-4 4-4-4M5 19h14',
  plus: 'M12 5v14M5 12h14',
  arrow: 'M12 4v14m0 0 5-5m-5 5-5-5',
};

export function createStyleIcon(kind: 'icon' | 'plus' | 'arrow'): SVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const path = svg.ownerDocument.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', STYLE_ICON_PATHS[kind]);
  svg.appendChild(path);
  return svg;
}

/**
 * 渲染按钮的全部外观与内容（配色、边框、尺寸、文字/图标）。
 * 定位类样式（absolute、zIndex、阴影、光标）不属于外观，由 content script
 * 的 createButton 自行设置；预览只需本函数 + disabled 即可与实物一致。
 * forPreview 时不写 title/aria-label，避免设置页卡片悬停弹出操作提示。
 */
export function renderInlineButtonContent(
  button: HTMLButtonElement,
  style: InlineButtonStyle,
  options: { forPreview?: boolean } = {},
): void {
  button.textContent = '';
  if (!options.forPreview) {
    button.title = INLINE_BUTTON_HINT;
    button.setAttribute('aria-label', '发送到 NAS 迅雷');
  }
  // 基础配色浅蓝描边；实色图标为蓝底白图标，深色页面上更清楚
  const solid = style === 'iconSolid';
  Object.assign(button.style, {
    margin: '0',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: '4px',
    border: '1px solid #1677ff',
    background: solid ? '#1677ff' : '#e6f4ff',
    color: solid ? '#fff' : '#1677ff',
    font: 'inherit',
    fontSize: '11px',
    lineHeight: '16px',
    height: '18px',
    whiteSpace: 'nowrap',
    userSelect: 'none',
    padding: '0 6px',
    minWidth: '',
    gap: '',
  });
  if (style === 'icon' || style === 'iconSolid' || style === 'plus' || style === 'arrow') {
    Object.assign(button.style, { padding: '0', minWidth: '18px' });
    button.appendChild(createStyleIcon(style === 'iconSolid' ? 'icon' : style));
    return;
  }
  if (style === 'iconText') {
    Object.assign(button.style, { padding: '0 5px 0 4px', gap: '2px' });
    button.appendChild(createStyleIcon('icon'));
    const label = button.ownerDocument.createElement('span');
    label.textContent = '下载';
    button.appendChild(label);
    return;
  }
  button.textContent = '直接下载';
}
