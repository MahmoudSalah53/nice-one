import { proxyNiceOnePathViaSaudi } from "@/lib/saudi-fetch";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function handleIpx(request: Request): Promise<Response> {
  const reqUrl = new URL(request.url);
  if (!reqUrl.pathname.startsWith("/_ipx/")) {
    return new Response("Not Found", { status: 404 });
  }
  const upstreamUrl = `https://niceonesa.com${reqUrl.pathname}${reqUrl.search}`;
  return proxyNiceOnePathViaSaudi(request, upstreamUrl, {
    cacheControl: "public, max-age=3600",
  });
}

export const GET = handleIpx;
export const HEAD = handleIpx;
