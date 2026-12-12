import { createHash } from "node:crypto";
import type { Plugin } from "vite";
import manifest from "../package.json" with { type: "json" };

const release = /^\d{1,5}\.\d{1,5}\.\d{1,5}(?:-[a-zA-Z0-9.-]{1,24})?$/.test(
  manifest.version,
)
  ? manifest.version
  : "";

const copy = {
  startup: {
    en: [
      "Janosik couldn't start",
      "Reload to try downloading the application again.",
      "Enable JavaScript in your browser and reload this page.",
    ],
    ru: [
      "Janosik не запустился",
      "Перезагрузите страницу, чтобы снова загрузить приложение.",
      "Включите JavaScript в браузере и перезагрузите страницу.",
    ],
  },
  offline: {
    en: [
      "No connection. No saved page.",
      "Reconnect to the internet, then open this page again.",
    ],
    ru: [
      "Нет связи и сохранённой страницы",
      "Восстановите подключение и откройте эту страницу снова.",
    ],
  },
} as const;

const styles = `<style>
#janosik-document-recovery{color-scheme:light dark;--paper:light-dark(#edf2f8,#0d1421);--card:light-dark(#fafbfe,#151e2f);--ink:light-dark(#182236,#f0f5ff);--muted:light-dark(#50617a,#a9bad4);--line:light-dark(#cdd9e9,#30415d);--accent:#537bfa;box-sizing:border-box;position:fixed;inset:0;overflow:auto;display:grid;place-items:safe center;padding:clamp(12px,4vw,36px);background:radial-gradient(ellipse at 50% 35%,color-mix(in srgb,var(--accent) 15%,var(--paper)),var(--paper) 70%);color:var(--ink);font:16px/1.5 system-ui,sans-serif;z-index:10001}
html.light #janosik-document-recovery{color-scheme:light}html.dark #janosik-document-recovery{color-scheme:dark}
#janosik-document-recovery *,#janosik-document-recovery *::before,#janosik-document-recovery *::after{box-sizing:border-box}
#janosik-document-recovery[data-kind=offline]{--accent:#24acad}
html[data-theme=light] #janosik-document-recovery{color-scheme:light}html[data-theme=dark] #janosik-document-recovery{color-scheme:dark}
#janosik-document-recovery[data-kind=startup]{visibility:hidden;animation:janosik-reveal 0s 4s both}
@keyframes janosik-reveal{to{visibility:visible}}
#janosik-document-recovery .document-card{width:min(100%,43rem);overflow:hidden;border:1px solid var(--line);border-radius:24px;background:var(--card);box-shadow:0 24px 80px -24px #081e4a66}
#janosik-document-recovery .document-scene{position:relative;display:grid;min-height:clamp(10rem,34vw,15rem);place-items:center;overflow:hidden;padding:54px 12px 12px;border-bottom:1px solid var(--line);background:radial-gradient(color-mix(in srgb,var(--accent) 35%,transparent) 1px,transparent 1px) center/18px 18px,radial-gradient(ellipse at 50% 85%,color-mix(in srgb,var(--accent) 25%,var(--paper)),var(--paper) 72%)}
#janosik-document-recovery .document-brand{position:absolute;inset:16px auto auto 20px;display:flex;align-items:center;gap:8px;font-size:17px;font-weight:750}
#janosik-document-recovery .document-brand::before{display:block;width:28px;aspect-ratio:1;border-radius:8px;background:radial-gradient(ellipse at center,#e6f4ff 18%,transparent 21%),linear-gradient(135deg,#2459df,#32b2e2);content:""}
#janosik-document-recovery .document-art{display:grid;width:min(78%,21rem);aspect-ratio:2.7;grid-template-columns:1fr .62fr 1fr;align-items:center;gap:8px}
#janosik-document-recovery .document-art i{height:80%;border:1px solid var(--line);border-radius:12px;background:repeating-linear-gradient(90deg,transparent 0 23%,color-mix(in srgb,var(--accent) 14%,var(--card)) 23% 26%,transparent 26% 33%),var(--card);transform:rotate(-8deg);box-shadow:0 10px 24px #081e4a40}
#janosik-document-recovery .document-art i:last-child{transform:rotate(8deg);border:1px dashed var(--accent);opacity:.65}
#janosik-document-recovery .document-art b{display:grid;aspect-ratio:1;place-items:center;border:1px solid #ffffff3b;border-radius:27%;background:var(--accent);color:#082144;box-shadow:0 0 0 5px color-mix(in srgb,var(--accent) 20%,transparent);font-size:clamp(18px,5vw,36px);line-height:1;transform:rotate(-8deg)}
#janosik-document-recovery .document-content{padding:clamp(20px,4vw,32px)}
#janosik-document-recovery h1{margin:0;color:var(--ink);font-size:clamp(1.55rem,4.4vw,2.4rem);line-height:1.13;letter-spacing:-.03em;overflow-wrap:anywhere}
#janosik-document-recovery p{margin:10px 0 18px;color:var(--muted);font-size:14px}
#janosik-document-recovery a{display:inline-flex;min-height:44px;align-items:center;justify-content:center;gap:8px;border-radius:12px;padding:0 18px;background:#2459df;color:white;font-size:14px;font-weight:650;text-decoration:none}
#janosik-document-recovery :focus-visible{outline:2px solid var(--accent);outline-offset:3px}
#janosik-document-recovery .document-lang{display:flex;align-items:center;gap:5px;margin:14px 0 0;color:var(--muted);font-size:12px}
#janosik-document-recovery label{margin-inline-end:8px}
#janosik-document-recovery:not(:has(#janosik-recovery-ru:checked)) .document-ru,#janosik-document-recovery:has(#janosik-recovery-ru:checked) .document-en{display:none}
#janosik-document-recovery .document-no-js{display:none}
#janosik-document-recovery .document-support{margin-top:12px}
#janosik-document-recovery code{display:block;overflow-wrap:anywhere;user-select:all;font-size:13px}
#janosik-document-recovery .document-support [role=status]{margin-inline-start:8px;font-size:13px;color:var(--muted)}
#janosik-document-recovery button{margin-top:6px;min-height:36px;border:1px solid var(--line);border-radius:8px;padding:4px 10px;background:var(--card);color:var(--ink);font:inherit;cursor:pointer}
@media(scripting:none){#janosik-document-recovery[data-kind=startup]{visibility:visible;animation:none}#janosik-document-recovery[data-kind=startup] .document-no-js{display:block}#janosik-document-recovery[data-kind=startup] .document-js{display:none}}
@media(max-width:480px){#janosik-document-recovery a{width:100%}}
</style>`;

function recoveryMarkup(kind: keyof typeof copy, russian = false) {
  const words = copy[kind];
  const locale = (lang: "en" | "ru") => {
    const [title, body, noJs] = words[lang];
    return `<article class="document-${lang}" lang="${lang}"><h1>${title}</h1><p class="document-js">${body}</p>${noJs ? `<p class="document-no-js">${noJs}</p>` : ""}<a href=""><span aria-hidden="true">↻</span>${lang === "ru" ? "Повторить" : "Try again"}</a>${kind === "startup" ? `<p>${lang === "ru" ? "Версия приложения" : "App version"} ${release}</p><div class="document-support" hidden><span>${lang === "ru" ? "Код для поддержки" : "Support code"}</span><code></code><button type="button" class="document-copy" data-copied="${lang === "ru" ? "Скопировано" : "Copied"}" data-manual="${lang === "ru" ? "Выделите и скопируйте код вручную." : "Select and copy the code manually."}">${lang === "ru" ? "Скопировать" : "Copy"}</button><span role="status"></span></div>` : ""}</article>`;
  };
  return `${styles}<main id="janosik-document-recovery" data-kind="${kind}"${kind === "startup" ? ` data-release="${release}"` : ""}><section class="document-card"><div class="document-scene"><div class="document-brand">Janosik</div><div class="document-art" aria-hidden="true"><i></i><b>${kind === "offline" ? "…" : "!"}</b><i></i></div></div><div class="document-content">${locale("en")}${locale("ru")}<div class="document-lang"><input type="radio" name="recovery-language" id="janosik-recovery-en" ${russian ? "" : "checked"}><label for="janosik-recovery-en" lang="en">English</label><input type="radio" name="recovery-language" id="janosik-recovery-ru" ${russian ? "checked" : ""}><label for="janosik-recovery-ru" lang="ru">Русский</label></div></div></section></main>`;
}

const retryScript = `document.getElementById("janosik-document-recovery").addEventListener("click",function(event){if(event.target.closest("a")&&event.button===0&&!event.ctrlKey&&!event.metaKey&&!event.shiftKey&&!event.altKey){event.preventDefault();location.reload()}});`;

export const recoveryScriptHash = createHash("sha256")
  .update(retryScript)
  .digest("base64");

export function offlineDocument(russian: boolean) {
  const lang = russian ? "ru" : "en";
  return `<!doctype html><html lang="${lang}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${copy.offline[lang][0]} — Janosik</title>${recoveryMarkup("offline", russian)}<script>${retryScript}</script></html>`;
}

const startupDiagnosticsScript = `(function () {
  var recovery = document.getElementById("janosik-document-recovery");
  var requestId;
  async function report() {
    try {
      var readiness = await fetch("/api/v1/browser-diagnostics", {
        method: "POST",
        credentials: "omit",
        referrerPolicy: "no-referrer",
        headers: {"Content-Type": "application/json"},
        signal: AbortSignal.timeout(2500),
        body: JSON.stringify({
          event: "browser.startup",
          release: recovery.dataset.release,
          requestId: requestId,
          occurredAt: Date.now()
        })
      });
      if (!readiness.ok || !recovery.isConnected) return;
      recovery.querySelectorAll(".document-support").forEach(function (item) {
        item.querySelector("code").textContent = requestId;
        item.hidden = false;
      });
    } catch {}
  }
  window.addEventListener("error", function (event) {
    var script = event.target;
    if (requestId || !recovery.dataset.release || !recovery.isConnected || !(script instanceof HTMLScriptElement) ||
        script.type !== "module" || !script.src || !crypto.randomUUID) return;
    requestId = "web_" + crypto.randomUUID();
    void report();
  }, true);
  recovery.addEventListener("click", async function (event) {
    var button = event.target.closest("button.document-copy");
    if (!button || !requestId) return;
    var status = button.nextElementSibling;
    try {
      await navigator.clipboard.writeText(requestId);
      status.textContent = button.dataset.copied;
    } catch {
      var range = document.createRange();
      range.selectNodeContents(button.previousElementSibling);
      var selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      status.textContent = button.dataset.manual;
    }
  });
})();`;

export function startupRecoveryMarkup(): string {
  return `${recoveryMarkup("startup")}<script>(function(){var lang=new URLSearchParams(location.search).get("lng");if(!lang)try{lang=localStorage.getItem("janosik-lang")}catch{}if((lang||navigator.language).toLowerCase().startsWith("ru")){document.getElementById("janosik-recovery-ru").checked=true;document.documentElement.lang="ru"}})();${retryScript}${startupDiagnosticsScript}</script>`;
}

export function documentRecoveryPlugin(): Plugin {
  return {
    name: "janosik:document-recovery",
    transformIndexHtml: {
      order: "pre",
      handler: (html) =>
        html.replace("<!-- janosik-boot-recovery -->", startupRecoveryMarkup()),
    },
  };
}
