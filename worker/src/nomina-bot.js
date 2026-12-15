// Nómina para el bot de WhatsApp (solo lectura): reporte semanal y el detalle
// de cómo se calcularon retardos y vacaciones de cada empleado. Las reglas son
// las mismas de la página (index.html, sección NÓMINA): si cambian allá, cambian aquí.
// Solo se consulta con BOT_TOKEN y el Portal de Producción decide quién puede verlo.

const NOM_ENTRADA_MIN = 7 * 60 + 30, NOM_TOLERANCIA = 15, NOM_BLOQUE = 480, NOM_HORAS_JORNADA = 9.5, NOM_TOLERANCIA_APERTURA = 5;
const NOM_DIAS = [["L", "lunes"], ["M", "martes"], ["X", "miércoles"], ["J", "jueves"], ["V", "viernes"]];
const NOM_ST = {
  A: { l: "Asistió", paga: true }, AJ: { l: "Asistió · retardo justificado", paga: true }, F: { l: "Falta", paga: false },
  V: { l: "Vacaciones", paga: true, vac: true }, FE: { l: "Festivo", paga: true }, P: { l: "Permiso con goce", paga: true },
  PS: { l: "Permiso sin goce", paga: false }, I: { l: "Incapacidad", paga: false },
};
const NOM_HORARIO_ANTES = { entrada: "07:30", comidaMin: 60 };
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const nomMin = (hhmm) => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || "").trim()); return m ? +m[1] * 60 + +m[2] : null; };
const hh = (min) => `${Math.floor(min / 60)}:${String(min % 60).padStart(2, "0")}`;
const entradaMin = (emp) => { const m = nomMin(emp && emp.entrada); return m === null ? NOM_ENTRADA_MIN : m; };

export function nomDiasLey(anios) { if (anios < 1) return 0; if (anios <= 5) return 12 + 2 * (anios - 1); return 22 + 2 * Math.floor((anios - 6) / 5); }
function aniversario(ingreso, anios) {
  const y = +ingreso.slice(0, 4) + anios; let md = ingreso.slice(5);
  if (md === "02-29" && !(y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0))) md = "02-28";
  return y + "-" + md;
}
function antiguedad(ingreso, fecha) { if (!ingreso) return 0; let n = 0; while (aniversario(ingreso, n + 1) <= fecha) n++; return n; }

/** Por día, la hora (min) en que abrió tarde quien tiene las llaves; null si abrió a tiempo. */
function apertura(lineas, empleados) {
  const out = {}, llaves = Object.keys(lineas || {}).filter((id) => empleados[id] && empleados[id].abreTaller);
  for (const [d] of NOM_DIAS) {
    let t = null;
    for (const id of llaves) { const x = (lineas[id].dias || {})[d] || {}; const m = x.st === "A" || x.st === "AJ" ? nomMin(x.e) : null; if (m !== null && (t === null || m < t)) t = m; }
    out[d] = t !== null && t - NOM_ENTRADA_MIN > NOM_TOLERANCIA ? t : null;
  }
  return out;
}

/** Cálculo de una línea con la explicación de cada día (misma lógica que nomCalc/nomRetardo de la página). */
export function calcLinea(emp, l, ap) {
  let dias = 0, retardo = 0, vac = 0; const porDia = [];
  for (const [d, nombre] of NOM_DIAS) {
    const x = (l.dias || {})[d] || { st: "A" }, s = NOM_ST[x.st] || NOM_ST.A;
    if (s.paga) dias++;
    if (s.vac) vac++;
    const dia = { dia: nombre, estado: s.l, sePaga: !!s.paga, entrada: x.e || null, salida: x.s || null, retardoMin: 0, explicacion: "" };
    const min = nomMin(x.e), base = entradaMin(emp), apDia = !emp.abreTaller && ap ? ap[d] : null;
    if (x.st === "AJ") dia.explicacion = "Retardo justificado: no cuenta minutos.";
    else if (x.st !== "A") dia.explicacion = s.vac ? "Descuenta 1 día de vacaciones." : s.paga ? "" : "Día sin pago.";
    else if (emp.horario === "abierto") dia.explicacion = "Horario abierto: no se le cuentan retardos.";
    else if (min === null) dia.explicacion = "Sin hora de entrada capturada: no se le cuenta retardo.";
    else if (apDia && min <= apDia + NOM_TOLERANCIA_APERTURA) dia.explicacion = `El taller se abrió tarde (${hh(apDia)}); llegó dentro de los ${NOM_TOLERANCIA_APERTURA} min de tolerancia: sin retardo.`;
    else if (min - base > NOM_TOLERANCIA) { dia.retardoMin = min - base; dia.explicacion = `Entró ${hh(min)}, después de la tolerancia (${hh(base + NOM_TOLERANCIA)}): cuentan ${min - base} min desde su hora de entrada (${hh(base)}).`; }
    else dia.explicacion = min > base ? `Entró ${hh(min)}, dentro de la tolerancia de ${NOM_TOLERANCIA} min: sin retardo.` : "A tiempo.";
    retardo += dia.retardoMin;
    porDia.push(dia);
  }
  const pu = Number(emp.pu) || 0, he = Number(l.he) || 0, pagoExtra = r2(he * (pu / NOM_HORAS_JORNADA) * 2);
  const otros = Number(l.otros) || 0, deduc = Number(l.deduc) || 0;
  return { calc: { dias, retardo, vac, he, pagoExtra, otros, deduc, sueldo: r2(dias * pu), total: r2(dias * pu + pagoExtra + otros - deduc) }, porDia };
}

const REGLAS = [
  "Semana de lunes a viernes. Sueldo = días pagados × pago por día.",
  `Retardos: la entrada es a las 7:30 (o la hora propia del empleado) con ${NOM_TOLERANCIA} min de tolerancia. Si entra después de la tolerancia, cuentan TODOS los minutos desde su hora de entrada (ej.: entrar 7:50 = 20 min).`,
  `Si quien tiene las llaves abrió tarde, los demás tienen hasta ${NOM_TOLERANCIA_APERTURA} min después de esa apertura sin retardo; si llegan más tarde cuentan desde su hora de entrada.`,
  "Retardo justificado (AJ), horario abierto o día sin hora de entrada: no cuentan minutos.",
  `MAC = minutos de retardo acumulados. Cada ${NOM_BLOQUE} min acumulados se descuenta 1 día de vacaciones y el contador sigue con lo que sobra (MR = minutos que faltan para el siguiente descuento). El saldo de vacaciones puede quedar negativo.`,
  `Horas extra: se pagan al doble del valor hora (pago por día ÷ ${NOM_HORAS_JORNADA} h).`,
  "Vacaciones (LFT 2023): en cada aniversario se asignan 12 días el primer año, +2 por año hasta 20 en el quinto, y después +2 cada 5 años (22 del año 6 al 10). Al cumplir años los días usados vuelven a cero; lo positivo que sobraba no se acumula y un saldo negativo se descuenta de los nuevos.",
  "Los retardos y vacaciones se aplican a los saldos cuando la semana se marca PAGADA; una semana sin pagar es un borrador y todavía no mueve saldos.",
];

/** Arma el reporte (puro). empleados: {id: data}; semanas: {id: doc}; hoy: AAAA-MM-DD; n: semanas más recientes. */
export function reporteNomina(empleados, semanas, hoy, n) {
  const ids = Object.keys(semanas).filter((s) => /^\d{4}-W\d{2}$/.test(s) && semanas[s] && semanas[s].lineas).sort().reverse().slice(0, n);
  const outSem = ids.map((sid) => {
    const d = semanas[sid], pagada = d.estado === "pagada", ap = apertura(d.lineas, empleados);
    const lineas = Object.keys(d.lineas).map((id) => {
      const l = d.lineas[id] || {}, e = empleados[id] || {};
      const emp = l.foto ? Object.assign({}, e, NOM_HORARIO_ANTES, l.foto) : e;
      const c = calcLinea(emp, l, ap);
      const s = pagada && l.despues ? l.despues : null;
      return {
        id, nombre: emp.nombre || id, categoria: emp.categoria || "", pagoPorDia: Number(emp.pu) || 0,
        ...(pagada && l.calc ? l.calc : c.calc),
        dias_detalle: c.porDia,
        saldosDespues: s ? { vacacionesDisponibles: r2(s.vacaciones), mac: s.mac, mr: NOM_BLOQUE - s.mac, diasDescontadosPorRetardosEstaSemana: s.penSemana || 0, vacacionesAbonadasPorAniversario: s.vacAbonadas || 0 } : null,
        observaciones: l.obs || "",
      };
    }).sort((a, b) => a.nombre.localeCompare(b.nombre));
    return {
      semana: sid, cw: "CW" + Number(sid.split("W")[1]), desde: d.desde, hasta: d.hasta,
      estado: pagada ? "pagada" : "borrador (sin pagar, aún no mueve saldos)", pagadaEn: d.pagadaEn || null,
      totalNomina: r2(lineas.reduce((t, x) => t + (x.total || 0), 0)), empleados: lineas.length, lineas,
    };
  });
  const outEmp = Object.keys(empleados).map((id) => {
    const e = empleados[id] || {}, anios = antiguedad(e.ingreso, hoy), mac = Number(e.mac) || 0;
    return {
      id, nombre: e.nombre || id, activo: e.activo !== false, categoria: e.categoria || "", puesto: e.puesto || "", area: e.area || "produccion",
      pagoPorDia: Number(e.pu) || 0, ingreso: e.ingreso || null, antiguedadAnios: anios,
      horaEntrada: nomMin(e.entrada) !== null ? e.entrada : "07:30", horario: e.horario === "abierto" ? "abierto" : "fijo", abreTaller: !!e.abreTaller,
      vacacionesDisponibles: r2(e.vacaciones), vacacionesAsignadasEsteAnio: Number(e.vacAsignadas) || 0,
      mac, mr: NOM_BLOQUE - mac, diasDescontadosPorRetardos: Number(e.diasPenalizados) || 0,
      ultimoAniversarioAbonado: e.ultimoAniversario || null,
      proximoAniversario: e.ingreso ? aniversario(e.ingreso, anios + 1) : null,
      diasQueLeTocanEnProximoAniversario: e.ingreso ? nomDiasLey(anios + 1) : null,
    };
  }).sort((a, b) => a.nombre.localeCompare(b.nombre));
  return { hoy, moneda: "MXN", reglas: REGLAS, empleados: outEmp, semanas: outSem };
}

export async function nominaBot(env, url, deps) {
  const n = Math.min(26, Math.max(1, parseInt(url.searchParams.get("semanas") || "8", 10) || 8));
  const toMap = (rows) => Object.fromEntries(rows.map((r) => [r.id, r.data]));
  const [emps, sems] = await Promise.all([deps.listDocs(env, "nomina_empleados"), deps.listDocs(env, "nomina_semanas")]);
  const hoy = new Date().toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
  return reporteNomina(toMap(emps), toMap(sems), hoy, n);
}
