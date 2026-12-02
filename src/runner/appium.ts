import { challengeMessage } from '../shared/business-alert.js';
import type { Platform } from './discover.ts';

export interface Locator {
  using: 'id' | 'accessibility id' | 'xpath' | 'class name'
    | '-android uiautomator' | '-ios predicate string' | '-ios class chain';
  value: string;
}

interface SessionOptions {
  baseUrl: string;
  platform: Platform;
  deviceId: string;
  appId: string;
  appActivity?: string;
  port?: number;
  signal?: AbortSignal;
  autoLaunch?: boolean;
  deviceOnly?: boolean;
  verifyExisting?: boolean;
  wdaConfigFile?: string;
  wdaBundleId?: string;
  wdaPreinstalled?: boolean;
  wdaBaseUrl?: string;
}

interface Alert {
  kind?: 'permission' | 'passive';
  text: string;
  buttons: string[];
}

interface AndroidAlert {
  kind: 'app' | 'permission' | 'passive';
  text: string;
  buttons: Map<string, string[]>;
}

export class AppiumCommandError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'AppiumCommandError';
    this.code = code;
  }
}

export function isAppiumSessionLost(error: unknown): error is AppiumCommandError & { code: 'invalid session id' | 'no such driver' } {
  return error instanceof AppiumCommandError && (error.code === 'invalid session id' || error.code === 'no such driver');
}

const elementKey = 'element-6066-11e4-a52e-4f735466cecf';
const permissionPackages = new Set([
  'com.android.permissioncontroller',
  'com.google.android.permissioncontroller',
  'com.android.packageinstaller',
  'com.google.android.packageinstaller',
]);
const permissionButtonIds = [
  'permission_allow_button',
  'permission_allow_always_button',
  'permission_allow_foreground_only_button',
  'permission_allow_one_time_button',
  'permission_deny_button',
  'permission_deny_dont_ask_again_button',
];
const appDialogClose = new Set(['关闭', '取消', '稍后', '稍后再说', '以后再说', 'close', 'cancel', 'not now', 'dismiss']);

function loopbackUrl(value: string): string {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol)
    || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    || url.username || url.password || url.search || url.hash) {
    throw new Error('Appium must use a local loopback URL');
  }
  return url.href.replace(/\/+$/, '');
}

function sessionUrl(baseUrl: string, sessionId: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(sessionId)) {
    throw new AppiumCommandError('invalid response', 'Appium did not return a valid session ID');
  }
  return `${loopbackUrl(baseUrl)}/session/${encodeURIComponent(sessionId)}`;
}

type Method = 'GET' | 'POST' | 'DELETE';

async function request<T>(
  url: string,
  method: Method,
  body?: object,
  signal?: AbortSignal,
  timeout = 30_000,
): Promise<T> {
  const limit = AbortSignal.timeout(timeout);
  const response = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body && JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, limit]) : limit,
    redirect: 'error',
  });
  const envelope = await response.json().catch(() => undefined) as {
    value?: T & { error?: string; message?: string };
  } | undefined;
  if (!response.ok || envelope?.value?.error) {
    throw new AppiumCommandError(
      envelope?.value?.error ?? 'appium request failed',
      envelope?.value?.message ?? `Appium returned HTTP ${response.status}`,
    );
  }
  if (!envelope || !Object.hasOwn(envelope, 'value')) {
    throw new AppiumCommandError('invalid response', 'Appium did not return a WebDriver result');
  }
  return envelope.value as T;
}

function capabilities(options: SessionOptions): Record<string, string | number | boolean> {
  const shared = {
    'appium:udid': options.deviceId,
    'appium:noReset': true,
    'appium:newCommandTimeout': 90,
    'appium:autoLaunch': options.deviceOnly ? false : options.autoLaunch ?? true,
    'appium:shouldTerminateApp': false,
  };
  if (options.platform === 'android') {
    return {
      ...shared,
      platformName: 'Android',
      'appium:automationName': 'UiAutomator2',
      'appium:autoGrantPermissions': false,
      'appium:settings[waitForIdleTimeout]': 1000,
      'appium:settings[waitForSelectorTimeout]': 1000,
      'appium:uiautomator2ServerReadTimeout': 15000,
      'appium:ignoreHiddenApiPolicyError': true,
      // These sessions use UiAutomator2 directly. Appium Settings starts a location service.
      'appium:skipDeviceInitialization': true,
      'appium:mockLocationApp': '',
      'appium:skipUnlock': true,
      ...(options.verifyExisting ? { 'appium:skipServerInstallation': true } : {}),
      ...(options.deviceOnly ? {} : {
        'appium:appPackage': options.appId,
        ...(options.appActivity ? { 'appium:appActivity': options.appActivity } : {}),
      }),
      ...(options.port ? { 'appium:systemPort': options.port } : {}),
    };
  }
  return {
    ...shared,
    platformName: 'iOS',
    'appium:automationName': 'XCUITest',
    ...(options.deviceOnly ? {} : { 'appium:bundleId': options.appId }),
    'appium:autoAcceptAlerts': false,
    'appium:autoDismissAlerts': false,
    'appium:screenshotQuality': 0,
    'appium:settings[respectSystemAlerts]': true,
    ...(options.port ? { 'appium:wdaLocalPort': options.port } : {}),
    ...(options.wdaBaseUrl ? { 'appium:wdaBaseUrl': options.wdaBaseUrl } : {}),
    ...(options.wdaPreinstalled || options.verifyExisting
      ? { 'appium:usePreinstalledWDA': true }
      : (options.wdaConfigFile ? { 'appium:xcodeConfigFile': options.wdaConfigFile } : {})),
    ...(options.wdaBundleId ? { 'appium:updatedWDABundleId': options.wdaBundleId } : {}),
  };
}

export class AppiumSession {
  private readonly url: string;
  private readonly options: SessionOptions;

  private constructor(readonly id: string, options: SessionOptions) {
    this.url = sessionUrl(options.baseUrl, id);
    this.options = options;
  }

  static async start(options: SessionOptions): Promise<AppiumSession> {
    const baseUrl = loopbackUrl(options.baseUrl);
    const result = await request<{ sessionId?: string }>(`${baseUrl}/session`, 'POST', {
      capabilities: { alwaysMatch: capabilities(options), firstMatch: [{}] },
    }, options.signal, 150_000);
    if (!result?.sessionId) {
      throw new AppiumCommandError('invalid response', 'Appium did not return a session ID');
    }
    return new AppiumSession(result.sessionId, options);
  }

  async close(): Promise<void> {
    await AppiumSession.closeById(this.options.baseUrl, this.id);
  }

  static async closeById(baseUrl: string, sessionId: string, signal?: AbortSignal): Promise<void> {
    try {
      await request(sessionUrl(baseUrl, sessionId), 'DELETE', undefined, signal);
    } catch (error) {
      if (!isAppiumSessionLost(error)) throw error;
    }
  }

  private request<T>(suffix: string, method: Method, body?: object, limits?: { signal?: AbortSignal; timeout: number }): Promise<T> {
    const sessionSignal = this.options.signal;
    const callerSignal = limits?.signal;
    const signal = sessionSignal && callerSignal
      ? AbortSignal.any([sessionSignal, callerSignal]) : sessionSignal ?? callerSignal;
    return request<T>(`${this.url}${suffix}`, method, body, signal, limits?.timeout);
  }

  private mobile<T>(method: string, args?: object, limits?: { signal?: AbortSignal; timeout: number }): Promise<T> {
    return this.request<T>('/execute/sync', 'POST', {
      script: `mobile: ${method}`,
      args: args ? [args] : [],
    }, limits);
  }

  private appIdentifier(): { appId: string } | { bundleId: string } {
    const { platform, appId } = this.options;
    return platform === 'android' ? { appId } : { bundleId: appId };
  }

  screenshot(): Promise<string> {
    return this.request('/screenshot', 'GET');
  }

  source(): Promise<string> {
    return this.request('/source', 'GET');
  }

  async find(locator: Locator): Promise<string | null> {
    if (locator.using === '-android uiautomator' && /^new UiSelector\(\)\.text\(("[^";\\]*")\);new UiSelector\(\)\.description\(\1\)$/.test(locator.value)) {
      // UiAutomator2 evaluates every selector only for the plural lookup.
      return (await this.findAll(locator))[0] ?? null;
    }
    try {
      const element = await this.request<Record<typeof elementKey, string>>('/element', 'POST', locator);
      return element[elementKey] ?? null;
    } catch (error) {
      if (error instanceof AppiumCommandError && error.code === 'no such element') return null;
      throw error;
    }
  }

  private async findAll(locator: Locator): Promise<string[]> {
    const elements = await this.request<Array<Record<typeof elementKey, string>>>('/elements', 'POST', locator);
    return elements.map((element) => element[elementKey]).filter(Boolean);
  }

  async findUnique(locator: Locator): Promise<string | null> {
    const matches = await this.findAll(locator);
    return matches.length === 1 ? matches[0] : null;
  }

  text(elementId: string): Promise<string> {
    return this.request(`/element/${encodeURIComponent(elementId)}/text`, 'GET');
  }

  displayed(elementId: string): Promise<boolean> {
    return this.request(`/element/${encodeURIComponent(elementId)}/displayed`, 'GET');
  }

  async click(elementId: string): Promise<void> {
    await this.request(`/element/${encodeURIComponent(elementId)}/click`, 'POST', {});
  }

  async foregroundApp(): Promise<string | null> {
    if (this.options.platform === 'android') return this.mobile('getCurrentPackage');
    const info = await this.mobile<{ bundleId: string }>('activeAppInfo');
    return info?.bundleId ?? null;
  }

  async checkDevice(): Promise<boolean> {
    const rect = await this.request<{ width?: number; height?: number } | null>('/window/rect', 'GET');
    return typeof rect?.width === 'number' && rect.width > 0 && typeof rect.height === 'number' && rect.height > 0;
  }

  async isLocked(signal?: AbortSignal): Promise<boolean> {
    const locked = await this.mobile<unknown>('isLocked', undefined, { signal, timeout: 5_000 });
    if (typeof locked !== 'boolean') throw new AppiumCommandError('invalid response', 'Appium did not return a boolean lock status');
    return locked;
  }

  async openLink(url: string): Promise<void> {
    await this.mobile('deepLink', { url });
  }

  appState(): Promise<number> {
    return this.mobile('queryAppState', this.appIdentifier());
  }

  isAppInstalled(): Promise<boolean> {
    return this.mobile('isAppInstalled', this.appIdentifier());
  }

  async activateApp(): Promise<void> {
    await this.mobile('activateApp', this.appIdentifier());
  }

  async launchApp(): Promise<void> {
    if (this.options.platform === 'android') {
      await this.activateApp();
    } else {
      await this.mobile('launchApp', { bundleId: this.options.appId, asAppUnderTest: true });
    }
  }

  private async androidAppAlert(app: string, inspectBusiness: boolean): Promise<AndroidAlert | null> {
    if ((!inspectBusiness && process.env.HARNESS_VISION_RECOVERY !== '1') || !/^[A-Za-z0-9_.-]+$/.test(app)) return null;
    const [panel, duplicate] = await this.findAll({ using: 'id', value: 'android:id/parentPanel' });
    if (!panel || duplicate || !await this.displayed(panel)) return null;

    // Framework AlertDialog places its content and buttons inside sibling panels.
    const owner = `@package='${app}'`;
    const dialog = `//*[@resource-id='android:id/parentPanel' and ${owner}]`;
    const section = (id: string) => `${dialog}/*[@resource-id='android:id/${id}' and ${owner}]`;
    const buttonIds = ['button1', 'button2', 'button3'].map((id) => `@resource-id='android:id/${id}'`).join(' or ');
    const controls = await this.findAll({
      using: 'xpath',
      value: `${section('buttonPanel')}//android.widget.Button[${owner} and @enabled='true' and @clickable='true' and (${buttonIds})]`,
    });
    const buttons = new Map<string, string[]>();
    const otherChoices: string[] = [];
    for (const button of controls) {
      if (!await this.displayed(button)) continue;
      const label = await this.text(button);
      if (appDialogClose.has(label.toLowerCase())) buttons.set(label, [...(buttons.get(label) ?? []), button]);
      else if (label.trim()) otherChoices.push(label);
    }

    const text: string[] = [];
    for (const [panelId, fieldId] of [['topPanel', 'alertTitle'], ['contentPanel', 'message']]) {
      const [field, extra] = await this.findAll({
        using: 'xpath', value: `${section(panelId)}//*[@resource-id='android:id/${fieldId}' and ${owner}]`,
      });
      if (extra) return null;
      if (field && await this.displayed(field)) {
        const value = await this.text(field);
        if (value.trim()) text.push(value);
      }
    }
    const body = [...text, ...otherChoices].join('\n');
    return body ? { kind: buttons.size || otherChoices.length ? 'app' : 'passive', text: body, buttons } : null;
  }

  private async androidAlert(inspectBusiness = false): Promise<AndroidAlert | null> {
    const app = await this.foregroundApp();
    if (!app) return null;
    if (!permissionPackages.has(app)) {
      if (app !== this.options.appId) return null;
      try {
        return await this.androidAppAlert(app, inspectBusiness);
      } catch (error) {
        if (error instanceof AppiumCommandError && ['stale element reference', 'no such element'].includes(error.code)) return null;
        throw error;
      }
    }
    const message = await this.find({ using: 'id', value: `${app}:id/permission_message` });
    const buttons = new Map<string, string[]>();
    if (!message || !await this.displayed(message)) return { kind: 'permission', text: '', buttons };
    const text = await this.text(message);
    for (const resourceId of permissionButtonIds) {
      const button = await this.find({ using: 'id', value: `${app}:id/${resourceId}` });
      if (!button || !await this.displayed(button)) continue;
      const label = await this.text(button);
      if (label) buttons.set(label, [...(buttons.get(label) ?? []), button]);
    }
    return { kind: 'permission', text, buttons };
  }

  async alert(inspectBusiness = false): Promise<Alert | null> {
    if (this.options.platform === 'android') {
      const alert = await this.androidAlert(inspectBusiness);
      return alert && { text: alert.text, buttons: [...alert.buttons.keys()], ...(alert.kind === 'app' ? {} : { kind: alert.kind }) };
    }
    try {
      const text = await this.request<string>('/alert/text', 'GET');
      const buttons = await this.mobile<string[]>('alert', { action: 'getButtons' });
      return { text, buttons };
    } catch (error) {
      if (error instanceof AppiumCommandError && error.code === 'no such alert') return null;
      throw error;
    }
  }

  async clickAlert(buttonLabel: string, expectedText?: string, inspectBusiness = false): Promise<void> {
    if (this.options.platform === 'android') {
      const alert = await this.androidAlert(inspectBusiness);
      const buttons = alert?.buttons.get(buttonLabel);
      if (!alert || challengeMessage(alert.text, [...alert.buttons.keys()], alert.kind) || !buttons || buttons.length !== 1 || (expectedText !== undefined && alert.text !== expectedText)
        || (alert.kind === 'app' && (expectedText === undefined || await this.foregroundApp() !== this.options.appId))) {
        throw new AppiumCommandError('unexpected alert', 'Expected Android alert is no longer visible');
      }
      await this.click(buttons[0]);
      return;
    }
    const alert = await this.alert();
    if (!alert || challengeMessage(alert.text, alert.buttons, alert.kind) || alert.buttons.filter((label) => label === buttonLabel).length !== 1
      || (expectedText !== undefined && alert.text !== expectedText)) {
      throw new AppiumCommandError('unexpected alert', 'Expected iOS alert is no longer visible');
    }
    await this.mobile('alert', { action: 'accept', buttonLabel });
  }
}
