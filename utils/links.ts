export const MAX_LINKS = 50;

export interface ParsedLinks {
  links: string[];
  duplicates: number;
  ignored: number;
  unsupported: string[];
  truncated: boolean;
}

/** 任意 scheme 的候选（含 magnet 的 query 形式），用于识别并提示不支持的协议 */
const CANDIDATE_PATTERN = /(?:[a-z][a-z0-9+.-]*:\/\/|magnet:\?)[^\s<>"'`]+/gi;
const WRAPPING_QUOTES = /^["'`]+|["'`]+$/g;
const TRAILING_PUNCTUATION = /[.,;:!?)\]}>】》”’"']+$/;

export function trimLink(raw: string): string {
  return raw
    .trim()
    .replace(WRAPPING_QUOTES, '')
    .replace(TRAILING_PUNCTUATION, '')
    .trim();
}

export function isSupportedLink(link: string): boolean {
  const lower = link.toLowerCase();
  if (lower.startsWith('magnet:?')) return lower.length > 'magnet:?'.length;
  if (lower.startsWith('thunder://')) return lower.length > 'thunder://'.length;
  if (lower.startsWith('ed2k://')) return lower.length > 'ed2k://'.length;
  try {
    const parsed = new URL(link);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * 从任意文本中提取下载链接：按空白切分，支持一行多个链接，
 * 保留首次出现顺序并去重；unsupported 记录协议不支持但形似链接的内容。
 */
export function parseLinks(raw: string, max = MAX_LINKS): ParsedLinks {
  const result: ParsedLinks = {
    links: [],
    duplicates: 0,
    ignored: 0,
    unsupported: [],
    truncated: false,
  };
  const seen = new Set<string>();

  for (const token of raw.split(/\s+/).filter(Boolean)) {
    const matches = token.match(CANDIDATE_PATTERN) ?? [];
    if (!matches.length) {
      result.ignored += 1;
      continue;
    }
    for (const match of matches) {
      const link = trimLink(match);
      if (!link) {
        result.ignored += 1;
        continue;
      }
      if (!isSupportedLink(link)) {
        result.unsupported.push(link);
        continue;
      }
      if (seen.has(link)) {
        result.duplicates += 1;
        continue;
      }
      if (result.links.length >= max) {
        result.truncated = true;
        continue;
      }
      seen.add(link);
      result.links.push(link);
    }
  }

  return result;
}

export function extractLinks(raw: string, max = MAX_LINKS): string[] {
  return parseLinks(raw, max).links;
}

/** 页面内联按钮识别的常见下载文件后缀（http 直链需要靠后缀判断，避免给普通网页链接加按钮） */
const DOWNLOAD_FILE_EXTENSIONS = new Set([
  'torrent',
  'zip',
  'rar',
  '7z',
  'tar',
  'gz',
  'bz2',
  'xz',
  'iso',
  'img',
  'mkv',
  'mp4',
  'm4v',
  'avi',
  'wmv',
  'mov',
  'flv',
  'webm',
  'ts',
  'm2ts',
  'mp3',
  'flac',
  'wav',
  'm4a',
  'aac',
  'ape',
  'pdf',
  'epub',
  'mobi',
  'azw3',
  'exe',
  'msi',
  'apk',
  'dmg',
  'pkg',
  'deb',
  'rpm',
  'bin',
  'cue',
]);

/**
 * 页面内联「直接下载」按钮是否该给这个链接加按钮：
 * magnet / thunder / ed2k 一律识别；http(s) 只认带 download 属性或
 * 路径以常见下载文件后缀结尾的链接，不给普通网页链接加按钮。
 */
export function isInlineDownloadableLink(href: string, hasDownloadAttr = false): boolean {
  const value = href.trim();
  if (!value) return false;
  const lower = value.toLowerCase();
  if (lower.startsWith('magnet:') || lower.startsWith('thunder://') || lower.startsWith('ed2k://')) {
    return isSupportedLink(value);
  }
  if (!lower.startsWith('http://') && !lower.startsWith('https://')) return false;
  try {
    const url = new URL(value);
    if (!url.hostname) return false;
    if (hasDownloadAttr) return true;
    const pathname = url.pathname.toLowerCase();
    const dot = pathname.lastIndexOf('.');
    if (dot < 0) return false;
    return DOWNLOAD_FILE_EXTENSIONS.has(pathname.slice(dot + 1));
  } catch {
    return false;
  }
}

/** URL 编码的文件名段解码：ed2k/直链里的名字都是百分号编码，解码失败按原文 */
function decodeLinkFileName(raw: string): string {
  const value = raw.trim();
  if (!value) return '';
  try {
    return decodeURIComponent(value).trim() || value;
  } catch {
    return value;
  }
}

/**
 * 从直链自身推导任务名（接口模式建任务兜底）：ed2k 取文件名段、
 * http(s) 取路径末段、thunder 解壳后递归；磁力返回空串——磁力/种子的
 * 名字以解析出的 BT 树根名为准，解析不了的交给服务端解析后自行命名
 * （线上实测服务端对 PENDING 磁力都能给出资源名）。
 * 页面 DOM 里的 title/文本不可控（实测会取到图片 alt），不再作为来源。
 */
export function deriveTaskNameFromLink(link: string): string {
  const value = trimLink(link);
  if (!value) return '';
  const lower = value.toLowerCase();
  if (lower.startsWith('thunder://')) return deriveTaskNameFromLink(decodeThunderLink(value));
  if (lower.startsWith('magnet:?')) return '';
  if (lower.startsWith('ed2k://')) {
    // ed2k://|file|名称|大小|哈希|/
    return decodeLinkFileName(value.split('|')[2] ?? '');
  }
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    // 以 / 结尾的路径没有文件名（末段是目录名），不取名
    if (url.pathname.endsWith('/')) return '';
    const segment = url.pathname.split('/').filter(Boolean).pop() ?? '';
    return decodeLinkFileName(segment);
  } catch {
    return '';
  }
}

/** 解开 thunder:// 外壳，返回内部真实链接；结构不符时返回空串 */
export function decodeThunderLink(link: string): string {
  const payload = link.slice('thunder://'.length).replace(/=+$/, '');
  if (!payload) return '';
  try {
    const padded = payload + '='.repeat((4 - (payload.length % 4)) % 4);
    const decoded = atob(padded);
    return decoded.startsWith('AA') && decoded.endsWith('ZZ') ? decoded.slice(2, -2) : '';
  } catch {
    return '';
  }
}

/**
 * 提取资源身份标识，用于识别"同一资源重复发送"。
 * 迅雷对同 infohash 重新添加会顶掉旧任务记录，所以键必须与大小写、
 * 以及 magnet / thunder:// 外壳写法无关。无法识别时返回空串（不做拦截）。
 */
export function extractResourceKey(link: string): string {
  const value = trimLink(link);
  const lower = value.toLowerCase();
  if (lower.startsWith('thunder://')) return extractResourceKey(decodeThunderLink(value));
  if (lower.startsWith('magnet:?')) {
    // 磁力写法是 xt=urn:btih:<hash>（冒号），少数站点会写成 btih=，两者都要认
    const btih = /btih[:=]([0-9a-fA-F]{40}|[A-Za-z2-7]{32})(?:&|$)/i.exec(value);
    return btih?.[1] ? btih[1].toUpperCase() : '';
  }
  if (lower.startsWith('ed2k://')) {
    // ed2k://|file|名称|大小|哈希|/
    const hash = value.split('|')[4];
    return hash ? hash.toUpperCase() : '';
  }
  try {
    const url = new URL(value);
    url.hash = '';
    return url.toString();
  } catch {
    return '';
  }
}
