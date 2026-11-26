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
  wdaConfigFile?: string;
  wdaBundleId?: string;
}

interface Alert {
  text: string;
  buttons: string[];
}

export class AppiumCommandError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'AppiumCommandError';
    this.code = code;
  }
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

function loopbackUrl(value: string): string {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol)
    || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    || url.username || url.password || url.search || url.hash) {
    throw new Error('Appium must use a local loopback URL');
  }
  return url.href.replace(/\/+$/, '');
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
    'appium:autoLaunch': options.autoLaunch ?? true,
    'appium:shouldTerminateApp': false,
  };
  if (options.platform === 'android') {
    return {
      ...shared,
      platformName: 'Android',
      'appium:automationName': 'UiAutomator2',
      'appium:appPackage': options.appId,
      'appium:autoGrantPermissions': false,
      ...(options.appActivity ? { 'appium:appActivity': options.appActivity } : {}),
      ...(options.port ? { 'appium:systemPort': options.port } : {}),
    };
  }
  return {
    ...shared,
    platformName: 'iOS',
    'appium:automationName': 'XCUITest',
    'appium:bundleId': options.appId,
    'appium:autoAcceptAlerts': false,
    'appium:autoDismissAlerts': false,
    'appium:screenshotQuality': 0,
    'appium:settings[respectSystemAlerts]': true,
    ...(options.port ? { 'appium:wdaLocalPort': options.port } : {}),
    ...(options.wdaConfigFile ? { 'appium:xcodeConfigFile': options.wdaConfigFile } : {}),
    ...(options.wdaBundleId ? { 'appium:updatedWDABundleId': options.wdaBundleId } : {}),
  };
}

export class AppiumSession {
  private readonly url: string;
  private readonly options: SessionOptions;

  private constructor(url: string, options: SessionOptions) {
    this.url = url;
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
    return new AppiumSession(`${baseUrl}/session/${encodeURIComponent(result.sessionId)}`, options);
  }

  async close(): Promise<void> {
    try {
      await request(this.url, 'DELETE');
    } catch (error) {
      if (!(error instanceof AppiumCommandError) || error.code !== 'invalid session id') throw error;
    }
  }

  private request<T>(suffix: string, method: Method, body?: object): Promise<T> {
    return request<T>(`${this.url}${suffix}`, method, body, this.options.signal);
  }

  private mobile<T>(method: string, args?: object): Promise<T> {
    return this.request<T>('/execute/sync', 'POST', {
      script: `mobile: ${method}`,
      args: args ? [args] : [],
    });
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
    try {
      const element = await this.request<Record<typeof elementKey, string>>('/element', 'POST', locator);
      return element[elementKey] ?? null;
    } catch (error) {
      if (error instanceof AppiumCommandError && error.code === 'no such element') return null;
      throw error;
    }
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

  private async androidAlert(): Promise<{ text: string; buttons: Map<string, string[]> } | null> {
    const app = await this.foregroundApp();
    if (!app || !permissionPackages.has(app)) return null;
    const message = await this.find({ using: 'id', value: `${app}:id/permission_message` });
    const buttons = new Map<string, string[]>();
    if (!message || !await this.displayed(message)) return { text: '', buttons };
    const text = await this.text(message);
    for (const resourceId of permissionButtonIds) {
      const button = await this.find({ using: 'id', value: `${app}:id/${resourceId}` });
      if (!button || !await this.displayed(button)) continue;
      const label = await this.text(button);
      if (label) buttons.set(label, [...(buttons.get(label) ?? []), button]);
    }
    return { text, buttons };
  }

  async alert(): Promise<Alert | null> {
    if (this.options.platform === 'android') {
      const alert = await this.androidAlert();
      return alert && { text: alert.text, buttons: [...alert.buttons.keys()] };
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

  async clickAlert(buttonLabel: string, expectedText?: string): Promise<void> {
    if (this.options.platform === 'android') {
      const alert = await this.androidAlert();
      const buttons = alert?.buttons.get(buttonLabel);
      if (!buttons || buttons.length !== 1 || (expectedText !== undefined && alert?.text !== expectedText)) {
        throw new AppiumCommandError('unexpected alert', 'Expected Android permission alert is no longer visible');
      }
      await this.click(buttons[0]);
      return;
    }
    const alert = await this.alert();
    if (!alert || alert.buttons.filter((label) => label === buttonLabel).length !== 1
      || (expectedText !== undefined && alert.text !== expectedText)) {
      throw new AppiumCommandError('unexpected alert', 'Expected iOS alert is no longer visible');
    }
    await this.mobile('alert', { action: 'accept', buttonLabel });
  }
}
