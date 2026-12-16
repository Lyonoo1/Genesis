"""安全补丁回滚器与独立影子仓库快照 (SafePatchReverter & ShadowGitCheckpoint)。"""

import asyncio
import difflib
import hashlib
import logging
import os
import re
import subprocess
import threading
from pathlib import Path
from typing import Any, Optional

logger = logging.getLogger("genesis.workspace.patch_reverter")


class ShadowGitCheckpoint:
    """独立影子仓库快照：基于独立 GIT_DIR 与 GIT_WORK_TREE 实现轻量快照与 100% 回滚还原。

    隔离于用户主 Git 仓库，排除 .git、.genesis、node_modules、.venv 等目录，
    确保修改可完整回滚且不污染用户提交历史。
    """

    EXCLUDE_PATTERNS = [
        ".git/",
        ".genesis/",
        "node_modules/",
        ".venv/",
        "__pycache__/",
        ".next/",
        "dist/",
        "build/",
        ".DS_Store",
    ]

    def __init__(self, workspace_root: str):
        self.workspace_root = str(Path(workspace_root).resolve())
        self.git_dir = str(Path(self.workspace_root) / ".genesis" / "shadow_git")
        self.git_work_tree = self.workspace_root
        self._ensure_init()

    def _get_env(self) -> dict[str, str]:
        from core.env_sanitizer import build_sanitized_subprocess_env

        return build_sanitized_subprocess_env(
            ensure_standard_paths=True,
            extra={
                "GIT_DIR": self.git_dir,
                "GIT_WORK_TREE": self.git_work_tree,
                "GIT_AUTHOR_NAME": "Genesis",
                "GIT_AUTHOR_EMAIL": "genesis@local",
                "GIT_COMMITTER_NAME": "Genesis",
                "GIT_COMMITTER_EMAIL": "genesis@local",
            },
        )

    _repo_locks: dict[str, threading.Lock] = {}
    _repo_locks_guard = threading.Lock()
    GIT_TIMEOUT_SECONDS = 15

    def _get_repo_lock(self) -> threading.Lock:
        key = os.path.abspath(self.git_dir)
        with self._repo_locks_guard:
            lock = self._repo_locks.get(key)
            if lock is None:
                lock = threading.Lock()
                self._repo_locks[key] = lock
            return lock

    def _ensure_init(self) -> None:
        git_dir_path = Path(self.git_dir)
        git_dir_path.mkdir(parents=True, exist_ok=True)
        if not (git_dir_path / "config").exists():
            subprocess.run(
                ["git", "init"],
                cwd=self.workspace_root,
                env=self._get_env(),
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                timeout=self.GIT_TIMEOUT_SECONDS,
                check=True,
            )

        exclude_file = git_dir_path / "info" / "exclude"
        exclude_file.parent.mkdir(parents=True, exist_ok=True)
        existing = ""
        if exclude_file.exists():
            existing = exclude_file.read_text(encoding="utf-8")
        needed = [p for p in self.EXCLUDE_PATTERNS if p not in existing]
        if needed:
            new_content = existing.rstrip("\n") + "\n" + "\n".join(needed) + "\n"
            exclude_file.write_text(new_content.lstrip("\n"), encoding="utf-8")

    def create_checkpoint(self, message: str = "snapshot") -> str:
        """执行 git add -A && git write-tree && git commit-tree 返回 commit hash（带仓库锁与超时）"""
        with self._get_repo_lock():
            self._ensure_init()
            env = self._get_env()

            subprocess.run(
                ["git", "add", "-A"],
                cwd=self.workspace_root,
                env=env,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                timeout=self.GIT_TIMEOUT_SECONDS,
                check=True,
            )

            write_tree = subprocess.run(
                ["git", "write-tree"],
                cwd=self.workspace_root,
                env=env,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                timeout=self.GIT_TIMEOUT_SECONDS,
                check=True,
            )
            tree_hash = write_tree.stdout.strip()

            commit_tree = subprocess.run(
                ["git", "commit-tree", tree_hash, "-m", message],
                cwd=self.workspace_root,
                env=env,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                timeout=self.GIT_TIMEOUT_SECONDS,
                check=True,
            )
            return commit_tree.stdout.strip()

    async def create_checkpoint_async(self, message: str = "snapshot") -> str:
        return await asyncio.to_thread(self.create_checkpoint, message)

    def restore_checkpoint(self, commit_hash: str) -> bool:
        """执行 git read-tree --reset -u <hash> && git clean -fd 恢复工作区（带仓库锁与超时）"""
        if not commit_hash:
            return False
        try:
            with self._get_repo_lock():
                self._ensure_init()
                env = self._get_env()

                subprocess.run(
                    ["git", "read-tree", "--reset", "-u", commit_hash],
                    cwd=self.workspace_root,
                    env=env,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    timeout=self.GIT_TIMEOUT_SECONDS,
                    check=True,
                )

                subprocess.run(
                    ["git", "clean", "-fd"],
                    cwd=self.workspace_root,
                    env=env,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    timeout=self.GIT_TIMEOUT_SECONDS,
                    check=True,
                )
                return True
        except subprocess.CalledProcessError as err:
            logger.warning(
                "回滚影子快照失败 commit=%s: %s",
                commit_hash,
                getattr(err, "stderr", err),
            )
            return False
        except Exception as e:
            logger.warning("回滚影子快照异常 commit=%s: %s", commit_hash, e)
            return False

    async def restore_checkpoint_async(self, commit_hash: str) -> bool:
        return await asyncio.to_thread(self.restore_checkpoint, commit_hash)


class PatchConflictError(Exception):
    """补丁回滚冲突异常：磁盘文件在补丁写入后被外部修改（SHA-256 不一致）"""

    def __init__(
        self,
        message: str,
        file_path: str,
        expected_sha256: str,
        current_sha256: str,
    ) -> None:
        super().__init__(message)
        self.message = message
        self.file_path = file_path
        self.expected_sha256 = expected_sha256
        self.current_sha256 = current_sha256


class SafePatchReverter:
    """安全单文件补丁回滚引擎：
    - 校验 post_write_sha256，防止覆盖用户在补丁之后的新增手工编辑（冲突抛出 PatchConflictError -> HTTP 409）
    - 依据 existed_before（老记录回退 original_content is not None）精确区分新建文件删除与既有空文件（如 __init__.py）保留
    - 支持基于 unified diff 的 hunk_indices 局部逆向回滚
    - 绝不调用 ShadowGitCheckpoint.restore_checkpoint（避免 git clean -fd 误删无关未追踪文件）
    """

    HUNK_HEADER_RE = re.compile(
        r"^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@"
    )

    @staticmethod
    def compute_sha256(content: str) -> str:
        norm = (content or "").replace("\r\n", "\n")
        return hashlib.sha256(norm.encode("utf-8", errors="replace")).hexdigest()

    @staticmethod
    def _resolve_safe_path(workspace_root: str, relative_path: str) -> Path:
        root = Path(workspace_root).resolve()
        raw_p = Path(relative_path.strip())
        target = raw_p.resolve() if raw_p.is_absolute() else (root / raw_p).resolve()
        if not (target == root or target.is_relative_to(root)):
            raise PermissionError(
                f"安全策略拦截：禁止访问工作区外部路径 '{relative_path}'"
            )
        return target

    @staticmethod
    def build_unified_diff(
        old_text: str,
        new_text: str,
        path: str,
        existed_before: bool = True,
    ) -> str:
        """生成标准 POSIX/Git Unified Diff（无末尾换行时显式补齐 '\\ No newline at end of file'，避免 difflib 粘连下一行）"""
        old_norm = (old_text or "").replace("\r\n", "\n")
        new_norm = (new_text or "").replace("\r\n", "\n")
        old_lines = (
            old_norm.splitlines(keepends=True) if existed_before and old_norm else []
        )
        new_lines = new_norm.splitlines(keepends=True) if new_norm else []
        raw_diff = list(
            difflib.unified_diff(
                old_lines,
                new_lines,
                fromfile=f"a/{path}" if existed_before else "/dev/null",
                tofile=f"b/{path}",
            )
        )
        out: list[str] = []
        for line in raw_diff:
            if line.endswith("\n"):
                out.append(line)
            else:
                out.append(f"{line}\n\\ No newline at end of file\n")
        return "".join(out)

    @classmethod
    def parse_unified_diff_hunks(cls, unified_diff: str) -> list[dict[str, Any]]:
        hunks: list[dict[str, Any]] = []
        current: Optional[dict[str, Any]] = None
        last_op: Optional[str] = None
        last_old_has_nl: Optional[bool] = None
        last_new_has_nl: Optional[bool] = None

        def _finalize_current() -> None:
            if current is None:
                return
            current["old_trailing_newline"] = (
                True if last_old_has_nl is None else last_old_has_nl
            )
            current["new_trailing_newline"] = (
                True if last_new_has_nl is None else last_new_has_nl
            )
            hunks.append(current)

        for raw_line in (unified_diff or "").splitlines(keepends=True):
            has_nl = raw_line.endswith(("\n", "\r"))
            line_no_nl = raw_line.rstrip("\r\n")
            m = cls.HUNK_HEADER_RE.match(line_no_nl)
            if m:
                _finalize_current()
                old_start = int(m.group(1))
                old_count = int(m.group(2)) if m.group(2) is not None else 1
                new_start = int(m.group(3))
                new_count = int(m.group(4)) if m.group(4) is not None else 1
                current = {
                    "old_start": old_start,
                    "old_count": old_count,
                    "new_start": new_start,
                    "new_count": new_count,
                    "lines": [],
                    "old_trailing_newline": True,
                    "new_trailing_newline": True,
                }
                last_op = None
                last_old_has_nl = None
                last_new_has_nl = None
                continue
            if current is None:
                continue
            if line_no_nl.startswith("\\"):
                # git diff / diff -u 的 "\ No newline at end of file" 标记
                if last_op == "-":
                    last_old_has_nl = False
                elif last_op == "+":
                    last_new_has_nl = False
                elif last_op == " ":
                    last_old_has_nl = False
                    last_new_has_nl = False
                continue
            if line_no_nl.startswith((" ", "-", "+")):
                op = line_no_nl[0]
                text = line_no_nl[1:]
                current["lines"].append((op, text))
                last_op = op
                if op == " ":
                    last_old_has_nl = has_nl
                    last_new_has_nl = has_nl
                elif op == "-":
                    last_old_has_nl = has_nl
                elif op == "+":
                    last_new_has_nl = has_nl

        _finalize_current()
        return hunks

    @classmethod
    def reverse_hunks(
        cls,
        current_content: str,
        hunks: list[dict[str, Any]],
        hunk_indices: list[int],
    ) -> str:
        """在内存中逆向应用指定 hunk_indices 对应的 diff hunk。"""
        norm_current = (current_content or "").replace("\r\n", "\n")
        trailing_newline = norm_current.endswith("\n")
        lines = norm_current.splitlines()

        unique_indices = sorted(set(int(i) for i in hunk_indices))
        for idx in unique_indices:
            if idx < 0 or idx >= len(hunks):
                raise ValueError(f"无效的 hunk 索引: {idx}（共 {len(hunks)} 个 hunk）")

        if not unique_indices:
            return norm_current

        selected = [hunks[idx] for idx in unique_indices]
        selected.sort(key=lambda h: h["new_start"], reverse=True)

        for hunk in selected:
            new_side = [txt for op, txt in hunk["lines"] if op in (" ", "+")]
            old_side = [txt for op, txt in hunk["lines"] if op in (" ", "-")]

            if hunk["new_count"] == 0:
                expected_idx = max(0, hunk["new_start"])
            else:
                expected_idx = max(0, hunk["new_start"] - 1)

            match_idx: Optional[int] = None
            n_len = len(new_side)
            if (
                expected_idx + n_len <= len(lines)
                and lines[expected_idx : expected_idx + n_len] == new_side
            ):
                match_idx = expected_idx
            elif n_len > 0:
                best_dist: Optional[int] = None
                for cand in range(0, len(lines) - n_len + 1):
                    if lines[cand : cand + n_len] == new_side:
                        dist = abs(cand - expected_idx)
                        if best_dist is None or dist < best_dist:
                            best_dist = dist
                            match_idx = cand
            elif expected_idx <= len(lines):
                match_idx = expected_idx

            if match_idx is None:
                raise ValueError(
                    f"无法定位 hunk (new_start={hunk['new_start']}) 对应的文件内容，可能已被外部修改"
                )

            at_eof = match_idx + n_len == len(lines)
            old_has_nl = hunk.get("old_trailing_newline", True)
            new_has_nl = hunk.get("new_trailing_newline", True)
            if at_eof and (old_has_nl != new_has_nl or len(lines) == 0):
                trailing_newline = bool(old_has_nl)

            lines[match_idx : match_idx + n_len] = old_side

        if not lines:
            return ""
        result = "\n".join(lines)
        if trailing_newline:
            result += "\n"
        return result

    @classmethod
    def revert_patch(
        cls,
        workspace_root: str,
        snapshot: dict[str, Any],
        hunk_indices: Optional[list[int]] = None,
        force: bool = False,
    ) -> dict[str, Any]:
        """安全回滚单个文件补丁（支持 SHA-256 冲突检测、existed_before 空文件保护与 hunk 局部回滚）。"""
        file_path = str(snapshot["file_path"])
        target = cls._resolve_safe_path(workspace_root, file_path)

        if target.exists() and target.is_file():
            current_disk_content = target.read_text(
                encoding="utf-8", errors="replace"
            ).replace("\r\n", "\n")
            current_sha256 = cls.compute_sha256(current_disk_content)
        else:
            current_disk_content = ""
            current_sha256 = ""

        expected_sha256 = snapshot.get("post_write_sha256")
        if expected_sha256 and not force and current_sha256 != expected_sha256:
            raise PatchConflictError(
                message=(
                    f"文件 '{file_path}' 在补丁应用后已被外部修改，继续回滚将覆盖新变更；"
                    "如需强制回滚请传入 force=True。"
                ),
                file_path=file_path,
                expected_sha256=expected_sha256,
                current_sha256=current_sha256,
            )

        orig_content = snapshot.get("original_content")
        raw_existed = snapshot.get("existed_before")
        existed_before = (
            bool(raw_existed)
            if raw_existed is not None
            else (orig_content is not None)
        )

        deleted = False
        reverted_content = ""

        if hunk_indices is not None:
            diff_str = snapshot.get("unified_diff") or ""
            mod_content = snapshot.get("modified_content")
            if not diff_str or (
                mod_content is not None
                and "\\ No newline at end of file" not in diff_str
                and (
                    (isinstance(orig_content, str) and orig_content != "" and not orig_content.endswith("\n"))
                    or (isinstance(mod_content, str) and mod_content != "" and not mod_content.endswith("\n"))
                )
            ):
                diff_str = cls.build_unified_diff(
                    orig_content or "",
                    mod_content or "",
                    file_path,
                    existed_before=existed_before,
                )
            hunks = cls.parse_unified_diff_hunks(diff_str)
            reverted_content = cls.reverse_hunks(
                current_disk_content, hunks, hunk_indices
            )
            if not existed_before and reverted_content == "":
                if target.exists():
                    target.unlink()
                deleted = True
            else:
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text(reverted_content, encoding="utf-8")
        else:
            if not existed_before:
                if target.exists():
                    target.unlink()
                reverted_content = ""
                deleted = True
            else:
                reverted_content = (
                    orig_content.replace("\r\n", "\n")
                    if isinstance(orig_content, str)
                    else ""
                )
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text(reverted_content, encoding="utf-8")

        return {
            "success": True,
            "file_path": file_path,
            "existed_before": existed_before,
            "deleted": deleted,
            "partial": hunk_indices is not None,
            "previous_content": current_disk_content,
            "reverted_content": reverted_content,
        }
