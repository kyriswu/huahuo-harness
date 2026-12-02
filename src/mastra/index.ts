import { Mastra } from '@mastra/core/mastra';
import { batchWorkflow, harnessRoutes, operatorAuthorizationError, postTaskApk } from '../cloud/routes.js';
import { agentStorage, caseSupervisor } from '../cloud/agent-runtime.js';
import { apiPrefix } from '../shared/protocol.js';

export const mastra = new Mastra({
  bundler: { dynamicPackages: ['pdfjs-dist', '@mastra/libsql'] },
  storage: agentStorage,
  agents: caseSupervisor ? { caseSupervisor: caseSupervisor.agent } : {},
  recovery: { durableAgents: 'auto' },
  workflows: { batchWorkflow },
  server: {
    host: process.env.HARNESS_BIND_HOST || '127.0.0.1',
    port: Number(process.env.HARNESS_PORT || 4111),
    apiPrefix: '/_mastra/api',
    cors: false,
    middleware: [{
      path: '/_mastra/api/*',
      async handler(c, next) {
        const denied = await operatorAuthorizationError(c.req.raw);
        if (denied) return denied;
        return next();
      },
    }, {
      path: `${apiPrefix}/apk`,
      handler(c, next) {
        if (c.req.method !== 'POST') return next();
        // Mastra tees bodies for its custom route adapter. Discard the unused branch before streaming the APK.
        const clone = c.get('__mastraPristineRequest');
        if (clone instanceof Request) void clone.body?.cancel().catch(() => {});
        return postTaskApk(c.req.raw);
      },
    }],
    apiRoutes: harnessRoutes,
  },
});
