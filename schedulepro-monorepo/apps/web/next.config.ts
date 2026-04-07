import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  transpilePackages: [
    "@schedulepro/contracts",
    "@schedulepro/sdk",
    "@schedulepro/ui",
    "tldraw",
    "@tldraw/tldraw"
  ]
};

export default nextConfig;
