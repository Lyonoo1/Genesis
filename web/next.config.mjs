import { PHASE_DEVELOPMENT_SERVER } from "next/constants.js";

/** @type {(phase: string) => import('next').NextConfig} */
export default function nextConfig(phase) {
  const isDev = phase === PHASE_DEVELOPMENT_SERVER;
  const isDesktop = process.env.DESKTOP_BUILD === "true";
  const basePath = isDesktop ? "" : (process.env.NEXT_PUBLIC_BASE_PATH || "/genesis");

  return {
    distDir: isDev ? ".next-dev" : isDesktop ? ".next-desktop" : ".next",
    output: isDesktop ? "export" : undefined,
    basePath: basePath || undefined,
    assetPrefix: basePath || undefined,
    env: isDesktop
      ? {
          NEXT_PUBLIC_BASE_PATH: "",
          NEXT_PUBLIC_API_BASE_URL: "",
        }
      : undefined,
    images: {
      unoptimized: true,
    },
    eslint: {
      ignoreDuringBuilds: false,
    },
    typescript: {
      ignoreBuildErrors: false,
    },
    ...(isDesktop
      ? {}
      : {
          async redirects() {
            return [
              ...(basePath
                ? [
                    {
                      source: "/",
                      destination: basePath,
                      basePath: false,
                      permanent: false,
                    },
                  ]
                : []),
            ];
          },
          async rewrites() {
            const internalApi = process.env.INTERNAL_API_URL || "http://localhost:8000";
            return [
              {
                source: "/db",
                destination: `${internalApi}/db`,
              },
              {
                source: "/api/db/:path*",
                destination: `${internalApi}/api/db/:path*`,
              },
            ];
          },
        }),
  };
}
