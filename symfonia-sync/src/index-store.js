// src/index-store.js
//
// Centralny indeks zastepujacy pliki sidecar (.meta.json).
// Jeden plik .symfonia-index.json w korzeniu outDir mapuje id raportu -> stan.
//
// Struktura pliku:
// {
//   "version": 1,
//   "reports": {
//     "<id>": { "path": "wzgledna/sciezka/plik.sc", "czas": "ISO", "skrot": "..." }
//   },
//   "folders": {
//     "<xt_id>": { "path": "wzgledna/sciezka/folderu", "nazwa": "..." }
//   }
// }
//
// Klucz to id z bazy (stabilny), dzieki czemu zmiana nazwy pliku = zmiana 'path'
// przy zachowanym id, co pozwala wykryc rename zamiast mylic go z nowym plikiem.

import fs from "node:fs/promises";
import path from "node:path";

const INDEX_NAME = ".symfonia-index.json";

export function indexPath(outDir) {
  return path.join(outDir, INDEX_NAME);
}

export async function loadIndex(outDir) {
  try {
    const raw = await fs.readFile(indexPath(outDir), "utf8");
    const data = JSON.parse(raw);
    if (!data.reports) data.reports = {};
    if (!data.folders) data.folders = {};
    return data;
  } catch {
    return { version: 1, reports: {}, folders: {} };
  }
}

export async function saveIndex(outDir, index) {
  const tmp = indexPath(outDir) + ".tmp";
  const body = JSON.stringify(index, null, 2);
  // zapis atomowy: najpierw tmp, potem rename, zeby nie zostawic polowicznego pliku
  await fs.writeFile(tmp, body, "utf8");
  await fs.rename(tmp, indexPath(outDir));
}

// Pomocnicze: znajdz wpis raportu po wzglednej sciezce.
export function findReportByPath(index, relPath) {
  for (const [id, entry] of Object.entries(index.reports)) {
    if (entry.path === relPath) return { id: Number(id), ...entry };
  }
  return null;
}

// Pomocnicze: znajdz wpis raportu po tresci (do wykrywania rename).
// Zwraca id raportu, ktorego zapamietana sciezka juz nie istnieje na dysku,
// a ktory pasuje trescia. matchFn dostaje id i zwraca true/false.
export function reportsWithMissingPath(index, existingRelPaths) {
  const set = new Set(existingRelPaths);
  const missing = [];
  for (const [id, entry] of Object.entries(index.reports)) {
    if (!set.has(entry.path)) missing.push({ id: Number(id), ...entry });
  }
  return missing;
}
