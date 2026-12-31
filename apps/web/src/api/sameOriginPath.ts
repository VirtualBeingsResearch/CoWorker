/** Ensures authenticated API calls never forward Bearer credentials to another origin. */
export function assertSameOriginApiPath(reqPath: string): string {
  if (
    typeof reqPath !== 'string' ||
    !reqPath.startsWith('/') ||
    reqPath.startsWith('//') ||
    reqPath.includes('\\') ||
    // eslint-disable-next-line no-control-regex -- explicitly reject ASCII control chars in URL paths
    /[\x00-\x1f\x7f]/.test(reqPath)
  ) {
    throw new Error(
      `API path must be a same-origin relative path starting with "/": ${String(reqPath)}`,
    )
  }
  return reqPath
}
