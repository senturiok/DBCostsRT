// Entrada del Portal de Cotizaciones (servidor a servidor): al enviar un Sales
// Order a producción, crea o liga el proyecto en Compras. Protegido con el
// secreto INTEGRACION_TOKEN (distinto de los de solo lectura del bot).
//
// POST /integracion/proyectos { folio, internalName, projectName, nombresProduccion, tipo, tamano, cliente, cashPrice, actualizar?, stockProyecto? }
// - Si un proyecto ya tiene ese folio, lo regresa sin cambiar nada.
// - Si ya existe un proyecto activo sin folio que se llama como el nombre
//   interno, el de proyecto o la orden en Producción, lo liga.
// - Si no, lo crea (con " 2", " 3"… si el nombre ya lo usa otro remolque).
// Con { stock: true, nombre, tipo, tamano } (Portal de Producción, al crear una
// orden de stock) crea el proyecto con ese nombre, sin folio; si ya existe, lo deja.
// El folio queda en proyectos_info/<slug>.salesFolio y el cash price (TOTAL PROJECT
// PRICE de la cotización, USD) en .cashPriceUsd: Houston lo propone como precio de venta.

function json(data, status) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function sameToken(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Mismas reglas que normKey/slugify de index.html.
export function normKey(s) {
  if (!s) return "";
  return String(s).trim().toUpperCase().replace(/\s+/g, " ").replace(/\.+$/, "");
}
export function slugify(s) {
  return normKey(s).replace(/[^A-Z0-9_.~:@+-]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
}

const TAMANOS = ["8x12", "8x14", "8x16", "8x18", "8x20", "8x22", "8x24", "8x26", "8x28"];

/**
 * Decide qué hacer con el proyecto (pura, para probarla).
 * proyectos: { [key]: { key, info, estado } } con lo que hay hoy (sin eliminados).
 */
export function planProyecto(proyectos, input) {
  const conFolio = Object.values(proyectos).find((p) => p.info && p.info.salesFolio === input.folio);
  if (conFolio) return { accion: "existe", key: conFolio.key };

  const candidatos = [input.internalName, input.projectName, ...(input.nombresProduccion || [])].map(normKey).filter(Boolean);
  for (const k of candidatos) {
    const p = proyectos[k];
    if (p && !(p.info && p.info.salesFolio) && p.estado === "activo") return { accion: "ligar", key: k };
  }

  const base = candidatos[0];
  if (!base) return { accion: "error", error: "Falta el nombre del proyecto" };
  let key = base;
  for (let n = 2; proyectos[key]; n++) key = `${base} ${n}`;
  return { accion: "crear", key };
}

export async function handleIntegracion(request, env, url, deps) {
  const auth = request.headers.get("authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!env.INTEGRACION_TOKEN || !sameToken(token, env.INTEGRACION_TOKEN)) return json({ ok: false, error: "No autorizado" }, 401);
  if (url.pathname !== "/integracion/proyectos") return json({ ok: false, error: "not found" }, 404);
  if (request.method !== "POST") return json({ ok: false, error: "Método no permitido" }, 405);

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: "JSON inválido" }, 400);
  }
  const folio = String(body.folio || "").trim().toUpperCase();
  // Alta de una traila de stock desde Producción: todavía no hay Sales Order.
  const altaStock = body.stock === true;
  if (!altaStock && !/^[A-Z0-9]{6,20}$/.test(folio)) return json({ ok: false, error: "Folio inválido" }, 400);
  const tipo = ["CGT", "ICT"].includes(body.tipo) ? body.tipo : "";
  const tamano = TAMANOS.includes(body.tamano) ? body.tamano : "";

  const { getDoc, putDoc, listDocs, logActivity, catalogo } = deps;
  const [nuevos, infos, estados] = await Promise.all([listDocs(env, "proyectos_nuevos"), listDocs(env, "proyectos_info"), listDocs(env, "proyecto_estado")]);
  const infoBySlug = Object.fromEntries(infos.map((d) => [d.id, d.data]));
  const estadoBySlug = Object.fromEntries(estados.map((d) => [d.id, d.data]));
  const proyectos = {};
  const add = (key) => {
    const slug = slugify(key);
    const info = infoBySlug[slug] || null;
    if (info && info.eliminado) return;
    proyectos[key] = { key, info, estado: (estadoBySlug[slug] && estadoBySlug[slug].estado) || "activo" };
  };
  catalogo.filter((p) => p.es_valido).forEach((p) => add(p.key));
  nuevos.forEach((d) => d.data && d.data.key && add(d.data.key));

  if (altaStock) {
    const key = normKey(body.nombre);
    if (!key) return json({ ok: false, error: "Falta el nombre de la traila de stock" }, 400);
    const slugStock = slugify(key);
    if (proyectos[key]) {
      // Ya existe (alguien lo dio de alta a mano): solo se completan tipo y medida si faltan.
      const prev = infoBySlug[slugStock] || {};
      if ((tipo && !prev.tipoTraila) || (tamano && !prev.tamanoTraila)) {
        const info = Object.assign({}, prev, { nombre: prev.nombre || key, tipoTraila: prev.tipoTraila || tipo, tamanoTraila: prev.tamanoTraila || tamano, updatedAt: new Date().toISOString() });
        await putDoc(env, "proyectos_info", slugStock, info);
        await logActivity(env, { isMaster: false, nombre: "Portal de Producción" }, "PUT", "proyectos_info", slugStock, info);
      }
      return json({ ok: true, accion: "existe", proyecto: key });
    }
    const now = new Date().toISOString();
    const actor = { isMaster: false, nombre: "Portal de Producción" };
    const proy = { nombre: key, key, creadoEn: now, stock: true };
    await putDoc(env, "proyectos_nuevos", slugStock, proy);
    await logActivity(env, actor, "POST", "proyectos_nuevos", slugStock, proy);
    // Si el nombre lo usó antes un proyecto eliminado, la ficha empieza limpia.
    const info = { nombre: key, tipoTraila: tipo, tamanoTraila: tamano, updatedAt: now };
    await putDoc(env, "proyectos_info", slugStock, info);
    await logActivity(env, actor, "PUT", "proyectos_info", slugStock, info);
    return json({ ok: true, accion: "creado", proyecto: key });
  }

  const cashPriceIn = Number(body.cashPrice) > 0 ? Math.round(Number(body.cashPrice) * 100) / 100 : null;
  // Venta de una traila de stock: se liga su proyecto existente (HTX…) al Sales Order, sin crear otro.
  if (body.actualizar !== true && typeof body.stockProyecto === "string" && body.stockProyecto.trim()) {
    const key = body.stockProyecto.trim();
    const slugStock = slugify(key);
    const existe = nuevos.some((d) => d.data && d.data.key === key) || catalogo.some((p) => p.key === key);
    if (!existe) return json({ ok: false, error: `No existe en Compras el proyecto de stock ${key}.` }, 400);
    const prev = infoBySlug[slugStock] || {};
    if (prev.salesFolio && prev.salesFolio !== folio) return json({ ok: false, error: `El proyecto ${key} ya está ligado al Sales Order ${prev.salesFolio}.` }, 409);
    const info = Object.assign({}, prev, {
      nombre: prev.nombre || key,
      tipoTraila: tipo || prev.tipoTraila || "",
      tamanoTraila: tamano || prev.tamanoTraila || "",
      salesFolio: folio,
      cliente: (typeof body.cliente === "string" && body.cliente.trim()) || prev.cliente || "",
      cashPriceUsd: cashPriceIn || prev.cashPriceUsd || null,
      updatedAt: new Date().toISOString(),
    });
    await putDoc(env, "proyectos_info", slugStock, info);
    await logActivity(env, { isMaster: false, nombre: "Portal de Cotizaciones" }, "PUT", "proyectos_info", slugStock, info);
    return json({ ok: true, accion: "ligado_stock", proyecto: key });
  }

  // Actualización de un Sales Order ya enviado: el proyecto ligado a ese folio toma
  // tipo, medida, cliente y precio de contado nuevos. → { ok, accion: "actualizado", cambios }
  if (body.actualizar === true) {
    const ligado = infos.find((d) => d.data && d.data.salesFolio === folio && !d.data.eliminado);
    if (ligado) {
      const prev = ligado.data;
      const next = Object.assign({}, prev, {
        tipoTraila: tipo || prev.tipoTraila || "",
        tamanoTraila: tamano || prev.tamanoTraila || "",
        cliente: typeof body.cliente === "string" && body.cliente.trim() ? body.cliente.trim() : prev.cliente || "",
        cashPriceUsd: cashPriceIn || prev.cashPriceUsd || null,
      });
      const fmt = (n) => (n ? "$" + Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : "—");
      const cambios = [
        ["Tipo", prev.tipoTraila, next.tipoTraila],
        ["Medida", prev.tamanoTraila, next.tamanoTraila],
        ["Cliente", prev.cliente, next.cliente],
        ["Precio de contado", fmt(prev.cashPriceUsd), fmt(next.cashPriceUsd)],
      ].filter(([, a, b]) => String(a || "") !== String(b || "")).map(([l, a, b]) => `Compras · ${l}: ${a || "—"} → ${b || "—"}`);
      if (cambios.length) {
        next.updatedAt = new Date().toISOString();
        await putDoc(env, "proyectos_info", ligado.id, next);
        await logActivity(env, { isMaster: false, nombre: "Portal de Cotizaciones" }, "PUT", "proyectos_info", ligado.id, next);
      }
      return json({ ok: true, accion: cambios.length ? "actualizado" : "sin_cambios", proyecto: next.nombre || ligado.id, cambios });
    }
    // Una actualización nunca crea ni liga proyectos (Sales Orders anteriores al envío automático).
    return json({ ok: true, accion: "no_ligado", cambios: [] });
  }

  const nombresProduccion = Array.isArray(body.nombresProduccion) ? body.nombresProduccion.filter((n) => typeof n === "string") : [];
  const plan = planProyecto(proyectos, { folio, internalName: body.internalName, projectName: body.projectName, nombresProduccion });
  if (plan.accion === "error") return json({ ok: false, error: plan.error }, 400);
  const slug = slugify(plan.key);
  const cashPrice = Number(body.cashPrice) > 0 ? Math.round(Number(body.cashPrice) * 100) / 100 : null;
  if (plan.accion === "existe") {
    // Proyectos ligados antes de mandar el cash price: se completa solo si falta.
    const prev = (await getDoc(env, "proyectos_info", slug)) || {};
    if (cashPrice && !prev.cashPriceUsd) {
      const info = Object.assign({}, prev, { cashPriceUsd: cashPrice, updatedAt: new Date().toISOString() });
      await putDoc(env, "proyectos_info", slug, info);
      await logActivity(env, { isMaster: false, nombre: "Portal de Cotizaciones" }, "PUT", "proyectos_info", slug, info);
    }
    return json({ ok: true, accion: "existe", proyecto: plan.key });
  }

  const now = new Date().toISOString();
  const actor = { isMaster: false, nombre: "Portal de Cotizaciones" };
  if (plan.accion === "crear") {
    const proy = { nombre: plan.key, key: plan.key, creadoEn: now, salesFolio: folio };
    await putDoc(env, "proyectos_nuevos", slug, proy);
    await logActivity(env, actor, "POST", "proyectos_nuevos", slug, proy);
  }
  const prev = (await getDoc(env, "proyectos_info", slug)) || {};
  const info = Object.assign({}, prev, {
    nombre: prev.nombre || plan.key,
    tipoTraila: prev.tipoTraila || tipo,
    tamanoTraila: prev.tamanoTraila || tamano,
    salesFolio: folio,
    cliente: body.cliente || prev.cliente || "",
    cashPriceUsd: prev.cashPriceUsd || cashPrice,
    updatedAt: now,
  });
  await putDoc(env, "proyectos_info", slug, info);
  await logActivity(env, actor, "PUT", "proyectos_info", slug, info);
  return json({ ok: true, accion: plan.accion, proyecto: plan.key });
}

/**
 * FIX más reciente y, por cada fecha pedida, el vigente ese día (el último
 * publicado en esa fecha o antes: fines de semana y festivos usan el anterior).
 */
export function fixPorFechas(docs, fechas) {
  const lista = docs
    .map((d) => ({ fecha: d.id, fix: Number(d.data && d.data.fix) }))
    .filter((r) => r.fix > 0)
    .sort((a, b) => (a.fecha < b.fecha ? -1 : 1));
  const porFecha = {};
  for (const f of fechas) {
    let hit = null;
    for (const r of lista) {
      if (r.fecha > f) break;
      hit = r;
    }
    if (hit) porFecha[f] = hit;
  }
  return { ok: true, ultimo: lista.length ? lista[lista.length - 1] : null, porFecha };
}
