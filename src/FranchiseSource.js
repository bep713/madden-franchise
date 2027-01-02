/**
 * @typedef {import('./FranchiseFile.js').default} FranchiseFile
 */
/**
 * Everything a source reads in one go.
 * @typedef {Object} SourceContents
 * @property {Buffer} contents franchise data. It belongs to the library afterwards, which edits it in
 * place, so a source that needs the original has to keep a copy
 * @property {number} [gameYear] only for uncompressed data (starts with FrTk). Without it, the library
 * detects the game and unpacks the data, as it does for files
 * @property {string} [gameType] only used with `gameYear`. Defaults to madden
 */
/**
 * @typedef {Object} SourceSaveOptions
 * @property {string?} path the path passed to `save()`, or null. Throw if the source can't use one
 * @property {boolean} sync save without giving up control, if the source can
 * @property {boolean} force save even if the source has changed since it was last read
 */
/**
 * Supplies a franchise, and decides which edits it can save. Throw a `FranchiseSourceError` to reject one.
 * @typedef {Object} FranchiseSource
 * @property {function(): (SourceContents | Promise<SourceContents>)} open
 * @property {function(FranchiseFile): (SourceContents | Promise<SourceContents>)} refresh reads
 * everything again. The library can still discard the result, see `onLoaded`
 * @property {function(FranchiseFile, SourceSaveOptions): (void | Promise<void>)} save saves every edit
 * or, as far as possible, none of them. Has to take what it needs from the file before its first
 * `await`, because edits made after that belong to the next save
 * @property {function(FranchiseFile): void} [onLoaded] the contents of `open()` or `refresh()` are in
 * use now, and have no edits yet. After `open()`, the tables aren't parsed yet
 * @property {function(): (void | Promise<void>)} [close] leave it out if there is nothing to disconnect
 * @property {boolean} [canOverlapSaves] start every save right away, even if another one is still
 * running. By default, saves wait for each other
 */

/** An error with a `code` that callers can check. */
export class FranchiseSourceError extends Error {
    /** @param {string} code @param {string} message @param {Object} [details] */
    constructor(code, message, details) {
        super(message);
        this.name = 'FranchiseSourceError';
        /** @type {string} */
        this.code = code;
        /** @type {Object | undefined} */
        this.details = details;
    }
}
export default FranchiseSourceError;
