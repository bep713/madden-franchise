import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import Constants from './Constants.js';
import events from 'events';
import FranchiseSchema from './FranchiseSchema.js';
import utilService from './services/utilService.js';
import FranchiseFileTable from './FranchiseFileTable.js';
import StrategyPicker from './strategies/StrategyPicker.js';
import FranchiseFileSettings from './FranchiseFileSettings.js';
import schemaPickerService from './services/schemaPicker.js';
import { FranchiseSourceError } from './FranchiseSource.js';
import {
    clearChangedFlags,
    collectSourceChanges,
    hasSourceChanges
} from './services/sourceChanges.js';

const EventEmitter = events.EventEmitter;
const COMPRESSED_DATA_OFFSET = 0x52;
/**
 * @typedef {Object} AssetTable
 * @property {number} assetId
 * @property {number} reference
 */
/**
 * @typedef {Object} RecordReference
 * @property {number} tableId
 * @property {number} rowNumber
 */
/**
 * @typedef {import('./strategies/StrategyPicker.js').FileStrategy} FileStrategy
 * @typedef {import('./strategies/StrategyPicker.js').TableStrategy} TableStrategy
 * @typedef {import('./strategies/StrategyPicker.js').Table2FieldStrategy} Table2FieldStrategy
 * @typedef {import('./strategies/StrategyPicker.js').Table3FieldStrategy} Table3FieldStrategy
 * @typedef {import('./FranchiseSource.js').FranchiseSource} FranchiseSource
 * @typedef {import('./FranchiseSource.js').SourceContents} SourceContents
 */
/**
 * Franchise data that has been read and identified, but not parsed yet
 * @typedef {Object} LoadedContents
 * @property {Buffer} rawContents
 * @property {Buffer?} [packedFileContents]
 * @property {Buffer} unpackedFileContents
 * @property {FileType} type
 * @property {SchemaMetadata} expectedSchemaVersion
 */
class FranchiseFile extends EventEmitter {
    /**
     *
     * @param {string?} filePath null when `settings.source` is used
     * @param {import('./FranchiseFileSettings.js').SettingsParam?} [settings]
     * @returns {Promise<FranchiseFile>}
     */
    static create(filePath, settings) {
        if (settings?.source) {
            return createFromSource(filePath, settings);
        }
        return waitUntilReady(() => new FranchiseFile(filePath, settings));
    }
    /**
     *
     * @param {string} filePath
     * @param {FranchiseFileSettings} settings
     * @param {SourceContents} [openedSource] internal: what `settings.source` returned. Use create() instead
     */
    constructor(filePath, settings, openedSource) {
        super();
        if (settings?.source && !openedSource) {
            throw new Error(
                'The source setting only works with FranchiseFile.create(null, { source }).'
            );
        }
        /** @private @type {FranchiseFileSettings} */
        this._settings = new FranchiseFileSettings(settings);
        this.isLoaded = false;
        // The source is kept here, because updating the settings would drop it
        /** @private @type {FranchiseSource?} */
        this._source = openedSource ? settings.source : null;
        /** @private */
        this._isSourceDisconnected = false;
        /** @private @type {Buffer?} What the source holds. Records edit their table's buffer in place, so this is a separate copy */
        this._pristineContents = null;
        /** @private @type {Set<FranchiseFileTable>} Tables that may differ from the source */
        this._editedTables = new Set();
        /** @private @type {Promise<void>} Runs source operations and refreshes one at a time */
        this._queue = Promise.resolve();
        /** @private */
        this._isAutoSaveQueued = false;
        /** @private @type {Set<Promise<string>>} */
        this._fileSaves = new Set();
        // Table isChanged flags are cleared before a file is written, even if the write fails,
        // so they can't tell whether the file on disk is up to date
        /** @private */
        this._editCount = 0;
        /** @private */
        this._savedEditCount = 0;
        /** @private @type {Map<FranchiseFileTable, function(): void>} */
        this._tableListeners = new Map();
        if (Array.isArray(filePath)) {
            /** @private @type {string} */
            this._filePath = filePath[0];
        } else {
            this._filePath = filePath;
        }
        this._setContents(
            openedSource
                ? loadSourceContents(openedSource, this._settings)
                : loadFileContents(fs.readFileSync(filePath), this._settings)
        );
        if (this._settings.autoParse) {
            this.parse();
        }
    }
    /** @private @param {LoadedContents} loaded */
    _setContents(loaded) {
        /** @private @type {Buffer} */
        this._rawContents = loaded.rawContents;
        /** @private @type {FileType} */
        this._type = loaded.type;
        /** @private @type {number} */
        this._gameYear = loaded.type.year;
        /** @private @type {string} */
        this._gameType = loaded.type.gameType;
        /** @private @type {SchemaMetadata} */
        this._expectedSchemaVersion = loaded.expectedSchemaVersion;
        /** @type {Buffer} */
        this.packedFileContents = loaded.packedFileContents;
        /** @type {Buffer} */
        this.unpackedFileContents = loaded.unpackedFileContents;
        if (this._source) {
            this._pristineContents = Buffer.from(loaded.unpackedFileContents);
        }
    }
    /**
     * Reads all tables and schemas. Emits `ready` or `error` when done.
     */
    parse() {
        this.strategy = StrategyPicker.pick(this.type);
        // A throw in any of these has to end up as an `error` event
        const schemaPromise = new Promise((resolve) => {
            const { schemaList, loaded } = this._loadSchema(
                this._getSchemaPath(this._type, this._expectedSchemaVersion)
            );
            this.schemaList = schemaList;
            resolve(loaded);
        });
        const tablePromise = new Promise((resolve) => {
            /** @type {Array<FranchiseFileTable>} */
            this.tables = this._parseTables(
                this.unpackedFileContents,
                this._type,
                this.strategy,
                this._source !== null
            );
            this.tables.forEach((table) => this._listenToTable(table));
            resolve();
        });
        const assetTablePromise = new Promise((resolve) => {
            /** @type {Array<AssetTable>} */
            this.assetTable = parseAssetTable(this.unpackedFileContents);
            resolve();
        });
        /** @private @type {Promise<void>} */
        this._parsing = Promise.all([
            schemaPromise,
            tablePromise,
            assetTablePromise
        ])
            .then(() => {
                applySchemas(this.tables, this.schemaList);
                this.isLoaded = true;
                this.emit('ready');
            })
            .catch((err) => {
                console.log(err);
                this.emit('error', err);
            });
    }
    /** @private @param {FileType} type @param {SchemaMetadata} expectedSchemaVersion @returns {string} */
    _getSchemaPath(type, expectedSchemaVersion) {
        const schemaMeta = this.settings.schemaOverride
            ? this.settings.schemaOverride
            : expectedSchemaVersion;
        return this.settings.schemaOverride && this.settings.schemaOverride.path
            ? this.settings.schemaOverride.path
            : schemaPickerService.pick(
                  type.year,
                  schemaMeta.major,
                  schemaMeta.minor,
                  this.settings,
                  type.gameType
              ).path;
    }
    /** @private @param {string} schemaPath @returns {{ schemaList: FranchiseSchema, loaded: Promise<void> }} */
    _loadSchema(schemaPath) {
        const schemaList = new FranchiseSchema(schemaPath, {
            extraSchemas: this.settings.extraSchemas,
            fileMap: this.settings.schemaFileMap,
            useNewSchemaGeneration: this.settings.useNewSchemaGeneration
        });
        const loaded = new Promise((resolve) => {
            schemaList.on('schemas:done', () => resolve());
            schemaList.evaluate();
        });
        return { schemaList, loaded };
    }
    /**
     * @private
     * @param {Buffer} contents
     * @param {FileType} type
     * @param {import('./strategies/StrategyPicker.js').GameStrategy} strategy
     * @param {boolean} isStrict throw if a table runs past the end of the contents
     * @returns {Array<FranchiseFileTable>}
     */
    _parseTables(contents, type, strategy, isStrict) {
        const tables = [];
        const assetTableOffset = contents.readUInt32BE(4);
        const assetTableEntries = contents.readUInt32BE(36);
        let currentOffset = assetTableOffset + assetTableEntries * 8;
        while (currentOffset < contents.length - 8) {
            const currentTableHeader = contents.slice(
                currentOffset,
                Math.min(currentOffset + 0x1000, contents.length) // we don't truly know the header size at this point so read ahead to be safe
            );
            const header = strategy.table.parseHeader(currentTableHeader);
            const tableEndOffset =
                currentOffset +
                (type.year === 19 ? 0xe4 : 0xe8) +
                header.tableStoreLength +
                (header.isArray
                    ? header.data1RecordCount * 4
                    : header.numMembers * 4) +
                header.recordWords * 4 * header.data1RecordCount +
                (header.table2Length || 0) +
                (header.table3Length || 0);
            if (isStrict && tableEndOffset > contents.length) {
                throw new FranchiseSourceError(
                    'INVALID_CONTENTS',
                    `Table ${header.name} runs past the end of the data. The data is incomplete or damaged.`
                );
            }

            const table = new FranchiseFileTable(
                contents.slice(currentOffset, tableEndOffset),
                currentOffset,
                type.year,
                strategy,
                this.settings,
                type.gameType
            );
            table.index = tables.length;
            tables.push(table);
            currentOffset = tableEndOffset;
        }
        return tables;
    }
    /** @private @param {FranchiseFileTable} table */
    _listenToTable(table) {
        const onChange = () => {
            table.isChanged = true;
            this._editCount += 1;
            if (this._source) {
                this._editedTables.add(table);
            }
            if (this.settings.saveOnChange) {
                if (this._source) {
                    this._queueAutoSave();
                } else {
                    this.packFile();
                }
            }
            this.emit('change', table);
        };
        this._tableListeners.set(table, onChange);
        table.on('change', onChange);
    }
    /**
     * Reads the file or source again. Table and record objects are replaced, so look tables up again
     * and call `readRecords()` on them afterwards.
     * @param {{ discardChanges?: boolean }} [options] without `discardChanges`, rejects with the code
     * `UNSAVED_CHANGES` if there are unsaved edits
     * @returns {Promise<void>}
     */
    refresh(options) {
        return this._enqueue(() =>
            this._refresh(options?.discardChanges ?? false)
        );
    }
    /** @private @param {boolean} discardChanges */
    async _refresh(discardChanges) {
        this._assertSourceIsConnected();
        await this._parsing;
        await Promise.allSettled(this._fileSaves);
        if (!discardChanges && this._hasUnsavedChanges()) {
            throw unsavedChangesError();
        }
        const editCount = this._editCount;

        // Nothing on this object changes until everything has been read and parsed
        const loaded = this._source
            ? loadSourceContents(await this._source.refresh(), this.settings)
            : loadFileContents(
                  await fs.promises.readFile(this.filePath),
                  this.settings
              );
        const strategy = StrategyPicker.pick(loaded.type);
        const tables = this._parseTables(
            loaded.unpackedFileContents,
            loaded.type,
            strategy,
            true
        );
        const assetTable = parseAssetTable(loaded.unpackedFileContents);
        const schemaPath = this._getSchemaPath(
            loaded.type,
            loaded.expectedSchemaVersion
        );
        let schemaList = this.schemaList;
        if (schemaList?.path !== schemaPath) {
            const newSchema = this._loadSchema(schemaPath);
            await newSchema.loaded;
            schemaList = newSchema.schemaList;
        }
        applySchemas(tables, schemaList);

        if (!discardChanges && this._editCount !== editCount) {
            throw unsavedChangesError();
        }
        // Edits to the old tables can't be saved anymore
        this._tableListeners.forEach((listener, table) =>
            table.removeListener('change', listener)
        );
        this._tableListeners.clear();
        this._editedTables.clear();
        this._savedEditCount = this._editCount;
        this._setContents(loaded);
        this.strategy = strategy;
        this.schemaList = schemaList;
        this.assetTable = assetTable;
        this.tables = tables;
        this.tables.forEach((table) => this._listenToTable(table));
        this.isLoaded = true;
    }
    /** @private @returns {boolean} */
    _hasUnsavedChanges() {
        if (this._source) {
            return [...this._editedTables].some((table) =>
                hasSourceChanges(table, this._pristineContents)
            );
        }
        return this._editCount !== this._savedEditCount;
    }
    /** @private @template T @param {function(): Promise<T>} operation @returns {Promise<T>} */
    _enqueue(operation) {
        const result = this._queue.then(operation);
        this._queue = result.then(
            () => {},
            () => {}
        );
        return result;
    }
    /** @private */
    _assertSourceIsConnected() {
        if (this._isSourceDisconnected) {
            throw new FranchiseSourceError(
                'SOURCE_DISCONNECTED',
                'This franchise was disconnected from its source.'
            );
        }
    }
    /**
     * Disconnects from the source. Does nothing for files.
     * @returns {Promise<void>}
     */
    disconnectSource() {
        return this._enqueue(async () => {
            if (this._source && !this._isSourceDisconnected) {
                await this._source.close();
                this._isSourceDisconnected = true;
            }
        });
    }
    /** @private Edits made before the queued save starts are all part of it */
    _queueAutoSave() {
        if (this._isAutoSaveQueued) {
            return;
        }
        this._isAutoSaveQueued = true;
        this._enqueue(() => {
            this._isAutoSaveQueued = false;
            return this._saveToSource(true);
        }).catch(() => {
            // Already reported by the save-error event
        });
    }
    /** @private @param {boolean} force @returns {Promise<string>} */
    async _saveToSource(force) {
        this.emit('saving');
        try {
            this._assertSourceIsConnected();
            const changes = collectSourceChanges(
                this._editedTables,
                this._pristineContents
            );
            if (changes.length > 0) {
                await this._source.write(changes, { force, file: this });
                changes.forEach(({ offset, data }) =>
                    data.copy(this._pristineContents, offset)
                );
            }
            // Edits made during the write are not in the source yet, so their tables stay changed
            this._editedTables.forEach((table) => {
                if (!hasSourceChanges(table, this._pristineContents)) {
                    clearChangedFlags(table);
                    this._editedTables.delete(table);
                }
            });
        } catch (err) {
            this.emit('save-error', err);
            throw err;
        }
        this.emit('saved');
        return 'saved';
    }
    /**
     *
     * @param {string?} [outputFilePath] not supported with a source
     * @param {{ sync?: boolean, force?: boolean }} [options] `sync` only applies to files and `force` only to sources
     * @returns {Promise<string>}
     */
    save(outputFilePath, options) {
        return this.packFile(outputFilePath, options);
    }
    /**
     *
     * @param {string?} [outputFilePath]
     * @param {{ sync?: boolean, force?: boolean }} [options]
     * @returns {Promise<string>}
     */
    packFile(outputFilePath, options) {
        if (this._source) {
            if (outputFilePath) {
                return Promise.reject(
                    new FranchiseSourceError(
                        'SAVE_PATH_NOT_SUPPORTED',
                        'A franchise opened from a source can only be saved back to that source.'
                    )
                );
            }
            return this._enqueue(() =>
                this._saveToSource(options?.force ?? false)
            );
        }
        // refresh() waits for these
        const save = this._saveToFile(outputFilePath, options).finally(() =>
            this._fileSaves.delete(save)
        );
        this._fileSaves.add(save);
        return save;
    }
    /** @private @param {string?} outputFilePath @param {{ sync?: boolean }} [options] @returns {Promise<string>} */
    _saveToFile(outputFilePath, options) {
        const that = this;
        this.emit('saving');
        return new Promise((resolve, reject) => {
            // Disable save on change while generating unpacked contents
            const saveOnChangeEnabled = that.settings.saveOnChange;
            that.settings.saveOnChange = false;

            this.unpackedFileContents =
                this.strategy.file.generateUnpackedContents(
                    this.tables,
                    this.unpackedFileContents
                );
            const editCount = this._editCount;
            let destination = outputFilePath ? outputFilePath : this.filePath;
            _packFile(this.unpackedFileContents, options).then((data) => {
                let dataToSave;
                try {
                    dataToSave = this.strategy.file.postPackFile(
                        this.packedFileContents,
                        data
                    );
                    if (options && options.sync) {
                        _saveSync(destination, dataToSave);
                    }
                } catch (err) {
                    postSaveActions(err);
                    return;
                }
                if (options && options.sync) {
                    postSaveActions();
                } else {
                    _save(destination, dataToSave, (err) => {
                        postSaveActions(err);
                    });
                }
            }, postSaveActions);
            function postSaveActions(err) {
                if (saveOnChangeEnabled) {
                    // Re-enable save on change after packing
                    that.settings.saveOnChange = true;
                }
                if (err) {
                    reject(err);
                    that.emit('save-error');
                } else if (
                    that.filePath &&
                    path.resolve(destination) === path.resolve(that.filePath)
                ) {
                    that._savedEditCount = editCount;
                }
                resolve('saved');
                that.emit('saved');
            }
        });
    }
    /**
     * @returns {Buffer}
     */
    get rawContents() {
        return this._rawContents;
    }
    get openedFranchiseFile() {
        return this._openedFranchiseFile;
    }
    /**
     * @returns {string}
     */
    get filePath() {
        return this._filePath;
    }
    /**
     * @returns {FranchiseSchema}
     */
    get schema() {
        return this.schemaList;
    }
    /**
     * @returns {SchemaMetadata}
     */
    get expectedSchemaVersion() {
        return this._expectedSchemaVersion;
    }
    /**
     * @returns {FranchiseFileSettings}
     */
    get settings() {
        return this._settings;
    }
    /**
     * @returns {number}
     */
    get gameYear() {
        return this._gameYear;
    }
    /**
     * @returns {string}
     */
    get gameType() {
        return this._gameType;
    }
    /**
     * @returns {FileType}
     */
    get type() {
        return this._type;
    }
    set filePath(path) {
        this._filePath = path;
    }
    set settings(settings) {
        this._settings.update(settings);
    }
    /**
     *
     * @param {string} name
     * @returns {FranchiseFileTable?}
     */
    getTableByName(name) {
        return this.tables.find((table) => {
            return table.name === name;
        });
    }
    /**
     *
     * @param {string} name
     * @returns {Array<FranchiseFileTable>}
     */
    getAllTablesByName(name) {
        return this.tables.filter((table) => {
            return table.name === name;
        });
    }
    /**
     *
     * @param {number} id
     * @returns {FranchiseFileTable?}
     */
    getTableById(id) {
        return this.tables.find((table) => {
            return table.header && table.header.tableId === id;
        });
    }
    /**
     *
     * @param {number} index
     * @returns {FranchiseFileTable?}
     */
    getTableByIndex(index) {
        return this.tables[index];
    }
    /**
     *
     * @param {number} id
     * @returns {FranchiseFileTable?}
     */
    getTableByUniqueId(id) {
        return this.tables.find((table) => {
            return table.header && table.header.uniqueId === id;
        });
    }
    /**
     *
     * @param {string} referenceValue
     * @returns {RecordReference}
     */
    getReferencedRecord(referenceValue) {
        const reference = utilService.getReferenceData(referenceValue);
        return this.getTableById(reference.tableId)?.records[
            reference.rowNumber
        ];
    }
    /**
     *
     * @param {number} assetId
     * @returns {RecordReference?}
     */
    getReferenceFromAssetId(assetId) {
        const assetEntry = this.assetTable.find((assetEntry) => {
            return assetEntry.assetId === assetId;
        });
        if (assetEntry) {
            const referenceBinaryString = assetEntry.reference
                .toString(2)
                .padStart(32);
            return utilService.getReferenceData(referenceBinaryString);
        } else {
            return null;
        }
    }
    /**
     * @typedef {Object} TableRecordReference
     * @property {number} tableId
     * @property {string} name
     * @property {FranchiseFileTable} table
     */
    /**
     *
     * @param {number} tableId
     * @param {number} recordIndex
     * @returns {Array<TableRecordReference>}
     */
    getReferencesToRecord(tableId, recordIndex) {
        const referencedTable = this.getTableById(tableId);
        if (referencedTable) {
            const fullBinary = utilService.getBinaryReferenceData(
                tableId,
                recordIndex
            );
            const hex = utilService.bin2hex(fullBinary).padStart(8, '0');
            return this.tables
                .filter((table) => {
                    if (table.schema) {
                        return (
                            table.schema &&
                            table.schema.attributes.find((attribute) => {
                                // Generic record types can contain any table type
                                return (
                                    attribute.type === referencedTable.name ||
                                    attribute.type === 'record'
                                );
                            })
                        );
                    } else if (table.isArray && referencedTable.schema) {
                        // If the referenced table has a schema, we can check its base name.
                        // Some array table names are by the base name like EnumTable[] can contain AwardTypeEnumTableEntry
                        return (
                            table.name.slice(0, table.name.length - 2) ===
                                referencedTable.name ||
                            table.name.slice(0, table.name.length - 2) ===
                                referencedTable.schema.base
                        );
                    } else if (table.isArray) {
                        return (
                            table.name.slice(0, table.name.length - 2) ===
                            referencedTable.name
                        );
                    }
                })
                .filter((table) => {
                    return table.data.indexOf(hex, 0, 'hex') !== -1;
                })
                .map((table) => {
                    return {
                        tableId: table.header.tableId,
                        name: table.name,
                        table: table
                    };
                });
        }
    }
}

/** @param {function(): FranchiseFile} createFile @returns {Promise<FranchiseFile>} */
function waitUntilReady(createFile) {
    return new Promise((resolve, reject) => {
        const file = createFile();
        if (file.settings.autoParse) {
            file.on('ready', () => resolve(file));
            file.on('error', (err) => reject(err));
        } else {
            resolve(file);
        }
    });
}

async function createFromSource(filePath, settings) {
    if (filePath) {
        throw new Error('Pass either a file path or a source, not both.');
    }
    const { source } = settings;
    const openedSource = await source.open();
    try {
        return await waitUntilReady(
            () => new FranchiseFile(null, settings, openedSource ?? {})
        );
    } catch (err) {
        try {
            await source.close();
        } catch {
            // The first error explains what went wrong
        }
        throw err;
    }
}

/** @param {Buffer} rawContents @param {FranchiseFileSettings} settings @returns {LoadedContents} */
function loadFileContents(rawContents, settings) {
    const type = getFileType(rawContents, settings);
    let expectedSchemaVersion = getSchemaMetadata(rawContents, type);
    let packedFileContents;
    let unpackedFileContents = rawContents;
    if (type.compressed) {
        packedFileContents = rawContents;
        unpackedFileContents = unpackFile(rawContents, type);
        if (type.format === Constants.FORMAT.FRANCHISE_COMMON) {
            const newType = getFileType(unpackedFileContents, settings);
            type.year = newType.year;
            type.gameType = newType.gameType;
            expectedSchemaVersion = getSchemaMetadata(
                unpackedFileContents,
                newType
            );
        }
    }
    if (type.year === 27) {
        expectedSchemaVersion =
            getSchemaMetadataFromTables(unpackedFileContents, type.year) ??
            expectedSchemaVersion;
    }
    return {
        rawContents,
        packedFileContents,
        unpackedFileContents,
        type,
        expectedSchemaVersion
    };
}

/** @param {SourceContents} opened @param {FranchiseFileSettings} settings @returns {LoadedContents} */
function loadSourceContents(opened, settings) {
    if (!Buffer.isBuffer(opened?.contents) || isCompressed(opened.contents)) {
        throw new FranchiseSourceError(
            'INVALID_CONTENTS',
            'The source did not return uncompressed franchise data.'
        );
    }
    // Records are edited in place, which must not reach the source's own buffer
    const contents = Buffer.from(opened.contents);
    const type = {
        format: Constants.FORMAT.FRANCHISE,
        compressed: false,
        year: settings.gameYearOverride ?? opened.gameYear,
        gameType:
            settings.gameTypeOverride ??
            opened.gameType ??
            Constants.GAME_TYPE.MADDEN
    };
    let expectedSchemaVersion = getSchemaMetadata(contents, type);
    if (type.year === 27) {
        expectedSchemaVersion =
            getSchemaMetadataFromTables(contents, type.year) ??
            expectedSchemaVersion;
    }
    return {
        rawContents: contents,
        unpackedFileContents: contents,
        type,
        expectedSchemaVersion
    };
}

/** @param {Buffer} contents @returns {Array<AssetTable>} */
function parseAssetTable(contents) {
    const assetTable = [];
    const assetTableEntries = contents.readUInt32BE(36);
    let currentOffset = contents.readUInt32BE(4);
    for (let i = 0; i < assetTableEntries; i++) {
        assetTable.push({
            assetId: contents.readUInt32BE(currentOffset),
            reference: contents.readUInt32BE(currentOffset + 4)
        });
        currentOffset += 8;
    }
    return assetTable;
}

/** @param {Array<FranchiseFileTable>} tables @param {FranchiseSchema} schemaList */
function applySchemas(tables, schemaList) {
    tables.forEach((table) => {
        const schema = schemaList.getSchema(table.name);
        if (schema) {
            table.schema = schema;
        }
    });
}

function unsavedChangesError() {
    return new FranchiseSourceError(
        'UNSAVED_CHANGES',
        'There are unsaved changes. Save them first, or refresh with { discardChanges: true }.'
    );
}

function unpackFile(data, type) {
    let offset = 0;
    if (type.format === Constants.FORMAT.FRANCHISE) {
        offset = COMPRESSED_DATA_OFFSET;
    }
    return zlib.inflateSync(data.slice(offset), {
        chunkSize: Constants.ZLIB_CHUNK_SIZE
    });
}

function _packFile(data, options) {
    return new Promise((resolve, reject) => {
        if (options && options.sync) {
            const newData = zlib.deflateSync(data, {
                windowBits: 15,
                chunkSize: Constants.ZLIB_CHUNK_SIZE
            });
            resolve(newData);
        } else {
            zlib.deflate(
                data,
                {
                    windowBits: 15,
                    chunkSize: Constants.ZLIB_CHUNK_SIZE
                },
                function (err, newData) {
                    if (err) reject(err);
                    resolve(newData);
                }
            );
        }
    });
}

function _save(destination, packedContents, callback) {
    fs.writeFile(destination, packedContents, callback);
}

function _saveSync(destination, packedContents) {
    fs.writeFileSync(destination, packedContents);
}

/**
 * @typedef {Object} FileType
 * @property {string} format
 * @property {number} year
 * @property {boolean} compressed
 * @property {string} gameType
 */
/**
 *
 * @param {Buffer} data
 * @param {FranchiseFileSettings} settings
 * @returns {FileType}
 */

function getFileType(data, settings) {
    const isDataCompressed = isCompressed(data);
    const format = getFormat(data, isDataCompressed);
    const year =
        settings?.gameYearOverride ??
        getGameYear(data, isDataCompressed, format);
    const gameType =
        settings?.gameTypeOverride ??
        getGameType(data, isDataCompressed, format, year);
    return {
        format: format,
        compressed: isDataCompressed,
        year: year,
        gameType: gameType
    };
}

/**
 *
 * @param {Buffer} data
 * @returns {Boolean}
 */
function isCompressed(data) {
    const DECOMPRESSED_HEADER = Buffer.from([0x46, 0x72, 0x54, 0x6b]); // FrTk
    if (Buffer.compare(data.slice(0, 4), DECOMPRESSED_HEADER) === 0) {
        return false;
    }
    return true;
}

/**
 *
 * @param {Buffer} data
 * @param {Boolean} isCompressed
 * @returns {string}
 */
function getFormat(data, isCompressed) {
    if (isCompressed) {
        const ZLIB_HEADER = Buffer.from([0x78, 0x9c]);
        if (Buffer.compare(data.slice(0, 2), ZLIB_HEADER) === 0) {
            return 'franchise-common';
        } else {
            return 'franchise';
        }
    } else {
        // very simple check based on file length.
        // This assumes the common files are smaller than 9,000 KB.
        if (data.length > 0x895440) {
            return 'franchise';
        } else {
            return 'franchise-common';
        }
    }
}

/**
 *
 * @param {Buffer} data
 * @param {Boolean} isCompressed
 * @param {string} format
 * @returns {number}
 */
function getGameYear(data, isCompressed, format) {
    const schemaMax = [
        {
            year: 19,
            max: 95
        },
        {
            year: 27,
            max: 999
        }
    ];
    if (isCompressed) {
        // look at the max schemas per year. M19 schemas will be less than or equal to 95,
        // while M20 schemas can be anywhere from 96 to 999 because the last schema hasn't been made yet.
        // Once M21 releases, the M20 schema max will be updated with the final number.
        if (format === Constants.FORMAT.FRANCHISE_COMMON) {
            return null;
        }
        // M19 = RL12
        // M20 = M20
        // M21 = M21
        const yearIdentifier = data.slice(0x22, 0x25);
        if (yearIdentifier[0] === 0x52) {
            return 19;
        } else if (yearIdentifier[2] === 0x30) {
            return 20;
        } else if (yearIdentifier[2] === 0x31) {
            return 21;
        } else if (yearIdentifier[2] === 0x32) {
            return 22;
        } else if (yearIdentifier[2] === 0x33) {
            return 23;
        } else if (
            yearIdentifier[2] === 0x34 ||
            yearIdentifier[2] === 'd' ||
            data[0x2a] === 0x34
        ) {
            return 24;
        } else if (data[0x2a] === 0x35) {
            // M25 has year indicator in a different location
            return 25;
        } else if (data[0x2a] === 0x36) {
            return 26;
        } else if (data[0x2a] === 0x37 || data[0x2b] === 0x37) {
            // C27's indicator is one byte later
            return 27;
        } else {
            const schemaMajor = getCompressedSchema(data).major;
            const year = schemaMax.find((schema) => {
                return schema.max >= schemaMajor;
            }).year;
            return year;
        }
    } else {
        const schemaMajor = getDecompressedM20Schema(data).major;
        if (schemaMajor === 0) {
            // M19 did not include schema info in uncompressed files.
            return 19;
        } else {
            // M21 and M20 have very similar formats. We can tell M21 because it has a table with 'M21' in the name.
            if (data.indexOf('M21') > -1) {
                return 21;
            } else {
                return null;
            }
        }
    }
}

/**
 *
 * @param {Buffer} data
 * @param {Boolean} isCompressed
 * @param {string} format
 * @param {number} year
 * @returns {string}
 */
function getGameType(data, isCompressed, format, year) {
    // CFB only came to PC starting with 27. So we can reasonably assume 26 and older are Madden.
    if (year && year <= 26) {
        return Constants.GAME_TYPE.MADDEN;
    }

    // We can only do this check for compressed save files. Uncompressed files (such as FTCs) do not have the game type indicator.
    if (isCompressed && format === Constants.FORMAT.FRANCHISE) {
        const yearIdentifier = data.slice(0x22, 0x25);

        // CFB files have a 'C' at the start of the name string (College), so we can check for that
        if (yearIdentifier[0] === 0x43) {
            return Constants.GAME_TYPE.COLLEGE;
        }

        // Otherwise, we can also check using the location of the year indicator, as CFB's is one byte later due to College being longer than Madden.
        if (year === 27 && data[0x2b] === 0x37 && data[0x2a] !== 0x37) {
            return Constants.GAME_TYPE.COLLEGE;
        }
    }

    // Fall back to Madden in all other cases
    return Constants.GAME_TYPE.MADDEN;
}
/**
 * @typedef {Object} SchemaMetadata
 * @property {string?} gameYear
 * @property {number?} major
 * @property {number?} minor
 * @property {string?} path
 */
/**
 *
 * @param {Buffer} data
 * @param {FileType} type
 * @returns {SchemaMetadata}
 */
function getSchemaMetadata(data, type) {
    let schemaMeta = {
        gameYear: type.year
    };
    if (type.compressed) {
        if (type.format === Constants.FORMAT.FRANCHISE_COMMON) {
            // Compressed FTC files do not contain the schema information.
            // We need to get it later, after we inflate the file.
            return;
        }
        const schemaData = getCompressedSchema(data);
        schemaMeta.major = schemaData.major;
        schemaMeta.minor = schemaData.minor;
    } else {
        if (type.year === 19) {
            // M19 did not include schema info in uncompressed files.
            schemaMeta.major = 0;
            schemaMeta.minor = 0;
        } else {
            const schemaData = getDecompressedM20Schema(data);
            schemaMeta.major = schemaData.major;
            schemaMeta.minor = schemaData.minor;
        }
    }
    return schemaMeta;
}
/**
 * @typedef PartialSchemaMetadata
 * @property {number} major
 * @property {number} minor
 */
/**
 *
 * @param {Buffer} data
 * @returns {PartialSchemaMetadata}
 */
function getCompressedSchema(data) {
    return {
        major: data.readUInt32LE(0x3e),
        minor: data.readUInt32LE(0x42)
    };
}
/**
 * In 27, the version in the file header is the sum of the versions of every schema used in the file
 * (ex: M27 995 = 648 + 273 + 74), so it can't identify the main schema.
 * Each table header has the version of its own schema. The main schema is the one most tables use.
 *
 * @param {Buffer} data
 * @param {number} gameYear
 * @returns {SchemaMetadata?} null if no table has a schema version
 */
function getSchemaMetadataFromTables(data, gameYear) {
    const TABLE_SCHEMA_MARKER = 'SPBF';
    const counts = new Map();
    let mainSchema = null;
    let offset = data.indexOf(TABLE_SCHEMA_MARKER);
    while (offset >= 0 && offset + 12 <= data.length) {
        const major = data.readUInt32BE(offset + 4);
        const minor = data.readUInt32BE(offset + 8);
        // Array tables do not have a schema, so their version is 0
        if (major > 0) {
            const key = `${major}.${minor}`;
            const count = (counts.get(key) ?? 0) + 1;
            counts.set(key, count);
            if (!mainSchema || count > mainSchema.count) {
                mainSchema = { major, minor, count };
            }
        }
        offset = data.indexOf(TABLE_SCHEMA_MARKER, offset + 4);
    }
    return mainSchema
        ? { gameYear, major: mainSchema.major, minor: mainSchema.minor }
        : null;
}
function getDecompressedM20Schema(data) {
    return {
        major: data.readUInt32BE(0x2c),
        minor: data.readUInt32BE(0x28)
    };
}
export default FranchiseFile;
