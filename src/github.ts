export interface PullRequestInfo {
  number: number;
  htmlUrl: string;
  headRef: string;
}

function githubHeaders(token: string): Record<string, string> {
  return {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'Content-Type': 'application/json',
  };
}

export async function findOpenPr(
  repo: string,
  branchName: string,
  token: string,
): Promise<PullRequestInfo | null> {
  const [owner] = repo.split('/');
  const url = `https://api.github.com/repos/${repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${branchName}`)}`;
  const res = await fetch(url, { headers: githubHeaders(token) });
  if (!res.ok) {
    throw new Error(`GitHub list PRs failed (${res.status}): ${await res.text()}`);
  }
  const prs = (await res.json()) as Array<{ number: number; html_url: string; head: { ref: string } }>;
  const first = prs[0];
  if (!first) return null;
  return {
    number: first.number,
    htmlUrl: first.html_url,
    headRef: first.head.ref,
  };
}

export async function createOrGetPullRequest(
  repo: string,
  title: string,
  body: string,
  head: string,
  base: string,
  token: string,
): Promise<PullRequestInfo> {
  const existing = await findOpenPr(repo, head, token);
  if (existing) {
    return existing;
  }

  const res = await fetch(`https://api.github.com/repos/${repo}/pulls`, {
    method: 'POST',
    headers: githubHeaders(token),
    body: JSON.stringify({ title, body, head, base }),
  });

  if (!res.ok) {
    throw new Error(`GitHub create PR failed (${res.status}): ${await res.text()}`);
  }
  const pr = (await res.json()) as { number: number; html_url: string; head: { ref: string } };
  await addPrLabels(repo, pr.number, ['nightshift'], token);

  return {
    number: pr.number,
    htmlUrl: pr.html_url,
    headRef: pr.head.ref,
  };
}

export async function addPrLabels(
  repo: string,
  prNumber: number,
  labels: string[],
  token: string,
): Promise<void> {
  const res = await fetch(`https://api.github.com/repos/${repo}/issues/${prNumber}/labels`, {
    method: 'POST',
    headers: githubHeaders(token),
    body: JSON.stringify({ labels }),
  });
  if (!res.ok) {
    throw new Error(`GitHub label PR failed (${res.status}): ${await res.text()}`);
  }
}

export async function closePullRequest(
  repo: string,
  prNumber: number,
  token: string,
): Promise<void> {
  const res = await fetch(`https://api.github.com/repos/${repo}/pulls/${prNumber}`, {
    method: 'PATCH',
    headers: githubHeaders(token),
    body: JSON.stringify({ state: 'closed' }),
  });
  if (!res.ok) {
    throw new Error(`GitHub close PR failed (${res.status}): ${await res.text()}`);
  }
}
