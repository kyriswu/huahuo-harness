import { lookup } from 'node:dns/promises';
import type { LookupAddress } from 'node:dns';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { get, type RequestOptions } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { extname } from 'node:path';
import { readChatFiles, type ChatFile } from './chat-files.js';

const maxLinks = 3;
const maxLinkLength = 4_096;
const maxBytes = 3 * 1024 * 1024;
const maxText = 30_000;
const timeoutMs = 8_000;
const maxRedirects = 3;
const redirects = new Set([301, 302, 303, 307, 308]);
const mediaExtensions = new Set(['.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.yaml', '.yml', '.log', '.docx', '.xlsx', '.pdf']);
const packageExtensions = new Set(['.apk', '.xapk', '.apks', '.aab', '.ipa']);
const tableMimeExtensions = new Map([
  ['text/csv', '.csv'], ['application/csv', '.csv'], ['text/tab-separated-values', '.tsv'], ['text/tsv', '.tsv'],
]);
const invalidLink = '请使用可直接访问的公开 HTTPS 资料链接，或下载文件后上传。';
const missingLink = '链接无法读取。请检查链接是否公开、有效且无需登录，或下载文件后上传。';
const installLink = '这是安装包或 TestFlight 邀请。请通过「测试版本」选择安装方式。';
const linkPattern = /\[([^\]\r\n]{0,300})\]\(\s*<?((?:https?|ftp|file):\/\/[^\s<>"`()]+)>?(?:[ \t]+["'][^"'\r\n]*["'])?\s*\)|<((?:https?|ftp|file):\/\/[^\s<>"]+)>|(?:https?|ftp|file):\/\/[^\s<>"`，。！？；：、）】》」』]+/gi;

class LinkWarning extends Error {}

function withoutTrailingPunctuation(match: string) {
  let end = match.length;
  const closing = new Map([[')', '('], [']', '['], ['}', '{']]);
  const balances = new Map<string, number>();
  for (const symbol of match) {
    if (['(', '[', '{'].includes(symbol)) balances.set(symbol, (balances.get(symbol) ?? 0) + 1);
    const opening = closing.get(symbol);
    if (opening) balances.set(opening, (balances.get(opening) ?? 0) - 1);
  }
  while (end > 0) {
    const symbol = match[end - 1];
    const opening = closing.get(symbol);
    if (opening && (balances.get(opening) ?? 0) < 0) {
      balances.set(opening, balances.get(opening)! + 1);
    } else if (!/[.,;:!?']/.test(symbol)) break;
    end--;
  }
  return [match.slice(0, end), match.slice(end)] as const;
}

function replaceLinks(text: string, collect?: (candidate: string) => void): string {
  return text.replace(linkPattern, (match, label: string | undefined, markdownLink: string | undefined, autolink: string | undefined) => {
    if (markdownLink !== undefined) {
      collect?.(markdownLink);
      return replaceLinks(label ?? '');
    }
    if (autolink) {
      collect?.(autolink);
      return '';
    }
    const [url, punctuation] = withoutTrailingPunctuation(match);
    collect?.(url);
    return punctuation;
  });
}

/** Cleans current or historical text without fetching any links. */
export function redactChatLinks(text: string): string {
  return replaceLinks(text).trim();
}

const blockedIPv4 = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['168.63.129.16', 32],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) blockedIPv4.addSubnet(address, prefix);
const publicIPv6 = new BlockList();
publicIPv6.addSubnet('2000::', 3, 'ipv6');
const blockedIPv6 = new BlockList();
for (const [address, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) {
  blockedIPv6.addSubnet(address, prefix, 'ipv6');
}

function publicAddress(address: string, family = isIP(address)): boolean {
  if (family === 4) return isIP(address) === 4 && !blockedIPv4.check(address);
  return family === 6 && isIP(address) === 6 && publicIPv6.check(address, 'ipv6') && !blockedIPv6.check(address, 'ipv6');
}

function publicHttps(raw: string, base?: URL): URL {
  if (raw.length > maxLinkLength || /[\s\\\p{Cc}]/u.test(raw)) throw new LinkWarning(invalidLink);
  const url = URL.parse(raw, base);
  const hostname = url?.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase() ?? '';
  const family = isIP(hostname);
  if (!url || url.protocol !== 'https:' || url.port || url.username || url.password || !hostname
    || (family ? !publicAddress(hostname, family) : !hostname.includes('.') || /(?:^|\.)(?:localhost|local|localdomain|internal|home\.arpa)$/.test(hostname))) {
    throw new LinkWarning(invalidLink);
  }
  url.hash = '';
  return url;
}

function pathExtension(path: string) {
  try { return extname(decodeURIComponent(path)).toLowerCase(); }
  catch { return extname(path).toLowerCase(); }
}

function responseExtension(url: URL, mime: string, disposition: string) {
  const extended = /(?:^|;)[ \t]*filename\*=utf-8'[^']*'([^;\r\n]+)/i.exec(disposition)?.[1]?.trim();
  const plain = /(?:^|;)[ \t]*filename=(?:"([^"\r\n]*)"|([^;\r\n]+))/i.exec(disposition);
  const candidates = [extended, plain?.[1] ?? plain?.[2]?.trim(), url.pathname]
    .flatMap((name) => name ? [pathExtension(name)] : []);
  if (candidates.some((extension) => packageExtensions.has(extension)) || mime === 'application/vnd.android.package-archive') {
    throw new LinkWarning(installLink);
  }
  return tableMimeExtensions.get(mime) ?? candidates.find((extension) => mediaExtensions.has(extension)) ?? '';
}

function sanitizeDownloadedFile(file: ChatFile, extension: string): ChatFile {
  // An unquoted comma is a CSV separator. Redact field by field so a bare URL cannot consume later columns.
  const text = file.text === undefined ? undefined : extension === '.csv'
    ? file.text.replace(/"(?:[^"]|"")*"|[^,"\r\n]+/g, (field) => replaceLinks(field)).trim()
    : redactChatLinks(file.text);
  if (file.text !== undefined && !text) throw new LinkWarning(missingLink);
  const worksheets = file.worksheets?.map(({ name, rows }, index) => ({
    name: redactChatLinks(name) || '工作表 ' + (index + 1),
    rows: rows.map(({ number, cells }) => ({
      number, cells: cells.map((cell) => ({ ...cell, value: redactChatLinks(cell.value) })),
    })),
  }));
  return { ...file, ...(text === undefined ? {} : { text }), ...(worksheets ? { worksheets } : {}) };
}

function buildLink(url: URL) {
  return /(?:^|\.)testflight\.apple\.com\.?$/i.test(url.hostname) || packageExtensions.has(pathExtension(url.pathname));
}

interface LinkTransport {
  get?: (url: URL, options: RequestOptions, handle: (response: IncomingMessage) => void) => ClientRequest;
  resolve?: (hostname: string) => Promise<LookupAddress[]>;
}

function fetchLink(url: URL, signal: AbortSignal, transport: LinkTransport) {
  const resolveHost = transport.resolve ?? ((hostname) => lookup(hostname, { all: true, verbatim: true }));
  return new Promise<IncomingMessage>((resolve, reject) => {
    const request = (transport.get ?? get)(url, {
      agent: false, signal, headers: { 'Accept-Encoding': 'identity' },
      lookup(hostname, options, callback) {
        void resolveHost(hostname).then((addresses) => {
          const [first] = addresses;
          if (!first || addresses.some(({ address, family }) => !publicAddress(address, family))) {
            callback(new LinkWarning(invalidLink), '');
          } else if (options.all) {
            callback(null, addresses);
          } else {
            callback(null, first.address, first.family);
          }
        }, (error: Error) => callback(error, ''));
      },
    }, resolve);
    request.once('error', reject);
  });
}

function htmlText(bytes: Buffer, contentType: string): string {
  const charset = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType)?.[1]
    ?? /charset\s*=\s*["']?([\w-]+)/i.exec(bytes.subarray(0, 1_024).toString('ascii'))?.[1]
    ?? 'utf-8';
  let html: string;
  try { html = new TextDecoder(charset, { fatal: true }).decode(bytes); }
  catch { throw new LinkWarning(missingLink); }
  const chunks: string[] = [];
  const excluded = new Set(['head', 'script', 'style', 'template', 'noscript', 'svg', 'iframe', 'textarea']);
  const block = /^(?:address|article|aside|blockquote|br|div|footer|h[1-6]|header|hr|li|main|nav|p|pre|section|table|td|th|tr)$/;
  let position = 0;
  let hasPassword = false;
  while (position < html.length) {
    const start = html.indexOf('<', position);
    if (start < 0) { chunks.push(html.slice(position)); break; }
    chunks.push(html.slice(position, start));
    if (html.startsWith('<!--', start)) {
      const end = html.indexOf('-->', start + 4);
      position = end < 0 ? html.length : end + 3;
      continue;
    }
    const marker = /^<\/?([a-z][a-z0-9:-]*)\b/i.exec(html.slice(start, start + 100));
    if (!marker && html[start + 1] !== '!') {
      chunks.push('<');
      position = start + 1;
      continue;
    }
    let end = start + 1;
    let quote: string | undefined;
    for (; end < html.length; end++) {
      const character = html[end];
      if (quote) {
        if (character === quote) quote = undefined;
      } else if (character === '>' || character === '<') break;
      else if (character === '"' || character === "'") quote = character;
    }
    const token = html.slice(start, end);
    position = html[end] === '<' ? end : end + 1;
    const name = marker?.[1].toLowerCase();
    if (!name) continue;
    if (name === 'input' && /\btype\s*=\s*(?:"password"|'password'|password\b)/i.test(token)) hasPassword = true;
    if (excluded.has(name) && !token.startsWith('</')) {
      const closing = new RegExp('</' + name + '\\s*>', 'gi');
      closing.lastIndex = position;
      position = closing.exec(html)?.index ?? html.length;
    }
    if (block.test(name)) chunks.push('\n');
  }
  const entities: Record<string, string> = { amp: '&', apos: "'", gt: '>', lt: '<', nbsp: ' ', quot: '"', ndash: '–', mdash: '—' };
  const decoded = chunks.join('').replace(/&(#x[\da-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (literal, key: string) => {
    if (key[0] !== '#') return Object.hasOwn(entities, key) ? entities[key] : literal;
    const hex = key[1]?.toLowerCase() === 'x';
    const point = Number.parseInt(key.slice(hex ? 2 : 1), hex ? 16 : 10);
    return point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff) ? String.fromCodePoint(point) : '';
  }).replace(/[ \t]+/g, ' ').replace(/\n\s*\n/g, '\n').trim();
  if (hasPassword && decoded.length < 600) throw new LinkWarning('链接需要登录。请下载资料后上传，或粘贴测试步骤。');
  if (!decoded || /^(?:access denied|unauthorized|sign in|log in|请登录|访问受限)[.!。！\s]*$/i.test(decoded)) throw new LinkWarning(missingLink);
  if (decoded.length > maxText) throw new LinkWarning('网页正文超过 30,000 个字符。请粘贴相关用例或上传裁剪后的文件。');
  return decoded;
}

async function loadLink(name: string, source: string, transport: LinkTransport): Promise<ChatFile> {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    let url = publicHttps(source);
    for (let count = 0; ; count++) {
      if (buildLink(url)) throw new LinkWarning(installLink);
      const response = await fetchLink(url, signal, transport);
      try {
        if (response.statusCode && redirects.has(response.statusCode)) {
          if (count === maxRedirects || !response.headers.location) throw new LinkWarning(missingLink);
          url = publicHttps(response.headers.location, url);
          continue;
        }
        if (response.statusCode !== 200) throw new LinkWarning(missingLink);
        const contentType = response.headers['content-type'] ?? '';
        const mime = contentType.split(';')[0].trim().toLowerCase();
        const extension = responseExtension(url, mime, response.headers['content-disposition'] ?? '');
        if (Number(response.headers['content-length']) > maxBytes) throw new LinkWarning('链接文件超过 3 MB。请提供较小的文件或粘贴相关用例。');
        const encoding = response.headers['content-encoding']?.trim().toLowerCase();
        if (encoding && encoding !== 'identity') throw new LinkWarning(missingLink);
        const parts: Buffer[] = [];
        let size = 0;
        for await (const chunk of response) {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          size += bytes.length;
          if (size > maxBytes) throw new LinkWarning('链接文件超过 3 MB。请提供较小的文件或粘贴相关用例。');
          parts.push(bytes);
        }
        const bytes = Buffer.concat(parts, size);
        if (mime === 'text/html' || mime === 'application/xhtml+xml'
          || /^\s*(?:<!doctype\s+html\b|<(?:html|head|body)\b)/i.test(bytes.subarray(0, 512).toString('utf8'))) {
          const text = redactChatLinks(htmlText(bytes, contentType));
          if (!text) throw new LinkWarning(missingLink);
          return { name, status: 'read', text };
        }
        const [file] = await readChatFiles([{ name: name + extension, mimeType: mime, content: bytes.toString('base64') }]);
        return sanitizeDownloadedFile(file, extension);
      } finally {
        response.destroy();
      }
    }
  } catch (error) {
    return { name, status: 'warning', message: error instanceof LinkWarning ? error.message
      : signal.aborted ? '读取链接超时。请重试，或下载资料后上传。' : missingLink };
  }
}

export async function readChatLinks(input: string, transport: LinkTransport = {}): Promise<{ text: string; files: ChatFile[] }> {
  const sources = new Set<string>();
  let excess = false;
  const text = replaceLinks(input, (raw) => {
    const parsed = raw.length <= maxLinkLength ? URL.parse(raw) : null;
    if (parsed) parsed.hash = '';
    const key = parsed && !/[\s\\\p{Cc}]/u.test(raw) ? parsed.href : raw;
    if (sources.has(key)) return;
    if (sources.size < maxLinks) sources.add(key);
    else excess = true;
  }).trim();
  const files = await Promise.all([...sources].map((url, index) => loadLink('测试资料链接 ' + (index + 1), url, transport)));
  if (excess) files.push({ name: '其余测试资料链接', status: 'warning', message: '每条消息最多读取 3 个链接。请将其余链接分开发送。' });
  return { text, files };
}
