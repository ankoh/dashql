// The text of a file for a test, which the bundler of the browser tests (Vite) provides for a `?raw` import
declare module '*?raw' {
    const text: string;
    export default text;
}
