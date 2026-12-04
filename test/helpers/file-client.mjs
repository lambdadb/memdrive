// Models the file SDK's native requests with immediate visibility.
// Like LambdaDB, a recreated ref gets a later creation time and a new snapshot ID.
let lastCreated = 0;
const createdAt = () => new Date(lastCreated = Math.max(Date.now(), lastCreated + 1));
// Collection creation times are unique in a process, so every fixture store is a separate generation.
let generation = 0;
/** An error response as the pinned LambdaDB client throws it: the HTTP status, and the body's message on data$. */
export const nativeError = (statusCode, message) => Object.assign(new Error(message), { statusCode, data$: { message } });
// Keyword order of LambdaDB: Unicode code points, so surrogate pairs sort after U+E000–U+FFFF.
const codePoints = (a, b) => {
    const [x, y] = [a, b].map(value => [...value].map(char => char.codePointAt(0)));
    for (let index = 0; index < Math.min(x.length, y.length); index++) if (x[index] !== y[index]) return x[index] - y[index];
    return x.length - y.length;
};
// Like LambdaDB, a patch merges objects into stored objects and stores other values,
// null included, as given: it cannot remove a field.
const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function deepMerge(target, patch) {
    for (const [key, value] of Object.entries(patch))
        target[key] = isPlainObject(target[key]) && isPlainObject(value) ? deepMerge(target[key], value) : value;
    return target;
}
/**
 * Whether a document's text field contains a substring clause's value: code points as they
 * are, or with `ignoreCase` after simple case folding, which a case-insensitive Unicode
 * regular expression applies (with the runtime's Unicode version, not LambdaDB's 16.0.0).
 */
function containsSubstring(doc, { field, value, ignoreCase }) {
    const text = doc[field];
    if (typeof text !== 'string') return false;
    return ignoreCase ? new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu').test(text) : text.includes(value);
}
/** The substring clauses of a query or filter, at any depth. */
const substringClauses = clause => clause?.substring ? [clause.substring] : (clause?.bool ?? []).flatMap(substringClauses);
// The filter clauses the SDK sends to file listings and tree queries, optionally without their substring clauses.
function matches(doc, { bool, queryString, substring }, withoutSubstrings = false) {
    if (bool) return bool[0]?.occur === 'should' ? bool.some(clause => matches(doc, clause, withoutSubstrings))
        : bool.every(clause => matches(doc, clause, withoutSubstrings));
    if (substring) return withoutSubstrings || containsSubstring(doc, substring);
    const { query, defaultField, skipSyntax } = queryString;
    if (defaultField === 'kind') return doc.kind === JSON.parse(query);
    if (defaultField === 'id') return skipSyntax ? doc.id === query : doc.id > /^\{(.+) TO \*\}$/.exec(query)[1];
    if (defaultField === 'ancestorPaths') return doc.ancestorPaths?.includes(JSON.parse(query));
    if (defaultField === 'path') return doc.path === JSON.parse(query);
    throw new Error('Unexpected faceted or path-sorted query filter');
}
/** The HTTP 400 messages of LambdaDB's substring budgets, by the budget a test exceeds. */
const substringBudgets = {
    terms: '\'substring\' value matches too many index terms; use a longer value',
    documents: '\'substring\' filter needs to verify too many documents; add more selective filters or use a longer value',
};

// The path prefix clauses of a search, like LambdaDB: a folder's exact ancestor term or an
// anchored, escaped path regular expression, a case-sensitive path prefix. Hybrid search
// fuses the candidates of both arms, so each arm applies its own clauses. Other search
// filters are ignored.
function inSearchPrefix(doc, { query }) {
    return (query.bayesian ?? [query]).some(({ bool, knn }) => (bool ?? knn.filter.bool ?? []).every(({ queryString }) => {
        if (queryString?.defaultField === 'ancestorPaths') return doc.ancestorPaths.includes(JSON.parse(queryString.query));
        if (queryString?.defaultField === 'path') return doc.path.startsWith(/^\/(.*)\.\*\/$/su.exec(queryString.query)[1].replace(/\\(.)/gsu, '$1'));
        return true;
    }));
}

// The analyzed-text clause of a keyword or hybrid search: its keyword arm's required clause.
const keywordClause = ({ query }) => (query.bayesian?.[1] ?? query).bool?.find(clause => clause.occur === 'must')?.queryString;
// Lowercased letter and digit runs, roughly what LambdaDB's analyzers produce for these tests.
const terms = text => new Set(String(text ?? '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);

export function fileClient() {
    const collections = new Map();
    const calls = [];
    const fixture = { collections, calls };
    const fail = (statusCode, message) => { throw nativeError(statusCode, message); };
    const collectionResult = state => {
        const collection = structuredClone(state.metadata);
        collection.createdAt = new Date(collection.createdAt);
        return { collection };
    };
    // Like LambdaDB, a text field needs analyzers or a substring index, and only a text field takes one.
    const checkIndexes = indexConfigs => {
        for (const [field, config] of Object.entries(indexConfigs ?? {})) {
            if (Object.hasOwn(config, 'substringIndex') && config.type !== 'text') fail(400, `substringIndex is not allowed for ${config.type} field type`);
            if (config.type === 'text' && config.analyzers?.length === 0 && config.substringIndex !== true)
                fail(400, `Text field '${field}' must enable at least one index: a nonempty 'analyzers' list or 'substringIndex: true'`);
        }
    };
    /**
     * Like LambdaDB, refuse a substring clause on a field without a substring index, or with an
     * invalid value. `fixture.substringBudget(request)` may name a budget the read exceeds
     * ('terms' or 'documents'), which fails it with LambdaDB's message.
     */
    const checkSubstrings = async (state, request, clause) => {
        const found = substringClauses(clause);
        for (const { field, value } of found) {
            if (state.metadata.indexConfigs?.[field]?.substringIndex !== true)
                fail(400, `Field '${field}' has no 'substringIndex'; it can only be enabled when the collection is created`);
            if (typeof value !== 'string' || !value || new TextEncoder().encode(value).length > 8192)
                fail(400, '\'substring\' value must be a nonempty string of at most 8192 UTF-8 bytes');
        }
        const budget = found.length ? await fixture.substringBudget?.(request) : undefined;
        if (budget !== undefined) fail(400, substringBudgets[budget]);
        return found.length > 0;
    };
    const client = {
        async createCollection(request) {
            if (collections.has(request.collectionName)) fail(409, 'Collection already exists');
            checkIndexes(request.indexConfigs);
            collections.set(request.collectionName, {
                metadata: structuredClone({ ...request, defaultBranchName: 'main', projectName: 'fixture',
                    createdAt: new Date(++generation) }),
                branches: new Map([['main', { docs: new Map(), written: false }]]), tags: new Map(), aliases: new Map(),
            });
            return collectionResult(collections.get(request.collectionName));
        },
        collection(name) {
            const state = () => collections.get(name) ?? fail(404, 'Collection missing');
            const docsAt = branch => (state().branches.get(branch) ?? fail(404, 'Branch missing')).docs;
            // A branch that has received a write. Like LambdaDB, a tag cannot be created from a branch
            // without a snapshot or pending write, such as main of a new store before its first write.
            const writtenDocs = branch => Object.assign(state().branches.get(branch) ?? fail(404, 'Branch missing'), { written: true }).docs;
            // Like LambdaDB, an alias reads its target: a missing alias is 404, a missing target
            // 400, and a consistent read through an alias that names a tag 400.
            const sourceDocs = (ref, consistentRead) => {
                if (ref.kind === 'tag') return (state().tags.get(ref.name) ?? fail(404, 'Checkpoint missing')).docs;
                if (ref.kind !== 'alias') return docsAt(ref.name);
                const alias = state().aliases.get(ref.name) ?? fail(404, 'Alias missing');
                if (alias.targetKind !== 'TAG') return docsAt(alias.targetName);
                if (consistentRead) fail(400, 'consistentRead requires a branch');
                return (state().tags.get(alias.targetName) ?? fail(400, 'Alias target missing')).docs;
            };
            const copyView = ref => new Map(structuredClone([...sourceDocs(ref)]));
            // One native page of sorted ref details, with numeric page tokens.
            const refPage = (entries, { size = 10, pageToken } = {}) => {
                const sorted = [...entries].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
                const start = Number(pageToken ?? 0), end = Math.min(sorted.length, start + size);
                return { page: sorted.slice(start, end), ...(end < sorted.length ? { nextPageToken: String(end) } : {}) };
            };
            const aliasResult = alias => ({ alias: { ...structuredClone(alias), createdAt: new Date(alias.createdAt),
                dangling: alias.targetKind === 'TAG' && !state().tags.has(alias.targetName) } });
            const aliasTarget = target => {
                if (target?.kind !== 'tag' && target?.kind !== 'branch') fail(400, 'Invalid alias target');
                if (!(target.kind === 'tag' ? state().tags : state().branches).has(target.name)) fail(404, `Reference not found: ${target.name}`);
                return { targetKind: target.kind.toUpperCase(), targetName: target.name };
            };
            const response = (docs, fields) => ({ isDocsInline: true, total: docs.length, docs: docs.map(doc => ({
                collection: name, score: 0.8, doc: structuredClone(fields?.include
                    ? Object.fromEntries(fields.include.filter(key => Object.hasOwn(doc, key)).map(key => [key, doc[key]]))
                    : doc),
            })) });
            return {
                collectionName: name,
                async get() { return await fixture.getCollection?.(name) ?? collectionResult(state()); },
                async update(request, options) {
                    calls.push({ kind: 'collection-update', collection: name, request: structuredClone(request), retries: options?.retries });
                    await fixture.beforeCollectionUpdate?.(name, request);
                    Object.assign(state().metadata, structuredClone(request));
                    await fixture.afterCollectionUpdate?.(name, request);
                    return collectionResult(state());
                },
                async delete(options) {
                    calls.push({ kind: 'collection-delete', collection: name, retries: options?.retries });
                    await fixture.beforeCollectionDelete?.(name);
                    state();
                    collections.delete(name);
                    await fixture.afterCollectionDelete?.(name);
                    return { message: 'Deleted' };
                },
                branches: {
                    async create({ branchName, source }, options) {
                        calls.push({ kind: 'branch-create', request: { branchName, source }, retries: options?.retries });
                        await fixture.beforeBranchCreate?.(branchName, source);
                        if (state().branches.has(branchName)) fail(409, 'Branch already exists');
                        state().branches.set(branchName, { docs: copyView(source), createdAt: createdAt(),
                            written: source.kind === 'tag' || state().branches.get(source.name)?.written === true });
                        return { branch: { name: branchName } };
                    },
                    async get(branchName) {
                        if (!state().branches.has(branchName)) fail(404, 'Branch missing');
                        return { branch: { name: branchName, createdAt: state().branches.get(branchName).createdAt } };
                    },
                    async list() {
                        return fixture.listBranches?.() ?? { branches: [...state().branches.keys()].map(name => ({ name })) };
                    },
                    async listPage(params, options) {
                        calls.push({ kind: 'branch-list', params: structuredClone(params), signal: options?.signal });
                        const override = await fixture.listBranches?.(params);
                        if (override) return override;
                        const { page, ...next } = refPage([...state().branches].map(([name, branch]) => ({ name, createdAt: branch.createdAt })), params);
                        return { branches: page, ...next };
                    },
                    // Restore the branch to the tag's documents without retrying a rejection.
                    async rollback(branchName, { tag }, options) {
                        calls.push({ kind: 'branch-rollback', name: branchName, tag, retries: options?.retries });
                        await fixture.beforeRollback?.(branchName, tag);
                        const source = state().tags.get(tag) ?? fail(404, `Reference not found: ${tag}`);
                        const branch = state().branches.get(branchName) ?? fail(404, 'Branch missing');
                        Object.assign(branch, { docs: new Map(structuredClone([...source.docs])), written: true });
                        return { branchId: branchName, headSnapshot: { snapshotId: globalThis.crypto.randomUUID() } };
                    },
                    async delete(branchName, options) {
                        calls.push({ kind: 'branch-delete', name: branchName, retries: options?.retries });
                        await fixture.beforeRefDelete?.('fork', branchName);
                        if (branchName === 'main') fail(400, 'Cannot delete main');
                        if (!state().branches.delete(branchName)) fail(404, 'Branch missing');
                        await fixture.afterRefDelete?.('fork', branchName);
                        return { message: 'Deleted' };
                    },
                },
                tags: {
                    async list() {
                        return fixture.listTags?.() ?? { tags: [...state().tags.keys()].map(name => ({ name })) };
                    },
                    async listPage(params, options) {
                        calls.push({ kind: 'tag-list', params: structuredClone(params), signal: options?.signal });
                        const override = await fixture.listTags?.(params);
                        if (override) return override;
                        const { page, ...next } = refPage([...state().tags.values()].map(({ tag }) => ({ ...tag })), params);
                        return { tags: page, ...next };
                    },
                    async delete(tagName, options) {
                        calls.push({ kind: 'tag-delete', name: tagName, retries: options?.retries });
                        await fixture.beforeRefDelete?.('checkpoint', tagName);
                        // Like LambdaDB, a tag that an alias targets cannot be deleted.
                        if ([...state().aliases.values()].some(alias => alias.targetKind === 'TAG' && alias.targetName === tagName))
                            fail(409, 'Tag is targeted by an alias');
                        if (!state().tags.delete(tagName)) fail(404, 'Checkpoint missing');
                        await fixture.afterRefDelete?.('checkpoint', tagName);
                        return { message: 'Deleted' };
                    },
                    async create({ tagName, source }, options) {
                        calls.push({ kind: 'tag-create', request: { tagName, source }, retries: options?.retries });
                        await fixture.beforeTagCreate?.(tagName, source);
                        if (state().tags.has(tagName)) fail(409, 'create tag name is occupied');
                        if (source.kind === 'branch' && state().branches.get(source.name)?.written === false) fail(400, 'Source must have a snapshot or pending WAL');
                        const tag = { name: tagName, snapshotId: globalThis.crypto.randomUUID(), snapshotCommittedAt: new Date(), createdAt: createdAt() };
                        state().tags.set(tagName, { tag, docs: copyView(source) });
                        await fixture.afterTagCreate?.(tag);
                        return { tag };
                    },
                    async get(tagName) {
                        calls.push({ kind: 'tag-get', tagName });
                        const override = await fixture.getTag?.(tagName);
                        return override ?? { tag: (state().tags.get(tagName) ?? fail(404, 'Checkpoint missing')).tag };
                    },
                },
                // Aliases name a tag or branch; `fixture.before*`/`after*` hooks may throw
                // to inject failures before or after the native change.
                aliases: {
                    async create({ aliasName, target }, options) {
                        calls.push({ kind: 'alias-create', request: { aliasName, target }, retries: options?.retries });
                        await fixture.beforeAliasCreate?.(aliasName, target);
                        if (state().aliases.has(aliasName)) fail(409, 'Alias already exists');
                        const alias = { aliasId: globalThis.crypto.randomUUID(), aliasName, ...aliasTarget(target), aliasRevision: 1, createdAt: Date.now() };
                        state().aliases.set(aliasName, alias);
                        await fixture.afterAliasCreate?.(aliasName, target);
                        return aliasResult(alias);
                    },
                    async retarget(aliasName, { target }, options) {
                        calls.push({ kind: 'alias-retarget', name: aliasName, target, retries: options?.retries });
                        await fixture.beforeAliasRetarget?.(aliasName, target);
                        const alias = state().aliases.get(aliasName) ?? fail(404, 'Alias missing');
                        Object.assign(alias, aliasTarget(target), { aliasRevision: alias.aliasRevision + 1 });
                        await fixture.afterAliasRetarget?.(aliasName, target);
                        return aliasResult(alias);
                    },
                    async get(aliasName) {
                        calls.push({ kind: 'alias-get', name: aliasName });
                        await fixture.beforeAliasGet?.(aliasName);
                        return aliasResult(state().aliases.get(aliasName) ?? fail(404, 'Alias missing'));
                    },
                    async delete(aliasName, options) {
                        calls.push({ kind: 'alias-delete', name: aliasName, retries: options?.retries });
                        await fixture.beforeAliasDelete?.(aliasName);
                        if (!state().aliases.delete(aliasName)) fail(404, 'Alias missing');
                        return { message: 'Deleted' };
                    },
                    async listPage(params) {
                        calls.push({ kind: 'alias-list', params: structuredClone(params) });
                        const { page, ...next } = refPage([...state().aliases.values()].map(alias => ({ ...alias, name: alias.aliasName })), params);
                        return { aliases: page.map(({ name: _name, ...alias }) => aliasResult(alias).alias), ...next };
                    },
                },
                // `fixture.beforeRead` may throw to fail a query, fetch or listing before it reads.
                async query(request, options) {
                    calls.push({ kind: 'query', request: structuredClone(request) });
                    await fixture.beforeRead?.(request);
                    await checkSubstrings(state(), request, request.query);
                    const source = [...sourceDocs(request.ref, request.consistentRead).values()];
                    // Tree queries: facets with LambdaDB's semantics.
                    if (request.facets !== undefined) {
                        const facets = Object.entries(request.facets ?? {});
                        if (!Number.isInteger(request.size) || request.size < 0 || request.size > 1000 || (request.size === 0 && !facets.length)
                            || facets.length > 5 || facets.some(([, facet]) => facet.size !== undefined && (facet.size < 1 || facet.size > 100)))
                            fail(400, 'Invalid query size or facets');
                        if (request.consistentRead && request.ref?.kind === 'tag') fail(400, 'consistentRead requires a branch');
                        const override = await fixture.facetQuery?.(request, options);
                        if (override !== undefined) return override;
                        const selected = source.filter(doc => matches(doc, request.query));
                        const native = response(selected.slice(0, request.size), request.fields);
                        if (!facets.length) return native;
                        // A document counts once per distinct value of an array field. The budget
                        // covers distinct (field, value) pairs and their bytes across all fields.
                        const budget = { buckets: 10_000, bytes: 256 * 1024, ...fixture.facetBudget };
                        let buckets = 0, bytes = 0;
                        native.facets = Object.fromEntries(facets.map(([field, { size = 10 }]) => {
                            const counts = new Map();
                            for (const doc of selected) for (const value of new Set([doc[field]].flat().filter(value => typeof value === 'string')))
                                counts.set(value, (counts.get(value) ?? 0) + 1);
                            buckets += counts.size;
                            for (const value of counts.keys()) bytes += new TextEncoder().encode(value).length;
                            return [field, { buckets: [...counts].map(([value, count]) => ({ value, count }))
                                .sort((a, b) => b.count - a.count || codePoints(a.value, b.value)).slice(0, size) }];
                        }));
                        if (buckets > budget.buckets || bytes > budget.bytes) fail(400, 'Facet aggregation budget exceeded');
                        return native;
                    }
                    const keyword = keywordClause(request);
                    if (request.query.bayesian || request.query.knn?.queryText !== undefined || keyword) {
                        let candidates = source.filter(doc => doc.kind === 'chunk' && inSearchPrefix(doc, request));
                        // Like LambdaDB, the keyword arm matches only a field with a text index, and
                        // a field without one matches nothing. With `fixture.matchTerms` it keeps the
                        // chunks sharing a term with the query; otherwise the query is ignored. Hybrid
                        // fuses the semantic arm, every chunk here, with the keyword arm ranked first.
                        if (keyword) {
                            const config = state().metadata.indexConfigs?.[keyword.defaultField];
                            const indexed = config?.type === 'text' && config.analyzers?.length !== 0;
                            const wanted = terms(keyword.query);
                            const matched = candidates.filter(doc => indexed
                                && (!fixture.matchTerms || [...terms(doc[keyword.defaultField])].some(term => wanted.has(term))));
                            candidates = request.query.bayesian ? [...matched, ...candidates.filter(doc => !matched.includes(doc))] : matched;
                        }
                        const docs = (fixture.rank?.(candidates, request) ?? candidates).slice(0, request.size);
                        const native = response(docs, request.fields);
                        if (request.rerank) native.rerank = {
                            provider: request.rerank.provider, model: request.rerank.model,
                            status: docs.length ? 'applied' : 'skipped', ...(docs.length ? {} : { reason: 'noCandidates' }),
                            candidateCount: docs.length, scoredCount: docs.length, ...fixture.rerank,
                        };
                        return native;
                    }
                    const direct = request.query.queryString;
                    if (direct?.defaultField === 'id' && direct.query === '/.*/')
                        return response(source.slice(0, request.size), request.fields);
                    if (direct?.defaultField === 'id' && direct.skipSyntax)
                        return response(source.filter(doc => doc.id === direct.query).slice(0, request.size), request.fields);
                    if (request.query.queryString?.defaultField === 'id' && request.query.queryString.skipSyntax)
                        return response(source.filter(doc => doc.id === request.query.queryString.query).slice(0, request.size), request.fields);
                    const [kind, path, exclude] = request.query.bool;
                    if (path?.queryString?.defaultField === 'id' && path.queryString.query.startsWith('/')) {
                        const regex = clause => new RegExp(`^${clause.queryString.query.slice(1, -1)}$`);
                        const owned = regex(path);
                        const keep = exclude?.occur === 'must_not' ? regex(exclude) : undefined;
                        const after = exclude?.occur === 'filter' ? /^\{(.+) TO \*\}$/.exec(exclude.queryString.query)?.[1] : undefined;
                        const selected = source.filter(doc => doc.kind === JSON.parse(kind.queryString.query)
                            && owned.test(doc.id) && !keep?.test(doc.id) && (after === undefined || doc.id > after));
                        if (request.sort?.[0]?.id === 'asc') selected.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
                        return response(selected.slice(0, request.size), request.fields);
                    }
                    // findText scans: ID-ordered original batches with bodies, and the size-1 descending upper bound.
                    if (request.sort?.[0]?.id && request.fields?.include?.includes('modifiedAt')
                        && (request.sort[0].id === 'desc' || request.fields.include.includes('body'))) {
                        const override = await fixture.findTextQuery?.(request, options);
                        if (override !== undefined) return override;
                        function matches(doc, { bool, queryString, substring }) {
                            if (bool) return bool[0].occur === 'should'
                                ? bool.some(clause => matches(doc, clause)) : bool.every(clause => matches(doc, clause));
                            if (substring) return containsSubstring(doc, substring);
                            const { query, defaultField, skipSyntax } = queryString;
                            if (defaultField === 'kind') return doc.kind === JSON.parse(query);
                            if (defaultField === 'id') return skipSyntax ? doc.id === query : doc.id > /^\{(.+) TO \*\}$/.exec(query)[1];
                            if (defaultField === 'ancestorPaths') return doc.ancestorPaths?.includes(JSON.parse(query));
                            if (defaultField.startsWith('metadata.')) return doc.metadata?.[defaultField.slice(9)] === JSON.parse(query);
                            throw new Error('Unexpected literal scan filter');
                        }
                        const direction = request.sort[0].id === 'asc' ? 1 : -1;
                        const docs = source.filter(doc => request.query.bool.every(clause => matches(doc, clause)))
                            .sort((a, b) => a.id < b.id ? -direction : a.id > b.id ? direction : 0);
                        return response(docs.slice(0, request.size), request.fields);
                    }
                    if (request.sort?.[0]?.id === 'asc') {
                        const docs = source.filter(doc => request.query.bool.every(({ queryString }) => {
                            const { query, defaultField } = queryString;
                            if (defaultField === 'kind') return doc.kind === JSON.parse(query);
                            if (defaultField === 'id') return doc.id > /^\{(.+) TO \*\}$/.exec(query)[1];
                            if (defaultField === 'ancestorPaths') return doc.ancestorPaths?.includes(JSON.parse(query));
                            throw new Error('Unexpected indexed list filter');
                        })).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
                        return response(docs.slice(0, request.size), request.fields);
                    }
                    const overridden = await fixture.pathLookup?.(request, options);
                    if (overridden !== undefined) return overridden;
                    const paths = (path.bool ?? [path]).map(({ queryString }) =>
                        queryString.skipSyntax ? queryString.query : JSON.parse(queryString.query));
                    const docs = source.filter(doc => doc.kind === JSON.parse(kind.queryString.query) && paths.includes(doc.path)).slice(0, request.size);
                    return response(docs, request.fields);
                },
                docs: {
                    async list(request, options) {
                        calls.push({ kind: 'docs-list', request: structuredClone(request), signal: options?.signal });
                        await fixture.beforeRead?.(request);
                        const override = await fixture.listDocs?.(request, options);
                        if (override !== undefined) return override;
                        if (request.consistentRead && request.ref.kind !== 'branch') fail(400, 'consistentRead requires a branch');
                        const scope = JSON.stringify({ ...request, pageToken: undefined });
                        const sort = (a, b) => codePoints(a.path, b.path) || codePoints(a.id, b.id);
                        let after;
                        if (request.pageToken !== undefined) {
                            try {
                                const { key, position } = JSON.parse(Buffer.from(request.pageToken, 'base64url'));
                                if (key === scope) after = position;
                            } catch { /* Native tokens are scoped to the original request. */ }
                            if (!after) fail(400, 'Invalid document list pageToken');
                        }
                        const narrowed = await checkSubstrings(state(), request, request.filter);
                        const size = Math.min(request.size, fixture.listPageSize ?? request.size);
                        // Like LambdaDB, a substring filter checks candidates in order and ends the
                        // page early, possibly empty, after `fixture.substringChecks` of them; the
                        // token continues after the last one checked.
                        const checks = narrowed ? fixture.substringChecks ?? Infinity : Infinity;
                        const candidates = [...sourceDocs(request.ref, request.consistentRead).values()].filter(doc => matches(doc, request.filter, true)
                            && (!after || sort(doc, after) > 0)).sort(sort);
                        const selected = [];
                        let position, checked = 0;
                        for (const doc of candidates) {
                            if (selected.length === size || checked === checks) break;
                            checked++;
                            if (!matches(doc, request.filter)) continue;
                            selected.push(doc);
                            position = doc;
                        }
                        if (checked === checks) position = candidates[checked - 1];
                        const native = response(selected, request.fields);
                        if (position && candidates.slice(candidates.indexOf(position) + 1).some(doc => checked === checks || matches(doc, request.filter))) {
                            const { path, id } = position;
                            native.nextPageToken = Buffer.from(JSON.stringify({ key: scope, position: { path, id } })).toString('base64url');
                        }
                        return native;
                    },
                    async fetch(request) {
                        calls.push({ kind: 'fetch', request: structuredClone(request) });
                        await fixture.beforeRead?.(request);
                        const docs = sourceDocs(request.ref, request.consistentRead);
                        const override = await fixture.beforeFetch?.(request, docs);
                        const selected = request.ids.map(id => docs.get(id)).filter(Boolean);
                        return override ?? response(request.includeVectors ? selected.map(doc => doc.kind === 'chunk' && !doc.embedding
                            ? { ...doc, embedding: new Array(1536).fill(1) } : doc) : selected, request.fields);
                    },
                    async upsert(request, options) {
                        calls.push({ kind: 'upsert', collection: name, request: structuredClone(request), retries: options?.retries });
                        await fixture.beforeUpsert?.(request);
                        const docs = writtenDocs(request.branch);
                        for (const doc of request.docs) docs.set(doc.id, structuredClone(doc));
                        await fixture.afterUpsert?.(request, docs);
                    },
                    async update(request, options) {
                        calls.push({ kind: 'update', request: structuredClone(request), retries: options?.retries });
                        const docs = writtenDocs(request.branch);
                        if (request.docs.some(doc => !docs.has(doc.id))) fail(400, 'Update target missing');
                        for (const doc of request.docs) docs.set(doc.id, deepMerge(structuredClone(docs.get(doc.id)), structuredClone(doc)));
                    },
                    async delete(request, options) {
                        calls.push({ kind: 'delete', collection: name, request: structuredClone(request), retries: options?.retries });
                        const docs = writtenDocs(request.branch);
                        await fixture.beforeDelete?.(request, docs);
                        for (const id of request.ids) docs.delete(id);
                        await fixture.afterDelete?.(request, docs);
                    },
                },
            };
        },
    };
    // Store file originals directly, without chunks or SDK calls: for listings of many files.
    fixture.seedFiles = (collection, branch, paths) => {
        const docs = Object.assign(collections.get(collection).branches.get(branch), { written: true }).docs;
        return paths.map(path => {
            const fileId = globalThis.crypto.randomUUID();
            const parts = path.slice(1).split('/');
            const fileName = parts.pop();
            const ancestorPaths = parts.reduce((list, part) => [...list, `${list.at(-1)}${part}/`], ['/']);
            const createdAt = new Date().toISOString();
            const doc = { id: `file:${fileId}`, kind: 'file', fileId, path, fileName, ancestorPaths, createdAt, modifiedAt: createdAt, body: '',
                revision: globalThis.crypto.randomUUID() };
            docs.set(doc.id, doc);
            return { fileId, path, createdAt, modifiedAt: doc.modifiedAt };
        });
    };
    return Object.assign(fixture, { client });
}
