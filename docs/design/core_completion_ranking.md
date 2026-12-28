# Completion Candidate Ranking

The order of the candidates is the derived order of `Rank` (`packages/dashql-core/src/completion.rs`): a struct of
yes or no questions, the first one that two candidates answer differently decides. There are no weights, so a later
field never outweighs an earlier one.

| Field | True, and thus first, for |
|---|---|
| `keeps_text` | The text of the user at a definition and with the DEFAULT strategy |
| `matches` | A candidate that contains the typed text |
| `exact` | A candidate that is the typed text |
| `fits` | A candidate that the token after the cursor can follow. Only keywords are probed, a name always fits. |
| `in_scope` | A name of the name scopes at the cursor |
| `kind` | No question but an order: a likely name, then a keyword, then an unlikely name |
| `prefix` | A candidate that begins with the typed text |
| `typed` | The text of the user, among candidates that are equal so far |
| `resolves_column` | A table with a column that the script reads without its table |
| `unresolved_peer` | A column of such a table |
| `prevalence` | A number: `SELECT`, `FROM`, `WHERE`, then `AND`, `GROUP`, `ORDER`, then the other common ones (`keyword_prevalence`), then the rest |
| `through_catalog` | A name of the catalog, not only of the script |
| `fits_deep` | A keyword that at least two tokens after the cursor or all of them can follow |

Equal ranks are ordered by name, ignoring case first (`candidate_cmp`).

## Names

The strategy decides which names are likely (`likely_name_kinds`): schemas, databases and tables in a table reference,
table aliases and columns in a column reference, all of them otherwise. A name can be several things, one likely one is
enough.

The fields come from the tags that a catalog object collects (`CandidateTag`). A name with several objects shows the 24
best, and ranks as the last of these (see [core_quirks.md](core_quirks.md)). A name without objects, e.g. a CTE, ranks
by its own tags.

## Keywords

Keywords that the grammar expects at the cursor are candidates, matching or not. The suffix probe (see
[core_completion.md](core_completion.md)) sets `fits` and `fits_deep`, a keyword that breaks the rest of the statement
stays in the list after those that don't. How common a keyword is says nothing about one that neither matches nor fits.

## The text of the user

Where the grammar expects a name, the text at the cursor is a candidate itself with the tag `IDENTITY`, so that
accepting a completion can keep what is there. `Rank::of_typed_text` places it:

- **At a definition and with the DEFAULT strategy** it is first. A definition names something new, and with the DEFAULT
  strategy anything can stand.
- **In a column reference** it ranks as a likely name with that prefix: after matching names in scope and exact matches,
  before everything else.
- **In a table reference or its alias** it ranks as a keyword: after all likely names that match and the keywords that
  begin with it, before the keywords that only contain it.

## Examples

- `select amo| from orders` with the tables `orders(amount)` and `amounts`: `amount` is in scope, then `amo` as typed,
  then `amounts`, a table is unlikely in a column reference.
- `select * fr|` with a column `from_sql` in scope: `from_sql` before the keyword `from`. With `from|`, the keyword is the
  exact match and comes first.
- `select * from p|` with the tables `part`, `partsupp` and `supplier`: all three tables come before the keyword
  `parallel`, `kind` is before `prefix`.

## Definitions

A definition is a place where the user names something new (`CREATE TABLE`, the names of CTEs, result targets, column
definitions, windows and functions, and the column aliases of a table). The path from the AST node of the target symbol
to the root tells it by the `attribute_key()`:
`SQL_CREATE_TABLE_NAME`, `SQL_CREATE_AS_NAME`, `SQL_VIEW_NAME`, `SQL_COLUMN_DEF_NAME`, `SQL_RESULT_TARGET_NAME`,
`SQL_CTE_NAME`, `SQL_CTE_COLUMNS`, `SQL_ALIAS_COLUMN_NAMES`, `SQL_WINDOW_DEF_NAME`, `SQL_CREATE_FUNCTION_NAME`,
`SQL_FUNCTION_PARAM_NAME`.
The path is the cursor's, unless the target is the symbol before the one at the cursor: then it starts at the node at the
begin of the target, since the cursor in `create function f|(x int)` is also at the begin of the parameters.

The name indexes are not searched at a definition, keywords that match stay. A table alias (`FROM t AS alias`) has the
strategy `TABLE_REF_ALIAS`, which doesn't search them either.
