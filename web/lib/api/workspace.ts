import { apiFetch } from "./client";
import { WorkspaceFileNode } from "@/lib/workspace/localWorkspaceManager";

export interface WorkspaceTreeResponse {
  success: boolean;
  bound?: boolean;
  workspace_mode?: string;
  is_bridge?: boolean;
  is_sandbox?: boolean;
  workspace_root: string;
  name: string;
  tree: WorkspaceFileNode[];
  error?: string;
}

export interface WorkspaceFileResponse {
  success: boolean;
  path: string;
  name: string;
  content: string;
  size: number;
}

export interface WorkspaceFileWriteResponse {
  success: boolean;
  path: string;
  size: number;
  is_bridge?: boolean;
  error?: string;
}

export interface WorkspaceSearchPathItem {
  path: string;
  name: string;
  kind: "file" | "folder";
  size?: number;
  score: number;
}

export interface WorkspaceSearchPathsResponse {
  success: boolean;
  bound: boolean;
  workspace_mode?: string;
  items: WorkspaceSearchPathItem[];
  total: number;
  truncated: boolean;
}

export interface WorkspaceGitDiffResponse {
  success: boolean;
  is_git_repo: boolean;
  branch: string | null;
  diff: string;
  files_changed: number;
  truncated: boolean;
}

function scorePathMatch(
  relPath: string,
  name: string,
  queryLower: string
): number {
  if (!queryLower) {
    const depth = relPath.split("/").length;
    return Math.max(1, 100 - depth * 10);
  }
  const nameLower = name.toLowerCase();
  const pathLower = relPath.toLowerCase();

  if (nameLower === queryLower) return 100;
  if (nameLower.startsWith(queryLower)) return 90;
  if (nameLower.includes(queryLower)) return 80;
  if (pathLower.includes(queryLower)) return 65;

  // 有序子序列匹配 (subsequence match)
  let qi = 0;
  for (let pi = 0; pi < pathLower.length && qi < queryLower.length; pi++) {
    if (pathLower[pi] === queryLower[qi]) {
      qi++;
    }
  }
  if (qi === queryLower.length) {
    return 40 + Math.round((queryLower.length / Math.max(pathLower.length, 1)) * 20);
  }
  return 0;
}

/**
 * 纯前端本地目录树缓存模糊搜索（Web File System Access API 模式下无需后端即可秒级检索）
 */
export function searchLocalTreeCache(
  tree: WorkspaceFileNode[],
  q: string,
  limit: number = 30,
  kind: "any" | "file" | "folder" = "any"
): WorkspaceSearchPathItem[] {
  if (!Array.isArray(tree) || tree.length === 0) return [];
  const queryLower = (q || "").trim().toLowerCase();
  const matches: Array<WorkspaceSearchPathItem & { depth: number }> = [];

  const visit = (nodes: WorkspaceFileNode[], depth: number) => {
    for (const node of nodes) {
      const normalizedPath = (node.path || node.name).replace(/\\/g, "/");
      const itemKind: "file" | "folder" =
        node.kind === "directory" ? "folder" : "file";

      if (kind === "any" || kind === itemKind) {
        const score = scorePathMatch(normalizedPath, node.name, queryLower);
        if (score > 0) {
          matches.push({
            path: normalizedPath,
            name: node.name,
            kind: itemKind,
            score,
            depth,
          });
        }
      }
      if (node.children && node.children.length > 0) {
        visit(node.children, depth + 1);
      }
    }
  };

  visit(tree, 1);

  matches.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.depth !== b.depth) return a.depth - b.depth;
    if (a.path.length !== b.path.length) return a.path.length - b.path.length;
    return a.path.localeCompare(b.path);
  });

  const safeLimit = Math.max(1, Math.min(limit, 100));
  return matches.slice(0, safeLimit).map((m) => ({
    path: m.path,
    name: m.name,
    kind: m.kind,
    score: m.score,
  }));
}

export async function searchWorkspacePathsApi(
  q: string = "",
  limit: number = 30,
  sessionId?: string | null,
  projectId?: string | null,
  kind: "any" | "file" | "folder" = "any"
): Promise<WorkspaceSearchPathsResponse> {
  const params = new URLSearchParams();
  if (q) params.set("q", q);
  params.set("limit", String(limit));
  if (kind && kind !== "any") params.set("kind", kind);
  if (sessionId) params.set("session_id", sessionId);
  if (projectId) params.set("project_id", projectId);
  return apiFetch<WorkspaceSearchPathsResponse>(
    `/api/workspace/search_paths?${params.toString()}`,
    { method: "GET" }
  );
}

export async function fetchWorkspaceGitDiffApi(
  params: {
    path?: string | null;
    sessionId?: string | null;
    projectId?: string | null;
    maxChars?: number;
  } = {}
): Promise<WorkspaceGitDiffResponse> {
  const query = new URLSearchParams();
  if (params.path) query.set("path", params.path);
  if (params.sessionId) query.set("session_id", params.sessionId);
  if (params.projectId) query.set("project_id", params.projectId);
  if (params.maxChars !== undefined) query.set("max_chars", String(params.maxChars));
  const qs = query.toString();
  return apiFetch<WorkspaceGitDiffResponse>(
    `/api/workspace/git_diff${qs ? `?${qs}` : ""}`,
    { method: "GET" }
  );
}

export async function fetchWorkspaceTreeApi(
  sessionId?: string | null,
  projectId?: string | null
): Promise<WorkspaceTreeResponse> {
  const params = new URLSearchParams();
  if (sessionId) params.append("session_id", sessionId);
  if (projectId) params.append("project_id", projectId);
  const qs = params.toString();
  return apiFetch<WorkspaceTreeResponse>(`/api/workspace/tree${qs ? `?${qs}` : ""}`, {
    method: "GET",
  });
}

export async function fetchWorkspaceFileApi(
  path: string,
  sessionId?: string | null,
  projectId?: string | null
): Promise<WorkspaceFileResponse> {
  const params = new URLSearchParams();
  params.append("path", path);
  if (sessionId) params.append("session_id", sessionId);
  if (projectId) params.append("project_id", projectId);
  return apiFetch<WorkspaceFileResponse>(`/api/workspace/file?${params.toString()}`, {
    method: "GET",
  });
}

export async function writeWorkspaceFileApi(
  path: string,
  content: string,
  sessionId?: string | null,
  projectId?: string | null,
  overwrite: boolean = true
): Promise<WorkspaceFileWriteResponse> {
  return apiFetch<WorkspaceFileWriteResponse>("/api/workspace/file", {
    method: "POST",
    body: JSON.stringify({
      path,
      content,
      session_id: sessionId || null,
      project_id: projectId || null,
      overwrite,
    }),
  });
}

