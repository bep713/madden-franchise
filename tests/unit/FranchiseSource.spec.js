import fs from 'fs';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';
import { expect } from 'chai';
import FranchiseFile from '../../src/FranchiseFile.js';
import { FranchiseSourceError } from '../../src/FranchiseSource.js';
import { ChangeTracker } from '../../src/services/ChangeTracker.js';

const UNCOMPRESSED_PATH = 'tests/data/26UNCOMPRESS.frt';
const COMPRESSED_PATH = 'tests/data/CAREER-26COMPRESS';
const FTC_PATH = 'tests/data/M22_FTC_COMPRESS.FTC';
const PLAYER_TABLE_ID = 1612938518;
const pristine = fs.readFileSync(UNCOMPRESSED_PATH);

/** A source that keeps its franchise in a Buffer, and only writes what changed. */
class BufferSource {
    constructor(contents = pristine) {
        this.contents = Buffer.from(contents);
        this.writes = [];
        this.calls = [];
        this.closeCount = 0;
        this.loadCount = 0;
        this.canResize = false;
    }
    read() {
        return {
            contents: Buffer.from(this.contents),
            gameYear: 26,
            gameType: 'madden'
        };
    }
    open() {
        this.calls.push('open');
        return this.read();
    }
    refresh() {
        this.calls.push('refresh');
        return this.read();
    }
    onLoaded(file) {
        this.loadCount += 1;
        this.tracker = new ChangeTracker(file);
    }
    async save(file, options) {
        if (options.path) {
            throw new FranchiseSourceError('NO_PATHS', 'no paths');
        }
        const collected = this.tracker.collect();
        if (collected.length === 0) {
            return;
        }
        if (!this.canResize && collected.some(({ isResized }) => isResized)) {
            throw new FranchiseSourceError('NO_RESIZING', 'no resizing');
        }
        const changes = collected.flatMap(({ table, changes }) =>
            changes.map((change) => ({
                ...change,
                offset: table.offset + change.offset
            }))
        );
        await this.write(changes, { ...options, file });
        this.tracker.markSaved(collected);
    }
    write(changes, options) {
        this.calls.push('write');
        this.writes.push({ changes, options });
        if (!options.force) {
            changes.forEach(({ offset, expected }) => {
                const current = this.contents.subarray(
                    offset,
                    offset + expected.length
                );
                if (!current.equals(expected)) {
                    throw new FranchiseSourceError('CONFLICT', 'conflict');
                }
            });
        }
        // From the end, because a resized table moves everything after it
        [...changes]
            .sort((a, b) => b.offset - a.offset)
            .forEach(({ offset, expected, data }) => {
                this.contents = Buffer.concat([
                    this.contents.subarray(0, offset),
                    data,
                    this.contents.subarray(offset + expected.length)
                ]);
            });
    }
    close() {
        this.calls.push('close');
        this.closeCount += 1;
    }
}

function deferred() {
    const result = {};
    result.promise = new Promise((resolve, reject) => {
        Object.assign(result, { resolve, reject });
    });
    return result;
}

/** Makes the next call of a source method wait until `finish` is called. */
function pauseNext(source, method) {
    const original = source[method];
    const started = deferred();
    const gate = deferred();
    source[method] = async function (...args) {
        source[method] = original;
        started.resolve();
        await gate.promise;
        return original.apply(source, args);
    };
    return { started: started.promise, finish: gate.resolve };
}

async function getCode(promise) {
    try {
        await promise;
    } catch (err) {
        return err.code;
    }
    return 'did not reject';
}

async function openSource(source = new BufferSource(), settings = {}) {
    const file = await FranchiseFile.create(null, { ...settings, source });
    const players = file.getTableByUniqueId(PLAYER_TABLE_ID);
    await players.readRecords();
    const player = players.records.find((record) => !record.isEmpty);
    return { source, file, players, player };
}

/** Adds room for strings at the end of a table, so it stays valid. */
function growTable({ data, header }) {
    const grown = Buffer.concat([data, Buffer.alloc(8)]);
    grown.writeUInt32BE(header.table2Length + 8, header.offsetStart - 44);
    return grown;
}

/** Byte position of a record in the whole franchise. */
function getRecordOffset(table, record) {
    return (
        table.offset +
        table.header.table1StartIndex +
        record.index * table.header.record1Size
    );
}

describe('Franchise source unit tests', function () {
    this.timeout(20000);

    describe('opening', () => {
        it('has the same values as the file route', async () => {
            const { file, players } = await openSource();
            const fromFile = await FranchiseFile.create(UNCOMPRESSED_PATH, {
                gameYearOverride: 26
            });
            const filePlayers = fromFile.getTableByUniqueId(PLAYER_TABLE_ID);
            await filePlayers.readRecords();

            expect(file.type).to.eql(fromFile.type);
            expect(file.filePath).to.equal(null);
            expect(file.packedFileContents).to.equal(undefined);
            expect(file.expectedSchemaVersion).to.eql(
                fromFile.expectedSchemaVersion
            );
            expect(file.schemaList.path).to.equal(fromFile.schemaList.path);
            expect(file.assetTable).to.eql(fromFile.assetTable);
            expect(file.tables.map((table) => table.name)).to.eql(
                fromFile.tables.map((table) => table.name)
            );
            [0, 1, 100].forEach((index) => {
                players.loadedOffsets.forEach(({ name }) => {
                    expect(players.records[index][name]).to.eql(
                        filePlayers.records[index][name]
                    );
                });
            });
        });

        it('accepts a source that returns promises', async () => {
            const source = new BufferSource();
            const open = source.open;
            source.open = async () => open.call(source);
            const { player } = await openSource(source);
            expect(player.FirstName).to.be.a('string');
        });

        it('does not put the source on the settings', async () => {
            const { file } = await openSource();
            expect(file.settings).to.not.have.property('source');
        });

        it('the constructor rejects a source', () => {
            expect(
                () => new FranchiseFile(null, { source: new BufferSource() })
            ).to.throw(/create/);
        });

        it('rejects a file path together with a source', async () => {
            const source = new BufferSource();
            let error;
            await FranchiseFile.create(UNCOMPRESSED_PATH, { source }).catch(
                (err) => (error = err)
            );
            expect(error.message).to.match(/not both/);
            expect(source.calls).to.eql([]);
        });

        it('closes the source if its contents are unusable', async () => {
            const source = new BufferSource(Buffer.alloc(100));
            expect(
                await getCode(FranchiseFile.create(null, { source }))
            ).to.equal('INVALID_CONTENTS');
            expect(source.closeCount).to.equal(1);
        });

        it('rejects tables that run past the end', async () => {
            const source = new BufferSource(pristine.subarray(0, 10000000));
            expect(
                await getCode(FranchiseFile.create(null, { source }))
            ).to.equal('INVALID_CONTENTS');
        });

        it('rejects contents that end inside a header', async () => {
            const { file } = await openSource();
            const { offset } = file.tables[100];
            for (const length of [4, offset + 12, offset + 50, offset + 200]) {
                const source = new BufferSource(pristine.subarray(0, length));
                expect(
                    await getCode(FranchiseFile.create(null, { source })),
                    `${length} bytes`
                ).to.equal('INVALID_CONTENTS');
            }
        });

        it('rejects compressed contents with a game year', async () => {
            const source = {
                open: () => ({
                    contents: fs.readFileSync(COMPRESSED_PATH),
                    gameYear: 26
                })
            };
            expect(
                await getCode(FranchiseFile.create(null, { source }))
            ).to.equal('INVALID_CONTENTS');
        });

        it('detects and unpacks a save without a game year', async () => {
            const contents = fs.readFileSync(COMPRESSED_PATH);
            const { file, player } = await openSource({
                open: () => ({ contents })
            });
            const fromFile = await FranchiseFile.create(COMPRESSED_PATH);
            expect(file.type).to.eql(fromFile.type);
            expect(file.expectedSchemaVersion).to.eql(
                fromFile.expectedSchemaVersion
            );
            expect(file.packedFileContents).to.equal(contents);
            expect(
                file.unpackedFileContents.equals(fromFile.unpackedFileContents)
            ).to.equal(true);
            expect(player.FirstName).to.be.a('string');
        });

        it('calls onLoaded with unpacked contents, before anything is parsed', async () => {
            const loaded = [];
            await openSource({
                open: () => ({ contents: fs.readFileSync(COMPRESSED_PATH) }),
                onLoaded: ({ unpackedFileContents, tables }) =>
                    loaded.push({
                        start: unpackedFileContents.toString('latin1', 0, 4),
                        tables
                    })
            });
            expect(loaded).to.eql([{ start: 'FrTk', tables: undefined }]);
        });
    });

    describe('saving', () => {
        it('writes the same bytes as the file route', async () => {
            const { source, file, players, player } = await openSource();
            const fromFile = await FranchiseFile.create(UNCOMPRESSED_PATH, {
                gameYearOverride: 26
            });
            const filePlayers = fromFile.getTableByUniqueId(PLAYER_TABLE_ID);
            await filePlayers.readRecords();
            const reference = players.loadedOffsets.find(
                (offset) => offset.isReference
            ).name;
            const edits = {
                FirstName: 'Al',
                AwarenessRating: player.AwarenessRating === 50 ? 51 : 50,
                Position: player.Position === 'QB' ? 'HB' : 'QB',
                [reference]: '00000000000000000000000000000000'
            };
            if (player[reference] === edits[reference]) {
                edits[reference] = '00100000000000100000000000000011';
            }
            Object.assign(player, edits);
            Object.assign(filePlayers.records[player.index], edits);

            await file.save();

            const expected = fromFile.strategy.file.generateUnpackedContents(
                fromFile.tables,
                fromFile.unpackedFileContents
            );
            expect(source.contents.equals(expected)).to.equal(true);
            expect(source.contents.equals(pristine)).to.equal(false);
            expect(source.writes[0].options.force).to.equal(false);
            expect(source.writes[0].options.file).to.equal(file);
        });

        it('writes only the word that holds an edited number', async () => {
            const { source, file, players, player } = await openSource();
            player.AwarenessRating = player.AwarenessRating === 50 ? 51 : 50;
            await file.save();

            const field = player.getFieldByKey('AwarenessRating');
            const offset =
                getRecordOffset(players, player) +
                Math.floor(field.offset.offset / 32) * 4;
            const { changes } = source.writes[0];
            expect(changes).to.have.length(1);
            expect(changes[0].offset).to.equal(offset);
            expect(changes[0].data).to.have.length(4);
            expect(
                changes[0].expected.equals(
                    pristine.subarray(offset, offset + 4)
                )
            ).to.equal(true);
        });

        it('writes the whole slot of an edited string', async () => {
            const { source, file, players, player } = await openSource();
            player.FirstName = `Z${player.FirstName.slice(1)}`;
            await file.save();

            const field = player.getFieldByKey('FirstName').secondTableField;
            const { changes } = source.writes[0];
            expect(changes).to.have.length(1);
            expect(changes[0].offset).to.equal(
                players.offset + players.header.table2StartIndex + field.index
            );
            expect(changes[0].data).to.have.length(field.maxLength);
        });

        it('writes the whole slot after the table buffer was rebuilt', async () => {
            const { source, file, players, player } = await openSource();
            player.FirstName = `Z${player.FirstName.slice(1)}`;
            expect(players.hexData.length).to.be.above(0);
            await file.save();

            const field = player.getFieldByKey('FirstName').secondTableField;
            const { changes } = source.writes[0];
            expect(changes).to.have.length(1);
            expect(changes[0].offset).to.equal(
                players.offset + players.header.table2StartIndex + field.index
            );
            expect(changes[0].data).to.have.length(field.maxLength);
        });

        it('shows later edits in the table data after a save', async () => {
            const { file, players, player } = await openSource();
            player.FirstName = 'Al';
            await file.save();
            const before = Buffer.from(players.data);
            player.AwarenessRating = player.AwarenessRating === 50 ? 51 : 50;
            expect(players.data.equals(before)).to.equal(false);
        });

        it('does not write header words that are recalculated in older FTC files', async () => {
            let changes;
            const file = await FranchiseFile.create(null, {
                source: {
                    open: () => ({ contents: fs.readFileSync(FTC_PATH) }),
                    onLoaded(loaded) {
                        this.tracker = new ChangeTracker(loaded);
                    },
                    save() {
                        changes = this.tracker.collect()[0].changes;
                    }
                }
            });
            const table = file.getTableByUniqueId(PLAYER_TABLE_ID);
            await table.readRecords();
            const record = table.records.find((row) => !row.isEmpty);
            const field = record.getFieldByKey('AwarenessRating');
            field.value = field.value === 1 ? 0 : 1;
            expect(table.hexData.length).to.be.above(0);
            await file.save();

            expect(changes).to.have.length(1);
            expect(changes[0].offset).to.be.at.least(
                table.header.table1StartIndex
            );
        });

        it('writes edited array entries and sizes', async () => {
            const { source, file } = await openSource();
            const table = file.tables.find(
                ({ isArray, name }) => isArray && name === 'Player[]'
            );
            await table.readRecords();
            const record = table.records.find((row) => row.arraySize > 1);
            const key = record.fieldsArray[record.arraySize - 1].key;
            record[key] = '00000000000000000000000000000000';
            await file.save();

            const sizeOffset =
                table.offset + table.header.headerSize + record.index * 4;
            expect(source.contents.readUInt32BE(sizeOffset)).to.equal(
                record.arraySize
            );
            expect(source.writes[0].changes).to.have.length(2);
        });

        it('clears the changed flags and has nothing left to write', async () => {
            const { source, file, players, player } = await openSource();
            player.FirstName = 'Al';
            await file.save();
            expect(players.isChanged).to.equal(false);
            expect(player.isChanged).to.equal(false);
            await file.save();
            expect(source.writes).to.have.length(1);
        });

        it('still finds edits after the table buffer was rebuilt', async () => {
            const { source, file, players, player } = await openSource();
            player.AwarenessRating = player.AwarenessRating === 50 ? 51 : 50;
            expect(players.hexData.length).to.be.above(0);
            player.FirstName = 'Al';
            await file.save();
            player.LastName = 'Bo';
            await file.save();

            const reopened = await openSource(
                new BufferSource(source.contents)
            );
            const saved = reopened.players.records[player.index];
            expect(saved.AwarenessRating).to.equal(player.AwarenessRating);
            expect(saved.FirstName).to.equal('Al');
            expect(saved.LastName).to.equal('Bo');
        });

        it('does not write a table capacity that hexData recalculated', async () => {
            const { source, file } = await openSource();
            const table = file.getTableById(4271); // LeagueSetting
            await table.readRecords();
            const capacityOffset = table.offset + table.header.offsetStart - 24;
            expect(table.hexData.length).to.be.above(0);
            expect(
                table.data.readUInt32BE(capacityOffset - table.offset)
            ).to.not.equal(pristine.readUInt32BE(capacityOffset));

            const record = table.records[0];
            const field = record.fieldsArray.find(({ value }) => {
                return typeof value === 'number';
            });
            field.value = field.value === 1 ? 0 : 1;
            await file.save();

            const { changes } = source.writes[0];
            expect(changes).to.have.lengthOf(1);
            expect(changes[0].offset).to.be.at.least(
                getRecordOffset(table, record)
            );
            expect(source.contents.readUInt32BE(capacityOffset)).to.equal(
                pristine.readUInt32BE(capacityOffset)
            );
        });

        it('writes whole fields if the table does not start on a word boundary', async () => {
            const { source, file } = await openSource();
            const table = file.getTableById(4304); // TeamRevenue_WeeklyRevenueInt[]
            await table.readRecords();
            expect(table.header.table1StartIndex % 4).to.not.equal(0);
            const record = table.records[1];
            const field = record.fieldsArray[0];
            const lastBit = field.value.endsWith('1') ? '0' : '1';
            field.value = field.value.slice(0, -1) + lastBit;
            await file.save();

            const { changes } = source.writes[0];
            expect(changes).to.have.lengthOf(1);
            expect(changes[0].offset).to.equal(getRecordOffset(table, record));
            expect(changes[0].data).to.have.lengthOf(4);
        });

        it('keeps an edit made during a save pending', async () => {
            const { source, file, players, player } = await openSource();
            const write = pauseNext(source, 'write');
            player.FirstName = 'Al';
            const save = file.save();
            await write.started;
            player.FirstName = 'Bo';
            write.finish();
            await save;
            expect(players.isChanged).to.equal(true);

            await file.save();
            expect(players.isChanged).to.equal(false);
            const reopened = await openSource(
                new BufferSource(source.contents)
            );
            expect(reopened.players.records[player.index].FirstName).to.equal(
                'Bo'
            );
        });

        it('keeps edits pending if the source rejects them', async () => {
            const { source, file, players, player } = await openSource();
            const errors = [];
            file.on('save-error', (err) => errors.push(err.code));
            const original = source.write;
            source.write = () => {
                throw new FranchiseSourceError('UNSUPPORTED_EDIT', 'no');
            };
            player.FirstName = 'Al';
            expect(await getCode(file.save())).to.equal('UNSUPPORTED_EDIT');
            expect(errors).to.eql(['UNSUPPORTED_EDIT']);
            expect(players.isChanged).to.equal(true);
            expect(source.contents.equals(pristine)).to.equal(true);

            source.write = original;
            await file.save();
            expect(source.writes).to.have.length(1);
        });

        it('rejects a conflict unless forced', async () => {
            const { source, file, players, player } = await openSource();
            const field = player.getFieldByKey('AwarenessRating');
            player.AwarenessRating = player.AwarenessRating === 50 ? 51 : 50;
            source.contents[
                getRecordOffset(players, player) +
                    Math.floor(field.offset.offset / 32) * 4
            ] ^= 0xff;
            expect(await getCode(file.save())).to.equal('CONFLICT');
            await file.save(null, { force: true });
            expect(players.isChanged).to.equal(false);
        });

        it('lets the source reject a changed table size', async () => {
            const { source, file, players } = await openSource();
            await players.replaceRawData(
                Buffer.concat([players.data, Buffer.alloc(4)])
            );
            expect(await getCode(file.save())).to.equal('NO_RESIZING');
            expect(source.writes).to.eql([]);
            expect(await getCode(file.refresh())).to.equal('UNSAVED_CHANGES');
        });

        it('lets the source save a changed table size', async () => {
            const { source, file, players, player } = await openSource();
            source.canResize = true;
            const originalSize = players.data.length;
            await players.replaceRawData(growTable(players), true);
            await file.save();
            const [change] = source.writes[0].changes;
            expect(source.writes[0].changes).to.have.lengthOf(1);
            expect(change.offset).to.equal(players.offset);
            expect(change.expected).to.have.lengthOf(originalSize);
            expect(change.data).to.have.lengthOf(originalSize + 8);
            expect(source.contents).to.have.lengthOf(pristine.length + 8);

            // The next save only has the next edit, compared with the resized table
            players.records[player.index].FirstName = 'Al';
            await file.save();
            expect(source.writes[1].changes).to.have.lengthOf(1);
            expect(source.writes[1].changes[0].data.length).to.be.below(100);
        });

        it('resizes a table if a string no longer fits, like a file save', async () => {
            const { source, file, players, player } = await openSource();
            source.canResize = true;
            const fromFile = await FranchiseFile.create(UNCOMPRESSED_PATH, {
                gameYearOverride: 26
            });
            const filePlayers = fromFile.getTableByUniqueId(PLAYER_TABLE_ID);
            await filePlayers.readRecords();
            [player, filePlayers.records[player.index]].forEach((record) => {
                const string = record.getFieldByKey('FirstName');
                string.secondTableField.offset = players.header.table2Length;
                record.FirstName = 'Al';
            });
            await file.save();
            const [change] = source.writes[0].changes;
            expect(change.data.length).to.be.above(change.expected.length);
            expect(change.data.equals(filePlayers.hexData)).to.equal(true);
        });

        it('refreshes and reopens with a table that grew', async () => {
            const { source, file, players: table } = await openSource();
            source.canResize = true;
            const grown = growTable(table);
            await table.replaceRawData(grown);
            await file.save();
            await file.refresh();

            const reopened = await openSource(
                new BufferSource(source.contents)
            );
            const tableCount = reopened.file.tables.length;
            for (const opened of [file, reopened.file]) {
                expect(opened.tables).to.have.lengthOf(tableCount);
                const players = opened.getTableByUniqueId(PLAYER_TABLE_ID);
                expect(players.data.equals(grown)).to.equal(true);
                await players.readRecords();
                expect(players.records[0].FirstName).to.be.a('string');
            }
        });

        it('passes a save path to the source, which can reject it', async () => {
            const { file } = await openSource();
            expect(await getCode(file.save('some-file'))).to.equal('NO_PATHS');
        });

        it('keeps edits pending after a save to a path', async () => {
            const paths = [];
            const { file, players, player } = await openSource({
                open: () => new BufferSource().read(),
                save: (_file, { path }) => paths.push(path)
            });
            player.FirstName = 'Al';
            await file.save('some-file');
            expect(players.isChanged).to.equal(true);
            expect(await getCode(file.refresh())).to.equal('UNSAVED_CHANGES');
            await file.save();
            expect(players.isChanged).to.equal(false);
            expect(paths).to.eql(['some-file', null]);
        });

        it('runs saves at the same time if the source can overlap them', async () => {
            const gate = deferred();
            let started = 0;
            const { file } = await openSource({
                canOverlapSaves: true,
                open: () => new BufferSource().read(),
                save: () => {
                    started += 1;
                    return gate.promise;
                }
            });
            const saves = [file.save(), file.save()];
            expect(started).to.equal(2);
            gate.resolve();
            await Promise.all(saves);
        });
    });

    describe('saveOnChange', () => {
        it('combines edits into one forced write', async () => {
            const { source, file, player } = await openSource(undefined, {
                saveOnChange: true
            });
            const saved = new Promise((resolve) => file.on('saved', resolve));
            player.FirstName = 'Al';
            player.LastName = 'Bo';
            expect(source.writes).to.eql([]);
            await saved;
            expect(source.writes).to.have.length(1);
            expect(source.writes[0].options.force).to.equal(true);
        });

        it('reports a failure through save-error', async () => {
            const { source, file, players, player } = await openSource(
                undefined,
                { saveOnChange: true }
            );
            source.write = async () => {
                throw new FranchiseSourceError('WRITE_FAILED', 'no');
            };
            const failed = new Promise((resolve) =>
                file.on('save-error', resolve)
            );
            player.FirstName = 'Al';
            expect((await failed).code).to.equal('WRITE_FAILED');
            expect(players.isChanged).to.equal(true);
        });
    });

    describe('refreshing and disconnecting', () => {
        it('runs saves, refreshes and disconnectSource() in call order', async () => {
            const { source, file, player } = await openSource();
            const write = pauseNext(source, 'write');
            player.FirstName = 'Al';
            const all = [
                file.save(),
                file.refresh(),
                file.save(),
                file.disconnectSource()
            ];
            await write.started;
            expect(source.calls).to.eql(['open']);
            write.finish();
            await Promise.all(all);
            expect(source.calls).to.eql(['open', 'write', 'refresh', 'close']);

            await file.disconnectSource();
            expect(source.closeCount).to.equal(1);
            expect(await getCode(file.save())).to.equal('SOURCE_DISCONNECTED');
            expect(await getCode(file.refresh())).to.equal(
                'SOURCE_DISCONNECTED'
            );
        });

        it('picks up new values and keeps the schema', async () => {
            const { source, file, players, player } = await openSource();
            const other = await openSource(source);
            other.player.FirstName = 'Al';
            await other.file.save();

            const { schemaList } = file;
            await file.refresh();
            const refreshed = file.getTableByUniqueId(PLAYER_TABLE_ID);
            await refreshed.readRecords();
            expect(refreshed).to.not.equal(players);
            expect(refreshed.records[player.index].FirstName).to.equal('Al');
            expect(file.schemaList).to.equal(schemaList);

            // Edits to the old objects are ignored, edits to the new ones are saved
            player.LastName = 'Old';
            await file.save();
            expect(source.writes).to.have.length(1);
            refreshed.records[player.index].LastName = 'New';
            await file.save();
            expect(source.writes).to.have.length(2);
        });

        it('calls onLoaded only for refreshes that were accepted', async () => {
            const { source, file, player } = await openSource();
            expect(source.loadCount).to.equal(1);
            const refresh = pauseNext(source, 'refresh');
            const result = getCode(file.refresh());
            await refresh.started;
            player.FirstName = 'Al';
            refresh.finish();
            expect(await result).to.equal('UNSAVED_CHANGES');
            expect(source.loadCount).to.equal(1);

            await file.refresh({ discardChanges: true });
            expect(source.loadCount).to.equal(2);
        });

        it('counts a value that was changed back as an unsaved edit', async () => {
            const { source, file, player } = await openSource();
            const original = player.AwarenessRating;
            player.AwarenessRating = original === 50 ? 51 : 50;
            player.AwarenessRating = original;
            expect(await getCode(file.refresh())).to.equal('UNSAVED_CHANGES');
            await file.save();
            expect(source.writes).to.eql([]);
            await file.refresh();
        });

        it('stays connected if the source has no close()', async () => {
            const { file } = await openSource({
                open: () => new BufferSource().read(),
                refresh: () => new BufferSource().read(),
                save: () => {}
            });
            await file.disconnectSource();
            await file.save();
            await file.refresh();
        });

        it('handles added and removed tables', async () => {
            const { source, file } = await openSource();
            const count = file.tables.length;
            const last = file.tables[count - 1];
            source.contents = Buffer.from(pristine.subarray(0, last.offset));
            await file.refresh();
            expect(file.tables).to.have.length(count - 1);
            expect(file.getTableById(last.header.tableId)).to.equal(undefined);

            source.contents = Buffer.from(pristine);
            await file.refresh();
            expect(file.tables).to.have.length(count);
        });

        it('rejects with unsaved edits unless they are discarded', async () => {
            const { source, file, player } = await openSource();
            player.FirstName = 'Al';
            expect(await getCode(file.refresh())).to.equal('UNSAVED_CHANGES');
            expect(source.calls).to.eql(['open']);

            await file.refresh({ discardChanges: true });
            await file.save();
            expect(source.writes).to.eql([]);
        });

        it('rejects if an edit is made during the refresh', async () => {
            const { source, file, players, player } = await openSource();
            const refresh = pauseNext(source, 'refresh');
            const result = getCode(file.refresh());
            await refresh.started;
            player.FirstName = 'Al';
            refresh.finish();
            expect(await result).to.equal('UNSAVED_CHANGES');
            expect(file.getTableByUniqueId(PLAYER_TABLE_ID)).to.equal(players);
            await file.save();
            expect(source.writes).to.have.length(1);
        });

        it('keeps the current data if the new contents are incomplete', async () => {
            const { source, file, players } = await openSource();
            source.contents = source.contents.subarray(0, 10000000);
            expect(await getCode(file.refresh())).to.equal('INVALID_CONTENTS');
            expect(file.getTableByUniqueId(PLAYER_TABLE_ID)).to.equal(players);
        });
    });
});

describe('Saving and refreshing a file', function () {
    this.timeout(20000);
    let directory;
    let filePath;

    beforeEach(() => {
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'franchise-'));
        filePath = path.join(directory, 'CAREER-REFRESH');
        fs.copyFileSync(COMPRESSED_PATH, filePath);
    });
    afterEach(() => {
        fs.rmSync(directory, { recursive: true, force: true });
    });

    async function open() {
        const file = await FranchiseFile.create(filePath);
        return { file, player: await readPlayer(file) };
    }
    async function readPlayer(file) {
        const players = file.getTableByUniqueId(PLAYER_TABLE_ID);
        await players.readRecords(['FirstName']);
        return players.records[0];
    }

    it('keeps later edits out of a save that is still running', async () => {
        const { file, player } = await open();
        const paths = ['A', 'B'].map((name) => path.join(directory, name));
        player.FirstName = 'Al';
        const first = file.save(paths[0]);
        player.FirstName = 'Bo';
        await Promise.all([first, file.save(paths[1])]);
        const names = await Promise.all(
            paths.map(async (savedPath) => {
                const saved = await FranchiseFile.create(savedPath);
                return (await readPlayer(saved)).FirstName;
            })
        );
        expect(names).to.eql(['Al', 'Bo']);
    });

    [false, true].forEach((sync) => {
        it(`emits only save-error if a save fails (sync: ${sync})`, async () => {
            const { file } = await open();
            const events = [];
            file.on('saved', () => events.push('saved'));
            file.on('save-error', (err) => events.push(err.code));
            const missing = path.join(directory, 'missing', 'CAREER');
            expect(await getCode(file.save(missing, { sync }))).to.equal(
                'ENOENT'
            );
            expect(events).to.eql(['ENOENT']);
        });
    });

    it('reports a failed autosave only through save-error', async () => {
        const { file, player } = await open();
        const unhandled = [];
        const onUnhandled = (err) => unhandled.push(err);
        process.on('unhandledRejection', onUnhandled);
        try {
            file.filePath = path.join(directory, 'missing', 'CAREER');
            file.settings.saveOnChange = true;
            const failed = new Promise((resolve) =>
                file.on('save-error', resolve)
            );
            player.FirstName = 'Al';
            expect((await failed).code).to.equal('ENOENT');
            await new Promise((resolve) => setImmediate(resolve));
            expect(unhandled).to.eql([]);
            expect(file.settings.saveOnChange).to.equal(true);
        } finally {
            process.off('unhandledRejection', onUnhandled);
        }
    });

    it('picks up changes on disk', async () => {
        const { file } = await open();
        const other = await open();
        other.player.FirstName = 'Al';
        await other.file.save();
        await file.refresh();
        expect((await readPlayer(file)).FirstName).to.equal('Al');
    });

    it('rejects with unsaved edits unless they are discarded', async () => {
        const { file, player } = await open();
        const original = player.FirstName;
        player.FirstName = 'Al';
        expect(await getCode(file.refresh())).to.equal('UNSAVED_CHANGES');
        await file.refresh({ discardChanges: true });
        expect((await readPlayer(file)).FirstName).to.equal(original);
    });

    it('waits for a save in progress', async () => {
        const { file, player } = await open();
        player.FirstName = 'Al';
        const save = file.save();
        await file.refresh();
        expect((await readPlayer(file)).FirstName).to.equal('Al');
        await save;
    });

    it('reads again if a save starts during a refresh', async () => {
        const { file, player } = await open();
        const source = file._source;
        const { refresh } = source;
        let save;
        let readCount = 0;
        source.refresh = async (...args) => {
            readCount += 1;
            const { contents } = await refresh.apply(source, args);
            if (readCount > 1) {
                return { contents };
            }
            save = file.save();
            return { contents: contents.subarray(0, 2000000) };
        };
        await file.refresh();
        await save;
        expect(readCount).to.equal(2);
        expect((await readPlayer(file)).FirstName).to.equal(player.FirstName);
    });

    it('saves to a URL', async () => {
        const { file, player } = await open();
        const events = [];
        file.on('saved', () => events.push('saved'));
        player.FirstName = 'Al';
        await file.save(pathToFileURL(path.join(directory, 'OTHER')));
        expect(events).to.eql(['saved']);
        expect(await getCode(file.refresh())).to.equal('UNSAVED_CHANGES');
        await file.save(pathToFileURL(filePath));
        await file.refresh();
        expect((await readPlayer(file)).FirstName).to.equal('Al');
    });

    it('a listener that throws does not change the result of a save', async () => {
        const { file } = await open();
        const uncaught = [];
        const mochaListeners = process.listeners('uncaughtException');
        process.removeAllListeners('uncaughtException');
        process.on('uncaughtException', (err) => uncaught.push(err.message));
        try {
            file.on('saved', () => {
                throw new Error('saved listener');
            });
            file.on('save-error', () => {
                throw new Error('save-error listener');
            });
            expect(await file.save()).to.equal('saved');
            const missing = path.join(directory, 'missing', 'CAREER');
            expect(await getCode(file.save(missing))).to.equal('ENOENT');
            await new Promise((resolve) => setImmediate(resolve));
        } finally {
            process.removeAllListeners('uncaughtException');
            mochaListeners.forEach((listener) =>
                process.on('uncaughtException', listener)
            );
        }
        expect(uncaught).to.eql(['saved listener', 'save-error listener']);
    });

    it('still rejects after a save to another path', async () => {
        const { file, player } = await open();
        player.FirstName = 'Al';
        await file.save(path.join(directory, 'OTHER'));
        expect(await getCode(file.refresh())).to.equal('UNSAVED_CHANGES');
        await file.save();
        await file.refresh();
    });

    [false, true].forEach((sync) => {
        it(`still rejects after a failed save (sync: ${sync})`, async () => {
            const { file, player } = await open();
            player.FirstName = 'Al';
            file.filePath = path.join(directory, 'missing', 'CAREER');
            expect(await getCode(file.save(null, { sync }))).to.equal('ENOENT');
            file.filePath = filePath;
            expect(await getCode(file.refresh())).to.equal('UNSAVED_CHANGES');
        });
    });

    it('keeps the current data if the file is missing or incomplete', async () => {
        const { file } = await open();
        const { tables } = file;
        const contents = fs.readFileSync(filePath);
        for (const length of [0, 1000, 2000000]) {
            fs.writeFileSync(filePath, contents.subarray(0, length));
            expect(await getCode(file.refresh())).to.not.equal(
                'did not reject'
            );
            expect(file.tables).to.equal(tables);
        }
        fs.rmSync(filePath);
        expect(await getCode(file.refresh())).to.equal('ENOENT');
        expect(file.tables).to.equal(tables);
    });

    it('disconnectSource() does nothing', async () => {
        const { file } = await open();
        await file.disconnectSource();
        await file.refresh();
    });
});
