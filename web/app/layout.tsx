import type { Metadata } from "next";
import localFont from "next/font/local";
import "./globals.css";
import "@xterm/xterm/css/xterm.css";
import { ThemeSynchronizer } from "@/components/theme/ThemeSynchronizer";
import { ZERO_FOUC_THEME_SCRIPT } from "@/lib/themeScript";

const geistSans = localFont({
  src: "./fonts/GeistVF.woff",
  variable: "--font-geist-sans",
  weight: "100 900",
});
const geistMono = localFont({
  src: "./fonts/GeistMonoVF.woff",
  variable: "--font-geist-mono",
  weight: "100 900",
});

export const metadata: Metadata = {
  title: "Genesis | AI 智能体工作台",
  description: "工业级高密度沉浸式 AI 智能体协同开发工作台",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="zh-CN"
      data-theme="dark"
      data-density="comfortable"
      className={`${geistSans.variable} ${geistMono.variable} dark`}
      suppressHydrationWarning
    >
      <head>
        <meta name="color-scheme" content="light dark" />
        <script
          dangerouslySetInnerHTML={{
            __html: ZERO_FOUC_THEME_SCRIPT,
          }}
        />
      </head>
      <body
        className="font-sans bg-canvas text-fg-primary antialiased"
        suppressHydrationWarning
      >
        <ThemeSynchronizer />
        {children}
      </body>
    </html>
  );
}
