// Use the same cases in the clipboard prompt and the downloadable Markdown.
export const linearExample = `## HH-APP-001 · 打开搜索页
1. 点击「搜索」。
通过条件：检查「搜索历史」可见。`;

export const branchExample = `## HH-APP-002 · 按绑定状态检查设备管理
如果可见「尚未绑定」：
1. 检查「添加设备」可见。
如果可见「设备已连接」：
1. 检查「查看设备」可见。
汇合后：
通过条件：检查「设备管理」可见。`;

export const authoringExample = linearExample + '\n\n' + branchExample + '\n';

export const branchInstructions = '同一步有两种互斥状态时，用两行“如果可见「页面标志」：”分别写各自的步骤，再用“汇合后：”写公共步骤和通过条件。页面标志须来自素材。多个条件都要满足时，连续写检查。一次执行只覆盖现场命中的路径。要测全两条路径，分别准备两种起点，各写一条用例。同一个 Markdown 文件可以放多条用例，每条用例使用独立的二级标题。';
// Preserve path headings before the general Markdown importer strips headings.
export function branchHeading(raw: string): string | undefined {
  const line = raw.trim().replace(/^(?:#{3,6}\s+|[-*+]\s+)/u, '').replaceAll('**', '');
  if (/^(?:(?:如果|若)可见「[^「」\n]+」|汇合(?:后)?)\s*[：:]?$/u.test(line)) return line.replace(/\s*[：:]?$/u, '：');
  if (/^(?:(?:如果|若)可见.*[：:]$|(?:否则|分支)[：:])/u.test(line)) return line;
}
export const hasBranchSyntax = (text: string) => /(?:如果|若)可见|汇合|否则|分支/u.test(text) && text.split('\n').some(branchHeading);
export const describesBranch = (text: string) => /(?:如果|若|当)[^。\n]{1,100}[^。]{0,180}否则/u.test(text);
