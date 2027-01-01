/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  output: process.env.NEXT_STANDALONE === 'true' || process.platform !== 'win32' ? 'standalone' : undefined,
  // Required for src/app/global-not-found.tsx so apps/web with two root layouts ((vi) and (en)) server-renders 404 pages (#14260).
  experimental: {
    globalNotFound: true,
  },
  // The site uses no next/image (its only image is an inline data URL in the OG image), so the optimizer stays off and
  // allows no remote host: /_next/image fetches nothing (#1616). A page that needs next/image later lists its exact
  // hosts.
  images: {
    unoptimized: true,
  },
  async headers() {
    return [
      {
        source: '/media/:path*',
        headers: [
          {
            key: 'Cache-Control',
            value: 'public, max-age=31536000, immutable',
          },
        ],
      },
    ];
  },
};

export default nextConfig;
