export type ModelProvider = "openai" | "anthropic";

export interface ModelProviderPreset {
  id: string;
  label: string;
  provider: ModelProvider;
  baseUrl: string;
  sampleName: string;
  sampleModelId: string;
  contextWindow: number;
}

export const MODEL_PROVIDER_PRESETS: ModelProviderPreset[] = [
  {
    id: "deepseek",
    label: "DeepSeek",
    provider: "openai",
    baseUrl: "https://api.deepseek.com/v1",
    sampleName: "DeepSeek V3",
    sampleModelId: "deepseek-chat",
    contextWindow: 65536,
  },
  {
    id: "openai",
    label: "OpenAI",
    provider: "openai",
    baseUrl: "https://api.openai.com/v1",
    sampleName: "GPT-4o",
    sampleModelId: "gpt-4o",
    contextWindow: 131072,
  },
  {
    id: "anthropic",
    label: "Anthropic Claude",
    provider: "anthropic",
    baseUrl: "https://api.anthropic.com/v1",
    sampleName: "Claude Sonnet",
    sampleModelId: "claude-sonnet-4-20250514",
    contextWindow: 200000,
  },
  {
    id: "ollama",
    label: "Ollama 本地",
    provider: "openai",
    baseUrl: "http://localhost:11434/v1",
    sampleName: "Ollama Local",
    sampleModelId: "qwen2.5:14b",
    contextWindow: 131072,
  },
];

export const CONTEXT_WINDOW_PRESETS: Array<{ label: string; val: number }> = [
  { label: "64K", val: 65536 },
  { label: "128K", val: 131072 },
  { label: "256K", val: 262144 },
  { label: "512K", val: 524288 },
  { label: "1M (推荐)", val: 1048576 },
  { label: "2M", val: 2097152 },
];

export const QUICK_BASE_URLS: Array<{
  label: string;
  url: string;
  provider?: ModelProvider;
}> = [
  { label: "DeepSeek", url: "https://api.deepseek.com/v1", provider: "openai" },
  { label: "OpenAI", url: "https://api.openai.com/v1", provider: "openai" },
  {
    label: "Anthropic",
    url: "https://api.anthropic.com/v1",
    provider: "anthropic",
  },
  { label: "Ollama", url: "http://localhost:11434/v1", provider: "openai" },
];
