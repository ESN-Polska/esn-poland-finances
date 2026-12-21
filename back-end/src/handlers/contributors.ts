import { ResourceController } from 'idea-aws';

import {
  getCachedGitHubContributors,
  GitHubContributor
} from '../services/githubContributors';

export const handler = (ev: any, _: any, cb: any): Promise<void> => new ContributorsRC(ev, cb).handleRequest();

class ContributorsRC extends ResourceController {
  protected async getResources(): Promise<GitHubContributor[]> {
    // Public GET endpoint is strictly read-only; cache population is handled by scheduled refreshContributors Lambda.
    const cached = await getCachedGitHubContributors();
    return cached || [];
  }
}
