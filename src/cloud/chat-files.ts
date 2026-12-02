import { extname, posix } from 'node:path';
import { Worker } from 'node:worker_threads';
import { isChatCaseDocument, maxChatCaseDocumentChars } from './chat-case-document.js';
import { SaxesParser, type SaxesTagNS } from 'saxes';
import { fromBuffer, type Entry, type ZipFile } from 'yauzl';

export type Upload = { name: string; mimeType: string; content: string };
export type ChatWorksheet = {
  name: string;
  rows: { number: number; cells: { ref: string; column: number; value: string }[] }[];
};
export type ChatFile = {
  name: string;
  status: 'read' | 'warning';
  text?: string;
  message?: string;
  image?: { mimeType: string; data: string };
  worksheets?: ChatWorksheet[];
};

const maxFileBytes = 3 * 1024 * 1024;
const maxText = 30_000;
const maxOfficeBytes = 6 * 1024 * 1024;
const textExtensions = new Set(['.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.yaml', '.yml', '.log']);
const textMimeTypes = new Set(['application/json', 'application/yaml', 'application/x-yaml']);
const validBase64 = /^[A-Za-z0-9+/]*={0,2}$/;

class FileWarning extends Error {}

function decodeUpload(content: string) {
  if (content.length === 0 || content.length % 4 !== 0 || content.length > Math.ceil(maxFileBytes / 3) * 4 || !validBase64.test(content)) {
    throw new FileWarning('文件数据为空、格式有误或超过 3 MB。');
  }
  const bytes = Buffer.from(content, 'base64');
  if (bytes.length > maxFileBytes || bytes.length === 0) throw new FileWarning('文件为空或超过 3 MB。');
  return bytes;
}

function decodeText(bytes: Buffer) {
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
    : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
  const text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text)) throw new FileWarning('文件内容不是可读文本。');
  return text;
}

function sniffImage(bytes: Buffer): string | undefined {
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return undefined;
}

function textBuffer() {
  const chunks: string[] = [];
  let length = 0;
  return {
    append(text: string) {
      length += text.length;
      if (length > maxText) throw new FileWarning('提取出的文本超过 30,000 个字符，请拆分文件后上传。');
      if (text) chunks.push(text);
    },
    get value() { return chunks.join('').trim(); },
  };
}

function openZip(buffer: Buffer) {
  return new Promise<ZipFile>((resolve, reject) => {
    fromBuffer(buffer, { lazyEntries: true, validateEntrySizes: true }, (error, zip) => {
      if (error) reject(error);
      else resolve(zip);
    });
  });
}

async function entryText(zip: ZipFile, entry: Entry, byteBudget: number) {
  const stream = await new Promise<NodeJS.ReadableStream>((resolve, reject) => {
    zip.openReadStream(entry, (error, data) => { if (error) reject(error); else resolve(data); });
  });
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const value of stream) {
    const chunk = Buffer.from(value);
    size += chunk.length;
    if (size > byteBudget) throw new FileWarning('文档解压后内容过大。');
    chunks.push(chunk);
  }
  return decodeText(Buffer.concat(chunks));
}

async function readOfficeParts(buffer: Buffer, wanted: (path: string) => boolean) {
  const zip = await openZip(buffer);
  const parts = new Map<string, string>();
  let remaining = maxOfficeBytes;
  try {
    if (zip.entryCount > 1_000) throw new FileWarning('文档包含过多文件。');
    await new Promise<void>((resolve, reject) => {
      zip.once('error', reject);
      zip.once('end', resolve);
      zip.on('entry', (entry: Entry) => {
        if (!wanted(entry.fileName)) { zip.readEntry(); return; }
        if (entry.uncompressedSize > remaining || parts.has(entry.fileName)) {
          reject(new FileWarning('文档解压后内容过大或存在重复条目。'));
          return;
        }
        entryText(zip, entry, remaining).then((text) => {
          remaining -= entry.uncompressedSize;
          parts.set(entry.fileName, text);
          zip.readEntry();
        }).catch(reject);
      });
      zip.readEntry();
    });
    return parts;
  } finally {
    zip.close();
  }
}

function parseXml(xml: string, handlers: { open?: (tag: SaxesTagNS) => void; close?: (tag: SaxesTagNS) => void; text?: (text: string) => void }) {
  const parser = new SaxesParser({ xmlns: true });
  let depth = 0;
  parser.on('doctype', () => { throw new FileWarning('文档含有不支持的 XML 文档类型声明。'); });
  parser.on('opentag', (tag) => {
    if (++depth > 128) throw new FileWarning('文档的 XML 结构过深。');
    handlers.open?.(tag);
  });
  parser.on('closetag', (tag) => { depth--; handlers.close?.(tag); });
  parser.on('text', (text) => handlers.text?.(text));
  parser.on('cdata', (text) => handlers.text?.(text));
  parser.write(xml).close();
}

async function readDocx(buffer: Buffer) {
  const parts = await readOfficeParts(buffer, (path) => path === 'word/document.xml');
  const document = parts.get('word/document.xml');
  if (!document) throw new FileWarning('没有找到 Word 正文。');
  const output = textBuffer();
  let textField = false;
  parseXml(document, {
    open(tag) {
      if (!tag.uri.includes('wordprocessingml')) return;
      if (tag.local === 't') textField = true;
      if (tag.local === 'tab') output.append('\t');
      if (tag.local === 'br') output.append('\n');
    },
    close(tag) {
      if (!tag.uri.includes('wordprocessingml')) return;
      if (tag.local === 't') textField = false;
      if (tag.local === 'p') output.append('\n');
    },
    text(text) { if (textField) output.append(text); },
  });
  return output.value;
}

function xmlAttribute(tag: SaxesTagNS, name: string) {
  return Object.values(tag.attributes).find((attribute) => attribute.local === name)?.value;
}

function sharedStrings(xml: string | undefined) {
  const result: string[] = [];
  if (!xml) return result;
  let item = '';
  let textField = false;
  parseXml(xml, {
    open(tag) {
      if (tag.local === 'si') item = '';
      if (tag.local === 't') textField = true;
    },
    close(tag) {
      if (tag.local === 't') textField = false;
      if (tag.local === 'si') {
        if (result.length >= 40_000) throw new FileWarning('表格含有过多文本单元格。');
        result.push(item);
      }
    },
    text(text) { if (textField) item += text; },
  });
  return result;
}

function worksheetNames(parts: Map<string, string>) {
  const names = new Map<string, string>();
  const workbook = parts.get('xl/workbook.xml');
  const relationships = parts.get('xl/_rels/workbook.xml.rels');
  if (!workbook || !relationships) return names;
  const targets = new Map<string, string>();
  parseXml(relationships, { open(tag) {
    if (tag.local !== 'Relationship' || xmlAttribute(tag, 'TargetMode') === 'External') return;
    const id = xmlAttribute(tag, 'Id');
    const target = xmlAttribute(tag, 'Target');
    if (!id || !target) return;
    const path = target.startsWith('/') ? posix.normalize(target).slice(1) : posix.join('xl', target);
    if (path.startsWith('xl/worksheets/') && parts.has(path)) targets.set(id, path);
  } });
  parseXml(workbook, { open(tag) {
    if (tag.local !== 'sheet') return;
    const target = targets.get(xmlAttribute(tag, 'id') || '');
    if (target) names.set(target, xmlAttribute(tag, 'name') || target);
  } });
  return names;
}

async function readXlsx(buffer: Buffer) {
  const parts = await readOfficeParts(buffer, (path) => ['xl/workbook.xml', 'xl/_rels/workbook.xml.rels', 'xl/sharedStrings.xml'].includes(path)
    || /^xl\/worksheets\/[^/]+\.xml$/.test(path));
  const strings = sharedStrings(parts.get('xl/sharedStrings.xml'));
  const names = worksheetNames(parts);
  if (!names.size) {
    for (const path of parts.keys()) {
      if (path.startsWith('xl/worksheets/')) names.set(path, posix.basename(path, '.xml'));
    }
  }
  if (names.size > 24) throw new FileWarning('表格含有过多工作表，请拆分后上传。');
  const output = textBuffer();
  const worksheets: ChatWorksheet[] = [];
  for (const [path, name] of names) {
    const rows: ChatWorksheet['rows'] = [];
    let row: ChatWorksheet['rows'][number] | undefined;
    let rowNumber = 0;
    let explicitRowNumber = false;
    let column = 0;
    let ref = '';
    let value = '';
    let type = '';
    let textField = false;
    let started = false;
    parseXml(parts.get(path)!, {
      open(tag) {
        if (tag.local === 'row') {
          const number = xmlAttribute(tag, 'r');
          explicitRowNumber = number !== undefined;
          rowNumber = number === undefined ? rowNumber + 1 : Number(number);
          if (!Number.isInteger(rowNumber) || rowNumber < 1 || rowNumber > 1_048_576) throw new FileWarning('Excel 行号无效。');
          row = { number: rowNumber, cells: [] };
          column = 0;
        }
        if (tag.local === 'c' && row) {
          value = '';
          type = xmlAttribute(tag, 't') || '';
          const address = xmlAttribute(tag, 'r')?.toUpperCase();
          if (address) {
            const match = /^([A-Z]{1,3})([1-9]\d*)$/.exec(address);
            const addressedRow = Number(match?.[2]);
            if (!match || addressedRow > 1_048_576) throw new FileWarning('Excel 单元格地址无效。');
            if (!explicitRowNumber && !row.cells.length) row.number = rowNumber = addressedRow;
            if (addressedRow !== rowNumber) throw new FileWarning('Excel 单元格地址无效。');
            column = 0;
            for (const letter of match[1]) column = column * 26 + letter.charCodeAt(0) - 64;
          } else {
            column++;
          }
          if (column > 16_384 || column <= (row.cells.at(-1)?.column ?? 0)) throw new FileWarning('Excel 单元格列号无效。');
          ref = address || `${columnName(column)}${rowNumber}`;
        }
        if (tag.local === 'v' || (tag.local === 't' && type === 'inlineStr')) textField = true;
      },
      close(tag) {
        if (tag.local === 'v' || tag.local === 't') textField = false;
        if (tag.local === 'c' && row) {
          const cell = type === 's' && /^\d+$/.test(value) ? strings[Number(value)] ?? '' : value;
          row.cells.push({ ref, column, value: cell });
        }
        if (tag.local === 'row' && row) {
          rows.push(row);
          if (row.cells.some((cell) => cell.value.trim())) {
            if (!started) { output.append(`工作表：${name}\n`); started = true; }
            output.append(`${worksheetRowText(row)}\n`);
          }
          row = undefined;
        }
      },
      text(text) { if (textField) value += text; },
    });
    if (started) output.append('\n');
    worksheets.push({ name, rows });
  }
  return { text: output.value, worksheets };
}

function columnName(column: number) {
  let name = '';
  for (let index = column; index > 0; index = Math.floor((index - 1) / 26)) {
    name = String.fromCharCode(65 + (index - 1) % 26) + name;
  }
  return name;
}

export function worksheetRowText(row: ChatWorksheet['rows'][number]) {
  const values = Array<string>(row.cells.at(-1)?.column ?? 0).fill('');
  for (const cell of row.cells) values[cell.column - 1] = cell.value.trim();
  return values.join(' | ');
}

// PDF.js parses untrusted data in a separate worker with a bounded lifetime and heap.
const pdfWorker = `
  const { parentPort, workerData } = require('node:worker_threads');
  (async () => {
    const { getDocument } = await import(workerData.module);
    const task = getDocument({ data: workerData.bytes, isEvalSupported: false, useWasm: false, useSystemFonts: false, stopAtErrors: true, verbosity: 0 });
    try {
      const document = await task.promise;
      if (document.numPages > 40) return { warning: 'PDF 超过 40 页，请拆分后上传。' };
      let text = '';
      for (let number = 1; number <= document.numPages; number++) {
        const page = await document.getPage(number);
        const content = await page.getTextContent();
        for (const item of content.items) {
          if (typeof item.str !== 'string') continue;
          text += item.str + (item.hasEOL ? '\\n' : ' ');
          if (text.length > workerData.maxText) return { warning: 'PDF 提取出的文本超过 30,000 个字符，请拆分后上传。' };
        }
        text += '\\n';
        page.cleanup();
      }
      return { text: text.trim() };
    } finally { await task.destroy(); }
  })().then((result) => parentPort.postMessage(result), () => parentPort.postMessage({ warning: 'PDF 无法读取，可能已加密或损坏。' }));
`;

async function readPdf(buffer: Buffer) {
  if (!buffer.subarray(0, 1024).includes(Buffer.from('%PDF-'))) throw new FileWarning('文件内容不是有效的 PDF。');
  const worker = new Worker(pdfWorker, {
    eval: true,
    workerData: { module: import.meta.resolve('pdfjs-dist/legacy/build/pdf.mjs'), bytes: new Uint8Array(buffer), maxText },
    resourceLimits: { maxOldGenerationSizeMb: 96, maxYoungGenerationSizeMb: 16 },
  });
  let deadline: NodeJS.Timeout | undefined;
  try {
    const result = await new Promise<{ text?: string; warning?: string }>((resolve, reject) => {
      deadline = setTimeout(() => reject(new FileWarning('PDF 解析超时，请拆分文件后重试。')), 8_000);
      worker.once('message', resolve);
      worker.once('error', () => reject(new FileWarning('PDF 无法读取。')));
      worker.once('exit', () => reject(new FileWarning('PDF 解析进程已结束。')));
    });
    if (result.warning) throw new FileWarning(result.warning);
    if (!result.text) throw new FileWarning('PDF 没有可提取的文字。扫描版请上传对应截图或文字。');
    return result.text;
  } finally {
    clearTimeout(deadline);
    await worker.terminate();
  }
}

async function readOne(upload: Upload): Promise<ChatFile> {
  const { name } = upload;
  try {
    const buffer = decodeUpload(upload.content);
    const extension = extname(name).toLowerCase();
    const mimeType = upload.mimeType.toLowerCase().split(';')[0].trim();
    let text: string;
    let worksheets: ChatWorksheet[] | undefined;
    if (extension === '.docx' || mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') text = await readDocx(buffer);
    else if (extension === '.xlsx' || mimeType === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet') ({ text, worksheets } = await readXlsx(buffer));
    else if (extension === '.pdf' || mimeType === 'application/pdf') text = await readPdf(buffer);
    else if (textExtensions.has(extension) || (!extension && mimeType.startsWith('text/')) || textMimeTypes.has(mimeType)) text = decodeText(buffer).trim();
    else {
      const imageType = sniffImage(buffer);
      if (!imageType) return { name, status: 'warning', message: '暂时无法读取此格式。请提供文本、Word、Excel、PDF 或 PNG/JPEG/WebP 图片。' };
      return { name, status: 'read', image: { mimeType: imageType, data: upload.content } };
    }
    if (!text) throw new FileWarning('文件中没有可读取的文字。');
    const recognizedMarkdown = (extension === '.md' || extension === '.markdown' || extension === '.txt') && isChatCaseDocument(text);
    if (text.length > (recognizedMarkdown ? maxChatCaseDocumentChars : maxText)) throw new FileWarning('文件超过字数限制，请拆分后上传。');
    return { name, status: 'read', text, ...(worksheets ? { worksheets } : {}) };
  } catch (error) {
    return { name, status: 'warning', message: error instanceof FileWarning ? error.message : '文件无法读取，请检查格式并重新上传。' };
  }
}

export async function readChatFiles(uploads: Upload[]): Promise<ChatFile[]> {
  const files: ChatFile[] = [];
  for (const upload of uploads) files.push(await readOne(upload));
  return files;
}
