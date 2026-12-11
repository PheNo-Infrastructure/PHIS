// Where raw files show in the page (inlined into it, after raw/*.js and the instruments' *.raw.js): the Import
// page (large 3D scans), and a scientific object's page (3D viewer, photos). What differs between scanners is the reader's.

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
  let reader = null; // one export, one scanner: the first whose files these are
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
      const its = RAW_READERS.find((r) => r.file.test(base));
      if (!its) continue;
      reader ??= its;
      const s = reader.info(f.name);
      if (!s) { bad.push(`${base}: ${reader.badName}`); continue; }
      if (f.bytes.length >= SCAN_MAX) { bad.push(`${base}: ${Math.round(f.bytes.length / 1e6)} MB, PHIS takes files under 100 MB`); continue; }
      found.push({ ...s, base, sha256: await sha256Hex(f.bytes) });
      say(`Reading the scans… ${found.length}`);
      // The latest scan of each group is the one shown: its plants are the easiest to recognise.
      if (!samples.has(s.group) || samples.get(s.group).date < s.date) {
        try {
          const cloud = reader.parse(f.bytes);
          samples.set(s.group, { date: s.date, base, whole: topPng(cloud, 360).toDataURL(), parts: splitByUnit(cloud).map((p) => topPng(p, 120).toDataURL()) });
        } catch (err) { found.pop(); bad.push(`${base}: ${err.message}`); }
      }
    }
  }
  const scans = found.filter((s) => {
    const listed = sums.get(s.base);
    if (listed && listed !== s.sha256) bad.push(`${s.base}: does not match its checksum in sha256.txt`);
    return !listed || listed === s.sha256;
  });
  if (!scans.length) throw new Error(bad.length ? `No scan can be uploaded. ${bad[0]}` : "No scans of a known instrument in that archive.");
  const groups = [...samples.keys()].filter((g) => scans.some((s) => s.group === g)).sort((a, b) => a - b);
  return (scanRead = { reader, scans, samples, bad, groups, archives, checked: scans.filter((s) => sums.has(s.base)).length });
}

function scanSummaryHtml(read) {
  const dates = read.scans.map((s) => s.date.slice(0, 10)).sort();
  return `<p class="page-note"><b>${read.scans.length}</b> scans from ${dates[0]} to ${dates.at(-1)}; ${read.checked} checked against sha256.txt.</p>
    ${read.bad.length ? `<div class="import-warning">Left out:<ul>${read.bad.map((b) => `<li>${escapeHtml(b)}</li>`).join("")}</ul></div>` : ""}`;
}
// A picture of a scan (seen from above). Pressing it opens the 3D view full screen: the viewer is not in the list itself.
const scanFigure = (src, name, group, part) => `<figure${group === undefined ? "" : ` data-group="${group}" data-part="${part}" title="Open in 3D, full screen"`}><img src="${src}" alt=""><figcaption>${escapeHtml(name)}</figcaption></figure>`;
let scanRead = null; // what the archives held, as last read: the full-screen view reads the one scan it shows out of them again
document.addEventListener("click", (ev) => {
  const fig = ev.target.closest(".scan-thumbs figure[data-group]");
  if (fig && scanRead) openScanFullscreen(scanRead, Number(fig.dataset.group), Number(fig.dataset.part));
});
// Every scan the file holds, one long list like the raw files' window: a picture where one was made (the newest of each group), the
// rest by name and time. Pressing one opens its 3D view full screen.
function openScansWindow(read) {
  const dlg = document.createElement("dialog");
  dlg.className = "inspect-window";
  const word = read.reader.group.toLowerCase();
  dlg.innerHTML = `<div class="inspect-head"><b>3D scans</b><button type="button" class="btn small" id="scClose">Close</button></div>
    <div class="inspect-tools"><input type="search" id="scQ" placeholder="Filter"><select id="scGroup"><option value="">All ${escapeHtml(word)}s</option>${read.groups.map((g) => `<option value="${g}">${escapeHtml(read.reader.group)} ${g}</option>`).join("")}</select></div>
    <div class="inspect-body"><div class="inspect-grid"></div></div><div class="inspect-foot"><span id="scCount"></span><span id="scPics"></span></div>`;
  document.body.appendChild(dlg);
  const grid = dlg.querySelector(".inspect-grid"), q = dlg.querySelector("#scQ"), group = dlg.querySelector("#scGroup");
  const sorted = read.scans.slice().sort((a, b) => b.date.localeCompare(a.date) || a.group - b.group);
  const label = (s) => `${read.reader.group} ${s.group}`;
  // The picture of a scan: the newest of each group was made when the file was read; the rest are made while this window is open
  // (makePictures below) and kept for the next time.
  read.thumbs ??= new Map();
  const picture = (s) => { const src = read.samples.get(s.group)?.base === s.base ? read.samples.get(s.group).whole : read.thumbs.get(s.base); return src ? `<img src="${src}" alt="">` : "3D"; };
  const when = (s) => new Date(s.date).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });
  const draw = () => {
    const text = q.value.trim().toLowerCase();
    const rows = sorted.filter((s) => (!group.value || String(s.group) === group.value) && (!text || `${label(s)} ${when(s)} ${s.date}`.toLowerCase().includes(text)));
    grid.innerHTML = rows.map((s) => `<figure class="zoomable" data-base="${escapeHtml(s.base)}" data-group="${s.group}" title="Open in 3D, full screen"><div class="inspect-thumb">${picture(s)}</div><figcaption>${escapeHtml(label(s))}<br>${escapeHtml(when(s))}</figcaption></figure>`).join("");
    dlg.querySelector("#scCount").textContent = rows.length ? `Showing ${rows.length.toLocaleString("en")} of ${sorted.length.toLocaleString("en")}` : "Nothing matches";
  };
  q.addEventListener("input", draw);
  group.addEventListener("change", draw);
  grid.addEventListener("click", (ev) => { const fig = ev.target.closest("figure[data-base]"); if (fig) openScanFullscreen(read, Number(fig.dataset.group), -1, fig.dataset.base, dlg); });
  dlg.querySelector("#scClose").addEventListener("click", () => dlg.close());
  let closed = false;
  dlg.addEventListener("close", () => { closed = true; dlg.remove(); });
  // One pass over the archives makes a small picture of every scan that has none yet, filling them in as they are ready (a picture is
  // 'seen from above', like the first one of each group). Closing the window stops it; what was made is kept.
  const makePictures = async () => {
    const want = new Set(read.scans.filter((s) => read.samples.get(s.group)?.base !== s.base && !read.thumbs.has(s.base)).map((s) => s.base));
    if (!want.size || read.makingPictures) return;
    read.makingPictures = true;
    const note = dlg.querySelector("#scPics"), total = want.size;
    try {
      for (const open of read.archives) {
        for await (const f of untar(open())) {
          if (closed) return;
          const base = f.name.split("/").pop();
          if (!want.has(base)) continue;
          want.delete(base);
          try {
            const src = topPng(read.reader.parse(f.bytes), 200).toDataURL();
            read.thumbs.set(base, src);
            const cell = [...grid.querySelectorAll("figure[data-base]")].find((fig) => fig.dataset.base === base)?.querySelector(".inspect-thumb");
            if (cell) cell.innerHTML = `<img src="${src}" alt="">`;
          } catch { /* a scan that cannot be drawn keeps its 3D tile; its 3D view may still open */ }
          note.textContent = want.size ? ` · pictures ${total - want.size} of ${total}…` : "";
          await new Promise((r) => setTimeout(r)); // let the window breathe between scans
          if (!want.size) return;
        }
      }
    } finally { read.makingPictures = false; if (!closed && note) note.textContent = ""; }
  };
  dlg.showModal();
  draw();
  makePictures();
}
// The 3D view of one scan (a part of it, or the whole), over the whole screen. It is made when asked for and goes with the screen.
async function openScanFullscreen(read, group, part, base = read.samples.get(group)?.base, parent = document.body) {
  await fullscreenScan(async () => {
    let cloud = null;
    find: for (const open of read.archives) for await (const f of untar(open())) if (f.name.split("/").pop() === base) { cloud = read.reader.parse(f.bytes); break find; }
    if (!cloud) throw new Error("the scan is not in the file any more");
    const parts = splitByUnit(cloud);
    return viewingCopy(part >= 0 && parts[part] ? parts[part] : cloud);
  }, { parent });
}

// A full-screen 3D view: load gives the viewing copy (16 bytes a point). A caption names what is shown, and an optional
// extra button (label, action) leads on from it; Close or Escape ends it. Or a timelapse: `series` is one plant's scans
// ({ views: view file ids oldest first, captions, at }), all read and aligned (alignSeries), with a date slider and Play.
async function fullscreenScan(load, { parent = document.body, caption = "", button = null, series = null } = {}) {
  const host = document.createElement("div");
  host.className = "scan-fs";
  host.dataset.background = localStorage.getItem("scanBackground") ?? "page";
  host.innerHTML = `<div class="scan-stage"><canvas class="scan-canvas" aria-label="3D view of the scan: drag to rotate, right-drag to move, scroll to zoom, double-click to reset"></canvas><span class="scan-held" hidden></span><span class="scan-how" hidden>Ctrl + scroll to zoom</span><p class="scan-fs-note">Reading the scan…</p>
    <div class="scan-tools"><label class="scan-fs-ndvi"><input type="checkbox"> Colour by NDVI</label>${SCAN_BACKGROUNDS.map(([id, name]) => `<button type="button" class="scan-bg" data-bg="${id}" title="${name} background" aria-label="${name} background"></button>`).join("")}${button ? `<button type="button" class="btn small scan-fs-go">${escapeHtml(button[0])}</button>` : ""}<button type="button" class="btn small scan-fs-close">Close</button></div>
    ${series?.values ? `<ul class="scan-fs-values" hidden></ul>` : ""}
    ${series && series.views.length > 1 ? `<div class="scan-fs-series"><button type="button" class="btn small scan-fs-play">Play</button><input type="range" min="0" max="${series.views.length - 1}" value="${series.at}" aria-label="Scan date"></div>` : ""}
    ${caption || series ? `<span class="scan-fs-cap"></span>` : ""}</div>`;
  parent.appendChild(host);
  const cap = host.querySelector(".scan-fs-cap");
  if (cap) cap.textContent = caption; // inside a window when it was opened from one: anything outside it is behind it
  const note = host.querySelector(".scan-fs-note");
  const close = () => { document.removeEventListener("keydown", onKey); document.removeEventListener("fullscreenchange", onFull); host.remove(); if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); };
  let step = null; // a timelapse's previous/next date, for the arrow keys
  const onKey = (e) => {
    if (e.key === "Escape") close();
    else if (step && (e.key === "ArrowLeft" || e.key === "ArrowRight")) { e.preventDefault(); step(e.key === "ArrowLeft" ? -1 : 1); }
  };
  const onFull = () => { if (!document.fullscreenElement) close(); };
  document.addEventListener("keydown", onKey);
  host.querySelector(".scan-fs-close").addEventListener("click", close);
  host.querySelector(".scan-fs-go")?.addEventListener("click", () => { close(); button[1](); });
  host.querySelectorAll(".scan-bg").forEach((b) => {
    b.setAttribute("aria-pressed", String(b.dataset.bg === host.dataset.background));
    b.addEventListener("click", () => { localStorage.setItem("scanBackground", b.dataset.bg); host.dataset.background = b.dataset.bg; host.querySelectorAll(".scan-bg").forEach((x) => x.setAttribute("aria-pressed", String(x === b))); });
  });
  // Asked for first, while the click still counts: reading the archive can take a while. Where the browser refuses, the cover stays as it is.
  try { await host.requestFullscreen(); document.addEventListener("fullscreenchange", onFull); } catch {}
  const viewer = scanViewer(host.querySelector(".scan-canvas"));
  if (!viewer) { note.textContent = "This browser can't draw 3D."; return; }
  host.querySelector(".scan-fs-ndvi input").addEventListener("change", (e) => viewer.colourByNdvi(e.target.checked));
  try {
    if (series) {
      let read = 0;
      const views = await Promise.all(series.views.map(async (id) => { const b = await fetchView(id); note.textContent = `Reading the scans… ${++read} of ${series.views.length}`; return b; }));
      if (!host.isConnected) return;
      note.textContent = "Lining up the dates…";
      await new Promise((r) => setTimeout(r, 30)); // let the note show: the fitting takes a moment
      const { frames, radius } = alignSeries(views);
      const slider = host.querySelector(".scan-fs-series input"), play = host.querySelector(".scan-fs-play");
      let at = series.at, timer = null;
      let show = (i) => {
        at = i;
        viewer.show(frames[i], radius);
        cap.textContent = `${series.captions[i]} · ${(frames[i].length / 16).toLocaleString("en")} points`;
        if (slider) slider.value = String(i);
      };
      const stop = () => { clearInterval(timer); timer = null; if (play) play.textContent = "Play"; };
      slider?.addEventListener("input", () => { stop(); show(Number(slider.value)); });
      step = (d) => { stop(); show(Math.min(frames.length - 1, Math.max(0, at + d))); };
      play?.addEventListener("click", () => {
        if (timer) return stop();
        if (at === frames.length - 1) show(0); // from the start again
        play.textContent = "Pause";
        timer = setInterval(() => (!host.isConnected || at >= frames.length - 1 ? stop() : show(at + 1)), 700);
      });
      // The plant's measured values for the date shown (the variables chosen for the experiment, else the first few),
      // in a corner; Values hides them, remembered in this browser.
      let values = null;
      const list = host.querySelector(".scan-fs-values");
      const drawValues = () => {
        if (!list || !values) return;
        const on = localStorage.getItem("ge.tlValues") !== "0";
        list.hidden = !on;
        host.querySelector(".scan-fs-vals")?.setAttribute("aria-pressed", String(on));
        const col = values.columns.findIndex((c) => c.key.startsWith(series.days[at]));
        list.innerHTML = values.shown.map((v) => { const x = col < 0 ? null : v.values[col]; return `<li><b>${escapeHtml(v.name)}</b> ${x ? `${+Number(x.v).toPrecision(4)}${v.unit ? " " + escapeHtml(v.unit) : ""}` : "–"}</li>`; }).join("");
      };
      const showDate = show;
      show = (i) => { showDate(i); drawValues(); };
      if (list) fetch(`api/measurements?object=${encodeURIComponent(series.values.plant)}&experiment=${encodeURIComponent(series.values.experiment)}`)
        .then((r) => (r.ok ? r.json() : null)).then((data) => {
          if (!data?.variables?.length || !host.isConnected) return;
          const picks = picksOf(series.values.experiment), chosen = data.variables.filter((v) => isPicked(picks, v.id));
          values = { columns: data.columns, shown: chosen.length ? chosen : data.variables.filter((v) => !/\[.*:.*\]/.test(v.name)).slice(0, 8) };
          const tools = host.querySelector(".scan-tools"), b = document.createElement("button");
          b.type = "button"; b.className = "btn small scan-fs-vals"; b.textContent = "Values";
          b.title = "The plant's measured values for the date shown";
          b.addEventListener("click", () => { localStorage.setItem("ge.tlValues", localStorage.getItem("ge.tlValues") === "0" ? "1" : "0"); drawValues(); });
          tools.insertBefore(b, tools.querySelector(".scan-fs-go, .scan-fs-close"));
          drawValues();
        }).catch(() => { /* the view is whole without them */ });
      show(at);
      note.hidden = true;
      return;
    }
    const bytes = await load();
    if (!host.isConnected) return;
    viewer.show(bytes);
    note.hidden = true;
    if (cap) cap.textContent = `${caption} · ${(bytes.length / 16).toLocaleString("en")} points`;
  } catch (err) { note.textContent = `The scan can't be shown: ${err.message}`; }
}

// A group's scans are split into parts only when the file's positions pair one to one with the object's parts.
function scanPlants(read, group, target, objects) {
  const plants = target ? read.reader.partsOf(target, objects) : [];
  return plants.length && plants.length === read.samples.get(group).parts.length ? plants : null;
}

// Which object each group's scans are of, with the pictures, and a button. For when nothing can be taken for granted.
function pickScanTargets(box, read, objects, go) {
  const options = (sel) => `<option value="">Don't upload</option>${objects.slice().sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }))
    .map((o) => `<option value="${escapeHtml(o.id)}"${o.id === sel ? " selected" : ""}>${escapeHtml(o.name)}</option>`).join("")}`;
  box.innerHTML = `${scanSummaryHtml(read)}
    ${read.groups.map((g) => `<div class="scan-block">
      <label>Scans numbered <b>${g}</b> (${read.scans.filter((s) => s.group === g).length}) are of <select data-group="${g}">${options(read.reader.suggestTarget(g, objects))}</select></label>
      <div class="scan-thumbs"></div></div>`).join("")}
    <button class="btn primary" id="scanGo">Upload the scans</button>`;
  const button = box.querySelector("#scanGo"), selects = [...box.querySelectorAll("select[data-group]")];
  const draw = (sel) => {
    const group = Number(sel.dataset.group), sample = read.samples.get(group), plants = scanPlants(read, group, sel.value, objects);
    sel.closest(".scan-block").querySelector(".scan-thumbs").innerHTML = !sel.value ? ""
      : plants ? plants.map((p, i) => scanFigure(sample.parts[i], p.name, group, i)).join("")
      : scanFigure(sample.whole, `Not split by ${read.reader.part}: kept on this object`, group, -1);
    button.disabled = !selects.some((s) => s.value);
  };
  selects.forEach((s) => { draw(s); s.addEventListener("change", () => draw(s)); });
  button.addEventListener("click", () => go(new Map(selects.map((s) => [Number(s.dataset.group), s.value]))));
}

async function sendScans({ section, experiment, archives, read, targets, objects }) {
  const box = section.querySelector(".scan-body");
  // The import's own progress bar, so measurements and scans read as one operation.
  section.classList.add("running");
  box.innerHTML = `<div class="import-progress"><span id="importStep">Starting the upload…</span><progress id="importBar" max="1" value="0"></progress><span class="import-names">Keep this tab open until it finishes.</span></div>`;
  const status = box.querySelector("#importStep"), bar = box.querySelector("#importBar"), hint = box.querySelector(".import-names");
  section.scrollIntoView({ block: "nearest", behavior: "smooth" });
  section.dataset.busy = "1";
  const warn = (e) => e.preventDefault();
  addEventListener("beforeunload", warn);
  const wanted = new Map(read.scans.filter((s) => targets.get(s.group)).map((s) => [s.base, s]));
  let done = 0, stored = 0;
  const count = (n) => `${n} ${n === 1 ? "scan" : "scans"}`;
  const progress = () => { bar.max = wanted.size; bar.value = done; status.textContent = `Uploading 3D scans: ${done} of ${wanted.size} (${Math.round((100 * done) / wanted.size)}%)`; };
  progress();
  const send = async (params, body) => {
    const answer = await scanJson(`api/scans/file?${new URLSearchParams({ instrument: read.reader.instrument, ...params })}`, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body });
    if (!answer.skipped) stored++;
  };
  try {
    for (const open of archives) {
      for await (const f of untar(open())) {
        const s = wanted.get(f.name.split("/").pop());
        if (!s) continue;
        const scanned = targets.get(s.group);
        const base = { experiment, scanned, date: s.date, scan: s.scan };
        await send({ ...base, target: scanned, kind: "original", sha256: s.sha256 }, f.bytes);
        const cloud = read.reader.parse(f.bytes), parts = splitByUnit(cloud), plants = read.reader.partsOf(scanned, objects);
        const views = plants.length && plants.length === parts.length ? parts.map((p, i) => [plants[i].id, p]) : [[scanned, cloud]];
        for (const [target, part] of views) {
          await send({ ...base, target, kind: "view" }, viewingCopy(part));
          await send({ ...base, target, kind: "top" }, await new Promise((r) => topPng(part, 1200).toBlob(r, "image/png")));
        }
        done++;
        progress();
      }
    }
    status.textContent = stored ? `Done. ${count(done)} uploaded.` : `Done. ${count(done)} were already in PHIS, so nothing new was stored.`;
    hint.textContent = "To see them: open the experiment, then Plants, then a plant.";
    showToast(status.textContent, 6000);
  } catch (err) {
    status.textContent = `The upload stopped after ${done} of ${count(wanted.size)}: ${err.message}`;
    hint.textContent = "Drop the same file again to continue. Scans already uploaded are skipped.";
    showToast("The scan upload stopped. See Import.", 8000);
  } finally {
    removeEventListener("beforeunload", warn);
    delete section.dataset.busy;
  }
  return `${status.textContent} ${hint.textContent}`; // the outcome, and where to look or how to go on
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
    box.innerHTML = `${scanSummaryHtml(r)}<div><button type="button" class="btn small" id="scanList">See all ${r.scans.length.toLocaleString("en")} scans</button></div><div class="scan-only"></div>`;
    box.querySelector("#scanList").addEventListener("click", () => openScansWindow(r));
    offer();
  }, (err) => { box.innerHTML = `<div class="import-warning">The scans can't be read: ${escapeHtml(err.message)}</div>`; });

  // Objects the import named after the scans' number upload by themselves; otherwise the user says where they go.
  const upload = async (experiment) => {
    try {
      const r = await reading, objects = await scanTargets(experiment);
      const targets = new Map(r.groups.map((g) => [g, r.reader.suggestTarget(g, objects)]));
      const go = (chosen) => sendScans({ section, experiment, archives, read: r, targets: chosen, objects });
      if (![...targets.values()].every(Boolean)) { pickScanTargets(box, r, objects, go); return null; }
      document.getElementById("importFooter")?.replaceChildren(section); // where the import's bar was
      return await go(targets);
    } catch (err) {
      box.insertAdjacentHTML("beforeend", `<div class="import-warning">The scans were not uploaded: ${escapeHtml(err.message)}</div>`);
      return `The scans were not uploaded: ${err.message}`;
    }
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
const SCAN_BACKGROUNDS = [["page", "Page"], ["black", "Black"], ["white", "White"]];
// onView: told after the person turned, moved or zoomed it (Compare in 3D turns the others with it).
function scanViewer(canvas, { onView = null } = {}) {
  const gl = canvas.getContext("webgl");
  if (!gl) return null;
  const shader = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); return s; };
  const prog = gl.createProgram();
  gl.attachShader(prog, shader(gl.VERTEX_SHADER, `attribute vec3 pos; attribute vec4 col; uniform float yaw, pitch, zoom, radius, aspect, ndvi, size, panx, pany; varying vec3 v;
    void main() {
      float a = cos(yaw), b = sin(yaw), e = cos(pitch), f = sin(pitch);
      vec3 q = vec3(a * pos.x - b * pos.y, b * pos.x + a * pos.y, pos.z);
      vec3 r = vec3(q.x, f * q.y + e * q.z, -e * q.y + f * q.z) / radius;
      float w = 2.6 - r.z; // the camera never moves: zoom magnifies the picture, so no point ends up behind it
      gl_Position = vec4(r.x * 2.0 / aspect * zoom + panx * w, r.y * 2.0 * zoom + pany * w, -r.z * w * 0.4, w);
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
  gl.clearColor(0, 0, 0, 0); // the background is the CSS of the box behind
  let data = null, held = null, points = 0, radius = 1, yaw = 0, pitch = 0.6, zoom = 1, panx = 0, pany = 0, ndvi = 0, queued = false;
  const set = (name, value) => gl.uniform1f(gl.getUniformLocation(prog, name), value);
  const draw = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      canvas.width = canvas.clientWidth * devicePixelRatio; canvas.height = canvas.clientHeight * devicePixelRatio;
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      // Dots grow with the picture, so a surface is as solid at any zoom.
      for (const [k, v] of Object.entries({ yaw, pitch, zoom, radius, ndvi, panx, pany, aspect: canvas.width / canvas.height || 1, size: Math.max(1.5 * devicePixelRatio, (zoom * canvas.height) / 900) })) set(k, v);
      gl.drawArrays(gl.POINTS, 0, points);
    });
  };
  new ResizeObserver(() => draw()).observe(canvas); // full screen, or a resized window
  const camera = () => ({ yaw, pitch, zoom, radius, panx, pany, aspect: canvas.clientWidth / canvas.clientHeight || 1 });
  const cursor = (e) => [(e.offsetX / canvas.clientWidth) * 2 - 1, 1 - (e.offsetY / canvas.clientHeight) * 2];
  const mark = canvas.parentElement.querySelector(".scan-held"); // rings the point being held
  const letGo = () => { held = null; mark.hidden = true; };
  let from = [0, 0]; // where the pointer last was: a right-drag moves the picture by exactly as much
  canvas.addEventListener("contextmenu", (e) => e.preventDefault()); // the right button moves the picture
  canvas.addEventListener("pointerdown", (e) => {
    canvas.setPointerCapture(e.pointerId);
    from = [e.clientX, e.clientY];
    held = e.button === 0 && data && pickPoint(data, camera(), cursor(e), canvas.clientWidth, canvas.clientHeight);
    if (!held) return;
    const [x, y] = onScreen(held, camera());
    mark.style.left = `${(x + 1) * 50}%`; mark.style.top = `${(1 - y) * 50}%`; mark.hidden = false;
  });
  canvas.addEventListener("pointerup", letGo);
  canvas.addEventListener("pointercancel", letGo);
  canvas.addEventListener("pointermove", (e) => {
    if (!e.buttons) return;
    const [dx, dy] = [e.clientX - from[0], e.clientY - from[1]];
    from = [e.clientX, e.clientY];
    if (e.buttons & 2) { panx += (dx * 2) / canvas.clientWidth; pany -= (dy * 2) / canvas.clientHeight; draw(); onView?.(); return; }
    const before = held && onScreen(held, camera());
    yaw += e.movementX * 0.008; pitch = Math.max(0, Math.min(Math.PI / 2, pitch + e.movementY * 0.008));
    if (held) { // turn around the held point: move the picture back by as much as the turn moved it
      const after = onScreen(held, camera());
      panx += before[0] - after[0]; pany += before[1] - after[1];
    }
    draw();
    onView?.();
  });
  const how = canvas.parentElement.querySelector(".scan-how");
  let told;
  canvas.addEventListener("wheel", (e) => {
    // The wheel scrolls the page; Ctrl (or a touchpad pinch) zooms. Full screen has no page to scroll, so there it zooms.
    if (!e.ctrlKey && !document.fullscreenElement) { how.hidden = false; clearTimeout(told); told = setTimeout(() => { how.hidden = true; }, 1500); return; }
    how.hidden = true;
    e.preventDefault();
    mark.hidden = true;
    const was = zoom;
    zoom = Math.max(0.3, Math.min(40, zoom * (e.deltaY > 0 ? 1 / 1.15 : 1.15)));
    const [x, y] = cursor(e);
    panx = zoomAbout(panx, x, zoom / was);
    pany = zoomAbout(pany, y, zoom / was);
    draw();
    onView?.();
  }, { passive: false });
  canvas.addEventListener("dblclick", () => { yaw = 0; pitch = 0.6; zoom = 1; panx = pany = 0; draw(); onView?.(); }); // back to the whole plant
  canvas.scanView = camera; // what it looks from (tests read it)
  return {
    view: () => ({ yaw, pitch, zoom, panx, pany }),
    lookFrom(v) { ({ yaw, pitch, zoom, panx, pany } = v); draw(); },
    show(bytes, fixedRadius = null) { // a timelapse passes one scale for all its dates
      data = bytes;
      gl.bufferData(gl.ARRAY_BUFFER, bytes, gl.STATIC_DRAW);
      points = bytes.length / 16;
      const f = new DataView(bytes.buffer, bytes.byteOffset);
      radius = 1;
      if (fixedRadius) radius = fixedRadius;
      else for (let i = 0; i < points; i++) radius = Math.max(radius, Math.hypot(f.getFloat32(i * 16, true), f.getFloat32(i * 16 + 4, true), f.getFloat32(i * 16 + 8, true)));
      draw();
    },
    colourByNdvi(on) { ndvi = on ? 1 : 0; draw(); },
  };
}

// A scientific object's scans, inside the box of the experiment they belong to. Nothing is shown where it has none.
async function loadScans(item) {
  const at = els.detailBody.querySelector("[data-scan-exp]");
  if (!at) return;
  let scans;
  try { scans = (await scanJson(`api/scans?object=${encodeURIComponent(item.id)}&experiment=${encodeURIComponent(at.dataset.scanExp)}`)).scans; }
  catch { return; } // the page is whole without them
  if (!at.isConnected || currentDetailId() !== item.id) return;
  if (!scans.length) { at.remove(); return; }
  at.id = "scanBox";
  const dates = scans.map((s) => new Date(s.date));
  const day = (d) => d.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
  const time = (d) => d.toLocaleTimeString("en-GB", { timeStyle: "short" });
  // Two scans on one day are told apart by their time.
  const names = dates.map((d) => (dates.filter((x) => day(x) === day(d)).length > 1 ? `${day(d)} ${time(d)}` : day(d)));
  const viewable = scans.some((s) => s.view);
  at.innerHTML = `<div class="rel-label">3D scans · pick a date</div>
    <div class="scan-days">${scans.map((s, i) => `<button type="button" class="btn small scan-day" data-scan="${i}" aria-pressed="false">${escapeHtml(names[i])}</button>`).join("")}</div>
    <p class="page-note scan-label"></p>
    <div class="scan-when"><a class="btn small scan-download" download>Download the original</a>
      ${viewable ? `<label><input type="checkbox" class="scan-ndvi"> Colour by NDVI</label> <span class="tip" tabindex="0" title="Drag to rotate (grab a point to turn around it)&#10;Right-drag to move&#10;Ctrl + scroll to zoom (plain scroll in full screen)&#10;Double-click to reset" aria-label="Drag to rotate (grab a point to turn around it)&#10;Right-drag to move&#10;Ctrl + scroll to zoom (plain scroll in full screen)&#10;Double-click to reset">?</span>` : ""}</div>
    ${viewable ? `<div class="scan-stage"><canvas class="scan-canvas" aria-label="3D view of the scan: drag to rotate, right-drag to move, Ctrl and scroll to zoom, double-click to reset"></canvas><span class="scan-held" hidden></span><span class="scan-how" hidden>Ctrl + scroll to zoom</span>
      <div class="scan-tools">${SCAN_BACKGROUNDS.map(([id, name]) => `<button type="button" class="scan-bg" data-bg="${id}" title="${name} background" aria-label="${name} background"></button>`).join("")}<button type="button" class="scan-full" aria-label="Full screen" title="Full screen"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5"/></svg></button></div></div>` : `<p class="page-note">The 3D views are on its plants.</p>`}`;
  const q = (s) => at.querySelector(s);
  const viewer = viewable ? scanViewer(q(".scan-canvas")) : null;
  const wanted = scans.findIndex((s) => s.scan === scanWanted);
  scanWanted = null;
  let shown = 0, current = wanted >= 0 ? wanted : scans.length - 1;
  const when = () => dates[current].toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });
  const show = async () => {
    const mine = ++shown, s = scans[current];
    at.querySelectorAll(".scan-day").forEach((b) => b.setAttribute("aria-pressed", String(Number(b.dataset.scan) === current)));
    q(".scan-label").textContent = when();
    const link = q(".scan-download");
    link.hidden = !s.original;
    if (s.original) link.href = `api/scans/content?id=${encodeURIComponent(s.original)}`;
    if (!viewer || !s.view) return;
    q(".scan-label").textContent = `${when()} · loading…`;
    const res = await fetch(`api/scans/content?id=${encodeURIComponent(s.view)}`);
    const bytes = res.ok ? new Uint8Array(await res.arrayBuffer()) : null;
    if (mine !== shown || !at.isConnected) return;
    q(".scan-label").textContent = bytes ? `${when()} · ${(bytes.length / 16).toLocaleString("en")} points` : `${when()} · couldn't be loaded`;
    if (bytes) viewer.show(bytes);
  };
  q(".scan-days").addEventListener("click", (e) => {
    const b = e.target.closest(".scan-day");
    if (b) { current = Number(b.dataset.scan); show(); }
  });
  q(".scan-ndvi")?.addEventListener("change", (e) => viewer?.colourByNdvi(e.target.checked));
  const background = (bg) => {
    at.dataset.background = bg;
    at.querySelectorAll(".scan-bg").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.bg === bg)));
  };
  background(localStorage.getItem("scanBackground") ?? "page");
  at.querySelectorAll(".scan-bg").forEach((b) => b.addEventListener("click", () => { localStorage.setItem("scanBackground", b.dataset.bg); background(b.dataset.bg); }));
  q(".scan-full")?.addEventListener("click", () => (document.fullscreenElement ? document.exitFullscreen() : at.requestFullscreen()));
  at.onfullscreenchange = () => {
    const full = q(".scan-full"), name = document.fullscreenElement === at ? "Exit full screen" : "Full screen";
    if (full) { full.title = name; full.setAttribute("aria-label", name); }
  };
  show();
}

// An experiment's 3D scans on its own page: the same grid as Browse.
function loadExperimentScans(item) {
  const at = els.detailBody.querySelector("[data-exp-scans]");
  if (at) loadScanGrid(at, item.id, item);
}

// A scientific object's photos, inside the box of the experiment they belong to.
async function loadPhotos(item) {
  const at = els.detailBody.querySelector("[data-photo-exp]");
  if (!at) return;
  let photos;
  try { photos = (await scanJson(`api/photos?object=${encodeURIComponent(item.id)}&experiment=${encodeURIComponent(at.dataset.photoExp)}`)).photos; }
  catch { return; } // the page is whole without them
  if (!at.isConnected || currentDetailId() !== item.id) return;
  if (!photos.length) { at.remove(); return; }
  at.innerHTML = `<div class="rel-label">Photos · ${photos.length}</div><div class="scan-thumbs">${photos.map((p) => {
    const src = `api/scans/content?id=${encodeURIComponent(p.id)}`, name = p.view ? `${p.view} · ${p.name}` : p.name;
    return `<figure><a href="${src}" target="_blank" rel="noopener"><img src="${src}" alt="${escapeHtml(name)}" loading="lazy"></a><figcaption>${escapeHtml(name)}</figcaption></figure>`;
  }).join("")}</div>`;
}

// One image over the whole screen; Escape or Close goes back.
function viewImageFullscreen(src, caption) {
  const host = document.createElement("div");
  host.className = "photo-fs";
  host.innerHTML = `<img alt=""><span class="photo-cap"></span><button type="button" class="btn photo-close">Close</button>`;
  host.querySelector("img").src = src;
  host.querySelector(".photo-cap").textContent = caption;
  document.body.appendChild(host);
  const close = () => { document.removeEventListener("keydown", onKey, true); document.removeEventListener("fullscreenchange", onFull); host.remove(); if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); };
  const onKey = (ev) => { if (ev.key === "Escape") { ev.preventDefault(); ev.stopPropagation(); close(); } };
  const onFull = () => { if (!document.fullscreenElement) close(); };
  document.addEventListener("keydown", onKey, true);
  host.querySelector(".photo-close").addEventListener("click", close);
  host.requestFullscreen().then(() => document.addEventListener("fullscreenchange", onFull)).catch(() => {});
}

// The files PHIS holds on an object (in the experiment its box is for) or in an experiment that the 3D scans and photos do
// not show: uploaded in PHIS itself or by another tool. Images are shown; the rest download as they are. Nothing where there are none.
async function loadOtherFiles(item) {
  const onObject = item.type === "scientific_object";
  const at = els.detailBody.querySelector(onObject ? "[data-files-exp]" : "[data-exp-files]");
  if (!at) return;
  const experiment = onObject ? at.dataset.filesExp : item.id;
  let files;
  try { files = (await scanJson(`api/files?${new URLSearchParams({ experiment, ...(onObject ? { target: item.id } : {}) })}`)).files; }
  catch { return; } // the page is whole without them
  if (!at.isConnected || currentDetailId() !== item.id) return;
  if (!files.length) { at.remove(); return; }
  const when = (d) => new Date(d).toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }).replace(",", "");
  const src = (f) => `api/scans/content?id=${encodeURIComponent(f.id)}`;
  const row = (f, i) => `<div class="scan-row" data-find="${escapeHtml(`${f.name} ${f.targetName}`.toLowerCase())}">
    <button type="button" class="scan-open" data-i="${i}" title="Open this file's page">${f.image ? `<img class="file-thumb" src="${src(f)}" alt="" loading="lazy">` : ""}${escapeHtml(f.name)} <small>${!onObject && f.targetName ? `on ${escapeHtml(f.targetName)} · ` : ""}${escapeHtml(when(f.date))}</small></button>
    ${f.image ? `<button type="button" class="btn ghost small" data-view="${i}">View</button>` : `<a class="btn ghost small" href="${src(f)}" download>Download</a>`}</div>`;
  at.innerHTML = `<div class="rel-label">Other files in PHIS · ${files.length} <span class="tip" tabindex="0" title="Files PHIS holds here that the portal did not make: uploaded in PHIS itself or by another tool. Images are shown; everything else downloads as it is." aria-label="Files PHIS holds here that the portal did not make.">?</span></div>`
    + (files.length > 6 ? `<div class="box-tools"><input type="search" class="files-find" placeholder="Find among ${files.length} files…" aria-label="Find a file"><span class="box-count">${files.length} of ${files.length}</span></div>` : "")
    + files.map(row).join("");
  at.querySelectorAll(".scan-open").forEach((b) => b.addEventListener("click", () => openFromPhis("data_file", files[b.dataset.i].id).catch(() => showToast("That file could not be opened.", 6000))));
  at.querySelectorAll("[data-view]").forEach((b) => b.addEventListener("click", () => { const f = files[b.dataset.view]; viewImageFullscreen(src(f), f.name); }));
  at.querySelector(".files-find")?.addEventListener("input", (ev) => {
    const q = ev.target.value.trim().toLowerCase();
    let shown = 0;
    at.querySelectorAll(".scan-row").forEach((r) => { r.hidden = !!q && !r.dataset.find.includes(q); if (!r.hidden) shown++; });
    at.querySelector(".box-count").textContent = `${shown} of ${files.length}`;
  });
}

// An experiment's 3D scans as a grid of pictures: scan days down (newest first), the scanned objects (blocks) across, so a
// growing number of days scrolls down, not sideways.
// A cell holds each plant's top-down picture of that scan; a picture opens that plant on that scan. On the experiment's own
// page (owner given) the box goes when there are no scans. Removing scans is left to the selection (roadmap).
let scanWanted = null; // the scan the next plant page opens on (loadScans)
const fetchView = async (id) => {
  const res = await fetch(`api/scans/content?id=${encodeURIComponent(id)}`);
  if (!res.ok) throw new Error(`PHIS answered ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
};
// One plant's scans that have a 3D copy, oldest first, for a timelapse opened on the one clicked.
function plantSeries(scans, plant, scan, experiment) {
  const shots = scans.flatMap((s) => s.tops.filter((t) => t.plant === plant && t.view).map((t) => ({ s, t }))).sort((a, b) => a.s.date.localeCompare(b.s.date));
  return {
    views: shots.map((x) => x.t.view),
    captions: shots.map((x) => `${x.t.name} · ${new Date(x.s.date).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })}`),
    at: Math.max(0, shots.findIndex((x) => x.s.scan === scan)),
    days: shots.map((x) => new Date(x.s.date).toLocaleDateString("sv-SE")), // for the plant's measured values that day
    values: experiment ? { experiment, plant } : null,
  };
}
// Pictures load in reading order, six at a time, so the top rows are there first (lazy loading picks its own order).
function loadPicturesInOrder(root) {
  const imgs = [...root.querySelectorAll("img[data-src]")];
  let i = 0;
  const next = () => {
    while (i < imgs.length && !imgs[i].isConnected) i++; // redrawn: this queue is done
    if (i >= imgs.length) return;
    const img = imgs[i++];
    img.onload = img.onerror = next;
    img.src = img.dataset.src;
  };
  for (let k = 0; k < 6; k++) next();
}
// An object of the grid (a plant or a block) as the selection holds it: under the id the experiment's structure uses when
// it is open (charts and Show growth match by it), else the grid's own.
function scanObjectItem(exp, id, name) {
  const st = NODE_DETAIL[exp]?.structure;
  const o = st && allObjects(st).find((x) => sameId(x.id, id));
  return { id: o?.id ?? id, type: "scientific_object", label: o?.label ?? name };
}
// A grid picture as the selection holds it: that one scan of the plant (its picture's file), knowing its plant (Show growth).
function scanPicItem(el) {
  const plant = scanObjectItem(el.dataset.exp, el.dataset.plant, el.dataset.name);
  return { id: el.dataset.file, type: "data_file", label: el.dataset.label, plant: plant.id, plantName: plant.label, scan: el.dataset.scan, view: el.dataset.view || null, exp: el.dataset.exp };
}
// How the grid is ordered, remembered in this browser: days newest or oldest first; objects by name or by a factor's level.
const SCAN_SORT_KEY = "ge.scanSort";
const scanSort = () => { try { return { days: "newest", objects: "name", ...JSON.parse(localStorage.getItem(SCAN_SORT_KEY) ?? "{}") }; } catch { return { days: "newest", objects: "name" }; } };
const saveScanSort = (change) => { try { localStorage.setItem(SCAN_SORT_KEY, JSON.stringify({ ...scanSort(), ...change })); } catch { /* not remembered, still applied */ } };
async function loadScanGrid(at, experiment, owner = null) {
  if (!at) return;
  let scans;
  try { scans = (await scanJson(`api/scans/grid?experiment=${encodeURIComponent(experiment)}`)).scans; }
  catch { return; } // the page is whole without them
  if (!at.isConnected || (owner && currentDetailId() !== owner.id)) return;
  if (!scans.length) { if (owner) at.remove(); return; }
  at.nextElementSibling?.classList.contains("detail-empty") && at.nextElementSibling.remove();
  const dayOf = (s) => new Date(s.date).toLocaleDateString("sv-SE"); // YYYY-MM-DD, local
  const allDays = [...new Set(scans.map(dayOf))].sort();
  const manyYears = new Set(allDays.map((d) => d.slice(0, 4))).size > 1;
  // day and month, with the year small under it when the scans span years: the column stays narrow
  const dayName = (d) => new Date(d + "T12:00").toLocaleDateString("en-GB", { day: "numeric", month: "short" }) + (manyYears ? `<small>${d.slice(0, 4)}</small>` : "");
  const factors = [...new Set(scans.flatMap((s) => Object.keys(s.levels ?? {})))].sort();
  const natural = (a, b) => a.localeCompare(b, "en", { numeric: true });
  // each block's plants in name order, one place each on every date (a gap where one wasn't scanned)
  const slotsOf = new Map();
  for (const s of scans) { const m = slotsOf.get(s.scanned) ?? slotsOf.set(s.scanned, new Map()).get(s.scanned); for (const t of s.tops) m.set(t.plant, t.name); }
  for (const [k, m] of slotsOf) slotsOf.set(k, [...m].sort((a, b) => natural(a[1], b[1])));
  const n = Math.max(1, ...[...slotsOf.values()].map((x) => x.length));
  const short = (name) => name.split("-").pop() || name; // B1-C3 under Block 1: C3
  const cell = (s) => `<div class="scan-cell"><div class="scan-pics">${slotsOf.get(s.scanned).map(([plant, name]) => {
      const ti = s.tops.findIndex((t) => t.plant === plant), t = s.tops[ti];
      if (!t) return `<span class="scan-gap" title="${escapeHtml(name)} wasn't scanned then"></span>`;
      const label = `${t.name} · ${new Date(s.date).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })}`;
      return `<button type="button" class="scan-pic" data-i="${scans.indexOf(s)}" data-t="${ti}" data-plant="${escapeHtml(t.plant)}" data-block="${escapeHtml(s.scanned)}" data-file="${escapeHtml(t.id)}" data-scan="${escapeHtml(s.scan)}" data-view="${escapeHtml(t.view ?? "")}" data-name="${escapeHtml(t.name)}" data-label="${escapeHtml(label)}" data-exp="${escapeHtml(experiment)}" title="${escapeHtml(label)}: open its 3D view (Ctrl+click to pick this picture)"><img alt="${escapeHtml(t.name)}" data-src="api/scans/content?id=${encodeURIComponent(t.id)}"></button>`;
    }).join("")}</div>
    <small>${new Date(s.date).toLocaleTimeString("en-GB", { timeStyle: "short" })} · ${s.tops.length} ${s.tops.length === 1 ? "plant" : "plants"}</small></div>`;
  const head = (b) => `<th><button type="button" class="scan-blk" data-block="${escapeHtml(b.scanned)}" title="${escapeHtml(b.name)}: open it (Ctrl+click to pick the whole block)">${escapeHtml(b.name)}</button>${level(b) ? `<br><small>${escapeHtml(level(b))}</small>` : ""}
    <div class="scan-plants">${slotsOf.get(b.scanned).map(([plant, name]) => `<button type="button" class="scan-plant" data-plant="${escapeHtml(plant)}" data-name="${escapeHtml(name)}" title="${escapeHtml(name)}: open it (Ctrl+click to pick it on every date)">${escapeHtml(short(name))}</button>`).join("")}</div></th>`;
  let level = () => "";
  const picked = (id) => [...selection.keys()].some((k) => sameId(k, id));
  const mark = () => {
    at.querySelectorAll(".scan-pic").forEach((b) => b.classList.toggle("on", picked(b.dataset.file) || picked(b.dataset.plant) || picked(b.dataset.block)));
    at.querySelectorAll(".scan-plant").forEach((b) => b.classList.toggle("on", picked(b.dataset.plant)));
    at.querySelectorAll(".scan-blk").forEach((b) => b.classList.toggle("on", picked(b.dataset.block)));
  };
  const draw = () => {
    const sort = scanSort(), by = factors.includes(sort.objects) ? sort.objects : null;
    const days = sort.days === "oldest" ? allDays : [...allDays].reverse();
    level = (s) => (by && s.levels?.[by]) || "";
    // by a factor: its level, then the name; an object with no level goes last
    const blocks = [...new Map(scans.map((s) => [s.scanned, s])).values()]
      .sort((a, b) => (by ? (!level(a) - !level(b)) || natural(level(a), level(b)) : 0) || natural(a.name, b.name));
    at.innerHTML = `<div class="rel-label">3D scans · ${scans.length} ${scans.length === 1 ? "scan" : "scans"} of ${blocks.length} ${blocks.length === 1 ? "object" : "objects"} on ${days.length} ${days.length === 1 ? "day" : "days"}</div>
      <div class="scan-sort"><label>Days <select data-sort="days"><option value="newest">newest first</option><option value="oldest"${sort.days === "oldest" ? " selected" : ""}>oldest first</option></select></label>
        <label>Objects <select data-sort="objects"><option value="name">by name</option>${factors.map((f) => `<option value="${escapeHtml(f)}"${f === by ? " selected" : ""}>by ${escapeHtml(f)}</option>`).join("")}</select></label></div>
      <p class="page-note">Click a picture to see that scan in 3D, full screen. Ctrl+click picks a picture (that scan), a plant's label (it on every date) or a block's name (all of it); a box picks pictures.</p>
      <div class="scan-grid-wrap"><table class="scan-grid"><thead><tr><th></th>${blocks.map(head).join("")}</tr></thead>
      <tbody>${days.map((d) => `<tr><th>${dayName(d)}</th>${blocks.map((b) => {
        const here = scans.filter((s) => s.scanned === b.scanned && dayOf(s) === d);
        return here.length ? `<td>${here.map(cell).join("")}</td>` : `<td class="scan-miss">not scanned</td>`;
      }).join("")}</tr>`).join("")}</tbody></table></div>`;
    at.style.setProperty("--cols", String(blocks.length));
    at.style.setProperty("--n", String(n));
    at.classList.add("scan-host");
    at.scanData = { experiment, scans, reload: () => loadScanGrid(at, experiment, owner) }; // what the selection's scan actions work on (scanPicks)
    at.scanMark = mark; // the page marks picks in place (renderDetailAfterPick)
    mark();
    loadPicturesInOrder(at);
    at.querySelectorAll("select[data-sort]").forEach((sel) => sel.addEventListener("change", () => { saveScanSort({ [sel.dataset.sort]: sel.value }); draw(); }));
  };
  draw();
  at.onclick = (e) => {
    const pick = e.ctrlKey || e.metaKey || e.shiftKey; // as a Ctrl+click does everywhere; a plain click opens
    const toggle = (item) => {
      const had = [...selection.keys()].find((k) => sameId(k, item.id));
      if (had) selection.delete(had); else selection.set(item.id, item);
      mark(); renderSelectionList(); renderActionbar();
    };
    const open = (id) => openFromPhis("scientific_object", id).catch(() => showToast("That could not be opened.", 6000));
    const plantEl = e.target.closest(".scan-plant"), blockEl = e.target.closest(".scan-blk");
    if (plantEl) return pick ? toggle(scanObjectItem(experiment, plantEl.dataset.plant, plantEl.dataset.name)) : open(plantEl.dataset.plant);
    if (blockEl) {
      if (!pick) return open(blockEl.dataset.block);
      const b = scans.find((s) => s.scanned === blockEl.dataset.block);
      return toggle({ ...scanObjectItem(experiment, b.scanned, b.name), plants: slotsOf.get(b.scanned).map(([id, name]) => scanObjectItem(experiment, id, name)) });
    }
    const pic = e.target.closest(".scan-pic");
    if (!pic) return;
    if (pick) return toggle(scanPicItem(pic));
    const s = scans[pic.dataset.i], t = s.tops[pic.dataset.t];
    const plantPage = () => { scanWanted = s.scan; openFromPhis("scientific_object", t.plant).catch(() => showToast("That plant could not be opened.", 6000)); };
    if (!t.view) return plantPage(); // no 3D copy of it: its page says why
    // A plain click shows just this scan; the plant's timelapse (a slider over all its dates) is Show growth's.
    fullscreenScan(() => fetchView(t.view), { caption: `${t.name} · ${new Date(s.date).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })}`, button: ["Plant page", plantPage] });
  };
}

// The scans the selection stands for on the page's scan grid: a picked picture its scan (that plant), a picked plant every
// scan of it, a picked block every scan of it (all plants: plants null). Oldest first. Null when there is no grid or no pick.
function scanPicks() {
  const d = document.querySelector("#detailBody .scan-host")?.scanData;
  if (!d) return null;
  const by = new Map(); // a scan -> the picked plants' ids, or null for all
  const add = (s, plant) => {
    if (by.get(s) === null) return;
    if (plant === null) by.set(s, null); else by.set(s, new Set([...(by.get(s) ?? []), plant]));
  };
  for (const v of selection.values()) {
    if (v.type === "data_file" && v.scan) {
      for (const s of d.scans) { const t = s.scan === v.scan && s.tops.find((x) => sameId(x.plant, v.plant)); if (t) add(s, t.plant); }
    } else if (v.type === "scientific_object") {
      for (const s of d.scans) {
        if (sameId(s.scanned, v.id)) add(s, null);
        else { const t = s.tops.find((x) => sameId(x.plant, v.id)); if (t) add(s, t.plant); }
      }
    }
  }
  if (!by.size) return null;
  const picked = d.scans.filter((s) => by.has(s)).map((s) => ({ scan: s.scan, scanned: s.scanned, plants: by.get(s) && [...by.get(s)], s }));
  return { experiment: d.experiment, scans: d.scans, picked };
}

// Picked files that aren't a scan's picture (rows of a file list): Download takes them as they are.
const filePicks = () => [...selection.values()].filter((v) => v.type === "data_file" && !v.scan);

// Download: one zip of the picked scans, streamed by the portal to the browser's downloads. Many scans: asked first (PHIS
// gives no sizes; an original is often tens of MB). The portal stops at its cap and lists the rest in the zip.
async function downloadScans() {
  const p = scanPicks(), files = filePicks().map((v) => v.id);
  if (!p && !files.length) return;
  const n = p?.picked.length ?? 0;
  if (n > 20 && !(await confirmDialog(`Download ${n} scans?`, [`Each scan's original is the scanner's own file, often tens of MB: ${n} scans can come to several GB.`, "The zip stops at 3.5 GB; whatever is left is listed in it, for a second download."], "Download"))) return;
  try {
    const { id } = await scanJson("api/scans/zip", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ experiment: p?.experiment ?? "", scans: (p?.picked ?? []).map(({ scan, scanned, plants }) => ({ scan, scanned, plants })), files }) });
    const a = document.createElement("a");
    a.href = `api/scans/zip/${encodeURIComponent(id)}`; a.download = "";
    document.body.appendChild(a); a.click(); a.remove();
    showToast("Downloading: your browser shows its progress.", 6000);
  } catch (err) { showToast(`The download couldn't start: ${err.message}`, 8000); }
}

// Compare in 3D: 2 to 4 picked pictures' 3D copies side by side, full screen, on one scale (so sizes compare; one
// plant on several dates is lined up as in its timelapse), turning, moving and zooming together.
function scanShots(p) {
  return p.picked.flatMap(({ s, plants }) => s.tops.filter((t) => t.view && (!plants || plants.some((x) => sameId(x, t.plant)))).map((t) => ({ s, t })));
}
async function compareScans() {
  const p = scanPicks(), shots = p ? scanShots(p) : [];
  if (shots.length < 2 || shots.length > 4) return;
  const host = document.createElement("div");
  host.className = "scan-fs scan-compare";
  host.dataset.background = localStorage.getItem("scanBackground") ?? "page";
  host.style.setProperty("--n", String(shots.length));
  const when = (s) => new Date(s.date).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
  host.innerHTML = `<div class="scan-compare-grid">${shots.map(() => `<div class="scan-stage"><canvas class="scan-canvas" aria-label="3D view: drag to rotate (all turn together), right-drag to move, scroll to zoom, double-click to reset"></canvas><span class="scan-held" hidden></span><span class="scan-how" hidden>Ctrl + scroll to zoom</span><span class="scan-fs-cap"></span></div>`).join("")}</div>
    <p class="scan-fs-note">Reading the scans…</p>
    <div class="scan-tools"><label class="scan-fs-ndvi"><input type="checkbox"> Colour by NDVI</label>${SCAN_BACKGROUNDS.map(([id, name]) => `<button type="button" class="scan-bg" data-bg="${id}" title="${name} background" aria-label="${name} background"></button>`).join("")}<button type="button" class="btn small scan-fs-close">Close</button></div>`;
  document.body.appendChild(host);
  const note = host.querySelector(".scan-fs-note");
  const close = () => { document.removeEventListener("keydown", onKey); document.removeEventListener("fullscreenchange", onFull); host.remove(); if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); };
  const onKey = (e) => { if (e.key === "Escape") close(); };
  const onFull = () => { if (!document.fullscreenElement) close(); };
  document.addEventListener("keydown", onKey);
  host.querySelector(".scan-fs-close").addEventListener("click", close);
  host.querySelectorAll(".scan-bg").forEach((b) => {
    b.setAttribute("aria-pressed", String(b.dataset.bg === host.dataset.background));
    b.addEventListener("click", () => { localStorage.setItem("scanBackground", b.dataset.bg); host.dataset.background = b.dataset.bg; host.querySelectorAll(".scan-bg").forEach((x) => x.setAttribute("aria-pressed", String(x === b))); });
  });
  try { await host.requestFullscreen(); document.addEventListener("fullscreenchange", onFull); } catch {}
  const viewers = [];
  const follow = (from) => () => { const v = from.view(); viewers.forEach((o) => o !== from && o.lookFrom(v)); };
  for (const canvas of host.querySelectorAll(".scan-canvas")) {
    const v = scanViewer(canvas, { onView: () => follow(v)() });
    if (!v) { note.textContent = "This browser can't draw 3D."; return; }
    viewers.push(v);
  }
  host.querySelector(".scan-fs-ndvi input").addEventListener("change", (e) => viewers.forEach((v) => v.colourByNdvi(e.target.checked)));
  try {
    let read = 0;
    const views = await Promise.all(shots.map(async ({ t }) => { const b = await fetchView(t.view); note.textContent = `Reading the scans… ${++read} of ${shots.length}`; return b; }));
    if (!host.isConnected) return;
    const onePlant = shots.every(({ t }) => t.plant === shots[0].t.plant);
    const far = (b) => { const f = new DataView(b.buffer, b.byteOffset, b.byteLength); let r = 1; for (let i = 0; i < b.length / 16; i++) r = Math.max(r, Math.hypot(f.getFloat32(i * 16, true), f.getFloat32(i * 16 + 4, true), f.getFloat32(i * 16 + 8, true))); return r; };
    const order = shots.map((x, i) => i).sort((a, b) => shots[a].s.date.localeCompare(shots[b].s.date));
    let frames = views, radius;
    if (onePlant) { const al = alignSeries(order.map((i) => views[i])); frames = []; order.forEach((i, k) => { frames[i] = al.frames[k]; }); radius = al.radius; }
    else radius = Math.max(...views.map(far));
    viewers.forEach((v, i) => v.show(frames[i], radius));
    host.querySelectorAll(".scan-fs-cap").forEach((c, i) => { c.textContent = `${shots[i].t.name} · ${when(shots[i].s)} · ${(frames[i].length / 16).toLocaleString("en")} points`; });
    note.hidden = true;
  } catch (err) { note.textContent = `The scans can't be shown: ${err.message}`; }
}

// Remove scans: the strictest confirm. It lists every scan and plant that goes; Remove unlocks only once the number of
// scans is typed. A scan whose plants are all picked goes whole (the scanner's file too); otherwise only the picked plants'
// copies go and the scan stays. PHIS cannot bring them back.
async function removeScans() {
  const p = scanPicks();
  if (!p) return;
  const d = document.querySelector("#detailBody .scan-host")?.scanData;
  const when = (s) => new Date(s.date).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
  const jobs = p.picked.map(({ s, plants }) => {
    const whole = !plants || s.tops.every((t) => plants.some((x) => sameId(x, t.plant)));
    const names = s.tops.filter((t) => whole || plants.some((x) => sameId(x, t.plant))).map((t) => t.name);
    return { s, plants: whole ? null : plants, text: whole ? `${s.name} · ${when(s)}: the whole scan (the scanner's file and the pictures of ${names.join(", ")})` : `${s.name} · ${when(s)}: the pictures of ${names.join(", ")} (the scanner's file and the other plants stay)` };
  });
  const n = jobs.length;
  const dlg = document.createElement("dialog");
  dlg.className = "create-dialog scan-remove";
  dlg.innerHTML = `<form method="dialog">
    <div class="ranking-header">Remove ${n} ${n === 1 ? "scan" : "scans"} from PHIS?</div>
    <p class="page-note">This deletes the files below from PHIS for good: PHIS cannot bring them back.</p>
    <ul class="confirm-list">${jobs.map((j) => `<li>${escapeHtml(j.text)}</li>`).join("")}</ul>
    <label class="scan-remove-count">Type <b>${n}</b>, the number of scans, to go ahead: <input type="text" inputmode="numeric" autocomplete="off"></label>
    <div class="ranking-footer"><button class="btn ghost" value="cancel" autofocus>Cancel</button><button class="btn danger" value="ok" disabled>Remove</button></div>
  </form>`;
  dlg.addEventListener("click", (e) => e.stopPropagation());
  const input = dlg.querySelector("input"), go = dlg.querySelector('button[value="ok"]');
  input.addEventListener("input", () => { go.disabled = input.value.trim() !== String(n); });
  document.body.appendChild(dlg);
  dlg.showModal();
  const ok = await new Promise((r) => dlg.addEventListener("close", () => r(dlg.returnValue === "ok" && input.value.trim() === String(n))));
  dlg.remove();
  if (!ok) return;
  let done = 0;
  const failed = [];
  for (const j of jobs) {
    showToast(`Removing… ${done + 1} of ${n}`, 600000);
    try {
      const plants = j.plants ? `&plants=${encodeURIComponent(j.plants.join(","))}` : "";
      await scanJson(`api/scans?experiment=${encodeURIComponent(p.experiment)}&scanned=${encodeURIComponent(j.s.scanned)}&scan=${encodeURIComponent(j.s.scan)}${plants}`, { method: "DELETE" });
      done++;
    } catch (err) { failed.push(`${j.s.name} · ${when(j.s)}: ${err.message}`); }
  }
  showToast(failed.length ? `Removed ${done} of ${n}. Not removed: ${failed.join("; ")}` : `Removed ${n} ${n === 1 ? "scan" : "scans"}.`, failed.length ? 12000 : 5000);
  for (const [k, v] of [...selection]) if (v.type === "data_file" ? v.scan : v.type === "scientific_object") selection.delete(k); // what it stood for may be gone
  renderSelectionList(); renderActionbar();
  d?.reload();
}

// Show growth: the plants picked in an experiment (in the chart grid's groups), one row each, with their top-down picture on
// every day the experiment scanned them, oldest first, so growth reads left to right. A picture opens that scan in 3D.
async function openGrowthStrip(grid) {
  document.getElementById("growthStrip")?.remove();
  const dlg = document.createElement("dialog");
  dlg.className = "grid-dialog growth-dialog";
  dlg.id = "growthStrip";
  dlg.innerHTML = `<div class="growth-head"><b>Growth</b><span class="page-note">Reading the scans…</span><label class="growth-scale" title="Every picture drawn to one scale, so the plants' sizes compare; off, each fills its box"><input type="checkbox" checked> Same scale</label><button type="button" class="btn small growth-close">Close</button></div><div class="growth-body"></div>`;
  document.body.appendChild(dlg);
  dlg.addEventListener("close", () => dlg.remove());
  dlg.addEventListener("cancel", (e) => { if (dlg.querySelector(".scan-fs")) e.preventDefault(); }); // Escape closes the 3D view first
  dlg.querySelector(".growth-close").addEventListener("click", () => dlg.close());
  dlg.showModal();
  const note = dlg.querySelector(".page-note");
  let scans;
  try { scans = (await scanJson(`api/scans/grid?experiment=${encodeURIComponent(grid.experiment)}`)).scans; }
  catch (err) { note.textContent = `The scans couldn't be read: ${err.message}`; return; }
  if (!dlg.isConnected) return;
  // single plants picked on their own form one group, as their charts do
  const groups = grid.plan.rows.flatMap((r) => (r.kind === "plants" ? [{ title: "Plants", plants: r.charts.flatMap((c) => c.plantIds) }] : r.charts.map((c) => ({ title: c.title, plants: c.plantIds }))));
  const names = grid.st ? new Map(allObjects(grid.st).map((o) => [o.id, o.label])) : grid.names;
  const dayOf = (s) => new Date(s.date).toLocaleDateString("sv-SE");
  const shots = new Map(); // plant -> day -> the day's last shot
  // picked pictures alone: only their scans; a picked plant or block: every scan of it
  for (const s of [...scans].sort((a, b) => a.date.localeCompare(b.date))) for (const t of grid.onlyScans && !grid.onlyScans.has(s.scan) ? [] : s.tops) {
    const id = groups.flatMap((g) => g.plants).find((p) => sameId(p, t.plant));
    if (id) (shots.get(id) ?? shots.set(id, new Map()).get(id)).set(dayOf(s), { s, t });
  }
  const days = [...new Set([...shots.values()].flatMap((m) => [...m.keys()]))].sort();
  const plants = new Set(groups.flatMap((g) => g.plants));
  note.textContent = days.length ? `${plants.size} ${plants.size === 1 ? "plant" : "plants"} on ${days.length} scan ${days.length === 1 ? "day" : "days"} · click a picture to see it in 3D` : "No 3D scans of these plants in this experiment.";
  const manyYears = new Set(days.map((d) => d.slice(0, 4))).size > 1;
  const dayName = (d) => new Date(d + "T12:00").toLocaleDateString("en-GB", { day: "numeric", month: "short", ...(manyYears ? { year: "numeric" } : {}) });
  const picked = [];
  // a row per plant: its pictures oldest first, each with its date, wrapping onto as many lines as make them biggest (fit)
  dlg.querySelector(".growth-body").innerHTML = !days.length ? "" : groups.map((g) => `<div class="growth-group-title">${escapeHtml(g.title)}</div>
    ${g.plants.map((p) => `<div class="growth-row"><div class="growth-name">${escapeHtml(names.get(p) ?? p)}</div><div class="growth-cells">${days.map((d) => {
      const shot = shots.get(p)?.get(d);
      if (!shot) return `<div class="growth-cell"><span class="growth-miss">–</span><span class="growth-date">${dayName(d)}</span></div>`;
      picked.push({ ...shot, name: names.get(p) ?? shot.t.name });
      return `<div class="growth-cell"><button type="button" class="growth-pic" data-k="${picked.length - 1}" data-view="${escapeHtml(shot.t.view ?? "")}" title="${escapeHtml(shot.t.name)}, ${dayName(d)}: see it in 3D"><img alt="${escapeHtml(shot.t.name)}" data-src="api/scans/content?id=${encodeURIComponent(shot.t.id)}"></button><span class="growth-date">${dayName(d)}</span></div>`;
    }).join("")}</div></div>`).join("")}`).join("");
  // the pictures as big as the window allows: each plant's dates on k lines, k chosen so they come out biggest (no smaller
  // than 60 px; past that it scrolls)
  const body = dlg.querySelector(".growth-body"), rows = body.querySelectorAll(".growth-row").length;
  let lastWidth = 0;
  const fit = () => {
    if (!dlg.isConnected || !days.length || dlg.clientWidth === lastWidth) return;
    lastWidth = dlg.clientWidth;
    const name = Math.max(0, ...[...body.querySelectorAll(".growth-name")].map((el) => el.scrollWidth)) + 16;
    const width = dlg.clientWidth - 40 - name, height = window.innerHeight * 0.94 - 90 - groups.length * 30;
    let best = { size: 0, cols: days.length };
    for (let k = 1; k <= days.length; k++) {
      const cols = Math.ceil(days.length / k), size = Math.min(width / cols - 6, height / (rows * k) - 22, 480);
      if (size > best.size) best = { size, cols };
    }
    body.style.setProperty("--pic", `${Math.max(60, Math.floor(best.size))}px`);
    body.style.setProperty("--gcols", String(best.cols));
    body.style.setProperty("--gname", `${name - 10}px`); // every plant's pictures start at one place
  };
  fit();
  new ResizeObserver(fit).observe(dlg);
  loadPicturesInOrder(body);
  // One scale: each scan's real size across (api/scans/extent, from its 3D copy) sets its picture's size against the
  // biggest shown, read top down a few at a time; the pictures settle as the sizes come in. Off: each fills its box.
  const scale = dlg.querySelector(".growth-scale input"), sizes = new Map();
  const applyScale = () => {
    const max = Math.max(0, ...sizes.values());
    body.querySelectorAll(".growth-pic").forEach((b) => {
      const e = sizes.get(b.dataset.view);
      b.style.setProperty("--r", scale.checked && e && max ? String(e / max) : "1");
    });
  };
  scale.addEventListener("change", applyScale);
  const views = [...new Set([...body.querySelectorAll(".growth-pic[data-view]")].map((b) => b.dataset.view).filter(Boolean))];
  let nextView = 0;
  const readSizes = async () => {
    while (nextView < views.length && dlg.isConnected) {
      const id = views[nextView++];
      try { sizes.set(id, (await scanJson(`api/scans/extent?id=${encodeURIComponent(id)}`)).extent); applyScale(); } catch { /* that picture keeps its box */ }
    }
  };
  for (let k = 0; k < 6; k++) readSizes();
  body.addEventListener("click", (e) => {
    const b = e.target.closest(".growth-pic");
    if (!b) return;
    const { s, t, name } = picked[b.dataset.k];
    const plantPage = () => { dlg.close(); scanWanted = s.scan; openFromPhis("scientific_object", t.plant).catch(() => showToast("That plant could not be opened.", 6000)); };
    if (!t.view) return plantPage();
    fullscreenScan(null, { parent: dlg, series: plantSeries(scans, t.plant, s.scan, grid.experiment), button: ["Plant page", plantPage] });
  });
}

// A data file's own buttons: View (an image, full screen) or Download (as stored); for a scan uploaded in PHIS itself, Prepare 3D view
// once (the same copies an import makes, each naming the file as its original), then Open 3D view.
async function loadFileActions(item, file) {
  const at = els.detailBody.querySelector("#fileActions");
  if (!at) return;
  const src = `api/scans/content?id=${encodeURIComponent(item.id)}`;
  const reader = (globalThis.RAW_READERS ?? []).find((r) => r.file.test(file.filename));
  let prepared = null;
  if (reader && !file.byPortal) {
    try { prepared = await scanJson(`api/scans/prepared?file=${encodeURIComponent(item.id)}`); } catch { prepared = null; }
    if (!at.isConnected || currentDetailId() !== item.id) return;
  }
  const scanButton = !prepared ? "" : prepared.prepared ? `<button type="button" class="btn small" data-act="open">Open 3D view</button>`
    : file.experiment ? `<button type="button" class="btn small" data-act="prepare" title="Makes a light 3D copy and a picture for each plant, as an import does. The file itself stays as it is.">Prepare 3D view</button>`
    : `<button type="button" class="btn small" disabled title="Prepare needs the file to be in an experiment.">Prepare 3D view</button>`;
  at.innerHTML = (file.image ? `<button type="button" class="btn small" data-act="view">View</button>` : `<a class="btn small" href="${src}" download>Download</a>`) + " " + scanButton;
  at.querySelector('[data-act="view"]')?.addEventListener("click", () => viewImageFullscreen(src, file.filename));
  at.querySelector('[data-act="open"]')?.addEventListener("click", () => openFromPhis("scientific_object", prepared.object).catch(() => showToast("That plant could not be opened.", 6000)));
  at.querySelector('[data-act="prepare"]')?.addEventListener("click", async (ev) => {
    const button = ev.currentTarget;
    button.disabled = true;
    try {
      if (await prepareNativeScan(item, file, reader, (text) => { button.textContent = text; }) && at.isConnected) loadFileActions(item, file);
    } catch (err) { showToast(`Not prepared: ${err.message}`, 8000); }
    finally { if (button.isConnected) { button.disabled = false; button.textContent = "Prepare 3D view"; } }
  });
}

// Reads the file from PHIS, splits it by plant, and stores a viewing copy and a top picture per plant (or one pair on the scanned object).
async function prepareNativeScan(item, file, reader, say) {
  say("Reading the file…");
  const res = await fetch(`api/scans/content?id=${encodeURIComponent(item.id)}`);
  if (!res.ok) throw new Error(`PHIS answered ${res.status}`);
  let cloud;
  try { cloud = reader.parse(new Uint8Array(await res.arrayBuffer())); }
  catch { showToast("This .ply is not a PlantEye scan, so there is no 3D view of it.", 8000); return false; }
  const scan = reader.info(file.filename)?.scan ?? file.date.replace(/[-:]/g, "").slice(0, 15); // the scanner's own name, else the file's PHIS date
  const scanned = file.target, objects = await scanTargets(file.experiment);
  const parts = splitByUnit(cloud), plants = reader.partsOf(scanned, objects);
  const views = plants.length && plants.length === parts.length ? parts.map((p, i) => [plants[i].id, p]) : [[scanned, cloud]];
  const base = { instrument: reader.instrument, experiment: file.experiment, scanned, date: file.date, scan, original: item.id };
  const send = (params, body) => scanJson(`api/scans/file?${new URLSearchParams({ ...base, ...params })}`, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body });
  for (const [n, [target, part]] of views.entries()) {
    say(`Preparing… ${n + 1} of ${views.length}`);
    await send({ target, kind: "view" }, viewingCopy(part));
    await send({ target, kind: "top" }, await new Promise((r) => topPng(part, 1200).toBlob(r, "image/png")));
  }
  showToast(`3D view ready: ${views.length} ${views.length === 1 ? "view" : "views"} made. The file itself is unchanged.`, 6000);
  return true;
}
