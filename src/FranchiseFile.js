import fs from 'fs';
import zlib from 'zlib';
import Constants from './Constants.js';
import events from 'events';
import FranchiseSchema from './FranchiseSchema.js';
import utilService from './services/utilService.js';
import FranchiseFileTable from './FranchiseFileTable.js';
import StrategyPicker from './strategies/StrategyPicker.js';
import FranchiseFileSettings from './FranchiseFileSettings.js';
import schemaPickerService from './services/schemaPicker.js';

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
 */
class FranchiseFile extends EventEmitter {
    /**
     *
     * @param {string} filePath
     * @param {FranchiseFileSettings?} [settings]
     * @returns {Promise<FranchiseFile>}
     */
    static create(filePath, settings) {
        return new Promise((resolve, reject) => {
            const file = new FranchiseFile(filePath, settings);
            if (file.settings.autoParse) {
                file.on('ready', () => resolve(file));
                file.on('error', (err) => reject(err));
            } else {
                resolve(file);
            }
        });
    }
    /**
     *
     * @param {string} filePath
     * @param {FranchiseFileSettings} settings
     */
    constructor(filePath, settings) {
        super();
        /** @private @type {FranchiseFileSettings} */
        this._settings = new FranchiseFileSettings(settings);
        this.isLoaded = false;
        if (Array.isArray(filePath)) {
            /** @private @type {string} */
            this._filePath = filePath[0];
        } else {
            this._filePath = filePath;
        }
        /** @private @type {Buffer} */
        this._rawContents = fs.readFileSync(filePath);
        /** @private @type {FileType} */
        this._type = getFileType(this._rawContents, this._settings);
        /** @private @type {number} */
        this._gameYear = this._type.year;
        /** @private @type {string} */
        this._gameType = this._type.gameType;
        /** @private @type {SchemaMetadata} */
        this._expectedSchemaVersion = getSchemaMetadata(
            this.rawContents,
            this._type
        );
        if (this._type.compressed) {
            /** @type {Buffer} */
            this.packedFileContents = this._rawContents;
            /** @type {Buffer} */
            this.unpackedFileContents = unpackFile(
                this._rawContents,
                this._type
            );
            if (this._type.format === Constants.FORMAT.FRANCHISE_COMMON) {
                const newType = getFileType(
                    this.unpackedFileContents,
                    this._settings
                );
                this._type.year = newType.year;
                this._type.gameType = newType.gameType;
                this._gameYear = this._type.year;
                this._gameType = this._type.gameType;
                this._expectedSchemaVersion = getSchemaMetadata(
                    this.unpackedFileContents,
                    newType
                );
            }
        } else {
            this.unpackedFileContents = this._rawContents;
        }
        if (this._gameYear === 27) {
            this._expectedSchemaVersion =
                getSchemaMetadataFromTables(
                    this.unpackedFileContents,
                    this._gameYear
                ) ?? this._expectedSchemaVersion;
        }
        if (this._settings.autoParse) {
            this.parse();
        }
    }
    /**
     * @returns {Promise<void>}
     */
    parse() {
        const that = this;
        this.strategy = StrategyPicker.pick(this.type);
        let schemaPromise = new Promise((resolve, reject) => {
            const schemaMeta = this.settings.schemaOverride
                ? this.settings.schemaOverride
                : this.expectedSchemaVersion;
            const schemaPath =
                this.settings.schemaOverride &&
                this.settings.schemaOverride.path
                    ? this.settings.schemaOverride.path
                    : schemaPickerService.pick(
                          this._gameYear,
                          schemaMeta.major,
                          schemaMeta.minor,
                          this.settings,
                          this._gameType
                      ).path;
            try {
                this.schemaList = new FranchiseSchema(schemaPath, {
                    extraSchemas: this.settings.extraSchemas,
                    fileMap: this.settings.schemaFileMap,
                    useNewSchemaGeneration: this.settings.useNewSchemaGeneration
                });
                this.schemaList.on('schemas:done', () => {
                    resolve();
                });
                this.schemaList.evaluate();
            } catch (err) {
                reject(err);
            }
        });
        let tablePromise = new Promise((resolve) => {
            const assetTableOffset = this.unpackedFileContents.readUInt32BE(4);
            const assetTableEntries =
                this.unpackedFileContents.readUInt32BE(36);
            const tableOffsetStart = assetTableOffset + assetTableEntries * 8;
            let currentOffset = tableOffsetStart;

            /** @type {Array<FranchiseFileTable>} */
            this.tables = [];
            while (currentOffset < this.unpackedFileContents.length - 8) {
                const currentTableHeader = this.unpackedFileContents.slice(
                    currentOffset,
                    Math.min(
                        currentOffset + 0x1000,
                        this.unpackedFileContents.length
                    ) // we don't truly know the header size at this point so read ahead to be safe
                );
                const header =
                    this.strategy.table.parseHeader(currentTableHeader);
                const tableEndOffset =
                    currentOffset +
                    (this.gameYear === 19 ? 0xe4 : 0xe8) +
                    header.tableStoreLength +
                    (header.isArray
                        ? header.data1RecordCount * 4
                        : header.numMembers * 4) +
                    header.recordWords * 4 * header.data1RecordCount +
                    (header.table2Length || 0) +
                    (header.table3Length || 0);

                const tableData = this.unpackedFileContents.slice(
                    currentOffset,
                    tableEndOffset
                );
                const newFranchiseTable = new FranchiseFileTable(
                    tableData,
                    currentOffset,
                    this._gameYear,
                    this.strategy,
                    this.settings,
                    this._gameType
                );
                newFranchiseTable.index = this.tables.length;
                this.tables.push(newFranchiseTable);
                newFranchiseTable.on('change', function () {
                    this.isChanged = true;
                    if (that.settings.saveOnChange) {
                        that.packFile();
                    }
                    that.emit('change', newFranchiseTable);
                });

                currentOffset = tableEndOffset;
            }
            resolve();
        });
        let assetTablePromise = new Promise((resolve) => {
            /** @type {Array<AssetTable>} */
            this.assetTable = [];
            const assetTableOffset = this.unpackedFileContents.readUInt32BE(4);
            const assetTableEntries =
                this.unpackedFileContents.readUInt32BE(36);
            let currentOffset = assetTableOffset;
            for (let i = 0; i < assetTableEntries; i++) {
                const assetId =
                    this.unpackedFileContents.readUInt32BE(currentOffset);
                const reference = this.unpackedFileContents.readUInt32BE(
                    currentOffset + 4
                );
                this.assetTable.push({
                    assetId: assetId,
                    reference: reference
                });
                currentOffset += 8;
            }
            resolve();
        });
        Promise.all([schemaPromise, tablePromise, assetTablePromise])
            .then(() => {
                that.tables.forEach((table) => {
                    const schema = that.schemaList.getSchema(table.name);
                    if (schema) {
                        table.schema = schema;
                    }
                });
                that.isLoaded = true;
                that.emit('ready');
            })
            .catch((err) => {
                console.log(err);
                that.emit('error', err);
            });
    }
    /**
     *
     * @param {string} outputFilePath
     * @param {object} options
     * @returns {Promise<string>}
     */
    save(outputFilePath, options) {
        return this.packFile(outputFilePath, options);
    }
    /**
     *
     * @param {string} outputFilePath
     * @param {object} options
     * @returns {Promise<string>}
     */
    packFile(outputFilePath, options) {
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
            let destination = outputFilePath ? outputFilePath : this.filePath;
            _packFile(this.unpackedFileContents, options).then((data) => {
                const dataToSave = this.strategy.file.postPackFile(
                    this.packedFileContents,
                    data
                );
                if (options && options.sync) {
                    _saveSync(destination, dataToSave);
                    postSaveActions();
                } else {
                    _save(destination, dataToSave, (err) => {
                        postSaveActions(err);
                    });
                }
                function postSaveActions(err) {
                    if (saveOnChangeEnabled) {
                        // Re-enable save on change after packing
                        that.settings.saveOnChange = true;
                    }
                    if (err) {
                        reject(err);
                        that.emit('save-error');
                    }
                    resolve('saved');
                    that.emit('saved');
                }
            });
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
