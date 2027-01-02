# Live memory support: v1 plan

## Goal
Open, edit, save and refresh a franchise in a running Madden 26 or 27 process, through the normal `FranchiseFile` API.
- `madden-franchise` gains a dependency-free `source` option. File behaviour stays identical when it isn't used.
- New Windows-only package `madden-franchise-memory` in `C:\Projects\madden-tools` supplies that source.
- v1 is **field edits only**. No adding, emptying or resizing. `CharacterVisuals` (table3) is read-only.
- Offline only. No injection, anti-cheat bypass or driver code. Access denied is an error.

## Facts from the investigation (M26 and M27)
Table descriptor, relative to its start (224 bytes apart or multiples):

| Offset | Meaning |
|---|---|
| +8 | reference count, at least the rows in use |
| +24 | type object: name pointer at its +24, schema version pointer at its +184 (`u32 major, u32 minor`) |
| +40 / +44 / +48 / +52 | `0` / `0xffffffff` / `0x40`-`0x44` seen (mask `& 0xffffffc0 == 0x40`) / `1`: the scan signature |
| +60 / +64 | table ID / unique ID |
| +72 | data block: `TFSB` (table) or `CPMC` (array) |
| +80 | table3 block (`CharacterVisuals`; confirmed on M26 only) |
| +88 | string block |

- A data block is the save's bytes from its `BSFT`/`CMPC` marker to the start of table2, with each 4-byte word byte-swapped. Strings and table3 are not swapped.
- Table2 + table3 length = `tableTotalLength - table1Length2`. Only one table has table3, and it has no table2. No 26/27 save checked uses compact table2.
- The marker sits at `0xc8 + tableStoreLength`. The store name is not known in memory, so it is written as empty.
- All descriptors were below `0x89000000` in every scan, in one cluster. The main menu has none.
- Tables appear and disappear as weeks advance. Addresses survived reloads in the same process.
- The game keeps its own object per row in use. A linked row without one crashes the game. An unlinked row is deleted on load.

## Part 1: `madden-franchise` 4.6.0
New branch from `master` after PR #32 merges.

### Files
| File | Change |
|---|---|
| `src/FranchiseSource.js` (new) | typedefs for the contract, `FranchiseSourceError extends Error { code, details }` |
| `src/services/sourceChanges.js` (new) | `collectSourceChanges(file)`: returns changed bytes. No edit rules beyond the size check |
| `src/FranchiseFile.js` | source branch in `create`, `save`, `saveOnChange`; new `refresh()` and `disconnectSource()`; file reading and detection moved out of the constructor, and table and asset parsing out of `parse()`, into private methods so `refresh()` can reuse them |
| `src/FranchiseFileSettings.js` | `source` in the `SettingsParam` typedef only |
| `src/index.js`, `README.md`, `package.json` + lock | exports, docs, version |

`create(null, { source })` awaits `source.open()`, then builds the file from the returned contents. `new FranchiseFile(...)` stays synchronous and file-only, and throws if given a `source`. The source is read once and kept on the file. It is **not** stored on `settings`: existing tests deep-compare `file.settings`, and assigning `file.settings = {...}` would drop it.

### Contract
**Replaced by `source-contract.md`, along with "FranchiseFile behaviour with a source" where they differ, and "Collecting changes".**
```
open():    { contents: Buffer, gameYear, gameType }   // uncompressed FrTk blob
refresh(): same as open(), may reuse known addresses
write(changes: Array<{ offset, expected: Buffer, data: Buffer }>, { force, file }): void
close():   void
```
Every method may return its value or a promise; the library always awaits. Offsets are into `contents`. `write` is all or nothing as far as it can be. `file` is the `FranchiseFile`, so a source can apply its own edit rules using tables and schema. It must do so before its first `await`, because edits can continue after that.

### FranchiseFile behaviour with a source
- Skips `readFileSync` and file-type sniffing. `filePath` is null, `packedFileContents` undefined. Format is `franchise`.
- Keeps a pristine copy of `contents`, because records edit the table buffer in place.
- Saves, refreshes and `disconnectSource()` run one at a time, in call order. File-backed saves are not queued and behave as today.
- `save()`: snapshot the changes, await `source.write`, then apply only the snapshot to the pristine copy. Edits made while the write is in progress stay pending, and `isChanged` clears only if none remain. On any failure the edits stay pending and the game is untouched.
- `save({ force: true })` is awkward with today's `save(path, options)`, so: `save(null, { force: true })`.
- `save(path)` rejects with `SAVE_PATH_NOT_SUPPORTED`.
- `saveOnChange`: same path with `force`, queued in the background. The assignment returns immediately, and edits waiting in the queue are combined into one write. Failures emit `save-error` with the error and never throw from an assignment.
- `refresh({ discardChanges })`: rejects with `UNSAVED_CHANGES` if edits are pending, checked before the read and again before replacing anything. Replaces **table and record objects**, so callers must look tables up again and call `readRecords()`. Schema is reloaded only if its version changed.
- `refresh()` on a file-backed file: re-reads `filePath` from disk, with the same rules. It reads and parses fully before replacing anything, so a missing or half-written file leaves the current data in place. It waits for any save already in progress; saves themselves still behave as today.
- Unsaved edits on files: table `isChanged` flags can't be used, because packing clears them before the disk write, even if the write fails or goes to another path. Keep a private flag on the file, set by any table change and cleared only by a successful save to `filePath` with no newer edits.
- `disconnectSource()`: calls `source.close()`. The game keeps running. No-op for files.

### Collecting changes
The library doesn't judge edits, same as with files. Each source decides what it can write.
- Pending edits are folded into `table.data` in place, then edited tables are compared with the pristine copy. Nothing is rebuilt, and row flags aren't trusted, because they miss empty-row links and edits made before `hexData` was read.
- Header, array sizes and rows are written in whole 4-byte words (counted from the rows, since a store name can have any length), so a field is never split. The table capacity that `updateBuffer()` recalculates is never written. Strings and blobs are written as whole slots.
- Consequence for the memory source: `expected` covers other fields packed in the same word.
- A table whose total length changed rejects with `SIZE_CHANGED`, because offsets into `contents` would no longer line up. This is the only check here.

### Added while implementing
- `SOURCE_DISCONNECTED`: save or refresh after `disconnectSource()`. `INVALID_CONTENTS`: not uncompressed data, or a table runs past the end.
- If the contents from `open()` can't be parsed, the library calls `source.close()`. If `open()` itself fails, the source cleans up.
- A file save that fails while compressing, or with `{ sync: true }`, now rejects. Before, the promise never settled.

## Part 2: `madden-franchise-memory` 0.1.0
ESM + CJS via rollup, mocha, eslint, prettier, generated types, all matching this repo. `koffi` is a dependency and `madden-franchise ^4.6.0` a peer. During development it links to the local checkout.

| File (`packages/madden-franchise-memory/`) | Responsibility |
|---|---|
| `src/process/windows.js` | koffi bindings: list processes, open, regions, read, write, close. Only file that touches Win32 |
| `src/process/findTarget.js` | `findTarget(target)`: year, process name or PID to `{ pid, gameYear }` |
| `src/franchise/descriptors.js` | layout constants, `scanForTables(process)`, `isStillValid(process, table)` |
| `src/franchise/contents.js` | `buildContents(process, tables)`: FrTk blob plus an offset-to-address map |
| `src/franchise/validateEdits.js` | rejects edits the running game can't handle |
| `src/ProcessSource.js` | implements the contract |
| `src/index.js` | `openFromProcess({ target, ...settings })`, `ProcessSource` |
| `scripts/check-game.js` | read-only check to run after game patches; optionally compares with a save |

`src/process/` knows nothing about franchises, so the Frostbite editor can reuse it later.

### Behaviour
- **Target:** omitted means whichever supported game is running. Only `Madden26.exe` and `Madden27.exe`. CFB 27 and trial builds are `UNSUPPORTED_GAME`.
- **Scan:** private read/write regions in address order, by signature, confirming that +72 points to a marker. Stops 256 MB after the last hit. Only a full pass may report `NO_FRANCHISE_LOADED`. Runs in chunks and yields to the event loop between them. Add a worker only if live testing shows noticeable freezes.
- **Blob:** blank asset table, main schema version at `0x28`/`0x2c`, and per-table headers with name, IDs and schema version, so existing detection works unchanged. The six dotted schema names (`Scheduler.DateTime` and so on) are mapped back. `SeasonScheduleTunableData` and `SeasonScheduleWeeklyGameInfo` exist both with and without a prefix, so choose by field count and leave as-is if still unclear.
- **Torn reads:** recheck each descriptor after reading its table, retry once, then fail.
- **Write order:** check all descriptors, check all `expected` bytes unless `force`, then write. The checks and writes run in one synchronous step, with no `await` between them. If a write fails partway, restore what was written and report `WRITE_FAILED`.
- **Access:** opens read-only. Write access is requested on the first write.
- **Refresh:** always rescans, since tables come and go, starting at the last known cluster.

### Edit validation (`UNSUPPORTED_EDIT`)
New file `src/franchise/validateEdits.js`, called at the start of `ProcessSource.write`, before any process access. `force` doesn't skip it: `force` only skips the `expected` check.

Reject when:
- a changed row was empty in the pristine copy, or a row's empty state changed
- `nextRecordToUse` or any array size changed
- a table3 field changed
- a changed reference points to a loaded table's empty or out-of-range row

Allow: null references, asset references (high bit set), and references to tables that aren't loaded (the game's own static tables).

### Error codes
`UNSUPPORTED_EDIT`, `UNSUPPORTED_PLATFORM`, `GAME_NOT_RUNNING`, `AMBIGUOUS_TARGET`, `UNSUPPORTED_GAME`, `ACCESS_DENIED`, `NO_FRANCHISE_LOADED`, `CONFLICT`, `TABLE_MOVED`, `WRITE_FAILED`.

## Tests
**Core (no game, runs in CI):** Buffer-backed fake source built from `26UNCOMPRESS.frt`.
- opens through `create` with both a sync and an async source; same values as the file route. The constructor rejects a `source`
- an edit during a save stays pending; overlapping saves, refreshes and `disconnectSource()` run in order; an edit during a refresh rejects it
- number, enum, string and reference edits produce exactly the expected bytes
- a source that rejects a write leaves the edits pending; a changed table length rejects with `SIZE_CHANGED`
- conflict, force, `saveOnChange` success and `save-error`, refresh with added and removed tables
- file refresh: picks up changes on disk, rejects with unsaved edits unless discarded, works after a save, still rejects after a failed save or a save to another path, keeps the current data if the file is missing or invalid
- full existing suite passes unchanged

**Companion (no game):** a fake process holding synthetic descriptors and blocks generated from a save.
- every `UNSUPPORTED_EDIT` rule, with and without `force`, each leaving memory untouched and edits pending
- scan, duplicates, `0x41` flags, torn read retry, offset mapping, rollback, every error code

**Live (with you, disposable franchises, backups first):**
1. `check-game.js` on M26 and M27: every table matches a fresh save, including M27 `CharacterVisuals`.
2. The four field edits through the finished library, on both games, until each has passed across three restarts.
3. A shorter string, a negative number and a float.
4. **Not yet tested:** pointing a field at a different *live* record, and swapping two entries inside an array (depth charts). The only reference tested was `College`, which points to static data. If either misbehaves, v1 rejects it.
5. `CONFLICT`, game closed mid-session, and franchise closed mid-session.

## Order
1. PR #32 green and merged (you merge).
2. Part 1, with tests, as its own PR.
3. Part 2 in `madden-tools`, committed locally. No remote exists yet.
4. Live tests. Fix or reject whatever fails.
5. Delete `probe/` once `check-game.js` covers it.
6. You publish 4.6.0, then 0.1.0.

I implement both parts myself rather than using subagents: they share one contract, and live results may change it.

## Known risks
- The signature and offsets come from one build of each game. A patch could move them. The scan then finds nothing, and `check-game.js` shows why.
- Writes aren't atomic. The game can read between two related edits.
- With no franchise loaded, a full scan may take several seconds. It yields between chunks, but measure it, and consider a limit if it's bad.
- Parsing tables and reading records still runs on the calling thread, as it does for files.
- Enum names that share a value read back as the first match (`Star` reads as `College_Impact`). Existing behaviour, noted in the README.
