import { Octokit } from "@octokit/rest";
import type { Issue } from "./domain.js";

export interface GitHubRepository {
  owner: string;
  repo: string;
  token?: string;
  perPage?: number;
}

export function createGitHubClient(config: GitHubRepository) {
  const octokit = new Octokit({ auth: config.token || undefined, userAgent: "devnight-issue-triage-desk" });
  return {
    async fetchOpenIssues(): Promise<Issue[]> {
      const response = await octokit.paginate(octokit.rest.issues.listForRepo, {
        owner: config.owner,
        repo: config.repo,
        state: "open",
        per_page: config.perPage ?? 100,
        sort: "created",
        direction: "asc",
      });
      return response
        .filter((issue) => !issue.pull_request)
        .map((issue) => ({
          number: issue.number,
          title: issue.title,
          body: issue.body ?? "",
          labels: issue.labels.map((label) => typeof label === "string" ? label : label.name ?? ""),
          url: issue.html_url,
        }));
    },
  };
}
