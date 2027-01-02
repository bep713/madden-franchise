/**
 * Everything a source reads in one go.
 * @typedef {Object} SourceContents
 * @property {Buffer} contents uncompressed franchise data (starts with FrTk). The library copies it
 * @property {number} gameYear
 * @property {string?} [gameType] defaults to madden
 */
/**
 * One changed range. The buffers must not be modified by the source.
 * @typedef {Object} SourceChange
 * @property {number} offset offset into `contents`
 * @property {Buffer} expected the bytes last read from, or written to, the source
 * @property {Buffer} data the new bytes, same length as `expected`
 */
/**
 * @typedef {Object} SourceWriteOptions
 * @property {boolean} force write even if the source no longer holds the `expected` bytes
 * @property {import('./FranchiseFile.js').default} file lets a source check edits against tables
 * and schemas. Do so before the first `await`, because edits can continue after that
 */
/**
 * Supplies a franchise from somewhere other than a file. Every method can return a promise.
 * @typedef {Object} FranchiseSource
 * @property {function(): (SourceContents | Promise<SourceContents>)} open
 * @property {function(): (SourceContents | Promise<SourceContents>)} refresh
 * @property {function(Array<SourceChange>, SourceWriteOptions): (void | Promise<void>)} write
 * writes every change or, as far as possible, none of them
 * @property {function(): (void | Promise<void>)} close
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
