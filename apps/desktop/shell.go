package main

import (
	"embed"
	"fmt"
	"net/http"
)

// The two pages the desktop app draws itself: picking a server, and the
// server being down. They exist before the web app can load, so they carry
// their own small copy of its look (apps/web/src/frame.css): the window is
// the mark, and the dot is cyan only when the next move is yours.

//go:embed shell
var shellFS embed.FS

// shellFont serves the two embedded typefaces under /~desktop-font/.
func shellFont(w http.ResponseWriter, r *http.Request) {
	b, err := shellFS.ReadFile("shell/" + r.PathValue("name"))
	if err != nil {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "font/woff2")
	w.Header().Set("Cache-Control", "max-age=86400")
	_, _ = w.Write(b)
}

// shellPage writes one page. body is trusted HTML: callers escape what they
// put in it. waiting means Relay is busy and the reader has nothing to do.
func shellPage(w http.ResponseWriter, status int, title, body string, waiting bool) {
	class := ""
	if waiting {
		class = "waiting"
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(status)
	_, _ = fmt.Fprintf(w, `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<title>Relay: %[1]s</title>
<style>%[2]s</style>
<body class="%[3]s">
<div class="edge"></div><div class="gap"></div><i class="dot"></i>
<main>
<p class="brand"><svg viewBox="32 32 192 192" aria-hidden="true"><path d="M196 96V82a30 30 0 0 0-30-30H82a30 30 0 0 0-30 30v84a30 30 0 0 0 30 30h84a30 30 0 0 0 30-30v-6"/><circle cx="196" cy="128" r="19"/></svg>Relay</p>
<h1>%[1]s</h1>
%[4]s
</main>
</body>
</html>`, title, shellCSS, class, body)
}

const shellCSS = `
@font-face{font-family:"Funnel Display";src:url(/~desktop-font/funnel-display-latin-wght-normal.woff2) format("woff2");font-weight:300 800}
@font-face{font-family:"Funnel Sans";src:url(/~desktop-font/funnel-sans-latin-wght-normal.woff2) format("woff2");font-weight:300 800}
:root{--frame:#101318;--bg:#fafaf8;--surface:#fff;--fg:#101318;--muted:#535b67;--border:#e2e4e2;--hi:#c9cdcb;--edge:18px;color-scheme:light}
@media(prefers-color-scheme:dark){:root{--frame:#2b2c31;--bg:#0f0f11;--surface:#1d1d21;--fg:#ededf0;--muted:#a9abb3;--border:#2b2c31;--hi:#45474e;color-scheme:dark}}
*{box-sizing:border-box;margin:0}
body{min-height:100vh;display:grid;background:var(--bg);color:var(--fg);font:400 16px/1.5 "Funnel Sans",system-ui,sans-serif}
.edge{position:fixed;inset:10px var(--edge) 10px 10px;border-radius:26px;box-shadow:0 0 0 60px var(--frame);pointer-events:none}
.gap{position:fixed;right:0;top:50%;width:19px;height:74px;transform:translateY(-50%);background:var(--bg)}
.gap::before,.gap::after{content:"";position:absolute;right:0;width:var(--edge);height:var(--edge);border-radius:50%;background:var(--frame)}
.gap::before{top:-9px}.gap::after{bottom:-9px}
.dot{position:fixed;right:3px;top:50%;width:34px;height:34px;margin-top:-17px;border-radius:50%;background:#06b6d4}
.waiting .dot{right:44px;width:16px;height:16px;margin-top:-8px;background:var(--fg);animation:pace 2.4s ease-in-out infinite alternate}
@keyframes pace{to{transform:translateX(-34px)}}
main{width:min(400px,100vw - 72px);margin:auto;padding:40px 0}
.brand{display:flex;align-items:center;gap:12px;margin-bottom:34px;font:600 22px/1 "Funnel Display",system-ui,sans-serif}
svg{width:34px;height:34px;fill:none;stroke:currentColor;stroke-width:22;stroke-linecap:round}
circle{fill:#06b6d4;stroke:none}.waiting circle{fill:currentColor}
h1{font:600 28px/1.15 "Funnel Display",system-ui,sans-serif;letter-spacing:-.015em;text-wrap:balance}
p.note{margin-top:8px;color:var(--muted)}
form{margin:26px 0 0}
label{display:block;margin-bottom:6px;font-weight:600}
input,button{width:100%;min-height:48px;border-radius:10px;font:inherit}
input{padding:0 14px;border:1px solid var(--hi);background:var(--surface);color:var(--fg)}
button{padding:0 16px;border:0;background:var(--fg);color:var(--bg);font-weight:600;cursor:pointer}
button:hover{opacity:.87}
input+button,p+button{margin-top:10px}p.note+button{margin-top:26px}
:focus-visible{outline:2px solid var(--fg);outline-offset:2px}
.choice{min-height:0;margin-top:10px;padding:14px 18px;border:1px solid var(--border);background:var(--surface);color:var(--fg);text-align:left}
.choice:hover{border-color:var(--fg);opacity:1}
.choice:disabled{border-color:var(--border);cursor:not-allowed;color:var(--muted)}
.choice b{display:block;font:600 17px/1.35 "Funnel Display",system-ui,sans-serif}
.choice span{display:block;font-weight:400;color:var(--muted)}
.or{margin:28px 0 0;font-weight:600}
form.plain{margin:0}
@media(prefers-reduced-motion:reduce){*{animation:none!important}}
`
