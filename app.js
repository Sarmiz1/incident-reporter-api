const CATEGORIES = ["Accident", "Fighting", "Rioting", "Robbery", "Fire", "Other"];
const $ = (s) => document.querySelector(s);

let token = localStorage.getItem("ir_token");
let me = JSON.parse(localStorage.getItem("ir_user") || "null");
let tab = "all";
let filter = "";
let photos = [];
let coords = null;
let registering = false;
let pollTimer = null;
const cache = {};

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const when = (d) => new Date(d).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });

function toast(text, isError) {
  const t = $("#toast");
  t.textContent = text;
  t.className = isError ? "err" : "";
  t.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => (t.hidden = true), 3200);
}

async function api(path, options = {}) {
  let res;
  try {
    res = await fetch(API_URL + path, {
      method: options.method || "GET",
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) },
      body: options.body ? JSON.stringify(options.body) : undefined
    });
  } catch (e) {
    throw new Error("No internet connection. Check your network and try again.");
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && token) logout();
  if (!res.ok) throw new Error(data.error || "Something went wrong.");
  return data;
}

// ---------- login and register ----------
function setMode(reg) {
  registering = reg;
  $("#tab-login").classList.toggle("on", !reg);
  $("#tab-register").classList.toggle("on", reg);
  $("#a-name").hidden = !reg;
  $("#a-submit").textContent = reg ? "Create account" : "Log in";
  $("#a-pass").autocomplete = reg ? "new-password" : "current-password";
}

$("#tab-login").onclick = () => setMode(false);
$("#tab-register").onclick = () => setMode(true);

$("#auth-form").onsubmit = async (e) => {
  e.preventDefault();
  const btn = $("#a-submit");
  btn.disabled = true;
  try {
    const body = { email: $("#a-email").value, password: $("#a-pass").value };
    if (registering) body.name = $("#a-name").value;
    const data = await api(registering ? "/api/register" : "/api/login", { method: "POST", body });
    token = data.token;
    me = data.user;
    localStorage.setItem("ir_token", token);
    localStorage.setItem("ir_user", JSON.stringify(me));
    $("#auth-form").reset();
    await startApp(true);
  } catch (err) {
    toast(err.message, true);
  }
  btn.disabled = false;
};

function logout() {
  token = me = null;
  localStorage.removeItem("ir_token");
  localStorage.removeItem("ir_user");
  clearInterval(pollTimer);
  $("#app").hidden = true;
  $("#auth").hidden = false;
}
$("#logout").onclick = logout;

// ---------- tabs ----------
const titles = { all: "Incidents", report: "Report an incident", mine: "My reports" };

function go(name) {
  tab = name;
  document.querySelectorAll("nav button").forEach((b) => b.classList.toggle("on", b.dataset.tab === name));
  ["all", "report", "mine"].forEach((t) => ($("#v-" + t).hidden = t !== name));
  $("#title").textContent = titles[name];
  if (name === "all") loadList("all");
  if (name === "mine") loadList("mine");
  if (name === "report" && !coords) locate();
}
document.querySelectorAll("nav button").forEach((b) => (b.onclick = () => go(b.dataset.tab)));

// ---------- incident lists ----------
function renderChips() {
  const list = [["", "All"], ...CATEGORIES.map((c) => [c, c])];
  $("#chips").innerHTML = list.map(([v, t]) => `<button type="button" class="chip${v === filter ? " on" : ""}" data-c="${v}">${t}</button>`).join("");
  $("#chips").querySelectorAll("button").forEach((b) => (b.onclick = () => { filter = b.dataset.c; renderChips(); loadList("all"); }));
}

function card(i) {
  cache[i.id] = i;
  const img = i.images.length ? `<img src="${API_URL}/api/images/${i.images[0]}" alt="">` : `<div class="ph"></div>`;
  return `<div class="card" data-id="${i.id}">${img}<div>
    <span class="tag">${esc(i.category)}</span>
    <h3>${esc(i.title)}</h3>
    <div class="meta">${esc(i.reporter)} · ${when(i.created_at)}</div></div></div>`;
}

async function loadList(kind) {
  const box = $("#list-" + kind);
  try {
    const q = kind === "mine" ? "?mine=1" : filter ? "?category=" + encodeURIComponent(filter) : "";
    const items = await api("/api/incidents" + q);
    box.innerHTML = items.length ? items.map(card).join("") : `<p class="empty">${kind === "mine" ? "You have not reported anything yet." : "No incidents here yet."}</p>`;
    box.querySelectorAll(".card").forEach((c) => (c.onclick = () => openIncident(c.dataset.id)));
  } catch (err) {
    box.innerHTML = `<p class="empty">${esc(err.message)}</p>`;
  }
}
$("#refresh").onclick = () => loadList("all");

function openIncident(id) {
  const i = cache[id];
  const pics = i.images.map((m) => `<img src="${API_URL}/api/images/${m}" alt="">`).join("");
  const where = i.latitude != null && i.longitude != null
    ? `<p>Latitude ${Number(i.latitude).toFixed(6)}, Longitude ${Number(i.longitude).toFixed(6)}<br>
       <a href="geo:${i.latitude},${i.longitude}?q=${i.latitude},${i.longitude}">View on map</a></p>`
    : `<p class="meta">No location was recorded.</p>`;
  $("#sheet").innerHTML = `<span class="tag">${esc(i.category)}</span><h2>${esc(i.title)}</h2>
    <div class="meta">Reported by ${esc(i.reporter)} · ${when(i.created_at)}</div>
    ${pics ? `<div class="pics">${pics}</div>` : ""}
    <p>${esc(i.description)}</p>${where}
    <button class="primary" id="close" type="button">Close</button>`;
  $("#modal").hidden = false;
  $("#close").onclick = () => ($("#modal").hidden = true);
}
$("#modal").onclick = (e) => { if (e.target.id === "modal") $("#modal").hidden = true; };

// ---------- report form ----------
$("#r-cat").innerHTML = CATEGORIES.map((c) => `<option>${c}</option>`).join("");

function locate() {
  const out = $("#loc");
  out.textContent = "Getting your location...";
  if (!navigator.geolocation) { out.textContent = "Location is not available on this device."; return; }
  navigator.geolocation.getCurrentPosition(
    (p) => {
      coords = { lat: p.coords.latitude, lng: p.coords.longitude };
      out.textContent = `Latitude ${coords.lat.toFixed(6)}, Longitude ${coords.lng.toFixed(6)}`;
    },
    () => {
      coords = null;
      out.textContent = "Could not get your location. Turn on GPS and tap Update location.";
    },
    { enableHighAccuracy: true, timeout: 20000, maximumAge: 60000 }
  );
}
$("#relocate").onclick = locate;

function renderPhotos() {
  $("#pcount").textContent = `(${photos.length} of 4)`;
  $("#photos").innerHTML = photos.map((p, n) => `<div><img src="${p}" alt=""><button type="button" data-n="${n}">×</button></div>`).join("");
  $("#photos").querySelectorAll("button").forEach((b) => (b.onclick = () => { photos.splice(Number(b.dataset.n), 1); renderPhotos(); }));
}

function pick(source) {
  if (photos.length >= 4) return toast("You can add up to 4 photos.", true);
  if (!navigator.camera) return toast("Photos work in the installed app.", true);
  navigator.camera.getPicture(
    (b64) => { photos.push(b64.startsWith("data:") ? b64 : "data:image/jpeg;base64," + b64); renderPhotos(); },
    () => {},
    {
      quality: 60,
      destinationType: Camera.DestinationType.DATA_URL,
      sourceType: source,
      encodingType: Camera.EncodingType.JPEG,
      targetWidth: 1024,
      targetHeight: 1024,
      correctOrientation: true
    }
  );
}
$("#p-camera").onclick = () => pick(window.Camera ? Camera.PictureSourceType.CAMERA : 1);
$("#p-gallery").onclick = () => pick(window.Camera ? Camera.PictureSourceType.PHOTOLIBRARY : 0);

$("#report-form").onsubmit = async (e) => {
  e.preventDefault();
  const title = $("#r-title").value.trim();
  const description = $("#r-desc").value.trim();
  if (!title || !description) return toast("Add a title and a description.", true);
  const btn = $("#r-submit");
  btn.disabled = true;
  btn.textContent = "Submitting...";
  try {
    await api("/api/incidents", {
      method: "POST",
      body: {
        title, description,
        category: $("#r-cat").value,
        latitude: coords ? coords.lat : null,
        longitude: coords ? coords.lng : null,
        images: photos
      }
    });
    toast("Incident submitted. Everyone can see it now.");
    $("#report-form").reset();
    photos = [];
    renderPhotos();
    go("all");
  } catch (err) {
    toast(err.message, true);
  }
  btn.disabled = false;
  btn.textContent = "Submit incident";
};

// ---------- notifications for new incidents ----------
const lastKey = () => "ir_last_" + (me && me.id);
const notifier = () => window.cordova && cordova.plugins && cordova.plugins.notification && cordova.plugins.notification.local;

async function poll() {
  if (!token) return;
  try {
    const after = Number(localStorage.getItem(lastKey()) || 0);
    const items = await api("/api/incidents?after=" + after);
    if (!items.length) return;
    localStorage.setItem(lastKey(), Math.max(...items.map((i) => i.id)));
    const others = items.filter((i) => i.user_id !== me.id);
    const n = notifier();
    if (n && others.length) {
      if (others.length > 3) {
        n.schedule({ id: others[0].id, title: "New incidents", text: `${others.length} new incidents were reported` });
      } else {
        others.forEach((i) => n.schedule({ id: i.id, title: `New ${i.category.toLowerCase()} reported`, text: i.title }));
      }
    }
    if (tab === "all") loadList("all");
  } catch (e) { /* try again on the next round */ }
}

async function startApp(fresh) {
  $("#auth").hidden = true;
  $("#app").hidden = false;
  renderChips();
  if (fresh) {
    // new login: only tell the user about incidents reported from now on
    try {
      const items = await api("/api/incidents");
      localStorage.setItem(lastKey(), items.length ? Math.max(...items.map((i) => i.id)) : 0);
    } catch (e) {}
  }
  const n = notifier();
  if (n) n.requestPermission(() => {});
  go("all");
  clearInterval(pollTimer);
  pollTimer = setInterval(poll, 20000);
  poll();
}

// ---------- start ----------
function init() {
  setMode(false);
  if (token && me) startApp(false);
  else $("#auth").hidden = false;

  document.addEventListener("resume", poll);
  document.addEventListener("backbutton", () => {
    if (!$("#modal").hidden) $("#modal").hidden = true;
    else if ($("#app").hidden === false && tab !== "all") go("all");
    else if (navigator.app) navigator.app.exitApp();
  });
}

if (window.cordova) document.addEventListener("deviceready", init);
else if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
else init();
