# Rozszerzenie Zeda: Symfonia AMBasic

Rejestruje typ pliku AMBasic (`.sc`, `.sci`, `.sct`, `.icl`) i uruchamia serwer
pomocniczy (proces Node z toola `symfonia-sync`), ktory przy zapisie pliku
synchronizuje raport z baza Symfonia ERP (MS SQL).

## Dlaczego taka architektura

Rozszerzenia Zeda dzialaja w sandboxie WebAssembly i **nie maja dostepu do sieci
ani do sterownikow bazy**. Dlatego samo rozszerzenie nie polaczy sie z MS SQL.
Zamiast tego rejestruje sie jako "serwer jezyka" i uruchamia zewnetrzny proces
Node (`server-lsp.js`), ktory ma pelny dostep do bazy. To idiomatyczny dla Zeda
sposob spiecia edytora z czyms, co dziala poza sandboxem.

Efekt: otwierasz plik `.sc`, edytujesz, zapisujesz - a serwer w tle zapisuje
zmiane do kolumny `dane` w `HM.PR` (z kontrola konfliktu po `czas`).

## WAZNE: co trzeba zweryfikowac z aktualna dokumentacja

Moja wiedza o API Zeda moze byc nieaktualna (API rozszerzen zmienialo sie
szybko). Zanim to zbudujesz, sprawdz na https://zed.dev/docs/extensions :

1. **Schema `extension.toml`** - nazwy pol (`language_servers`, `language_ids`,
   `schema_version`) mogly sie zmienic.
2. **Schema `languages/ambasic/config.toml`** - pola jak `path_suffixes`,
   `line_comments`, `brackets`.
3. **API `zed_extension_api` (Rust)** - nazwy traitow/typow (`Extension`,
   `Command`, `Worktree`, `LanguageServerId`) i sygnatury metod. Jesli kompilacja
   zawiedzie, porownaj z oficjalnym repo przykladowych rozszerzen Zeda dla Twojej
   wersji. To najczestsze zrodlo problemow.
4. **Czytanie ustawien rozszerzenia** - w `src/lib.rs` sciezke do serwera bierzemy
   ze zmiennej srodowiskowej `SYMFONIA_LSP_PATH` (wariant najbardziej stabilny).
   Jesli wolisz konfiguracje przez settings Zeda, dopisz odczyt ustawien zgodnie
   z aktualnym API.

## Struktura

```
zed-symfonia/
  extension.toml                  # manifest
  Cargo.toml                      # zaleznosci Rust (WASM)
  src/lib.rs                      # kod rozszerzenia (uruchamia serwer Node)
  languages/ambasic/config.toml   # definicja jezyka AMBasic
```

Serwer Node (`server-lsp.js`) mieszka w projekcie `symfonia-sync`, NIE tutaj -
rozszerzenie tylko go uruchamia.

## Instalacja (dev)

1. Zainstaluj Rust + target wasm (wg dokumentacji Zeda; zwykle
   `rustup target add wasm32-wasip1` lub `wasm32-unknown-unknown` - zweryfikuj).
2. Ustaw zmienna srodowiskowa wskazujaca na serwer Node, np.:
   ```
   export SYMFONIA_LSP_PATH=/pelna/sciezka/symfonia-sync/src/server-lsp.js
   ```
   (musi byc widoczna dla procesu Zeda - najlepiej w profilu powloki).
3. Upewnij sie, ze `symfonia-sync` ma zainstalowane zaleznosci (`npm install`)
   i wypelniony `config.json`.
4. W Zed: zainstaluj rozszerzenie jako "dev extension" (wskaz folder
   `zed-symfonia`). Dokladna sciezka w menu - patrz dokumentacja Zeda.

## Jak uzywac

1. Najpierw jednorazowo wyeksportuj raporty: `node src/cli.js pull`
   (w folderze `symfonia-sync`).
2. Otworz folder `raporty/` w Zed.
3. Edytuj plik `.sc`/`.sci` i zapisz (Cmd/Ctrl+S). Serwer zapisze zmiane do bazy.
   Sprawdz output serwera (stderr) - loguje "zapisano do bazy id=..." lub konflikt.

## Ograniczenia tej wersji

- Serwer robi TYLKO push przy zapisie. Nie ma jeszcze podswietlania skladni ani
  nawigacji po `#include` - to kolejne warstwy (patrz nizej).
- Konflikt (ktos zmienil raport w Symfonii) jest logowany do stderr, ale nie
  pokazuje sie jeszcze jako notyfikacja w Zed. Do dodania.
- Zachowanie `znacznik`/`czas` wzgledem rekompilacji w Symfonii - potwierdzic
  empirycznie na kopii bazy (patrz README toola symfonia-sync).

## Dalej

- **Podswietlanie skladni**: dodac gramatyke Tree-sitter dla AMBasic i wskazac ja
  w rozszerzeniu. Uwaga: w bazie sa tez wpisy w czystym T-SQL (galaz ZORIUS) -
  jeden zestaw regul ich nie obejmie.
- **Nawigacja po `#include`**: `#include "X"` odwoluje sie do raportu po `skrot`,
  nie po nazwie pliku. Serwer moze zbudowac mape skrot -> plik (z sidecarow) i
  obslugiwac "go to definition" oraz autouzupelnianie nazw include.
