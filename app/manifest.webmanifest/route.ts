import { proxyNiceOnePathViaSaudi } from "@/lib/saudi-fetch";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function handleManifest(request: Request): Promise<Response> {
  return proxyNiceOnePathViaSaudi(
    request,
    "https://niceonesa.com/manifest.webmanifest",
    { cacheControl: "public, max-age=3600" },
  );
}

export const GET = handleManifest;
export const HEAD = handleManifest;
