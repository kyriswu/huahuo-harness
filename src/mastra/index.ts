import { Mastra } from '@mastra/core/mastra';
import { batchWorkflow, harnessRoutes } from '../cloud/routes.js';

export const mastra = new Mastra({
  bundler: { dynamicPackages: ['pdfjs-dist'] },
  workflows: { batchWorkflow },
  server: {
    host: process.env.HARNESS_BIND_HOST || '127.0.0.1',
    port: Number(process.env.HARNESS_PORT || 4111),
    apiPrefix: '/_mastra/api',
    cors: false,
    apiRoutes: harnessRoutes,
  },
});
