// Serveur complet : sert les pages du site (formulaire école + vue cuisine +
// facturation), enregistre les commandes dans Supabase (base de données
// persistante, qui survit aux redéploiements), et envoie les emails de
// confirmation via Brevo.
//
// Réglages via variables d'environnement dans Render :
// BREVO_API_KEY, SENDER_EMAIL, SENDER_NAME, KITCHEN_CODE,
// SUPABASE_URL, SUPABASE_SERVICE_KEY, KITCHEN_EMAIL (adresse qui reçoit une copie
// des emails école et les récapitulatifs de modification manuelle — facultative :
// si absente, ces copies/notifications sont simplement désactivées)

const express = require("express");
const cors = require("cors");
const path = require("path");
const crypto = require("crypto");
const { createClient } = require("@supabase/supabase-js");
const PDFDocument = require("pdfkit");

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);

const JOURS = [
  { id: "lundi", label: "Lundi" },
  { id: "mardi", label: "Mardi" },
  { id: "jeudi", label: "Jeudi" },
  { id: "vendredi", label: "Vendredi" },
];

// Vacances scolaires Wallonie 2026-2027 (mêmes dates que public/shared.js — dupliqué
// ici car ce fichier tourne côté serveur, sans accès au navigateur).
const HOLIDAYS_2026_2027 = [
  { label: "Toussaint", start: "2026-10-19", end: "2026-11-01" },
  { label: "Noël", start: "2026-12-21", end: "2027-01-03" },
  { label: "Carnaval", start: "2027-02-22", end: "2027-03-07" },
  { label: "Printemps", start: "2027-04-26", end: "2027-05-09" },
];

function isoDateUTC(d) {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

// Jours bloqués par la cuisine (formation, fermeture…), stockés dans la table
// Supabase "closures". Gardés en mémoire pour que holidayFor reste instantané ;
// rechargés au démarrage, après chaque ajout/suppression, et toutes les 5 minutes.
let CLOSURES = [];
async function loadClosures() {
  try {
    const { data, error } = await supabase.from("closures").select("*").order("start_date");
    if (error) throw error;
    CLOSURES = (data || []).map((c) => ({ id: c.id, start: c.start_date, end: c.end_date, label: c.label || "Fermeture" }));
  } catch (e) {
    // Table absente ou Supabase en pause : on continue sans jours bloqués plutôt que de planter.
    console.error("Chargement des jours bloqués impossible :", e.message);
  }
}
loadClosures();
setInterval(loadClosures, 5 * 60 * 1000);

// Renvoie { label, kind } si la date est un jour sans service : vacances scolaires
// (kind "vacances") ou jour bloqué par la cuisine (kind "fermeture"). Sinon null.
function holidayFor(date) {
  const iso = isoDateUTC(date);
  const h = HOLIDAYS_2026_2027.find((x) => iso >= x.start && iso <= x.end);
  if (h) return { label: h.label, kind: "vacances" };
  const c = CLOSURES.find((x) => iso >= x.start && iso <= x.end);
  if (c) return { label: c.label, kind: "fermeture" };
  return null;
}

// Échappe le texte libre tapé par une école avant de le mettre dans un email.
function escHtml(str) {
  return String(str || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// Raison pour laquelle un jour n'est PAS rectifiable (null s'il l'est encore).
function dayClosedReason(weekKey, dayId) {
  const closedDay = holidayFor(dateForDay(weekKey, dayId));
  if (closedDay) {
    return closedDay.kind === "fermeture"
      ? `pas de service ce jour-là (cuisine fermée : ${closedDay.label})`
      : `pas de service ce jour-là (vacances scolaires : ${closedDay.label})`;
  }
  if (!isDayCorrectionOpen(weekKey, dayId)) return "il est plus de 9h15 (la rectification est possible jusqu'à 9h15 le jour même)";
  return null;
}

// ---------- Utilitaires ----------
function hashCode(code) {
  return crypto.createHash("sha256").update(code.trim()).digest("hex");
}

function brusselsNow() {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Brussels",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date());
  const map = {};
  parts.forEach((p) => (map[p.type] = p.value));
  const dayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return { weekday: dayMap[map.weekday], hour: parseInt(map.hour, 10), minute: parseInt(map.minute, 10) };
}

function isCorrectionWindowOpen() {
  const { weekday, hour, minute } = brusselsNow();
  const schoolDays = [1, 2, 4, 5];
  if (!schoolDays.includes(weekday)) return false;
  return hour < 9 || (hour === 9 && minute <= 15);
}

function todayDayId() {
  const { weekday } = brusselsNow();
  const map = { 1: "lundi", 2: "mardi", 4: "jeudi", 5: "vendredi" };
  return map[weekday] || null;
}

// Heure actuelle à Bruxelles, en valeurs calendaires complètes (année/mois/jour/heure/minute).
function brusselsNowFull() {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Brussels",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date());
  const map = {};
  parts.forEach((p) => (map[p.type] = p.value));
  return {
    year: parseInt(map.year, 10),
    month: parseInt(map.month, 10),
    day: parseInt(map.day, 10),
    hour: parseInt(map.hour, 10),
    minute: parseInt(map.minute, 10),
  };
}

function toComparableKey({ year, month, day, hour, minute }) {
  return year * 100000000 + month * 1000000 + day * 10000 + hour * 100 + minute;
}

// Un jour donné (dans une semaine donnée) reste rectifiable jusqu'à 9h15,
// heure de Bruxelles, LE JOUR MÊME — pas seulement "aujourd'hui" : les jours
// à venir dans la semaine restent ouverts jusqu'à leur propre échéance.
function isDayCorrectionOpen(weekKey, dayId) {
  const dayDate = dateForDay(weekKey, dayId);
  const cutoff = toComparableKey({
    year: dayDate.getUTCFullYear(),
    month: dayDate.getUTCMonth() + 1,
    day: dayDate.getUTCDate(),
    hour: 9,
    minute: 15,
  });
  const now = toComparableKey(brusselsNowFull());
  return now <= cutoff;
}

// Lundi de la PROCHAINE semaine d'école à partir d'aujourd'hui (heure de
// Bruxelles) — utilisé pour le rappel de commande, pensé pour être déclenché
// le jeudi avant 15h (jamais le lundi de la semaine en cours).
function nextMondayWeekKey() {
  const full = brusselsNowFull();
  const today = new Date(Date.UTC(full.year, full.month - 1, full.day));
  const dow = today.getUTCDay(); // 0=dimanche .. 6=samedi
  const daysUntilMonday = ((1 - dow + 7) % 7) || 7; // toujours le lundi SUIVANT, jamais aujourd'hui
  const monday = new Date(today);
  monday.setUTCDate(today.getUTCDate() + daysUntilMonday);
  return getISOWeekKeyForDate(monday);
}

function getISOWeekKeyForDate(date) {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((d - yearStart) / 86400000 + 1) / 7);
  return `${d.getUTCFullYear()}-S${String(weekNo).padStart(2, "0")}`;
}

function mondayFromWeekKey(weekKey) {
  const [yearStr, weekStr] = weekKey.split("-S");
  const year = parseInt(yearStr, 10);
  const week = parseInt(weekStr, 10);
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const jan4Day = jan4.getUTCDay() || 7;
  const week1Monday = new Date(jan4);
  week1Monday.setUTCDate(jan4.getUTCDate() - (jan4Day - 1));
  const monday = new Date(week1Monday);
  monday.setUTCDate(week1Monday.getUTCDate() + (week - 1) * 7);
  return monday;
}

const DAY_OFFSET = { lundi: 0, mardi: 1, jeudi: 3, vendredi: 4 };

function dateForDay(weekKey, dayId) {
  const monday = mondayFromWeekKey(weekKey);
  const d = new Date(monday);
  d.setUTCDate(monday.getUTCDate() + (DAY_OFFSET[dayId] || 0));
  return d;
}

const MOIS_FR = ["Janvier", "Février", "Mars", "Avril", "Mai", "Juin", "Juillet", "Août", "Septembre", "Octobre", "Novembre", "Décembre"];
function monthLabelFr(month) {
  const [year, mo] = month.split("-").map((n) => parseInt(n, 10));
  return `${MOIS_FR[mo - 1]} ${year}`;
}

function monthKeyFor(date) {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
}

// Liste tous les jours scolaires (lundi/mardi/jeudi/vendredi) d'un mois "AAAA-MM",
// chacun avec sa date, son identifiant de jour et la semaine (weekKey) à laquelle
// il appartient — utile pour tout ce qui doit parcourir un mois jour par jour.
function schoolDaysInMonth(month) {
  const [year, mo] = month.split("-").map((n) => parseInt(n, 10));
  const firstDay = new Date(Date.UTC(year, mo - 1, 1));
  const lastDay = new Date(Date.UTC(year, mo, 0));
  const dayIdByDow = { 1: "lundi", 2: "mardi", 4: "jeudi", 5: "vendredi" };
  const days = [];
  for (let d = new Date(firstDay); d <= lastDay; d.setUTCDate(d.getUTCDate() + 1)) {
    const dayId = dayIdByDow[d.getUTCDay()];
    if (!dayId) continue;
    const date = new Date(d);
    days.push({ date, dayId, weekKey: getISOWeekKeyForDate(date) });
  }
  return days;
}

function emptyWeek() {
  return {
    lundi: { soupe: 0, maternelle: 0, primaire: 0, primairePlus: 0, dessert: 0 },
    mardi: { soupe: 0, maternelle: 0, primaire: 0, primairePlus: 0, dessert: 0 },
    jeudi: { soupe: 0, maternelle: 0, primaire: 0, primairePlus: 0, dessert: 0 },
    vendredi: { soupe: 0, maternelle: 0, primaire: 0, primairePlus: 0, dessert: 0 },
  };
}

// Calcule le dessert par défaut (1 par repas maternel/primaire/primaire+) pour
// chaque jour d'une semaine — utilisé uniquement à la création/rectification par
// l'école. Un ajustement manuel fait ensuite en cuisine (admin-edit) n'est jamais
// écrasé par cette fonction.
function autoFillDessert(week) {
  const result = {};
  JOURS.forEach((j) => {
    const d = week[j.id] || { soupe: 0, maternelle: 0, primaire: 0, primairePlus: 0 };
    const repas = Number(d.maternelle || 0) + Number(d.primaire || 0) + Number(d.primairePlus || 0);
    result[j.id] = { ...d, dessert: repas };
  });
  return result;
}

// ---------- Accès base de données (Supabase) ----------
async function getSchool(nameLower) {
  const { data, error } = await supabase.from("schools").select("*").eq("id", nameLower).maybeSingle();
  if (error) throw error;
  return data;
}

async function upsertSchool(nameLower, schoolName, codeHash, schoolEmail) {
  const fields = { id: nameLower, school_name: schoolName, code_hash: codeHash };
  if (schoolEmail) fields.school_email = schoolEmail;
  const { error } = await supabase.from("schools").upsert(fields);
  if (error) throw error;
}

// Normalise un nom d'école pour la comparaison : enlève les accents, les espaces
// en trop, et met en minuscule. "École Sainte-Anne" et "Ecole  Sainte-Anne"
// donnent ainsi la même valeur.
function normalizeSchoolName(name) {
  return String(name || "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ");
}

// Retrouve l'identifiant interne d'une école à partir du nom tapé, même si
// l'orthographe exacte (accents, espaces) diffère légèrement de celle utilisée
// lors de sa toute première commande. Si aucune école existante ne correspond
// (même approximativement), renvoie l'identifiant exact tel quel — une nouvelle
// école sera alors créée avec ce nom, comme avant.
async function resolveSchoolId(schoolName) {
  const exact = String(schoolName || "").trim().toLowerCase();
  const exactMatch = await getSchool(exact);
  if (exactMatch) return exact;
  const normalized = normalizeSchoolName(schoolName);
  const all = await getAllSchools();
  const found = all.find((s) => normalizeSchoolName(s.school_name) === normalized);
  return found ? found.id : exact;
}

// "*" plutôt qu'une liste de colonnes : ainsi la colonne parent_id (implantations)
// est récupérée si elle existe, sans rien casser si elle n'a pas encore été ajoutée.
async function getAllSchools() {
  const { data, error } = await supabase.from("schools").select("*").order("school_name");
  if (error) throw error;
  return data;
}

// ---------- Écoles à plusieurs implantations ----------
// Une école "groupe" (celle qui se connecte, avec son code et son email) peut
// avoir plusieurs implantations. Chaque implantation est une fiche école normale
// (nom "École — Implantation"), reliée au groupe par parent_id, avec le même code
// et le même email. Commandes, rectifications, PDF et alertes fonctionnent donc
// exactement comme pour n'importe quelle école, implantation par implantation.
const IMPL_SEP = " — ";

async function getChildren(parentId) {
  const { data, error } = await supabase.from("schools").select("*").eq("parent_id", parentId).order("school_name");
  if (error) throw error;
  return data || [];
}

// Nom court de l'implantation (sans le nom du groupe devant).
function implantationLabel(parent, child) {
  const prefix = parent.school_name + IMPL_SEP;
  return child.school_name.startsWith(prefix) ? child.school_name.slice(prefix.length) : child.school_name;
}

function implantationsPayload(parent, children) {
  return children.map((c) => ({ id: c.id, name: implantationLabel(parent, c), schoolName: c.school_name }));
}

// Vérifie le nom + code d'une école "groupe" (jamais une implantation elle-même).
async function authParent(schoolName, code) {
  if (!schoolName || !code) return { error: "Informations manquantes.", status: 400 };
  const nameLower = await resolveSchoolId(schoolName);
  const school = await getSchool(nameLower);
  if (!school || school.code_hash !== hashCode(code)) return { error: "Code incorrect pour cette école.", status: 401 };
  if (school.parent_id) return { error: "Connectez-vous avec le nom principal de l'école pour gérer les implantations.", status: 400 };
  return { school };
}

function cleanImplantationName(name) {
  return String(name || "").trim().replace(/\s+/g, " ").slice(0, 60);
}

function generateNewCode() {
  return String(crypto.randomInt(100000, 999999)); // code à 6 chiffres
}

// Le code est partagé par une école et toutes ses implantations : on le change
// partout d'un coup (si on part d'une implantation, on remonte au groupe).
async function setSchoolNewCode(nameLower, newCode) {
  const hash = hashCode(newCode);
  const school = await getSchool(nameLower);
  const topId = (school && school.parent_id) || nameLower;
  const { error } = await supabase.from("schools").update({ code_hash: hash }).eq("id", topId);
  if (error) throw error;
  const children = await getChildren(topId).catch(() => []);
  for (const c of children) {
    const { error: e2 } = await supabase.from("schools").update({ code_hash: hash }).eq("id", c.id);
    if (e2) throw e2;
  }
}

// Supprime définitivement une école : ses commandes, ses rectifications, et son
// accès. Irréversible — pensé pour nettoyer des écoles de test, pas pour un usage
// courant sur de vraies écoles.
// Supprime uniquement la fiche "annuaire" d'une école (accès/code), sans toucher
// à ses commandes ni rectifications. Utilisé après une fusion de doublon, une
// fois que ses commandes ont déjà été transférées vers l'autre fiche.
async function deleteSchoolRecordOnly(nameLower) {
  const { error } = await supabase.from("schools").delete().eq("id", nameLower);
  if (error) throw error;
}

async function deleteSchool(nameLower, schoolName) {
  const { error: e1 } = await supabase.from("orders").delete().eq("school_name_lower", nameLower);
  if (e1) throw e1;
  const { error: e2 } = await supabase.from("corrections").delete().ilike("school_name", schoolName);
  if (e2) throw e2;
  const { error: e3 } = await supabase.from("schools").delete().eq("id", nameLower);
  if (e3) throw e3;
}

// Supprime les commandes d'une école qui concernent un mois donné (au moins un
// jour de la semaine tombe dans ce mois), sans toucher à son compte/accès.
async function deleteOrdersForSchoolMonth(schoolName, month) {
  const { data, error } = await supabase.from("orders").select("id, week_key").ilike("school_name", schoolName);
  if (error) throw error;
  const idsToDelete = (data || [])
    .filter((r) => JOURS.some((j) => monthKeyFor(dateForDay(r.week_key, j.id)) === month))
    .map((r) => r.id);
  if (idsToDelete.length) {
    const { error: delErr } = await supabase.from("orders").delete().in("id", idsToDelete);
    if (delErr) throw delErr;
  }
}

async function deleteCorrectionById(id) {
  const { error } = await supabase.from("corrections").delete().eq("id", id);
  if (error) throw error;
}

async function deleteCorrectionsForMonth(month) {
  const { data, error } = await supabase.from("corrections").select("id, week_key, day_id");
  if (error) throw error;
  const idsToDelete = (data || []).filter((c) => monthKeyFor(dateForDay(c.week_key, c.day_id)) === month).map((c) => c.id);
  if (idsToDelete.length) {
    const { error: delErr } = await supabase.from("corrections").delete().in("id", idsToDelete);
    if (delErr) throw delErr;
  }
}

async function getOrder(weekKey, nameLower) {
  const { data, error } = await supabase
    .from("orders")
    .select("*")
    .eq("week_key", weekKey)
    .eq("school_name_lower", nameLower)
    .maybeSingle();
  if (error) throw error;
  return data;
}

async function upsertOrder(fields) {
  const { error } = await supabase.from("orders").upsert(fields, { onConflict: "week_key,school_name_lower" });
  if (error) throw error;
}

async function getOrdersForWeek(weekKey) {
  const { data, error } = await supabase.from("orders").select("*").eq("week_key", weekKey);
  if (error) throw error;
  return data;
}

async function getAllOrders() {
  const { data, error } = await supabase.from("orders").select("*");
  if (error) throw error;
  return data;
}

async function getOrdersForSchool(nameLower) {
  const { data, error } = await supabase.from("orders").select("*").eq("school_name_lower", nameLower);
  if (error) throw error;
  return data;
}

async function reassignOrderSchool(weekKey, fromNameLower, toNameLower, toSchoolName) {
  const { error } = await supabase
    .from("orders")
    .update({ school_name_lower: toNameLower, school_name: toSchoolName })
    .eq("week_key", weekKey)
    .eq("school_name_lower", fromNameLower);
  if (error) throw error;
}

async function reassignCorrectionsSchoolName(fromName, toName) {
  const { error } = await supabase.from("corrections").update({ school_name: toName }).eq("school_name", fromName);
  if (error) throw error;
}

async function reassignDessertSupplementsSchoolName(fromName, toName) {
  const { error } = await supabase.from("dessert_supplements").update({ school_name: toName }).eq("school_name", fromName);
  if (error) throw error;
}

async function logCorrection(entry) {
  const { error } = await supabase.from("corrections").insert(entry);
  if (error) throw error;
}

async function getAllCorrections() {
  const { data, error } = await supabase.from("corrections").select("*");
  if (error) throw error;
  return data;
}

async function getCorrectionsForWeek(weekKey) {
  const { data, error } = await supabase.from("corrections").select("*").eq("week_key", weekKey);
  if (error) throw error;
  return data;
}

// Suppléments dessert : historique d'entrées facturées manuellement par école et
// par mois, indépendant des commandes normales, jamais visible ni géré côté école.
// Chaque entrée peut être annulée individuellement (suppression de la ligne).
async function getDessertSupplementsForMonth(month) {
  const { data, error } = await supabase
    .from("dessert_supplements")
    .select("*")
    .eq("month", month)
    .order("created_at", { ascending: false });
  if (error) throw error;
  return data;
}

async function addDessertSupplementEntry(schoolName, month, quantity, note) {
  const { error } = await supabase.from("dessert_supplements").insert({ school_name: schoolName, month, quantity, note: note || null });
  if (error) throw error;
}

async function deleteDessertSupplementEntry(id) {
  const { error } = await supabase.from("dessert_supplements").delete().eq("id", id);
  if (error) throw error;
}

// ---------- Envoi d'email via Brevo ----------
async function sendConfirmationEmail({ schoolEmail, schoolName, weekLabel, week, comment }) {
  const lignes = JOURS.map((j) => {
    const d = week[j.id] || {};
    return `<tr>
      <td style="padding:6px 10px;border:1px solid #ddd">${j.label}</td>
      <td style="padding:6px 10px;border:1px solid #ddd">${d.soupe || 0} L</td>
      <td style="padding:6px 10px;border:1px solid #ddd">${d.maternelle || 0}</td>
      <td style="padding:6px 10px;border:1px solid #ddd">${d.primaire || 0}</td>
      <td style="padding:6px 10px;border:1px solid #ddd">${d.primairePlus || 0}</td>
    </tr>`;
  }).join("");

  const html = `
    <p>Bonjour,</p>
    <p>Voici la confirmation de votre commande pour la semaine du <strong>${weekLabel}</strong> :</p>
    <table style="border-collapse:collapse;font-family:sans-serif;font-size:14px">
      <tr style="background:#f2efe5">
        <th style="padding:6px 10px;border:1px solid #ddd">Jour</th>
        <th style="padding:6px 10px;border:1px solid #ddd">Soupe</th>
        <th style="padding:6px 10px;border:1px solid #ddd">Maternelle</th>
        <th style="padding:6px 10px;border:1px solid #ddd">Primaire</th>
        <th style="padding:6px 10px;border:1px solid #ddd">Primaire +</th>
      </tr>
      ${lignes}
    </table>
    ${comment ? `<p><strong>Commentaire :</strong> ${comment}</p>` : ""}
    <p>Merci de votre commande.</p>
  `;

  const res = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      "api-key": process.env.BREVO_API_KEY,
    },
    body: JSON.stringify({
      sender: { name: process.env.SENDER_NAME || "Restaurant", email: process.env.SENDER_EMAIL },
      to: [{ email: schoolEmail, name: schoolName }],
      ...(process.env.KITCHEN_EMAIL ? { cc: [{ email: process.env.KITCHEN_EMAIL }] } : {}),
      subject: `Confirmation de commande - ${schoolName} - semaine du ${weekLabel}`,
      htmlContent: html,
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Brevo a refusé l'envoi : ${errText}`);
  }
  return res.json();
}

// Un seul email récapitulatif pour plusieurs semaines commandées d'un coup.
async function sendMultiConfirmationEmail({ schoolEmail, schoolName, orders, comment }) {
  const th = "padding:6px 10px;border:1px solid #ddd";
  const blocs = orders
    .map((o) => {
      const lignes = JOURS.map((j) => {
        const d = o.week[j.id] || {};
        return `<tr><td style="${th}">${j.label}</td><td style="${th}">${d.soupe || 0} L</td><td style="${th}">${d.maternelle || 0}</td><td style="${th}">${d.primaire || 0}</td><td style="${th}">${d.primairePlus || 0}</td></tr>`;
      }).join("");
      return `<p style="margin-top:18px"><strong>Semaine du ${o.weekLabel}</strong></p>
      <table style="border-collapse:collapse;font-family:sans-serif;font-size:14px">
        <tr style="background:#f2efe5"><th style="${th}">Jour</th><th style="${th}">Soupe</th><th style="${th}">Maternelle</th><th style="${th}">Primaire</th><th style="${th}">Primaire +</th></tr>
        ${lignes}
      </table>`;
    })
    .join("");
  const html = `<p>Bonjour,</p>
    <p>Voici la confirmation de votre commande pour <strong>${orders.length} semaine(s)</strong> :</p>
    ${blocs}
    ${comment ? `<p><strong>Commentaire :</strong> ${comment}</p>` : ""}
    <p>Merci de votre commande.</p>`;

  const res = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json", "api-key": process.env.BREVO_API_KEY },
    body: JSON.stringify({
      sender: { name: process.env.SENDER_NAME || "Restaurant", email: process.env.SENDER_EMAIL },
      to: [{ email: schoolEmail, name: schoolName }],
      ...(process.env.KITCHEN_EMAIL ? { cc: [{ email: process.env.KITCHEN_EMAIL }] } : {}),
      subject: `Confirmation de commande - ${schoolName} - ${orders.length} semaine(s)`,
      htmlContent: html,
    }),
  });
  if (!res.ok) throw new Error(`Brevo a refusé l'envoi : ${await res.text()}`);
  return res.json();
}

async function sendNewCodeEmail({ schoolEmail, schoolName, newCode }) {
  const html = `
    <p>Bonjour,</p>
    <p>Votre code d'accès pour <strong>${schoolName}</strong> a été réinitialisé à votre demande.</p>
    <p>Votre nouveau code d'accès est :</p>
    <p style="font-size:22px;font-weight:bold;letter-spacing:2px;background:#f2efe5;padding:10px 16px;display:inline-block;border-radius:8px">${newCode}</p>
    <p>Utilisez-le lors de votre prochaine connexion pour retrouver vos commandes.</p>
    <p>Merci.</p>
  `;

  const res = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      "api-key": process.env.BREVO_API_KEY,
    },
    body: JSON.stringify({
      sender: { name: process.env.SENDER_NAME || "Restaurant", email: process.env.SENDER_EMAIL },
      to: [{ email: schoolEmail, name: schoolName }],
      subject: `Nouveau code d'accès - ${schoolName}`,
      htmlContent: html,
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Brevo a refusé l'envoi : ${errText}`);
  }
  return res.json();
}

async function sendCorrectionEmail({ schoolEmail, schoolName, dayLabel, delta, newValues }) {
  const fmtDelta = (v) => (v > 0 ? `+${v}` : `${v}`);
  const html = `
    <p>Bonjour,</p>
    <p>Une rectification a été prise en compte pour <strong>${dayLabel}</strong> :</p>
    <table style="border-collapse:collapse;font-family:sans-serif;font-size:14px">
      <tr style="background:#f2efe5">
        <th style="padding:6px 10px;border:1px solid #ddd"></th>
        <th style="padding:6px 10px;border:1px solid #ddd">Soupe</th>
        <th style="padding:6px 10px;border:1px solid #ddd">Maternelle</th>
        <th style="padding:6px 10px;border:1px solid #ddd">Primaire</th>
        <th style="padding:6px 10px;border:1px solid #ddd">Primaire +</th>
      </tr>
      <tr>
        <td style="padding:6px 10px;border:1px solid #ddd">Rectification</td>
        <td style="padding:6px 10px;border:1px solid #ddd">${fmtDelta(delta.soupe)}</td>
        <td style="padding:6px 10px;border:1px solid #ddd">${fmtDelta(delta.maternelle)}</td>
        <td style="padding:6px 10px;border:1px solid #ddd">${fmtDelta(delta.primaire)}</td>
        <td style="padding:6px 10px;border:1px solid #ddd">${fmtDelta(delta.primairePlus)}</td>
      </tr>
      <tr>
        <td style="padding:6px 10px;border:1px solid #ddd"><strong>Nouveau total du jour</strong></td>
        <td style="padding:6px 10px;border:1px solid #ddd">${newValues.soupe} L</td>
        <td style="padding:6px 10px;border:1px solid #ddd">${newValues.maternelle}</td>
        <td style="padding:6px 10px;border:1px solid #ddd">${newValues.primaire}</td>
        <td style="padding:6px 10px;border:1px solid #ddd">${newValues.primairePlus}</td>
      </tr>
    </table>
    <p>Merci.</p>
  `;

  const res = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      "api-key": process.env.BREVO_API_KEY,
    },
    body: JSON.stringify({
      sender: { name: process.env.SENDER_NAME || "Restaurant", email: process.env.SENDER_EMAIL },
      to: [{ email: schoolEmail, name: schoolName }],
      ...(process.env.KITCHEN_EMAIL ? { cc: [{ email: process.env.KITCHEN_EMAIL }] } : {}),
      subject: `Rectification de commande - ${schoolName} - ${dayLabel}`,
      htmlContent: html,
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Brevo a refusé l'envoi : ${errText}`);
  }
  return res.json();
}

// Email envoyé quand une rectification demandée par une école n'a pas pu être
// prise en compte : l'école reçoit la raison, la cuisine est en copie et voit
// ce que l'école voulait changer.
async function sendCorrectionRefusedEmail({ schoolEmail, schoolName, reason, dayLabel, delta, message }) {
  const kitchenEmail = process.env.KITCHEN_EMAIL;
  if (!schoolEmail && !kitchenEmail) return false;
  const fieldLabels = [["soupe", "Soupe"], ["maternelle", "Maternelle"], ["primaire", "Primaire"], ["primairePlus", "Primaire +"]];
  const demande = delta
    ? fieldLabels
        .map(([k, l]) => (Number(delta[k] || 0) ? `${l} : ${Number(delta[k]) > 0 ? "+" : ""}${Number(delta[k])}` : null))
        .filter(Boolean)
        .join(" · ")
    : "";
  const html = `
    <p>Bonjour,</p>
    <p>Votre demande de rectification${dayLabel ? ` pour <strong>${escHtml(dayLabel)}</strong>` : ""} n'a <strong>pas pu être prise en compte</strong>.</p>
    <p><strong>Raison :</strong> ${escHtml(reason)}.</p>
    ${demande ? `<p><strong>Changement demandé :</strong> ${escHtml(demande)}</p>` : ""}
    ${message ? `<p><strong>Votre message :</strong><br>${escHtml(message).replace(/\n/g, "<br>")}</p>` : ""}
    <p>Notre équipe en est informée. En cas d'urgence, appelez-nous au 0473 77 53 23 ou au 0483 59 45 77 (SMS si pas de réponse).</p>
    <p>Merci.</p>
  `;
  const to = schoolEmail ? [{ email: schoolEmail, name: schoolName }] : [{ email: kitchenEmail }];
  const cc = schoolEmail && kitchenEmail ? [{ email: kitchenEmail }] : null;
  const res = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json", "api-key": process.env.BREVO_API_KEY },
    body: JSON.stringify({
      sender: { name: process.env.SENDER_NAME || "Restaurant", email: process.env.SENDER_EMAIL },
      to,
      ...(cc ? { cc } : {}),
      subject: `Rectification non prise en compte - ${schoolName}${dayLabel ? ` - ${dayLabel}` : ""}`,
      htmlContent: html,
    }),
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Brevo a refusé l'envoi : ${errText}`);
  }
  return true;
}

// Email envoyé quand une modification manuelle a été faite depuis la Cuisine.
// Via "Modifier" / "commande manquante" (à la demande de l'école) : envoyé à
// l'école, cuisine en copie. Via l'encodage mensuel : cuisine seule. Liste chaque jour touché, par semaine, avec les valeurs avant → après.
async function sendAdminEditKitchenEmail({ schoolName, allChangedDays, schoolEmail }) {
  const kitchenEmail = process.env.KITCHEN_EMAIL;
  if (!allChangedDays.length) return;
  if (!kitchenEmail && !schoolEmail) return;

  const fieldLabels = [
    ["soupe", "Soupe"],
    ["maternelle", "Maternelle"],
    ["primaire", "Primaire"],
    ["primairePlus", "Primaire +"],
    ["dessert", "Dessert"],
  ];

  const lignes = allChangedDays
    .map((d) => {
      const parts = fieldLabels
        .map(([key, label]) => {
          const delta = Number(d.delta[key] || 0);
          if (!delta) return null;
          return `${label} : ${d.oldValues[key] || 0} → ${d.newValues[key] || 0}`;
        })
        .filter(Boolean)
        .join(" · ");
      return `<tr>
        <td style="padding:6px 10px;border:1px solid #ddd">${d.weekKey}</td>
        <td style="padding:6px 10px;border:1px solid #ddd">${d.dayLabel}</td>
        <td style="padding:6px 10px;border:1px solid #ddd">${parts}</td>
      </tr>`;
    })
    .join("");

  const html = `
    <p>Bonjour,</p>
    ${schoolEmail
      ? `<p>Comme convenu, notre équipe a modifié votre commande pour <strong>${schoolName}</strong>. Voici les changements :</p>`
      : `<p>Une modification manuelle vient d'être enregistrée depuis la Cuisine pour <strong>${schoolName}</strong> (aucun email école connu : l'école n'a pas été notifiée) :</p>`}
    <table style="border-collapse:collapse;font-family:sans-serif;font-size:14px">
      <tr style="background:#f2efe5">
        <th style="padding:6px 10px;border:1px solid #ddd">Semaine</th>
        <th style="padding:6px 10px;border:1px solid #ddd">Jour</th>
        <th style="padding:6px 10px;border:1px solid #ddd">Changements</th>
      </tr>
      ${lignes}
    </table>
    ${schoolEmail ? "<p>Si quelque chose ne correspond pas, contactez-nous rapidement.</p><p>Merci.</p>" : ""}
  `;

  const res = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      "api-key": process.env.BREVO_API_KEY,
    },
    body: JSON.stringify({
      sender: { name: process.env.SENDER_NAME || "Restaurant", email: process.env.SENDER_EMAIL },
      to: schoolEmail ? [{ email: schoolEmail, name: schoolName }] : [{ email: kitchenEmail }],
      ...(schoolEmail && kitchenEmail ? { cc: [{ email: kitchenEmail }] } : {}),
      subject: schoolEmail ? `Modification de votre commande - ${schoolName}` : `Modification manuelle cuisine - ${schoolName}`,
      htmlContent: html,
    }),
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Brevo a refusé l'envoi (copie cuisine) : ${errText}`);
  }
  return res.json();
}

async function sendReminderEmail({ schoolEmail, schoolName, weekLabel, missingImplantations }) {
  const missingHtml = missingImplantations && missingImplantations.length
    ? `<p>Implantation(s) encore sans commande : <strong>${missingImplantations.join(", ")}</strong>.</p>`
    : "";
  const html = `
    <p>Bonjour,</p>
    <p>Petit rappel : nous n'avons pas encore reçu votre commande pour la semaine du <strong>${weekLabel}</strong>.</p>
    ${missingHtml}
    <p>La date limite est fixée à <strong>aujourd'hui, jeudi à 15h</strong> — il vous reste donc environ 2 heures pour la passer.</p>
    <p>Merci de vous connecter dès que possible pour l'encoder.</p>
  `;
  const res = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      "api-key": process.env.BREVO_API_KEY,
    },
    body: JSON.stringify({
      sender: { name: process.env.SENDER_NAME || "Restaurant", email: process.env.SENDER_EMAIL },
      to: [{ email: schoolEmail, name: schoolName }],
      ...(process.env.KITCHEN_EMAIL ? { cc: [{ email: process.env.KITCHEN_EMAIL }] } : {}),
      subject: `Rappel - commande non reçue - semaine du ${weekLabel}`,
      htmlContent: html,
    }),
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Brevo a refusé l'envoi : ${errText}`);
  }
  return res.json();
}

// Rappel automatique 2h avant la clôture (jeudi 15h) aux écoles qui n'ont pas
// encore commandé pour la semaine suivante. Pensé pour être déclenché par un
// service externe gratuit (ex. cron-job.org) qui "sonne" cette URL chaque jeudi
// à 13h, heure de Bruxelles — voir la documentation fournie pour la configurer.
// Protégé par un secret dédié (CRON_SECRET), différent du code cuisine, car
// cette adresse doit pouvoir être appelée publiquement par ce service externe.
app.get("/api/cron/send-reminders", async (req, res) => {
  try {
    const secret = req.query.secret;
    if (!process.env.CRON_SECRET || secret !== process.env.CRON_SECRET) {
      return res.status(401).json({ ok: false, error: "Accès refusé." });
    }

    const weekKey = nextMondayWeekKey();
    const monday = mondayFromWeekKey(weekKey);

    // Semaine suivante entièrement en vacances : il n'y a rien à commander, donc
    // aucun rappel. Le prochain rappel partira le jeudi qui précède la première
    // semaine d'école qui suit.
    const allHoliday = JOURS.every((j) => {
      const d = new Date(monday);
      d.setUTCDate(monday.getUTCDate() + (DAY_OFFSET[j.id] || 0));
      return holidayFor(d);
    });
    if (allHoliday) {
      return res.json({ ok: true, skipped: true, reason: "Semaine suivante sans service (vacances scolaires ou cuisine fermée)", weekKey, remindersSent: 0, smsSent: 0 });
    }

    const friday = new Date(monday);
    friday.setUTCDate(monday.getUTCDate() + 4);
    const fmt = (d) => `${String(d.getUTCDate()).padStart(2, "0")}/${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
    const weekLabel = `${fmt(monday)} au ${fmt(friday)}`;

    const schools = await getAllSchools();
    const existingOrders = await getOrdersForWeek(weekKey);
    const orderedIds = new Set(existingOrders.map((o) => o.school_name_lower));
    // Écoles à plusieurs implantations : un seul rappel, envoyé à l'école, qui
    // liste les implantations encore sans commande. Les implantations elles-mêmes
    // ne reçoivent jamais de rappel séparé.
    const childrenByParent = {};
    schools.forEach((s) => {
      if (s.parent_id) (childrenByParent[s.parent_id] = childrenByParent[s.parent_id] || []).push(s);
    });
    const toRemind = [];
    schools.forEach((s) => {
      if (s.parent_id || !s.school_email) return;
      const kids = childrenByParent[s.id];
      if (kids && kids.length) {
        const missing = kids.filter((k) => !orderedIds.has(k.id)).map((k) => implantationLabel(s, k));
        if (missing.length) toRemind.push({ ...s, missingImplantations: missing });
      } else if (!orderedIds.has(s.id)) {
        toRemind.push(s);
      }
    });

    let remindersSent = 0;
    const errors = [];
    for (const s of toRemind) {
      try {
        await sendReminderEmail({ schoolEmail: s.school_email, schoolName: s.school_name, weekLabel, missingImplantations: s.missingImplantations });
        remindersSent++;
      } catch (e) {
        errors.push({ schoolName: s.school_name, error: e.message });
      }
    }

    res.json({ ok: true, weekKey, weekLabel, remindersSent, totalMissing: toRemind.length, errors });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "Erreur serveur, réessayez." });
  }
});

// ---------- API ----------

app.post("/api/access", async (req, res) => {
  try {
    const { schoolName, code, schoolEmail } = req.body || {};
    if (!schoolName || !code) {
      return res.status(400).json({ ok: false, error: "Nom d'école et code requis." });
    }
    const nameLower = await resolveSchoolId(schoolName);
    const hash = hashCode(code);
    const school = await getSchool(nameLower);

    if (school) {
      // École déjà connue : le code doit correspondre, sans aucune exception,
      // même juste après une réinitialisation (le nouveau code est alors déjà
      // fixé et envoyé par email — il ne peut jamais être choisi librement ici).
      if (school.code_hash !== hash) {
        return res.status(401).json({ ok: false, error: "Code incorrect pour cette école." });
      }
      // On garde le nom tel qu'enregistré (pas celui tapé, qui peut différer d'un
      // accent) pour ne jamais casser le lien avec les implantations.
      if (schoolEmail) await upsertSchool(nameLower, school.school_name, hash, schoolEmail.trim());
    } else {
      // Toute première commande de cette école : ce code devient son code d'accès.
      await upsertSchool(nameLower, schoolName.trim(), hash, schoolEmail ? schoolEmail.trim() : null);
    }

    // École à plusieurs implantations : on renvoie la liste, et on garde l'email
    // des implantations aligné sur celui de l'école (confirmations, rectifications).
    let implantations = [];
    if (school && !school.parent_id) {
      const children = await getChildren(nameLower).catch(() => []);
      if (children.length && schoolEmail) {
        for (const c of children) {
          if (c.school_email !== schoolEmail.trim()) {
            await supabase.from("schools").update({ school_email: schoolEmail.trim() }).eq("id", c.id);
          }
        }
      }
      implantations = implantationsPayload(school, children);
    }
    res.json({ ok: true, schoolName: school ? school.school_name : schoolName.trim(), implantations });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "Erreur serveur, réessayez." });
  }
});

app.post("/api/orders", async (req, res) => {
  try {
    const { schoolName, schoolEmail, code, weekKey, weekLabel, week, comment } = req.body || {};
    if (!schoolName || !schoolEmail || !code || !weekKey || !week) {
      return res.status(400).json({ ok: false, error: "Informations manquantes." });
    }
    const nameLower = await resolveSchoolId(schoolName);
    const hash = hashCode(code);
    const school = await getSchool(nameLower);

    if (school && school.code_hash !== hash) {
      return res.status(401).json({ ok: false, error: "Code incorrect pour cette école." });
    }
    if (!school) {
      await upsertSchool(nameLower, schoolName.trim(), hash);
    }

    const weekWithDessert = autoFillDessert(week);
    // Sécurité supplémentaire : aucun repas n'est jamais enregistré un jour de
    // vacances scolaires, même si la requête a contourné l'interface.
    JOURS.forEach((j) => {
      if (holidayFor(dateForDay(weekKey, j.id))) {
        weekWithDessert[j.id] = { soupe: 0, maternelle: 0, primaire: 0, primairePlus: 0, dessert: 0 };
      }
    });

    await upsertOrder({
      week_key: weekKey,
      school_name_lower: nameLower,
      school_name: schoolName.trim(),
      school_email: schoolEmail.trim(),
      week: weekWithDessert,
      comment: comment || "",
      submitted_at: new Date().toISOString(),
    });

    let emailSent = false;
    let emailError = null;
    try {
      await sendConfirmationEmail({ schoolEmail: schoolEmail.trim(), schoolName: schoolName.trim(), weekLabel, week, comment });
      emailSent = true;
    } catch (e) {
      emailError = e.message;
    }

    res.json({ ok: true, emailSent, emailError });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "Erreur serveur, réessayez." });
  }
});

app.post("/api/orders/multi", async (req, res) => {
  try {
    const { schoolName, schoolEmail, code, orders, comment } = req.body || {};
    if (!schoolName || !schoolEmail || !code || !Array.isArray(orders) || !orders.length) {
      return res.status(400).json({ ok: false, error: "Informations manquantes." });
    }
    if (orders.length > 12) {
      return res.status(400).json({ ok: false, error: "Trop de semaines d'un coup." });
    }
    const nameLower = await resolveSchoolId(schoolName);
    const hash = hashCode(code);
    const school = await getSchool(nameLower);
    if (school && school.code_hash !== hash) {
      return res.status(401).json({ ok: false, error: "Code incorrect pour cette école." });
    }
    if (!school) await upsertSchool(nameLower, schoolName.trim(), hash);

    // Chaque semaine garde sa propre échéance : jeudi 15h (Bruxelles) de la semaine précédente.
    const nowKey = toComparableKey(brusselsNowFull());
    const saved = [];
    const refused = [];
    for (const o of orders) {
      if (!o || !o.weekKey || !o.week) continue;
      const monday = dateForDay(o.weekKey, "lundi");
      const thursday = new Date(monday);
      thursday.setUTCDate(monday.getUTCDate() - 4);
      const deadlineKey = toComparableKey({
        year: thursday.getUTCFullYear(),
        month: thursday.getUTCMonth() + 1,
        day: thursday.getUTCDate(),
        hour: 15,
        minute: 0,
      });
      if (nowKey > deadlineKey) {
        refused.push({ weekKey: o.weekKey, reason: "échéance dépassée" });
        continue;
      }
      const weekWithDessert = autoFillDessert(o.week);
      JOURS.forEach((j) => {
        if (holidayFor(dateForDay(o.weekKey, j.id))) {
          weekWithDessert[j.id] = { soupe: 0, maternelle: 0, primaire: 0, primairePlus: 0, dessert: 0 };
        }
      });
      await upsertOrder({
        week_key: o.weekKey,
        school_name_lower: nameLower,
        school_name: schoolName.trim(),
        school_email: schoolEmail.trim(),
        week: weekWithDessert,
        comment: comment || "",
        submitted_at: new Date().toISOString(),
      });
      saved.push({ weekKey: o.weekKey, weekLabel: o.weekLabel || o.weekKey, week: weekWithDessert });
    }

    let emailSent = false;
    let emailError = null;
    if (saved.length) {
      try {
        await sendMultiConfirmationEmail({ schoolEmail: schoolEmail.trim(), schoolName: schoolName.trim(), orders: saved, comment });
        emailSent = true;
      } catch (e) {
        emailError = e.message;
      }
    }
    res.json({ ok: true, savedCount: saved.length, refused, emailSent, emailError });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "Erreur serveur, réessayez." });
  }
});

// ---------- Implantations (gérées par l'école elle-même) ----------

app.post("/api/implantations/add", async (req, res) => {
  try {
    const { schoolName, code, name } = req.body || {};
    const auth = await authParent(schoolName, code);
    if (auth.error) return res.status(auth.status).json({ ok: false, error: auth.error });
    const parent = auth.school;
    const implName = cleanImplantationName(name);
    if (!implName) return res.status(400).json({ ok: false, error: "Donnez un nom à l'implantation." });

    const children = await getChildren(parent.id);
    if (children.length >= 10) return res.status(400).json({ ok: false, error: "Maximum 10 implantations." });
    const fullName = parent.school_name + IMPL_SEP + implName;
    const id = fullName.toLowerCase();
    const existingId = await resolveSchoolId(fullName);
    if (await getSchool(existingId)) {
      return res.status(409).json({ ok: false, error: "Une implantation porte déjà ce nom." });
    }
    const { error } = await supabase.from("schools").insert({
      id,
      school_name: fullName,
      code_hash: parent.code_hash,
      school_email: parent.school_email || null,
      parent_id: parent.id,
    });
    if (error) throw error;
    const updated = await getChildren(parent.id);
    res.json({ ok: true, implantations: implantationsPayload(parent, updated) });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "Erreur serveur, réessayez." });
  }
});

// Renomme une implantation : tout son historique (commandes, rectifications,
// suppléments dessert) suit le nouveau nom, rien n'est perdu.
app.post("/api/implantations/rename", async (req, res) => {
  try {
    const { schoolName, code, id, name } = req.body || {};
    const auth = await authParent(schoolName, code);
    if (auth.error) return res.status(auth.status).json({ ok: false, error: auth.error });
    const parent = auth.school;
    const child = await getSchool(id);
    if (!child || child.parent_id !== parent.id) return res.status(404).json({ ok: false, error: "Implantation introuvable." });
    const implName = cleanImplantationName(name);
    if (!implName) return res.status(400).json({ ok: false, error: "Donnez un nom à l'implantation." });

    const newFullName = parent.school_name + IMPL_SEP + implName;
    const newId = newFullName.toLowerCase();
    if (newFullName === child.school_name) {
      return res.json({ ok: true, implantations: implantationsPayload(parent, await getChildren(parent.id)) });
    }
    if (newId !== child.id) {
      const clashId = await resolveSchoolId(newFullName);
      if (clashId !== child.id && (await getSchool(clashId))) {
        return res.status(409).json({ ok: false, error: "Une implantation porte déjà ce nom." });
      }
    }

    if (newId === child.id) {
      // Seule la casse change : simple mise à jour du nom affiché.
      const { error } = await supabase.from("schools").update({ school_name: newFullName }).eq("id", child.id);
      if (error) throw error;
    } else {
      const { error: e1 } = await supabase.from("schools").insert({
        id: newId,
        school_name: newFullName,
        code_hash: child.code_hash,
        school_email: child.school_email,
        parent_id: parent.id,
      });
      if (e1) throw e1;
      const { error: e2 } = await supabase
        .from("orders")
        .update({ school_name_lower: newId, school_name: newFullName })
        .eq("school_name_lower", child.id);
      if (e2) throw e2;
      await deleteSchoolRecordOnly(child.id);
    }
    await supabase.from("orders").update({ school_name: newFullName }).eq("school_name_lower", newId);
    await reassignCorrectionsSchoolName(child.school_name, newFullName);
    await reassignDessertSupplementsSchoolName(child.school_name, newFullName);

    res.json({ ok: true, implantations: implantationsPayload(parent, await getChildren(parent.id)) });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "Erreur serveur, réessayez." });
  }
});

// Supprime une implantation, uniquement si elle n'a encore jamais rien commandé
// (sinon l'historique de facturation serait perdu : c'est alors la cuisine qui gère).
app.post("/api/implantations/delete", async (req, res) => {
  try {
    const { schoolName, code, id } = req.body || {};
    const auth = await authParent(schoolName, code);
    if (auth.error) return res.status(auth.status).json({ ok: false, error: auth.error });
    const parent = auth.school;
    const child = await getSchool(id);
    if (!child || child.parent_id !== parent.id) return res.status(404).json({ ok: false, error: "Implantation introuvable." });
    const orders = await getOrdersForSchool(child.id);
    if (orders.length) {
      return res.status(409).json({
        ok: false,
        error: "Cette implantation a déjà des commandes : elle ne peut pas être supprimée d'ici. Contactez la cuisine.",
      });
    }
    await deleteSchoolRecordOnly(child.id);
    res.json({ ok: true, implantations: implantationsPayload(parent, await getChildren(parent.id)) });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "Erreur serveur, réessayez." });
  }
});

// Email de confirmation unique pour une commande groupée (toutes les implantations,
// une ou plusieurs semaines), envoyé à l'école avec copie cuisine.
async function sendGroupConfirmationEmail({ schoolEmail, schoolName, saved, comment }) {
  const th = "padding:6px 10px;border:1px solid #ddd";
  const byWeek = {};
  saved.forEach((s) => {
    if (!byWeek[s.weekKey]) byWeek[s.weekKey] = { weekLabel: s.weekLabel, items: [] };
    byWeek[s.weekKey].items.push(s);
  });
  const blocs = Object.keys(byWeek)
    .sort()
    .map((wk) => {
      const w = byWeek[wk];
      const tables = w.items
        .map((it) => {
          const lignes = JOURS.map((j) => {
            const d = it.week[j.id] || {};
            return `<tr><td style="${th}">${j.label}</td><td style="${th}">${d.soupe || 0} L</td><td style="${th}">${d.maternelle || 0}</td><td style="${th}">${d.primaire || 0}</td><td style="${th}">${d.primairePlus || 0}</td></tr>`;
          }).join("");
          return `<p style="margin:12px 0 4px"><strong>📍 ${it.implantation}</strong></p>
          <table style="border-collapse:collapse;font-family:sans-serif;font-size:14px">
            <tr style="background:#f2efe5"><th style="${th}">Jour</th><th style="${th}">Soupe</th><th style="${th}">Maternelle</th><th style="${th}">Primaire</th><th style="${th}">Primaire +</th></tr>
            ${lignes}
          </table>`;
        })
        .join("");
      return `<h3 style="margin-top:22px;font-family:sans-serif">Semaine du ${w.weekLabel}</h3>${tables}`;
    })
    .join("");
  const weeksCount = Object.keys(byWeek).length;
  const html = `<p>Bonjour,</p>
    <p>Voici la confirmation de votre commande${weeksCount > 1 ? ` pour <strong>${weeksCount} semaines</strong>` : ""}, implantation par implantation :</p>
    ${blocs}
    ${comment ? `<p><strong>Commentaire :</strong> ${comment}</p>` : ""}
    <p>Merci de votre commande.</p>`;

  const res = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json", "api-key": process.env.BREVO_API_KEY },
    body: JSON.stringify({
      sender: { name: process.env.SENDER_NAME || "Restaurant", email: process.env.SENDER_EMAIL },
      to: [{ email: schoolEmail, name: schoolName }],
      ...(process.env.KITCHEN_EMAIL ? { cc: [{ email: process.env.KITCHEN_EMAIL }] } : {}),
      subject: `Confirmation de commande - ${schoolName}` + (weeksCount > 1 ? ` - ${weeksCount} semaines` : ` - semaine du ${saved[0].weekLabel}`),
      htmlContent: html,
    }),
  });
  if (!res.ok) throw new Error(`Brevo a refusé l'envoi : ${await res.text()}`);
  return res.json();
}

// Commande groupée : l'école envoie en une fois les quantités de chacune de ses
// implantations, pour une ou plusieurs semaines. Chaque implantation est
// enregistrée comme une commande normale ; un seul email récapitulatif part.
app.post("/api/orders/group", async (req, res) => {
  try {
    const { schoolName, schoolEmail, code, orders, comment } = req.body || {};
    if (!schoolEmail || !Array.isArray(orders) || !orders.length) {
      return res.status(400).json({ ok: false, error: "Informations manquantes." });
    }
    if (orders.length > 120) return res.status(400).json({ ok: false, error: "Trop de lignes d'un coup." });
    const auth = await authParent(schoolName, code);
    if (auth.error) return res.status(auth.status).json({ ok: false, error: auth.error });
    const parent = auth.school;
    const children = await getChildren(parent.id);
    const childById = Object.fromEntries(children.map((c) => [c.id, c]));

    const nowKey = toComparableKey(brusselsNowFull());
    const saved = [];
    const refused = [];
    const skippedEmpty = [];
    for (const o of orders) {
      if (!o || !o.weekKey || !o.week || !o.schoolId) continue;
      const child = childById[o.schoolId];
      if (!child) {
        refused.push({ weekKey: o.weekKey, reason: "implantation inconnue" });
        continue;
      }
      const label = implantationLabel(parent, child);
      // Même échéance que partout ailleurs : jeudi 15h (Bruxelles) de la semaine précédente.
      const monday = dateForDay(o.weekKey, "lundi");
      const thursday = new Date(monday);
      thursday.setUTCDate(monday.getUTCDate() - 4);
      const deadlineKey = toComparableKey({
        year: thursday.getUTCFullYear(),
        month: thursday.getUTCMonth() + 1,
        day: thursday.getUTCDate(),
        hour: 15,
        minute: 0,
      });
      if (nowKey > deadlineKey) {
        refused.push({ weekKey: o.weekKey, implantation: label, reason: "échéance dépassée" });
        continue;
      }
      const weekWithDessert = autoFillDessert(o.week);
      JOURS.forEach((j) => {
        if (holidayFor(dateForDay(o.weekKey, j.id))) {
          weekWithDessert[j.id] = { soupe: 0, maternelle: 0, primaire: 0, primairePlus: 0, dessert: 0 };
        }
      });
      const totalRepas = JOURS.reduce((acc, j) => {
        const d = weekWithDessert[j.id];
        return acc + Number(d.maternelle || 0) + Number(d.primaire || 0) + Number(d.primairePlus || 0) + Number(d.soupe || 0);
      }, 0);
      // Implantation laissée à zéro : on n'enregistre rien (pour ne pas créer de
      // fausse commande vide), sauf s'il existait déjà une commande à remplacer.
      if (!totalRepas && !(await getOrder(o.weekKey, child.id))) {
        skippedEmpty.push({ weekKey: o.weekKey, implantation: label });
        continue;
      }
      await upsertOrder({
        week_key: o.weekKey,
        school_name_lower: child.id,
        school_name: child.school_name,
        school_email: schoolEmail.trim(),
        week: weekWithDessert,
        comment: comment || "",
        submitted_at: new Date().toISOString(),
      });
      saved.push({ weekKey: o.weekKey, weekLabel: o.weekLabel || o.weekKey, implantation: label, week: weekWithDessert });
    }

    let emailSent = false;
    let emailError = null;
    if (saved.length) {
      try {
        await sendGroupConfirmationEmail({ schoolEmail: schoolEmail.trim(), schoolName: parent.school_name, saved, comment });
        emailSent = true;
      } catch (e) {
        emailError = e.message;
      }
    }
    res.json({
      ok: true,
      savedCount: saved.length,
      savedWeeks: [...new Set(saved.map((s) => s.weekKey))].length,
      refused,
      skippedEmpty,
      emailSent,
      emailError,
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "Erreur serveur, réessayez." });
  }
});

// Commandes déjà enregistrées pour chaque implantation d'une école, sur une
// semaine donnée (pour pré-remplir et savoir ce qui est déjà commandé).
app.post("/api/orders/group-mine", async (req, res) => {
  try {
    const { schoolName, code, weekKeys } = req.body || {};
    const auth = await authParent(schoolName, code);
    if (auth.error) return res.status(auth.status).json({ ok: false, error: auth.error });
    const children = await getChildren(auth.school.id);
    const keys = Array.isArray(weekKeys) ? weekKeys.slice(0, 20) : [];
    const result = {};
    for (const wk of keys) {
      const rows = await getOrdersForWeek(wk);
      result[wk] = {};
      children.forEach((c) => {
        const row = rows.find((r) => r.school_name_lower === c.id);
        result[wk][c.id] = row ? { week: row.week, comment: row.comment } : null;
      });
    }
    res.json({ ok: true, orders: result });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "Erreur serveur, réessayez." });
  }
});

app.post("/api/orders/mine", async (req, res) => {
  try {
    const { schoolName, code, weekKey } = req.body || {};
    if (!schoolName || !code || !weekKey) {
      return res.status(400).json({ ok: false, error: "Informations manquantes." });
    }
    const nameLower = await resolveSchoolId(schoolName);
    const hash = hashCode(code);
    const school = await getSchool(nameLower);

    if (!school || school.code_hash !== hash) {
      return res.status(401).json({ ok: false, error: "Code incorrect pour cette école." });
    }

    const row = await getOrder(weekKey, nameLower);
    const order = row
      ? { schoolName: row.school_name, schoolEmail: row.school_email, week: row.week, comment: row.comment }
      : null;

    const days = JOURS.map((j) => ({
      id: j.id,
      label: j.label,
      editable: isDayCorrectionOpen(weekKey, j.id) && !holidayFor(dateForDay(weekKey, j.id)),
      closedReason: dayClosedReason(weekKey, j.id),
      date: dateForDay(weekKey, j.id).toISOString(),
    }));

    res.json({
      ok: true,
      order,
      days,
      currentWeekKey: getISOWeekKeyForDate(new Date()),
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "Erreur serveur, réessayez." });
  }
});

app.post("/api/orders/correction", async (req, res) => {
  try {
    const { schoolName, code, dayId, delta } = req.body || {};
    if (!schoolName || !code || !dayId || !delta) {
      return res.status(400).json({ ok: false, error: "Informations manquantes." });
    }

    const weekKey = getISOWeekKeyForDate(new Date());

    if (!JOURS.some((j) => j.id === dayId)) {
      return res.status(400).json({ ok: false, error: "Jour invalide." });
    }

    // Le code est vérifié AVANT tout refus : un email de refus ne part jamais
    // pour quelqu'un qui n'a pas le bon code.
    const nameLower = await resolveSchoolId(schoolName);
    const hash = hashCode(code);
    const school = await getSchool(nameLower);
    if (!school || school.code_hash !== hash) {
      return res.status(401).json({ ok: false, error: "Code incorrect pour cette école." });
    }

    const row = await getOrder(weekKey, nameLower);
    const dayLabel = JOURS.find((j) => j.id === dayId)?.label || dayId;
    const reason = !row
      ? "aucune commande n'a été passée pour cette semaine, il n'y a donc rien à rectifier"
      : dayClosedReason(weekKey, dayId);

    if (reason) {
      let refusalEmailSent = false;
      try {
        refusalEmailSent = await sendCorrectionRefusedEmail({
          schoolEmail: (row && row.school_email) || school.school_email,
          schoolName: (row && row.school_name) || school.school_name,
          reason,
          dayLabel,
          delta,
        });
      } catch (e) {
        console.error("Échec email refus rectification :", e.message);
      }
      const msg = reason.charAt(0).toUpperCase() + reason.slice(1);
      return res.status(403).json({ ok: false, error: `Rectification impossible : ${msg}.`, refusalEmailSent });
    }

    const week = row.week || emptyWeek();
    const dayValues = week[dayId] || { soupe: 0, maternelle: 0, primaire: 0, primairePlus: 0, dessert: 0 };
    const newMaternelle = Math.max(0, Number(dayValues.maternelle || 0) + Number(delta.maternelle || 0));
    const newPrimaire = Math.max(0, Number(dayValues.primaire || 0) + Number(delta.primaire || 0));
    const newPrimairePlus = Math.max(0, Number(dayValues.primairePlus || 0) + Number(delta.primairePlus || 0));
    const newValues = {
      soupe: Math.max(0, Number(dayValues.soupe || 0) + Number(delta.soupe || 0)),
      maternelle: newMaternelle,
      primaire: newPrimaire,
      primairePlus: newPrimairePlus,
      // Le dessert suit toujours automatiquement le nombre de repas (1 par repas) :
      // aucune saisie manuelle n'est nécessaire ni possible ici. Les suppléments
      // dessert (au-delà d'1 par repas) se gèrent séparément en Facturation.
      dessert: newMaternelle + newPrimaire + newPrimairePlus,
    };
    // Le delta réellement journalisé pour le dessert reflète ce changement automatique,
    // pour que l'historique (cuisine/facturation) montre la bonne valeur avant/après.
    const appliedDelta = { ...delta, dessert: newValues.dessert - Number(dayValues.dessert || 0) };
    week[dayId] = newValues;

    await upsertOrder({
      week_key: weekKey,
      school_name_lower: nameLower,
      school_name: row.school_name,
      school_email: row.school_email,
      week,
      comment: row.comment,
      submitted_at: row.submitted_at,
    });

    await logCorrection({
      school_name: row.school_name,
      week_key: weekKey,
      day_id: dayId,
      delta: appliedDelta,
      new_values: { ...newValues, __source: "ecole" },
    });

    let emailSent = false;
    let emailError = null;
    try {
      await sendCorrectionEmail({ schoolEmail: row.school_email, schoolName: row.school_name, dayLabel, delta, newValues });
      emailSent = true;
    } catch (e) {
      emailError = e.message;
    }

    res.json({ ok: true, newValues, emailSent, emailError });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "Erreur serveur, réessayez." });
  }
});

// Demande de rectification envoyée par une école alors que plus rien n'est
// rectifiable (heure dépassée, pas de commande, vacances). Rien n'est modifié :
// l'école reçoit la raison par email, la cuisine est en copie avec son message.
// La raison est toujours recalculée ici (jamais reprise du navigateur).
app.post("/api/orders/correction-request", async (req, res) => {
  try {
    const { schoolName, code, message } = req.body || {};
    if (!schoolName || !code) {
      return res.status(400).json({ ok: false, error: "Informations manquantes." });
    }
    const nameLower = await resolveSchoolId(schoolName);
    const school = await getSchool(nameLower);
    if (!school || school.code_hash !== hashCode(code)) {
      return res.status(401).json({ ok: false, error: "Code incorrect pour cette école." });
    }
    const weekKey = getISOWeekKeyForDate(new Date());
    const row = await getOrder(weekKey, nameLower);
    let reason;
    if (!row) {
      reason = "aucune commande n'a été passée pour cette semaine, il n'y a donc rien à rectifier";
    } else {
      const reasons = JOURS.map((j) => dayClosedReason(weekKey, j.id));
      if (reasons.some((r) => !r)) {
        return res.status(409).json({ ok: false, error: "Certains jours sont encore rectifiables : utilisez le formulaire ci-dessus." });
      }
      reason = reasons.some((r) => r.startsWith("il est plus de 9h15"))
        ? "plus aucun jour n'est rectifiable cette semaine (chaque jour se ferme à 9h15 le jour même)"
        : reasons[0];
    }
    const cleanMessage = String(message || "").trim().slice(0, 1000);
    let refusalEmailSent = false;
    try {
      refusalEmailSent = await sendCorrectionRefusedEmail({
        schoolEmail: (row && row.school_email) || school.school_email,
        schoolName: (row && row.school_name) || school.school_name,
        reason,
        message: cleanMessage,
      });
    } catch (e) {
      console.error("Échec email demande de rectification :", e.message);
    }
    res.json({ ok: true, reason, refusalEmailSent });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "Erreur serveur, réessayez." });
  }
});

// Applique des modifications de quantités (partielles ou complètes) pour une école
// et une semaine données. Si aucune commande n'existe encore pour cette école cette
// semaine-là (ex. école qui a oublié de commander), elle est créée à la volée à
// partir de l'annuaire des écoles. weekUpdates peut ne contenir que certains jours :
// les jours absents ne sont pas modifiés (utile pour l'encodage mensuel, qui ne
// touche que les jours sélectionnés).
async function applyAdminDayEdits(schoolName, weekKey, weekUpdates) {
  const nameLower = await resolveSchoolId(schoolName);
  const row = await getOrder(weekKey, nameLower);
  let schoolEmailFallback = null;
  if (!row) {
    const school = await getSchool(nameLower);
    schoolEmailFallback = (school && school.school_email) || null;
  }
  const finalSchoolName = row ? row.school_name : schoolName.trim();
  const oldWeek = (row && row.week) || emptyWeek();
  const mergedWeek = {};
  const changedDays = []; // renvoyé à l'appelant pour notifier la cuisine par email
  for (const j of JOURS) {
    const oldV = oldWeek[j.id] || { soupe: 0, maternelle: 0, primaire: 0, primairePlus: 0, dessert: 0 };
    const providedV = weekUpdates[j.id] || oldV;
    // Le dessert suit toujours automatiquement le nombre de repas (1 par repas),
    // quelle que soit la valeur envoyée : aucune saisie manuelle n'est prise en
    // compte ici. Les suppléments dessert se gèrent séparément en Facturation.
    const repas = Number(providedV.maternelle || 0) + Number(providedV.primaire || 0) + Number(providedV.primairePlus || 0);
    const newV = { ...providedV, dessert: repas };
    mergedWeek[j.id] = newV;
    const delta = {
      soupe: Number(newV.soupe || 0) - Number(oldV.soupe || 0),
      maternelle: Number(newV.maternelle || 0) - Number(oldV.maternelle || 0),
      primaire: Number(newV.primaire || 0) - Number(oldV.primaire || 0),
      primairePlus: Number(newV.primairePlus || 0) - Number(oldV.primairePlus || 0),
      dessert: Number(newV.dessert || 0) - Number(oldV.dessert || 0),
    };
    const hasChange = Object.values(delta).some((v) => v !== 0);
    if (hasChange) {
      await logCorrection({
        school_name: finalSchoolName,
        week_key: weekKey,
        day_id: j.id,
        delta,
        new_values: { ...newV, __source: "cuisine" },
      });
      changedDays.push({ weekKey, dayId: j.id, dayLabel: j.label, oldValues: oldV, newValues: newV, delta });
    }
  }
  await upsertOrder({
    week_key: weekKey,
    school_name_lower: nameLower,
    school_name: finalSchoolName,
    school_email: row ? row.school_email : schoolEmailFallback,
    week: mergedWeek,
    comment: row ? row.comment : "",
    submitted_at: row ? row.submitted_at : null,
  });
  return { schoolName: finalSchoolName, changedDays, schoolEmail: row ? row.school_email : schoolEmailFallback };
}

// Modification manuelle des quantités par la cuisine (correction d'un bug signalé
// par une école, ou encodage d'une commande oubliée). Si l'école n'a rien commandé
// cette semaine-là, la commande est créée. Chaque changement est journalisé comme
// une rectification, pour apparaître dans l'historique de facturation et l'alerte
// "⚠️ Attention" côté cuisine.
app.post("/api/orders/admin-edit", async (req, res) => {
  try {
    const { code, schoolName, weekKey, week } = req.body || {};
    if (!process.env.KITCHEN_CODE || code !== process.env.KITCHEN_CODE) {
      return res.status(401).json({ ok: false, error: "Code cuisine incorrect." });
    }
    if (!schoolName || !weekKey || !week) {
      return res.status(400).json({ ok: false, error: "Informations manquantes." });
    }
    const { schoolName: finalSchoolName, changedDays, schoolEmail } = await applyAdminDayEdits(schoolName, weekKey, week);
    let kitchenEmailSent = false;
    let schoolEmailSent = false;
    try {
      // Modification faite à la demande de l'école : elle reçoit la confirmation,
      // la cuisine est en copie.
      await sendAdminEditKitchenEmail({ schoolName: finalSchoolName, allChangedDays: changedDays, schoolEmail });
      kitchenEmailSent = changedDays.length > 0;
      schoolEmailSent = changedDays.length > 0 && !!schoolEmail;
    } catch (e) {
      console.error("Échec email (admin-edit) :", e.message);
    }
    res.json({ ok: true, kitchenEmailSent, schoolEmailSent });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "Erreur serveur, réessayez." });
  }
});

// Encodage en masse pour une école sur plusieurs semaines d'un coup (proposition
// d'encodage pour un mois entier). "days" est une liste de jours à encoder, chacun
// rattaché à sa semaine (weekKey) ; un jour absent de la liste (retiré par la
// cuisine avant validation) n'est pas touché.
app.post("/api/orders/admin-bulk-month", async (req, res) => {
  try {
    const { code, schoolName, days } = req.body || {};
    if (!process.env.KITCHEN_CODE || code !== process.env.KITCHEN_CODE) {
      return res.status(401).json({ ok: false, error: "Code cuisine incorrect." });
    }
    if (!schoolName || !Array.isArray(days) || !days.length) {
      return res.status(400).json({ ok: false, error: "Informations manquantes." });
    }
    const byWeek = {};
    for (const d of days) {
      if (!d || !d.weekKey || !d.dayId) continue;
      if (holidayFor(dateForDay(d.weekKey, d.dayId))) continue; // sécurité : jamais un jour de vacances
      if (!byWeek[d.weekKey]) byWeek[d.weekKey] = {};
      byWeek[d.weekKey][d.dayId] = {
        soupe: Number(d.soupe || 0),
        maternelle: Number(d.maternelle || 0),
        primaire: Number(d.primaire || 0),
        primairePlus: Number(d.primairePlus || 0),
        dessert: Number(d.dessert || 0),
      };
    }
    const weekKeys = Object.keys(byWeek);
    let finalSchoolName = schoolName.trim();
    const allChangedDays = [];
    for (const weekKey of weekKeys) {
      const result = await applyAdminDayEdits(schoolName, weekKey, byWeek[weekKey]);
      finalSchoolName = result.schoolName;
      allChangedDays.push(...result.changedDays);
    }
    let kitchenEmailSent = false;
    try {
      await sendAdminEditKitchenEmail({ schoolName: finalSchoolName, allChangedDays });
      kitchenEmailSent = allChangedDays.length > 0;
    } catch (e) {
      console.error("Échec email cuisine (bulk-month) :", e.message);
    }
    res.json({ ok: true, weeksUpdated: weekKeys.length, kitchenEmailSent });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "Erreur serveur, réessayez." });
  }
});

// Annuaire des écoles (nom + email), pour la page Facturation.
app.get("/api/schools", async (req, res) => {
  try {
    const { code } = req.query;
    if (!process.env.KITCHEN_CODE || code !== process.env.KITCHEN_CODE) {
      return res.status(401).json({ ok: false, error: "Code cuisine incorrect." });
    }
    const schools = await getAllSchools();
    res.json({
      ok: true,
      schools: schools.map((s) => ({ id: s.id, schoolName: s.school_name, schoolEmail: s.school_email || null, parentId: s.parent_id || null })),
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "Erreur serveur, réessayez." });
  }
});

// Réinitialise le code d'accès d'une école (elle en choisira un nouveau à sa
// prochaine connexion). Les codes eux-mêmes ne sont jamais récupérables : ils
// sont enregistrés chiffrés (à sens unique), pas en clair.
app.post("/api/schools/reset-code", async (req, res) => {
  try {
    const { code, schoolName } = req.body || {};
    if (!process.env.KITCHEN_CODE || code !== process.env.KITCHEN_CODE) {
      return res.status(401).json({ ok: false, error: "Code cuisine incorrect." });
    }
    if (!schoolName) {
      return res.status(400).json({ ok: false, error: "Nom d'école manquant." });
    }
    const nameLower = await resolveSchoolId(schoolName);
    const school = await getSchool(nameLower);
    if (!school) {
      return res.status(404).json({ ok: false, error: "École introuvable." });
    }
    if (!school.school_email) {
      return res.status(400).json({
        ok: false,
        error: "Aucun email connu pour cette école — impossible d'envoyer le nouveau code en sécurité. Demandez-lui de se connecter une fois avec son code habituel (son email se synchronisera automatiquement), puis réessayez.",
      });
    }

    const newCode = generateNewCode();
    await setSchoolNewCode(nameLower, newCode);
    // Pour une implantation, le code est celui de l'école principale : on l'annonce sous ce nom-là.
    const parent = school.parent_id ? await getSchool(school.parent_id) : null;
    const target = parent || school;
    await sendNewCodeEmail({ schoolEmail: target.school_email || school.school_email, schoolName: target.school_name, newCode });

    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "Erreur serveur, réessayez." });
  }
});

// Supprime une école et tout son historique (commandes, rectifications).
// Irréversible — prévu pour nettoyer des écoles de test.
app.post("/api/schools/delete", async (req, res) => {
  try {
    const { code, schoolName } = req.body || {};
    if (!process.env.KITCHEN_CODE || code !== process.env.KITCHEN_CODE) {
      return res.status(401).json({ ok: false, error: "Code cuisine incorrect." });
    }
    if (!schoolName) {
      return res.status(400).json({ ok: false, error: "Nom d'école manquant." });
    }
    const nameLower = await resolveSchoolId(schoolName);
    const school = await getSchool(nameLower);
    if (!school) {
      return res.status(404).json({ ok: false, error: "École introuvable." });
    }
    const children = await getChildren(nameLower).catch(() => []);
    if (children.length) {
      return res.status(409).json({
        ok: false,
        error: `Cette école a ${children.length} implantation(s). Supprimez d'abord chaque implantation, puis l'école.`,
      });
    }
    await deleteSchool(nameLower, school.school_name);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "Erreur serveur, réessayez." });
  }
});

// Supprime les commandes d'une école pour un mois donné (garde son accès actif).
app.post("/api/billing/delete-school-month", async (req, res) => {
  try {
    const { code, schoolName, month } = req.body || {};
    if (!process.env.KITCHEN_CODE || code !== process.env.KITCHEN_CODE) {
      return res.status(401).json({ ok: false, error: "Code cuisine incorrect." });
    }
    if (!schoolName || !month) {
      return res.status(400).json({ ok: false, error: "Informations manquantes." });
    }
    await deleteOrdersForSchoolMonth(schoolName, month);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "Erreur serveur, réessayez." });
  }
});

// Supprime une seule rectification (juste sa ligne dans l'historique).
app.post("/api/billing/delete-correction", async (req, res) => {
  try {
    const { code, id } = req.body || {};
    if (!process.env.KITCHEN_CODE || code !== process.env.KITCHEN_CODE) {
      return res.status(401).json({ ok: false, error: "Code cuisine incorrect." });
    }
    if (!id) {
      return res.status(400).json({ ok: false, error: "Identifiant manquant." });
    }
    await deleteCorrectionById(id);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "Erreur serveur, réessayez." });
  }
});

// Supprime toutes les rectifications d'un mois donné, en une fois.
app.post("/api/billing/delete-corrections-month", async (req, res) => {
  try {
    const { code, month } = req.body || {};
    if (!process.env.KITCHEN_CODE || code !== process.env.KITCHEN_CODE) {
      return res.status(401).json({ ok: false, error: "Code cuisine incorrect." });
    }
    if (!month) {
      return res.status(400).json({ ok: false, error: "Mois manquant." });
    }
    await deleteCorrectionsForMonth(month);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "Erreur serveur, réessayez." });
  }
});

// Enregistre le nombre de desserts "supplément" facturés manuellement pour une
// école, un mois donné. Totalement indépendant des commandes normales.
app.post("/api/billing/dessert-supplement", async (req, res) => {
  try {
    const { code, schoolName, month, quantity, note } = req.body || {};
    if (!process.env.KITCHEN_CODE || code !== process.env.KITCHEN_CODE) {
      return res.status(401).json({ ok: false, error: "Code cuisine incorrect." });
    }
    if (!schoolName || !month || !quantity) {
      return res.status(400).json({ ok: false, error: "Informations manquantes." });
    }
    const q = Math.round(Number(quantity) || 0);
    if (!q) {
      return res.status(400).json({ ok: false, error: "La quantité doit être différente de zéro." });
    }
    await addDessertSupplementEntry(schoolName.trim(), month, q, note);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "Erreur serveur, réessayez." });
  }
});

// Annule (supprime) une entrée précise de l'historique des suppléments dessert.
app.post("/api/billing/dessert-supplement/delete", async (req, res) => {
  try {
    const { code, id } = req.body || {};
    if (!process.env.KITCHEN_CODE || code !== process.env.KITCHEN_CODE) {
      return res.status(401).json({ ok: false, error: "Code cuisine incorrect." });
    }
    if (!id) {
      return res.status(400).json({ ok: false, error: "Identifiant manquant." });
    }
    await deleteDessertSupplementEntry(id);
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "Erreur serveur, réessayez." });
  }
});

app.get("/api/orders", async (req, res) => {
  try {
    const { weekKey, code } = req.query;
    const expected = process.env.KITCHEN_CODE;
    if (!expected) {
      return res.status(500).json({ ok: false, error: "Code cuisine non configuré côté serveur." });
    }
    if (!code || code !== expected) {
      return res.status(401).json({ ok: false, error: "Code cuisine incorrect." });
    }
    const rows = weekKey ? await getOrdersForWeek(weekKey) : [];
    const orders = rows.map((r) => ({ schoolName: r.school_name, week: r.week, comment: r.comment }));
    const correctionRows = weekKey ? await getCorrectionsForWeek(weekKey) : [];
    const corrections = correctionRows
      .map((c) => {
        const newValues = c.new_values || {};
        const { __source, ...values } = newValues;
        return {
          id: c.id,
          timestamp: c.timestamp,
          schoolName: c.school_name,
          dayId: c.day_id,
          delta: c.delta,
          newValues: values,
          source: __source || "cuisine", // anciennes entrées sans source connue = cuisine par défaut
        };
      })
      .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
    res.json({ ok: true, orders, corrections });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "Erreur serveur, réessayez." });
  }
});

app.get("/api/billing/months", async (req, res) => {
  try {
    const { code } = req.query;
    if (!process.env.KITCHEN_CODE || code !== process.env.KITCHEN_CODE) {
      return res.status(401).json({ ok: false, error: "Code cuisine incorrect." });
    }
    const rows = await getAllOrders();
    const months = new Set();
    rows.forEach((r) => {
      JOURS.forEach((j) => {
        const val = (r.week || {})[j.id];
        if (val && (val.soupe || val.maternelle || val.primaire || val.primairePlus || val.dessert)) {
          months.add(monthKeyFor(dateForDay(r.week_key, j.id)));
        }
      });
    });
    res.json({ ok: true, months: Array.from(months).sort().reverse() });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "Erreur serveur, réessayez." });
  }
});

app.get("/api/billing", async (req, res) => {
  try {
    const { code, month } = req.query;
    if (!process.env.KITCHEN_CODE || code !== process.env.KITCHEN_CODE) {
      return res.status(401).json({ ok: false, error: "Code cuisine incorrect." });
    }
    if (!month) {
      return res.status(400).json({ ok: false, error: "Mois manquant." });
    }
    const rows = await getAllOrders();
    const bySchool = {};

    rows.forEach((r) => {
      JOURS.forEach((j) => {
        const date = dateForDay(r.week_key, j.id);
        if (monthKeyFor(date) !== month) return;
        const val = (r.week || {})[j.id] || {};
        const key = r.school_name;
        if (!bySchool[key]) {
          bySchool[key] = { schoolName: key, soupe: 0, soupeIncluse: 0, maternelle: 0, primaire: 0, primairePlus: 0, dessert: 0, dessertSupplement: 0 };
        }
        const repas = Number(val.maternelle || 0) + Number(val.primaire || 0) + Number(val.primairePlus || 0);
        // Soupe incluse : 0,2 L par repas maternel/primaire/primaire+ commandé, comme en cuisine.
        const soupeIncluseJour = Math.round(repas * 0.2 * 100) / 100;
        bySchool[key].soupe += Number(val.soupe || 0);
        bySchool[key].soupeIncluse += soupeIncluseJour;
        bySchool[key].maternelle += Number(val.maternelle || 0);
        bySchool[key].primaire += Number(val.primaire || 0);
        bySchool[key].primairePlus += Number(val.primairePlus || 0);
        bySchool[key].dessert += Math.max(Number(val.dessert || 0), repas);
      });
    });

    const supplements = await getDessertSupplementsForMonth(month);
    const dessertSupplementEntries = supplements.map((s) => ({
      id: s.id,
      schoolName: s.school_name,
      quantity: s.quantity,
      note: s.note,
      timestamp: s.created_at,
    }));
    dessertSupplementEntries.forEach((s) => {
      if (!bySchool[s.schoolName]) {
        bySchool[s.schoolName] = { schoolName: s.schoolName, soupe: 0, soupeIncluse: 0, maternelle: 0, primaire: 0, primairePlus: 0, dessert: 0, dessertSupplement: 0 };
      }
      bySchool[s.schoolName].dessertSupplement += s.quantity;
    });

    const allCorrections = await getAllCorrections();
    const correctionsThisMonth = allCorrections
      .filter((c) => monthKeyFor(dateForDay(c.week_key, c.day_id)) === month)
      .map((c) => {
        const newValues = c.new_values || {};
        const { __source, ...values } = newValues;
        return {
          id: c.id,
          timestamp: c.timestamp,
          schoolName: c.school_name,
          weekKey: c.week_key,
          dayId: c.day_id,
          delta: c.delta,
          newValues: values,
          source: __source || "cuisine",
        };
      });

    const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
    const schools = Object.values(bySchool)
      .map((s) => ({ ...s, soupe: round2(s.soupe), soupeIncluse: round2(s.soupeIncluse) }))
      .sort((a, b) => a.schoolName.localeCompare(b.schoolName, "fr"));
    const totals = schools.reduce(
      (acc, s) => ({
        soupe: acc.soupe + s.soupe,
        soupeIncluse: acc.soupeIncluse + (s.soupeIncluse || 0),
        maternelle: acc.maternelle + s.maternelle,
        primaire: acc.primaire + s.primaire,
        primairePlus: acc.primairePlus + s.primairePlus,
        dessert: acc.dessert + s.dessert,
        dessertSupplement: acc.dessertSupplement + (s.dessertSupplement || 0),
      }),
      { soupe: 0, soupeIncluse: 0, maternelle: 0, primaire: 0, primairePlus: 0, dessert: 0, dessertSupplement: 0 }
    );
    totals.soupe = round2(totals.soupe);
    totals.soupeIncluse = round2(totals.soupeIncluse);

    // Écoles à plusieurs implantations, pour la facture unique par groupe.
    const allSchools = await getAllSchools();
    const groups = allSchools
      .filter((p) => !p.parent_id && allSchools.some((c) => c.parent_id === p.id))
      .map((p) => ({
        id: p.id,
        schoolName: p.school_name,
        implantations: allSchools.filter((c) => c.parent_id === p.id).map((c) => c.school_name),
      }));

    res.json({ ok: true, schools, totals, corrections: correctionsThisMonth, dessertSupplementEntries, groups });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "Erreur serveur, réessayez." });
  }
});

// Vérification des commandes d'un mois : pour chaque semaine du mois et chaque
// école de l'annuaire, signale si la commande manque entièrement, ou si elle
// n'existe que parce que la cuisine l'a encodée à la main (pas de vraie commande
// envoyée par l'école ce jour-là). Permet de repérer rapidement une école qui a
// oublié une semaine, au lieu de vérifier à la main semaine par semaine.
app.get("/api/billing/order-check", async (req, res) => {
  try {
    const { month, code } = req.query;
    if (!process.env.KITCHEN_CODE || code !== process.env.KITCHEN_CODE) {
      return res.status(401).json({ ok: false, error: "Code cuisine incorrect." });
    }
    if (!month || !/^\d{4}-\d{2}$/.test(month)) {
      return res.status(400).json({ ok: false, error: "Mois invalide." });
    }
    const [year, mo] = month.split("-").map((n) => parseInt(n, 10));
    const firstDay = new Date(Date.UTC(year, mo - 1, 1));
    const lastDay = new Date(Date.UTC(year, mo, 0));
    const weekKeys = [];
    const weekKeyToLabel = {};
    for (let d = new Date(firstDay); d <= lastDay; d.setUTCDate(d.getUTCDate() + 1)) {
      const dow = d.getUTCDay();
      if (![1, 2, 4, 5].includes(dow)) continue; // seuls lundi/mardi/jeudi/vendredi comptent
      if (holidayFor(new Date(d))) continue; // pas de service en vacances : une semaine de vacances n'est jamais "manquante"
      const wk = getISOWeekKeyForDate(new Date(d));
      if (!weekKeys.includes(wk)) {
        weekKeys.push(wk);
        const monday = mondayFromWeekKey(wk);
        const fridayIsh = new Date(monday);
        fridayIsh.setUTCDate(monday.getUTCDate() + 4);
        const fmt = (dt) => `${String(dt.getUTCDate()).padStart(2, "0")}/${String(dt.getUTCMonth() + 1).padStart(2, "0")}`;
        weekKeyToLabel[wk] = `Semaine du ${fmt(monday)} au ${fmt(fridayIsh)}`;
      }
    }

    // Une école "groupe" ne commande jamais elle-même : ce sont ses implantations
    // qui commandent (et qui sont vérifiées une par une).
    const allSchools = await getAllSchools();
    const parentIds = new Set(allSchools.filter((s) => s.parent_id).map((s) => s.parent_id));
    const schools = allSchools.filter((s) => !parentIds.has(s.id));
    const issues = [];
    for (const wk of weekKeys) {
      const rows = await getOrdersForWeek(wk);
      const byName = {};
      rows.forEach((r) => { byName[(r.school_name || "").toLowerCase()] = r; });
      schools.forEach((s) => {
        const nameLower = s.id || (s.school_name || "").toLowerCase();
        const row = byName[nameLower];
        if (!row) {
          issues.push({ schoolName: s.school_name, weekKey: wk, weekLabel: weekKeyToLabel[wk], status: "missing" });
        } else if (!row.submitted_at) {
          issues.push({ schoolName: s.school_name, weekKey: wk, weekLabel: weekKeyToLabel[wk], status: "manual" });
        }
      });
    }

    res.json({ ok: true, month, weeks: weekKeys.map((wk) => ({ weekKey: wk, label: weekKeyToLabel[wk] })), issues });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "Erreur serveur, réessayez." });
  }
});

// Fusionne deux fiches école qui désignent en réalité la même école (doublon dû
// à une orthographe différente créé avant la correction automatique des accents).
// Toutes les commandes, rectifications et suppléments dessert de "fromId" sont
// transférés vers "toId". Par sécurité, une semaine où les DEUX écoles ont déjà
// une commande n'est jamais fusionnée automatiquement (pour ne jamais mélanger
// silencieusement des chiffres de facturation) : elle est signalée pour une
// résolution manuelle, et la fiche "fromId" n'est supprimée que si tout a pu
// être transféré sans conflit.
app.post("/api/schools/merge", async (req, res) => {
  try {
    const { code, fromId, toId } = req.body || {};
    if (!process.env.KITCHEN_CODE || code !== process.env.KITCHEN_CODE) {
      return res.status(401).json({ ok: false, error: "Code cuisine incorrect." });
    }
    if (!fromId || !toId || fromId === toId) {
      return res.status(400).json({ ok: false, error: "Sélection invalide." });
    }
    const fromSchool = await getSchool(fromId);
    const toSchool = await getSchool(toId);
    if (!fromSchool || !toSchool) {
      return res.status(404).json({ ok: false, error: "École introuvable." });
    }

    const fromOrders = await getOrdersForSchool(fromId);
    const toOrders = await getOrdersForSchool(toId);
    const toWeekKeys = new Set(toOrders.map((o) => o.week_key));

    const movedWeeks = [];
    const conflictWeeks = [];
    for (const row of fromOrders) {
      if (toWeekKeys.has(row.week_key)) {
        conflictWeeks.push(row.week_key);
      } else {
        await reassignOrderSchool(row.week_key, fromId, toId, toSchool.school_name);
        movedWeeks.push(row.week_key);
      }
    }

    await reassignCorrectionsSchoolName(fromSchool.school_name, toSchool.school_name);
    await reassignDessertSupplementsSchoolName(fromSchool.school_name, toSchool.school_name);

    let deletedOldSchool = false;
    if (!conflictWeeks.length) {
      await deleteSchoolRecordOnly(fromId);
      deletedOldSchool = true;
    }

    res.json({
      ok: true,
      movedWeeks: movedWeeks.length,
      conflictWeeks,
      deletedOldSchool,
      fromSchoolName: fromSchool.school_name,
      toSchoolName: toSchool.school_name,
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "Erreur serveur, réessayez." });
  }
});

// ---------- Récapitulatif mensuel PDF (par école) ----------

// Reconstitue, pour un jour donné, les quantités telles que commandées à
// l'origine (avant toute rectification) en soustrayant du total actuel la somme
// des écarts déjà appliqués ce jour-là. Fonctionne pour n'importe quel champ
// (soupe, maternelle, primaire, primairePlus, dessert) puisque chaque
// rectification journalise toujours son écart exact, quelle que soit sa source
// (école ou cuisine).
function computeOriginalValues(finalValues, correctionsForDay) {
  const original = { ...finalValues };
  correctionsForDay.forEach((c) => {
    ["soupe", "maternelle", "primaire", "primairePlus", "dessert"].forEach((field) => {
      original[field] = Number(original[field] || 0) - Number((c.delta && c.delta[field]) || 0);
    });
  });
  return original;
}

const PDF_COLS = [
  { key: "label", title: "Jour", width: 95 },
  { key: "maternelleCmd", title: "Matern.\ncommandé", width: 58 },
  { key: "maternelleRect", title: "Matern.\nrectifié", width: 58 },
  { key: "primaireCmd", title: "Primaire\ncommandé", width: 58 },
  { key: "primaireRect", title: "Primaire\nrectifié", width: 58 },
  { key: "primairePlusCmd", title: "Primaire +\ncommandé", width: 58 },
  { key: "primairePlusRect", title: "Primaire +\nrectifié", width: 58 },
  { key: "soupeCmd", title: "Soupe (L)\ncommandée", width: 58 },
  { key: "soupeRect", title: "Soupe (L)\nrectifiée", width: 58 },
  { key: "dessertCmd", title: "Dessert\ncommandé", width: 58 },
  { key: "dessertRect", title: "Dessert\nrectifié", width: 58 },
];

function drawPdfRow(doc, x0, y, rowHeight, cells, opts = {}) {
  let x = x0;
  PDF_COLS.forEach((col) => {
    if (opts.bg) {
      doc.rect(x, y, col.width, rowHeight).fill(opts.bg);
      doc.fillColor("#24302a");
    }
    doc.rect(x, y, col.width, rowHeight).stroke("#ddd6c4");
    doc
      .font(opts.bold ? "Helvetica-Bold" : "Helvetica")
      .fontSize(opts.fontSize || 8.5)
      .fillColor("#24302a")
      .text(String(cells[col.key] ?? ""), x + 3, y + rowHeight / 2 - (opts.fontSize || 8.5) / 2, {
        width: col.width - 6,
        align: col.key === "label" ? "left" : "center",
        // Nom d'implantation trop long : coupé proprement au lieu de déborder.
        ...(col.key === "label" ? { height: rowHeight - 2, ellipsis: true } : {}),
      });
    x += col.width;
  });
}

// Calcule, pour une école (nom exact) et un mois, les lignes jour par jour
// « commandé / rectifié » et leurs totaux. Partagé par le PDF école et le PDF groupe.
async function buildSchoolMonthData(displayName, month, cache = {}) {
  const days = schoolDaysInMonth(month);
  const weekKeys = [...new Set(days.map((d) => d.weekKey))];

  const ordersByWeek = {};
  const correctionsByWeek = {};
  for (const wk of weekKeys) {
    if (!cache[wk]) cache[wk] = { orders: await getOrdersForWeek(wk), corrections: await getCorrectionsForWeek(wk) };
    ordersByWeek[wk] = cache[wk].orders.find((r) => String(r.school_name || "").trim() === displayName) || null;
    correctionsByWeek[wk] = cache[wk].corrections.filter((c) => String(c.school_name || "").trim() === displayName);
  }

  const rows = [];
  const totalsCmd = { maternelle: 0, primaire: 0, primairePlus: 0, soupe: 0, dessert: 0 };
  const totalsRect = { maternelle: 0, primaire: 0, primairePlus: 0, soupe: 0, dessert: 0 };

  days.forEach((d) => {
    const order = ordersByWeek[d.weekKey];
    const finalValues = (order && order.week && order.week[d.dayId]) || { soupe: 0, maternelle: 0, primaire: 0, primairePlus: 0, dessert: 0 };
    const correctionsForDay = (correctionsByWeek[d.weekKey] || []).filter((c) => c.day_id === d.dayId);
    const originalValues = computeOriginalValues(finalValues, correctionsForDay);

    const dayLabel = JOURS.find((j) => j.id === d.dayId)?.label || d.dayId;
    const dateStr = `${String(d.date.getUTCDate()).padStart(2, "0")}/${String(d.date.getUTCMonth() + 1).padStart(2, "0")}`;

    ["maternelle", "primaire", "primairePlus", "soupe", "dessert"].forEach((f) => {
      totalsCmd[f] += Number(originalValues[f] || 0);
      totalsRect[f] += Number(finalValues[f] || 0);
    });

    rows.push({
      label: `${dayLabel} ${dateStr}`,
      maternelleCmd: originalValues.maternelle || 0,
      maternelleRect: finalValues.maternelle || 0,
      primaireCmd: originalValues.primaire || 0,
      primaireRect: finalValues.primaire || 0,
      primairePlusCmd: originalValues.primairePlus || 0,
      primairePlusRect: finalValues.primairePlus || 0,
      soupeCmd: Math.round((originalValues.soupe || 0) * 100) / 100,
      soupeRect: Math.round((finalValues.soupe || 0) * 100) / 100,
      dessertCmd: originalValues.dessert || 0,
      dessertRect: finalValues.dessert || 0,
    });
  });

  return { rows, totalsCmd, totalsRect };
}

function totalsRow(label, totalsCmd, totalsRect) {
  return {
    label,
    maternelleCmd: totalsCmd.maternelle,
    maternelleRect: totalsRect.maternelle,
    primaireCmd: totalsCmd.primaire,
    primaireRect: totalsRect.primaire,
    primairePlusCmd: totalsCmd.primairePlus,
    primairePlusRect: totalsRect.primairePlus,
    soupeCmd: Math.round(totalsCmd.soupe * 100) / 100,
    soupeRect: Math.round(totalsRect.soupe * 100) / 100,
    dessertCmd: totalsCmd.dessert,
    dessertRect: totalsRect.dessert,
  };
}

function pdfHeaderCells() {
  return Object.fromEntries(PDF_COLS.map((c) => [c.key, c.title]));
}

// Dessine un tableau (en-tête + lignes + ligne de total) à partir de la position
// courante, en passant à la page suivante si nécessaire. Renvoie le y final.
function drawPdfTable(doc, rows, totalRowCells) {
  const x0 = doc.page.margins.left;
  let y = doc.y;
  const headerHeight = 28;
  const rowHeight = 18;

  drawPdfRow(doc, x0, y, headerHeight, pdfHeaderCells(), { bold: true, bg: "#f1ece0", fontSize: 7.5 });
  y += headerHeight;

  rows.forEach((r) => {
    if (y + rowHeight > doc.page.height - doc.page.margins.bottom - 40) {
      doc.addPage();
      y = doc.page.margins.top;
      drawPdfRow(doc, x0, y, headerHeight, pdfHeaderCells(), { bold: true, bg: "#f1ece0", fontSize: 7.5 });
      y += headerHeight;
    }
    drawPdfRow(doc, x0, y, rowHeight, r);
    y += rowHeight;
  });

  if (totalRowCells) {
    if (y + rowHeight > doc.page.height - doc.page.margins.bottom - 40) {
      doc.addPage();
      y = doc.page.margins.top;
    }
    drawPdfRow(doc, x0, y, rowHeight, totalRowCells, { bold: true, bg: "#f1ece0" });
    y += rowHeight;
  }
  return y;
}

const PDF_FOOTNOTE =
  "« commandé » = quantité initialement envoyée par l'école. « rectifié » = quantité finale après d'éventuelles corrections (école ou cuisine). La soupe incluse (0,2L/repas) et le dessert automatique (1/repas) ne sont pas comptés séparément ici : la colonne Soupe correspond à la soupe commandée en plus, et Dessert au nombre total de desserts.";

function drawPdfFootnote(doc, y) {
  const x0 = doc.page.margins.left;
  doc
    .font("Helvetica")
    .fontSize(8.5)
    .fillColor("#6b6054")
    .text(PDF_FOOTNOTE, x0, y, { width: doc.page.width - x0 - doc.page.margins.right });
}

app.get("/api/billing/school-pdf", async (req, res) => {
  try {
    const { month, schoolName, code } = req.query;
    if (!process.env.KITCHEN_CODE || code !== process.env.KITCHEN_CODE) {
      return res.status(401).json({ ok: false, error: "Code cuisine incorrect." });
    }
    if (!month || !/^\d{4}-\d{2}$/.test(month) || !schoolName) {
      return res.status(400).json({ ok: false, error: "Informations manquantes." });
    }

    // Important : ici on veut l'école EXACTEMENT telle qu'affichée dans la liste de
    // facturation (celle sur laquelle la cuisine a cliqué), pas une école "proche".
    // On n'utilise donc jamais la résolution tolérante aux accents (resolveSchoolId) :
    // elle servirait à confondre deux écoles au nom très ressemblant, ce qui est
    // justement le contraire de ce qu'il faut pour distinguer deux fiches en doublon.
    const displayName = String(schoolName).trim();
    const { rows, totalsCmd, totalsRect } = await buildSchoolMonthData(displayName, month);

    const doc = new PDFDocument({ size: "A4", layout: "landscape", margin: 30 });
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="recapitulatif-${displayName.replace(/[^a-z0-9]+/gi, "_")}-${month}.pdf"`);
    doc.pipe(res);

    doc.font("Helvetica-Bold").fontSize(16).fillColor("#24302a").text(`Récapitulatif mensuel — ${displayName}`);
    doc.font("Helvetica").fontSize(11).fillColor("#6b6054").text(`${monthLabelFr(month)} — généré le ${new Date().toLocaleDateString("fr-FR")}`);
    doc.moveDown(0.8);

    const y = drawPdfTable(doc, rows, totalsRow("TOTAL", totalsCmd, totalsRect));
    drawPdfFootnote(doc, y + 16);

    doc.end();
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "Erreur serveur, réessayez." });
  }
});

// Récapitulatif mensuel unique pour une école à plusieurs implantations : une
// page de synthèse (une ligne par implantation + total général, base de la
// facture unique), puis le détail jour par jour de chaque implantation.
app.get("/api/billing/group-pdf", async (req, res) => {
  try {
    const { month, groupId, code } = req.query;
    if (!process.env.KITCHEN_CODE || code !== process.env.KITCHEN_CODE) {
      return res.status(401).json({ ok: false, error: "Code cuisine incorrect." });
    }
    if (!month || !/^\d{4}-\d{2}$/.test(month) || !groupId) {
      return res.status(400).json({ ok: false, error: "Informations manquantes." });
    }
    const parent = await getSchool(groupId);
    if (!parent) return res.status(404).json({ ok: false, error: "École introuvable." });
    const children = await getChildren(parent.id);
    if (!children.length) return res.status(400).json({ ok: false, error: "Cette école n'a pas d'implantation." });

    const cache = {};
    const parts = [];
    for (const c of children) {
      const data = await buildSchoolMonthData(String(c.school_name).trim(), month, cache);
      parts.push({ name: implantationLabel(parent, c), fullName: c.school_name, ...data });
    }
    const sumTotals = (key) => {
      const t = { maternelle: 0, primaire: 0, primairePlus: 0, soupe: 0, dessert: 0 };
      parts.forEach((p) => Object.keys(t).forEach((f) => (t[f] += Number(p[key][f] || 0))));
      return t;
    };

    const doc = new PDFDocument({ size: "A4", layout: "landscape", margin: 30 });
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="recapitulatif-groupe-${parent.school_name.replace(/[^a-z0-9]+/gi, "_")}-${month}.pdf"`);
    doc.pipe(res);

    doc.font("Helvetica-Bold").fontSize(16).fillColor("#24302a").text(`Récapitulatif mensuel — ${parent.school_name}`);
    doc.font("Helvetica").fontSize(11).fillColor("#6b6054").text(`${monthLabelFr(month)} — ${children.length} implantations — généré le ${new Date().toLocaleDateString("fr-FR")}`);
    doc.moveDown(0.8);
    doc.font("Helvetica-Bold").fontSize(12).fillColor("#24302a").text("Synthèse par implantation");
    doc.moveDown(0.4);
    const summaryRows = parts.map((p) => totalsRow(p.name, p.totalsCmd, p.totalsRect));
    let y = drawPdfTable(doc, summaryRows, totalsRow("TOTAL GROUPE", sumTotals("totalsCmd"), sumTotals("totalsRect")));
    drawPdfFootnote(doc, y + 16);

    parts.forEach((p) => {
      doc.addPage();
      doc.font("Helvetica-Bold").fontSize(14).fillColor("#24302a").text(`Implantation : ${p.name}`);
      doc.font("Helvetica").fontSize(10).fillColor("#6b6054").text(`${p.fullName} — ${monthLabelFr(month)}`);
      doc.moveDown(0.6);
      drawPdfTable(doc, p.rows, totalsRow("TOTAL", p.totalsCmd, p.totalsRect));
    });

    doc.end();
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "Erreur serveur, réessayez." });
  }
});

// ---------- Jours bloqués par la cuisine (formation, fermeture…) ----------

// Petit script lu par les pages École et Cuisine AVANT shared.js, pour que les
// jours bloqués soient connus dès l'affichage (comme les vacances scolaires).
app.get("/closures.js", async (req, res) => {
  await loadClosures();
  res.set("Cache-Control", "no-store");
  res.type("application/javascript");
  const list = CLOSURES.map((c) => ({ start: c.start, end: c.end, label: c.label }));
  res.send(`window.KITCHEN_CLOSURES = ${JSON.stringify(list)};`);
});

function isIsoDate(s) {
  return typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(new Date(s + "T00:00:00Z"));
}

// Jours de service (lun/mar/jeu/ven) compris entre deux dates ISO incluses.
function serviceDaysBetween(start, end) {
  const out = [];
  const dayIdMap = { 1: "lundi", 2: "mardi", 4: "jeudi", 5: "vendredi" };
  const last = new Date(end + "T00:00:00Z");
  for (let d = new Date(start + "T00:00:00Z"); d <= last; d.setUTCDate(d.getUTCDate() + 1)) {
    const dayId = dayIdMap[d.getUTCDay()];
    if (!dayId) continue;
    out.push({ date: isoDateUTC(d), dayId, weekKey: getISOWeekKeyForDate(new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())) });
  }
  return out;
}

// Commandes déjà enregistrées (avec au moins un repas ou de la soupe) sur les
// jours d'une fermeture : la cuisine doit le savoir pour prévenir les écoles.
async function ordersOnClosure(closure) {
  const days = serviceDaysBetween(closure.start, closure.end);
  const weekKeys = [...new Set(days.map((d) => d.weekKey))];
  if (!weekKeys.length) return [];
  const { data, error } = await supabase.from("orders").select("*").in("week_key", weekKeys);
  if (error) throw error;
  const affected = [];
  for (const o of data || []) {
    for (const d of days.filter((x) => x.weekKey === o.week_key)) {
      const v = (o.week || {})[d.dayId] || {};
      const total = Number(v.maternelle || 0) + Number(v.primaire || 0) + Number(v.primairePlus || 0) + Number(v.soupe || 0);
      if (total > 0) {
        affected.push({ schoolName: o.school_name, weekKey: o.week_key, dayId: d.dayId, date: d.date, values: v });
      }
    }
  }
  affected.sort((a, b) => (a.date + a.schoolName).localeCompare(b.date + b.schoolName));
  return affected;
}

function checkKitchen(req, res) {
  const code = (req.body && req.body.code) || req.query.code;
  if (!process.env.KITCHEN_CODE || code !== process.env.KITCHEN_CODE) {
    res.status(401).json({ ok: false, error: "Code cuisine incorrect." });
    return false;
  }
  return true;
}

// Liste des jours bloqués à venir (et ceux en cours), avec les commandes concernées.
app.get("/api/closures", async (req, res) => {
  try {
    if (!checkKitchen(req, res)) return;
    await loadClosures();
    const today = isoDateUTC(new Date());
    const list = [];
    for (const c of CLOSURES.filter((x) => x.end >= today)) {
      list.push({ ...c, affected: await ordersOnClosure(c) });
    }
    res.json({ ok: true, closures: list });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "Erreur serveur, réessayez. (La table « closures » existe-t-elle dans Supabase ?)" });
  }
});

app.post("/api/closures", async (req, res) => {
  try {
    if (!checkKitchen(req, res)) return;
    const { start, label } = req.body || {};
    const end = (req.body && req.body.end) || start;
    if (!isIsoDate(start) || !isIsoDate(end)) {
      return res.status(400).json({ ok: false, error: "Dates invalides." });
    }
    if (end < start) {
      return res.status(400).json({ ok: false, error: "La date de fin est avant la date de début." });
    }
    if (!serviceDaysBetween(start, end).length) {
      return res.status(400).json({ ok: false, error: "Aucun jour de service (lundi, mardi, jeudi, vendredi) dans cette période." });
    }
    const cleanLabel = String(label || "").trim().slice(0, 80) || "Fermeture";
    const { data, error } = await supabase.from("closures").insert({ start_date: start, end_date: end, label: cleanLabel }).select().single();
    if (error) throw error;
    await loadClosures();
    const closure = { id: data.id, start, end, label: cleanLabel };
    res.json({ ok: true, closure: { ...closure, affected: await ordersOnClosure(closure) } });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "Erreur serveur, réessayez. (La table « closures » existe-t-elle dans Supabase ?)" });
  }
});

app.post("/api/closures/delete", async (req, res) => {
  try {
    if (!checkKitchen(req, res)) return;
    const { id } = req.body || {};
    if (!id) return res.status(400).json({ ok: false, error: "Informations manquantes." });
    const { error } = await supabase.from("closures").delete().eq("id", id);
    if (error) throw error;
    await loadClosures();
    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "Erreur serveur, réessayez." });
  }
});

// Met à 0 les commandes déjà passées sur les jours d'une fermeture. Chaque
// changement est journalisé comme une rectification "cuisine" (visible dans
// l'alerte ⚠️ et en facturation), et la cuisine reçoit le récapitulatif habituel.
app.post("/api/closures/zero-orders", async (req, res) => {
  try {
    if (!checkKitchen(req, res)) return;
    const { id } = req.body || {};
    await loadClosures();
    const closure = CLOSURES.find((c) => String(c.id) === String(id));
    if (!closure) return res.status(404).json({ ok: false, error: "Fermeture introuvable." });
    const affected = await ordersOnClosure(closure);
    const groups = {};
    affected.forEach((a) => {
      const k = a.weekKey + "|" + a.schoolName;
      if (!groups[k]) groups[k] = { weekKey: a.weekKey, schoolName: a.schoolName, days: [] };
      groups[k].days.push(a.dayId);
    });
    const bySchool = {};
    for (const g of Object.values(groups)) {
      const updates = {};
      g.days.forEach((dayId) => { updates[dayId] = { soupe: 0, maternelle: 0, primaire: 0, primairePlus: 0, dessert: 0 }; });
      const { schoolName, changedDays } = await applyAdminDayEdits(g.schoolName, g.weekKey, updates);
      if (!bySchool[schoolName]) bySchool[schoolName] = [];
      bySchool[schoolName].push(...changedDays);
    }
    for (const [schoolName, allChangedDays] of Object.entries(bySchool)) {
      try {
        await sendAdminEditKitchenEmail({ schoolName, allChangedDays });
      } catch (e) {
        console.error("Échec email cuisine (fermeture) :", e.message);
      }
    }
    res.json({ ok: true, zeroed: affected.length });
  } catch (e) {
    console.error(e);
    res.status(500).json({ ok: false, error: "Erreur serveur, réessayez." });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Serveur démarré sur le port ${PORT}`));
