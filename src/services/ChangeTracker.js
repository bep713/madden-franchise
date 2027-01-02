/**
 * @typedef {import('../FranchiseFile.js').default} FranchiseFile
 * @typedef {import('../FranchiseFileTable.js').default} FranchiseFileTable
 * @typedef {{ start: number, end: number }} Range offsets into a table's data
 */
/**
 * One changed range. The buffers are copies.
 * @typedef {Object} TableChange
 * @property {number} offset offset into the table's data
 * @property {Buffer} expected the bytes that were last read or saved
 * @property {Buffer} data the new bytes
 */
/**
 * @typedef {Object} TableChanges
 * @property {FranchiseFileTable} table
 * @property {boolean} isResized if true, `changes` has one entry with the whole old and new table.
 * Otherwise `expected` and `data` always have the same length
 * @property {Array<TableChange>} changes
 */

// Fields never span more than one word, so comparing whole words keeps a field's bytes together
const WORD_SIZE = 4;
// Unchanged blocks of this size are skipped with one native compare
const BLOCK_SIZE = 4096;

/**
 * Finds the bytes that were edited, for sources that only save those. Create one in `onLoaded()`, so
 * every refresh starts with a new one.
 */
export class ChangeTracker {
    /** @param {FranchiseFile} file */
    constructor(file) {
        /** @private */
        this._file = file;
        /** @private Records edit the file's own contents in place, so this is a copy */
        this._contents = Buffer.from(file.unpackedFileContents);
        /** @private @type {Map<FranchiseFileTable, Buffer>} Saved tables that no longer fit in `_contents` */
        this._resizedTables = new Map();
    }
    /** @returns {Array<TableChanges>} every table that differs from what was last read or saved */
    collect() {
        return this._file.tables
            .filter((table) => table.isChanged)
            .map((table) => collectTable(table, this._getOriginal(table)))
            .filter(({ changes }) => changes.length > 0);
    }
    /**
     * Call this after a successful save, so the same changes aren't collected again.
     * @param {Array<TableChanges>} collected what `collect()` returned for that save
     */
    markSaved(collected) {
        collected.forEach(({ table, isResized, changes }) => {
            if (isResized) {
                this._resizedTables.set(table, Buffer.from(changes[0].data));
                return;
            }
            const original = this._getOriginal(table);
            changes.forEach(({ offset, data }) => data.copy(original, offset));
        });
    }
    /** @private @param {FranchiseFileTable} table @returns {Buffer} */
    _getOriginal(table) {
        return (
            this._resizedTables.get(table) ??
            this._contents.subarray(
                table.offset,
                table.offset + table.lengthAtLastSave
            )
        );
    }
}

/** @param {FranchiseFileTable} table @param {Buffer} original @returns {TableChanges} */
function collectTable(table, original) {
    const changedSlots = applyPendingEdits(table);
    if (table.data.length !== original.length) {
        const change = {
            offset: 0,
            expected: Buffer.from(original),
            data: Buffer.from(table.data)
        };
        return { table, isResized: true, changes: [change] };
    }
    const changes = getChangedRanges(table, original, changedSlots).map(
        ({ start, end }) => ({
            offset: start,
            expected: Buffer.from(original.subarray(start, end)),
            data: Buffer.from(table.data.subarray(start, end))
        })
    );
    return { table, isResized: false, changes };
}

/**
 * @param {FranchiseFileTable} table
 * @param {Buffer} original as long as the table's data
 * @param {Array<Range>} changedSlots
 * @returns {Array<Range>}
 */
function getChangedRanges(table, original, changedSlots) {
    // updateBuffer() recalculates the table's capacity, often to a different value than the game's.
    // That isn't an edit
    const capacityStart = table.header.offsetStart - 24;
    original.copy(
        table.data,
        capacityStart,
        capacityStart,
        capacityStart + WORD_SIZE
    );
    const stringsStart = table.header.table2StartIndex;
    // The store name before the data can have any length, so words are counted from the rows
    const wordsStart = table.header.table1StartIndex % WORD_SIZE;
    const ranges = [
        ...findDifferences(table.data, original, 0, wordsStart, 1),
        ...findDifferences(
            table.data,
            original,
            wordsStart,
            stringsStart,
            WORD_SIZE
        )
    ];
    // Strings and blobs are written as whole slots, so a partial write can't mix two values
    const slots = changedSlots.filter(({ start, end }) => {
        return table.data.compare(original, start, end, start, end) !== 0;
    });
    return ranges.concat(
        mergeRanges(
            slots.concat(
                findDifferences(
                    table.data,
                    original,
                    stringsStart,
                    table.data.length,
                    1
                )
            )
        )
    );
}

/**
 * Writes edits that only exist on records and fields into `table.data`. `table.isChanged` stays set,
 * so the table is collected again if the save fails.
 * @param {FranchiseFileTable} table @returns {Array<Range>} slots of the changed strings and blobs
 */
function applyPendingEdits(table) {
    const { header } = table;
    const strings = getChangedFields(table.table2Records);
    const blobs = getChangedFields(table.table3Records);
    const stringsEnd = header.hasThirdTable
        ? header.table3StartIndex
        : table.data.length;
    if (
        // Compact strings move when one changes length
        header.hasCompactTable2 ||
        !hasRoomFor(strings, header.table2StartIndex, stringsEnd) ||
        !hasRoomFor(blobs, header.table3StartIndex, table.data.length)
    ) {
        table.updateBuffer();
        return [];
    }
    const changedRecords = table.records.filter((record) => record.isChanged);
    changedRecords.forEach((record) => {
        // Usually the same memory, but not after updateBuffer() replaced table.data
        record.hexData.copy(
            table.data,
            header.table1StartIndex + record.index * header.record1Size
        );
    });
    if (table.isArray && changedRecords.length > 0) {
        table.arraySizes.forEach((arraySize, index) => {
            table.data.writeUInt32BE(arraySize, header.headerSize + index * 4);
        });
    }
    return [
        ...applyFieldEdits(table, strings, header.table2StartIndex),
        ...applyFieldEdits(table, blobs, header.table3StartIndex)
    ];
}

function getChangedFields(fields) {
    return (
        fields
            .filter((field) => field.isChanged && field.hexData)
            .sort((a, b) => a.index - b.index)
            // Same rule as saving a file: empty rows all point at the first slot
            .filter((field, position) => position === 0 || field.index !== 0)
    );
}

/** @returns {boolean} */
function hasRoomFor(fields, sectionStart, sectionEnd) {
    return fields.every(
        ({ index, hexData }) =>
            sectionStart + index + hexData.length <= sectionEnd
    );
}

/** @returns {Array<Range>} */
function applyFieldEdits(table, fields, sectionStart) {
    return fields.map(({ index, hexData }) => {
        const start = sectionStart + index;
        hexData.copy(table.data, start);
        return { start, end: start + hexData.length };
    });
}

/** @returns {Array<Range>} */
function findDifferences(current, original, from, to, unitSize) {
    const ranges = [];
    for (let block = from; block < to; block += BLOCK_SIZE) {
        const blockEnd = Math.min(block + BLOCK_SIZE, to);
        if (current.compare(original, block, blockEnd, block, blockEnd) === 0) {
            continue;
        }
        for (let start = block; start < blockEnd; start += unitSize) {
            const end = Math.min(start + unitSize, blockEnd);
            let isDifferent = false;
            for (let i = start; i < end; i++) {
                if (current[i] !== original[i]) {
                    isDifferent = true;
                    break;
                }
            }
            if (isDifferent) {
                ranges.push({ start, end });
            }
        }
    }
    return mergeRanges(ranges);
}

/** Joins ranges that touch or overlap. @param {Array<Range>} ranges @returns {Array<Range>} */
function mergeRanges(ranges) {
    const merged = [];
    ranges
        .sort((a, b) => a.start - b.start)
        .forEach(({ start, end }) => {
            const last = merged[merged.length - 1];
            if (last && start <= last.end) {
                last.end = Math.max(last.end, end);
            } else {
                merged.push({ start, end });
            }
        });
    return merged;
}

export default ChangeTracker;
