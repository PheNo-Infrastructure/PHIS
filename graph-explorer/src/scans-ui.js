// The two places raw 3D scans show in the page (inlined into it, after scan-math.js): the upload card on the Import
// page, and the viewer on a scientific object's page.

const SCAN_MAX = 104857600; // PHIS refuses a file this big or bigger
const scanErr = async (res) => (await res.json().catch(() => ({}))).error || `PHIS answered ${res.status}`;
const scanJson = async (url, init) => {
  const res = await fetch(url, init);
  if (!res.ok) throw new Error(await scanErr(res));
  return res.json();
};
const sha256Hex = async (bytes) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");

function topPng(part, size) {
  const img = topView(part, size);
  const c = document.createElement("canvas");
  c.width = img.width; c.height = img.height;
  c.getContext("2d").putImageData(new ImageData(img.rgba, img.width, img.height), 0, 0);
  return c;
}

// ---------------- upload ----------------
let scanCard = null; // one element, kept across visits so a running upload keeps its progress on screen

function scanUploadCard(experiments) {
  if (scanCard?.dataset.busy) return scanCard;
  scanCard = document.createElement("div");
  scanCard.className = "scan-card";
  scanCard.innerHTML = `
    <h4 class="adding-h">Raw 3D scans</h4>
    <p class="page-note">The scanner's archive (.tar.gz of PLY files), added to an experiment you already have. You see where each scan goes before anything is stored.</p>
    <div class="scan-pick">
      <label>Experiment <select id="scanExperiment"><option value="">Choose…</option>${experiments.map((e) => `<option value="${escapeHtml(e.id)}">${escapeHtml(e.label)}</option>`).join("")}</select></label>
      <label>Archive <input type="file" id="scanFile" accept=".gz,.tgz"></label>
    </div>
    <div id="scanPlan"></div>`;
  const q = (s) => scanCard.querySelector(s);
  const card = scanCard;
  let turn = 0;
  const review = async () => {
    const mine = ++turn, experiment = q("#scanExperiment").value, file = q("#scanFile").files[0], out = q("#scanPlan");
    out.textContent = "";
    if (!experiment || !file) return;
    try {
      out.textContent = "Reading the objects of the experiment…";
      const objects = await scanJson(`api/scans/targets?experiment=${encodeURIComponent(experiment)}`);
      const found = [], sums = new Map(), samples = new Map(), bad = [];
      for await (const f of untar(file.stream())) {
        if (mine !== turn) return;
        const base = f.name.split("/").pop();
        if (base === "sha256.txt") {
          for (const line of new TextDecoder().decode(f.bytes).split("\n")) {
            const m = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line.trim());
            if (m) sums.set(m[2].split("/").pop(), m[1].toLowerCase());
          }
          continue;
        }
        if (!/\.ply$/i.test(base)) continue;
        const s = scanName(f.name);
        if (!s) { bad.push(`${base}: the name isn't <block>_<date>T<time>_full.ply`); continue; }
        if (f.bytes.length >= SCAN_MAX) { bad.push(`${base}: ${Math.round(f.bytes.length / 1e6)} MB, PHIS takes files under 100 MB`); continue; }
        found.push({ ...s, base, sha256: await sha256Hex(f.bytes) });
        out.textContent = `Reading the archive… ${found.length} scans`;
        // The latest scan of each block is the one shown: its plants are the easiest to recognise.
        if (!samples.has(s.block) || samples.get(s.block).date < s.date) {
          try {
            const ply = parsePly(f.bytes);
            samples.set(s.block, { date: s.date, whole: topPng(ply, 360).toDataURL(), parts: splitByUnit(ply).map((p) => topPng(p, 120).toDataURL()) });
          } catch (err) { found.pop(); bad.push(`${base}: ${err.message}`); }
        }
      }
      const scans = found.filter((s) => {
        const listed = sums.get(s.base);
        if (listed && listed !== s.sha256) bad.push(`${s.base}: does not match its checksum in sha256.txt`);
        return !listed || listed === s.sha256;
      });
      if (!scans.length) throw new Error(bad.length ? `No scan can be uploaded. ${bad[0]}` : "No .ply scans in that archive.");
      showPlan({ experiment, file, objects, scans, samples, bad, checked: scans.filter((s) => sums.has(s.base)).length });
    } catch (err) {
      if (mine === turn) out.innerHTML = `<div class="import-warning">${escapeHtml(err.message)}</div>`;
    }
  };

  // A block's scans are split by plant only when the file's positions pair one to one with the object's parts.
  const pairing = (plan, block, target) => {
    const plants = target ? plantsOf(target, plan.objects) : [];
    return plants.length && plants.length === plan.samples.get(block).parts.length ? plants : null;
  };

  const showPlan = (plan) => {
    const out = q("#scanPlan");
    const blocks = [...plan.samples.keys()].filter((b) => plan.scans.some((s) => s.block === b)).sort((a, b) => a - b);
    const dates = plan.scans.map((s) => s.date.slice(0, 10)).sort();
    const options = (sel) => `<option value="">Don't upload</option>${plan.objects.slice().sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }))
      .map((o) => `<option value="${escapeHtml(o.id)}"${o.id === sel ? " selected" : ""}>${escapeHtml(o.name)}</option>`).join("")}`;
    out.innerHTML = `
      <p class="page-note"><b>${plan.scans.length}</b> scans from ${dates[0]} to ${dates.at(-1)}; ${plan.checked} checked against sha256.txt.</p>
      ${plan.bad.length ? `<div class="import-warning">Left out:<ul>${plan.bad.map((b) => `<li>${escapeHtml(b)}</li>`).join("")}</ul></div>` : ""}
      ${blocks.map((b) => `<div class="scan-block" data-block="${b}">
        <label>Scans numbered <b>${b}</b> (${plan.scans.filter((s) => s.block === b).length}) are of <select data-block="${b}">${options(suggestTarget(b, plan.objects))}</select></label>
        <div class="scan-thumbs"></div></div>`).join("")}
      <button class="btn primary" id="scanGo">Upload the scans</button> <span id="scanStatus" class="page-note"></span>`;
    const draw = (sel) => {
      const block = Number(sel.dataset.block), sample = plan.samples.get(block), plants = pairing(plan, block, sel.value);
      const figure = (src, name) => `<figure><img src="${src}" alt=""><figcaption>${escapeHtml(name)}</figcaption></figure>`;
      sel.closest(".scan-block").querySelector(".scan-thumbs").innerHTML = !sel.value ? ""
        : plants ? plants.map((p, i) => figure(sample.parts[i], p.name)).join("")
        : figure(sample.whole, "Not split by plant: kept on this object");
      q("#scanGo").disabled = ![...out.querySelectorAll("select[data-block]")].some((s) => s.value);
    };
    out.querySelectorAll("select[data-block]").forEach((s) => { draw(s); s.addEventListener("change", () => draw(s)); });
    q("#scanGo").addEventListener("click", () => run(plan, new Map([...out.querySelectorAll("select[data-block]")].map((s) => [Number(s.dataset.block), s.value]))));
  };

  const run = async (plan, targets) => {
    const status = q("#scanStatus");
    card.dataset.busy = "1";
    card.querySelectorAll("select, input, button").forEach((el) => { el.disabled = true; });
    const warn = (e) => e.preventDefault();
    addEventListener("beforeunload", warn);
    const wanted = new Map(plan.scans.filter((s) => targets.get(s.block)).map((s) => [s.base, s]));
    let done = 0, stored = 0;
    const send = async (params, body) => {
      const answer = await scanJson(`api/scans/file?${new URLSearchParams(params)}`, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body });
      if (!answer.skipped) stored++;
    };
    try {
      for await (const f of untar(plan.file.stream())) {
        const s = wanted.get(f.name.split("/").pop());
        if (!s) continue;
        status.textContent = `Uploading scan ${done + 1} of ${wanted.size} (keep this tab open)`;
        const scanned = targets.get(s.block);
        const base = { experiment: plan.experiment, scanned, date: s.date, scan: s.scan };
        await send({ ...base, target: scanned, kind: "original", sha256: s.sha256 }, f.bytes);
        const ply = parsePly(f.bytes), parts = splitByUnit(ply), plants = plantsOf(scanned, plan.objects);
        const views = plants.length && plants.length === parts.length ? parts.map((p, i) => [plants[i].id, p]) : [[scanned, ply]];
        for (const [target, part] of views) {
          await send({ ...base, target, kind: "view" }, viewingCopy(part));
          await send({ ...base, target, kind: "top" }, await new Promise((r) => topPng(part, 1200).toBlob(r, "image/png")));
        }
        done++;
      }
      status.textContent = `Done: ${done} scans, ${stored} files stored${stored ? "" : " (all were there already)"}. Open a plant to see them in 3D.`;
      showToast("The scans are uploaded.", 6000);
    } catch (err) {
      status.textContent = `Stopped at scan ${done + 1} of ${wanted.size}: ${err.message}. Choose the archive again to finish; what is stored is skipped.`;
      showToast("The scan upload stopped. See Import.", 8000);
    } finally {
      removeEventListener("beforeunload", warn);
      delete card.dataset.busy;
      q("#scanExperiment").disabled = q("#scanFile").disabled = false;
      q("#scanFile").value = "";
    }
  };

  q("#scanExperiment").addEventListener("change", review);
  q("#scanFile").addEventListener("change", review);
  return scanCard;
}

// ---------------- viewer ----------------
function scanViewer(canvas) {
  const gl = canvas.getContext("webgl");
  if (!gl) return null;
  const shader = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); return s; };
  const prog = gl.createProgram();
  gl.attachShader(prog, shader(gl.VERTEX_SHADER, `attribute vec3 pos; attribute vec4 col; uniform float yaw, pitch, dist, radius, aspect, ndvi, size; varying vec3 v;
    void main() {
      float a = cos(yaw), b = sin(yaw), e = cos(pitch), f = sin(pitch);
      vec3 q = vec3(a * pos.x - b * pos.y, b * pos.x + a * pos.y, pos.z);
      vec3 r = vec3(q.x, f * q.y + e * q.z, -e * q.y + f * q.z) / radius;
      float w = dist - r.z;
      gl_Position = vec4(r.x * 2.0 / aspect, r.y * 2.0, (w - dist) * w * 0.4, w);
      gl_PointSize = size;
      float n = col.a;
      v = ndvi > 0.5 ? mix(vec3(.55, .25, .15), mix(vec3(.9, .85, .2), vec3(.1, .8, .2), clamp(n * 2.0 - 1.0, 0.0, 1.0)), clamp(n * 2.0, 0.0, 1.0)) : col.rgb;
    }`));
  gl.attachShader(prog, shader(gl.FRAGMENT_SHADER, "precision mediump float; varying vec3 v; void main() { gl_FragColor = vec4(v, 1.0); }"));
  gl.linkProgram(prog);
  gl.useProgram(prog);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  for (const [name, n, type, norm, offset] of [["pos", 3, gl.FLOAT, false, 0], ["col", 4, gl.UNSIGNED_BYTE, true, 12]]) {
    const at = gl.getAttribLocation(prog, name);
    gl.enableVertexAttribArray(at);
    gl.vertexAttribPointer(at, n, type, norm, 16, offset);
  }
  gl.enable(gl.DEPTH_TEST);
  gl.clearColor(0.08, 0.08, 0.08, 1);
  let points = 0, radius = 1, yaw = 0, pitch = 0.6, dist = 2.6, ndvi = 0, queued = false;
  const set = (name, value) => gl.uniform1f(gl.getUniformLocation(prog, name), value);
  const draw = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      canvas.width = canvas.clientWidth * devicePixelRatio; canvas.height = canvas.clientHeight * devicePixelRatio;
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      for (const [k, v] of Object.entries({ yaw, pitch, dist, radius, ndvi, aspect: canvas.width / canvas.height || 1, size: 1.5 * devicePixelRatio })) set(k, v);
      gl.drawArrays(gl.POINTS, 0, points);
    });
  };
  canvas.addEventListener("pointerdown", (e) => canvas.setPointerCapture(e.pointerId));
  canvas.addEventListener("pointermove", (e) => {
    if (!e.buttons) return;
    yaw += e.movementX * 0.008; pitch = Math.max(0, Math.min(Math.PI / 2, pitch + e.movementY * 0.008));
    draw();
  });
  canvas.addEventListener("wheel", (e) => { e.preventDefault(); dist = Math.max(0.3, Math.min(8, dist * (e.deltaY > 0 ? 1.1 : 0.9))); draw(); }, { passive: false });
  return {
    show(bytes) {
      gl.bufferData(gl.ARRAY_BUFFER, bytes, gl.STATIC_DRAW);
      points = bytes.length / 16;
      const f = new DataView(bytes.buffer, bytes.byteOffset);
      radius = 1;
      for (let i = 0; i < points; i++) radius = Math.max(radius, Math.hypot(f.getFloat32(i * 16, true), f.getFloat32(i * 16 + 4, true), f.getFloat32(i * 16 + 8, true)));
      draw();
    },
    colourByNdvi(on) { ndvi = on ? 1 : 0; draw(); },
  };
}

// A scientific object's scans, at the top of its page. Nothing is shown for an object without any.
async function loadScans(item) {
  let scans;
  try { scans = (await scanJson(`api/scans?object=${encodeURIComponent(item.id)}`)).scans; }
  catch { return; } // the page is whole without them
  if (!scans.length || currentDetailId() !== item.id || document.getElementById("scanBox")) return;
  const box = document.createElement("div");
  box.id = "scanBox";
  box.className = "rel-group";
  const viewable = scans.some((s) => s.view);
  box.innerHTML = `<div class="rel-label">3D scans (${scans.length})</div>
    <div class="scan-when"><input type="range" class="scan-date" min="0" max="${scans.length - 1}" value="${scans.length - 1}" aria-label="Scan date"> <span class="scan-label"></span></div>
    <div class="scan-when"><a class="btn small scan-download" download>Download the original</a> <button type="button" class="btn small scan-remove">Remove this scan…</button>
      ${viewable ? `<label><input type="checkbox" class="scan-ndvi"> Colour by NDVI</label>` : ""}</div>
    ${viewable ? `<canvas class="scan-canvas" aria-label="3D view of the scan: drag to rotate, scroll to zoom"></canvas>
    <p class="page-note">Drag to rotate, scroll to zoom.</p>` : `<p class="page-note">The 3D views are on its plants.</p>`}`;
  // under the title and its buttons, above the connections
  const first = els.detailBody.querySelector(".rel-group");
  if (first) first.before(box); else els.detailBody.append(box);
  const q = (s) => box.querySelector(s);
  const viewer = viewable ? scanViewer(q(".scan-canvas")) : null;
  let shown = 0;
  const show = async () => {
    const mine = ++shown, s = scans[Number(q(".scan-date").value)];
    const when = new Date(s.date).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });
    q(".scan-label").textContent = when;
    const link = q(".scan-download");
    link.hidden = !s.original;
    if (s.original) link.href = `api/scans/content?id=${encodeURIComponent(s.original)}`;
    if (!viewer || !s.view) return;
    q(".scan-label").textContent = `${when} · loading…`;
    const res = await fetch(`api/scans/content?id=${encodeURIComponent(s.view)}`);
    const bytes = res.ok ? new Uint8Array(await res.arrayBuffer()) : null;
    if (mine !== shown || !box.isConnected) return;
    q(".scan-label").textContent = bytes ? `${when} · ${(bytes.length / 16).toLocaleString("en")} points` : `${when} · couldn't be loaded`;
    if (bytes) viewer.show(bytes);
  };
  q(".scan-date").addEventListener("input", show);
  q(".scan-ndvi")?.addEventListener("change", (e) => viewer?.colourByNdvi(e.target.checked));
  q(".scan-remove").addEventListener("click", async () => {
    const s = scans[Number(q(".scan-date").value)];
    const ok = await confirmDialog("Remove this scan?", [`The scan of ${q(".scan-label").textContent.split(" · ")[0]}: the original file and every plant's view of it`, "This cannot be undone"], "Remove permanently");
    if (!ok) return;
    try {
      const { deleted } = await scanJson(`api/scans?${new URLSearchParams({ experiment: s.experiment, scanned: s.scanned, scan: s.scan })}`, { method: "DELETE" });
      showToast(`${deleted} files removed.`, 5000);
      box.remove();
      loadScans(item);
    } catch (err) { showToast(`Not removed: ${err.message}`, 8000); }
  });
  show();
}
