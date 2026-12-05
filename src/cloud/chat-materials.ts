import { hasBranchSyntax } from './branch-authoring.js';
import { maxCaseSourceChars } from '../shared/protocol.js';
import { extname } from 'node:path';
import { idSchema } from '../shared/protocol.js';
import { worksheetRowText, type ChatFile, type ChatWorksheet } from './chat-files.js';

export type MaterialCase = { id: string; title?: string; text: string; sourceName?: string };
type Material = Omit<MaterialCase, 'id'> & { originalId?: string };
type TableRow = { number: number; cells: ReadonlyMap<number, string> };
type ColumnKind = 'title' | 'id' | 'steps' | 'expected' | 'detail';

export class ChatMaterialLimitError extends Error {
  override name = 'ChatMaterialLimitError';
}

const standardizedCaseHeading = /^([A-Z][A-Z0-9_.:-]{1,126}-\d+|case-\d+)\s*(?:[·.、-])\s*(.+)/i;
const ancillaryHeading = /^(?:覆盖清单|范围(?:和策略)?|生成说明|执行策略|素材来源|来源索引|需确认事项|未确认事项|执行约定|版本说明|测试数据(?:与环境)?|报告规则|术语|需求原文|附录)$/;
const wrapper = /^(?:(?:请|帮我|麻烦)?\s*(?:(?:按|根据|照着?)\s*(?:这份|这个)?\s*(?:附件(?:中(?:的)?|里的?)?|文件|表格|文档)(?:的)?\s*)?(?:执行|运行|跑(?:一?下)?|测试|验证)\s*(?:这(?:些|批|份)\s*)?(?:(?:附件(?:中(?:的)?|里的?)?|文件|表格|文档)(?:的)?\s*)?(?:所有\s*)?(?:(?:测试)?用例)?)[。！!，,:：\s]*$/;
const aliases: Record<ColumnKind, RegExp> = {
  title: /^(?:用例(?:名称|标题)?|测试(?:用例|项|点|场景|名称|标题)|功能点|场景|名称|标题|case(?:name|title)?|test(?:case(?:name|title)?|scenario|name|title)|scenario|title)$/,
  id: /^(?:用例(?:编号|id)|测试编号|编号|序号|case(?:id|number|no)|testcaseid|id)$/,
  steps: /^(?:测试步骤|操作步骤|用例步骤|执行步骤|步骤|操作|动作|teststeps?|actions?|steps?|procedure)$/,
  expected: /^(?:预期(?:结果|表现)?|期望(?:结果|表现)?|检查点|验证点|expected(?:results?|outcomes?)?|assertions?)$/,
  detail: /^(?:功能模块|模块|前置条件|测试前提|测试数据|实际结果|备注|描述|优先级|平台|module|preconditions?|testdata|actualresults?|notes?|description|priority|platform)$/,
};

function columnKind(label: string) {
  const key = label.toLowerCase().replace(/[\s_\-:：]/g, '');
  return (Object.keys(aliases) as ColumnKind[]).find((kind) => aliases[kind].test(key));
}

function qaHeader(row: TableRow) {
  const labels = [...row.cells.values()].map(columnKind).filter(Boolean);
  return new Set(labels).size >= 2 && labels.some((kind) => kind === 'title' || kind === 'steps' || kind === 'expected');
}

function tableCase(header: TableRow, row: TableRow, sourceName: string, context = ''): Material {
  const columns = [...new Set([...header.cells.keys(), ...row.cells.keys()])].sort((a, b) => a - b);
  let title: string | undefined;
  let originalId: string | undefined;
  const fields = columns.flatMap((column) => {
    const label = header.cells.get(column)?.trim();
    const value = row.cells.get(column) ?? '';
    const kind = label ? columnKind(label) : undefined;
    if (kind === 'title' && value.trim() && !title) title = value.trim();
    if (kind === 'id' && label && !/^(?:序号|编号|id)$/.test(label.toLowerCase()) && !originalId) {
      originalId = idSchema.safeParse(value.trim()).data;
    }
    return label || value.trim() ? [`${label || `第 ${column} 列`}：${value}`] : [];
  });
  return { title, originalId, text: [context, fields.join('\n')].filter(Boolean).join('\n'), sourceName };
}

function worksheetCases(fileName: string, worksheet: ChatWorksheet, includeUnstructured: boolean): Material[] {
  const source = `${fileName} · ${worksheet.name}`;
  const rows = worksheet.rows.filter((row) => row.cells.some((cell) => cell.value.trim()));
  const headerIndex = rows.findIndex((row) => qaHeader({
    number: row.number,
    cells: new Map(row.cells.map(({ column, value }) => [column, value])),
  }));
  if (headerIndex < 0 || headerIndex === rows.length - 1) {
    return includeUnstructured && rows.length ? [{ text: rows.map(worksheetRowText).join('\n'), sourceName: source }] : [];
  }
  const toRow = ({ number, cells }: typeof rows[number]) => ({
    number, cells: new Map(cells.map(({ column, value }) => [column, value])),
  });
  const context = rows.slice(0, headerIndex).map(worksheetRowText).join('\n');
  const header = toRow(rows[headerIndex]);
  return rows.slice(headerIndex + 1).map((row) => tableCase(header, toRow(row), `${source}!${row.number}`, context));
}

function rowFromValues(number: number, values: string[]): TableRow {
  return { number, cells: new Map(values.map((value, index) => [index + 1, value])) };
}

function delimitedRows(text: string, delimiter: string) {
  const rows: TableRow[] = [];
  let values: string[] = [];
  let value = '';
  let quoted = false;
  let closedQuote = false;
  let number = 1;
  let start = 1;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quoted) {
      if (char === '"' && text[index + 1] === '"') { value += char; index++; }
      else if (char === '"') { quoted = false; closedQuote = true; }
      else { value += char; if (char === '\n' || (char === '\r' && text[index + 1] !== '\n')) number++; }
    } else if (char === delimiter || char === '\r' || char === '\n') {
      values.push(value);
      value = '';
      closedQuote = false;
      if (char !== delimiter) {
        rows.push(rowFromValues(start, values));
        values = [];
        if (char === '\r' && text[index + 1] === '\n') index++;
        start = ++number;
      }
    } else if (char === '"' && !value && !closedQuote) {
      quoted = true;
    } else if (closedQuote || char === '"') {
      return undefined;
    } else {
      value += char;
    }
  }
  if (quoted) return undefined;
  rows.push(rowFromValues(start, [...values, value]));
  return rows;
}

function delimitedCases(text: string, name: string, delimiter: string): Material[] | undefined {
  const rows = delimitedRows(text, delimiter)?.filter((row) => [...row.cells.values()].some((value) => value.trim()));
  const header = rows?.[0];
  if (!header || !rows || rows.length < 2 || !qaHeader(header)) return undefined;
  return rows.slice(1).map((row) => tableCase(header, row, `${name}:${row.number}`));
}

/** Retain line numbers and ignore syntax inside fenced examples. */
function sourceLines(text: string) {
  let fence: string | undefined;
  return text.split(/\r?\n/).map((line) => {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    const code = Boolean(fence || marker);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined;
    }
    return { line, code };
  });
}

/** A standalone unsigned case sheet can be pasted in place of uploading its .md file. */
export function pastedCaseDocument(text: string): { instruction: string; markdown: string } | undefined {
  if (!text.includes('##')) return;
  const lines = sourceLines(text);
  const first = lines[0].line;
  let start = 0;
  if (!/^#{1,2}[ \t]+/.test(first)) {
    // Keep only a separate run command, never arbitrary prose, as operator authority.
    if (!/^(?:请)?(?:在\s*(?:iOS|iPhone|Android|安卓)\s*上)?(?:直接)?(?:执行|运行)(?:附件|以下用例|下列用例)(?:[，,。；;！!].*)?$/iu.test(first)) return;
    start = 1;
    while (start < lines.length && !lines[start].line.trim()) start++;
  }
  const opening = lines[start]?.line ?? '';
  const firstSection = /^#[ \t]+\S/.test(opening)
    ? lines.slice(start + 1).find(({ line, code }) => !code && /^#{1,2}[ \t]+/.test(line))?.line : opening;
  const title = /^##[ \t]+(.+)/.exec(firstSection ?? '')?.[1];
  if (!title || !standardizedCaseHeading.test(title)) return;
  return { instruction: start ? first : '', markdown: lines.slice(start).map(({ line }) => line).join('\n') };
}

function pipeCells(line: string) {
  const cells = [''];
  let delimiter = false;
  let code = '';
  const trimmed = line.trim();
  for (let index = 0; index < trimmed.length; index++) {
    const character = trimmed[index];
    if (character === '\\' && trimmed[index + 1] === '|') {
      cells[cells.length - 1] += '|';
      index++;
    } else if (character === '`') {
      const run = /^`+/.exec(trimmed.slice(index))![0];
      if (!code || code === run) code = code ? '' : run;
      cells[cells.length - 1] += run;
      index += run.length - 1;
    } else if (character === '|' && !code) {
      delimiter = true;
      cells.push('');
    } else {
      cells[cells.length - 1] += character;
    }
  }
  if (!delimiter) return undefined;
  if (trimmed.startsWith('|')) cells.shift();
  if (trimmed.endsWith('|') && cells.at(-1) === '') cells.pop();
  return cells.map((value) => value.trim());
}

function markdownTableCases(
  lines: ReturnType<typeof sourceLines>, sourceName?: string, offset = 0, prefix = '',
): Material[] | undefined {
  const tables: { start: number; end: number; header: TableRow; rows: TableRow[] }[] = [];
  for (let index = 0; index < lines.length - 2; index++) {
    if (lines[index].code || lines[index + 1].code) continue;
    const headerCells = pipeCells(lines[index].line);
    const divider = pipeCells(lines[index + 1].line);
    if (!headerCells || divider?.length !== headerCells.length || !divider.every((cell) => /^:?-{3,}:?$/.test(cell))) continue;
    const header = rowFromValues(offset + index + 1, headerCells);
    if (!qaHeader(header) || headerCells.some((value) => /^(?:目标|控件)\s*[\/／]\s*(?:数据|输入)$/.test(value))) continue;
    const rows: TableRow[] = [];
    let end = index + 2;
    for (; end < lines.length && !lines[end].code; end++) {
      const values = pipeCells(lines[end].line);
      if (!values) break;
      if (values.some((value) => value.trim())) rows.push(rowFromValues(offset + end + 1, values));
    }
    if (rows.length) tables.push({ start: index, end, header, rows });
    index = end - 1;
  }
  if (!tables.length) return undefined;
  const outside = lines.filter((_, index) => tables.every(({ start, end }) => index < start || index >= end))
    .map(({ line }) => line).join('\n').trim();
  const context = [prefix, outside].filter(Boolean).join('\n');
  return tables.flatMap(({ header, rows }) => rows.map((row) =>
    tableCase(header, row, sourceName ? `${sourceName}:${row.number}` : `消息第 ${row.number} 行`, context)));
}

// A numbered handoff followed by a check on its resulting page is one journey.
export function continuesAfterHandoff(text: string) {
  const items = text.split(/\r?\n/).map(line => /^\s*\d+[.、)）]\s*(.+)/u.exec(line)?.[1]).filter((line): line is string => Boolean(line));
  const index = items.findIndex(line => /^(?:等待人工|请求人工)\s*「/u.test(line));
  return index >= 0 && items.slice(index + 1).some(line => /^(?:检查|核对|验证|断言|等待|点击|然后|接着)/u.test(line));
}

function textCases(text: string, sourceName?: string, includeUnstructured = true): Material[] | undefined {
  const lines = sourceLines(text);
  const branched = hasBranchSyntax(text);
  const headings = lines.flatMap(({ line, code }, index) => {
    const heading = code ? null : /^ {0,3}(#{1,6})\s+(.+)$/.exec(line);
    if (!heading) return [];
    const title = heading[2].replace(/\s+#+\s*$/, '').trim();
    const kind = columnKind(title);
    if (kind === 'steps' || kind === 'expected' || kind === 'detail') return [];
    return [{ index, depth: heading[1].length, title }];
  });
  const caseSections = headings.filter(({ depth, title }) => standardizedCaseHeading.test(title)
    || (branched && depth === 2 && !ancillaryHeading.test(title)));
  if (caseSections.length) {
    const depth = Math.min(...caseSections.map((heading) => heading.depth));
    const sections = caseSections.filter((heading) => heading.depth === depth);
    return sections.map(({ index, title }) => {
      const match = standardizedCaseHeading.exec(title);
      const next = headings.find((heading) => heading.index > index && heading.depth <= depth);
      const section = lines.slice(index, next?.index).map(({ line }) => line).join('\n').trim();
      return {
        title: match ? match[2].trim() : title, originalId: match?.[1], text: section,
        sourceName: sourceName ? `${sourceName}:${index + 1}` : `用例 ${match?.[1] || title}`,
      };
    });
  }
  const sourceHeadings = headings.filter(({ title }) => !ancillaryHeading.test(title));
  let depth = Math.min(...sourceHeadings.map((heading) => heading.depth));
  const outer = sourceHeadings.filter((heading) => heading.depth === depth);
  if (outer.length === 1 && sourceHeadings.length > 1 && sourceHeadings[0] === outer[0] && depth === 1) {
    depth = Math.min(...sourceHeadings.slice(1).map((heading) => heading.depth));
  }
  const subsections = sourceHeadings.filter((heading) => heading.depth === depth);
  if (subsections.length > 1 && (includeUnstructured || subsections.every(({ title }) => /用例|测试|场景|case/i.test(title)))) {
    return blocks(subsections, true);
  }
  const rows = markdownTableCases(lines, sourceName);
  if (rows) return rows;
  if (subsections.length === 1 && (includeUnstructured || /用例|测试|场景|case/i.test(subsections[0].title))) return blocks(subsections);

  // A statement with numbered actions followed by an expectation is one case.
  // Split lists only when the opening item or explicit case labels establish independence.
  const items = lines.flatMap(({ line, code }, index) => {
    const item = code ? null : /^( {0,3})(?:\d+[.、)）]|[一二三四五六七八九十]+[、.]|[-*+]\s+)(?:\s*\[[ xX]\])?\s*(\S.*)$/.exec(line);
    return item ? [{ index, indent: item[1].length, title: item[2].trim() }] : [];
  });
  const minIndent = Math.min(...items.map(({ indent }) => indent));
  const top = items.filter(({ indent }) => indent === minIndent);
  const explicit = /^(?:\*\*)?(?:测试用例|用例|场景|test case|case)\s*(?:[:：#]|\d|[A-Z]+-)/i;
  if (branched || continuesAfterHandoff(text)) return [{text, sourceName}];
  const verification = /^(?:检查|确认|验证|核对|断言|等待)/;
  const completeAssertion = /^(?!先).*(?:是否|应当|应该).*(?:显示|可见|存在|出现)/;
  if (top.length > 1 && (top.every(({ title }) => explicit.test(title)) || (
    completeAssertion.test(top[0].title)
    || (verification.test(top[0].title) && top.filter(({ title }) => verification.test(title)).length > 1)
  ))) return blocks(top);

  function blocks(boundaries: { index: number; title: string }[], splitTables = false): Material[] {
    const context = lines.slice(0, boundaries[0].index).map(({ line }) => line).join('\n').trim();
    return boundaries.flatMap(({ index, title }, ordinal) => {
      const section = lines.slice(index, boundaries[ordinal + 1]?.index);
      const tables = splitTables ? markdownTableCases(section, sourceName, index, context) : undefined;
      if (tables) return tables;
      const block = section.map(({ line }) => line).join('\n').trim();
      return [{
        title,
        text: [context, block].filter(Boolean).join('\n'),
        ...(sourceName ? { sourceName: `${sourceName}:${index + 1}` } : {}),
      }];
    });
  }
}

/** Split clear case boundaries in source order. Unstructured pasted prose stays with the chat planner. */
export function splitChatMaterials(text: string, files: ChatFile[], includeUnstructured = true): MaterialCase[] | undefined {
  const named = files.filter((file) => file.status === 'read' && file.text?.trim());
  const pasted = text.trim();
  const materials: Material[] = [];
  if (pasted && (!files.length || !wrapper.test(pasted))) {
    const blocks = textCases(pasted, undefined, includeUnstructured);
    if (blocks) materials.push(...blocks);
    else if (includeUnstructured && named.length) materials.push({ text: pasted });
  }
  for (const file of named) {
    const attachment = file.text!;
    const ext = extname(file.name).toLowerCase();
    const blocks = file.worksheets
      ? file.worksheets.flatMap((worksheet) => worksheetCases(file.name, worksheet, includeUnstructured))
      : ext === '.csv' || ext === '.tsv'
        ? delimitedCases(attachment, file.name, ext === '.csv' ? ',' : '\t')
        : textCases(attachment, file.name, includeUnstructured);
    if (blocks?.length) materials.push(...blocks);
    else if (includeUnstructured) materials.push({ text: attachment, sourceName: file.name });
  }
  if (!materials.length) return undefined;
  if (materials.length > 60) throw new ChatMaterialLimitError('每批最多 60 条用例，请拆分材料后再执行。');
  const originalIds = materials.flatMap(({ originalId }) => originalId ? [originalId] : []);
  const allocated = new Set(originalIds);
  if (new Set(originalIds).size !== originalIds.length) throw new ChatMaterialLimitError('用例编号重复，请确保每条用例的编号唯一。');
  return materials.map(({ text: source, title, sourceName, originalId }, index) => {
    if (source.length > maxCaseSourceChars) {
      throw new ChatMaterialLimitError(`${sourceName || `第 ${index + 1} 条用例`}超过 ${maxCaseSourceChars.toLocaleString('en-US')} 个字符，请拆分这条材料后再执行。`);
    }
    let id = originalId || `case-${index + 1}`;
    if (!originalId) {
      while (allocated.has(id)) id = 'auto-' + id;
      allocated.add(id);
    }
    return {
      id,
      text: source,
      ...(title && title.length <= 160 ? { title } : {}),
      ...(sourceName ? { sourceName } : {}),
    };
  });
}
