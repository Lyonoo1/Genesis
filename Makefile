# ==============================================================================
# Genesis 项目统一工程调度 Makefile
# ==============================================================================

SHELL := /bin/bash
.PHONY: help dev dev-api dev-web install test test-api test-web build clean docker-up docker-down prod-up prod-down prod-logs deploy deploy-push rollback prod-status prod-health

help:
	@echo "Genesis 命令集:"
	@echo "  make dev          - 一键启动本地前后端 (带端口与环境检查)"
	@echo "  make dev-api      - 仅启动 FastAPI 后端 (:8000)"
	@echo "  make dev-web      - 仅启动 Next.js 前端 (:3000)"
	@echo "  make install      - 安装前后端所有依赖 (uv + pnpm)"
	@echo "  make test         - 执行前后端全量测试与校验"
	@echo "  make build        - 构建前端生产包"
	@echo "  make clean        - 清理缓存、日志与临时沙箱目录"
	@echo "  make docker-up    - 启动 Docker Compose 容器编排"
	@echo "  make docker-down  - 停止 Docker Compose 容器编排"
	@echo "  make deploy       - 统一上线发版 (自动选路 SSH/Webhook/Actions)"
	@echo "  make deploy-push  - 本地双端校验 + 零停机上线 + 验收后推 origin/main"
	@echo "  make rollback     - 紧急秒级回滚 (可指定 SHA=xxx)"
	@echo "  make prod-status  - 查看线上版本、容器、镜像快照与 SQLite 备份状态"
	@echo "  make prod-health  - 执行线上四维深度健康检查"

# 本地联调
dev:
	@chmod +x ./scripts/dev.sh
	@./scripts/dev.sh

dev-api:
	cd api && uv run uvicorn main:app --reload --port 8000

dev-web:
	cd web && pnpm dev

# 依赖安装
install:
	@echo "安装后端 Python 依赖 (uv)..."
	cd api && uv sync
	@echo "安装前端 Node.js 依赖 (pnpm)..."
	cd web && pnpm install

# 测试与校验
test: test-api test-web

test-api:
	@echo "运行后端单测..."
	cd api && uv run pytest

test-web:
	@echo "运行前端类型检查与 Lint..."
	cd web && pnpm lint

# 生产构建
build:
	cd web && pnpm build

# 缓存清理
clean:
	@echo "清理临时产物..."
	rm -rf web/.next
	rm -rf api/__pycache__ api/*/__pycache__ api/*/*/__pycache__
	rm -rf api/.pytest_cache
	rm -rf /tmp/genesis/sandboxes/*
	@echo "清理完成。"

# Docker 容器编排 (开发环境)
docker-up:
	docker compose up --build -d

docker-down:
	docker compose down

# 生产环境发布编排 (包含 Nginx 反向代理与持久化挂载)
prod-up:
	docker compose -f docker-compose.prod.yml up --build -d

prod-down:
	docker compose -f docker-compose.prod.yml down

prod-logs:
	docker compose -f docker-compose.prod.yml logs -f --tail=100

# 统一自动化发版与运维入口（电脑 & 手机共用）
deploy:
	@bash ./ops/release.sh deploy

deploy-push:
	@bash ./ops/release.sh deploy --push

rollback:
	@bash ./ops/release.sh rollback $(SHA)

prod-status:
	@bash ./ops/release.sh status

prod-health:
	@bash ./ops/release.sh health
