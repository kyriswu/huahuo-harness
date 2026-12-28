import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { TaskError } from '../../dev/store.js';
import { repository } from './github.js';

const issuer = 'https://token.actions.githubusercontent.com';
const audience = 'huahuo-harness/server-versions';
const keys = createRemoteJWKSet(new URL(issuer + '/.well-known/jwks'), { timeoutDuration: 8000 });
const workflowRef = repository + '/.github/workflows/version-promotion.yml@refs/heads/main';
const deny = () => new TaskError(403, '发布工作流身份校验失败。');

export async function automationIdentity(request: Request, write: boolean, keySet: JWTVerifyGetKey = keys) {
  const bearer = request.headers.get('authorization')?.match(/^Bearer ([A-Za-z0-9_.-]{30,16000})$/);
  if (!bearer || request.headers.has('cookie')) throw deny();
  try {
    const { payload: p } = await jwtVerify(bearer[1]!, keySet, {
      issuer,
      audience,
      algorithms: ['RS256'],
      requiredClaims: ['exp', 'iat', 'sub'],
      maxTokenAge: '10 minutes',
    });
    if (
      p.repository !== repository ||
      p.repository_id !== '1415659399' ||
      p.repository_owner_id !== '5120703' ||
      p.ref !== 'refs/heads/main' ||
      p.workflow_ref !== workflowRef ||
      p.workflow_sha !== p.sha ||
      !/^[a-f0-9]{40}$/.test(String(p.sha)) ||
      p.runner_environment !== 'github-hosted' ||
      (p.job_workflow_ref &&
        p.job_workflow_ref !== workflowRef &&
        !(
          [
            repository + '/.github/workflows/version-delivery.yml@refs/heads/main',
            repository + '/.github/workflows/version-delivery.yml@' + p.sha,
          ].includes(String(p.job_workflow_ref)) && p.job_workflow_sha === p.workflow_sha
        )) ||
      !['workflow_dispatch', 'workflow_run', 'schedule'].includes(String(p.event_name)) ||
      (write && p.environment !== 'server-promotion') ||
      ![p.run_id, p.run_attempt].every((n) => /^[1-9]\d{0,14}$/.test(String(n)))
    )
      throw deny();
    return { main: String(p.sha), run: Number(p.run_id), attempt: Number(p.run_attempt) };
  } catch {
    throw deny();
  }
}
