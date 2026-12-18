// Post to X from the app — free, with the person's own X account, no API.
//
// X charges for its API. This does what a person does instead: it opens X in a window of the
// app, where they sign in once with their own account, opens X's own post box with the text
// filled in, and presses Post. The text is what the person approved in the app — pressing
// "Post to X" there is the go. Nothing here holds an X password or token; the session lives in
// that window's own storage, like any browser.
//
// That window gets no permissions in the app (capabilities name only "main"), so x.com can
// never call into Genie.

use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

const LABEL: &str = "x";
/// A made-up host. The page script navigates here when the post went through; the window
/// refuses the navigation and the app hears about it. It never reaches the network.
const DONE_HOST: &str = "genie-x.invalid";

/// Text waiting for the person to finish signing in.
static PENDING: Mutex<Option<String>> = Mutex::new(None);

/// Runs on every x.com page in that window. On the post box only: wait for the Post button to
/// be enabled, press it once, then wait for the box to close and report back.
const SCRIPT: &str = r#"
(function () {
  if (!/^\/(intent\/(post|tweet)|compose\/(post|tweet))/.test(location.pathname)) return;
  var key = "genie-clicked:" + location.search;
  if (sessionStorage.getItem(key)) return;
  var t0 = Date.now(), clicked = false;
  var iv = setInterval(function () {
    var b = document.querySelector('[data-testid="tweetButton"]');
    if (!clicked && b && b.getAttribute("aria-disabled") !== "true" && !b.disabled) {
      clicked = true; sessionStorage.setItem(key, "1");
      setTimeout(function () { b.click(); }, 700);
      t0 = Date.now();
      return;
    }
    if (clicked) {
      var still = document.querySelector('[data-testid="tweetButton"]');
      var toast = /Your post was sent|Your Tweet was sent/i.test(document.body ? document.body.innerText : "");
      if (!still || toast) { clearInterval(iv); location.href = "https://genie-x.invalid/posted"; }
    }
    if (Date.now() - t0 > 30000) clearInterval(iv);
  }, 500);
})();
"#;

fn intent(text: &str) -> tauri::Url {
    let mut u = tauri::Url::parse("https://x.com/intent/post").unwrap();
    u.query_pairs_mut().append_pair("text", text);
    u
}

fn window(app: &AppHandle, url: tauri::Url) -> Result<(), String> {
    if let Some(w) = app.get_webview_window(LABEL) {
        w.navigate(url).map_err(|e| e.to_string())?;
        let _ = w.show();
        let _ = w.set_focus();
        return Ok(());
    }
    let handle = app.clone();
    WebviewWindowBuilder::new(app, LABEL, WebviewUrl::External(url))
        .title("X")
        .inner_size(600.0, 760.0)
        .initialization_script(SCRIPT)
        .on_navigation(move |u| {
            if u.host_str() == Some(DONE_HOST) {
                *PENDING.lock().unwrap() = None;
                let _ = handle.emit("x-posted", ());
                let h = handle.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_millis(1200)).await;
                    if let Some(w) = h.get_webview_window(LABEL) { let _ = w.hide(); }
                });
                return false;
            }
            // Signed in after being asked to: X lands on /home. Go back to the post box.
            if u.path() == "/home" {
                if let Some(t) = PENDING.lock().unwrap().clone() {
                    let h = handle.clone();
                    tauri::async_runtime::spawn(async move {
                        if let Some(w) = h.get_webview_window(LABEL) { let _ = w.navigate(intent(&t)); }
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

/// Post this text with the person's own X account. Called only from their click in the app.
#[tauri::command]
pub fn x_post(app: AppHandle, text: String) -> Result<(), String> {
    let text = text.trim().to_string();
    if text.is_empty() { return Err("nothing to post".into()); }
    *PENDING.lock().unwrap() = Some(text.clone());
    window(&app, intent(&text))
}
