import fs from 'fs';
import os from 'os';
import path from 'path';
import { expect } from 'chai';
import FranchiseFile from '../../src/FranchiseFile.js';
import { FranchiseSourceError } from '../../src/FranchiseSource.js';

const UNCOMPRESSED_PATH = 'tests/data/26UNCOMPRESS.frt';
const COMPRESSED_PATH = 'tests/data/CAREER-26COMPRESS';
const PLAYER_TABLE_ID = 1612938518;
const pristine = fs.readFileSync(UNCOMPRESSED_PATH);

/** A source that keeps its franchise in a Buffer. */
class BufferSource {
    constructor(contents = pristine) {
        this.contents = Buffer.from(contents);
        this.writes = [];
        this.calls = [];
        this.closeCount = 0;
    }
    read() {
        return { contents: this.contents, gameYear: 26, gameType: 'madden' };
    }
    open() {
        this.calls.push('open');
        return this.read();
    }
    refresh() {
        this.calls.push('refresh');
        return this.read();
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
        changes.forEach(({ offset, data }) => data.copy(this.contents, offset));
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

        it('rejects a changed table size', async () => {
            const { source, file, players } = await openSource();
            await players.replaceRawData(
                Buffer.concat([players.data, Buffer.alloc(4)])
            );
            expect(await getCode(file.save())).to.equal('SIZE_CHANGED');
            expect(source.writes).to.eql([]);
            expect(await getCode(file.refresh())).to.equal('UNSAVED_CHANGES');
        });

        it('rejects a save path', async () => {
            const { file } = await openSource();
            expect(await getCode(file.save('some-file'))).to.equal(
                'SAVE_PATH_NOT_SUPPORTED'
            );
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

describe('Refreshing a file', function () {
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
