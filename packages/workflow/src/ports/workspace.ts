import type { WorkspaceMode } from '#base/types';

export type WorkspaceBaselineFileReadResult = {
  path: string;
  exists: boolean;
  kind?: string;
  offset?: number;
  limit?: number;
  totalLines?: number;
  truncated?: boolean;
  content?: string;
};

export type WorkspaceDiffPathEntry = {
  path: string;
  before: { kind: string; mode?: number; sha256?: string };
  after: { kind: string; mode?: number; sha256?: string };
};

export type WorkspaceDiffResult = {
  tree: string;
  baselineTree: string;
  base: string;
  paths: WorkspaceDiffPathEntry[];
  changedCount: number;
  pathIndex: {
    path: string;
    patchStartLine: number;
    patchStartByte: number;
  }[];
  summary: string;
  patch: string;
  meaning: string;
};

export interface WorkspacePort {
  readonly mode: WorkspaceMode;
  computeTreeHash(repositoryRoot: string, baseCommit: string, excludePath?: string): string;
  computeNetDiff(
    taskDirectory: string,
    actor?: { role: string; sessionId: string },
  ): WorkspaceDiffResult;
  readBaselineFile(
    taskDirectory: string,
    input: { path: string; offset?: number; limit?: number },
  ): WorkspaceBaselineFileReadResult;
}
