import { existsSync } from "node:fs";
import { join } from "node:path";
import helmet from "helmet";
import { frontendCspDirectives } from "../backend/dist/common/csp.js";

const [appDir] = process.argv.slice(2);
if (!appDir || process.argv.length !== 3) {
  throw new Error("Usage: node scripts/generate-nginx-csp.mjs APP_DIST");
}
if (!existsSync(join(appDir, "index.html"))) {
  throw new Error("No UI build at " + appDir);
}
const directives = {
  ...helmet.contentSecurityPolicy.getDefaultDirectives(),
  ...frontendCspDirectives(appDir),
};

function policy(frameAncestors) {
  return Object.entries({ ...directives, "frame-ancestors": [frameAncestors] })
    .filter(([, sources]) => sources !== null)
    .map(([name, sources]) => [name, ...sources].join(" "))
    .join(";");
}

process.stdout.write(`# Generated from the served UI and Helmet's CSP.
map $upstream_http_content_security_policy $janosik_api_csp {
  "" "default-src 'none'; frame-ancestors 'none'";
  default "";
}

map $uri $janosik_csp {
  ~^/api/ $janosik_api_csp;
  default "${policy("'self'")}";
}

map $uri $janosik_share_csp {
  default "${policy("*")}";
}
`);
