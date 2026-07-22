; Podswietlanie AMBasic dla Zeda.
; Mapuje wezly gramatyki na standardowe nazwy "capture" motywow Zeda.
; Kolejnosc ma znaczenie: pozniejsze reguly moga nadpisywac wczesniejsze.

; ---- Komentarze ----
(line_comment) @comment
(block_comment) @comment

; ---- Stringi i liczby ----
(string) @string
(number) @number

; ---- Preprocesor ----
(preproc_directive
  keyword: _ @keyword)
(preproc_directive
  name: (identifier) @constant)
(preproc_directive
  path: (string) @string.special.path)

; ---- Typy ----
(type_keyword) @type

; ---- Definicje funkcji ----
(function_definition
  keyword: _ @keyword)
(function_definition
  name: (identifier) @function)
(function_definition
  end: _ @keyword)

; parametry funkcji
(parameter
  name: (identifier) @variable.parameter)

; ---- Rekordy ----
(record_definition
  keyword: _ @keyword)
(record_definition
  name: (identifier) @type)
(record_definition
  end: _ @keyword)

; ---- Slowa kluczowe sterujace ----
[
  "if" "IF" "If"
  "then" "THEN" "Then"
  "else" "ELSE" "Else"
  "endif" "ENDIF" "EndIf"
  "for" "FOR" "For"
  "next" "NEXT" "Next"
  "while" "WHILE" "While"
  "wend" "WEND" "Wend"
  "select" "SELECT" "Select"
  "case" "CASE" "Case"
  "endselect" "ENDSELECT" "EndSelect"
] @keyword

; instrukcje slowo-kluczowe (error, message, print, using, limit itd.)
(keyword_statement
  keyword: _ @keyword)

; ---- Wywolania funkcji ----
(call_expression
  function: (identifier) @function.call)

; ---- Dostep do wlasciwosci ----
(member_expression
  property: (identifier) @property)

; ---- Operatory ----
[
  "==" "!=" "<" ">" "<=" ">="
  "&&" "||" "!"
  "+" "-" "*" "/" "%"
  "=" "+=" "-=" "*=" "/="
] @operator

; ---- Identyfikatory (najnizszy priorytet, na koniec) ----
(identifier) @variable
