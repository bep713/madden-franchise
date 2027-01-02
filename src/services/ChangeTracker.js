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
// Table2 length, table3 length and capacity, as distances before the header's offsetStart
const RECALCULATED_WORDS = [44, 40, 24];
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
    /**
     * Also writes pending edits into `table.data` and clears the changed flags of records and fields.
     * `table.isChanged` stays set until the save succeeded.
     * @returns {Array<TableChanges>} every table that differs from what was last read or saved
     */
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
    applyPendingEdits(table);
    if (table.data.length !== original.length) {
        const change = {
            offset: 0,
            expected: Buffer.from(original),
            data: Buffer.from(table.data)
        };
        return { table, isResized: true, changes: [change] };
    }
    const changes = getChangedRanges(table, original).map(({ start, end }) => ({
        offset: start,
        expected: Buffer.from(original.subarray(start, end)),
        data: Buffer.from(table.data.subarray(start, end))
    }));
    return { table, isResized: false, changes };
}

/**
 * Writes edits that only exist on records and fields into `table.data`. `table.isChanged` stays set,
 * so the table is collected again if the save fails.
 * @param {FranchiseFileTable} table
 */
function applyPendingEdits(table) {
    const previous = table.data;
    table.updateBuffer();
    if (table.data.length === previous.length) {
        // Records share memory with the previous buffer, so later edits keep showing up in it
        table.data.copy(previous);
        table.data = previous;
    }
}

/**
 * @param {FranchiseFileTable} table
 * @param {Buffer} original as long as the table's data
 * @returns {Array<Range>}
 */
function getChangedRanges(table, original) {
    const { data, header } = table;
    // updateBuffer() recalculates these, often to different values than the game's. That isn't an edit
    RECALCULATED_WORDS.forEach((distance) => {
        const start = header.offsetStart - distance;
        original.copy(data, start, start, start + WORD_SIZE);
    });
    const stringsStart = header.table2StartIndex;
    // The store name before the data can have any length, so words are counted from the rows
    const wordsStart = header.table1StartIndex % WORD_SIZE;
    return [
        ...findDifferences(data, original, 0, wordsStart, 1),
        ...findDifferences(data, original, wordsStart, stringsStart, WORD_SIZE),
        // Strings and blobs are written as whole slots, so a partial write can't mix two values
        ...growToSlots(
            findDifferences(data, original, stringsStart, data.length, 1),
            getSlots(table)
        )
    ];
}

/** @param {FranchiseFileTable} table @returns {Array<Range>} slots of the strings and blobs that were read, in order */
function getSlots({ header, table2Records, table3Records }) {
    /** @type {Map<number, number>} */
    const ends = new Map();
    const addSlots = (fields, sectionStart) => {
        fields.forEach(({ index, hexData, fieldReference }) => {
            // Empty rows hold meaningless offsets
            if (hexData && !fieldReference?._parent?.isEmpty) {
                const start = sectionStart + index;
                const end = start + hexData.length;
                ends.set(start, Math.max(end, ends.get(start) ?? 0));
            }
        });
    };
    addSlots(table2Records, header.table2StartIndex);
    addSlots(table3Records, header.table3StartIndex);
    return (
        Array.from(ends, ([start, end]) => ({ start, end }))
            .sort((a, b) => a.start - b.start)
            // Several rows can share the first slot, with fields of different lengths
            .map(({ start, end }, position, slots) => ({
                start,
                end: Math.min(end, slots[position + 1]?.start ?? end)
            }))
    );
}

/**
 * @param {Array<Range>} ranges in order
 * @param {Array<Range>} slots in order, without overlaps
 * @returns {Array<Range>} the ranges, and every slot that one of them touches
 */
function growToSlots(ranges, slots) {
    let position = 0;
    const touched = slots.filter(({ start, end }) => {
        while (position < ranges.length && ranges[position].end <= start) {
            position += 1;
        }
        return position < ranges.length && ranges[position].start < end;
    });
    return mergeRanges(ranges.concat(touched));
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
