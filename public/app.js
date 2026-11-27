// app.js — small helpers shared by every Sift page. Plain browser JavaScript. No AI code.

// Calls the JSON API. Throws an Error (with .status) carrying the server's message on failure.
async function api(method, url, body) {
  const options = { method: method, headers: {} };
  if (body !== undefined) {
    options.headers["Content-Type"] = "application/json";
    options.body = JSON.stringify(body);
  }
  const res = await fetch(url, options);
  let data = {};
  try {
    data = await res.json();
  } catch (e) {
    data = {};
  }
  if (!res.ok) {
    const err = new Error(data.error || "Request failed (" + res.status + ")");
    err.status = res.status;
    throw err;
  }
  return data;
}

// Builds a DOM element. Text is always set with textContent, never innerHTML.
//   el("button", { class: "primary", text: "Save", onclick: save })
function el(tag, props, children) {
  const node = document.createElement(tag);
  const p = props || {};
  for (const key of Object.keys(p)) {
    const v = p[key];
    if (v === undefined || v === null || key === "value") continue;
    if (key === "class") node.className = v;
    else if (key === "text") node.textContent = v;
    else if (key.indexOf("on") === 0 && typeof v === "function") node.addEventListener(key.slice(2), v);
    else if (typeof v === "boolean") node[key] = v;
    else node.setAttribute(key, v);
  }
  const list = Array.isArray(children) ? children : children === undefined ? [] : [children];
  for (const c of list) {
    if (c === undefined || c === null || c === false) continue;
    node.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
  }
  if (p.value !== undefined && p.value !== null) node.value = p.value;
  return node;
}

// Shows a red (kind "error") or green (kind "success") box in the element with this id.
function showMessage(id, text, kind) {
  const box = document.getElementById(id);
  if (!box) return;
  if (!text) {
    box.className = "hidden";
    box.textContent = "";
    return;
  }
  box.className = "message " + (kind || "error");
  box.textContent = text;
}

async function copyText(text, button) {
  let done = false;
  try {
    await navigator.clipboard.writeText(text);
    done = true;
  } catch (e) {
    const ta = document.createElement("textarea");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try {
      done = document.execCommand("copy");
    } catch (e2) {
      done = false;
    }
    ta.remove();
  }
  if (button) {
    const old = button.textContent;
    button.textContent = done ? "Copied" : "Copy failed";
    setTimeout(function () {
      button.textContent = old;
    }, 1500);
  }
}

// 125 -> "2:05"
function formatDuration(seconds) {
  if (seconds === null || seconds === undefined) return "-";
  const s = Math.max(0, Math.round(Number(seconds)));
  const rest = s % 60;
  return Math.floor(s / 60) + ":" + (rest < 10 ? "0" : "") + rest;
}

function formatDate(value) {
  const d = new Date(value);
  return isNaN(d.getTime()) ? "" : d.toLocaleString();
}
