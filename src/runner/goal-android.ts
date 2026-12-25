import { GoalShell } from './goal-shell.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const execute = promisify(execFile);
type Node = {
  class: string; text?: string; 'content-desc'?: string; center: string; bounds: string;
  interactions?: string[]; state?: string[]; 'resource-id'?: string;
};
export type Control = {
  label: string; kind: string; field: boolean; focused: boolean; x: number; y: number;
  clickable: boolean; focusable: boolean; scrollable: boolean; disabled: boolean;
  bounds: number[]; resource?: string;
};

// A native tooltip and its clickable button can be separate accessibility
// nodes. Only merge an unambiguous pair with identical bounds.
export function mergeControlLabels(controls: Control[]) {
  const groups = new Map<string, Control[]>();
  for (const c of controls) {
    const key = c.bounds.join();
    const group = groups.get(key) ?? [];
    group.push(c);
    groups.set(key, group);
  }
  const merged = new Map<Control, Control>();
  const consumed = new Set<Control>();
  for (const group of groups.values()) {
    if (group.length !== 2) continue;
    const button = group.find(c => c.kind === 'Button' && c.clickable && !c.label);
    const label = group.find(c => !c.clickable && !c.field && !c.scrollable && c.label);
    if (!button || !label) continue;
    merged.set(button, { ...button, label: label.label });
    consumed.add(label);
  }
  return controls.filter(c => !consumed.has(c)).map(c => merged.get(c) ?? c);
}

export class AppBackgrounded extends Error {
  constructor() { super('目标应用已离开前台。'); }
}

export class GoalAndroid {
  constructor(private serial: string, private app: string, private signal: AbortSignal) {}

  private async command(file: string, args: string[]) {
    this.signal.throwIfAborted();
    try {
      return (await execute(file, args, { signal: this.signal, timeout: 12_000, maxBuffer: 10_000_000, encoding: 'buffer' })).stdout;
    } catch {
      throw new Error('手机连接或设备命令失败，请检查无线调试。');
    }
  }

  private session?: GoalShell;

  private adb(...args: string[]) {
    this.signal.throwIfAborted();
    if (args[0] !== 'shell') return this.command('adb', ['-s', this.serial, ...args]);
    this.session ??= new GoalShell(this.serial, this.signal);
    return this.session.run(args.slice(1));
  }

  close() {
    this.session?.close();
  }

  private touchBaseline?: number;

  // Android marks ADB input as virtual (-1). Only compare physical touch
  // event times, without collecting coordinates or keystrokes.
  private async checkTouch() {
    const input = String(await this.adb('shell', 'dumpsys', 'input'));
    const events = input.matchAll(/MotionEvent\(deviceId=\d+, eventTime=(\d+), source=TOUCHSCREEN/g);
    const latest = Math.max(0, ...Array.from(events, event => Number(event[1])));
    if (this.touchBaseline !== undefined && latest > this.touchBaseline) {
      throw new Error('检测到外部触屏操作，已停止本次测试。');
    }
    this.touchBaseline ??= latest;
  }

  async start() {
    await this.checkTouch();
    const info = String(await this.adb('shell', 'dumpsys', 'package', this.app));
    const version = info.match(/versionName=(\S+)/)?.[1];
    const code = info.match(/versionCode=(\d+)/)?.[1];
    if (!version || !code) throw new Error('没有找到指定的安装包。');
    await this.foreground();
    return version + ' (' + code + ')';
  }

  private async open() {
    const component = String(await this.adb('shell', 'cmd', 'package', 'resolve-activity', '--brief', this.app)).trim().split('\n').at(-1);
    if (!component?.startsWith(this.app + '/') || !/^[\w./]+$/.test(component)) throw new Error('无法确认应用入口。');
    await this.adb('shell', 'am', 'start', '-W', '-n', component);
    await sleep(900, undefined, { signal: this.signal });
  }

  private async focused() {
    const window = String(await this.adb('shell', 'dumpsys', 'window'));
    const focus = window.match(/mCurrentFocus=.*/)?.[0];
    if (!focus || /NotificationShade|Keyguard|mDreamingLockscreen=true/.test(focus + ' ' + window.match(/mDreamingLockscreen=\w+/)?.[0])) {
      throw new Error('请先解锁测试手机。');
    }
    return focus.includes(' ' + this.app + '/');
  }

  async foreground() {
    if (await this.focused()) return;
    await this.checkTouch();
    await this.open();
    await this.checkFocus();
  }

  private async checkFocus() {
    if (!await this.focused()) throw new AppBackgrounded();
  }

  async read(): Promise<Control[]> {
    await this.checkFocus();
    const data = await this.command('android', ['layout', '--device=' + this.serial, '--flat', '--no-idle']);
    await this.checkFocus();
    const nodes = JSON.parse(String(data)) as Node[];
    const controls: Control[] = nodes.flatMap(node => {
      const label = [node.text, node['content-desc']].filter(Boolean).join('\n');
      const kind = node.class.split('.').at(-1)!;
      const field = kind === 'EditText' || !!node.interactions?.includes('EDITABLE');
      const center = node.center?.match(/^\[(\d+),(\d+)\]$/);
      const bounds = node.bounds?.match(/\d+/g)?.map(Number);
      const focusable = !!node.interactions?.includes('FOCUSABLE');
      const clickable = !!node.interactions?.includes('CLICKABLE');
      const scrollable = !!node.interactions?.some(i => i.startsWith('SCROLL'));
      if (!center || bounds?.length !== 4 || (!field && !label && !clickable && !scrollable)) return [];
      return [{ label, kind, field, focusable, clickable, scrollable, bounds, resource: node['resource-id'],
        focused: !!node.state?.includes('FOCUSED'), disabled: !!node.state?.includes('DISABLED'),
        x: Number(center[1]), y: Number(center[2]) }];
    });
    return mergeControlLabels(controls);
  }

  async tap(control: Control, anchor?: 'start' | 'center' | 'end') {
    await this.checkTouch();
    await this.checkFocus();
    const [left, top, right, bottom] = control.bounds;
    const height = bottom - top;
    const width = right - left;
    // A wide accessibility node may wrap a small, leading-aligned hit area.
    const position = anchor ?? (control.kind === 'Button' && width > 5 * height ? 'start' : 'center');
    const inset = Math.round(Math.min(width / 4, height));
    const x = position === 'start' ? left + inset : position === 'end' ? right - inset : control.x;
    await this.adb('shell', 'input', 'tap', String(x), String(control.y));
  }

  async scroll(control: Control, direction: 'up' | 'down' | 'left' | 'right') {
    await this.checkTouch();
    await this.checkFocus();
    const [left, top, right, bottom] = control.bounds;
    const dx = Math.round((right - left) * 0.27);
    const dy = Math.round((bottom - top) * 0.27);
    const x = direction === 'left' ? dx : direction === 'right' ? -dx : 0;
    const y = direction === 'up' ? dy : direction === 'down' ? -dy : 0;
    await this.adb('shell', 'input', 'swipe', String(control.x + x), String(control.y + y),
      String(control.x - x), String(control.y - y), '300');
  }

  async type(value: string, previous: string) {
    await this.checkTouch();
    await this.checkFocus();
    if (!/^[a-zA-Z0-9-]{1,96}$/.test(value) || !/^[a-zA-Z0-9-]{0,96}$/.test(previous)) throw new Error('只能输入本轮测试数据。');
    if (previous) {
      await this.adb('shell', 'input', 'keyevent', 'KEYCODE_MOVE_END', ...Array(previous.length).fill('KEYCODE_DEL'));
    }
    await this.checkFocus();
    await this.adb('shell', 'input', 'text', value);
  }

  async enter() {
    await this.checkTouch();
    await this.checkFocus();
    await this.adb('shell', 'input', 'keyevent', 'KEYCODE_ENTER');
  }

  async back() {
    await this.checkTouch();
    await this.checkFocus();
    await this.adb('shell', 'input', 'keyevent', 'KEYCODE_BACK');
  }

  async restart() {
    await this.checkTouch();
    await this.checkFocus();
    await this.adb('shell', 'am', 'force-stop', this.app);
    await this.open();
  }

  async screenshot(dir: string, name: string) {
    await this.checkTouch();
    await this.checkFocus();
    const image = await this.adb('exec-out', 'screencap', '-p');
    await this.checkFocus();
    if (image.readUInt32BE(0) !== 0x89504e47) throw new Error('真机截图不可用。');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, name + '.png'), image, { mode: 0o600, flag: 'wx' });
  }
}
