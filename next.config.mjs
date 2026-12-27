
// @ts-check
/** @type {import('next').NextConfig} */


const nextConfig = {
  images: {
    unoptimized: true,
  },
  serverExternalPackages: ["weaviate-client"],
};

export default nextConfig;
