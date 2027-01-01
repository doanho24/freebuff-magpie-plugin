export interface CatalogEntry {
    id: string;
    cliModel: string;
    name: string;
    cliKey?: string;
}
export interface CatalogRow {
    key?: string;
    handle?: string;
    displayName?: string;
    opensAt?: number;
    placement?: {
        section?: string;
        order?: number;
    };
    sortOrder?: number;
}
export interface RemoteCatalog {
    version?: string;
    rows?: CatalogRow[];
}
/** Keys known to run without spending hours (labelled "(Free)"). */
export declare const FREE_KEYS: Set<string>;
export declare function findFreebuffAccountDir(): string | null;
/** Read the CLI auth token from credentials.json or the Windows Credential Manager. */
export declare function readCliToken(accountDir: string): string;
export declare function fetchRemoteCatalog(accountDir: string, tokenOverride?: string, signal?: AbortSignal): Promise<RemoteCatalog>;
export declare function slug(name: string): string;
export declare function buildCatalogEntries(rows: CatalogRow[], existing: CatalogEntry[]): {
    entries: CatalogEntry[];
    added: CatalogEntry[];
    removed: string[];
};
//# sourceMappingURL=catalog.d.ts.map