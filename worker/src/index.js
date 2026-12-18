/**
 * Rancho Trailers costing portal — Cloudflare Worker backend.
 *
 * Replaces the three Claude Artifact runtime capabilities the app used to
 * depend on:
 *   - window.claude.use("db")        -> /api/state (read) + /api/collections/*  (write), backed by D1
 *   - window.claude.use("assets")    -> /api/files (upload/delete) + /files/:id (serve), backed by R2
 *   - window.claude.use("downloads") -> removed entirely; the client now builds
 *                                        a Blob and triggers <a download> directly,
 *                                        since there is no sandbox to block it outside claude.ai.
 *
 * Login and permissions are enforced here, server-side, mirroring the
 * client's PERM_MAP / isMasterUser() rules in index.html. See
 * authorizeWrite() below for the exact rules and why a couple of
 * collections need special-casing beyond a flat "module required" table.
 */

import { handleBot } from "./bot.js";
import { fixPorFechas, handleIntegracion } from "./integracion.js";
import { handleAcciones } from "./acciones.js";
import { handleMaterialL4, surtirFaltantes } from "./material-l4.js";
import { handleL5 } from "./l5.js";
import { handleReorden } from "./reorden.js";
import { enviarRecibos, handleReciboGet } from "./recibos.js";
import { cargarNomina, horasProduccion } from "./nomina-carga.js";
// Datos base que vinieron de Excel. Ya no se sirven como archivos públicos
// (ver .assetsignore): solo con sesión iniciada (serveBaseFile) y al bot.
import GASTOS_BASE from "../../gastos.json";
import PROYECTOS_CAT from "../../proyectos_catalog.json";
import PROVEEDORES_CAT from "../../proveedores_catalog.json";
import CATEGORIAS_CAT from "../../categorias_catalog.json";
import META from "../../meta.json";

const BASE_FILES = {
  "gastos.json": GASTOS_BASE,
  "proyectos_catalog.json": PROYECTOS_CAT,
  "proveedores_catalog.json": PROVEEDORES_CAT,
  "categorias_catalog.json": CATEGORIAS_CAT,
  "meta.json": META,
};

const SESSION_COOKIE = "rt_session";
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days

const LIST_COLLECTIONS = ["gastos_nuevos", "proyectos_nuevos", "proveedores_nuevos", "categorias_nuevas", "perfiles", "gastos_usd", "inventario_ajustes"];
const MAP_COLLECTIONS = [
  "proyecto_estado", "proveedores_info", "proyectos_info", "gastos_edits", "gastos_contabilidad",
  // Módulo Houston (USD): categorías USD (id = código), ciclo de vida
  // exportación/venta por proyecto (id = slug del proyecto), tipo de cambio
  // FIX de Banxico (id = fecha YYYY-MM-DD) y directorio de proveedores USD
  // (id = slug del nombre, sin origen Excel).
  "categorias_usd", "proyectos_usd", "tipos_cambio", "proveedores_usd",
  // Proyectos propios de Houston (reparaciones, mejoras, servicios…), id = slug.
  "proyectos_houston",
  // Inventario de taller: catálogo de artículos (id = slug del nombre).
  "inventario_articulos",
  // Material estándar que le faltó a un proyecto por falta de existencia (id = proyecto|nivel);
  // se carga solo cuando entra el artículo (material-l4.js → surtirFaltantes). Solo lo escribe el servidor.
  "inventario_faltantes",
  // Fecha en que la traila del proyecto entró a L5 en Producción (id = slug del proyecto):
  // define el mes en que recibe indirectos de México. Solo la escribe el servidor (l5.js).
  "proyecto_l5",
];
// Nómina (sueldos): colecciones privadas. No van en buildState() (que también
// leen el bot y las integraciones); /api/state las agrega solo a quien tiene
// el módulo "nomina". Empleados (id = ID de empleado) y semanas (id = AAAA-Www).
// nomina_cargas (id = AAAA-Www): reparto de la semana a proyectos (borrador y carga).
// nomina_finiquitos (id = <empleado>__<baja>): finiquitos confirmados, con la foto de los saldos.
const NOMINA_COLLECTIONS = ["nomina_empleados", "nomina_semanas", "nomina_cargas", "nomina_finiquitos"];
const ALL_COLLECTIONS = new Set([...LIST_COLLECTIONS, ...MAP_COLLECTIONS, ...NOMINA_COLLECTIONS]);

const ACCEPTED_FILE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "application/pdf"]);
const MAX_FILE_BYTES = 20 * 1024 * 1024;

// ---------------------------------------------------------------- utils --

function jsonResponse(body, init) {
  return new Response(JSON.stringify(body), Object.assign({ headers: { "content-type": "application/json; charset=utf-8" } }, init));
}
function errorResponse(status, error) {
  return jsonResponse({ error }, { status });
}
function bytesToHex(bytes) {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}
function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}
function randomHex(byteLen) {
  return bytesToHex(crypto.getRandomValues(new Uint8Array(byteLen)));
}
function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
function parseCookies(request) {
  const header = request.headers.get("Cookie") || "";
  const out = {};
  header.split(";").forEach((part) => {
    const idx = part.indexOf("=");
    if (idx === -1) return;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  });
  return out;
}
function sessionCookieHeader(token, maxAgeSeconds, isHttps) {
  // "Secure" makes browsers refuse to store/send the cookie over plain
  // HTTP, which is how `wrangler dev` serves by default — so only set it
  // when the request itself came in over HTTPS (always true in production).
  const secure = isHttps ? " Secure;" : "";
  return `${SESSION_COOKIE}=${token}; HttpOnly;${secure} SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}`;
}

// ------------------------------------------------------------ passwords --

async function hashPassword(password, saltHex) {
  const salt = saltHex ? hexToBytes(saltHex) : crypto.getRandomValues(new Uint8Array(16));
  const keyMaterial = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations: 100000, hash: "SHA-256" }, keyMaterial, 256);
  return bytesToHex(salt) + ":" + bytesToHex(new Uint8Array(bits));
}
async function verifyPassword(password, stored) {
  if (!stored || stored.indexOf(":") === -1) return false;
  const saltHex = stored.split(":")[0];
  const recomputed = await hashPassword(password, saltHex);
  return timingSafeEqual(recomputed, stored);
}

// -------------------------------------------------------------- storage --

async function getDoc(env, collection, id) {
  const row = await env.DB.prepare("SELECT data FROM documents WHERE collection = ? AND id = ?").bind(collection, id).first();
  return row ? JSON.parse(row.data) : null;
}
async function putDoc(env, collection, id, data) {
  const now = new Date().toISOString();
  await env.DB.prepare(
    "INSERT INTO documents (collection, id, data, updated_at) VALUES (?,?,?,?) " +
      "ON CONFLICT(collection,id) DO UPDATE SET data=excluded.data, updated_at=excluded.updated_at"
  ).bind(collection, id, JSON.stringify(data), now).run();
}
async function deleteDoc(env, collection, id) {
  await env.DB.prepare("DELETE FROM documents WHERE collection = ? AND id = ?").bind(collection, id).run();
}
async function listDocs(env, collection) {
  const { results } = await env.DB.prepare("SELECT id, data FROM documents WHERE collection = ?").bind(collection).all();
  return results.map((r) => ({ id: r.id, data: JSON.parse(r.data) }));
}

// -------------------------------------------------------- activity log --

// "activity_log" is intentionally not in LIST_COLLECTIONS/MAP_COLLECTIONS/
// ALL_COLLECTIONS: it must never be reachable through the generic
// /api/collections/:col write endpoint (authorizeWrite already rejects any
// collection not in ALL_COLLECTIONS as unknown), only written by
// logActivity() below and read through the dedicated, master-only
// /api/activity-log route.
const ACTION_LABELS = { POST: "Creó", PUT: "Guardó", PATCH: "Editó", DELETE: "Eliminó" };
const COLLECTION_LABELS = {
  gastos_nuevos: "Gasto",
  gastos_edits: "Gasto (Excel)",
  gastos_contabilidad: "Crédito/Contabilidad",
  proyecto_estado: "Estado de proyecto",
  proyectos_info: "Proyecto",
  proyectos_nuevos: "Proyecto",
  proveedores_info: "Proveedor",
  proveedores_nuevos: "Proveedor",
  categorias_nuevas: "Categoría",
  perfiles: "Usuario",
  gastos_usd: "Gasto USD (Houston)",
  categorias_usd: "Categoría USD",
  proyectos_usd: "Exportación/venta",
  tipos_cambio: "Tipo de cambio",
  proveedores_usd: "Proveedor USD",
  proyectos_houston: "Proyecto Houston",
  inventario_articulos: "Artículo de inventario",
  inventario_ajustes: "Ajuste de inventario",
  proyecto_l5: "Entrada a L5 (indirectos)",
  nomina_cargas: "Carga de nómina a proyectos",
  nomina_finiquitos: "Finiquito",
};

function summarizeForLog(collection, data) {
  if (!data) return "";
  if (collection === "gastos_usd") {
    const parts = [];
    if (data.descripcion) parts.push(data.descripcion);
    if (data.proveedor) parts.push(data.proveedor);
    if (data.importe_usd !== undefined && data.importe_usd !== null) {
      parts.push("US$" + Number(data.importe_usd).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
    }
    return parts.join(" · ");
  }
  if (collection === "nomina_finiquitos") return (data.nombre || "") + " · baja " + (data.baja || "") + (data.calc ? " · $" + Number(data.calc.total).toFixed(2) : "");
  if (collection === "categorias_usd") return data.eliminado ? "Eliminada: " + (data.nombre || "") : (data.clave ? data.clave + " · " : "") + (data.nombre || "");
  if (collection === "proveedores_usd") return data.eliminado ? "Eliminado: " + (data.nombre || "") : data.nombre || "";
  if (collection === "inventario_articulos") return data.eliminado ? "Eliminado: " + (data.nombre || "") : (data.nombre || "") + (data.punto_reorden != null ? " · reorden " + data.punto_reorden : "");
  if (collection === "inventario_ajustes") return (data.articulo_nombre || data.articulo || "") + " " + (data.cantidad > 0 ? "+" : "") + data.cantidad + (data.motivo ? " · " + data.motivo : "");
  if (collection === "proyectos_houston") {
    if (data.eliminado) return "Eliminado: " + (data.nombre || "");
    const parts = [data.nombre || ""];
    if (data.tipo) parts.push(data.tipo);
    if (data.fecha_cierre) parts.push("cerrado " + data.fecha_cierre);
    return parts.join(" · ");
  }
  if (collection === "proyectos_usd") {
    const parts = [data.key || ""];
    if (data.fecha_exportacion) parts.push("exportado " + data.fecha_exportacion);
    if (data.fecha_venta) parts.push("vendido " + data.fecha_venta);
    if (data.precio_venta_usd) parts.push("US$" + Number(data.precio_venta_usd).toLocaleString("en-US"));
    if (Array.isArray(data.archivos) && data.archivos.length) parts.push(data.archivos.length + " archivo" + (data.archivos.length === 1 ? "" : "s"));
    return parts.join(" · ");
  }
  if (collection === "tipos_cambio") return (data.fecha || "") + " → " + data.fix + " (" + (data.fuente || "") + ")";
  if (collection === "gastos_nuevos" || collection === "gastos_edits") {
    if (data.eliminado) return "Marcado como eliminado" + (data.descripcion ? ": " + data.descripcion : "");
    const parts = [];
    if (data.descripcion) parts.push(data.descripcion);
    if (data.proveedor) parts.push(data.proveedor);
    if (data.importe !== undefined && data.importe !== null) {
      parts.push("$" + Number(data.importe).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
    }
    return parts.join(" · ");
  }
  if (collection === "gastos_contabilidad") return data.estado ? "Estado: " + data.estado : "";
  if (collection === "proyecto_estado") return (data.key || "") + (data.estado ? " → " + data.estado : "");
  if (
    collection === "proyectos_info" ||
    collection === "proyectos_nuevos" ||
    collection === "proveedores_info" ||
    collection === "proveedores_nuevos" ||
    collection === "categorias_nuevas"
  ) {
    return data.eliminado ? "Eliminado: " + (data.nombre || "") : data.nombre || "";
  }
  // "perfiles": only ever read .nombre here — password_hash must never reach a summary string.
  if (collection === "perfiles") return data.nombre || "";
  return "";
}

async function logActivity(env, profile, method, collection, id, data) {
  try {
    const entryId = randomHex(16);
    const entry = {
      ts: new Date().toISOString(),
      actor: profile.isMaster ? "Master Administrator" : profile.nombre,
      action: ACTION_LABELS[method] || method,
      collection,
      collectionLabel: COLLECTION_LABELS[collection] || collection,
      docId: id,
      summary: summarizeForLog(collection, data),
    };
    await putDoc(env, "activity_log", entryId, entry);
  } catch (e) {
    // A logging failure must never mask a successful write to the caller.
    console.error("logActivity failed", e);
  }
}

async function handleActivityLog(request, env) {
  const profile = await getProfileFromRequest(request, env);
  if (!profile || !profile.isMaster) return errorResponse(403, "Solo el Master Administrator puede ver el log de actividad.");
  const { results } = await env.DB.prepare(
    "SELECT id, data FROM documents WHERE collection = 'activity_log' ORDER BY updated_at DESC LIMIT 300"
  ).all();
  return jsonResponse(results.map((r) => Object.assign({ id: r.id }, JSON.parse(r.data))));
}

async function buildState(env) {
  const out = {};
  for (const col of LIST_COLLECTIONS) {
    const rows = await listDocs(env, col);
    out[col] = rows.map((r) => Object.assign({}, r.data, { id: r.id }));
  }
  for (const col of MAP_COLLECTIONS) {
    const rows = await listDocs(env, col);
    const m = {};
    rows.forEach((r) => { m[r.id] = r.data; });
    out[col] = m;
  }
  // Never let a password hash leave the server, even to an authenticated caller.
  out.perfiles = out.perfiles.map((p) => {
    const clean = Object.assign({}, p);
    delete clean.password_hash;
    return clean;
  });
  return out;
}

// Nómina → Producción: el empleado aparece como integrante para asignarle
// equipo. Solo viaja nombre, ID y si está activo (nunca el sueldo).
const PRODUCCION_URL = "https://produccion.serviceranchotrailers.org";
function empleadoParaProduccion(id, e) {
  return { nominaId: id, nombre: (e && e.nombre) || id, activo: !!e && e.activo !== false, area: (e && e.area) || "produccion" };
}
async function syncProduccion(env, empleados) {
  if (!env.INTEGRACION_TOKEN || !empleados.length) return { ok: false, error: "Sin INTEGRACION_TOKEN" };
  try {
    const res = await fetch(`${PRODUCCION_URL}/api/integracion/empleados`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${env.INTEGRACION_TOKEN}` },
      body: JSON.stringify({ empleados }),
      signal: AbortSignal.timeout(20000),
    });
    return (await res.json().catch(() => null)) || { ok: false, error: `Producción respondió ${res.status}` };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}
/** GET: integrantes ligados con su equipo · POST: manda todos los empleados de Nómina. Requiere el módulo Nómina. */
async function handleNominaProduccion(request, env, method) {
  const profile = await getProfileFromRequest(request, env);
  if (!profile) return errorResponse(401, "No autenticado.");
  if (!hasModule(profile, "nomina")) return errorResponse(403, "No tienes permiso del módulo Nómina.");
  if (method === "POST") {
    const rows = await listDocs(env, "nomina_empleados");
    return jsonResponse(await syncProduccion(env, rows.map((r) => empleadoParaProduccion(r.id, r.data))));
  }
  try {
    const res = await fetch(`${PRODUCCION_URL}/api/integracion/empleados`, {
      headers: { authorization: `Bearer ${env.INTEGRACION_TOKEN}` },
      signal: AbortSignal.timeout(20000),
    });
    return jsonResponse((await res.json().catch(() => null)) || { ok: false, error: `Producción respondió ${res.status}` });
  } catch (e) {
    return jsonResponse({ ok: false, error: String((e && e.message) || e) });
  }
}

async function addNomina(env, out) {
  for (const col of NOMINA_COLLECTIONS) {
    const rows = await listDocs(env, col);
    const m = {};
    rows.forEach((r) => { m[r.id] = r.data; });
    out[col] = m;
  }
  return out;
}

// ----------------------------------------------------------- sessions --

async function createSession(env, profileType, profileId) {
  const token = randomHex(32);
  const now = new Date();
  const expires = new Date(now.getTime() + SESSION_TTL_SECONDS * 1000);
  await env.DB.prepare("INSERT INTO sessions (token, profile_type, profile_id, created_at, expires_at) VALUES (?,?,?,?,?)")
    .bind(token, profileType, profileId || null, now.toISOString(), expires.toISOString())
    .run();
  return token;
}
async function getProfileFromRequest(request, env) {
  const cookies = parseCookies(request);
  const token = cookies[SESSION_COOKIE];
  if (!token) return null;
  const row = await env.DB.prepare("SELECT * FROM sessions WHERE token = ?").bind(token).first();
  if (!row) return null;
  if (new Date(row.expires_at).getTime() < Date.now()) {
    await env.DB.prepare("DELETE FROM sessions WHERE token = ?").bind(token).run();
    return null;
  }
  if (row.profile_type === "master") {
    return { isMaster: true, nombre: "Master Administrator" };
  }
  const perfil = await getDoc(env, "perfiles", row.profile_id);
  if (!perfil) return null; // profile was deleted since the session was created
  return { isMaster: false, id: row.profile_id, nombre: perfil.nombre, permisos: perfil.permisos || {} };
}

// --------------------------------------------------------- permissions --

/**
 * Server-side mirror of PERM_MAP / isMasterUser() in index.html. See the
 * migration plan for the reasoning behind each rule; the two that are not a
 * flat "this collection needs this module" lookup are called out explicitly
 * because getting them wrong would let a non-master user delete Excel-origin
 * data or edit it outside the UI's own guardrails.
 */
function hasModule(profile, moduleKey) {
  if (profile.isMaster) return true;
  return !!(profile.permisos && profile.permisos[moduleKey]);
}

const MASTER_ONLY_WRITE_COLLECTIONS = new Set(["perfiles", "inventario_faltantes", "proyecto_l5"]);
const COLLECTION_MODULE = {
  gastos_contabilidad: "contabilidad",
  proyecto_estado: "catalogos",
  categorias_nuevas: "catalogos",
  proyectos_nuevos: ["catalogos", "registrar"],
  proveedores_nuevos: ["catalogos", "registrar"],
  gastos_usd: "houston",
  proyectos_usd: "houston",
  inventario_ajustes: "inventario",
  tipos_cambio: ["houston", "contabilidad"],
  nomina_empleados: "nomina",
  nomina_semanas: "nomina",
  nomina_cargas: "nomina",
  nomina_finiquitos: "nomina",
};

function authorizeWrite(profile, collection, method, payload) {
  if (!profile) return { ok: false, status: 401, error: "No autenticado." };
  if (!ALL_COLLECTIONS.has(collection)) return { ok: false, status: 400, error: "Colección desconocida." };

  // Deleting anything is always master-only, no exceptions — matches
  // isMasterUser() gating every delete button in the UI today.
  if (method === "DELETE") {
    return profile.isMaster ? { ok: true } : { ok: false, status: 403, error: "Solo el Master Administrator puede eliminar." };
  }

  // Editing perfiles (Usuarios) and the server-only collections is master-only
  // (the Usuarios nav item itself is perm:null -> master only), regardless of
  // http method. Excel-origin gasto overrides (gastos_edits) are handled below:
  // editable with the Gastos module, deleting stays master-only.
  if (MASTER_ONLY_WRITE_COLLECTIONS.has(collection)) {
    return profile.isMaster ? { ok: true } : { ok: false, status: 403, error: "Solo el Master Administrator puede modificar esto." };
  }

  // Ediciones de gastos importados del Excel: las puede hacer quien tiene el módulo
  // Gastos; marcarlos como eliminados (eliminado: true) sigue siendo solo del Master.
  if (collection === "gastos_edits") {
    if (profile.isMaster) return { ok: true };
    if (method === "DELETE" || (payload && payload.eliminado)) return { ok: false, status: 403, error: "Solo el Master Administrator puede eliminar gastos." };
    return hasModule(profile, "gastos") ? { ok: true } : { ok: false, status: 403, error: "No tienes permiso para editar gastos." };
  }

  if (collection === "gastos_nuevos") {
    // POST = registrar un gasto nuevo; PUT/PATCH = editar uno existente.
    // Un consumo de inventario (salida a un proyecto) también es un POST aquí
    // y lo puede crear quien tenga el módulo Inventario.
    const moduleKey = method === "POST" ? "registrar" : "gastos";
    if (hasModule(profile, moduleKey)) return { ok: true };
    if (method === "POST" && payload && payload.consumo_inventario === true && hasModule(profile, "inventario")) return { ok: true };
    return { ok: false, status: 403, error: "No tienes permiso para esta acción." };
  }

  if (collection === "inventario_articulos") {
    if (payload && payload.eliminado === true) {
      return profile.isMaster ? { ok: true } : { ok: false, status: 403, error: "Solo el Master Administrator puede eliminar." };
    }
    return hasModule(profile, "inventario") ? { ok: true } : { ok: false, status: 403, error: "No tienes permiso del módulo Inventario." };
  }

  if (collection === "categorias_usd" || collection === "proveedores_usd" || collection === "proyectos_houston") {
    // Igual que proyectos_info/proveedores_info: "eliminar" una categoría o
    // proveedor USD es un {eliminado:true} (soft delete, para que los gastos
    // ya capturados conserven su etiqueta), y eliminar siempre es solo del master.
    if (payload && payload.eliminado === true) {
      return profile.isMaster ? { ok: true } : { ok: false, status: 403, error: "Solo el Master Administrator puede eliminar." };
    }
    return hasModule(profile, "houston") ? { ok: true } : { ok: false, status: 403, error: "No tienes permiso del módulo Houston." };
  }

  if (collection === "proyectos_info" || collection === "proveedores_info") {
    // The UI's "soft delete" of Excel-origin proyectos/proveedores is a
    // write to this exact collection with {eliminado:true} — not a separate
    // DELETE call. Without this check, any catalogos-permitted user could
    // hand-craft that payload and bypass "solo master puede eliminar".
    if (payload && payload.eliminado === true) {
      return profile.isMaster ? { ok: true } : { ok: false, status: 403, error: "Solo el Master Administrator puede eliminar." };
    }
    return hasModule(profile, "catalogos") ? { ok: true } : { ok: false, status: 403, error: "No tienes permiso de Catálogos." };
  }

  const rule = COLLECTION_MODULE[collection];
  if (Array.isArray(rule)) {
    const allowed = rule.some((m) => hasModule(profile, m));
    return allowed ? { ok: true } : { ok: false, status: 403, error: "No tienes permiso para esta acción." };
  }
  if (rule) {
    return hasModule(profile, rule) ? { ok: true } : { ok: false, status: 403, error: "No tienes permiso para esta acción." };
  }
  return { ok: false, status: 400, error: "Colección desconocida." };
}

// ------------------------------------------------- tipo de cambio FIX --

// Serie SF43718 = "Tipo de cambio pesos por dólar E.U.A. — Para solventar
// obligaciones denominadas en moneda extranjera — Fecha de determinación
// (FIX)". Se publica en días hábiles bancarios alrededor de las 12:00 (CDMX).
const BANXICO_FIX_SERIE = "SF43718";
const TC_HISTORY_START = "2025-01-01"; // antes del primer gasto importado del Excel

function isoDate(d) {
  return d.toISOString().slice(0, 10);
}

async function fetchBanxicoFix(env, desde, hasta) {
  if (!env.BANXICO_TOKEN) throw new Error("Falta el secreto BANXICO_TOKEN (wrangler secret put BANXICO_TOKEN).");
  const url = "https://www.banxico.org.mx/SieAPIRest/service/v1/series/" + BANXICO_FIX_SERIE + "/datos/" + desde + "/" + hasta;
  const r = await fetch(url, { headers: { "Bmx-Token": env.BANXICO_TOKEN, Accept: "application/json" } });
  if (!r.ok) throw new Error("Banxico respondió HTTP " + r.status);
  const body = await r.json();
  const serie = body && body.bmx && body.bmx.series && body.bmx.series[0];
  const datos = (serie && serie.datos) || [];
  const out = [];
  for (const d of datos) {
    // fecha viene como "dd/mm/yyyy"; dato como "18.1234" o "N/E" (no publicado).
    const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(d.fecha || "");
    const fix = parseFloat(String(d.dato || "").replace(/,/g, ""));
    if (!m || !isFinite(fix) || fix <= 0) continue;
    out.push({ fecha: m[3] + "-" + m[2] + "-" + m[1], fix });
  }
  return out;
}

/**
 * Descarga el FIX de Banxico desde `desde` hasta hoy y lo guarda en
 * tipos_cambio. Un tipo de cambio capturado a mano (fuente "manual") nunca se
 * sobrescribe: es una corrección deliberada de Contabilidad/Houston.
 */
async function syncTiposCambio(env, desde) {
  const hasta = isoDate(new Date());
  if (!desde) {
    const row = await env.DB.prepare("SELECT MAX(id) AS last FROM documents WHERE collection = 'tipos_cambio'").first();
    if (row && row.last) {
      const d = new Date(row.last + "T00:00:00Z");
      d.setUTCDate(d.getUTCDate() - 7); // re-lee la última semana por si Banxico corrigió un dato
      desde = isoDate(d);
    } else {
      desde = TC_HISTORY_START;
    }
  }
  const rates = await fetchBanxicoFix(env, desde, hasta);
  const existing = await listDocs(env, "tipos_cambio");
  const manual = new Set(existing.filter((r) => r.data && r.data.fuente === "manual").map((r) => r.id));
  const now = new Date().toISOString();
  const stmts = rates
    .filter((r) => !manual.has(r.fecha))
    .map((r) =>
      env.DB.prepare(
        "INSERT INTO documents (collection, id, data, updated_at) VALUES ('tipos_cambio',?,?,?) " +
          "ON CONFLICT(collection,id) DO UPDATE SET data=excluded.data, updated_at=excluded.updated_at"
      ).bind(r.fecha, JSON.stringify({ fecha: r.fecha, fix: r.fix, fuente: "banxico", actualizadoEn: now }), now)
    );
  for (let i = 0; i < stmts.length; i += 100) await env.DB.batch(stmts.slice(i, i + 100));
  return { desde, hasta, recibidos: rates.length, guardados: stmts.length };
}

async function handleTiposCambioSync(request, env) {
  const profile = await getProfileFromRequest(request, env);
  if (!profile) return errorResponse(401, "No autenticado.");
  if (!hasModule(profile, "houston") && !hasModule(profile, "contabilidad") && !hasModule(profile, "costo_total")) {
    return errorResponse(403, "No tienes permiso para actualizar el tipo de cambio.");
  }
  let body = {};
  try { body = await request.json(); } catch (e) { /* cuerpo opcional */ }
  const desde = body && /^\d{4}-\d{2}-\d{2}$/.test(body.desde || "") ? body.desde : null;
  try {
    const res = await syncTiposCambio(env, desde);
    await logActivity(env, profile, "PUT", "tipos_cambio", "sync", { fecha: res.desde + " a " + res.hasta, fix: res.guardados + " días", fuente: "banxico" });
    return jsonResponse(res);
  } catch (err) {
    return errorResponse(502, String((err && err.message) || err));
  }
}

// -------------------------------------------------------------- routes --

async function handleLogin(request, env) {
  const isHttps = new URL(request.url).protocol === "https:";
  let body;
  try { body = await request.json(); } catch (e) { return errorResponse(400, "JSON inválido."); }
  const { tipo, id, password } = body || {};
  if (!password) return errorResponse(400, "Falta la contraseña.");

  if (tipo === "master") {
    const masterPassword = env.MASTER_PASSWORD;
    if (!masterPassword || !timingSafeEqual(password, masterPassword)) {
      return errorResponse(401, "Contraseña incorrecta.");
    }
    const token = await createSession(env, "master", null);
    return jsonResponse(
      { profile: { isMaster: true, nombre: "Master Administrator" } },
      { headers: { "Set-Cookie": sessionCookieHeader(token, SESSION_TTL_SECONDS, isHttps) } }
    );
  }

  if (tipo === "perfil" && id) {
    const perfil = await getDoc(env, "perfiles", id);
    if (!perfil || !(await verifyPassword(password, perfil.password_hash))) {
      return errorResponse(401, "Usuario o contraseña incorrectos.");
    }
    const token = await createSession(env, "perfil", id);
    return jsonResponse(
      { profile: { isMaster: false, id, nombre: perfil.nombre, permisos: perfil.permisos || {} } },
      { headers: { "Set-Cookie": sessionCookieHeader(token, SESSION_TTL_SECONDS, isHttps) } }
    );
  }

  return errorResponse(400, "Solicitud de login inválida.");
}

async function handleLogoutRequest(request, env) {
  const isHttps = new URL(request.url).protocol === "https:";
  const cookies = parseCookies(request);
  const token = cookies[SESSION_COOKIE];
  if (token) await env.DB.prepare("DELETE FROM sessions WHERE token = ?").bind(token).run();
  return jsonResponse({ ok: true }, { headers: { "Set-Cookie": sessionCookieHeader("", 0, isHttps) } });
}

async function handleLoginOptions(env) {
  // Public, pre-auth: only what the login screen's user picker needs.
  const rows = await listDocs(env, "perfiles");
  return jsonResponse(rows.map((r) => ({ id: r.id, nombre: r.data.nombre })));
}

async function handleFileUpload(request, env) {
  const profile = await getProfileFromRequest(request, env);
  if (!profile) return errorResponse(401, "No autenticado.");
  let form;
  try { form = await request.formData(); } catch (e) { return errorResponse(400, "Solicitud inválida."); }
  const file = form.get("file");
  if (!file || typeof file.arrayBuffer !== "function") return errorResponse(400, "Falta el archivo.");
  const contentType = file.type || "application/octet-stream";
  if (!ACCEPTED_FILE_TYPES.has(contentType)) return errorResponse(415, "Tipo de archivo no permitido.");
  if (file.size > MAX_FILE_BYTES) return errorResponse(413, "El archivo es demasiado grande (máximo 20 MB).");
  const id = randomHex(16);
  const buf = await file.arrayBuffer();
  await env.COMPROBANTES.put(id, buf, { httpMetadata: { contentType } });
  return jsonResponse({ id, url: "/files/" + id, sizeBytes: buf.byteLength, contentType });
}

async function handleFileServe(request, env, id) {
  const profile = await getProfileFromRequest(request, env);
  if (!profile) return errorResponse(401, "No autenticado.");
  const obj = await env.COMPROBANTES.get(id);
  if (!obj) return errorResponse(404, "No encontrado.");
  return new Response(obj.body, { headers: { "content-type": obj.httpMetadata?.contentType || "application/octet-stream" } });
}

async function handleFileDelete(request, env, id) {
  const profile = await getProfileFromRequest(request, env);
  if (!profile || !profile.isMaster) return errorResponse(403, "Solo el Master Administrator puede eliminar.");
  await env.COMPROBANTES.delete(id);
  return jsonResponse({ deleted: true });
}

// Entró material al inventario (compra a INVENTARIO o ajuste positivo): se surte lo que les faltó a los proyectos.
const SURTIR_DEPS = () => ({
  buildState, putDoc, getDoc, deleteDoc, listDocs, logActivity,
  base: { gastos: GASTOS_BASE, proyectos: PROYECTOS_CAT, proveedores: PROVEEDORES_CAT, categorias: CATEGORIAS_CAT },
});
function entraInventario(collection, payload) {
  if (!payload) return null;
  if (collection === "gastos_nuevos" && payload.inv_articulo && !payload.consumo_inventario && Number(payload.inv_cantidad) > 0) return payload.inv_articulo;
  if (collection === "inventario_ajustes" && payload.articulo && Number(payload.cantidad) > 0) return payload.articulo;
  return null;
}
async function surtirTrasEntrada(env, articulo) {
  try {
    const r = await surtirFaltantes(env, SURTIR_DEPS(), articulo);
    return r.cargados.length ? r.cargados : undefined;
  } catch (e) {
    console.error("surtir faltantes", e);
    return undefined;
  }
}

async function handleCollectionWrite(request, env, collection, id, method) {
  const profile = await getProfileFromRequest(request, env);
  let payload = null;
  if (method !== "DELETE") {
    try { payload = await request.json(); } catch (e) { return errorResponse(400, "JSON inválido."); }
  }
  const decision = authorizeWrite(profile, collection, method, payload);
  if (!decision.ok) return errorResponse(decision.status, decision.error);

  // The client's perfil form (index.html handlePerfilSubmit) sends a plain
  // "password" field, same as it always did for the Claude-artifact db —
  // it must never be persisted as-is. Hash it here, once, regardless of
  // which write path (create or edit) carried it.
  if (collection === "perfiles" && payload && typeof payload.password === "string") {
    if (payload.password) payload.password_hash = await hashPassword(payload.password);
    delete payload.password;
  }

  if (method === "POST") {
    const newId = randomHex(16);
    await putDoc(env, collection, newId, payload);
    await logActivity(env, profile, method, collection, newId, payload);
    const articulo = entraInventario(collection, payload);
    const surtidos = articulo ? await surtirTrasEntrada(env, articulo) : undefined;
    return jsonResponse(surtidos ? { id: newId, surtidos } : { id: newId });
  }
  // Un gasto del Excel ya eliminado solo lo puede restaurar el Master (editarlo sin "eliminado" lo restauraría).
  if (collection === "gastos_edits" && !profile.isMaster && (method === "PUT" || method === "PATCH")) {
    const prev = await getDoc(env, collection, id);
    if (prev && prev.eliminado) return errorResponse(403, "Solo el Master Administrator puede restaurar un gasto eliminado.");
  }
  if (method === "PUT") {
    // Semana de nómina que pasa a pagada: se mandan los recibos por WhatsApp.
    const pasaAPagada = collection === "nomina_semanas" && payload && payload.estado === "pagada" &&
      ((await getDoc(env, collection, id)) || {}).estado !== "pagada";
    await putDoc(env, collection, id, payload);
    await logActivity(env, profile, method, collection, id, payload);
    if (collection === "nomina_empleados") return jsonResponse({ ok: true, produccion: await syncProduccion(env, [empleadoParaProduccion(id, payload)]) });
    if (pasaAPagada) {
      let recibos;
      try {
        recibos = await enviarRecibos(env, id, null, { getDoc, putDoc, listDocs });
      } catch (e) {
        recibos = { error: String((e && e.message) || e) };
      }
      return jsonResponse({ ok: true, recibos });
    }
    return jsonResponse({ ok: true });
  }
  if (method === "PATCH") {
    const existing = (await getDoc(env, collection, id)) || {};
    const merged = Object.assign({}, existing, payload);
    await putDoc(env, collection, id, merged);
    await logActivity(env, profile, method, collection, id, merged);
    // Los saldos (al pagar la semana) se guardan con PATCH: no cambian nada en Producción.
    if (collection === "nomina_empleados" && ("nombre" in payload || "activo" in payload || "area" in payload))
      return jsonResponse({ ok: true, produccion: await syncProduccion(env, [empleadoParaProduccion(id, merged)]) });
    return jsonResponse({ ok: true });
  }
  if (method === "DELETE") {
    const existing = await getDoc(env, collection, id);
    await deleteDoc(env, collection, id);
    await logActivity(env, profile, method, collection, id, existing);
    return jsonResponse({ ok: true });
  }
  return errorResponse(405, "Método no soportado.");
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const method = request.method;
    // url.pathname keeps percent-encoding as-is (e.g. a slugify()'d id with
    // ":" or "@" arrives as "%3A"/"%40"), so route on decoded segments
    // rather than regex-matching the raw pathname.
    const segments = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);

    try {
      // Sales Orders del Portal de Cotizaciones (su propia clave INTEGRACION_TOKEN).
      // Acciones del bot de WhatsApp con confirmación (su propia clave ACCIONES_TOKEN).
      if (segments[0] === "acciones" && segments.length === 1) {
        return handleAcciones(request, env, {
          buildState, getDoc, putDoc, logActivity,
          base: { gastos: GASTOS_BASE, proyectos: PROYECTOS_CAT, proveedores: PROVEEDORES_CAT, categorias: CATEGORIAS_CAT },
        });
      }
      // Producción: una orden llegó a L4 → cargar su material estándar (INTEGRACION_TOKEN).
      if (segments[0] === "integracion" && segments[1] === "material-l4" && method === "POST") {
        const auth = request.headers.get("authorization") || "";
        const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
        if (!env.INTEGRACION_TOKEN || !timingSafeEqual(token, env.INTEGRACION_TOKEN)) return errorResponse(401, "No autorizado");
        return handleMaterialL4(request, env, {
          buildState, putDoc, getDoc, deleteDoc, logActivity,
          base: { gastos: GASTOS_BASE, proyectos: PROYECTOS_CAT, proveedores: PROVEEDORES_CAT, categorias: CATEGORIAS_CAT },
        });
      }
      // Producción: una orden entró a L5 → desde ese mes recibe indirectos de México (INTEGRACION_TOKEN).
      if (segments[0] === "integracion" && segments[1] === "l5" && method === "POST") {
        const auth = request.headers.get("authorization") || "";
        const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
        if (!env.INTEGRACION_TOKEN || !timingSafeEqual(token, env.INTEGRACION_TOKEN)) return errorResponse(401, "No autorizado");
        return handleL5(request, env, {
          buildState, putDoc, logActivity,
          base: { gastos: GASTOS_BASE, proyectos: PROYECTOS_CAT, proveedores: PROVEEDORES_CAT, categorias: CATEGORIAS_CAT },
        });
      }
      // Producción: artículos en punto de reorden para avisar por WhatsApp (INTEGRACION_TOKEN).
      if (segments[0] === "integracion" && segments[1] === "reorden" && method === "GET") {
        const auth = request.headers.get("authorization") || "";
        const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
        if (!env.INTEGRACION_TOKEN || !timingSafeEqual(token, env.INTEGRACION_TOKEN)) return errorResponse(401, "No autorizado");
        return handleReorden(env, { buildState });
      }
      // Cotizaciones: FIX de Banxico más reciente y el vigente en cada fecha pedida (INTEGRACION_TOKEN).
      if (segments[0] === "integracion" && segments[1] === "tipo-cambio" && method === "GET") {
        const auth = request.headers.get("authorization") || "";
        const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
        if (!env.INTEGRACION_TOKEN || !timingSafeEqual(token, env.INTEGRACION_TOKEN)) return errorResponse(401, "No autorizado");
        const fechas = (url.searchParams.get("fechas") || "").split(",").filter((f) => /^\d{4}-\d{2}-\d{2}$/.test(f)).slice(0, 200);
        return jsonResponse(fixPorFechas(await listDocs(env, "tipos_cambio"), fechas));
      }
      if (segments[0] === "integracion") {
        return handleIntegracion(request, env, url, { getDoc, putDoc, listDocs, logActivity, catalogo: PROYECTOS_CAT });
      }
      // Acceso de solo lectura del bot de WhatsApp (su propia clave BOT_TOKEN).
      if (segments[0] === "bot") {
        return handleBot(request, env, url, {
          buildState,
          listDocs,
          base: { gastos: GASTOS_BASE, proyectos: PROYECTOS_CAT, proveedores: PROVEEDORES_CAT, categorias: CATEGORIAS_CAT },
        });
      }
      // Datos base de Excel: solo con sesión iniciada.
      if (segments.length === 1 && Object.prototype.hasOwnProperty.call(BASE_FILES, segments[0]) && method === "GET") {
        const profile = await getProfileFromRequest(request, env);
        if (!profile) return errorResponse(401, "No autenticado.");
        return new Response(JSON.stringify(BASE_FILES[segments[0]]), {
          headers: { "content-type": "application/json; charset=utf-8", "cache-control": "private, max-age=300" },
        });
      }
      if (segments.length === 2 && segments[0] === "api" && segments[1] === "login" && method === "POST") {
        return handleLogin(request, env);
      }
      if (segments.length === 2 && segments[0] === "api" && segments[1] === "logout" && method === "POST") {
        return handleLogoutRequest(request, env);
      }
      if (segments.length === 2 && segments[0] === "api" && segments[1] === "login-options" && method === "GET") {
        return handleLoginOptions(env);
      }
      if (segments.length === 2 && segments[0] === "api" && segments[1] === "me" && method === "GET") {
        const profile = await getProfileFromRequest(request, env);
        return profile ? jsonResponse({ profile }) : errorResponse(401, "Sin sesión.");
      }
      // Recibo de nómina en PDF con enlace firmado (lo descarga el bot de WhatsApp).
      if (segments.length === 3 && segments[0] === "recibo" && method === "GET") {
        return handleReciboGet(env, url, segments[1], segments[2]);
      }
      // Reenviar por WhatsApp los recibos de una semana pagada (o de un empleado). Módulo Nómina.
      if (segments.length === 3 && segments[0] === "api" && segments[1] === "nomina" && segments[2] === "recibos" && method === "POST") {
        const profile = await getProfileFromRequest(request, env);
        if (!profile) return errorResponse(401, "No autenticado.");
        if (!hasModule(profile, "nomina")) return errorResponse(403, "No tienes permiso del módulo Nómina.");
        let b;
        try { b = await request.json(); } catch (e) { return errorResponse(400, "JSON inválido."); }
        if (!b || typeof b.semana !== "string") return errorResponse(400, "Falta la semana.");
        return jsonResponse(await enviarRecibos(env, b.semana, typeof b.empId === "string" ? b.empId : null, { getDoc, putDoc, listDocs }));
      }
      // Carga a proyectos: horas de Producción de la semana y alta de los gastos de nómina. Módulo Nómina.
      if (segments.length === 3 && segments[0] === "api" && segments[1] === "nomina" && (segments[2] === "horas" || segments[2] === "cargar")) {
        const profile = await getProfileFromRequest(request, env);
        if (!profile) return errorResponse(401, "No autenticado.");
        if (!hasModule(profile, "nomina")) return errorResponse(403, "No tienes permiso del módulo Nómina.");
        if (segments[2] === "horas" && method === "GET") return jsonResponse(await horasProduccion(env, url));
        if (segments[2] === "cargar" && method === "POST") {
          let b;
          try { b = await request.json(); } catch (e) { return errorResponse(400, "JSON inválido."); }
          return jsonResponse(await cargarNomina(env, profile, b, { getDoc, putDoc, deleteDoc, listDocs, randomHex, logActivity }));
        }
        return errorResponse(405, "Método no soportado.");
      }
      if (segments.length === 3 && segments[0] === "api" && segments[1] === "nomina" && segments[2] === "produccion" && (method === "GET" || method === "POST")) {
        return handleNominaProduccion(request, env, method);
      }
      if (segments.length === 2 && segments[0] === "api" && segments[1] === "state" && method === "GET") {
        const profile = await getProfileFromRequest(request, env);
        if (!profile) return errorResponse(401, "No autenticado.");
        const state = await buildState(env);
        return jsonResponse(hasModule(profile, "nomina") ? await addNomina(env, state) : state);
      }
      if (segments.length === 2 && segments[0] === "api" && segments[1] === "activity-log" && method === "GET") {
        return handleActivityLog(request, env);
      }
      if (segments.length === 3 && segments[0] === "api" && segments[1] === "tipos-cambio" && segments[2] === "sync" && method === "POST") {
        return handleTiposCambioSync(request, env);
      }
      if (segments.length === 2 && segments[0] === "api" && segments[1] === "files" && method === "POST") {
        return handleFileUpload(request, env);
      }
      if (segments.length === 2 && segments[0] === "files" && method === "GET") {
        return handleFileServe(request, env, segments[1]);
      }
      if (segments.length === 3 && segments[0] === "api" && segments[1] === "files" && method === "DELETE") {
        return handleFileDelete(request, env, segments[2]);
      }
      if (segments[0] === "api" && segments[1] === "collections" && /^[a-z_]+$/.test(segments[2] || "")) {
        const collection = segments[2];
        if (segments.length === 3 && method === "POST") return handleCollectionWrite(request, env, collection, null, "POST");
        if (segments.length === 4 && (method === "PUT" || method === "PATCH" || method === "DELETE")) {
          return handleCollectionWrite(request, env, collection, segments[3], method);
        }
      }

      return errorResponse(404, "No encontrado.");
    } catch (err) {
      console.error(err);
      return errorResponse(500, "Error interno.");
    }
  },

  // Cron (ver [triggers] en wrangler.toml): trae el FIX del día de Banxico y,
  // de respaldo, surte los faltantes de material que ya tengan existencia.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      syncTiposCambio(env, null).then(
        (res) => console.log("tipos_cambio sync", JSON.stringify(res)),
        (err) => console.error("tipos_cambio sync failed", err)
      )
    );
    // Respaldo diario: Producción recibe a todos los empleados de Nómina (alta/baja), por si un aviso se perdió.
    ctx.waitUntil(listDocs(env, "nomina_empleados").then((rows) => syncProduccion(env, rows.map((r) => empleadoParaProduccion(r.id, r.data)))).then(
      (res) => console.log("empleados sync", JSON.stringify(res)),
      (err) => console.error("empleados sync failed", err)
    ));
    ctx.waitUntil(surtirFaltantes(env, SURTIR_DEPS(), null).then(
      (res) => console.log("surtir faltantes", JSON.stringify(res)),
      (err) => console.error("surtir faltantes failed", err)
    ));
  },
};
