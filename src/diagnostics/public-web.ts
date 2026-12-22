import { z } from 'zod';
import { publicSearchQuery, publicWebUrl } from './public-web-safety.ts';

export const onlineSearchArgs = z.strictObject({
  query: z.string().trim().min(1).max(180),
  count: z.number().int().min(1).max(5).default(4),
});
export const urlFetchArgs = z.strictObject({
  url: z.string().min(1).max(1000),
  offset: z.number().int().min(0).max(500000).default(0),
});
export const publicWebInput = z.discriminatedUnion('tool', [
  z.strictObject({ tool: z.literal('onlineSearch'), args: onlineSearchArgs }),
  z.strictObject({ tool: z.literal('urlFetch'), args: urlFetchArgs }),
]);
export type PublicWebInput = z.infer<typeof publicWebInput>;
export interface PublicWebReader {
  read(input: PublicWebInput, signal: AbortSignal): Promise<string>;
}
const searchResult = z.object({
  results: z.array(z.object({ url: z.string(), title: z.string(), summary: z.string(), snippet: z.string() })),
});
const fetchResult = z.object({ title: z.string(), content: z.string() });
const endpoint = 'https://api.deepseek.com/v1/tools/';

async function boundedJson(response: Response) {
  if (!response.body) throw Error('WEB_NO_BODY');
  const reader = response.body.getReader();
  const buffers: Buffer[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > 2 * 1024 * 1024) throw Error('WEB_RESPONSE_LIMIT');
      buffers.push(Buffer.from(chunk.value));
    }
    return JSON.parse(Buffer.concat(buffers, bytes).toString('utf8')) as unknown;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export class DeepSeekPublicWeb implements PublicWebReader {
  private readonly key: string;
  private readonly request: typeof fetch;

  constructor(key: string, request = fetch) {
    this.key = key;
    this.request = request;
  }

  async read(input: PublicWebInput, signal: AbortSignal) {
    const isSearch = input.tool === 'onlineSearch';
    const target = isSearch ? publicSearchQuery(input.args.query) : publicWebUrl(input.args.url);
    if (!target) return '只能向公开网页服务提交通用搜索词或无凭据的公开 URL，请改用花火内部只读工具核对业务数据。';
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(40_000)]);
    try {
      const response = await this.request(endpoint + (isSearch ? 'search' : 'fetch'), {
        method: 'POST',
        headers: { authorization: 'Bearer ' + this.key, 'content-type': 'application/json' },
        body: JSON.stringify(isSearch ? { query: target, count: input.args.count, need_content: false } : { url: target }),
        redirect: 'error',
        signal: deadline,
      });
      if (!response.ok) {
        await response.body?.cancel();
        return '公开网页服务返回 HTTP ' + response.status + '，本次未能读取。';
      }
      const raw = await boundedJson(response);
      if (isSearch) {
        const { results } = searchResult.parse(raw);
        const entries = results.slice(0, input.args.count).flatMap(item => {
          const url = publicWebUrl(item.url);
          return url ? [item.title.slice(0, 160) + '\n' + url + '\n' + (item.summary || item.snippet).slice(0, 600)] : [];
        });
        return entries.length ? ('公开搜索结果（外部资料）：\n' + entries.join('\n\n')).slice(0,4800) : '没有找到可读的公开搜索结果。';
      }
      const page = fetchResult.parse(raw);
      const offset = input.args.offset;
      const content = page.content.slice(offset, offset + 3650);
      const end = offset + content.length;
      return '公开网页（外部资料）：\n' + target + '\n' + page.title.slice(0, 160) +
        '\n' + (content || '这一段没有可读内容。') +
        (end < page.content.length ? '\n[内容较长，可用 offset=' + end + ' 继续读取]' : '');
    } catch {
      signal.throwIfAborted();
      return '公开网页服务暂时未能返回可用内容。';
    }
  }
}

export function configuredPublicWeb(env = process.env) {
  const key = env.DEEPSEEK_API_KEY?.trim();
  return key ? new DeepSeekPublicWeb(key) : undefined;
}
