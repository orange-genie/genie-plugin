// The local engine — Genie 1 on this computer, set up by the app itself.
//
// WHY THIS EXISTS. Until v0.3.0 the download was a chat window whose every message went to the
// server. "Runs on your computer" was not true of anything a person could download. This module
// makes it true without asking the person to install anything: on first launch it finds an
// engine already on the machine, or fetches one into the app's own data folder, pulls a small
// Apache-2.0 base model, and names it genie-1. Until that finishes, chat keeps answering through
// the hosted Genie 1, so the app works from the first second and goes local by itself.
//
// Nothing here listens on the network. The engine is started on 127.0.0.1 only.

use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::{Child, Command};
use std::sync::Mutex;
use std::time::Duration;

/// Pinned, so a new engine release can never change what a download installs without a build.
const ENGINE_TAG: &str = "v0.40.23";
/// Our own port, so we never collide with an engine the person already runs on the default one.
const OUR_PORT: u16 = 11439;
const DEFAULT_PORT: u16 = 11434;
/// Small, fast, Apache-2.0 — sellable under the Genie 1 name.
const BASE_MODEL: &str = "qwen2.5:1.5b";
const MODEL: &str = "genie-1";
pub const SYSTEM: &str = "You are Genie 1, the Orange Genie, running on this computer. Lead with \
the answer, verify before claiming done, never move money without the owner's explicit yes, and \
protect every user's private data like a secret key. Never state, guess or invent anyone's real \
name, email, phone, address, wallet or key: say it's private.";

#[derive(Clone, Serialize, Default)]
pub struct Status {
    /// checking | downloading-engine | starting | downloading-model | ready | failed
    pub phase: String,
    /// 0..100 for the current phase, when it has a size.
    pub pct: f64,
    pub ready: bool,
    pub port: u16,
    pub model: String,
    pub error: Option<String>,
}

static STATUS: Mutex<Option<Status>> = Mutex::new(None);
static CHILD: Mutex<Option<Child>> = Mutex::new(None);
/// Local conversations, by face id — the page sends only the new message.
static CONVOS: Mutex<Option<HashMap<String, Vec<Value>>>> = Mutex::new(None);

fn set(f: impl FnOnce(&mut Status)) {
    let mut g = STATUS.lock().unwrap();
    let s = g.get_or_insert_with(Status::default);
    f(s);
}

pub fn status() -> Status {
    STATUS.lock().unwrap().clone()
        .unwrap_or_else(|| Status { phase: "checking".into(), ..Default::default() })
}

pub fn ready() -> Option<(u16, String)> {
    let s = status();
    if s.ready { Some((s.port, s.model)) } else { None }
}

/// Stop the engine we started (never one the person was already running).
pub fn shutdown() {
    if let Some(mut c) = CHILD.lock().unwrap().take() {
        let _ = c.kill();
    }
}

fn client(timeout: Option<Duration>) -> reqwest::Client {
    let mut b = reqwest::Client::builder().user_agent("Genie1-desktop");
    if let Some(t) = timeout { b = b.timeout(t); }
    b.build().expect("http client")
}

async fn alive(port: u16) -> bool {
    client(Some(Duration::from_secs(2)))
        .get(format!("http://127.0.0.1:{port}/api/version"))
        .send().await
        .map(|r| r.status().is_success())
        .unwrap_or(false)
}

fn asset() -> Option<&'static str> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", _) => Some("ollama-darwin.tgz"),
        ("windows", "x86_64") => Some("ollama-windows-amd64.zip"),
        ("windows", "aarch64") => Some("ollama-windows-arm64.zip"),
        ("linux", "x86_64") => Some("ollama-linux-amd64.tar.zst"),
        ("linux", "aarch64") => Some("ollama-linux-arm64.tar.zst"),
        _ => None,
    }
}

fn exe_name() -> &'static str {
    if cfg!(windows) { "ollama.exe" } else { "ollama" }
}

/// The archives lay the binary out differently (root, bin/); look for it rather than assume.
fn find_bin(dir: &Path) -> Option<PathBuf> {
    let want = exe_name();
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&d) else { continue };
        for e in rd.flatten() {
            let p = e.path();
            if p.is_dir() {
                // lib/ holds runners, never the entry binary
                if p.file_name().map(|n| n != "lib").unwrap_or(true) { stack.push(p); }
            } else if p.file_name().map(|n| n == want).unwrap_or(false) {
                return Some(p);
            }
        }
    }
    None
}

/// An engine someone installed the ordinary way. Reusing it saves a 200MB–1.7GB download.
fn installed_bin() -> Option<PathBuf> {
    let mut c: Vec<PathBuf> = vec![];
    if cfg!(target_os = "macos") {
        c.push("/Applications/Ollama.app/Contents/Resources/ollama".into());
        c.push("/opt/homebrew/bin/ollama".into());
        c.push("/usr/local/bin/ollama".into());
    } else if cfg!(windows) {
        if let Ok(l) = std::env::var("LOCALAPPDATA") {
            c.push(PathBuf::from(l).join("Programs").join("Ollama").join("ollama.exe"));
        }
    } else {
        c.push("/usr/local/bin/ollama".into());
        c.push("/usr/bin/ollama".into());
    }
    c.into_iter().find(|p| p.is_file())
}

async fn download(url: &str, to: &Path) -> Result<(), String> {
    let mut res = client(None).get(url).send().await.map_err(|e| e.to_string())?;
    if !res.status().is_success() {
        return Err(format!("engine download answered {}", res.status()));
    }
    let total = res.content_length().unwrap_or(0) as f64;
    let tmp = to.with_extension("part");
    let mut f = std::fs::File::create(&tmp).map_err(|e| e.to_string())?;
    let mut got = 0f64;
    while let Some(chunk) = res.chunk().await.map_err(|e| e.to_string())? {
        use std::io::Write;
        f.write_all(&chunk).map_err(|e| e.to_string())?;
        got += chunk.len() as f64;
        if total > 0.0 { set(|s| s.pct = (got / total * 100.0).min(100.0)); }
    }
    drop(f);
    std::fs::rename(&tmp, to).map_err(|e| e.to_string())
}

fn extract(archive: &Path, into: &Path) -> Result<(), String> {
    std::fs::create_dir_all(into).map_err(|e| e.to_string())?;
    let name = archive.to_string_lossy().to_string();
    // Every supported OS ships a tar that reads its own format: bsdtar on macOS and on
    // Windows 10+ (which also reads .zip), GNU tar + zstd on Linux.
    let mut cmd = Command::new("tar");
    if name.ends_with(".tar.zst") { cmd.arg("--zstd"); }
    cmd.arg("-xf").arg(archive).arg("-C").arg(into);
    no_window(&mut cmd);
    let st = cmd.status().map_err(|e| format!("tar: {e}"))?;
    if st.success() { Ok(()) } else { Err(format!("unpacking the engine failed ({st})")) }
}

fn no_window(_cmd: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        _cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW: no console flashes up
    }
}

async fn ensure_engine(data: &Path) -> Result<u16, String> {
    // GENIE_ENGINE_ISOLATED=1 behaves like a brand-new computer: no reuse of an engine already
    // installed or running. It is how a build is tested on a machine that has one.
    let isolated = std::env::var("GENIE_ENGINE_ISOLATED").ok().as_deref() == Some("1");
    if !isolated && alive(DEFAULT_PORT).await { return Ok(DEFAULT_PORT); }
    if alive(OUR_PORT).await { return Ok(OUR_PORT); }

    let dir = data.join("engine").join(ENGINE_TAG);
    let found = if isolated { find_bin(&dir) } else { installed_bin().or_else(|| find_bin(&dir)) };
    let bin = match found {
        Some(b) => b,
        None => {
            let a = asset().ok_or("this computer's platform has no local engine build")?;
            set(|s| { s.phase = "downloading-engine".into(); s.pct = 0.0; });
            std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            let file = dir.join(a);
            let url = format!("https://github.com/ollama/ollama/releases/download/{ENGINE_TAG}/{a}");
            download(&url, &file).await?;
            extract(&file, &dir)?;
            let _ = std::fs::remove_file(&file);
            find_bin(&dir).ok_or("the engine archive had no engine in it")?
        }
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755));
    }

    set(|s| { s.phase = "starting".into(); s.pct = 0.0; });
    let mut cmd = Command::new(&bin);
    cmd.arg("serve")
        .env("OLLAMA_HOST", format!("127.0.0.1:{OUR_PORT}"))
        .env("OLLAMA_MODELS", data.join("models"))
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    no_window(&mut cmd);
    let child = cmd.spawn().map_err(|e| format!("could not start the engine: {e}"))?;
    *CHILD.lock().unwrap() = Some(child);
    for _ in 0..120 {
        if alive(OUR_PORT).await { return Ok(OUR_PORT); }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    Err("the engine did not start within a minute".into())
}

async fn models(port: u16) -> Vec<String> {
    let Ok(r) = client(Some(Duration::from_secs(10)))
        .get(format!("http://127.0.0.1:{port}/api/tags")).send().await else { return vec![] };
    let v: Value = r.json().await.unwrap_or(Value::Null);
    v["models"].as_array().map(|a| a.iter()
        .filter_map(|m| m["name"].as_str().map(String::from)).collect()).unwrap_or_default()
}

fn has(list: &[String], name: &str) -> bool {
    list.iter().any(|m| m == name || m.strip_suffix(":latest") == Some(name))
}

async fn ensure_model(port: u16) -> Result<String, String> {
    let list = models(port).await;
    if has(&list, MODEL) { return Ok(MODEL.into()); }

    if !has(&list, BASE_MODEL) {
        set(|s| { s.phase = "downloading-model".into(); s.pct = 0.0; });
        let mut res = client(None)
            .post(format!("http://127.0.0.1:{port}/api/pull"))
            .json(&json!({ "model": BASE_MODEL, "stream": true }))
            .send().await.map_err(|e| e.to_string())?;
        let mut buf = String::new();
        while let Some(chunk) = res.chunk().await.map_err(|e| e.to_string())? {
            buf.push_str(&String::from_utf8_lossy(&chunk));
            while let Some(i) = buf.find('\n') {
                let rest = buf.split_off(i + 1);
                let line = std::mem::replace(&mut buf, rest);
                let v: Value = serde_json::from_str(line.trim()).unwrap_or(Value::Null);
                if let Some(e) = v["error"].as_str() { return Err(format!("model download: {e}")); }
                if let (Some(c), Some(t)) = (v["completed"].as_f64(), v["total"].as_f64()) {
                    if t > 0.0 { set(|s| s.pct = (c / t * 100.0).min(100.0)); }
                }
            }
        }
        if !has(&models(port).await, BASE_MODEL) {
            return Err("the model did not finish downloading".into());
        }
    }

    // Name it genie-1 with the Genie voice baked in. An older engine that predates this call
    // still works: chat sends the same system line itself, so the base model answers as Genie.
    let made = client(Some(Duration::from_secs(120)))
        .post(format!("http://127.0.0.1:{port}/api/create"))
        .json(&json!({ "model": MODEL, "from": BASE_MODEL, "system": SYSTEM,
                       "parameters": { "temperature": 0.6 }, "stream": false }))
        .send().await.map(|r| r.status().is_success()).unwrap_or(false);
    Ok(if made && has(&models(port).await, MODEL) { MODEL.into() } else { BASE_MODEL.into() })
}

/// Runs once at launch, in the background. Never blocks the window.
pub async fn setup(data: PathBuf) {
    set(|s| { s.phase = "checking".into(); });
    let r = async {
        let port = ensure_engine(&data).await?;
        set(|s| s.port = port);
        let model = ensure_model(port).await?;
        Ok::<_, String>((port, model))
    }.await;
    match r {
        Ok((port, model)) => set(|s| { s.phase = "ready".into(); s.pct = 100.0; s.ready = true;
                                       s.port = port; s.model = model; s.error = None; }),
        Err(e) => set(|s| { s.phase = "failed".into(); s.ready = false; s.error = Some(e); }),
    }
}

/// Answer one chat message on this computer. Returns the reply text.
pub async fn chat(port: u16, model: &str, face: &str, text: &str) -> Result<String, String> {
    let mut history = {
        let mut g = CONVOS.lock().unwrap();
        g.get_or_insert_with(HashMap::new).get(face).cloned().unwrap_or_default()
    };
    history.push(json!({ "role": "user", "content": text }));
    let mut msgs = vec![json!({ "role": "system", "content": SYSTEM })];
    // the last 12 turns: enough to hold a thread, small enough to stay fast on a laptop
    let start = history.len().saturating_sub(12);
    msgs.extend(history[start..].iter().cloned());

    let r = client(Some(Duration::from_secs(180)))
        .post(format!("http://127.0.0.1:{port}/v1/chat/completions"))
        .json(&json!({ "model": model, "messages": msgs, "max_tokens": 700 }))
        .send().await.map_err(|e| e.to_string())?;
    if !r.status().is_success() { return Err(format!("local engine answered {}", r.status())); }
    let v: Value = r.json().await.map_err(|e| e.to_string())?;
    let reply = v["choices"][0]["message"]["content"].as_str().unwrap_or("").trim().to_string();
    if reply.is_empty() { return Err("local engine returned an empty answer".into()); }

    history.push(json!({ "role": "assistant", "content": reply }));
    CONVOS.lock().unwrap().get_or_insert_with(HashMap::new).insert(face.to_string(), history);
    Ok(reply)
}
