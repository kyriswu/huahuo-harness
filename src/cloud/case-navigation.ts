import { isReadOnlyStep, type JobStep, type Locator, type RecoveryPolicy } from '../shared/protocol.js';

export function splitClauses(text: string): string[] {
  return text.match(/(?:“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"|'[^']*'|`[^`]*`|[^，,；;。\n])+/g) ?? [];
}

// Only the current operator directive can grant route discovery. Quoted material,
// a pasted case body and attachments still supply assertions without granting navigation.
export function forbidsNavigation(text: string): boolean {
  return /(?:只|仅)(?:看|检查|核对|验证)(?:当前|本|此)页|(?:不要|禁止|不得|不许|不能|无需|不允许)[^，。；\n]{0,12}(?:导航|跳转|选路|进入|点击|切换页面|找入口)/u.test(text);
}
function operatorDirective(text: string): string {
  return text.split(/^\s*(?:#{1,6}\s|>|\||`{3}|(?:以下(?:是|为))?(?:测试用例|用例原文|需求原文|测试资料|前置条件|附件内容)\s*[:：])/mu, 1)[0];
}
export function delegatesNavigation(text: string): boolean {
  const directive = operatorDirective(text).replace(/「[^」]*」|『[^』]*』|“[^”]*”|"[^"]*"|'[^']*'|`[^`]*`/gu, '页面');
  if (forbidsNavigation(directive)) return false;
  return splitClauses(directive).some(clause =>
    /^(?:\s*(?:请|帮我|帮忙|麻烦|先|再|然后))*\s*(?:找到|找一下|进入|前往)\s*[^\s，。；]{1,80}$/u.test(clause) ||
    /^(?:\s*(?:请|帮我|帮忙|麻烦|先|再|然后))*\s*打开\s*[^\s，。；]{0,65}(?:页|页面|中心|记录|列表|详情|概览|设置|帮助)$/u.test(clause) ||
    /(?:怎么(?:进去|进入|走)|(?:页面)?(?:路径|路线|入口))[^，。；\n]{0,16}(?:由你|自行|自己|现场|你决定)|(?:自行|自己|根据(?:现场|页面|真机))[^，。；\n]{0,12}(?:选路|找入口|选择入口|决定路线)/u.test(clause));
}

export function namedDestination(clause: string): string | undefined {
  const target = /^(?:(?:请|帮我|帮忙|麻烦|先|再|然后|接着|随后)\s*)*(?:进入|前往|找到)\s*(.+)$/u.exec(clause.trim())?.[1].trim();
  if (!target) return;
  const quoted = /^(?:「([^」]+)」|『([^』]+)』|“([^”]+)”|"([^"]+)")$/u.exec(target);
  if (quoted) return quoted.slice(1).find(Boolean);
  if (!/(?:或者|或是|并且|然后|任意|随便)/u.test(target) && /^[\p{L}\p{N}· _-]{1,80}$/u.test(target)) return target;
}

export function navigationScope(instruction: string, steps: readonly JobStep[], textLocator: (value: string) => Locator): Partial<RecoveryPolicy> {
  const destinations = splitClauses(operatorDirective(instruction)).map(namedDestination).filter((v): v is string => !!v);
  if (!destinations.length) return { discoverNavigation: true };
  // An explicit scope contains destinations only. Content assertions after arrival cannot choose another route.
  const ids: string[] = [];
  for (const value of destinations) {
    if (destinations.indexOf(value) !== destinations.lastIndexOf(value)) continue;
    const exact = textLocator(value);
    const matches = steps.filter(s => isReadOnlyStep(s) &&
      s.target.using === exact.using && s.target.value === exact.value);
    if (matches.length === 1) ids.push(matches[0].id);
  }
  if (destinations.length === 1 && ids.length === 1 && ids[0] === steps[0]?.id) return { discoverNavigation: true };
  return ids.length ? { discoverNavigation: true, navigationStepIds: ids } : {};
}
