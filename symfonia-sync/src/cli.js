#!/usr/bin/env node
// src/cli.js
//
// Synchronizacja raportow AMBasic Symfonia ERP <-> pliki.
// Centralny indeks (.symfonia-index.json) zamiast sidecarow.
//
// Komendy:
//   pull            baza -> pliki (odtwarza drzewo, zapisuje indeks)
//   status          pokaz roznice (edycje, nowe, zmiany nazw, konflikty)
//   push [--dry]    pliki -> baza (edycje, tworzenie, zmiany nazw); --dry = tylko plan
//   push --force    ignoruj kontrole konfliktu
//   reindex         odbuduj indeks przez dopasowanie plikow do bazy po tresci
//
// Zasady bezpieczenstwa:
//  - push ZAWSZE najpierw pokazuje plan; z --dry konczy na planie.
//  - zmiana nazwy raportu (skrot) OSTRZEGA, jesli inne raporty maja #include te nazwe.
//  - tworzenie: plik bez wpisu w indeksie i bez dopasowania trescia = nowy raport.

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  connect, fetchTree, fetchReportList, fetchReportSource,
  writeReportSource, createReport, createFolder,
  renameReport, renameFolder, findIncludeUsers,
} from "./db.js";
import {
  loadIndex, saveIndex, findReportByPath, reportsWithMissingPath,
} from "./index-store.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

async function loadConfig() {
  try {
    return JSON.parse(await fs.readFile(path.join(ROOT, "config.json"), "utf8"));
  } catch {
    console.error("Brak config.json. Skopiuj config.example.json -> config.json.");
    process.exit(1);
  }
}

const ILLEGAL = /[<>:"/\\|?*\u0000-\u001F]/g;
function sanitizeSegment(s) {
  return (s ?? "").replace(ILLEGAL, "_").replace(/\s+/g, " ").trim()
    .replace(/\.+$/, "") || "_";
}
function fileNameFromHeader(source) {
  if (typeof source !== "string") return null;
  const firstLine = source.split(/\r?\n/, 1)[0] ?? "";
  const m = firstLine.match(/^\s*\/\/\s*"([^"]+)"/);
  if (!m) return null;
  const name = m[1].trim();
  if (!name || name.includes("\\") || name.includes("/")) return null;
  return name;
}
function deriveFileName(report, source) {
  const fromHeader = fileNameFromHeader(source);
  if (fromHeader) return sanitizeSegment(fromHeader);
  const base = sanitizeSegment(report.skrot || `raport_${report.id}`);
  return /\.[A-Za-z0-9]+$/.test(base) ? base : `${base}.sc`;
}
function relSegmentsFor(report, source, treePathById) {
  const folderRaw = treePathById.get(report.katalog) ?? "_bez_katalogu";
  const folderSegs = folderRaw.split("/").map(sanitizeSegment);
  return [...folderSegs, deriveFileName(report, source)];
}

async function ensureDir(dir) { await fs.mkdir(dir, { recursive: true }); }
function rel(base, p) { return path.relative(base, p).split(path.sep).join("/"); }

// Zbiera wszystkie pliki raportow na dysku (bez indeksu, bez ukrytych).
async function collectFiles(outDir) {
  const out = [];
  async function walk(dir) {
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith(".")) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) await walk(p);
      else out.push(p);
    }
  }
  await walk(outDir);
  return out;
}

// ---- PULL ----------------------------------------------------------------
async function pull(cfg) {
  const outDir = path.resolve(ROOT, cfg.outDir);
  const pool = await connect(cfg);
  try {
    const tree = await fetchTree(pool, cfg.schema, cfg.rootId);
    const list = await fetchReportList(pool, cfg.schema);
    const index = { version: 1, reports: {}, folders: {} };
    for (const [id, sciezka] of tree.entries()) {
      index.folders[id] = { path: sciezka, nazwa: sciezka.split("/").pop() };
    }
    let count = 0;
    for (const meta of list) {
      const src = await fetchReportSource(pool, cfg.schema, meta.id);
      if (!src) continue;
      const full = { ...meta, czas: src.czas };
      const segs = relSegmentsFor(full, src.dane ?? "", tree);
      const filePath = path.join(outDir, ...segs);
      await ensureDir(path.dirname(filePath));
      await fs.writeFile(filePath, src.dane ?? "", "utf8");
      index.reports[meta.id] = {
        path: rel(outDir, filePath),
        czas: new Date(src.czas).toISOString(),
        skrot: meta.skrot,
      };
      count++;
    }
    await saveIndex(outDir, index);
    console.log(`pull: zapisano ${count} raportow do ${outDir}`);
    console.log(`indeks: ${path.join(outDir, ".symfonia-index.json")}`);
  } finally {
    await pool.close();
  }
}

// ---- Analiza roznic: buduje plan operacji --------------------------------
async function buildPlan(pool, cfg, outDir) {
  const index = await loadIndex(outDir);
  const files = await collectFiles(outDir);
  const relPaths = files.map((f) => rel(outDir, f));
  const relSet = new Set(relPaths);

  const plan = { edits: [], creates: [], renames: [], conflicts: [], newFolders: [] };

  // mapowanie sciezka -> id z indeksu
  const pathToId = new Map();
  for (const [id, e] of Object.entries(index.reports)) pathToId.set(e.path, Number(id));

  // raporty z indeksu, ktorych plik zniknal (kandydaci na rename lub delete)
  const missing = reportsWithMissingPath(index, relPaths);

  for (const f of files) {
    const rp = rel(outDir, f);
    const content = await fs.readFile(f, "utf8");
    const id = pathToId.get(rp);

    if (id) {
      // znany plik -> sprawdz edycje/konflikt
      const db = await fetchReportSource(pool, cfg.schema, id);
      if (!db) { plan.creates.push({ file: f, rp, content, reason: "id z indeksu nie istnieje w bazie" }); continue; }
      if (content === (db.dane ?? "")) continue; // bez zmian
      const idxCzas = index.reports[id]?.czas;
      const dbCzas = new Date(db.czas).toISOString();
      if (idxCzas && dbCzas !== idxCzas) {
        plan.conflicts.push({ id, rp });
      } else {
        plan.edits.push({ id, rp, content });
      }
    } else {
      // plik bez wpisu w indeksie: rename czy nowy?
      // sprawdz, czy tresc pasuje do ktoregos "missing" (zmiana nazwy)
      let matched = null;
      for (const m of missing) {
        const db = await fetchReportSource(pool, cfg.schema, m.id);
        if (db && (db.dane ?? "") === content) { matched = m; break; }
      }
      if (matched) {
        plan.renames.push({ id: matched.id, oldPath: matched.path, newPath: rp,
          oldSkrot: matched.skrot, newSkrot: deriveSkrotFromPath(rp) });
      } else {
        plan.creates.push({ file: f, rp, content });
      }
    }
  }

  return { plan, index, relSet };
}

// Nazwa raportu (skrot) z nazwy pliku: bez rozszerzenia.
function deriveSkrotFromPath(rp) {
  const base = rp.split("/").pop();
  return base.replace(/\.[A-Za-z0-9]+$/, "");
}

// ---- STATUS --------------------------------------------------------------
async function status(cfg) {
  const outDir = path.resolve(ROOT, cfg.outDir);
  const pool = await connect(cfg);
  try {
    const { plan } = await buildPlan(pool, cfg, outDir);
    printPlan(plan);
  } finally { await pool.close(); }
}

function printPlan(plan) {
  const L = (arr) => arr.length;
  console.log(`Plan: ${L(plan.edits)} edycji, ${L(plan.creates)} nowych, ` +
    `${L(plan.renames)} zmian nazw, ${L(plan.conflicts)} konfliktow`);
  for (const e of plan.edits) console.log(`  M  ${e.rp} (id=${e.id})`);
  for (const c of plan.creates) console.log(`  +  ${c.rp} (nowy)`);
  for (const r of plan.renames) console.log(`  R  ${r.oldPath} -> ${r.newPath} (id=${r.id})`);
  for (const k of plan.conflicts) console.log(`  !  KONFLIKT ${k.rp} (id=${k.id})`);
}

// ---- PUSH ----------------------------------------------------------------
async function push(cfg, { force, dry }) {
  const outDir = path.resolve(ROOT, cfg.outDir);
  const pool = await connect(cfg);
  try {
    const { plan, index } = await buildPlan(pool, cfg, outDir);
    printPlan(plan);
    if (dry) { console.log("--dry: nic nie zapisano."); return; }
    if (plan.conflicts.length && !force) {
      console.log("Sa konflikty. Rozwiaz je lub uzyj --force. Push przerwany.");
      return;
    }

    // edycje
    for (const e of plan.edits) {
      const expected = force ? null : new Date(index.reports[e.id].czas);
      const n = await writeReportSource(pool, cfg.schema, e.id, e.content, expected);
      if (n === 0) { console.log(`  ! konflikt przy zapisie id=${e.id}, pominieto`); continue; }
      const fresh = await fetchReportSource(pool, cfg.schema, e.id);
      index.reports[e.id] = { path: e.rp, czas: new Date(fresh.czas).toISOString(),
        skrot: index.reports[e.id]?.skrot };
      console.log(`  zapisano id=${e.id}`);
    }

    // zmiany nazw (z ostrzezeniem o #include)
    for (const r of plan.renames) {
      if (r.oldSkrot && r.oldSkrot !== r.newSkrot) {
        const users = await findIncludeUsers(pool, cfg.schema, r.oldSkrot);
        if (users.length) {
          console.log(`  ! UWAGA: zmiana nazwy "${r.oldSkrot}" -> "${r.newSkrot}"`);
          console.log(`    ${users.length} raportow ma #include "${r.oldSkrot}":`);
          for (const u of users.slice(0, 10)) console.log(`      - ${u.skrot} (id=${u.id})`);
          console.log(`    Te #include przestana dzialac. Zmiana nazwy WYKONANA mimo to.`);
        }
      }
      await renameReport(pool, cfg.schema, r.id, r.newSkrot);
      const fresh = await fetchReportSource(pool, cfg.schema, r.id);
      index.reports[r.id] = { path: r.newPath,
        czas: new Date(fresh.czas).toISOString(), skrot: r.newSkrot };
      console.log(`  zmieniono nazwe id=${r.id} -> ${r.newSkrot}`);
    }

    // tworzenie nowych raportow (z tworzeniem brakujacych folderow)
    for (const c of plan.creates) {
      const katalogId = await ensureFolderChain(pool, cfg, index, c.rp);
      const skrot = deriveSkrotFromPath(c.rp);
      const newId = await createReport(pool, cfg.schema, {
        skrot, katalog: katalogId, dane: c.content, dscname: "",
      });
      const fresh = await fetchReportSource(pool, cfg.schema, newId);
      index.reports[newId] = { path: c.rp,
        czas: new Date(fresh.czas).toISOString(), skrot };
      console.log(`  utworzono raport id=${newId} (${skrot}) w katalogu ${katalogId}`);
    }

    await saveIndex(outDir, index);
    console.log("push zakonczony, indeks zaktualizowany.");
  } finally { await pool.close(); }
}

// Zapewnia, ze folder dla danej sciezki istnieje w XT; tworzy brakujace ogniwa.
// Zwraca id katalogu (XT), w ktorym ma wyladowac raport.
async function ensureFolderChain(pool, cfg, index, relFilePath) {
  const parts = relFilePath.split("/");
  parts.pop(); // usun nazwe pliku, zostaja segmenty folderow
  if (parts.length === 0) return cfg.rootId;

  // znajdz istniejacy folder po sciezce w indeksie; twórz brakujace
  let superId = cfg.rootId;
  let accPath = [];
  for (const seg of parts) {
    accPath.push(seg);
    const pathStr = accPath.join("/");
    // szukaj w indeksie folderu o tej sciezce
    let foundId = null;
    for (const [id, f] of Object.entries(index.folders)) {
      if (f.path === pathStr) { foundId = Number(id); break; }
    }
    if (foundId) { superId = foundId; continue; }
    // brak - utworz
    const newId = await createFolder(pool, cfg.schema, {
      nazwa: seg, superId, rootId: cfg.rootId,
    });
    index.folders[newId] = { path: pathStr, nazwa: seg };
    console.log(`  utworzono folder "${seg}" (id=${newId}) pod ${superId}`);
    superId = newId;
  }
  return superId;
}

// ---- REINDEX -------------------------------------------------------------
// Odbudowa indeksu: dopasuj pliki na dysku do raportow w bazie po tresci.
async function reindex(cfg) {
  const outDir = path.resolve(ROOT, cfg.outDir);
  const pool = await connect(cfg);
  try {
    const tree = await fetchTree(pool, cfg.schema, cfg.rootId);
    const list = await fetchReportList(pool, cfg.schema);
    const files = await collectFiles(outDir);
    const index = { version: 1, reports: {}, folders: {} };
    for (const [id, sciezka] of tree.entries())
      index.folders[id] = { path: sciezka, nazwa: sciezka.split("/").pop() };

    // mapa tresc -> id (uwaga: tresc moze sie powtarzac; bierzemy pierwsze)
    const byContent = new Map();
    for (const meta of list) {
      const src = await fetchReportSource(pool, cfg.schema, meta.id);
      if (src && !byContent.has(src.dane)) byContent.set(src.dane ?? "", { id: meta.id, czas: src.czas, skrot: meta.skrot });
    }
    let matched = 0, unmatched = 0;
    for (const f of files) {
      const content = await fs.readFile(f, "utf8");
      const hit = byContent.get(content);
      if (hit) {
        index.reports[hit.id] = { path: rel(outDir, f),
          czas: new Date(hit.czas).toISOString(), skrot: hit.skrot };
        matched++;
      } else unmatched++;
    }
    await saveIndex(outDir, index);
    console.log(`reindex: dopasowano ${matched}, niedopasowanych plikow ${unmatched}`);
    if (unmatched) console.log("  Niedopasowane to prawdopodobnie nowe raporty (push je utworzy).");
  } finally { await pool.close(); }
}

// ---- main ----------------------------------------------------------------
const cmd = process.argv[2];
const flags = { force: process.argv.includes("--force"), dry: process.argv.includes("--dry") };
const cfg = await loadConfig();
switch (cmd) {
  case "pull": await pull(cfg); break;
  case "status": await status(cfg); break;
  case "push": await push(cfg, flags); break;
  case "reindex": await reindex(cfg); break;
  default:
    console.log("Uzycie: symfonia-sync <pull|status|push|reindex> [--dry] [--force]");
    process.exit(1);
}
