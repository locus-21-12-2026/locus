import { randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

function deny(res: ServerResponse, status: number): false {
  res.writeHead(status).end();
  return false;
}

// Routes decide whether an operation mutates data (POST /api/sql can read).
export function requireWrite(res: ServerResponse, allowWrite = false): boolean {
  return allowWrite === true || deny(res, 403);
}

export function createSecurity(port: number, host = "127.0.0.1") {
  if (host !== "127.0.0.1") throw new Error("Studio must bind to 127.0.0.1");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid port");
  const hosts = [`${host}:${port}`, `localhost:${port}`];
  // Browser cookies share a host across ports. Give each Studio its own slot.
  const cookiePrefix = `locus_session_${port}=`;
  const token = randomBytes(16).toString("hex");
  const expected = Buffer.from(token);
  function valid(value: unknown) {
    return typeof value === "string" && /^[a-f0-9]{32}$/.test(value)
      && timingSafeEqual(Buffer.from(value), expected);
  }

  function authorize(req: IncomingMessage, res: ServerResponse): boolean {
    const { origin, authorization, cookie } = req.headers;
    if (!hosts.includes(req.headers.host ?? "") || req.headersDistinct.host?.length !== 1 ||
        (origin !== undefined && !hosts.some(h => origin === `http://${h}`))) {
      return deny(res, 403);
    }
    const raw = req.url ?? "";
    if (!raw.startsWith("/") || raw.startsWith("//") || raw.includes("\\")) return deny(res, 400);
    const url = new URL(raw, "http://localhost");
    if (req.method === "GET" && url.pathname === "/" && url.searchParams.has("token")) {
      if (!valid(url.searchParams.get("token"))) return deny(res, 401);
      res.writeHead(302, {
        "Set-Cookie": `${cookiePrefix}${token}; HttpOnly; SameSite=Strict; Path=/`,
        Location: "/",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      }).end();
      return false;
    }
    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
      const session = cookie?.split(";").map(c => c.trim()).find(c => c.startsWith(cookiePrefix));
      if (!valid(session?.slice(cookiePrefix.length)) &&
          !valid(authorization?.match(/^Bearer (.+)$/i)?.[1]) &&
          !valid(req.headers["x-locus-token"])) return deny(res, 401);
    }
    return true;
  }
  return { host, port, token, authorize };
}
