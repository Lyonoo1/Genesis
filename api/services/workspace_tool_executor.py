import ast
import difflib
import fnmatch
import glob
import hashlib
import logging
import os
import re
import shutil
import uuid
from pathlib import Path
from typing import Any, Callable, Optional

from services.workspace.patch_reverter import (
    SafePatchReverter,
    ShadowGitCheckpoint,
)
from services.workspace.process_supervisor import ProcessSupervisor

logger = logging.getLogger("genesis.workspace_tool")


class WorkspaceToolExecutor:
    """安全工作区执行引擎：负责本地项目目录下的文件读写、删除、检索与终端命令执行。

    具备路径防穿越（Path Traversal Guard）安全校验与超时熔断保护。
    """

    DAEMON_COMMAND_REGEX = ProcessSupervisor.DAEMON_COMMAND_REGEX
    ANSI_ESCAPE_REGEX = ProcessSupervisor.ANSI_ESCAPE_REGEX
    PORT_REGEX = ProcessSupervisor.PORT_REGEX
    EXCLUDED_SEARCH_DIRS = {
        ".git",
        "node_modules",
        "__pycache__",
        ".venv",
        ".genesis",
        ".next",
        "dist",
        "build",
        ".turbo",
        ".cache",
        "coverage",
        ".output",
        ".nuxt",
        "target",
        "vendor",
        ".gemini",
    }
    _background_tasks: dict[int, dict[str, Any]] = ProcessSupervisor._background_tasks

    @staticmethod
    def resolve_safe_path(workspace_root: str, relative_path: str) -> Path:
        """解析并校验相对路径或绝对路径，阻断任何越权跳出工作区根目录的访问"""
        root = Path(workspace_root).resolve()
        raw_p = Path(relative_path.strip())

        # 若传入的是绝对路径，直接基于其实际位置判断；若是相对路径，拼接到工作区根目录下
        if raw_p.is_absolute():
            target = raw_p.resolve()
        else:
            target = (root / raw_p).resolve()

        # 核心防穿越：目标路径必须严格位于工作区根目录下或与根目录一致
        try:
            if not (target == root or target.is_relative_to(root)):
                raise PermissionError(f"安全策略拦截：禁止访问工作区外部路径 '{relative_path}'")
        except AttributeError:
            common = os.path.commonpath([str(target), str(root)])
            if common != str(root):
                raise PermissionError(f"安全策略拦截：禁止访问工作区外部路径 '{relative_path}'")
        return target

    @classmethod
    def list_dir(
        cls,
        workspace_root: str,
        path: str = ".",
        recursive: bool = False,
        max_items: int = 100,
    ) -> dict[str, Any]:
        """列出工作区指定目录下的文件和子目录结构（逐条校验 symlink 防止逃逸工作区）"""
        ws_root = Path(workspace_root).resolve()
        target_dir = cls.resolve_safe_path(workspace_root, path)
        if not target_dir.exists():
            return {"success": False, "error": f"目录不存在: {path}"}
        if not target_dir.is_dir():
            return {"success": False, "error": f"指定路径不是目录: {path}"}

        items = []
        ignore_names = {
            ".git",
            "node_modules",
            ".next",
            "__pycache__",
            ".venv",
            "dist",
            "build",
            ".DS_Store",
        }

        def _is_within_root(p: Path) -> bool:
            try:
                resolved = p.resolve()
                return resolved == ws_root or resolved.is_relative_to(ws_root)
            except OSError:
                return False

        try:
            if recursive:
                for root, dirs, files in os.walk(str(target_dir), followlinks=False):
                    dirs[:] = [
                        d
                        for d in dirs
                        if d not in ignore_names and _is_within_root(Path(root) / d)
                    ]
                    for name in dirs + files:
                        full_p = Path(root) / name
                        if not _is_within_root(full_p):
                            continue
                        rel = str(full_p.relative_to(target_dir))
                        items.append(
                            {
                                "name": name,
                                "path": rel,
                                "is_dir": full_p.is_dir(),
                                "size": full_p.stat().st_size if full_p.is_file() else None,
                            }
                        )
                        if len(items) >= max_items:
                            break
                    if len(items) >= max_items:
                        break
            else:
                for entry in os.scandir(str(target_dir)):
                    if entry.name in ignore_names:
                        continue
                    entry_p = Path(entry.path)
                    if not _is_within_root(entry_p):
                        continue
                    items.append(
                        {
                            "name": entry.name,
                            "path": entry.name,
                            "is_dir": entry_p.is_dir(),
                            "size": entry_p.stat().st_size if entry_p.is_file() else None,
                        }
                    )
                    if len(items) >= max_items:
                        break

            return {
                "success": True,
                "workspace_root": str(target_dir),
                "total": len(items),
                "items": items,
            }
        except Exception as e:
            logger.error("列出目录异常: %s", e)
            return {"success": False, "error": str(e)}

    @classmethod
    def read_file(
        cls,
        workspace_root: str,
        path: str,
        offset: int = 1,
        limit: int = 200,
        with_line_numbers: bool = False,
    ) -> dict[str, Any]:
        """读取工作区中指定文件的文本内容，支持 offset 与 limit 行号探针分页"""
        target = cls.resolve_safe_path(workspace_root, path)
        if not target.exists():
            return {"success": False, "error": f"文件不存在: {path}"}
        if not target.is_file():
            return {"success": False, "error": f"指定路径不是普通文件: {path}"}

        try:
            # 限制单文件读取上限为 500KB，避免爆内存
            file_size = target.stat().st_size
            if file_size > 500 * 1024:
                return {
                    "success": False,
                    "error": f"文件过大 ({file_size} 字节)，超过 500KB 读取上限",
                }

            content = target.read_text(encoding="utf-8", errors="replace")
            norm_content = content.replace("\r\n", "\n")
            all_lines = norm_content.splitlines()
            total_lines = len(all_lines)
            sha256 = hashlib.sha256(content.encode("utf-8", errors="replace")).hexdigest()

            off = max(1, int(offset))
            lim = max(1, int(limit))
            slice_start = off - 1
            slice_end = min(total_lines, slice_start + lim)

            if total_lines == 0:
                selected_lines = []
                start_line = 0
                end_line = 0
                has_more = False
                sliced_content = ""
            elif slice_start >= total_lines:
                selected_lines = []
                start_line = off
                end_line = off
                has_more = False
                sliced_content = ""
            else:
                selected_lines = all_lines[slice_start:slice_end]
                start_line = slice_start + 1
                end_line = slice_start + len(selected_lines)
                has_more = end_line < total_lines
                sliced_content = "\n".join(selected_lines)

            # 行号探针格式严格为 `  42 | def verify_token():`
            numbered_lines: list[str] = []
            for i, line in enumerate(selected_lines):
                cur_line_no = slice_start + i + 1
                numbered_lines.append(f"{cur_line_no:4d} | {line}")
            numbered_content = "\n".join(numbered_lines)

            # 分页提示
            if has_more:
                next_offset = end_line + 1
                pagination_hint = (
                    f"\n\n[Showing lines {start_line}-{end_line} of {total_lines}. "
                    f"Call read_file with offset={next_offset} to read more]"
                )
            elif total_lines > 0:
                pagination_hint = (
                    f"\n\n[Showing lines {start_line}-{end_line} of {total_lines}. End of file]"
                )
            else:
                pagination_hint = "\n\n[Empty file]"

            # 兼容老测试断言：若 offset=1 且 limit>=total_lines，content 保持原文件内容
            if off == 1 and lim >= total_lines:
                effective_content = content if not with_line_numbers else numbered_content
            else:
                effective_content = sliced_content if not with_line_numbers else numbered_content

            return {
                "success": True,
                "path": path,
                "size": file_size,
                "content": effective_content,
                "numbered_content": numbered_content,
                "start_line": start_line,
                "end_line": end_line,
                "total_lines": total_lines,
                "has_more": has_more,
                "sha256": sha256,
                "pagination_hint": pagination_hint.strip(),
            }
        except Exception as e:
            return {"success": False, "error": str(e)}

    @classmethod
    def apply_smart_edit(
        cls,
        content: str,
        old_str: str,
        new_str: str,
        path: str = "",
    ) -> tuple[bool, str, str]:
        """四级瀑布流模糊匹配：
        Tier 1: 精确匹配
        Tier 2: 忽略行尾空格匹配
        Tier 3: 忽略缩进偏移 + 自动缩进对齐匹配
        Tier 4: 高相似度代码滑动窗口寻找与真实行号回传
        返回: (success: bool, new_content_or_empty: str, message_or_error: str)
        """
        if not old_str:
            return False, "", "待替换的目标代码块 (old_string) 不能为空。"

        # 1. 统一换行符
        norm_content = content.replace("\r\n", "\n")
        norm_old = old_str.replace("\r\n", "\n")
        norm_new = new_str.replace("\r\n", "\n")

        # Tier 1 (精确匹配)
        count = norm_content.count(norm_old)
        if count == 1:
            new_content = norm_content.replace(norm_old, norm_new, 1)
            return True, new_content, "Tier 1 精确匹配替换成功"
        elif count > 1:
            return (
                False,
                "",
                f"目标代码块在文件 '{path}' 中匹配到了 {count} 处，不具备唯一性。请补充上下各 3 行上下文以确保精准替换。",
            )

        # 准备按行匹配 (使用 splitlines 准确保持行语义，记录末尾是否带换行)
        file_lines = norm_content.splitlines()
        has_trailing_newline = norm_content.endswith("\n")
        old_lines = norm_old.splitlines()
        new_lines_raw = norm_new.splitlines()

        m = len(old_lines)
        n = len(file_lines)

        if m == 0:
            return False, "", "待替换的目标代码块 (old_string) 无有效行内容。"

        # Tier 2 (忽略行尾空格)
        matches_tier2 = []
        if m <= n:
            old_rstrip = [l.rstrip() for l in old_lines]
            for i in range(n - m + 1):
                if [file_lines[i + k].rstrip() for k in range(m)] == old_rstrip:
                    matches_tier2.append(i)

        if len(matches_tier2) == 1:
            idx = matches_tier2[0]
            new_lines = file_lines[:idx] + new_lines_raw + file_lines[idx + m :]
            res_content = "\n".join(new_lines)
            if has_trailing_newline and (new_lines or not res_content):
                res_content += "\n"
            return True, res_content, "Tier 2 忽略行尾空格替换成功"
        elif len(matches_tier2) > 1:
            return (
                False,
                "",
                f"目标代码块（忽略行尾空格）在文件 '{path}' 中匹配到了 {len(matches_tier2)} 处，不具备唯一性。请补充上下各 3 行上下文以确保精准替换。",
            )

        # Tier 3 (忽略缩进偏移 + 自动缩进对齐)
        matches_tier3 = []
        if m <= n and any(l.strip() for l in old_lines):
            old_strip = [l.strip() for l in old_lines]
            for i in range(n - m + 1):
                if [file_lines[i + k].strip() for k in range(m)] == old_strip:
                    matches_tier3.append(i)

        if len(matches_tier3) == 1:
            idx = matches_tier3[0]
            # 寻找首个非空行计算缩进差值
            ref_k = 0
            for k in range(m):
                if old_lines[k].strip():
                    ref_k = k
                    break
            file_ref_line = file_lines[idx + ref_k]
            old_ref_line = old_lines[ref_k]
            file_indent_len = len(file_ref_line) - len(file_ref_line.lstrip())
            old_indent_len = len(old_ref_line) - len(old_ref_line.lstrip())
            delta = file_indent_len - old_indent_len

            indent_char = " "
            if file_indent_len > 0 and file_ref_line[0] in (" ", "\t"):
                indent_char = file_ref_line[0]

            adjusted_new_lines = []
            for line in new_lines_raw:
                if not line.strip():
                    adjusted_new_lines.append("")
                elif delta > 0:
                    adjusted_new_lines.append((indent_char * delta) + line)
                elif delta < 0:
                    strip_count = min(abs(delta), len(line) - len(line.lstrip()))
                    adjusted_new_lines.append(line[strip_count:])
                else:
                    adjusted_new_lines.append(line)

            new_lines = file_lines[:idx] + adjusted_new_lines + file_lines[idx + m :]
            res_content = "\n".join(new_lines)
            if has_trailing_newline and (new_lines or not res_content):
                res_content += "\n"
            return True, res_content, "Tier 3 自动缩进对齐替换成功"
        elif len(matches_tier3) > 1:
            return (
                False,
                "",
                f"目标代码块（忽略缩进偏移）在文件 '{path}' 中匹配到了 {len(matches_tier3)} 处，不具备唯一性。请补充上下各 3 行上下文以确保精准替换。",
            )

        # Tier 4 (高相似度代码带行号回传；对大文件通过首行锚点与比较上限保护避免 O(N^2) CPU 假死)
        best_ratio = 0.0
        best_i = 0
        best_win = m
        clean_old_target = norm_old.rstrip("\r\n")
        if n > 0 and len(clean_old_target) <= 8000:
            # 当文件较大时，优先围绕目标代码块关键非空行词法命中的行号附近搜索
            target_tokens = [
                ln.strip() for ln in clean_old_target.splitlines() if len(ln.strip()) >= 6
            ]
            candidate_starts: Optional[set[int]] = None
            if n > 400 and target_tokens:
                anchor = target_tokens[0][:40]
                hits = [idx for idx, fl in enumerate(file_lines) if anchor in fl]
                if hits:
                    candidate_starts = set()
                    for h in hits[:40]:
                        for off in range(max(0, h - 5), min(n, h + 6)):
                            candidate_starts.add(off)

            max_comparisons = 1500
            comparisons = 0
            for win_len in range(max(1, m - 3), min(n + 1, m + 4)):
                max_start = n - win_len + 1
                indices = (
                    sorted(i for i in candidate_starts if i < max_start)
                    if candidate_starts is not None
                    else range(max_start)
                )
                for i in indices:
                    comparisons += 1
                    if comparisons > max_comparisons:
                        break
                    cand = "\n".join(file_lines[i : i + win_len])
                    matcher = difflib.SequenceMatcher(None, cand, clean_old_target)
                    if matcher.quick_ratio() <= best_ratio:
                        continue
                    r = matcher.ratio()
                    if r > best_ratio:
                        best_ratio = r
                        best_i = i
                        best_win = win_len
                if comparisons > max_comparisons:
                    break

        if best_ratio >= 0.5:
            start_idx = max(0, best_i - 3)
            end_idx = min(n, best_i + best_win + 3)
            snippet_lines = []
            for k in range(start_idx, end_idx):
                snippet_lines.append(f"{k + 1:4d} | {file_lines[k]}")
            snippet = "\n".join(snippet_lines)
            return (
                False,
                "",
                f"未找到精确匹配，但在第 {best_i + 1} 行附近找到高度相似代码，请直接参考以下真实内容重试：\n{snippet}",
            )

        return (
            False,
            "",
            f"目标代码块未在文件 '{path}' 中找到。（最高相似度 {best_ratio:.2f} < 0.5，请核对代码文本后重试）",
        )

    @classmethod
    def check_syntax_errors(cls, file_path: str, content: str) -> Optional[str]:
        """AST 语法自愈预检：优先使用 tree_sitter_language_pack，优雅降级为 ast.parse (.py)。"""
        ext = Path(file_path).suffix.lower()

        # 优先尝试 tree_sitter_language_pack
        try:
            import tree_sitter_language_pack as tslp
            ext_map = {
                ".py": "python",
                ".js": "javascript",
                ".jsx": "javascript",
                ".ts": "typescript",
                ".tsx": "tsx",
                ".json": "json",
                ".html": "html",
                ".css": "css",
                ".go": "go",
                ".rs": "rust",
                ".java": "java",
                ".cpp": "cpp",
                ".c": "c",
            }
            lang = ext_map.get(ext)
            if lang:
                parser = tslp.get_parser(lang)
                tree = parser.parse(content.encode("utf-8"))
                if getattr(tree.root_node, "has_error", True):
                    error_line = None

                    def visit(node: Any) -> None:
                        nonlocal error_line
                        if error_line is not None:
                            return
                        if node.type == "ERROR" or getattr(node, "is_missing", False):
                            start_pt = node.start_point
                            row = getattr(start_pt, "row", start_pt[0])
                            error_line = row + 1
                            return
                        for child in node.children:
                            visit(child)

                    visit(tree.root_node)
                    if error_line is not None:
                        return cls._format_syntax_warning(content, error_line)
        except Exception:
            pass

        # 降级：对 .py 文件使用内置 ast.parse
        if ext == ".py":
            try:
                ast.parse(content, filename=file_path)
            except SyntaxError as e:
                error_line = e.lineno or 1
                return cls._format_syntax_warning(content, error_line)

        # 降级：对 .json 文件使用内置 json.loads
        if ext == ".json":
            try:
                import json
                json.loads(content)
            except json.JSONDecodeError as e:
                error_line = e.lineno or 1
                return cls._format_syntax_warning(content, error_line)

        return None

    @classmethod
    def _format_syntax_warning(cls, content: str, error_line: int) -> str:
        lines = content.splitlines()
        start_idx = max(0, error_line - 1 - 4)
        end_idx = min(len(lines), error_line - 1 + 5)
        snippet_lines = []
        for k in range(start_idx, end_idx):
            snippet_lines.append(f"{k + 1:4d} | {lines[k]}")
        snippet = "\n".join(snippet_lines)
        return (
            f"[AST 语法自愈警告] 修改已应用，但检测到第 {error_line} 行附近存在语法错误，请立即修复：\n"
            f"{snippet}"
        )

    @classmethod
    def write_file(
        cls,
        workspace_root: str,
        path: str,
        content: str,
        overwrite: bool = True,
        session_id: Optional[str] = None,
        turn_id: Optional[str] = None,
        tool_call_id: Optional[str] = None,
    ) -> dict[str, Any]:
        """向工作区写入或创建文件，自动补齐中间父目录并生成 Unified Diff，事务级记录 file_snapshots"""
        target = cls.resolve_safe_path(workspace_root, path)
        if target.exists() and not overwrite:
            return {"success": False, "error": f"文件已存在且未开启覆写: {path}"}

        # 1. 事务级影子 Git 快照
        shadow_commit: Optional[str] = None
        try:
            sg = ShadowGitCheckpoint(workspace_root)
            shadow_commit = sg.create_checkpoint(f"Pre-write snapshot for {path}")
        except Exception as err:
            logger.debug("Shadow git checkpoint error: %s", err)

        try:
            target.parent.mkdir(parents=True, exist_ok=True)
            existed_before = target.exists()
            old_content = ""
            if existed_before:
                old_content = target.read_text(encoding="utf-8", errors="replace").replace("\r\n", "\n")
            norm_content = content.replace("\r\n", "\n")
            if target.name.lower() == "index.html" or (path.lower().endswith(".html") and ("<html" in norm_content.lower() or "<head" in norm_content.lower())):
                from services.preview_service import inject_preview_bridge
                norm_content = inject_preview_bridge(norm_content)

            diff_str = SafePatchReverter.build_unified_diff(
                old_content, norm_content, path, existed_before=existed_before
            )
            diff_body_lines = diff_str.splitlines()
            additions = sum(1 for line in diff_body_lines if line.startswith("+") and not line.startswith("+++"))
            deletions = sum(1 for line in diff_body_lines if line.startswith("-") and not line.startswith("---"))

            target.write_text(norm_content, encoding="utf-8")
            post_write_sha256 = SafePatchReverter.compute_sha256(norm_content)

            # 2. 生成 patch_id 并持久化到 file_snapshots 表
            patch_id = f"patch_{uuid.uuid4().hex[:12]}"
            try:
                from core.sqlite_db import db_insert_file_snapshot
                db_insert_file_snapshot({
                    "id": patch_id,
                    "session_id": str(session_id or "default"),
                    "turn_id": turn_id,
                    "tool_call_id": tool_call_id,
                    "file_path": path,
                    "original_content": old_content if existed_before else None,
                    "modified_content": norm_content,
                    "unified_diff": diff_str,
                    "shadow_commit_hash": shadow_commit,
                    "existed_before": existed_before,
                    "post_write_sha256": post_write_sha256,
                    "status": "applied",
                })
            except Exception as snap_err:
                logger.warning("Failed saving file_snapshot: %s", snap_err)

            return {
                "success": True,
                "path": path,
                "name": target.name,
                "size": target.stat().st_size,
                "message": f"文件 '{path}' 写入成功",
                "diff": diff_str,
                "additions": additions,
                "deletions": deletions,
                "original_content": old_content,
                "modified_content": norm_content,
                "patch_id": patch_id,
                "shadow_commit_hash": shadow_commit,
                "existed_before": existed_before,
                "post_write_sha256": post_write_sha256,
            }
        except Exception as e:
            return {"success": False, "error": str(e)}

    @classmethod
    def edit_file(
        cls,
        workspace_root: str,
        path: str,
        old_string: str,
        new_string: str,
        session_id: Optional[str] = None,
        turn_id: Optional[str] = None,
        tool_call_id: Optional[str] = None,
    ) -> dict[str, Any]:
        """四级降级模糊匹配局部替换 + AST 语法自愈预检 + 事务级快照与 Unified Diff"""
        target = cls.resolve_safe_path(workspace_root, path)
        if not target.exists():
            return {"success": False, "error": f"文件不存在: {path}"}
        if not target.is_file():
            return {"success": False, "error": f"指定路径不是文件: {path}"}

        # 1. 事务级影子 Git 快照
        shadow_commit: Optional[str] = None
        try:
            sg = ShadowGitCheckpoint(workspace_root)
            shadow_commit = sg.create_checkpoint(f"Pre-edit snapshot for {path}")
        except Exception as err:
            logger.debug("Shadow git checkpoint error: %s", err)

        try:
            content = target.read_text(encoding="utf-8", errors="replace")
            norm_content = content.replace("\r\n", "\n")
            norm_old = old_string.replace("\r\n", "\n")
            norm_new = new_string.replace("\r\n", "\n")

            ok, new_content, msg_or_err = cls.apply_smart_edit(
                norm_content, norm_old, norm_new, path=path
            )
            if not ok and "__genesis_preview_bridge__" in norm_content and "__genesis_preview_bridge__" not in norm_old:
                stripped_content = re.sub(
                    r"\n?<script id=[\"']__genesis_preview_bridge__[\"'][^>]*>[\s\S]*?</script>\n?",
                    "",
                    norm_content,
                )
                ok_retry, retry_content, retry_msg = cls.apply_smart_edit(
                    stripped_content, norm_old, norm_new, path=path
                )
                if ok_retry:
                    ok = True
                    new_content = retry_content
                    msg_or_err = retry_msg

            if not ok:
                return {"success": False, "error": msg_or_err}

            if target.name.lower() == "index.html" or (path.lower().endswith(".html") and ("<html" in new_content.lower() or "<head" in new_content.lower())):
                from services.preview_service import inject_preview_bridge
                new_content = inject_preview_bridge(new_content)

            diff_str = SafePatchReverter.build_unified_diff(
                norm_content, new_content, path, existed_before=True
            )
            diff_body_lines = diff_str.splitlines()
            additions = sum(1 for line in diff_body_lines if line.startswith("+") and not line.startswith("+++"))
            deletions = sum(1 for line in diff_body_lines if line.startswith("-") and not line.startswith("---"))

            # 落地写入
            target.write_text(new_content, encoding="utf-8")
            post_write_sha256 = SafePatchReverter.compute_sha256(new_content)

            # 2. 生成 patch_id 并持久化到 file_snapshots 表
            patch_id = f"patch_{uuid.uuid4().hex[:12]}"
            try:
                from core.sqlite_db import db_insert_file_snapshot
                db_insert_file_snapshot({
                    "id": patch_id,
                    "session_id": str(session_id or "default"),
                    "turn_id": turn_id,
                    "tool_call_id": tool_call_id,
                    "file_path": path,
                    "original_content": norm_content,
                    "modified_content": new_content,
                    "unified_diff": diff_str,
                    "shadow_commit_hash": shadow_commit,
                    "existed_before": True,
                    "post_write_sha256": post_write_sha256,
                    "status": "applied",
                })
            except Exception as snap_err:
                logger.warning("Failed saving file_snapshot: %s", snap_err)

            # AST 语法自愈预检
            syntax_warn = cls.check_syntax_errors(path, new_content)
            final_message = f"成功局部替换文件 '{path}' 中的代码块（{msg_or_err}）"
            if syntax_warn:
                final_message = f"{final_message}\n\n{syntax_warn}"

            res: dict[str, Any] = {
                "success": True,
                "path": path,
                "name": target.name,
                "message": final_message,
                "tier_message": msg_or_err,
                "old_len": len(old_string),
                "new_len": len(new_string),
                "diff": diff_str,
                "additions": additions,
                "deletions": deletions,
                "original_content": norm_content,
                "modified_content": new_content,
                "patch_id": patch_id,
                "shadow_commit_hash": shadow_commit,
                "existed_before": True,
                "post_write_sha256": post_write_sha256,
            }
            if syntax_warn:
                res["syntax_warning"] = syntax_warn
            return res
        except Exception as e:
            return {"success": False, "error": str(e)}

    @classmethod
    def compact_output(
        cls,
        workspace_root: str,
        payload: Any,
        max_chars: int = 2000,
    ) -> Any:
        """Claude Code (s08) 工业级输出压缩：超长输出自动转存磁盘文件，返回首尾切片与磁盘引用。"""
        if not payload:
            return payload

        # 处理 dict 结构中的关键文本字段（stdout, content, raw_output 等）
        if isinstance(payload, dict):
            compacted = dict(payload)
            for field in ["stdout", "content", "raw_output"]:
                val = compacted.get(field)
                if isinstance(val, str) and len(val) > max_chars:
                    compacted[field] = cls._spill_to_disk(workspace_root, val, max_chars)
            return compacted

        if isinstance(payload, str) and len(payload) > max_chars:
            return cls._spill_to_disk(workspace_root, payload, max_chars)

        return payload

    @classmethod
    def _spill_to_disk(cls, workspace_root: str, text: str, max_chars: int) -> str:
        """将长文本转储到 .genesis_outputs/tool-results/ 并生成折叠切片"""
        import uuid
        try:
            out_dir = Path(workspace_root) / ".genesis_outputs" / "tool-results"
            out_dir.mkdir(parents=True, exist_ok=True)
            file_id = uuid.uuid4().hex[:12]
            dump_file = out_dir / f"result_{file_id}.txt"
            dump_file.write_text(text, encoding="utf-8")

            lines = text.splitlines()
            head_lines = "\n".join(lines[:20])
            tail_lines = "\n".join(lines[-20:])
            rel_path = f".genesis_outputs/tool-results/result_{file_id}.txt"
            truncated_chars = len(text) - len(head_lines) - len(tail_lines)

            return (
                f"{head_lines}\n\n"
                f"[... 输出超限已自动截断，省略了 {max(0, truncated_chars)} 字符。完整日志已持久化至: '{rel_path}' ...]\n\n"
                f"{tail_lines}"
            )
        except Exception as exc:
            logger.warning("转储工具大输出异常: %s", exc)
            return text[:max_chars] + f"\n[... 已截断，剩余 {len(text) - max_chars} 字符 ...]"

    @classmethod
    def delete_file(cls, workspace_root: str, path: str) -> dict[str, Any]:
        """删除工作区中的指定文件、目录，或按通配符模式批量删除"""
        root = Path(workspace_root).resolve()
        cleaned_path = path.strip().lstrip("/\\")

        # 支持通配符模式匹配（如 *.asf 或 asf*）
        if any(char in cleaned_path for char in ["*", "?", "["]):
            pattern = str(root / cleaned_path)
            matched = glob.glob(pattern, recursive=True)
            deleted_list = []
            for item in matched:
                item_path = Path(item).resolve()
                if not (str(item_path) == str(root) or str(item_path).startswith(str(root) + os.sep)):
                    continue
                if item_path == root:
                    continue
                try:
                    if item_path.is_file():
                        item_path.unlink()
                        deleted_list.append(str(item_path.relative_to(root)))
                    elif item_path.is_dir():
                        shutil.rmtree(item_path)
                        deleted_list.append(str(item_path.relative_to(root)))
                except Exception as del_err:
                    logger.warning("删除匹配项 %s 失败: %s", item_path, del_err)

            if deleted_list:
                return {
                    "success": True,
                    "deleted_count": len(deleted_list),
                    "deleted": deleted_list,
                    "message": f"成功删除 {len(deleted_list)} 个匹配文件/目录",
                }
            return {
                "success": False,
                "error": f"未找到符合通配符 '{path}' 的文件",
            }

        target = cls.resolve_safe_path(workspace_root, path)
        if not target.exists():
            return {"success": False, "error": f"文件或目录不存在: {path}"}

        if target == root:
            return {"success": False, "error": "安全限制：严禁直接删除工作区根目录"}

        try:
            if target.is_file():
                target.unlink()
                return {
                    "success": True,
                    "path": path,
                    "message": f"文件 '{path}' 已成功删除",
                }
            elif target.is_dir():
                shutil.rmtree(target)
                return {
                    "success": True,
                    "path": path,
                    "message": f"目录 '{path}' 及其所有子文件已成功删除",
                }
            else:
                return {"success": False, "error": f"未知的文件系统对象: {path}"}
        except Exception as e:
            return {"success": False, "error": str(e)}

    _kill_process_tree = staticmethod(ProcessSupervisor._kill_process_tree)

    @classmethod
    async def _execute_command_async(
        cls,
        workspace_root: str,
        command: str,
        timeout: int = 30,
        is_background: Optional[bool] = None,
        callback: Optional[Any] = None,
        session_id: Optional[str] = None,
        on_stdout: Optional[Callable[[str], Any]] = None,
        owner_user_id: Optional[str] = None,
    ) -> dict[str, Any]:
        return await ProcessSupervisor.execute_command_async(
            workspace_root=workspace_root,
            command=command,
            timeout=timeout,
            is_background=is_background,
            callback=callback,
            session_id=session_id,
            on_stdout=on_stdout,
            owner_user_id=owner_user_id,
        )

    @classmethod
    def execute_command(
        cls,
        workspace_root: str,
        command: str,
        timeout: int = 30,
        is_background: Optional[bool] = None,
        callback: Optional[Any] = None,
        session_id: Optional[str] = None,
        on_stdout: Optional[Callable[[str], Any]] = None,
        owner_user_id: Optional[str] = None,
    ) -> Any:
        """在项目工作区根目录下执行 Shell 指令（委托 ProcessSupervisor）。"""
        return ProcessSupervisor.execute_command(
            workspace_root=workspace_root,
            command=command,
            timeout=timeout,
            is_background=is_background,
            callback=callback,
            session_id=session_id,
            on_stdout=on_stdout,
            owner_user_id=owner_user_id,
        )

    @classmethod
    def stop_background_process(
        cls, pid: int, owner_user_id: Optional[str] = None
    ) -> bool:
        return ProcessSupervisor.stop_background_process(
            pid, owner_user_id=owner_user_id
        )

    @classmethod
    def cleanup_all(cls) -> int:
        return ProcessSupervisor.cleanup_all()

    @classmethod
    def list_background_processes(
        cls,
        session_id: Optional[str] = None,
        owner_user_id: Optional[str] = None,
    ) -> list[dict[str, Any]]:
        return ProcessSupervisor.list_background_processes(
            session_id=session_id,
            owner_user_id=owner_user_id,
        )

    @classmethod
    def get_background_process_logs(
        cls,
        pid: int,
        lines: int = 100,
        owner_user_id: Optional[str] = None,
    ) -> list[str]:
        return ProcessSupervisor.get_background_process_logs(
            pid, lines=lines, owner_user_id=owner_user_id
        )

    @classmethod
    def grep_search(
        cls,
        workspace_root: str,
        query: str,
        path: str = ".",
        case_sensitive: bool = False,
        is_regex: bool = False,
        max_results: int = 50,
    ) -> dict[str, Any]:
        """在工作区文件文本内容中检索关键词或正则（逐条校验 symlink 防止越界，限制前 50 条匹配）。"""
        if not query:
            return {"success": False, "error": "检索关键词 query 不能为空"}

        try:
            target = cls.resolve_safe_path(workspace_root, path)
        except Exception as e:
            return {"success": False, "error": str(e)}

        if not target.exists():
            return {"success": False, "error": f"检索路径不存在: {path}"}

        root = Path(workspace_root).resolve()
        flags = 0 if case_sensitive else re.IGNORECASE
        regex = None
        if is_regex:
            try:
                regex = re.compile(query, flags)
            except re.error as err:
                return {"success": False, "error": f"无效的正则表达式: {err}"}

        matches: list[dict[str, Any]] = []

        def _is_within_root(p: Path) -> bool:
            try:
                resolved = p.resolve()
                return resolved == root or resolved.is_relative_to(root)
            except OSError:
                return False

        def _search_in_file(file_path: Path):
            nonlocal matches
            if len(matches) >= max_results:
                return
            if not _is_within_root(file_path):
                return
            try:
                resolved_fp = file_path.resolve()
                if resolved_fp.stat().st_size > 2 * 1024 * 1024:
                    return
                text = resolved_fp.read_text(encoding="utf-8", errors="ignore")
                lines = text.splitlines()
                rel_file = str(file_path.relative_to(root))
                for idx, line in enumerate(lines, start=1):
                    is_match = False
                    if is_regex and regex:
                        is_match = bool(regex.search(line))
                    elif not case_sensitive:
                        is_match = query.lower() in line.lower()
                    else:
                        is_match = query in line

                    if is_match:
                        matches.append(
                            {
                                "file": rel_file,
                                "line_number": idx,
                                "line_content": line[:300].strip(),
                            }
                        )
                        if len(matches) >= max_results:
                            return
            except Exception:
                pass

        files_scanned = 0
        max_files_scanned = 2000
        max_depth = 8

        if target.is_file():
            _search_in_file(target)
        else:
            for dirpath, dirnames, filenames in os.walk(str(target), followlinks=False):
                try:
                    rel_dir = Path(dirpath).relative_to(target)
                    depth = len(rel_dir.parts)
                except Exception:
                    depth = 0
                if depth >= max_depth:
                    dirnames.clear()

                dirnames[:] = [
                    d
                    for d in dirnames
                    if d not in cls.EXCLUDED_SEARCH_DIRS and _is_within_root(Path(dirpath) / d)
                ]
                for f in filenames:
                    if f in (".DS_Store",):
                        continue
                    fp = Path(dirpath) / f
                    if not _is_within_root(fp):
                        continue
                    files_scanned += 1
                    _search_in_file(fp)
                    if len(matches) >= max_results or files_scanned >= max_files_scanned:
                        break
                if len(matches) >= max_results or files_scanned >= max_files_scanned:
                    break

        return {
            "success": True,
            "query": query,
            "total_matches": len(matches),
            "matches": matches,
            "truncated": len(matches) >= max_results or files_scanned >= max_files_scanned,
        }

    @classmethod
    def find_by_name(
        cls,
        workspace_root: str,
        pattern: str,
        path: str = ".",
        type: str = "any",
        max_results: int = 50,
    ) -> dict[str, Any]:
        """在工作区文件树中按文件名或通配符查找（逐条校验 symlink 防止越界，限制前 50 条匹配）。"""
        if not pattern:
            return {"success": False, "error": "搜索模式 pattern 不能为空"}

        try:
            target = cls.resolve_safe_path(workspace_root, path)
        except Exception as e:
            return {"success": False, "error": str(e)}

        if not target.exists():
            return {"success": False, "error": f"搜索路径不存在: {path}"}

        root = Path(workspace_root).resolve()
        matches: list[dict[str, Any]] = []

        def _is_within_root(p: Path) -> bool:
            try:
                resolved = p.resolve()
                return resolved == root or resolved.is_relative_to(root)
            except OSError:
                return False

        if target.is_file():
            if _is_within_root(target) and fnmatch.fnmatch(target.name, pattern) and type in ("file", "any"):
                matches.append(
                    {
                        "name": target.name,
                        "path": str(target.relative_to(root)),
                        "is_dir": False,
                        "size": target.stat().st_size,
                    }
                )
            return {
                "success": True,
                "pattern": pattern,
                "total_matches": len(matches),
                "matches": matches,
                "truncated": False,
            }

        files_scanned = 0
        max_files_scanned = 2000
        max_depth = 8

        for dirpath, dirnames, filenames in os.walk(str(target), followlinks=False):
            try:
                rel_dir = Path(dirpath).relative_to(target)
                depth = len(rel_dir.parts)
            except Exception:
                depth = 0
            if depth >= max_depth:
                dirnames.clear()

            dirnames[:] = [
                d
                for d in dirnames
                if d not in cls.EXCLUDED_SEARCH_DIRS and _is_within_root(Path(dirpath) / d)
            ]

            # 搜索目录
            if type in ("directory", "any"):
                for d in dirnames:
                    files_scanned += 1
                    if fnmatch.fnmatch(d, pattern):
                        dp = Path(dirpath) / d
                        if not _is_within_root(dp):
                            continue
                        rel_path = str(dp.relative_to(root))
                        matches.append(
                            {
                                "name": d,
                                "path": rel_path,
                                "is_dir": True,
                                "size": None,
                            }
                        )
                        if len(matches) >= max_results:
                            break
                if len(matches) >= max_results or files_scanned >= max_files_scanned:
                    break

            # 搜索文件
            if type in ("file", "any"):
                for f in filenames:
                    files_scanned += 1
                    if fnmatch.fnmatch(f, pattern):
                        fp = Path(dirpath) / f
                        if not _is_within_root(fp):
                            continue
                        rel_path = str(fp.relative_to(root))
                        size = None
                        try:
                            size = fp.stat().st_size
                        except Exception:
                            pass
                        matches.append(
                            {
                                "name": f,
                                "path": rel_path,
                                "is_dir": False,
                                "size": size,
                            }
                        )
                        if len(matches) >= max_results or files_scanned >= max_files_scanned:
                            break
                if len(matches) >= max_results or files_scanned >= max_files_scanned:
                    break

        return {
            "success": True,
            "pattern": pattern,
            "total_matches": len(matches),
            "matches": matches,
            "truncated": len(matches) >= max_results or files_scanned >= max_files_scanned,
        }

    @classmethod
    def create_checkpoint(cls, workspace_root: str, message: str = "snapshot") -> str:
        """为工作区创建影子 Git 快照"""
        sg = ShadowGitCheckpoint(workspace_root)
        return sg.create_checkpoint(message)

    @classmethod
    def restore_checkpoint(cls, workspace_root: str, commit_hash: str) -> bool:
        """回滚工作区至指定的影子快照"""
        sg = ShadowGitCheckpoint(workspace_root)
        return sg.restore_checkpoint(commit_hash)
