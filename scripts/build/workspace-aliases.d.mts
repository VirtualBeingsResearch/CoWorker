export interface WorkspaceAlias {
  find: RegExp
  replacement: string
}

export declare function escapeRegExp(value: string): string
export declare function workspaceAliasPattern(specifier: string): RegExp
export declare function resolveExportSource(packageDir: string, target: string): string
export declare function loadWorkspaceAliases(root: string): WorkspaceAlias[]
