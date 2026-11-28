import { describe, expect, it } from 'vitest';
import {
  decodeThunderLink,
  deriveTaskNameFromLink,
  extractLinks,
  extractResourceKey,
  isInlineDownloadableLink,
  parseLinks,
} from '@/utils/links';

/** 与迅雷客户端一致的 thunder:// 外壳：base64("AA" + url + "ZZ") */
function encodeThunder(url: string): string {
  return `thunder://${btoa(`AA${url}ZZ`)}`;
}

const MAGNET_HASH = '0123456789ABCDEF0123456789ABCDEF01234567';
const MAGNET = `magnet:?xt=urn:btih:${MAGNET_HASH}&dn=ABC-123`;

describe('extractResourceKey 归一性（重复资源防呆的生命线）', () => {
  it('磁力（冒号写法）与裸磁力得到同一键', () => {
    expect(extractResourceKey(MAGNET)).toBe(MAGNET_HASH);
    expect(extractResourceKey(`magnet:?xt=urn:btih:${MAGNET_HASH}`)).toBe(MAGNET_HASH);
  });

  it('btih= 等号写法与大小写差异归一到同一键', () => {
    expect(extractResourceKey(`magnet:?btih=${MAGNET_HASH.toLowerCase()}`)).toBe(MAGNET_HASH);
    expect(extractResourceKey(`magnet:?xt=urn:btih:${MAGNET_HASH.toLowerCase()}`)).toBe(
      MAGNET_HASH,
    );
  });

  it('thunder:// 外壳解开后的磁力与裸磁力同键', () => {
    expect(extractResourceKey(encodeThunder(MAGNET))).toBe(MAGNET_HASH);
  });

  it('ed2k 以文件哈希为键', () => {
    const hash = '0123456789ABCDEF0123456789ABCDEF';
    expect(extractResourceKey(`ed2k://|file|name.mp4|1000|${hash}|/`)).toBe(hash);
  });

  it('http 直链去 hash 后按 URL 归一', () => {
    expect(extractResourceKey('http://a.test/f.zip#x')).toBe('http://a.test/f.zip');
  });

  it('不可识别的输入返回空串（不拦截）', () => {
    expect(extractResourceKey('')).toBe('');
    expect(extractResourceKey('not a link')).toBe('');
  });
});

describe('decodeThunderLink', () => {
  it('解开标准外壳', () => {
    expect(decodeThunderLink(encodeThunder('http://a.test/f.zip'))).toBe('http://a.test/f.zip');
  });

  it('结构不符（无 AA/ZZ 包裹）返回空串', () => {
    expect(decodeThunderLink(`thunder://${btoa('plain-text')}`)).toBe('');
  });
});

describe('parseLinks / extractLinks', () => {
  it('提取、去重并按首现排序', () => {
    const parsed = parseLinks(`foo ${MAGNET} bar http://a.test/1.zip ${MAGNET} http://a.test/1.zip`);
    expect(parsed.links).toEqual([MAGNET, 'http://a.test/1.zip']);
    expect(parsed.duplicates).toBe(2);
    expect(parsed.ignored).toBe(2);
  });

  it('不支持的协议进入 unsupported', () => {
    const parsed = parseLinks('ftp://a.test/x.zip');
    expect(parsed.links).toEqual([]);
    expect(parsed.unsupported).toEqual(['ftp://a.test/x.zip']);
  });

  it('超过上限截断并置 truncated', () => {
    const raw = Array.from({ length: 55 }, (_, i) => `http://a.test/${i}.zip`).join('\n');
    const parsed = parseLinks(raw);
    expect(parsed.links).toHaveLength(50);
    expect(parsed.truncated).toBe(true);
  });

  it('extractLinks 直接返回链接数组', () => {
    expect(extractLinks('http://a.test/1.zip')).toEqual(['http://a.test/1.zip']);
  });
});

describe('isInlineDownloadableLink（页面内联按钮的判定口径）', () => {
  it('magnet / thunder / ed2k 一律识别', () => {
    expect(isInlineDownloadableLink(MAGNET)).toBe(true);
    expect(isInlineDownloadableLink(encodeThunder('http://a.test/f.zip'))).toBe(true);
    expect(isInlineDownloadableLink('ed2k://|file|name.mp4|1000|0123456789ABCDEF|/')).toBe(true);
  });

  it('http 直链按常见下载后缀识别（大小写不敏感、忽略查询串）', () => {
    expect(isInlineDownloadableLink('https://a.test/file.torrent')).toBe(true);
    expect(isInlineDownloadableLink('https://a.test/dir/movie.MKV?token=1')).toBe(true);
    expect(isInlineDownloadableLink('https://a.test/f.zip')).toBe(true);
  });

  it('带 download 属性的 http 链接即使没有已知后缀也识别', () => {
    expect(isInlineDownloadableLink('https://a.test/download?id=42', true)).toBe(true);
  });

  it('普通网页链接 / 相对地址 / 空值不识别', () => {
    expect(isInlineDownloadableLink('https://a.test/article/123')).toBe(false);
    expect(isInlineDownloadableLink('https://a.test/index.html')).toBe(false);
    expect(isInlineDownloadableLink('/files/a.zip')).toBe(false);
    expect(isInlineDownloadableLink('')).toBe(false);
    expect(isInlineDownloadableLink('javascript:void(0)')).toBe(false);
  });
});

describe('deriveTaskNameFromLink（直链任务名兜底）', () => {
  it('ed2k 取文件名段并解码（含线上实测的未命名形态）', () => {
    expect(deriveTaskNameFromLink('ed2k://|file|ABC-123.mp4|1234|7B6DD1CBACFBD771FE3430EBD52C8741|/')).toBe(
      'ABC-123.mp4',
    );
    // 2026-11-28 线上实测：这种文件名不以扩展名结尾的 ed2k 服务端推导不出名字
    expect(
      deriveTaskNameFromLink('ed2k://|file|EYAN-094.mp4%20LTX|9812886221|7B6DD1CBACFBD771FE3430EBD52C8741|/'),
    ).toBe('EYAN-094.mp4 LTX');
    expect(
      deriveTaskNameFromLink('ed2k://|file|GVH-810_restored_LTX%E6%A8%A1%E5%9E%8B.mp4|1|B581E16489B64C049183A11B119EA73C|/'),
    ).toBe('GVH-810_restored_LTX模型.mp4');
  });

  it('http(s) 取路径末段文件名（解码、忽略查询串与 hash）', () => {
    expect(deriveTaskNameFromLink('https://a.test/dir/%E7%94%B5%E5%BD%B1.mkv?token=1')).toBe('电影.mkv');
    expect(deriveTaskNameFromLink('https://a.test/files/ABC-123.zip#anchor')).toBe('ABC-123.zip');
    expect(deriveTaskNameFromLink('https://a.test/download/')).toBe('');
    expect(deriveTaskNameFromLink('https://a.test')).toBe('');
  });

  it('thunder 外壳解壳后按内部链接取名', () => {
    const inner = 'https://a.test/dir/movie.mp4';
    expect(deriveTaskNameFromLink(`thunder://${btoa(`AA${inner}ZZ`)}`)).toBe('movie.mp4');
  });

  it('磁力返回空串：名字交给解析树根名或服务端解析命名', () => {
    expect(deriveTaskNameFromLink('magnet:?xt=urn:btih:0123456789ABCDEF0123456789ABCDEF01234567&dn=ABC-123')).toBe('');
    expect(deriveTaskNameFromLink('magnet:?xt=urn:btih:0123456789ABCDEF0123456789ABCDEF01234567')).toBe('');
    expect(deriveTaskNameFromLink('')).toBe('');
  });
});
