// A membership offer may be the assertion itself, or evidence of a defect.
// Classify it before any optional popup recovery can change the account or page.
export function isMembershipOffer(text: string, buttons: readonly string[] = []): boolean {
  const offer = /(?:开通|购买|续费|升级(?:为)?|订阅|解锁)\s*(?:VIP|会员)|(?:会员|VIP)\s*(?:专享|专属|已过期|到期|资格不足)|(?:membership|subscription) (?:required|expired)|(?:subscribe|upgrade) to (?:premium|pro|continue)|members[ -]only/i;
  return offer.test(text) || buttons.some(button => offer.test(button));
}

export const membershipReview = '当前显示会员开通提示，原步骤尚未核实。请保留弹窗，只读核对本次测试账号及权益是否有效。';

export function challengeMessage(text: string, buttons: readonly string[], kind?: string): string | undefined {
  if (/(?:use|confirm with|verify with|authenticate (?:with|using)) (?:face id|touch id)|(?:Face ID|Touch ID).{0,10}(?:验证|认证)|(?:请|使用).{0,5}(?:面容 ID|触控 ID|Face ID|Touch ID)|biometric authentication|verify (?:your )?fingerprint|指纹验证|验证指纹|面容识别|面容验证|人脸验证/i.test(text)) return '手机正在请求生物认证，请由本人按测试用例确认。';
  if (kind === 'permission' || [...buttons, ...text.split('\n')].some(button => /^(?:allow(?: once| while using the app| all the time)?|grant permission|同意并继续|允许(?:一次|使用|访问)?|仅此一次|使用时允许|始终允许)$/i.test(button)) || /是否允许|是否同意|请求.{0,12}权限|授予.{0,12}权限|用户协议|隐私政策|would like to (?:access|use)|allow .{1,130}(?: access| to (?:access|use|record|take|send))|permission (?:request|required)|privacy policy|terms of service/i.test(text)) return '手机正在请求授权或同意，请在手机上核对这项请求并按测试用例选择。';
  if (isMembershipOffer(text, buttons)) return membershipReview;
  if ([text, ...buttons].some(label => /确认支付|立即付款|购买确认|完成付款|confirm (?:payment|purchase)|pay now/i.test(label))) return '手机正在请求付款确认。请保留页面并核对用例要求的支付环境。';
}
