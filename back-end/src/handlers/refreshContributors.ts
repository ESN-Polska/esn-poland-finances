import { DynamoDB, GenericController, HandledError } from 'idea-aws';

import { refreshGitHubContributors } from '../services/githubContributors';
import { SYSTEM_ACTOR, writeAuditLog } from '../services/auditLogService';

const ddb = new DynamoDB();

export const handler = async (ev: any, _: any, cb: any): Promise<void> =>
  await new RefreshContributors(ev, cb).handleRequest();

class RefreshContributors extends GenericController {
  async handleRequest(): Promise<void> {
    try {
      await refreshGitHubContributors();
      await writeAuditLog(ddb, {
        level: 'INFO',
        category: 'SYSTEM',
        action: 'CONTRIBUTORS_REFRESHED',
        summary: 'GitHub contributors cache refreshed',
        actor: SYSTEM_ACTOR
      });
      this.done(null);
    } catch (error: any) {
      this.logger.error('Failed to refresh GitHub contributors', error);
      await writeAuditLog(ddb, {
        level: 'ERROR',
        category: 'SYSTEM',
        action: 'CONTRIBUTORS_REFRESH_FAILED',
        summary: `GitHub contributors refresh failed: ${String(error?.message || error).slice(0, 200)}`,
        actor: SYSTEM_ACTOR
      });
      this.done(new HandledError('GITHUB CONTRIBUTORS REFRESH FAILED'));
    }
  }
}
