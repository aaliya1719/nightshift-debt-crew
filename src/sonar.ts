export interface SonarIssue {
  key: string;
  rule: string;
  severity: string;
  component: string;
  line?: number;
  message: string;
  type?: string;
}

export interface SonarQualityGateResult {
  status: 'OK' | 'ERROR' | 'WARN' | 'NONE';
  conditions: Array<{
    metricKey: string;
    status: string;
    actualValue?: string;
  }>;
}

function buildAuthHeaders(token?: string): Record<string, string> {
  if (!token) {
    return { Accept: 'application/json' };
  }
  const encoded = Buffer.from(`${token}:`).toString('base64');
  return {
    Accept: 'application/json',
    Authorization: `Basic ${encoded}`,
  };
}

export function extractRelativeFile(component: string, projectKey: string): string {
  const prefix = `${projectKey}:`;
  return component.startsWith(prefix) ? component.slice(prefix.length) : component;
}

export async function fetchOpenIssues(
  hostUrl: string,
  projectKey: string,
  token?: string,
  pageSize = 100,
): Promise<SonarIssue[]> {
  const url = new URL('/api/issues/search', hostUrl);
  url.searchParams.set('componentKeys', projectKey);
  url.searchParams.set('statuses', 'OPEN,CONFIRMED');
  url.searchParams.set('ps', String(pageSize));

  const res = await fetch(url, { headers: buildAuthHeaders(token) });
  if (!res.ok) {
    throw new Error(`SonarQube issues fetch failed (${res.status}): ${await res.text()}`);
  }
  const data = (await res.json()) as { issues?: SonarIssue[] };
  return data.issues ?? [];
}

export async function fetchPrIssues(
  hostUrl: string,
  projectKey: string,
  pullRequest: number,
  token?: string,
): Promise<SonarIssue[]> {
  const url = new URL('/api/issues/search', hostUrl);
  url.searchParams.set('componentKeys', projectKey);
  url.searchParams.set('pullRequest', String(pullRequest));
  url.searchParams.set('statuses', 'OPEN,CONFIRMED');
  url.searchParams.set('ps', '100');

  const res = await fetch(url, { headers: buildAuthHeaders(token) });
  if (!res.ok) {
    throw new Error(`SonarQube PR issues fetch failed (${res.status}): ${await res.text()}`);
  }
  const data = (await res.json()) as { issues?: SonarIssue[] };
  return data.issues ?? [];
}

export async function fetchPrQualityGate(
  hostUrl: string,
  projectKey: string,
  pullRequest: number,
  token?: string,
): Promise<SonarQualityGateResult> {
  const url = new URL('/api/qualitygates/project_status', hostUrl);
  url.searchParams.set('projectKey', projectKey);
  url.searchParams.set('pullRequest', String(pullRequest));

  const res = await fetch(url, { headers: buildAuthHeaders(token) });
  if (!res.ok) {
    throw new Error(`SonarQube quality gate fetch failed (${res.status}): ${await res.text()}`);
  }
  const data = (await res.json()) as {
    projectStatus?: {
      status?: 'OK' | 'ERROR' | 'WARN' | 'NONE';
      conditions?: Array<{ metricKey: string; status: string; actualValue?: string }>;
    };
  };
  return {
    status: data.projectStatus?.status ?? 'NONE',
    conditions: data.projectStatus?.conditions ?? [],
  };
}
