// src/db.js
// Warstwa dostepu do bazy Symfonia ERP (MS SQL Server).
// Zapytania oparte na strukturze POTWIERDZONEJ na danych:
//   - HM.PR.idComp jest NULL dla wszystkich; nie filtrujemy po nim.
//   - HM.PR.dane = pelne zrodlo (AMBasic lub, dla czesci wpisow, T-SQL/COM).
//   - Drzewo katalogow: HM.XT, root = 2400, galezie najwyzsze super = 2400.
//   - HM.PR.katalog -> HM.XT.id.

import sql from "mssql";

export async function connect(cfg) {
  const pool = new sql.ConnectionPool({
    server: cfg.db.server,
    port: cfg.db.port,
    database: cfg.db.database,
    user: cfg.db.user,
    password: cfg.db.password,
    options: cfg.db.options,
  });
  await pool.connect();
  return pool;
}

// Zwraca mape id_katalogu -> sciezka (np. "Dokumenty / Sprzedaz").
// Buduje drzewo rekurencyjnym CTE po root = @rootId.
export async function fetchTree(pool, schema, rootId) {
  const q = `
    WITH drzewo AS (
      SELECT x.id, x.super,
             CAST(COALESCE(NULLIF(x.nazwa, N''), x.kod) AS nvarchar(4000)) AS sciezka
      FROM ${schema}.XT x
      WHERE x.root = @rootId AND x.super = @rootId
      UNION ALL
      SELECT c.id, c.super,
             CAST(d.sciezka + N'/' + COALESCE(NULLIF(c.nazwa, N''), c.kod) AS nvarchar(4000))
      FROM ${schema}.XT c
      JOIN drzewo d ON c.super = d.id
      WHERE c.root = @rootId AND c.id <> c.super
    )
    SELECT id, sciezka FROM drzewo OPTION (MAXRECURSION 1000);
  `;
  const r = await pool.request().input("rootId", sql.Int, rootId).query(q);
  const map = new Map();
  for (const row of r.recordset) map.set(row.id, row.sciezka);
  return map;
}

// Lista wszystkich raportow z metadanymi (bez pola dane, zeby bylo lekko).
export async function fetchReportList(pool, schema) {
  const q = `
    SELECT id, skrot, dscname, aktywny, katalog, czas,
           DATALENGTH(dane) AS rozmiar
    FROM ${schema}.PR
    ORDER BY id;
  `;
  const r = await pool.request().query(q);
  return r.recordset;
}

// Pelne zrodlo pojedynczego raportu.
export async function fetchReportSource(pool, schema, id) {
  const q = `SELECT id, skrot, czas, dane FROM ${schema}.PR WHERE id = @id;`;
  const r = await pool.request().input("id", sql.Int, id).query(q);
  return r.recordset[0] ?? null;
}

// Zapis zrodla. Zwraca liczbe zmienionych wierszy.
// expectedCzas: jesli podany, zapis wykona sie TYLKO gdy 'czas' w bazie sie zgadza
// (optymistyczna kontrola konfliktu). Jesli null - zapis bezwarunkowy.
export async function writeReportSource(pool, schema, id, newSource, expectedCzas) {
  const req = pool
    .request()
    .input("id", sql.Int, id)
    .input("dane", sql.NVarChar(sql.MAX), newSource);

  let where = "WHERE id = @id";
  if (expectedCzas !== null && expectedCzas !== undefined) {
    req.input("expCzas", sql.DateTime, expectedCzas);
    where += " AND czas = @expCzas";
  }

  // Aktualizujemy czas na biezacy i znacznik = 1 (modyfikowany przez uzytkownika).
  // UWAGA: zachowanie 'znacznik' wzgledem aplikacji Symfonia POTWIERDZIC empirycznie.
  const q = `
    UPDATE ${schema}.PR
    SET dane = @dane, czas = GETDATE(), znacznik = 1
    ${where};
    SELECT @@ROWCOUNT AS zmienione;
  `;
  const r = await req.query(q);
  return r.recordset[0].zmienione;
}

// ---------------------------------------------------------------------------
// TWORZENIE I ZMIANY STRUKTURY
// Oparte na potwierdzonej diagnostyce:
//  - PR.id oraz XT.id sa IDENTITY -> NIE podajemy id, baza nadaje sama.
//  - Brak triggerow na PR/XT.
//  - Wezel katalogu raportow: subtyp=16, typ=0, root=2400, nazwa w polu 'kod'
//    (pole 'nazwa' bywa puste), flag=0, zawartosc=0, baza=0.
//  - Pole 'podkatalog' bywa niespojne z liczba dzieci -> nie jest krytyczne.
//  - Domyslny raport: flag=0, aktywny=1, subtyp=0, typ=0, znacznik=1, idComp=NULL.
// ---------------------------------------------------------------------------

// Tworzy nowy raport w PR. Zwraca nadane przez baze id.
export async function createReport(pool, schema, { skrot, katalog, dane, dscname }) {
  const q = `
    INSERT INTO ${schema}.PR
      (flag, aktywny, subtyp, typ, znacznik, katalog, nazwa, rap_flag,
       idComp, czas, skrot, is_text, dscname, dane)
    OUTPUT INSERTED.id
    VALUES
      (0, 1, 0, 0, 1, @katalog, N'', 0,
       NULL, GETDATE(), @skrot, 0, @dscname, @dane);
  `;
  const r = await pool
    .request()
    .input("katalog", sql.Int, katalog)
    .input("skrot", sql.NVarChar, skrot)
    .input("dscname", sql.NVarChar, dscname ?? "")
    .input("dane", sql.NVarChar(sql.MAX), dane)
    .query(q);
  return r.recordset[0].id;
}

// Tworzy nowy wezel katalogu w XT pod rodzicem 'super'. Zwraca nadane id.
// nazwa katalogu idzie do pola 'kod' (zgodnie z obserwowanym wzorcem).
export async function createFolder(pool, schema, { nazwa, superId, rootId }) {
  const q = `
    INSERT INTO ${schema}.XT
      (flag, subtyp, typ, super, root, podkatalog, zawartosc,
       kod, nazwa, baza, wartosc, long, long2)
    OUTPUT INSERTED.id
    VALUES
      (0, 16, 0, @superId, @rootId, 0, 0,
       @nazwa, N'', 0, 0, 0, 0);
  `;
  const r = await pool
    .request()
    .input("superId", sql.Int, superId)
    .input("rootId", sql.Int, rootId)
    .input("nazwa", sql.NVarChar, nazwa)
    .query(q);
  const newId = r.recordset[0].id;

  // Best-effort: zwieksz licznik podkatalogow u rodzica (niekrytyczne).
  await pool
    .request()
    .input("superId", sql.Int, superId)
    .query(
      `UPDATE ${schema}.XT SET podkatalog = podkatalog + 1 WHERE id = @superId;`
    )
    .catch(() => {});

  return newId;
}

// Zmiana nazwy raportu (skrot). Zwraca liczbe zmienionych wierszy.
export async function renameReport(pool, schema, id, newSkrot) {
  const r = await pool
    .request()
    .input("id", sql.Int, id)
    .input("skrot", sql.NVarChar, newSkrot)
    .query(
      `UPDATE ${schema}.PR SET skrot = @skrot, czas = GETDATE() WHERE id = @id;
       SELECT @@ROWCOUNT AS zmienione;`
    );
  return r.recordset[0].zmienione;
}

// Zmiana nazwy folderu (pole 'kod' w XT). Zwraca liczbe zmienionych wierszy.
export async function renameFolder(pool, schema, id, newNazwa) {
  const r = await pool
    .request()
    .input("id", sql.Int, id)
    .input("kod", sql.NVarChar, newNazwa)
    .query(
      `UPDATE ${schema}.XT SET kod = @kod WHERE id = @id;
       SELECT @@ROWCOUNT AS zmienione;`
    );
  return r.recordset[0].zmienione;
}

// Sprawdza, ktore raporty odwoluja sie do danego 'skrot' przez #include.
// Uzywane do OSTRZEZENIA przed zmiana nazwy (zmiana skrot psuje te includy).
// Zwraca liste { id, skrot } raportow zawierajacych #include "<staraNazwa>".
export async function findIncludeUsers(pool, schema, skrot) {
  // Szukamy wzorca #include "<skrot>" (cudzyslowy, dowolna wielkosc liter #include).
  const pattern = `%#include%"${skrot}"%`;
  const r = await pool
    .request()
    .input("pat", sql.NVarChar, pattern)
    .query(
      `SELECT id, skrot FROM ${schema}.PR WHERE dane LIKE @pat;`
    );
  return r.recordset;
}
