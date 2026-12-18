#!/usr/bin/env python3
"""Build the xearn.com/app web app from the desktop app's screen, so both look the same.

  python3 app/tools/build_web.py <out_dir> <current_live_app_index.html>

<out_dir>/index.html   = app/build/web/index.html (the three-pane Ask Genie screen), adapted
                         for the web: links go to xearn pages, desktop-only setup is left out,
                         installable on a phone (manifest + service worker).
<out_dir>/classic.html = the previous web app, kept whole: Agents, Skill packs, Bounties,
                         Earnings, Messages. The sidebar links into it by its own #view names.
manifest.json, sw.js and assets/ are copied from beside the live index; sw.js gets a new
version so phones pick up the new screen.
"""
import pathlib, re, shutil, sys

ROOT = pathlib.Path(__file__).resolve().parents[1]
out, live = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])
out.mkdir(parents=True, exist_ok=True)
s = (ROOT / "build/web/index.html").read_text()

def rep(a, b):
    global s
    if s.count(a) != 1: sys.exit(f"build_web: expected exactly one of: {a[:70]!r}")
    s = s.replace(a, b)

ICONS = ('<symbol id="i-mail" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">'
         '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m4 7 8 6 8-6"/></symbol>\n'
         '  <symbol id="i-bounty" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">'
         '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3"/></symbol>\n  <symbol id="i-retry"')
rep('<symbol id="i-retry"', ICONS)
rep('<a class="item" href="classic.html"><svg>', '<a class="item" href="classic.html#agents"><svg>')
rep('href="classic.html#packs"', 'href="classic.html#skills"')
rep('<a class="item" href="settings.html#mesh"><svg><use href="#i-earn"/></svg>Earnings</a>',
    '<a class="item" href="classic.html#earnings"><svg><use href="#i-earn"/></svg>Earnings</a>\n'
    '    <a class="item" href="classic.html#bounties"><svg><use href="#i-bounty"/></svg>Bounties</a>\n'
    '    <a class="item" href="classic.html#messages"><svg><use href="#i-mail"/></svg>Messages</a>')
s = re.sub(r'settings\.html(#[a-z]+)?', '/settings', s)
rep('<script src="embed/firstrun.js"></script>\n', '')
rep('</title>', '</title>\n<link rel="manifest" href="manifest.json">\n<meta name="theme-color" content="#0a0a0a">\n'
    '<meta name="apple-mobile-web-app-capable" content="yes">\n<meta name="mobile-web-app-capable" content="yes">\n'
    '<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">\n'
    '<link rel="apple-touch-icon" href="assets/icon-180.png">\n<link rel="icon" href="assets/icon-192.png">')
s = re.sub(r'<meta name="viewport" content="[^"]*">',
           '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">', s, count=1)
rep('</body>', '<script>if ("serviceWorker" in navigator) addEventListener("load", function () {\n'
    '  navigator.serviceWorker.register("/app/sw.js", { scope: "/app/" }).catch(function () {}); });</script>\n</body>')
(out / "index.html").write_text(s)

src = live.parent
shutil.copyfile(live, out / "classic.html")
shutil.copyfile(src / "manifest.json", out / "manifest.json")
shutil.copytree(src / "assets", out / "assets", dirs_exist_ok=True)
sw = (src / "sw.js").read_text()
m = re.search(r"const VERSION = 'og-app-v(\d+)'", sw)
if not m: sys.exit("build_web: sw.js VERSION not found")
sw = sw.replace(m.group(0), f"const VERSION = 'og-app-v{int(m.group(1)) + 1}'")
if "'./classic.html'" not in sw:
    sw = sw.replace("'./index.html',", "'./index.html', './classic.html',", 1)
(out / "sw.js").write_text(sw)
print("built", out, "| index", len(s), "| sw", re.search(r"og-app-v\d+", sw).group(0))
