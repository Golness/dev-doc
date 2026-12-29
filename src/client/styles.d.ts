declare module '*.module.css' {
  const classes: Readonly<Record<string, string>>;
  export default classes;
  export const cssText: string;
}

declare module '*.svg' {
  const source: string;
  export default source;
}
declare module '*?sandbox' {
  const source: string;
  export default source;
}
