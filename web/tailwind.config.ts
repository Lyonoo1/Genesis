import type { Config } from "tailwindcss";

const config: Config = {
  darkMode: ["class"],
  content: [
    "./pages/**/*.{js,ts,jsx,tsx,mdx}",
    "./components/**/*.{js,ts,jsx,tsx,mdx}",
    "./app/**/*.{js,ts,jsx,tsx,mdx}",
  ],
  theme: {
    extend: {
      colors: {
        // Precision Graphite Semantic Tokens (with <alpha-value> opacity modifier support)
        canvas: "rgb(var(--bg-canvas-rgb) / <alpha-value>)",
        panel: "rgb(var(--bg-panel-rgb) / <alpha-value>)",
        surface: "rgb(var(--bg-surface-rgb) / <alpha-value>)",
        elevated: "rgb(var(--bg-elevated-rgb) / <alpha-value>)",
        hover: "var(--bg-hover)",
        active: "var(--bg-active)",
        hairline:
          "rgb(var(--border-hairline-rgb) / calc(var(--border-hairline-alpha) * <alpha-value>))",
        strong:
          "rgb(var(--border-strong-rgb) / calc(var(--border-strong-alpha) * <alpha-value>))",
        fg: {
          primary: "rgb(var(--fg-primary-rgb) / <alpha-value>)",
          secondary: "rgb(var(--fg-secondary-rgb) / <alpha-value>)",
          muted: "rgb(var(--fg-muted-rgb) / <alpha-value>)",
        },
        accent: {
          DEFAULT: "rgb(var(--accent-rgb) / <alpha-value>)",
          fg: "var(--accent-fg)",
          // Legacy aliases retained for untouched views, mapped to semantic/restrained palette
          blue: "rgb(var(--accent-rgb) / <alpha-value>)",
          cyan: "rgb(var(--accent-rgb) / <alpha-value>)",
          purple: "rgb(var(--accent-rgb) / <alpha-value>)",
          green: "rgb(var(--status-success-rgb) / <alpha-value>)",
          emerald: "rgb(var(--status-success-rgb) / <alpha-value>)",
          amber: "rgb(var(--status-warning-rgb) / <alpha-value>)",
          orange: "rgb(var(--status-warning-rgb) / <alpha-value>)",
          coral: "rgb(var(--status-danger-rgb) / <alpha-value>)",
        },
        status: {
          success: "rgb(var(--status-success-rgb) / <alpha-value>)",
          warning: "rgb(var(--status-warning-rgb) / <alpha-value>)",
          danger: "rgb(var(--status-danger-rgb) / <alpha-value>)",
        },

        // Legacy compatibility aliases mapped to CSS variables so both themes work cleanly
        background: "var(--bg-canvas)",
        foreground: "var(--fg-primary)",
        sidebar: "var(--bg-panel)",
        "surface-sidebar": "var(--bg-elevated)",
        "surface-hover": "var(--bg-hover)",
        composer: "var(--bg-surface)",
        "composer-border": "var(--border-hairline)",
        "hairline-hover": "var(--border-strong)",
        void: "var(--bg-canvas)",
        codex: {
          text: "var(--fg-primary)",
          muted: "var(--fg-secondary)",
          subtle: "var(--fg-muted)",
        },
        genesis: {
          primary: "var(--fg-primary)",
          secondary: "var(--fg-secondary)",
          muted: "var(--fg-muted)",
          code: "var(--fg-primary)",
        },
      },
      fontFamily: {
        sans: [
          "var(--font-geist-sans)",
          "-apple-system",
          "BlinkMacSystemFont",
          '"SF Pro Text"',
          '"PingFang SC"',
          '"Hiragino Sans GB"',
          '"Microsoft YaHei UI"',
          '"Microsoft YaHei"',
          '"Segoe UI"',
          "Roboto",
          '"Helvetica Neue"',
          "Arial",
          "sans-serif",
        ],
        mono: [
          "var(--font-geist-mono)",
          '"JetBrains Mono"',
          "ui-monospace",
          "SFMono-Regular",
          "Menlo",
          "Monaco",
          "Consolas",
          '"Liberation Mono"',
          '"PingFang SC"',
          '"Hiragino Sans GB"',
          '"Microsoft YaHei UI"',
          '"Microsoft YaHei"',
          "monospace",
        ],
      },
      fontSize: {
        "2xs": ["11px", { lineHeight: "16px" }],
        xs: ["12px", { lineHeight: "16px" }],
        sm: ["13px", { lineHeight: "18px" }],
        prose: ["14.5px", { lineHeight: "1.65" }],
        code: ["12.5px", { lineHeight: "1.55" }],
        title: ["16px", { lineHeight: "22px" }],
      },
      borderRadius: {
        ctrl: "4px",
        card: "8px",
        modal: "12px",
      },
    },
  },
  plugins: [require("tailwindcss-animate")],
};
export default config;
