/** Synthetic demo files: only the name and size matter to the demos. */
export function demoFile(name: string, size: number) {
  return new File([new Uint8Array(size)], name);
}
