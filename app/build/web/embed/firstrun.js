/* First run — the desktop app only.
 *
 * Shows once, on the first launch: Genie 1 setting itself up on this computer, then the two
 * things a person sets up to make it theirs — their own API keys, and the accounts they want
 * Genie to manage. Both open the panels that already exist in Settings; nothing is collected
 * here. After that, a small line in the corner says where answers come from.
 *
 * Calm by design: setup that is still running, or that fell back to the hosted Genie 1, is
 * status, not an error. Nothing here is red.
 */
(function () {
  var core = window.__TAURI__ && window.__TAURI__.core;
  if (!core || !core.invoke) return;                       // the website: nothing to do

  // Settings: #model / #account open that panel (the first-run buttons land here).
  if (document.querySelector(".dlink[data-p]")) {
    var want = (location.hash || "").replace("#", "");
    if (want) {
      var b = document.querySelector('.dlink[data-p="' + want + '"]');
      if (b) setTimeout(function () { b.click(); }, 0);
    }
    return;
  }
  if (!document.getElementById("say")) return;             // only the chat page from here on

  var DONE = "og.app.firstrun.v1";
  var css = document.createElement("style");
  css.textContent =
    "#frWrap{position:fixed;inset:0;z-index:9999;background:rgba(6,6,6,.92);display:flex;" +
    "align-items:center;justify-content:center;font:15px/1.5 system-ui,-apple-system,sans-serif;color:#e8e8e8}" +
    "#frBox{width:min(520px,92vw);background:#111;border:1px solid #262626;border-radius:16px;padding:28px}" +
    "#frBox h2{margin:0 0 6px;font-size:22px;color:#fff}" +
    "#frBox p{margin:0 0 18px;color:#a3a3a3}" +
    ".frStep{display:flex;gap:14px;align-items:flex-start;padding:14px 0;border-top:1px solid #1f1f1f}" +
    ".frN{flex:0 0 28px;height:28px;border-radius:50%;background:#1c1c1c;color:#ff7a1a;" +
    "display:flex;align-items:center;justify-content:center;font-weight:600}" +
    ".frT{flex:1}.frT b{color:#fff;display:block}.frT span{color:#a3a3a3;font-size:13px}" +
    ".frBar{height:6px;background:#1f1f1f;border-radius:3px;margin-top:8px;overflow:hidden}" +
    ".frBar i{display:block;height:100%;width:0;background:#ff7a1a;transition:width .6s ease}" +
    ".frBtn{background:#1c1c1c;color:#fff;border:1px solid #333;border-radius:10px;padding:7px 12px;" +
    "cursor:pointer;font:inherit;font-size:13px;white-space:nowrap}" +
    ".frBtn:hover{border-color:#3b82f6}" +
    "#frGo{width:100%;margin-top:18px;background:#ff7a1a;border:0;color:#0a0a0a;font-weight:600;" +
    "padding:12px;border-radius:12px;cursor:pointer;font-size:15px}" +
    "#frPill{position:fixed;left:12px;bottom:10px;z-index:9998;font:12px system-ui,sans-serif;" +
    "color:#a3a3a3;background:#111;border:1px solid #262626;border-radius:999px;padding:4px 10px}" +
    "#frPill i{display:inline-block;width:7px;height:7px;border-radius:50%;margin-right:6px;background:#3b82f6}";
  document.head.appendChild(css);

  function words(s) {
    switch (s.phase) {
      case "ready": return { t: "Genie 1 is ready on this computer", d: "Your chats with Genie 1 stay on this machine." };
      case "downloading-engine": return { t: "Getting Genie 1's engine", d: "One time only. You can chat while this runs." };
      case "starting": return { t: "Starting Genie 1", d: "Almost there." };
      case "downloading-model": return { t: "Downloading Genie 1 (about 1 GB)", d: "One time only. You can chat while this runs." };
      case "failed": return { t: "Genie 1 is answering from the cloud for now", d: "Setup on this computer tries again next time you open the app." };
      default: return { t: "Setting up Genie 1 on this computer", d: "You can chat while this runs." };
    }
  }

  // The chat page shows its own status in the model button; the pill is for pages without one.
  var pill = document.createElement("div"); pill.id = "frPill";
  if (!document.getElementById("engineStatus")) document.body.appendChild(pill);

  var box = null;
  if (!localStorage.getItem(DONE)) {
    box = document.createElement("div"); box.id = "frWrap";
    box.innerHTML =
      '<div id="frBox"><h2>Welcome to Genie 1</h2>' +
      "<p>Free, private, and it runs on your computer. Three quick things:</p>" +
      '<div class="frStep"><div class="frN">1</div><div class="frT"><b id="frT1">Setting up Genie 1 on this computer</b>' +
      '<span id="frD1">You can chat while this runs.</span><div class="frBar"><i id="frBar"></i></div></div></div>' +
      '<div class="frStep"><div class="frN">2</div><div class="frT"><b>Add your API keys</b>' +
      "<span>Optional. Use your own keys for bigger models. They stay on this computer.</span></div>" +
      '<button class="frBtn" data-go="model" type="button">Add keys</button></div>' +
      '<div class="frStep"><div class="frN">3</div><div class="frT"><b>Connect your accounts</b>' +
      "<span>Pick the accounts you want Genie to help manage, like email and X. Change them any time in Settings.</span></div>" +
      '<button class="frBtn" data-go="account" type="button">Connect</button></div>' +
      '<button id="frGo" type="button">Start chatting</button></div>';
    document.body.appendChild(box);
    box.querySelectorAll("[data-go]").forEach(function (b) {
      b.addEventListener("click", function () {
        localStorage.setItem(DONE, "1");
        location.href = "settings.html#" + b.getAttribute("data-go");
      });
    });
    document.getElementById("frGo").addEventListener("click", function () {
      localStorage.setItem(DONE, "1"); box.remove(); box = null;
    });
  }

  function tick() {
    core.invoke("engine_status").then(function (s) {
      var w = words(s);
      var busy = s.phase !== "ready" && s.phase !== "failed";
      var pct = s.phase === "ready" ? 100 : Math.round(s.pct || 0);
      pill.innerHTML = "<i></i>" + (s.phase === "ready" ? "Genie 1 · on this computer"
        : s.phase === "failed" ? "Genie 1 · cloud" : "Genie 1 · setting up" + (pct ? " " + pct + "%" : ""));
      if (box) {
        document.getElementById("frT1").textContent = w.t;
        document.getElementById("frD1").textContent = w.d;
        document.getElementById("frBar").style.width = (busy ? pct : 100) + "%";
      }
      if (busy) setTimeout(tick, 1000);
    }).catch(function () { setTimeout(tick, 3000); });
  }
  tick();
})();
