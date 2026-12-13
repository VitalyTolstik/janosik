import fs from "node:fs";
import path from "node:path";
import { Logger } from "@nestjs/common";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { static as serveStatic } from "express";
import type { NextFunction, Request, Response } from "express";
import { inlineScriptHashes } from "./csp";
import { markRequestLog } from "./request-log";

/** The API can serve the UI directly or run standalone behind a proxy. */
export interface FrontendConfig {
  /** Built app (index.html + assets); empty = not served. */
  appDir: string;
  /** Sub-path the app is served from (`/app/` or `/`); always slashed. */
  appBase: string;
}

/** `"/app"` → `"/app/"`, `"/"` → `"/"`. */
function normalizeBase(base: string): string {
  const trimmed = base.trim().replace(/^\/+|\/+$/g, "");
  return trimmed === "" ? "/" : `/${trimmed}/`;
}

/** Resolve a directory that actually holds an `index.html`, else `null`. */
function resolveDir(dir: string, label: string): string | null {
  const root = path.resolve(dir);
  if (!fs.existsSync(path.join(root, "index.html"))) {
    Logger.warn(
      `${label} "${root}" has no index.html — not serving it`,
      "Bootstrap",
    );
    return null;
  }
  return root;
}

// Keep the same strict, case-sensitive handoff as deploy/nginx.conf. Never
// forward arbitrary query strings (tokens, return URLs) to the application.
function entryQuery(url: string): string {
  const query = url.slice(url.indexOf("?") + 1);
  const language = /(?:^|&)lng=(ru|en)(?:&|$)/.exec(query)?.[1];
  const mode = /(?:^|&)mode=(login|register)(?:&|$)/.exec(query)?.[1];
  const parameters = new URLSearchParams();
  if (language) parameters.set("lng", language);
  if (mode) parameters.set("mode", mode);
  return parameters.size ? "?" + parameters.toString() : "";
}

export function serveFrontends(
  app: NestExpressApplication,
  config: FrontendConfig,
): void {
  if (!config.appDir.trim()) return;
  const appRoot = resolveDir(config.appDir, "STATIC_DIR");
  const base = normalizeBase(config.appBase);
  const appIndex = appRoot === null ? null : path.join(appRoot, "index.html");
  const recoveryRoot = path.resolve(__dirname, "../../../deploy/errors");
  const recoveryScripts = inlineScriptHashes([
    path.join(recoveryRoot, "gateway.html"),
    path.join(recoveryRoot, "gateway-ru.html"),
  ]).join(" ");
  const sendRecovery = (req: Request, res: Response, next: NextFunction) => {
    const appPath = req.path.slice(base === "/" ? 0 : base.length - 1);
    const embedded = appPath.startsWith("/s/");
    const requestedLanguage = req.query.lng;
    const russian =
      requestedLanguage === "ru" ||
      (requestedLanguage !== "en" &&
        /^ru(?:[-;,]|$)/i.test(req.get("Accept-Language") ?? ""));
    if (embedded) res.removeHeader("X-Frame-Options");
    res.set({
      "Cache-Control": "no-store",
      "Content-Security-Policy": `default-src 'none'; style-src 'self'; script-src ${recoveryScripts || "'none'"}; base-uri 'none'; frame-ancestors ${embedded ? "*" : "'self'"}`,
      "Referrer-Policy": "no-referrer",
      "X-Robots-Tag": "noindex, nofollow",
    });
    res.vary("Accept-Language");
    markRequestLog(res, {
      code: "service_unavailable",
      action: "frontend.gateway",
    });
    fs.readFile(
      path.join(recoveryRoot, russian ? "gateway-ru.html" : "gateway.html"),
      "utf8",
      (error, html) => {
        if (error) {
          if (res.headersSent) next(error);
          else
            res
              .status(503)
              .type("text")
              .send("Janosik is temporarily unavailable");
          return;
        }
        res.status(503).type("html").send(html);
      },
    );
  };

  const withoutBase = base === "/" ? "" : base.slice(0, -1);
  const isApi = (pathname: string) => /^\/api(?:\/|$)/i.test(pathname);
  const isAppPath = (pathname: string) =>
    pathname === withoutBase || pathname.startsWith(base);

  // Static middleware can finish before the SPA fallback. Tag only the
  // route class, never the share token or requested filename.
  app.use((req: Request, res: Response, next: NextFunction) => {
    if ((req.method !== "GET" && req.method !== "HEAD") || isApi(req.path))
      return next();

    const asset =
      req.path.startsWith(base + "assets/") ||
      /\.(?:m?js|css|svg|ico|png|jpe?g|gif|webp|avif|woff2?|webmanifest)$/i.test(
        req.path,
      );
    const route = asset
      ? "asset"
      : /^\/(?:ru\/)?docs(?:\/|$)/.test(req.path)
        ? "docs"
        : req.path === "/" || isAppPath(req.path)
          ? "app"
          : "site";
    markRequestLog(res, {
      action: "frontend.static",
      context: { stage: "static", route, cache: "off", mode: "read" },
    });

    if (req.path === "/" && base !== "/") {
      res
        .status(302)
        .set({
          Location: base + entryQuery(req.originalUrl),
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
        })
        .end();
      return;
    }
    if (req.path === withoutBase && withoutBase) {
      res.redirect(301, base + req.originalUrl.slice(withoutBase.length));
      return;
    }
    if (req.path === "/_janosik/gateway.css") {
      res.sendFile(path.join(recoveryRoot, "gateway.css"), (error) => {
        if (error) next(error);
      });
      return;
    }
    if (!isAppPath(req.path) || route === "docs") {
      res.status(404).type("text").send("Not found");
      return;
    }
    next();
  });

  if (appRoot !== null) {
    const files = serveStatic(appRoot, {
      index: false,
      setHeaders: (res, filePath) => {
        if (filePath.split(path.sep).includes("assets")) {
          res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        } else if (
          filePath.endsWith("index.html") ||
          /^(sw\.js|manifest\.webmanifest|version\.json)$/.test(
            path.basename(filePath),
          )
        ) {
          res.setHeader("Cache-Control", "no-cache");
        }
      },
    });
    app.use(base, (req: Request, res: Response, next: NextFunction) => {
      if (base === "/" && isApi(req.path)) return next();
      files(req, res, next);
    });
  }

  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.method !== "GET" && req.method !== "HEAD") return next();
    if (isApi(req.path)) return next();
    if (isAppPath(req.path)) {
      const appPath = req.path.slice(withoutBase.length);
      if (
        // A root-mounted UI must not claim former site URLs as client routes.
        (base === "/" &&
          !/^\/(?:$|(?:board|admin|agents|s|inbox|impersonate)(?:\/|$))/.test(
            appPath,
          )) ||
        /^\/(?:assets|icons)(?:\/|$)/.test(appPath) ||
        /^\/(?:sw\.js|manifest\.webmanifest|version\.json|icon\.svg|favicon\.ico)$/.test(
          appPath,
        )
      ) {
        res.status(404).type("text").send("Not found");
        return;
      }
      if (appIndex === null) {
        sendRecovery(req, res, next);
        return;
      }
      // Public share pages may be embedded by any site (TASK-58 `?embed=1`).
      if (req.path.startsWith(`${base}s/`)) {
        res.removeHeader("X-Frame-Options");
        const csp = res.getHeader("Content-Security-Policy");
        if (typeof csp === "string") {
          res.setHeader(
            "Content-Security-Policy",
            csp.replace("frame-ancestors 'self'", "frame-ancestors *"),
          );
        }
        res.setHeader("X-Robots-Tag", "noindex, nofollow");
      }
      res.setHeader("Cache-Control", "no-cache");
      res.sendFile(appIndex, (error) => {
        if (
          error &&
          !res.headersSent &&
          (error as NodeJS.ErrnoException).code === "ENOENT"
        ) {
          sendRecovery(req, res, next);
        } else if (error) next(error);
      });
      return;
    }

    next();
  });

  if (appRoot !== null) {
    Logger.log(`Serving app from ${appRoot} at ${base}`, "Bootstrap");
  }
}
