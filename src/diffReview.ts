export interface DiffHunkRange {
  file: string;
  startLine: number;
  lineCount: number;
}

export interface DiffReviewResult {
  nearFlaggedLines: boolean;
  reason: string;
  hunks: DiffHunkRange[];
}

const FILE_HEADER_PREFIX = '+++ b/';
const HUNK_PATTERN = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/;

export function parseUnifiedDiffHunks(diffText: string): DiffHunkRange[] {
  const hunks: DiffHunkRange[] = [];
  let currentFile = '';

  for (const rawLine of diffText.split('\n')) {
    const line = rawLine.trimEnd();
    if (line.startsWith(FILE_HEADER_PREFIX)) {
      currentFile = line.slice(FILE_HEADER_PREFIX.length);
      continue;
    }
    const match = HUNK_PATTERN.exec(line);
    if (match && currentFile) {
      hunks.push({
        file: currentFile,
        startLine: Number(match[1]),
        lineCount: match[2] === undefined ? 1 : Number(match[2]),
      });
    }
  }

  return hunks;
}

export function reviewDiffProximity(
  diffText: string,
  targetFile: string,
  targetLine: number,
  maxLineDistance = 25,
): DiffReviewResult {
  const hunks = parseUnifiedDiffHunks(diffText);
  if (hunks.length === 0) {
    return {
      nearFlaggedLines: false,
      reason: 'No unified diff hunks found.',
      hunks,
    };
  }

  const normalizedTarget = targetFile.replace(/\\/g, '/');
  const matchingFileHunks = hunks.filter(
    (hunk) => hunk.file.replace(/\\/g, '/') === normalizedTarget,
  );
  if (matchingFileHunks.length === 0) {
    return {
      nearFlaggedLines: false,
      reason: `Diff did not touch flagged file ${normalizedTarget}.`,
      hunks,
    };
  }

  const nearFlagged = matchingFileHunks.some((hunk) => {
    const endLine = hunk.startLine + Math.max(hunk.lineCount - 1, 0);
    return (
      targetLine >= hunk.startLine - maxLineDistance &&
      targetLine <= endLine + maxLineDistance
    );
  });

  if (!nearFlagged) {
    return {
      nearFlaggedLines: false,
      reason: `Diff hunks in ${normalizedTarget} are more than ${maxLineDistance} lines from line ${targetLine}.`,
      hunks,
    };
  }

  return {
    nearFlaggedLines: true,
    reason: `Diff stayed within ${maxLineDistance} lines of ${normalizedTarget}:${targetLine}.`,
    hunks,
  };
}
