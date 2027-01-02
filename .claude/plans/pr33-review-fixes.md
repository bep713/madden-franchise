# PR #33 review fixes

## Goal
Fix the findings of the PR #33 review. The public API and the source contract stay as they are.

## Changes

### `src/services/ChangeTracker.js`: whole string slots, no copied serialization
- `collectTable` always calls `table.updateBuffer()`. Remove `applyPendingEdits`, `getChangedFields`, `hasRoomFor` and `applyFieldEdits`.
- If the length is unchanged, copy the result back into the previous `table.data` buffer and keep that buffer. Records share its memory, so `table.data` and `unpackedFileContents` keep showing later edits, as they do today.
- If the length is unchanged, restore the three header words that `updateBuffer()` recalculates: table2 length (`offsetStart - 44`), table3 length (`- 40`) and capacity (`- 24`). Today only the capacity is restored. In older FTC files the word at `-40` changes even without an edit.
- Find slots by position instead of by changed flags: each difference in the string or blob section grows to the slot that contains it. Slots come from `table2Records` and `table3Records` of rows that aren't empty, because empty rows hold meaningless offsets. A slot ends at the next slot's start at the latest, since several rows can share the first slot.
- Differences outside a known slot (for example, columns that weren't read) stay byte ranges.
- JSDoc of `collect()`: say that it writes pending edits into `table.data` and clears record flags, while `table.isChanged` stays set. No rename, because the memory package uses it.

### `src/FranchiseFile.js`
- **Refresh during a file save:** new private `_readSource(discardChanges)`, used by `_refresh`. It waits until no save is running, checks for unsaved edits, then reads and unpacks. If a save started in the meantime, it discards the result or error and tries again. New counter `_startedSaveCount`, raised in `_startSave`. Queued sources never repeat, because their saves can't start during a refresh.
- **URL paths:** `isSamePath` converts `URL` with `fileURLToPath`, and never throws for other types that `fs` accepts. Those only match if they are identical.
- **Throwing `saved` and `save-error` listeners:** they no longer change the result of `save()`. The error is thrown outside the save, so it is an uncaught exception, as on `master`, and autosaves no longer hide it.
- **Truncated contents:** in strict parsing, an out-of-range read in a table header becomes `INVALID_CONTENTS`. So do uncompressed contents from a source that are too short for the file header. Other errors pass through.

### `src/sources/FileSource.js`
- Merge the sync and async branches of `save`, so `postPackFile` is called in one place. `sync` must still finish before `save()` returns.

### `README.md`
- Saves wait for each other and autosaves combine, unless the source sets `canOverlapSaves`.
- `sync` writes before `save()` returns for files only. A source gets it as a hint.
- Incomplete data that still opens from a file is rejected from a source.
- List the library's error codes: `UNSAVED_CHANGES`, `INVALID_CONTENTS`, `SOURCE_DISCONNECTED`.

## Left out
- Splitting save and edit tracking out of `FranchiseFile`: `source-contract.md` keeps ordering there.
- Sharing more between `parse()` and `_refresh()`: they already share their helpers. What's left differs in error and event timing.

## Tests (`tests/unit/FranchiseSource.spec.js`)
Write these first and see them fail:
- an edited string is collected as a whole slot after `hexData` was read
- contents cut 12, 50 and 200 bytes into a table, and a 4-byte `FrTk`, reject with `INVALID_CONTENTS`
- a save that starts while a file refresh is reading: the refresh reads again and succeeds (use `pauseNext` or a stub, not timing)
- `save(new URL(...))` resolves and emits `saved`
- a throwing `saved` listener doesn't reject the save

Also cover: a later edit still shows in `table.data` after a save, and an edit in an FTC file leaves the header words alone.

## Verification
1. Lint, full test suite, type build.
2. Compare `collect()` before and after the change on the fixtures, with number, string, array and emptied-row edits. Only string slots and restored header words may differ.
3. Build `dist` and run the memory package's tests against it.
4. Review the diff against this plan.

Medium change, implemented directly. Nothing is committed or pushed without asking.
