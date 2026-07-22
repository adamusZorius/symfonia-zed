#!/usr/bin/env node
// src/server-lsp.js
//
// Minimalny serwer LSP (stdio) dla plikow AMBasic.
// Cel pierwszej wersji: gdy zapiszesz plik w Zed, serwer zapisuje odpowiadajacy
// raport do bazy (push pojedynczego pliku). Nie dodaje jeszcze podswietlania ani
// nawigacji - to kolejne warstwy.
//
// Dziala na wlasnej, minimalnej obsludze JSON-RPC over stdio (naglowki
// Content-Length), bez zewnetrznych zaleznosci poza naszym db.js/mapping.js.
//
// WAZNE: to swiadomie oszczedna implementacja LSP. Obsluguje tylko te wiadomosci,
// ktore sa potrzebne, i grzecznie ignoruje reszte. Jesli Zed bedzie oczekiwal
// dodatkowych capabilities, dopisz je w handlerze "initialize".

import fs from "node:fs/promises";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, fileURLToPath as u2p } from "node:url";
import { connect, fetchReportSource, writeReportSource, createReport, createFolder } from "./db.js";
import { loadIndex, saveIndex, findReportByPath } from "./index-store.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

// --- logowanie do stderr (stdout jest zajete przez protokol!) --------------
function log(...a) { process.stderr.write("[symfonia-ls] " + a.join(" ") + "\n"); }

// Synchronicznie, bo config potrzebny natychmiast przy starcie.
function loadConfigSync() {
  const p = path.join(ROOT, "config.json");
  return JSON.parse(readFileSync(p, "utf8"));
}

// --- katalog raportow (outDir) i indeks ------------------------------------
// UWAGA: logika indeksu jest wspoldzielona z cli.js przez modul index-store.js,
// zeby serwer i CLI operowaly na TYM SAMYM pliku (.symfonia-index.json) i w ten
// sam sposob. Nie duplikujemy tu odczytu/zapisu indeksu.
function reportsDir(cfg) {
  return path.resolve(ROOT, cfg.outDir || "./raporty");
}

// Sciezka wzgledna pliku wzgledem folderu raportow, separator '/' jak w indeksie.
function relOf(base, filePath) {
  return path.relative(base, filePath).split(path.sep).join("/");
}

// Nazwa raportu (skrot) z nazwy pliku: bez rozszerzenia. Zgodnie z cli.js.
function deriveSkrotFromPath(rel) {
  const baseName = rel.split("/").pop();
  return baseName.replace(/\.[A-Za-z0-9]+$/, "");
}

// Zapewnia lancuch folderow w XT dla danej sciezki wzglednej; tworzy brakujace
// ogniwa i dopisuje je do index.folders. Zwraca id katalogu docelowego (XT).
// Logika lustrzana wzgledem cli.js -> ensureFolderChain (ten sam format indeksu).
async function ensureFolderChain(pool, cfg, index, relFilePath) {
  const parts = relFilePath.split("/");
  parts.pop(); // usun nazwe pliku, zostaja segmenty folderow
  if (parts.length === 0) return cfg.rootId;

  if (!index.folders) index.folders = {};
  let superId = cfg.rootId;
  const acc = [];
  for (const seg of parts) {
    acc.push(seg);
    const pathStr = acc.join("/");
    let foundId = null;
    for (const [id, f] of Object.entries(index.folders)) {
      if (f.path === pathStr) { foundId = Number(id); break; }
    }
    if (foundId) { superId = foundId; continue; }
    const newId = await createFolder(pool, cfg.schema, {
      nazwa: seg, superId, rootId: cfg.rootId,
    });
    index.folders[newId] = { path: pathStr, nazwa: seg };
    log("utworzono folder", `"${seg}"`, "id=", newId, "pod", superId);
    superId = newId;
  }
  return superId;
}

// Kandydaci na rename: wpisy z indeksu, ktorych plik zniknal z dysku.
// Uzywane, zeby zapis przeniesionego/zmienionego-nazwy pliku NIE utworzyl
// duplikatu raportu w bazie, tylko przemapowal istniejacy rekord na nowa sciezke.
async function missingReportEntries(base, index) {
  const out = [];
  for (const [id, entry] of Object.entries(index.reports || {})) {
    const abs = path.join(base, entry.path.split("/").join(path.sep));
    try { await fs.access(abs); } catch { out.push({ id: Number(id), ...entry }); }
  }
  return out;
}

// --- leniwe polaczenie z baza -------------------------------------------
// KLUCZOWE: nie laczymy sie z baza przy starcie, bo to blokowaloby odpowiedz
// na LSP 'initialize' i Zed zabijalby serwer po timeoucie. Laczymy sie dopiero
// przy pierwszym zapisie, i buforujemy pool.
let poolPromise = null;
function getPool(cfg) {
  if (!poolPromise) {
    poolPromise = connect(cfg)
      .then((p) => { log("polaczono z baza", cfg.db.database); return p; })
      .catch((e) => { poolPromise = null; throw e; });
  }
  return poolPromise;
}

// --- rdzen: zapis jednego pliku do bazy ------------------------------------
// Trzy scenariusze:
//   1. plik jest w indeksie          -> UPDATE istniejacego raportu (z kontrola konfliktu)
//   2. plik NIE w indeksie, ale jego tresc pasuje do wpisu, ktorego plik zniknal
//                                     -> RENAME/przeniesienie: przemapuj istniejacy raport
//   3. plik NIE w indeksie i brak dopasowania -> CREATE nowego raportu (+ folderow)
async function pushFile(cfg, filePath) {
  const base = reportsDir(cfg);
  const rel = relOf(base, filePath);

  // Plik poza katalogiem raportow (outDir) -> nie nasza sprawa.
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    log("plik poza katalogiem raportow, pomijam:", filePath);
    return;
  }

  let content;
  try {
    content = await fs.readFile(filePath, "utf8");
  } catch (e) {
    log("nie moge wczytac pliku:", e.message);
    return;
  }

  const index = await loadIndex(base);
  const hit = findReportByPath(index, rel);

  let pool;
  try {
    pool = await getPool(cfg);
  } catch (e) {
    log("BLAD polaczenia z baza przy zapisie:", e.message);
    return;
  }

  // --- 1. istniejacy raport (plik w indeksie) ---
  if (hit) {
    const id = hit.id;
    const db = await fetchReportSource(pool, cfg.schema, id);
    if (db) {
      if (content === (db.dane ?? "")) { log("bez zmian (plik == baza), id=", id); return; }
      const expected = new Date(hit.czas);
      const n = await writeReportSource(pool, cfg.schema, id, content, expected);
      if (n === 0) {
        log("KONFLIKT: raport zmieniony w bazie, id=", id, "- push odrzucony (zrob pull)");
        return;
      }
      const fresh = await fetchReportSource(pool, cfg.schema, id);
      index.reports[String(id)] = {
        path: rel, czas: new Date(fresh.czas).toISOString(), skrot: hit.skrot,
      };
      await saveIndex(base, index);
      log("zapisano do bazy id=", id);
      return;
    }
    // Wpis w indeksie wskazuje na id, ktorego juz nie ma w bazie -> potraktuj
    // jak nowy raport (nizej), ale najpierw usun martwy wpis z indeksu.
    log("id z indeksu nie istnieje w bazie, tworze nowy:", id);
    delete index.reports[String(id)];
  }

  // --- 2. rename/przeniesienie: tresc pasuje do wpisu, ktorego plik zniknal ---
  const missing = await missingReportEntries(base, index);
  for (const cand of missing) {
    const db = await fetchReportSource(pool, cfg.schema, cand.id);
    if (db && (db.dane ?? "") === content) {
      // Ten sam raport pod nowa sciezka. Zachowujemy skrot (nazwa/#include bez zmian) -
      // tylko aktualizujemy sciezke w indeksie. Tresc identyczna, wiec bez zapisu do bazy.
      index.reports[String(cand.id)] = {
        path: rel, czas: new Date(db.czas).toISOString(), skrot: cand.skrot,
      };
      await saveIndex(base, index);
      log("przemapowano raport id=", cand.id, "na nowa sciezke:", rel, "(rename)");
      return;
    }
  }

  // --- 3. nowy raport ---
  const katalogId = await ensureFolderChain(pool, cfg, index, rel);
  const skrot = deriveSkrotFromPath(rel);
  const newId = await createReport(pool, cfg.schema, {
    skrot, katalog: katalogId, dane: content, dscname: "",
  });
  const fresh = await fetchReportSource(pool, cfg.schema, newId);
  if (!index.reports) index.reports = {};
  index.reports[String(newId)] = {
    path: rel, czas: new Date(fresh.czas).toISOString(), skrot,
  };
  await saveIndex(base, index);
  log("utworzono nowy raport id=", newId, `skrot="${skrot}"`, "w katalogu", katalogId);
}

// --- minimalny transport JSON-RPC over stdio (LSP framing) -----------------
let buffer = Buffer.alloc(0);
const pending = new Map(); // id -> nic; tu nie wysylamy requestow do klienta

function send(msg) {
  const json = Buffer.from(JSON.stringify(msg), "utf8");
  const header = Buffer.from(`Content-Length: ${json.length}\r\n\r\n`, "ascii");
  process.stdout.write(Buffer.concat([header, json]));
}

function reply(id, result) { send({ jsonrpc: "2.0", id, result }); }

// --- glowna petla ---------------------------------------------------------
function main() {
  const cfg = loadConfigSync();
  log("serwer wystartowal, nasluchuje (polaczenie z baza przy pierwszym zapisie)");

  process.stdin.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (true) {
      const headerEnd = buffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) break;
      const header = buffer.slice(0, headerEnd).toString("ascii");
      const m = header.match(/Content-Length:\s*(\d+)/i);
      if (!m) { buffer = buffer.slice(headerEnd + 4); continue; }
      const len = parseInt(m[1], 10);
      const start = headerEnd + 4;
      if (buffer.length < start + len) break; // czekaj na reszte
      const body = buffer.slice(start, start + len).toString("utf8");
      buffer = buffer.slice(start + len);
      let msg;
      try { msg = JSON.parse(body); } catch { continue; }
      handle(msg, cfg).catch((e) => log("blad handlera:", e.message));
    }
  });

  process.stdin.on("close", async () => {
    if (poolPromise) {
      try { const p = await poolPromise; await p.close(); } catch {}
    }
    process.exit(0);
  });
}

async function handle(msg, cfg) {
  const { id, method, params } = msg;

  switch (method) {
    case "initialize":
      // Deklarujemy minimalne capabilities: interesuje nas zapis (didSave).
      // textDocumentSync: 1 = pelny tekst; save z includeText, zeby dostac tresc.
      reply(id, {
        capabilities: {
          textDocumentSync: { openClose: true, change: 1, save: { includeText: true } },
        },
        serverInfo: { name: "symfonia-ls", version: "0.1.0" },
      });
      break;

    case "initialized":
      break; // notyfikacja, brak odpowiedzi

    case "textDocument/didSave": {
      const uri = params?.textDocument?.uri;
      if (!uri) break;
      const filePath = u2p(uri);
      log("didSave:", filePath);
      await pushFile(cfg, filePath);
      break;
    }

    case "shutdown":
      reply(id, null);
      break;

    case "exit":
      process.exit(0);
      break;

    default:
      // Nieobslugiwane metody: jesli to request (ma id), odpowiedz pusto,
      // zeby klient nie czekal w nieskonczonosc.
      if (id !== undefined && id !== null) reply(id, null);
      break;
  }
}

try { main(); } catch (e) { log("fatal:", e.message); process.exit(1); }
