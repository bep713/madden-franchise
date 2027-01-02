import { FranchiseSourceError } from '../FranchiseSource.js';

/**
 * @typedef {import('../FranchiseFileTable.js').default} FranchiseFileTable
 * @typedef {import('../FranchiseSource.js').SourceChange} SourceChange
 * @typedef {{ start: number, end: number }} Range offsets into a table's data
 */

// Fields never span more than one word, so comparing whole words keeps a field's bytes together
const WORD_SIZE = 4;
// Unchanged blocks of this size are skipped with one native compare
const BLOCK_SIZE = 4096;

/**
 * Finds every byte that differs between the tables and the pristine contents.
 * @param {Iterable<FranchiseFileTable>} tables @param {Buffer} pristine @returns {Array<SourceChange>}
 */
export function collectSourceChanges(tables, pristine) {
    const changes = [];
    for (const table of tables) {
        for (const { start, end } of getChangedRanges(table, pristine)) {
            const offset = table.offset + start;
            changes.push({
                offset,
                expected: Buffer.from(
                    pristine.subarray(offset, table.offset + end)
                ),
                data: Buffer.from(table.data.subarray(start, end))
            });
        }
    }
    return changes.sort((a, b) => a.offset - b.offset);
}

/** @param {FranchiseFileTable} table @param {Buffer} pristine @returns {boolean} */
export function hasSourceChanges(table, pristine) {
    try {
        return getChangedRanges(table, pristine).length > 0;
    } catch (err) {
        if (err.code === 'SIZE_CHANGED') {
            return true;
        }
        throw err;
    }
}

/** @param {FranchiseFileTable} table */
export function clearChangedFlags(table) {
    table.isChanged = false;
    [table.records, table.table2Records, table.table3Records].forEach(
        (units) => {
            units.forEach((unit) => {
                if (unit.isChanged) {
                    unit.isChanged = false;
                }
            });
        }
    );
}

/** @param {FranchiseFileTable} table @param {Buffer} pristine @returns {Array<Range>} */
function getChangedRanges(table, pristine) {
    const changedSlots = applyPendingEdits(table);
    // The source never changes a table's size, so this stays the length it was read with
    if (table.data.length !== table.lengthAtLastSave) {
        throw sizeChangedError(table);
    }
    const original = pristine.subarray(
        table.offset,
        table.offset + table.data.length
    );
    // updateBuffer() recalculates the table's capacity, often to a different value than the game's.
    // That isn't an edit, and the table's size can't change here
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
 * Writes edits that only exist on records and fields into `table.data`. The changed flags stay set,
 * so nothing is lost if the write fails.
 * @param {FranchiseFileTable} table @returns {Array<Range>} slots of the changed strings and blobs
 */
function applyPendingEdits(table) {
    const { header } = table;
    if (header.hasCompactTable2) {
        // Compact strings move when one changes length, so the table has to be rebuilt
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
    const table2End = header.hasThirdTable
        ? header.table3StartIndex
        : table.data.length;
    return [
        ...applyFieldEdits(
            table,
            table.table2Records,
            header.table2StartIndex,
            table2End
        ),
        ...applyFieldEdits(
            table,
            table.table3Records,
            header.table3StartIndex,
            table.data.length
        )
    ];
}

/** @returns {Array<Range>} */
function applyFieldEdits(table, fields, sectionStart, sectionEnd) {
    const slots = [];
    fields
        .filter((field) => field.isChanged && field.hexData)
        .sort((a, b) => a.index - b.index)
        .forEach((field, position) => {
            if (position > 0 && field.index === 0) {
                // Same rule as saving a file: empty rows all point at the first slot
                return;
            }
            const start = sectionStart + field.index;
            const end = start + field.hexData.length;
            if (end > sectionEnd) {
                throw sizeChangedError(table);
            }
            field.hexData.copy(table.data, start);
            slots.push({ start, end });
        });
    return slots;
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

function sizeChangedError(table) {
    return new FranchiseSourceError(
        'SIZE_CHANGED',
        `The size of table ${table.name} (${table.header.tableId}) changed. A source can only save edits that keep every table the same size.`,
        { tableId: table.header.tableId, tableName: table.name }
    );
}
