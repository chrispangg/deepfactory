import { createMDX } from "fumadocs-mdx/next";

/** @type {import('next').NextConfig} */
const isStandalone = process.env.NEXT_OUTPUT === "standalone";
const isDev = process.env.NODE_ENV === "development";
const apiTarget = process.env.SPECFOUNDRY_API_URL ?? "http://127.0.0.1:4310";

const nextConfig = {
  reactStrictMode: true,
  output: isStandalone ? "standalone" : "export",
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
