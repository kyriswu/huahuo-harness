import type { RunnerDiagnostic } from '../shared/protocol.js';

export const diagnosticStages: Record<RunnerDiagnostic['stage'], string> = {
  open: '建立会话', reopen: '重建会话', prepare: '准备测试', execute: '执行步骤', close: '关闭会话', resume: '恢复步骤',
};

export const diagnosticSignals: Record<NonNullable<RunnerDiagnostic['timeline']>[number]['signal'], string> = {
  'mac-network-change': 'Mac 检测到网络配置变化', 'device-route-unknown': '设备连接方式暂不可读', 'device-usb': '检测到 USB 连接',
  'device-wifi': '检测到无线连接', 'device-offline': '设备离线', 'device-tunnel-changed': '设备隧道地址已变化',
  'xctest-launch': '开始连接 XCTest', 'xctest-launch-usb': '通过 USB 启动 XCTest', 'xctest-launch-wifi': '通过无线启动 XCTest',
  'runner-started': 'WDA 已启动', 'testmanager-connected': '已连接 testmanagerd', 'proxy-listening': 'Xcode 已监听控制请求',
  'proxy-handled': 'Xcode 已接收控制请求', 'channel-refused': '控制通道被拒绝', 'ide-disconnected': '与 IDE 断开',
  'exit-74': 'WDA 退出 74', 'coredevice-wifi-after-exit': '退出后为无线连接', 'coredevice-wired-after-exit': '退出后为有线连接',
  'coredevice-tunnel-down-after-exit': '退出后 CoreDevice 隧道未连接', 'mac-vpn-active-after-exit': '退出后 Mac 有已连接 VPN',
  'mac-vpn-inactive-after-exit': '退出后 Mac 未发现已连接 VPN', 'host-transport-error': '主机传输报错',
};
