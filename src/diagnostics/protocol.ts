import { z } from 'zod';

export const environment = z.enum(['test', 'production']);
export type Environment = z.infer<typeof environment>;
export const scenario = z.enum(['upload', 'transcription', 'document', 'unknown']);
export type Scenario = z.infer<typeof scenario>;
export const focus = z.enum(['status', 'cause', 'advice', 'evidence', 'reply', 'action']);
export type Focus = z.infer<typeof focus>;
export const clientIssue = z.enum(['upload-timeout', 'microphone-denied', 'network-error', 'other-error', 'none']);
export const finding = z.enum([
  'choose-scenario', 'choose-target', 'no-match', 'local-only', 'read-only',
  'unavailable', 'upload-ready', 'upload-unlinked', 'upload-unknown',
  'processing', 'completed', 'failed-compute-wait', 'failed-parser-queue',
  'failed-parser-start', 'failed', 'cancelled', 'unknown-status',
]);
export const resource = z.enum(['linked-ready', 'ready', 'unknown']);
export const lokiState = z.enum(['matched', 'no-match', 'unavailable', 'unscoped']);

export const planInput = z.strictObject({
  question: z.string().trim().max(500),
  previous: scenario,
  clues: z.array(z.enum(['upload', 'transcription', 'document', 'microphone'])).max(4),
});
export const planOutput = z.strictObject({ scenario, focus });
export type PlanInput = z.infer<typeof planInput>;
export type Plan = z.infer<typeof planOutput>;
export const reportInput = z.strictObject({
  scenario, focus, finding, resource, clientIssue, loki: lokiState,
  truncated: z.boolean(),
});
export type ReportInput = z.infer<typeof reportInput>;
export interface Report {
  confidence: 'confirmed' | 'partial' | 'needs-info';
  title: string;
  explanation: string;
  customerReply: string;
  nextStep: string;
}
