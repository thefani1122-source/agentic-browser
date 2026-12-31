/**
 * Minimal operator console (spec §13): sessions, live view, timeline, approvals, pause/resume/cancel.
 * Single static page; it calls the operator REST API with the operator token kept in sessionStorage.
 */
export const CONSOLE_HTML = String.raw`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>ABR Operator Console</title>
<style>
body{font-family:system-ui,sans-serif;margin:0;background:#0f1218;color:#e6e9ef}
header{padding:10px 16px;background:#171b24;display:flex;gap:12px;align-items:center;border-bottom:1px solid #2a3140}
main{display:grid;grid-template-columns:320px 1fr;gap:12px;padding:12px}
section{background:#171b24;border:1px solid #2a3140;border-radius:8px;padding:12px}
h1{font-size:16px;margin:0} h2{font-size:14px;margin:0 0 8px}
button{background:#2f5bd3;color:#fff;border:0;border-radius:6px;padding:6px 10px;cursor:pointer}
button.danger{background:#b3261e} button.ghost{background:#2a3140}
ul{list-style:none;padding:0;margin:0} li{padding:6px;border-bottom:1px solid #2a3140}
.session{cursor:pointer} .session.sel{background:#22324f}
#timeline{font:12px ui-monospace,monospace;max-height:260px;overflow:auto;white-space:pre-wrap}
#live{max-width:100%;border:1px solid #2a3140;background:#fff;min-height:120px}
.approval{border:1px solid #c77d00;border-radius:6px;padding:8px;margin-bottom:8px}
.muted{color:#9aa4b5;font-size:12px} input{padding:6px;border-radius:6px;border:1px solid #2a3140;background:#0f1218;color:#e6e9ef}
</style></head><body>
<header><h1>ABR Operator Console</h1><span class="muted" id="conn">not connected</span>
<form id="tokform" style="margin-left:auto"><label for="tok" class="muted">Operator token</label> <input id="tok" type="password" size="28"> <button>Connect</button></form></header>
<main>
<div>
<section><h2>Sessions</h2><ul id="sessions" aria-label="Sessions"></ul></section>
<section style="margin-top:12px"><h2>Pending approvals</h2><div id="approvals" aria-label="Pending approvals"><p class="muted">none</p></div></section>
</div>
<div>
<section><h2 id="sel-title">No session selected</h2>
<p class="muted" id="sel-meta"></p>
<div style="display:flex;gap:8px;margin-bottom:8px"><button type="button" id="pause" class="ghost">Pause</button><button type="button" id="resume" class="ghost">Resume</button><button type="button" id="cancel" class="danger">Cancel session</button></div>
<img id="live" alt="Live view of the selected session">
</section>
<section style="margin-top:12px"><h2>Timeline</h2><div id="timeline" aria-label="Timeline"></div></section>
</div></main>
<script>
var token = sessionStorage.getItem('abr_op_token') || (location.hash.match(/token=([^&]+)/) || [])[1] || '';
if (location.hash) history.replaceState(null, '', location.pathname);
var selected = null, es = null, liveTimer = null;
document.getElementById('tok').value = token;
function api(path, opts) {
  opts = opts || {}; opts.headers = Object.assign({ authorization: 'Bearer ' + token, 'content-type': 'application/json' }, opts.headers || {});
  return fetch(path, opts).then(function (r) { if (!r.ok) throw new Error(r.status + ''); return r.json(); });
}
function esc(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]})}
document.getElementById('tokform').onsubmit = function (e) { e.preventDefault(); token = document.getElementById('tok').value.trim(); sessionStorage.setItem('abr_op_token', token); refresh(); };
function refresh() {
  api('/v1/sessions').then(function (j) {
    document.getElementById('conn').textContent = 'connected';
    var ul = document.getElementById('sessions'); ul.innerHTML = '';
    j.sessions.forEach(function (s) {
      var li = document.createElement('li'); li.className = 'session' + (selected === s.session_id ? ' sel' : '');
      li.innerHTML = '<button type="button" class="ghost" style="width:100%;text-align:left">' + esc(s.label || s.task_id) + '<br><span class="muted">' + esc(s.state) + ' · ' + esc(s.permission_level) + ' · ' + esc((s.tabs[0] || {}).url || '') + '</span></button>';
      li.querySelector('button').setAttribute('aria-label', 'Select session ' + (s.label || s.task_id));
      li.querySelector('button').onclick = function () { select(s); };
      ul.appendChild(li);
      if (selected === s.session_id) document.getElementById('sel-meta').textContent = s.session_id + ' · ' + s.state + ' · level ' + s.permission_level + ' · actions ' + s.counters.actions + ' · errors ' + (s.counters.page_errors + s.counters.console_errors);
    });
  }).catch(function (e) { document.getElementById('conn').textContent = 'not connected (' + e.message + ')'; });
  api('/v1/approvals?status=pending').then(function (j) {
    var d = document.getElementById('approvals'); d.innerHTML = j.approvals.length ? '' : '<p class="muted">none</p>';
    j.approvals.forEach(function (a) {
      var div = document.createElement('div'); div.className = 'approval';
      div.innerHTML = '<strong>' + esc(a.summary) + '</strong><div class="muted">' + esc(a.details.page_url) + '<br>reasons: ' + esc(a.details.risk_reasons.join('; ')) + '<br>expires ' + esc(a.expires_at) + '</div>' +
        '<div style="display:flex;gap:8px;margin-top:6px"><button type="button" data-d="approved">Approve</button><button type="button" class="danger" data-d="rejected">Reject</button></div>';
      div.querySelectorAll('button').forEach(function (b) {
        b.setAttribute('aria-label', (b.dataset.d === 'approved' ? 'Approve ' : 'Reject ') + a.summary);
        b.onclick = function () { api('/v1/approvals/' + a.approval_id, { method: 'POST', body: JSON.stringify({ decision: b.dataset.d, note: 'decided in operator console' }) }).then(refresh); };
      });
      d.appendChild(div);
    });
  }).catch(function () {});
}
function select(s) {
  selected = s.session_id; document.getElementById('sel-title').textContent = s.label || s.task_id;
  var tl = document.getElementById('timeline'); tl.textContent = '';
  if (es) es.close();
  // Long-lived tokens never go into URLs: EventSource and <img> get short-lived, session-bound tickets.
  var ticket = function (kind) { return api('/v1/sessions/' + s.session_id + '/tickets', { method: 'POST', body: JSON.stringify({ kind: kind }) }); };
  var lastSeq = 0;
  var openStream = function () {
    ticket('stream').then(function (t) {
      if (selected !== s.session_id) return;
      es = new EventSource(t.url + '&since=' + lastSeq);
      es.onmessage = function (m) { var e = JSON.parse(m.data); lastSeq = e.seq; tl.textContent += '#' + e.seq + ' ' + e.type + ' ' + JSON.stringify(e.data).slice(0, 160) + '\n'; tl.scrollTop = tl.scrollHeight; };
      es.onerror = function () { es.close(); if (selected === s.session_id) setTimeout(openStream, 2000); };
    }).catch(function () {});
  };
  openStream();
  if (liveTimer) clearInterval(liveTimer);
  var img = document.getElementById('live');
  var live = null;
  function tick() {
    if (live && live.until > Date.now() + 5000) { img.src = live.url + '&t=' + Date.now(); return; }
    ticket('live').then(function (t) { live = { url: t.url, until: Date.parse(t.expires_at) }; img.src = t.url + '&t=' + Date.now(); }).catch(function () {});
  }
  tick(); liveTimer = setInterval(tick, 1500);
  refresh();
}
function control(op) { if (selected) api('/v1/sessions/' + selected + '/control', { method: 'POST', body: JSON.stringify({ op: op }) }).then(refresh); }
document.getElementById('pause').onclick = function () { control('pause'); };
document.getElementById('resume').onclick = function () { control('resume'); };
document.getElementById('cancel').onclick = function () { if (confirm('Cancel this session? The browser will be closed.')) control('cancel'); };
if (token) refresh();
setInterval(function () { if (token) refresh(); }, 2000);
</script></body></html>`;
