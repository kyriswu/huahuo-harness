import type { CasePermission, CasePicker } from '../shared/protocol.js';

export type CaseSurface = { permission: CasePermission } | { picker: CasePicker };

const permissionKinds: Record<string, CasePermission['kind']> = {
  相机: 'camera', 摄像头: 'camera', 麦克风: 'microphone', 录音: 'microphone',
  定位: 'location', 位置: 'location', 相册: 'photos', 照片: 'photos',
};
const permissionChoices: Record<string, CasePermission['choice']> = {
  允许: 'allow', 拒绝: 'deny', 不允许: 'deny', 仅此一次: 'allowOnce', 仅允许一次: 'allowOnce', 本次使用允许: 'allowOnce', 仅本次允许: 'allowOnce', 允许一次: 'allowOnce',
  使用时允许: 'whileUsing', 使用期间允许: 'whileUsing', 使用应用时允许: 'whileUsing', 使用应用期间允许: 'whileUsing',
  仅在使用该应用时允许: 'whileUsing', 仅在使用中允许: 'whileUsing', 使用该应用时允许: 'whileUsing',
};
const permissionName = Object.keys(permissionKinds).concat(['精确位置', '大致位置', '精确定位', '大致定位']).join('|');
const choiceName = Object.keys(permissionChoices).join('|');
const choice = `[「『“"]?(${choiceName})[」』”"]?`;
const prefix = '(?:(?:如果|若|当|在|必须|验证|检查)?(?:首次|第一次)?(?:申请|弹出|出现|遇到)?(?:系统)?(?:首次|第一次)?)';
const suffix = '(?:的)?(?:权限|授权)(?:申请|请求|弹窗|提示|对话框)?(?:出现|弹出)?(?:时|后)?';
const decision = new RegExp(`^${prefix}(${permissionName})${suffix}(?:则|就)?(?:请选择|选择|点击|点按|选)?[：:]?${choice}$`);
const imperative = new RegExp(`^(?:请)?${choice}(?:系统)?(${permissionName})(?:的)?权限$`);
const picker = /^(?:请)?(?:在|从)?(?:系统)?(文件|照片|图片|相册)(?:选择器|选取器|挑选器)(?:中|里|内)?(?:手动|人工)?(?:选择|选取|选中|选)?(.*)$/u;
const surfaceWords = /权限|授权弹窗|授权请求|(?:文件|照片|图片|相册)(?:选择器|选取器|挑选器)|permission|file picker|photo picker/iu;

export const systemSurfaceIssue = '请写明触发系统弹窗的控件和返回应用后应出现的标志。权限还需注明类型及选择，例如「点击『录音』，麦克风权限选择『拒绝』，检查『录音不可用』可见」。';

export function mentionsSystemSurface(clause: string) {
  return surfaceWords.test(clause);
}

export function systemDecisionControl(value: string) {
  return /^(?:允许|不允许|拒绝|允许一次|仅此一次|仅允许一次|本次使用允许|仅本次允许|仅在使用中允许|使用(?:应用)?(?:时|期间)允许|Allow(?: Once| While Using (?:the )?App)?|Don't Allow|Deny|Only this time|While using the app)$/iu.test(value.trim())
    || /(?:^|:id\/|\/)permission_(?:allow|deny)_/iu.test(value);
}

export function readSystemSurface(clause: string): CaseSurface | undefined {
  const line = clause.trim().replace(/^(?:\d+[.、)]\s*|[-*+]\s+)?(?:然后|接着|再)?\s*/u, '');
  const compact = line.replace(/\s+/gu, '');
  const match = decision.exec(compact);
  const reverse = imperative.exec(compact);
  if (match || reverse) {
    const name = match ? match[1] : reverse![2];
    const accuracy = name.startsWith('精确') ? 'precise' : name.startsWith('大致') ? 'approximate' : undefined;
    const kind = accuracy ? 'location' : permissionKinds[name];
    const choice = permissionChoices[match ? match[2] : reverse![1]];
    if (accuracy && choice === 'deny') return;
    return { permission: { kind, choice, ...(accuracy ? { accuracy } : {}), ...(/首次|第一次|必须|验证|检查/u.test(compact) ? { requirePrompt: true } : {}) } };
  }
  const selection = picker.exec(line);
  if (!selection || /(?:然后|接着|随后|并且?|之后|再)(?:点击|删除|修改|复制|发送|分享|上传|打开|移除|提交)/u.test(selection[2])) return;
  const kind = selection[1] === '文件' ? 'file' : 'photo';
  const item = selection[2].trim();
  // Only an explicitly quoted item name can direct an automatic selection.
  const exact = /^(?:名称为|名为|文件名为|文件名是)?\s*(?:「([^」]+)」|『([^』]+)』|“([^”]+)”|"([^"]+)")$/u.exec(item);
  if (/(?:不要|禁止|不得|别选|不选|无需|不必|取消|退出|放弃|删除|改名|重命名|移动|复制|上传|发送|分享|提交)/u.test(item) && !exact) return;
  const fileName = /^(?:名称为|名为|文件名为|文件名是)?([\p{L}\p{N}_-][\p{L}\p{N}._-]{0,150}\.[a-zA-Z0-9]{1,10})$/u.exec(item)?.[1];
  const label = exact?.slice(1).find(Boolean) ?? fileName;
  if (label && !/(?:任意|随便|(?:第[一二三四五六七八九十0-9]+|任一|某一|一)[张份项个]|最[近新大小]|清晰的|模糊的|符合.{0,20}条件|.*[?*]|any (?:file|photo)|first (?:one|item))/iu.test(label) && !/手动|人工/u.test(line)) {
    return { picker: { kind, label } };
  }
  // A description such as “最新一张” is for the person holding the device.
  const description = exact?.slice(1).find(Boolean) ?? item;
  return { picker: { kind, ...(description ? { description } : {}) } };
}

export function permissionDescription(permission: CasePermission) {
  const kind = { camera: '相机', microphone: '麦克风', location: '位置', photos: '照片' }[permission.kind];
  const choice = { allow: '允许', deny: '拒绝', allowOnce: '仅此一次', whileUsing: '使用应用期间允许' }[permission.choice];
  const prompt = (permission.requirePrompt ? '必须实际出现' : '若出现') + kind + '权限弹窗，';
  const accuracy = permission.accuracy === 'precise' ? '精确位置' : '大致位置';
  return prompt + (permission.accuracy ? '先选「' + accuracy + '」，再' : '') + '选择「' + choice + '」';
}

export function pickerDescription(picker: CasePicker) {
  const kind = picker.kind === 'file' ? '文件' : '照片';
  if (picker.label) return '在系统' + kind + '选择器中选择「' + picker.label + '」';
  return '请在手机的系统' + kind + '选择器中' + (picker.description ? '按要求选择：' + picker.description : '按用例挑选项目');
}
