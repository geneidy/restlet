/**
 * File Cabinet RESTlet
 * ============================================================================
 *
 * Read-only File Cabinet access for the actuals pipeline.
 *
 * Actions (POST body):
 *
 *   { "action": "list", "folder": "/Latest" }
 *     → { folder, folderId, count, files: [{ id, name, size, modified, fileType }] }
 *
 *   { "action": "download", "folder": "/Latest", "fileName": "X.csv" }
 *     → { id, name, size, fileType, content }
 *
 *   { "action": "download", "fileId": 12345 }     // skips folder resolution
 *     → { id, name, size, fileType, content }
 *
 * Error responses (HTTP 200 with structured body — RESTlet convention):
 *   { error: true, name: "ERROR_NAME", message: "..." }
 *
 * Verified governance costs (per Oracle docs and community sources):
 *   - search.create().run().each():  10 units per search execution
 *   - search.create().runPaged():     5 units + 5 per fetch() page
 *   - file.load:                      ~5 units (non-transaction record)
 *
 * Approx total cost for typical usage:
 *   - list("/Latest"):            10 (folder lookup) + 5 + 5 (paged file search)  = 20 units
 *   - download by fileId:         5 (file.load only)                              =  5 units
 *   - download by name+folder:    10 (folder) + 10 (file search by name) + 5      = 25 units
 *
 * @NApiVersion 2.1
 * @NScriptType Restlet
 * @NModuleScope SameAccount
 */
define(['N/file', 'N/search', 'N/error', 'N/log'], (file, search, error, log) => {

    // ------------------------------------------------------------------------
    // Guards
    // ------------------------------------------------------------------------

    // NetSuite returns getContents() as plain text for these fileTypes.
    // Other types come back base64-encoded; this pipeline is CSV-only so we
    // reject anything else to avoid silently shipping garbled content.
    const PLAIN_TEXT_FILE_TYPES = new Set([
        'CSV', 'PLAINTEXT', 'JSON', 'XMLDOC', 'HTMLDOC', 'JAVASCRIPT', 'CSS'
    ]);

    const GETCONTENTS_MAX_BYTES = 10 * 1024 * 1024;  // 10 MB hard limit


    // ------------------------------------------------------------------------
    // Folder path resolution
    // ------------------------------------------------------------------------

    /**
     * Walk a File Cabinet path one segment at a time, resolving each to an
     * internal folder ID.
     *
     * Governance: 10 units per path segment.
     * For typical use ("/Latest") this is one 10-unit hit.
     */
    const resolveFolderId = (folderPath) => {
        if (!folderPath) {
            throw error.create({
                name: 'INVALID_PARAMETER',
                message: 'folder path is required'
            });
        }

        const segments = folderPath.split('/').filter(s => s.length > 0);
        if (segments.length === 0) {
            throw error.create({
                name: 'INVALID_PARAMETER',
                message: `folder path is empty: ${folderPath}`
            });
        }

        let parentId = null;

        for (const name of segments) {
            const filters = parentId === null
                ? [['name', 'is', name], 'AND', ['parent', 'anyof', '@NONE@']]
                : [['name', 'is', name], 'AND', ['parent', 'anyof', parentId]];

            let folderId = null;
            search.create({
                type: search.Type.FOLDER,
                filters,
                columns: ['internalid']
            }).run().each(result => {
                folderId = result.getValue('internalid');
                return false;  // stop at first match
            });

            // Fallback for top-level: prefer parentless match if @NONE@ misses.
            if (!folderId && parentId === null) {
                search.create({
                    type: search.Type.FOLDER,
                    filters: [['name', 'is', name]],
                    columns: ['internalid', 'parent']
                }).run().each(result => {
                    const p = result.getValue('parent');
                    if (!p) {
                        folderId = result.getValue('internalid');
                        return false;
                    }
                    if (!folderId) {
                        folderId = result.getValue('internalid');
                    }
                    return true;
                });
            }

            if (!folderId) {
                throw error.create({
                    name: 'FOLDER_NOT_FOUND',
                    message: parentId !== null
                        ? `Folder not found: "${name}" under parent ${parentId}`
                        : `Folder not found: "${name}" (top level)`
                });
            }

            parentId = folderId;
        }

        return parentId;
    };


    // ------------------------------------------------------------------------
    // File operations
    // ------------------------------------------------------------------------

    /**
     * List files in a folder. Uses runPaged() to handle arbitrarily many
     * files (run().each() caps at 4,000).
     *
     * Governance: 10 (folder lookup) + 5 (runPaged) + 5 per fetch() page.
     */
    const listFilesInFolder = (folderPath) => {
        const folderId = resolveFolderId(folderPath);

        const fileSearch = search.create({
            type: 'file',
            filters: [['folder', 'anyof', folderId]],
            columns: [
                search.createColumn({ name: 'name', sort: search.Sort.ASC }),
                'documentsize',
                'modified',
                'filetype'
            ]
        });

        const files = [];
        const pagedData = fileSearch.runPaged({ pageSize: 1000 });

        pagedData.pageRanges.forEach(pageRange => {
            const page = pagedData.fetch({ index: pageRange.index });
            page.data.forEach(result => {
                files.push({
                    id: result.id,
                    name: result.getValue('name'),
                    size: result.getValue('documentsize'),
                    modified: result.getValue('modified'),
                    fileType: result.getValue('filetype')
                });
            });
        });

        return {
            folder: folderPath,
            folderId,
            count: files.length,
            files
        };
    };


    /**
     * Find a file by name within a folder.
     * Governance: 10 (folder lookup) + 10 (file search).
     */
    const findFileIdByName = (fileName, folderPath) => {
        const folderId = resolveFolderId(folderPath);

        let fileId = null;
        search.create({
            type: 'file',
            filters: [
                ['folder', 'anyof', folderId], 'AND',
                ['name', 'is', fileName]
            ],
            columns: ['internalid']
        }).run().each(result => {
            fileId = result.id;
            return false;
        });

        if (!fileId) {
            throw error.create({
                name: 'FILE_NOT_FOUND',
                message: `File "${fileName}" not found in "${folderPath}" (folder id ${folderId})`
            });
        }

        return fileId;
    };


    /**
     * Download a file's contents.
     *
     * IMPORTANT: when fileId is provided, folder resolution and file lookup
     * are both skipped. The Python client should cache file IDs from the
     * initial list() call and use them for subsequent downloads.
     *
     * Governance:
     *   - by fileId:   ~5 units (file.load only)
     *   - by name:     ~25 units (folder + file search + file.load)
     */
    const downloadFile = (params) => {
        let fileId = params.fileId;

        if (!fileId) {
            if (!params.fileName || !params.folder) {
                throw error.create({
                    name: 'INVALID_PARAMETER',
                    message: 'Provide either fileId, or both fileName and folder'
                });
            }
            fileId = findFileIdByName(params.fileName, params.folder);
        }

        const f = file.load({ id: fileId });

        // Strict CSV pipeline: refuse non-plain-text file types so we never
        // silently return base64-encoded binary that the Python parser would
        // mangle.
        if (!PLAIN_TEXT_FILE_TYPES.has(f.fileType)) {
            throw error.create({
                name: 'UNSUPPORTED_FILE_TYPE',
                message: `File "${f.name}" has fileType "${f.fileType}". ` +
                         `This RESTlet only returns plain-text files ` +
                         `(${[...PLAIN_TEXT_FILE_TYPES].join(', ')}).`
            });
        }

        // Hard limit on getContents() — exceeding throws a non-recoverable
        // SuiteScript error, so check first to return a clean response.
        if (f.size > GETCONTENTS_MAX_BYTES) {
            throw error.create({
                name: 'FILE_TOO_LARGE',
                message: `File "${f.name}" is ${f.size} bytes; ` +
                         `getContents() limit is ${GETCONTENTS_MAX_BYTES}.`
            });
        }

        return {
            id: f.id,
            name: f.name,
            size: f.size,
            fileType: f.fileType,
            content: f.getContents()
        };
    };


    // ------------------------------------------------------------------------
    // RESTlet entry point
    // ------------------------------------------------------------------------

    const post = (context) => {
        try {
            const action = context && context.action;
            if (!action) {
                throw error.create({
                    name: 'INVALID_PARAMETER',
                    message: "Missing 'action'. Valid: list, download"
                });
            }

            log.debug({
                title: 'File Cabinet RESTlet — request',
                details: JSON.stringify(context)
            });

            if (action === 'list') {
                return listFilesInFolder(context.folder);
            }

            if (action === 'download') {
                return downloadFile(context);
            }

            throw error.create({
                name: 'INVALID_ACTION',
                message: `Unknown action: '${action}'. Valid: list, download`
            });

        } catch (e) {
            // RESTlet convention: return HTTP 200 with a structured error
            // body rather than throwing. Preserves error context (name +
            // message) which NetSuite would otherwise wrap in a generic
            // server error envelope. The Python client maps this to a
            // typed exception.
            log.error({
                title: 'File Cabinet RESTlet — error',
                details: `${e.name || 'ERROR'}: ${e.message || String(e)}`
            });
            return {
                error: true,
                name: e.name || 'UNKNOWN_ERROR',
                message: e.message || String(e)
            };
        }
    };

    return { post };
});
