import { proxyNiceOnePathViaSaudi } from "@/lib/saudi-fetch";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function handleNiceOneApi(request: Request): Promise<Response> {
  const reqUrl = new URL(request.url);
  if (!reqUrl.pathname.startsWith("/api/")) {
    return new Response("Not Found", { status: 404 });
  }
  const upstreamUrl = `https://niceonesa.com${reqUrl.pathname}${reqUrl.search}`;
  return proxyNiceOnePathViaSaudi(request, upstreamUrl);
}

export const GET = handleNiceOneApi;
export const POST = handleNiceOneApi;
export const PUT = handleNiceOneApi;
export const PATCH = handleNiceOneApi;
export const DELETE = handleNiceOneApi;
export const HEAD = handleNiceOneApi;

export async function OPTIONS() {
  return new Response(null, { status: 204 });
}
