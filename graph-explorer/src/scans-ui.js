// The two places raw 3D scans show in the page (inlined into it, after scan-math.js): the Import page, and the viewer on a
// scientific object's page.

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
// Scans arrive with the instrument's ZIP (they follow its import), or as a bare .tar.gz for an experiment already there.
// One section under the import: one element, kept across visits, so a running upload keeps its progress on screen.
let scanSection = null;

function newScanSection(note) {
  scanSection = document.createElement("div");
  scanSection.id = "importScans";
  scanSection.className = "scan-card";
  scanSection.innerHTML = `<h4 class="adding-h">Raw 3D scans</h4><p class="page-note">${note}</p><div class="scan-body"></div>`;
  return scanSection;
}

// First pass over the archives: what is in them, checked, with a picture of the latest scan of each block.
async function readScanArchives(archives, say) {
  const found = [], sums = new Map(), samples = new Map(), bad = [];
  for (const open of archives) {
    for await (const f of untar(open())) {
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
      say(`Reading the scans… ${found.length}`);
      // The latest scan of each block is the one shown: its plants are the easiest to recognise.
      if (!samples.has(s.block) || samples.get(s.block).date < s.date) {
        try {
          const ply = parsePly(f.bytes);
          samples.set(s.block, { date: s.date, whole: topPng(ply, 360).toDataURL(), parts: splitByUnit(ply).map((p) => topPng(p, 120).toDataURL()) });
        } catch (err) { found.pop(); bad.push(`${base}: ${err.message}`); }
      }
    }
  }
  const scans = found.filter((s) => {
    const listed = sums.get(s.base);
    if (listed && listed !== s.sha256) bad.push(`${s.base}: does not match its checksum in sha256.txt`);
    return !listed || listed === s.sha256;
  });
  if (!scans.length) throw new Error(bad.length ? `No scan can be uploaded. ${bad[0]}` : "No .ply scans in that archive.");
  const blocks = [...samples.keys()].filter((b) => scans.some((s) => s.block === b)).sort((a, b) => a - b);
  return { scans, samples, bad, blocks, checked: scans.filter((s) => sums.has(s.base)).length };
}

function scanSummaryHtml(read) {
  const dates = read.scans.map((s) => s.date.slice(0, 10)).sort();
  return `<p class="page-note"><b>${read.scans.length}</b> scans from ${dates[0]} to ${dates.at(-1)}; ${read.checked} checked against sha256.txt.</p>
    ${read.bad.length ? `<div class="import-warning">Left out:<ul>${read.bad.map((b) => `<li>${escapeHtml(b)}</li>`).join("")}</ul></div>` : ""}`;
}
const scanFigure = (src, name) => `<figure><img src="${src}" alt=""><figcaption>${escapeHtml(name)}</figcaption></figure>`;

// A block's scans are split by plant only when the file's positions pair one to one with the object's parts.
function scanPlants(read, block, target, objects) {
  const plants = target ? plantsOf(target, objects) : [];
  return plants.length && plants.length === read.samples.get(block).parts.length ? plants : null;
}

// Which object each block's scans are of, with the pictures, and a button. For when nothing can be taken for granted.
function pickScanTargets(box, read, objects, go) {
  const options = (sel) => `<option value="">Don't upload</option>${objects.slice().sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }))
    .map((o) => `<option value="${escapeHtml(o.id)}"${o.id === sel ? " selected" : ""}>${escapeHtml(o.name)}</option>`).join("")}`;
  box.innerHTML = `${scanSummaryHtml(read)}
    ${read.blocks.map((b) => `<div class="scan-block">
      <label>Scans numbered <b>${b}</b> (${read.scans.filter((s) => s.block === b).length}) are of <select data-block="${b}">${options(suggestTarget(b, objects))}</select></label>
      <div class="scan-thumbs"></div></div>`).join("")}
    <button class="btn primary" id="scanGo">Upload the scans</button>`;
  const button = box.querySelector("#scanGo"), selects = [...box.querySelectorAll("select[data-block]")];
  const draw = (sel) => {
    const block = Number(sel.dataset.block), sample = read.samples.get(block), plants = scanPlants(read, block, sel.value, objects);
    sel.closest(".scan-block").querySelector(".scan-thumbs").innerHTML = !sel.value ? ""
      : plants ? plants.map((p, i) => scanFigure(sample.parts[i], p.name)).join("")
      : scanFigure(sample.whole, "Not split by plant: kept on this object");
    button.disabled = !selects.some((s) => s.value);
  };
  selects.forEach((s) => { draw(s); s.addEventListener("change", () => draw(s)); });
  button.addEventListener("click", () => go(new Map(selects.map((s) => [Number(s.dataset.block), s.value]))));
}

async function sendScans({ section, experiment, archives, read, targets, objects }) {
  const box = section.querySelector(".scan-body");
  box.innerHTML = `<p class="page-note" id="scanStatus">Uploading…</p>`;
  const status = box.querySelector("#scanStatus");
  section.dataset.busy = "1";
  const warn = (e) => e.preventDefault();
  addEventListener("beforeunload", warn);
  const wanted = new Map(read.scans.filter((s) => targets.get(s.block)).map((s) => [s.base, s]));
  let done = 0, stored = 0;
  const send = async (params, body) => {
    const answer = await scanJson(`api/scans/file?${new URLSearchParams(params)}`, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body });
    if (!answer.skipped) stored++;
  };
  try {
    for (const open of archives) {
      for await (const f of untar(open())) {
        const s = wanted.get(f.name.split("/").pop());
        if (!s) continue;
        status.textContent = `Uploading scan ${done + 1} of ${wanted.size}. Keep this tab open.`;
        const scanned = targets.get(s.block);
        const base = { experiment, scanned, date: s.date, scan: s.scan };
        await send({ ...base, target: scanned, kind: "original", sha256: s.sha256 }, f.bytes);
        const ply = parsePly(f.bytes), parts = splitByUnit(ply), plants = plantsOf(scanned, objects);
        const views = plants.length && plants.length === parts.length ? parts.map((p, i) => [plants[i].id, p]) : [[scanned, ply]];
        for (const [target, part] of views) {
          await send({ ...base, target, kind: "view" }, viewingCopy(part));
          await send({ ...base, target, kind: "top" }, await new Promise((r) => topPng(part, 1200).toBlob(r, "image/png")));
        }
        done++;
      }
    }
    status.textContent = `Scans done: ${done} scans, ${stored} files stored${stored ? "" : " (all were there already)"}. Open a plant to see them in 3D.`;
    showToast("The scans are uploaded.", 6000);
  } catch (err) {
    status.textContent = `The scans stopped at ${done + 1} of ${wanted.size}: ${err.message}. Drop the file again to finish; what is stored is skipped.`;
    showToast("The scan upload stopped. See Import.", 8000);
  } finally {
    removeEventListener("beforeunload", warn);
    delete section.dataset.busy;
  }
}

const scanTargets = (experiment) => scanJson(`api/scans/targets?experiment=${encodeURIComponent(experiment)}`);

// Scans inside the instrument's ZIP: shown with the review, uploaded once the import has made the blocks and plants.
function scansOfImport(archives) {
  const section = newScanSection("They are in this file too, and upload after the import. Keep this tab open until they are done.");
  const box = section.querySelector(".scan-body");
  box.textContent = "Reading the scans…";
  let read = null;
  const reading = readScanArchives(archives, (text) => { box.textContent = text; });
  reading.then((r) => {
    read = r;
    box.innerHTML = `${scanSummaryHtml(r)}${r.blocks.map((b) => `<div class="scan-block">Block <b>${b}</b>
      <div class="scan-thumbs">${r.samples.get(b).parts.map((src, i) => scanFigure(src, `plant ${i + 1}`)).join("")}</div></div>`).join("")}
      <div class="scan-only"></div>`;
    offer();
  }, (err) => { box.innerHTML = `<div class="import-warning">The scans can't be read: ${escapeHtml(err.message)}</div>`; });

  // Blocks the import named after their number upload by themselves; otherwise the user says where they go.
  const upload = async (experiment) => {
    try {
      const r = await reading, objects = await scanTargets(experiment);
      const targets = new Map(r.blocks.map((b) => [b, suggestTarget(b, objects)]));
      const go = (chosen) => sendScans({ section, experiment, archives, read: r, targets: chosen, objects });
      if ([...targets.values()].every(Boolean)) go(targets); else pickScanTargets(box, r, objects, go);
    } catch (err) { box.insertAdjacentHTML("beforeend", `<div class="import-warning">The scans were not uploaded: ${escapeHtml(err.message)}</div>`); }
  };

  // Nothing left to import (the sheet is already in PHIS): the scans can still be added.
  let alone = null;
  const offer = () => {
    const at = box.querySelector(".scan-only");
    if (!at) return;
    at.innerHTML = alone ? `<button class="btn primary" id="scanOnly">Upload the scans</button>` : "";
    at.querySelector("button")?.addEventListener("click", () => upload(alone));
  };
  return {
    section,
    imported: upload,
    planned(plan, canImport) { alone = !canImport && plan.experiment.id ? plan.experiment.id : null; if (read) offer(); },
  };
}

// A bare scan archive: the user says which experiment.
function scansForExperiment(file, experiments) {
  const section = newScanSection("Added to an experiment you already have. You see where each scan goes before anything is stored.");
  const box = section.querySelector(".scan-body");
  box.insertAdjacentHTML("beforebegin", `<label>Experiment <select id="scanExperiment"><option value="">Choose…</option>${experiments.map((e) => `<option value="${escapeHtml(e.id)}">${escapeHtml(e.label)}</option>`).join("")}</select></label>`);
  const select = section.querySelector("#scanExperiment");
  const archives = [() => file.stream()];
  box.textContent = "Reading the scans…";
  const reading = readScanArchives(archives, (text) => { box.textContent = text; });
  const show = async () => {
    const experiment = select.value;
    try {
      const read = await reading;
      if (!experiment) { box.innerHTML = scanSummaryHtml(read); return; }
      const objects = await scanTargets(experiment);
      if (select.value !== experiment) return;
      pickScanTargets(box, read, objects, (targets) => { select.disabled = true; sendScans({ section, experiment, archives, read, targets, objects }); });
    } catch (err) { box.innerHTML = `<div class="import-warning">${escapeHtml(err.message)}</div>`; }
  };
  select.addEventListener("change", show);
  show();
  return section;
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
