import type { NextConfig } from "next";

const NICEONE_CDN = "https://cdn.niceonesa.com";

const nextConfig: NextConfig = {
  /* config options here */
  devIndicators: false,
  serverExternalPackages: ["ssh2"],
  async rewrites() {
    return {
      beforeFiles: [],
      afterFiles: [
        {
          source: "/web/:path*",
          destination: `${NICEONE_CDN}/web/:path*`,
        },
        {
          source: "/_nuxt/:path*",
          destination: `${NICEONE_CDN}/web/assets_v3/_nuxt/:path*`,
        },
        {
          source: "/images/:path*",
          destination: `${NICEONE_CDN}/web/assets_v3/images/:path*`,
        },
      ],
      fallback: [],
    };
  },
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          {
            key: "X-Robots-Tag",
            value: "noindex, nofollow, noarchive",
          },
        ],
      },
      {
        // Apply CORS headers to logo files
        source: "/lk-logo.svg",
        headers: [
          {
            key: "Access-Control-Allow-Origin",
            value: "*",
          },
          {
            key: "Access-Control-Allow-Methods",
            value: "GET, OPTIONS",
          },
          {
            key: "Access-Control-Allow-Headers",
            value: "Content-Type",
          },
        ],
      },
      {
        // Apply CORS headers to dark logo file
        source: "/lk-logo-dark.svg",
        headers: [
          {
            key: "Access-Control-Allow-Origin",
            value: "*",
          },
          {
            key: "Access-Control-Allow-Methods",
            value: "GET, OPTIONS",
          },
          {
            key: "Access-Control-Allow-Headers",
            value: "GET, OPTIONS",
          },
        ],
      },
    ];
  },
};

export default nextConfig;
