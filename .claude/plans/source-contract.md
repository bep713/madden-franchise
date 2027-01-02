# Sources own their saves: rework of PR #33

## Goal
Files and running games are both sources. Each source decides what it can save. `FranchiseFile` keeps parsing, events, ordering and the refresh flow.
Replaces the contract and the "Collecting changes" section of `live-memory.md`. Still 4.6.0, because nothing is published yet.

## Contract (`src/FranchiseSource.js`)
```
open():              { contents, gameYear?, gameType? }   value or promise
refresh(file):       same as open()
save(file, { path, sync, force }): void                   value or promise
onLoaded?(file):     contents were accepted, nothing is parsed or edited yet
close?():            leave out if there is nothing to disconnect
canOverlapSaves?:    boolean, default false
```
- `contents` belongs to the library afterwards and is edited in place. A source that needs the original keeps a copy.
- With `gameYear`, `contents` must be uncompressed, otherwise `INVALID_CONTENTS`. Without it, the library detects the type and unpacks, as it does for files.
- `save` must take what it needs from `file` before its first `await`. Edits made later belong to the next save.
- `onLoaded` runs after `open()` and after each refresh that was accepted. A refresh can still be discarded after `source.refresh()` returned, so a source can't reset its baseline there.
- The library no longer throws `SIZE_CHANGED` or `SAVE_PATH_NOT_SUPPORTED`.

## Library files
| File | Change |
|---|---|
| `src/FranchiseSource.js` | typedefs above, drop `SourceChange` and `SourceWriteOptions` |
| `src/sources/FileSource.js` (new) | `openSync(path)`, `refresh(file)`, `save(file, options)`, `canOverlapSaves = true`. Takes over `_saveToFile`, `_packFile`, `_save`, `_saveSync`. Uses `file.filePath`, which callers can change. Internal, not exported |
| `src/services/ChangeTracker.js` (from `sourceChanges.js`) | optional helper, exported |
| `src/FranchiseFile.js` | always has a `_source`. Loses `_pristineContents`, `_saveToSource`, `_saveToFile` and the source checks |
| `src/index.js`, `README.md`, tests | export `ChangeTracker`, new contract docs |

### ChangeTracker
```
new ChangeTracker(file)         // in onLoaded; copies file.unpackedFileContents
collect(): Array<{ table, isResized, changes: Array<{ offset, expected, data }> }>
markSaved(collected)            // after a successful write
```
- Offsets are relative to the table.
- A resized table has `isResized: true` and one change that holds the whole old and new table.
- Keeps today's rules: whole words, whole string slots, recalculated capacity is not an edit.
- Looks at tables with `isChanged`.

### FranchiseFile
- The constructor stays synchronous: without an opened source it uses `FileSource.openSync`. `create(null, { source })` awaits `open()`.
- One `loadContents(contents, settings)` replaces `loadFileContents` and `loadSourceContents`.
- One save path: emit `saving`, call `source.save`, emit `saved` or `save-error`. The edit count is read right after `source.save` returns its promise, so it matches what the source took.
- Unsaved edits: `_editCount !== _savedEditCount` for every source. A save to a path other than `filePath` doesn't count as saved.
- After a successful save, `isChanged` is cleared on tables without newer edits.
- Saves are queued, unless `canOverlapSaves`. Files need that flag: today `save(a); edit; save(b)` takes each snapshot at the call, and queueing would silently put later edits in the earlier save.
- Autosave goes through `packFile` for every source (an existing test spies on it). Queued sources combine edits into one save; files save per edit, as today.
- `refresh()` waits for saves that have started.
- `disconnectSource()` does nothing if the source has no `close`.
- One remaining difference: the first parse is strict only for sources passed to `create`, so damaged files that open today still do.

### Behaviour changes
- Files: a failed save emits `save-error` with the error and no longer emits `saved` after it. A failed autosave no longer causes an unhandled rejection.
- Sources: changing a value and changing it back counts as an unsaved edit, as with files.

## Memory package (`C:\Projects\madden-tools\packages\madden-franchise-memory`)
| File | Change |
|---|---|
| `src/ProcessSource.js` | `write` becomes `save(file, { path, force })`; `onLoaded` creates the tracker; drop `groupByTable`; `markSaved` only after every write succeeded. Saving stays free of `await` |
| `src/franchise/validateEdits.js` | reject `isResized` with `UNSUPPORTED_EDIT`, before the other checks |
| `src/index.js`, `README.md` | drop `SourceChange`; document the path error and resizing |
| `tests/unit/writing.spec.js` | add: resized table, save path. Existing tests stay as they are |

`ProcessSource` throws `SAVE_PATH_NOT_SUPPORTED` itself.

## Tests
- `BufferSource` moves to the new contract, using `ChangeTracker`. Existing scenarios stay; `SIZE_CHANGED` and path tests become "the source decides".
- New: a source that accepts a resized table and reopens with it; `save(a); edit; save(b)` keeps the files different; `save-error` without `saved`; a source that returns a compressed save without `gameYear`; `onLoaded` isn't called for a discarded refresh.

## Verification
1. Library: lint, unit tests, e2e tests and type build. Run independent parts in parallel; e2e specs that write the same `saveTest` path stay in one process.
2. Build `dist`, which the memory package links to, then run its lint, tests and type build.
3. Review both diffs against this plan.
4. Push to PR #33 and update its description. Commit the memory package locally on `master`, as before (it has no remote).
5. Live, with Matt: `check-game.js` and `edit-round.js --commit` on M26 and M27, on a disposable franchise. Before merging, because merging publishes 4.6.0.

I implement both parts myself: they share one contract.
