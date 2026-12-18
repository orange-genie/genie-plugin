// Genie works X for you — with your own account, in an X window inside the app, clicking like
// you would. No API, so no API bill.
//
// You say what you want in the chat ("post: gm", "unfollow everyone who doesn't follow me back
// except nakamigos"). The page turns that into a task and calls x_task. The X window opens at the
// task's starting page with the task in the URL fragment (#genie=...); a small script that runs on
// every x.com page in that window picks it up, does it, and reports back by setting the page
// title to "GENIE§{json}". The app hears title changes, so x.com never gets any permission in
// the app (capabilities name only "main") and can never call into Genie.
//
// Nothing here holds an X password or token; the session lives in that window's own storage.

use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

const LABEL: &str = "x";
const MARK: &str = "GENIE§";

/// The task's starting URL, kept until the task reports done, so signing in mid-task resumes it.
static PENDING: Mutex<Option<String>> = Mutex::new(None);

/// The runner. Every x.com page load in the X window runs this; it does nothing unless a task
/// was handed to it (in the URL fragment, then kept in sessionStorage across page loads).
const SCRIPT: &str = r#####"
(function () {
  if (window.__genieX) return; window.__genieX = 1;
  var KEY = "genie-task";
  var m = /#genie=([^#]*)$/.exec(location.href);
  if (m) {
    try { sessionStorage.setItem(KEY, decodeURIComponent(m[1].replace(/\+/g, " "))); } catch (e) {}
    history.replaceState(null, "", location.pathname + location.search);
  }
  var raw = sessionStorage.getItem(KEY); if (!raw) return;
  var T; try { T = JSON.parse(raw); } catch (e) { sessionStorage.removeItem(KEY); return; }

  var sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  var pace = function () { return sleep(4000 + Math.random() * 3000); };
  function report(o) {
    o.task = T.kind; o.id = T.id;
    var keep = document.title; document.title = "GENIE§" + JSON.stringify(o);
    setTimeout(function () { if (document.title.indexOf("GENIE§") === 0) document.title = keep; }, 120);
  }
  function finish(o) { o.done = true; sessionStorage.removeItem(KEY); report(o); }
  function save() { sessionStorage.setItem(KEY, JSON.stringify(T)); }
  async function waitFor(fn, ms) {
    var t = Date.now(); while (Date.now() - t < (ms || 15000)) { var v = fn(); if (v) return v; await sleep(300); } return null;
  }
  function signedOut() {
    return /^\/(i\/flow\/login|login|i\/flow\/signup)/.test(location.pathname) ||
      (!!document.querySelector('[data-testid="loginButton"], a[href="/login"]') && !document.querySelector('[data-testid="SideNav_AccountSwitcher_Button"]'));
  }
  function me() {
    var b = document.querySelector('[data-testid="SideNav_AccountSwitcher_Button"]');
    var h = b && /@([A-Za-z0-9_]{1,15})/.exec(b.innerText); return h ? h[1] : null;
  }
  function cells() {
    return Array.prototype.slice.call(document.querySelectorAll('[data-testid="cellInnerDiv"]')).map(function (c) {
      var t = c.innerText || "", h = /@([A-Za-z0-9_]{1,15})/.exec(t);
      var btn = Array.prototype.slice.call(c.querySelectorAll('button')).filter(function (b) { return b.innerText.trim() === "Following"; })[0];
      return h ? { el: c, handle: h[1], text: t.toLowerCase(), followsYou: /Follows you/.test(t) || !!c.querySelector('[data-testid="userFollowIndicator"]'), btn: btn } : null;
    }).filter(Boolean);
  }
  async function confirmSheet() {
    var c = await waitFor(function () { return document.querySelector('[data-testid="confirmationSheetConfirm"]'); }, 4000);
    if (c) c.click(); return !!c;
  }
  function typeInto(el, text) {
    el.focus(); document.execCommand("insertText", false, text);
  }

  async function run() {
    await waitFor(function () { return document.body && (me() || signedOut()); }, 20000);
    if (signedOut()) { report({ need: "signin" }); return; }
    var handle = me();

    if (T.kind === "whoami") return finish({ ok: true, handle: handle });

    if (T.kind === "post") {
      if (!/^\/(intent\/(post|tweet)|compose\/(post|tweet))/.test(location.pathname)) return;
      if (T.clicked) {   // the page reloaded after the click: the box is gone, so it went out
        return finish({ ok: !document.querySelector('[data-testid="tweetButton"]'), handle: handle });
      }
      var b = await waitFor(function () {
        var x = document.querySelector('[data-testid="tweetButton"]');
        return x && x.getAttribute("aria-disabled") !== "true" && !x.disabled ? x : null;
      }, 20000);
      if (!b) return finish({ ok: false, error: "X didn't open the post box." });
      T.clicked = true; save(); await sleep(700); b.click();
      var gone = await waitFor(function () {
        return !document.querySelector('[data-testid="tweetButton"]') ||
          /Your post was sent|Your Tweet was sent/i.test(document.body.innerText);
      }, 20000);
      return finish({ ok: !!gone, handle: handle, error: gone ? null : "X didn't confirm the post." });
    }

    if (T.kind === "reply") {
      var r = await waitFor(function () { return document.querySelector('article [data-testid="reply"]'); }, 20000);
      if (!r) return finish({ ok: false, error: "Couldn't find that post." });
      r.click();
      var box = await waitFor(function () { return document.querySelector('[role="dialog"] [data-testid="tweetTextarea_0"]') || document.querySelector('[data-testid="tweetTextarea_0"]'); }, 10000);
      if (!box) return finish({ ok: false, error: "X didn't open the reply box." });
      typeInto(box, T.text); await sleep(800);
      var go = await waitFor(function () {
        var x = document.querySelector('[role="dialog"] [data-testid="tweetButton"]') || document.querySelector('[data-testid="tweetButtonInline"]');
        return x && x.getAttribute("aria-disabled") !== "true" ? x : null;
      }, 10000);
      if (!go) return finish({ ok: false, error: "X didn't enable Reply." });
      go.click(); await sleep(2500);
      return finish({ ok: true, handle: handle });
    }

    if (T.kind === "follow") {
      if (location.pathname.toLowerCase() !== "/" + T.target.toLowerCase()) { location.href = "https://x.com/" + T.target; return; }
      var want = T.un ? "Following" : "Follow";
      var fb = await waitFor(function () {
        return Array.prototype.slice.call(document.querySelectorAll('[data-testid="placementTracking"] button, button[data-testid$="-follow"], button[data-testid$="-unfollow"]'))
          .filter(function (x) { return x.innerText.trim() === want; })[0];
      }, 15000);
      if (!fb) return finish({ ok: false, error: T.un ? "You don't follow @" + T.target + "." : "Already following @" + T.target + ", or the profile didn't load." });
      fb.click(); if (T.un) await confirmSheet(); await sleep(1500);
      return finish({ ok: true, handle: handle });
    }

    if (T.kind === "scan" || T.kind === "unfollow") {
      var path = "/" + handle + "/following";
      if (location.pathname.toLowerCase() !== path.toLowerCase()) { location.href = "https://x.com" + path; return; }
      await waitFor(function () { return cells().length; }, 20000);
      var keep = (T.keep || []).map(function (k) { return k.toLowerCase().replace(/^@/, ""); });
      var kept = function (c) { return keep.some(function (k) { return c.handle.toLowerCase() === k || c.text.indexOf(k) >= 0; }); };
      var seen = {}, list = [], stale = 0, done = T.doneList || [], todo = {};
      (T.targets || []).forEach(function (h) { if (done.indexOf(h) < 0) todo[h.toLowerCase()] = h; });
      window.scrollTo(0, 0); await sleep(1200);
      while (stale < 8) {
        var fresh = 0;
        for (var c of cells()) {
          if (seen[c.handle]) continue; seen[c.handle] = 1; fresh++;
          if (T.kind === "scan" && !c.followsYou && !kept(c)) list.push(c.handle);
          if (T.kind === "unfollow" && todo[c.handle.toLowerCase()] && c.btn) {
            c.el.scrollIntoView({ block: "center" }); await sleep(500);
            c.btn.click();
            if (await confirmSheet()) {
              done.push(c.handle); delete todo[c.handle.toLowerCase()];
              T.doneList = done; save();
              report({ progress: true, done: false, count: done.length, total: T.targets.length, last: c.handle });
              if (!Object.keys(todo).length) break;
              await pace();
            }
          }
        }
        if (T.kind === "unfollow" && !Object.keys(todo).length) break;
        if (T.kind === "scan" && fresh) report({ progress: true, scanned: Object.keys(seen).length });
        stale = fresh ? 0 : stale + 1;
        window.scrollBy(0, Math.round(innerHeight * 0.85)); await sleep(1300);
      }
      if (T.kind === "scan") return finish({ ok: true, handle: handle, following: Object.keys(seen).length, list: list });
      return finish({ ok: true, handle: handle, count: done.length, total: T.targets.length, skipped: Object.values(todo) });
    }
    finish({ ok: false, error: "unknown task" });
  }
  run().catch(function (e) { finish({ ok: false, error: String(e && e.message || e) }); });
})();
"#####;

fn with_task(mut u: tauri::Url, task: &serde_json::Value) -> tauri::Url {
    let mut enc = tauri::Url::parse("x:/").unwrap();
    enc.query_pairs_mut().append_pair("g", &task.to_string());
    let q = enc.query().unwrap_or("g=").to_string();
    u.set_fragment(Some(&format!("genie={}", &q[2..])));
    u
}

fn start_url(task: &serde_json::Value) -> Result<tauri::Url, String> {
    let s = |k: &str| task.get(k).and_then(|v| v.as_str()).unwrap_or("").to_string();
    let u = match s("kind").as_str() {
        "post" => {
            let mut u = tauri::Url::parse("https://x.com/intent/post").unwrap();
            u.query_pairs_mut().append_pair("text", &s("text"));
            u
        }
        "reply" => {
            let mut u = tauri::Url::parse(&s("url")).map_err(|_| "that isn't a post link")?;
            match u.host_str() {
                Some("x.com") | Some("twitter.com") | Some("www.x.com") | Some("mobile.x.com") | Some("www.twitter.com") => {}
                _ => return Err("that isn't an X post link".into()),
            }
            u.set_host(Some("x.com")).ok();
            u
        }
        "follow" => tauri::Url::parse(&format!("https://x.com/{}", s("target"))).map_err(|e| e.to_string())?,
        "whoami" | "scan" | "unfollow" => tauri::Url::parse("https://x.com/home").unwrap(),
        _ => return Err("unknown X task".into()),
    };
    Ok(with_task(u, task))
}

fn window(app: &AppHandle, url: tauri::Url) -> Result<(), String> {
    if let Some(w) = app.get_webview_window(LABEL) {
        w.navigate(url).map_err(|e| e.to_string())?;
        let _ = w.show();
        let _ = w.set_focus();
        return Ok(());
    }
    let nav = app.clone();
    let titles = app.clone();
    WebviewWindowBuilder::new(app, LABEL, WebviewUrl::External(url))
        .title("X")
        .inner_size(620.0, 780.0)
        .initialization_script(SCRIPT)
        .on_document_title_changed(move |_w, title| {
            let Some(body) = title.strip_prefix(MARK) else { return };
            let Ok(v) = serde_json::from_str::<serde_json::Value>(body) else { return };
            let done = v.get("done").and_then(|d| d.as_bool()).unwrap_or(false);
            let ok = v.get("ok").and_then(|d| d.as_bool()).unwrap_or(false);
            if done { *PENDING.lock().unwrap() = None; }
            let _ = titles.emit("x-report", v.clone());
            if done && ok && v.get("task").and_then(|t| t.as_str()) == Some("post") {
                let h = titles.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_millis(1200)).await;
                    if let Some(w) = h.get_webview_window(LABEL) { let _ = w.hide(); }
                });
            }
        })
        .on_navigation(move |u| {
            // Signed in after being asked to: X lands on /home. Pick the task back up.
            if u.path() == "/home" && u.fragment().is_none() {
                if let Some(next) = PENDING.lock().unwrap().clone() {
                    let h = nav.clone();
                    tauri::async_runtime::spawn(async move {
                        tokio::time::sleep(std::time::Duration::from_millis(800)).await;
                        if let (Some(w), Ok(url)) = (h.get_webview_window(LABEL), tauri::Url::parse(&next)) {
                            let _ = w.navigate(url);
                        }
                    });
                }
            }
            true
        })
        .build()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

/// Open X so the person can sign in (or just look).
#[tauri::command]
pub fn x_open(app: AppHandle) -> Result<(), String> {
    window(&app, tauri::Url::parse("https://x.com/home").unwrap())
}

/// Do one thing on X with the person's own account. Called only from what they typed or
/// clicked in the chat.
#[tauri::command]
pub fn x_task(app: AppHandle, task: serde_json::Value) -> Result<(), String> {
    let url = start_url(&task)?;
    *PENDING.lock().unwrap() = Some(url.to_string());
    window(&app, url)
}

/// Post this text (kept for the editor's Post button).
#[tauri::command]
pub fn x_post(app: AppHandle, text: String) -> Result<(), String> {
    let text = text.trim().to_string();
    if text.is_empty() { return Err("nothing to post".into()); }
    x_task(app, serde_json::json!({ "kind": "post", "text": text, "id": "editor" }))
}
