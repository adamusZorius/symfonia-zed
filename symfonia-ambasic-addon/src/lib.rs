// src/lib.rs
//
// Rozszerzenie Zeda dla AMBasic (Symfonia ERP).
//
// Co robi: mowi Zedowi, jak uruchomic serwer jezyka. Sam serwer to proces Node
// (nasz tool w trybie LSP), bo rozszerzenie w WASM nie ma dostepu do sieci ani
// do MS SQL - musi delegowac do zewnetrznego procesu.
//
// WAZNE - do weryfikacji z aktualnym API zed_extension_api:
//  * Nazwy typow/traitow (Extension, Worktree, Command, Result) i sygnatury
//    metod zmienialy sie miedzy wersjami. Jesli kompilacja zawiedzie, porownaj
//    z przykladami w oficjalnym repo rozszerzen Zeda dla Twojej wersji.
//  * Sposob wskazywania sciezki do node/skryptu moze wymagac uzycia
//    worktree.which("node") lub podania pelnej sciezki. Ponizej wariant
//    najprostszy: zakladamy, ze "node" jest w PATH, a sciezke do serwera
//    bierzemy z ustawien rozszerzenia (settings) lub ze zmiennej srodowiskowej.

use zed_extension_api as zed;

struct SymfoniaExtension;

impl zed::Extension for SymfoniaExtension {
    fn new() -> Self {
        SymfoniaExtension
    }

    // Zed wola te metode, gdy otwiera plik jezyka AMBasic i chce wystartowac
    // serwer o id "symfonia-ls" (z extension.toml).
    fn language_server_command(
        &mut self,
        language_server_id: &zed::LanguageServerId,
        worktree: &zed::Worktree,
    ) -> zed::Result<zed::Command> {
        // Znajdz "node" w PATH uzytkownika.
        let node = worktree
            .which("node")
            .ok_or_else(|| "Nie znaleziono 'node' w PATH. Zainstaluj Node.js.".to_string())?;

        // Sciezka do serwera LSP wpisana na sztywno (sandbox WASM nie widzi
        // zmiennych srodowiskowych ani nie moze szukac po repo).
        // UWAGA: podwojne backslashe - to string w Rust.
        // ZMIEN na swoja realna sciezke do server-lsp.js jesli przeniesiesz repo:
        let server_path =
            "..\\..\\symfonia-sync\\src\\server-lsp.js"
                .to_string();

        let _ = language_server_id;

        Ok(zed::Command {
            command: node,
            args: vec![server_path],
            env: Default::default(),
        })
    }
}

zed::register_extension!(SymfoniaExtension);