# symfonia-sync

Synchronizacja raportow AMBasic z bazy **Symfonia ERP** (MS SQL Server) do plikow
i z powrotem. Pozwala edytowac raporty w dowolnym edytorze (np. Zed) jak zwykle
pliki, a nastepnie zapisac zmiany do bazy.

To jest **pierwsza warstwa**: sam odczyt/zapis. Podswietlanie skladni i nawigacja
po `#include` to osobne, pozniejsze warstwy (patrz "Dalej" na koncu).

## Co robi

- **pull**  - eksportuje wszystkie raporty z `HM.PR` do plikow w `outDir`,
  odtwarzajac strukture folderow z drzewa `HM.XT` (root = 2400).
- **push**  - zapisuje zmienione pliki z powrotem do kolumny `dane` w `HM.PR`.
- **status**- pokazuje, co zmienione i gdzie sa konflikty.

Kazdy raport dostaje plik + sidecar `*.meta.json` (z `id`, `czas`, `skrot`).
Sidecar jest niezbedny: bez `id` nie da sie bezpiecznie zapisac zmian, bez `czas`
nie wykryjemy, ze ktos w miedzyczasie zmienil raport w Symfonii.

## Ustalenia o bazie (potwierdzone na danych, nie z dokumentacji)

- `HM.PR.idComp` jest **NULL** dla wszystkich rekordow. Nie ma osobnych
  kompilatow w tej tabeli - pole `dane` to zawsze zrodlo.
- `dane` to zwykle AMBasic z naglowkiem `//"plik.ext","opis","\sciezka\",...`,
  ale **czesc wpisow** (galaz ZORIUS, niektore procedury) to czysty T-SQL lub
  wywolania COM bez naglowka. Nazwa pliku brana jest z naglowka, a gdy go brak -
  ze `skrot`.
- Drzewo katalogow: `HM.XT`, `root = 2400`, galezie najwyzsze maja `super = 2400`.
- `HM.PR.katalog` wskazuje na `HM.XT.id`.

## Wymagania

- Node.js >= 18
- Dostep do bazy MS SQL Server Symfonii (login z prawami SELECT/UPDATE na `HM.PR`)

## Instalacja

```
npm install
cp config.example.json config.json
# uzupelnij config.json (serwer, baza, login, haslo)
```

**Uwaga TLS:** starsze serwery / certyfikaty self-signed czesto wymagaja
`encrypt: false` lub `trustServerCertificate: true`. To najczestsza przyczyna
bledu przy pierwszym polaczeniu. Sprawdz aktualne opcje w dokumentacji pakietu
`mssql` dla swojej wersji.

## Uzycie

```
node src/cli.js pull            # baza -> pliki
# ... edytujesz pliki w Zed ...
node src/cli.js status          # co sie zmienilo
node src/cli.js push            # pliki -> baza (z kontrola konfliktu)
node src/cli.js push --dry      # pokaz co by zapisal, bez zapisu
node src/cli.js push --force    # nadpisz baze ignorujac konflikty (ostroznie)
```

## Bezpieczenstwo zapisu

- `push` domyslnie robi **optymistyczna kontrole konfliktu**: zapisze raport tylko
  jesli `czas` w bazie jest taki sam jak w momencie `pull`. Jesli ktos zmienil ten
  raport w Symfonii, push tego wpisu zostanie odrzucony jako konflikt.
- **Zanim uzyjesz na produkcji:** przetestuj na kopii bazy. Sprawdz jednym
  raportem, czy po zapisie `dane` + `czas` aplikacja Symfonia poprawnie
  przekompilowala raport przy uruchomieniu (to zalozenie, ktore trzeba potwierdzic
  empirycznie), oraz czy ustawianie `znacznik = 1` nie powoduje niepozadanych
  efektow. Jesli cos jest nie tak, `znacznik`/`czas` mozna latwo wylaczyc w
  `src/db.js`.

## Ograniczenia / do sprawdzenia

- Zachowanie `znacznik` i `czas` wzgledem rekompilacji w Symfonii: **potwierdzic**.
- `status` porownuje biezacy plik z aktualna baza; nie trzyma osobnej migawki stanu
  "z ostatniego pull". Wystarcza to do wykrycia "plik rozny od bazy" + "baza rozna
  od zapamietanego czas" (konflikt), ale nie odroznia idealnie "ja edytowalem" od
  "tylko baza sie zmienila". Do rozbudowy, gdyby bylo potrzebne.
- Nazwy plikow sa sanityzowane (znaki `<>:"/\|?*` -> `_`). Przy zapisie liczy sie
  `id` z sidecara, nie nazwa pliku, wiec zmiana nazwy pliku niczego nie psuje,
  ale tez nie zmienia nazwy w bazie.

## Dalej (kolejne warstwy)

1. **Podswietlanie skladni AMBasic** - gramatyka Tree-sitter + rozszerzenie Zeda
   rejestrujace typy plikow `.sc/.sci/.sct/.icl`. Osobny projekt, niezalezny od tego.
2. **Nawigacja po `#include`** - w AMBasic `#include "X"` odwoluje sie do raportu po
   `skrot` (ludzkiej nazwie), NIE po nazwie pliku. Skok do definicji wymaga mapy
   skrot -> plik, ktora ten tool juz zna (jest w sidecarach). To naturalne miejsce,
   w ktorym pojawi sie serwer LSP.
3. **Watch/auto-push** - opcjonalne, po dopracowaniu kontroli konfliktow.
