from pydantic import Field, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict
from typing import Optional

DEFAULT_INSECURE_JWT_SECRET = "genesis-standalone-secret-key-at-least-32chars"


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    # Environment & Server
    ENVIRONMENT: str = Field(default="production", description="运行环境 (production / development)")
    HOST: str = Field(default="127.0.0.1", description="服务监听主机地址")
    PORT: int = Field(default=8000, description="服务监听端口")
    FRONTEND_URL: str = Field(
        default="http://localhost:3000",
        description="前端生产域名或本地开发地址",
    )
    ALLOWED_ORIGINS: str = Field(
        default="",
        description="允许的 CORS Origin 逗号分隔精确白名单",
    )
    ENABLE_DB_VIEWER: bool = Field(
        default=False,
        description="是否开启开发环境 /db 调试控制台（生产环境始终禁止）",
    )
    ALLOW_LOCAL_MCP_COMMAND: bool = Field(
        default=False,
        description="非桌面端模式下是否显式放开 local_command 类型 MCP（Web 模式默认禁用）",
    )
    ALLOW_LOCAL_LLM_HOSTS: str = Field(
        default="",
        description="显式放行的本地 LLM 主机白名单（如 localhost,127.0.0.1，用于本机 Ollama/vLLM）",
    )
    ALLOW_PROXY_FAKE_IP: Optional[bool] = Field(
        default=None,
        description="是否放行域名 DNS 解析到代理 Fake-IP (198.18.0.0/15)；留空时仅在 STANDALONE_MODE 或非 production 环境自动放行",
    )

    # Supabase Credentials (可选：单机桌面端可脱机运行)
    SUPABASE_URL: str = Field(
        default="https://your-project.supabase.co",
        description="Supabase 项目 URL",
    )
    SUPABASE_KEY: str = Field(
        default="your-supabase-service-or-anon-key",
        description="Supabase API 密钥",
    )
    SUPABASE_JWT_SECRET: Optional[str] = Field(
        default=None,
        description="Supabase JWT 签名 Secret，用于本地脱机高速验签",
    )

    # Standalone Mode & Local Auth (桌面端单机架构)
    STANDALONE_MODE: bool = Field(
        default=False,
        description="是否开启单机桌面端模式（仅桌面端 Sidecar 或显式配置时开启）",
    )
    GENESIS_IPC_SECRET: str = Field(
        default="",
        description="桌面端 Electron 主进程启动 Sidecar 时注入的随机 IPC 共享密钥",
    )
    JWT_SECRET: str = Field(
        default=DEFAULT_INSECURE_JWT_SECRET,
        description="本地内置 JWT 签名密钥（生产环境必须显式配置 >=32 字节强随机密钥）",
    )
    ADMIN_PASSWORD: Optional[str] = Field(
        default=None,
        description="单机管理员访问密码",
    )

    @model_validator(mode="after")
    def validate_production_security(self) -> "Settings":
        """生产环境启动强校验：禁止使用默认弱 JWT_SECRET 或短于 32 字节的密钥"""
        env = (self.ENVIRONMENT or "").strip().lower()
        secret = (self.JWT_SECRET or "").strip()
        if env == "production":
            if not secret or secret == DEFAULT_INSECURE_JWT_SECRET or len(secret) < 32:
                raise RuntimeError(
                    "安全启动拦截：ENVIRONMENT=production 时必须在环境变量中显式配置长度 >= 32 字节且非默认值的 JWT_SECRET"
                )
        return self

    @property
    def has_active_supabase(self) -> bool:
        """检查当前是否处于有效 Supabase 云端同步模式（单机模式或占位地址时直接短路）"""
        if self.STANDALONE_MODE:
            return False
        if not self.SUPABASE_URL:
            return False
        lower_url = self.SUPABASE_URL.lower()
        if "placeholder" in lower_url or "your-project" in lower_url:
            return False
        return True

    # LLM API Keys & Base URLs
    OPENAI_API_KEY: Optional[str] = Field(
        default=None, description="OpenAI API 密钥"
    )
    OPENAI_BASE_URL: str = Field(
        default="https://api.openai.com/v1",
        description="OpenAI API Base URL (支持中转与第三方如 DeepSeek/Qwen)",
    )
    ANTHROPIC_API_KEY: Optional[str] = Field(
        default=None, description="Anthropic API 密钥"
    )
    ANTHROPIC_BASE_URL: str = Field(
        default="https://api.anthropic.com/v1",
        description="Anthropic API Base URL",
    )

    # Sandbox Config
    SANDBOX_TMP_DIR: str = Field(
        default="/tmp/genesis/sandboxes",
        description="本地容器 Skill 沙箱解压根目录",
    )
    SANDBOX_TIMEOUT_SECONDS: int = Field(
        default=30, description="沙箱单次运行超时硬上限 (秒)"
    )

    # Human-in-the-loop Confirmation Config
    CONFIRMATION_TIMEOUT_S: int = Field(
        default=300, ge=5, le=3600, description="人机协同确认/澄清气泡等待超时时间 (秒)"
    )


settings = Settings()
