declare module '*.png' {
  /** Path of the file; embedded in the compiled program. */
  const path: string;
  export default path;
}
