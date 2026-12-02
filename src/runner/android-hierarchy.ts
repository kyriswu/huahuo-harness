import { SaxesParser } from 'saxes';
import type { JobStep, Locator } from '../shared/protocol.js';

interface Bounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

interface AndroidNode {
  parent: number;
  packageName: string;
  className: string;
  resourceId?: string;
  description?: string;
  text?: string;
  bounds: Bounds;
}

type AndroidHierarchy = readonly AndroidNode[];

const huaHuoAppId = 'com.hangzhouchuda.huahuoai';
const loginLabels = new Map([
  ['请输入手机号', '+86'],
  ['请输入验证码', '验证码'],
]);

function readBounds(value: string | undefined): Bounds | undefined {
  const match = value?.match(/^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/);
  if (!match) return undefined;
  const [left, top, right, bottom] = match.slice(1).map(Number);
  if (![left, top, right, bottom].every(Number.isSafeInteger) || right <= left || bottom <= top) return undefined;
  return { left, top, right, bottom };
}

export function readAndroidHierarchy(xml: string): AndroidHierarchy | undefined {
  if (typeof xml !== 'string' || xml.length > 2_000_000) return undefined;
  const nodes: AndroidNode[] = [];
  const ancestors: { id: number; hidden: boolean }[] = [];
  let nextId = 0;
  const parser = new SaxesParser({ xmlns: false });
  parser.on('doctype', () => { throw new Error('Unsupported Android hierarchy document type'); });
  parser.on('opentag', ({ name, attributes }) => {
    const parent = ancestors.at(-1);
    if ((!parent && name !== 'hierarchy') || ancestors.length >= 128) {
      throw new Error('Unsupported Android hierarchy structure');
    }
    const hidden = parent?.hidden === true || attributes.displayed === 'false' || attributes['visible-to-user'] === 'false';
    ancestors.push({ id: nextId++, hidden });
    if (!parent || hidden || !attributes.package) return;

    const bounds = readBounds(attributes.bounds);
    if (!bounds) return;
    nodes.push({
      parent: parent.id,
      packageName: attributes.package,
      className: attributes.class ?? name,
      resourceId: attributes['resource-id'],
      description: attributes['content-desc'],
      text: attributes.text,
      bounds,
    });
  });
  parser.on('closetag', () => { ancestors.pop(); });
  try {
    parser.write(xml).close();
    return nodes;
  } catch {
    return undefined;
  }
}

export function readAndroidLabelSelector(value: string): string | undefined {
  return value.match(/^new UiSelector\(\)\.text\("([^";\\]*)"\);new UiSelector\(\)\.description\("\1"\)$/)?.[1];
}

function hasLabel(node: AndroidNode, label: string): boolean {
  return node.text === label || node.description === label;
}

function matchesLocator(node: AndroidNode, target: Locator, appId: string, label?: string): boolean {
  switch (target.using) {
    case 'id':
      return node.resourceId === target.value || node.resourceId === `${appId}:id/${target.value}`;
    case 'accessibility id':
      return node.description === target.value;
    default:
      return label !== undefined && hasLabel(node, label);
  }
}

function hasLoginField(nodes: AndroidHierarchy, prefix: string): boolean {
  const landmarks = nodes.filter((node) => node.className !== 'android.widget.EditText');
  const headings = landmarks.filter((node) => hasLabel(node, '验证码登录'));
  const prefixes = landmarks.filter((node) => hasLabel(node, prefix));
  if (headings.length !== 1 || prefixes.length !== 1) return false;

  const [heading] = headings;
  const [landmark] = prefixes;
  if (heading.parent !== landmark.parent || heading.bounds.bottom > landmark.bounds.top) return false;
  const centerY = (landmark.bounds.top + landmark.bounds.bottom) / 2;
  const fields = nodes.filter(({ className, parent, bounds }) => className === 'android.widget.EditText'
    && parent === landmark.parent && bounds.left >= landmark.bounds.right
    && bounds.top <= centerY && centerY < bounds.bottom);
  return fields.length === 1;
}

export function matchAndroidStep(hierarchy: AndroidHierarchy, appId: string, step: JobStep): boolean | undefined {
  if (step.action === 'tap') return undefined;
  const { target } = step;
  const label = target.using === '-android uiautomator' ? readAndroidLabelSelector(target.value) : undefined;
  if (label === undefined && target.using !== 'id' && target.using !== 'accessibility id') return undefined;

  const nodes = hierarchy.filter((node) => node.packageName === appId);
  const matches = nodes.filter((node) => matchesLocator(node, target, appId, label));
  if (matches.length > 1) return undefined;
  if (step.action === 'assertText') return matches[0]?.text === step.expectedText;
  if (matches.length === 1) return true;

  // Flutter draws these hints without always exposing them in Android's accessibility tree.
  const prefix = appId === huaHuoAppId && label !== undefined ? loginLabels.get(label) : undefined;
  return prefix !== undefined && hasLoginField(nodes, prefix);
}
