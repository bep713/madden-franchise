import fs from 'fs';
import zlib from 'zlib';
import { promisify } from 'util';
import Constants from '../Constants.js';

/**
 * @typedef {import('../FranchiseFile.js').default} FranchiseFile
 * @typedef {import('../FranchiseSource.js').SourceContents} SourceContents
 * @typedef {import('../FranchiseSource.js').SourceSaveOptions} SourceSaveOptions
 */

const DEFLATE_OPTIONS = {
    windowBits: 15,
    chunkSize: Constants.ZLIB_CHUNK_SIZE
};

/** Reads and writes `file.filePath`, which callers can change at any time. */
class FileSource {
    constructor() {
        // Every save takes its contents when it is called. Queueing would add later edits to it
        this.canOverlapSaves = true;
    }
    /** @param {string} filePath @returns {SourceContents} */
    openSync(filePath) {
        return { contents: fs.readFileSync(filePath) };
    }
    /** @param {FranchiseFile} file @returns {Promise<SourceContents>} */
    async refresh(file) {
        return { contents: await fs.promises.readFile(file.filePath) };
    }
    /** @param {FranchiseFile} file @param {SourceSaveOptions} options @returns {Promise<void>} */
    async save(file, { path, sync }) {
        const { settings, strategy, packedFileContents } = file;
        const destination = path || file.filePath;
        // Generating the contents can emit change events, and an autosave during the write would
        // write to the same file at the same time
        const isSaveOnChangeEnabled = settings.saveOnChange;
        settings.saveOnChange = false;
        try {
            const contents = strategy.file.generateUnpackedContents(
                file.tables,
                file.unpackedFileContents
            );
            file.unpackedFileContents = contents;
            if (sync) {
                const packed = zlib.deflateSync(contents, DEFLATE_OPTIONS);
                fs.writeFileSync(
                    destination,
                    strategy.file.postPackFile(packedFileContents, packed)
                );
            } else {
                const packed = await promisify(zlib.deflate)(
                    contents,
                    DEFLATE_OPTIONS
                );
                await fs.promises.writeFile(
                    destination,
                    strategy.file.postPackFile(packedFileContents, packed)
                );
            }
        } finally {
            if (isSaveOnChangeEnabled) {
                settings.saveOnChange = true;
            }
        }
    }
}
export default FileSource;
