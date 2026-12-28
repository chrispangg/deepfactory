import { createMDX } from "fumadocs-mdx/next";

/** @type {import('next').NextConfig} */
const isStandalone = process.env.NEXT_OUTPUT === "standalone";
const isDev = process.env.NODE_ENV === "development";
const apiTarget = process.env.DEEPFACTORY_API_URL ?? process.env.SPECFOUNDRY_API_URL ?? "http://127.0.0.1:4310";

// `demo/build.ts` sets this. The demo has its own output folder, so it never replaces the app's.
const demoRequest = process.env.NEXT_PUBLIC_DEMO_REQUEST ?? "";

const nextConfig = {
  reactStrictMode: true,
  typescript: {
    // CI's `build` job sets this because the required `types` job already runs full TypeScript checks.
    ignoreBuildErrors: process.env.DEEPFACTORY_SKIP_NEXT_TYPECHECK === "1",
  },
  env: {
    // Always defined, because the build drops code behind an empty setting but not a missing one.
    NEXT_PUBLIC_DEMO_REQUEST: demoRequest,
  },
  ...(demoRequest ? { basePath: "/demo", distDir: "out-demo" } : {}),
  output: isStandalone ? "standalone" : "export",
  // The blog's routes are named `page.blog.tsx` and `route.blog.ts`, so a demo build (which
  // lists no `blog.*` extension) doesn't see them at all. See `src/app/blog`.
  pageExtensions: demoRequest ? ["tsx", "ts"] : ["blog.tsx", "blog.ts", "tsx", "ts"],
  images: {
    unoptimized: true,
  },
  ...(isDev || isStandalone
    ? {
        async rewrites() {
          return {
            beforeFiles: [
              {
                source: "/api/health",
                destination: `${apiTarget}/api/health`,
              },
            ],
            afterFiles: [
              {
                source: "/api/:path*",
                destination: `${apiTarget}/api/:path*`,
              },
              {
                source: "/webhooks/:path*",
                destination: `${apiTarget}/webhooks/:path*`,
              },
            ],
          };
        },
      }
    : {}),
};

const withMDX = createMDX();

export default withMDX(nextConfig);
