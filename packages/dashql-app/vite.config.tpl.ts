import react from "@vitejs/plugin-react";
import { checker } from "vite-plugin-checker";
import * as vite from "vite";
import * as path from "node:path";
import * as nodeFs from "node:fs";
import { brotliCompressSync, constants as zlibConstants } from "node:zlib";

const DASHQL_VERSION = "__DASHQL_VERSION__";
const DASHQL_COMMIT = "__DASHQL_COMMIT__";
const HYPERDB_WASM_VERSION = "__HYPERDB_WASM_VERSION__";
/// The folder of the script of the engine of hyperdb-wasm and of the worker of its extensions in a build
const HYPERDB_ENGINE_FOLDER = `static/js/hyperdb-wasm-${HYPERDB_WASM_VERSION}`;

// Does a chunk or a chunk it imports, statically or dynamically, reference a Wasm asset? The HyperDB module ships
// precompressed, its asset is hyperdb-wasm.wasm.[hash].br.
function loadsWasm(entry: vite.Rollup.OutputChunk, bundle: vite.Rollup.OutputBundle): boolean {
    const pending = [entry.fileName];
    const visited = new Set<string>();
    for (let fileName = pending.pop(); fileName !== undefined; fileName = pending.pop()) {
        const chunk = bundle[fileName];
        if (visited.has(fileName) || chunk?.type !== 'chunk') continue;
        visited.add(fileName);
        for (const asset of chunk.viteMetadata?.importedAssets ?? []) {
            if (/\.wasm(\.|$)/.test(path.basename(asset))) return true;
        }
        pending.push(...chunk.imports, ...chunk.dynamicImports);
    }
    return false;
}

export default vite.defineConfig(({ mode, command }) => {
    // The renderer of the desktop hosts, Electron and Tauri
    const isNativeBuild = mode === 'native';
    // The coverage build bundles the browser tests like pages, unminified and with source maps, so that the browser
    // test driver can map the V8 coverage back to the TypeScript sources.
    const isCoverageBuild = mode === 'coverage';
    const includesBrowserTests = mode === 'pages' || mode === 'development' || isCoverageBuild;
    const base = isNativeBuild ? './' : '/';
    const rootDir = process.cwd();
    // The html entry pages live in entrypoints/, the root of Vite, so that they are served and built at the top level:
    // entrypoints/oauth.html is /oauth.html. They reach the sources and the favicons with ../src and ../static. The
    // --outDir of a build is relative to this root, and the out dir is outside of it.
    const entrypointsDir = path.join(rootDir, 'entrypoints');
    // The builds and the dev server run in a sandbox of Bazel, the inputs are files of the sandbox. The dev server
    // (js_run_devserver under ibazel) gets the files that a rebuild changes synced into it, and Vite updates the page.
    // The folder of @akohn/dashql and @akohn/dashql-react, source packages: the builds take them from node_modules, the
    // dev server from their folders in the workspace (//packages/dashql:dev_srcs, //packages/dashql-react:dev_srcs)
    const packagesDir = command === 'serve' ? '..' : '../../node_modules/@akohn';
    // The package root of @akohn/dashql, the bindings of the core module, the runtime and its platforms
    const DASHQL_PATH = path.resolve(rootDir, packagesDir, 'dashql');
    // The package root of @akohn/dashql-react: the hooks and the models of the runtime in React, the components, and the
    // tokens, fonts and brand code shared with the website
    const REACT_PATH = path.resolve(rootDir, packagesDir, 'dashql-react');
    // The generated packages of the core module that the bindings import, folders of Bazel: @akohn/dashql-wasm, the
    // glue and the Wasm of the core and of the dataflow layout, and @akohn/dashql-flatbuffers
    const DASHQL_GENERATED_PATH = path.join(DASHQL_PATH, 'dependencies');
    const DASHQL_WASM_PATH = path.join(DASHQL_GENERATED_PATH, 'dashql-wasm');
    const PROTOBUF_PATH = path.join(DASHQL_GENERATED_PATH, 'dashql-protobuf');
    const JSONSCHEMA_PATH = path.join(DASHQL_GENERATED_PATH, 'dashql-jsonschema');
    const SVG_SYMBOLS_PATH = path.resolve(rootDir, 'dependencies/svg-symbols/symbols.generated.svg');
    // The SQL snippets of examples/snippets, bundled as text
    const SNIPPETS_PATH = path.resolve(rootDir, 'dependencies/snippets');
    // copy_to_bin can leave deleted sources in the execroot. Only bundle declared test inputs, the dev server too: a new
    // test file is served after the rebuild that adds it to the manifests.
    const declaredTestInputs = (manifest: string) => includesBrowserTests
        ? nodeFs.readFileSync(path.join(rootDir, manifest), 'utf8')
            .trim().split('\n').filter(Boolean).map(file => `../${file}`)
        : null;
    const browserTestPatterns = declaredTestInputs('browser_test_files.txt');
    // The tests of the runtime and of the platform of @akohn/dashql, relative to src/tests/test_modules.ts like the globs
    // they replace
    const dashqlTestPatterns = includesBrowserTests
        ? nodeFs.readFileSync(path.join(rootDir, 'dashql_browser_test_files.txt'), 'utf8').trim().split('\n').filter(Boolean)
            .map(file => path.relative(path.join(rootDir, 'src/tests'), path.join(DASHQL_PATH, 'src', file)).split(path.sep).join('/'))
        : null;
    // The tests of the components of @akohn/dashql-react, the same way
    const dashqlReactTestPatterns = includesBrowserTests
        ? nodeFs.readFileSync(path.join(rootDir, 'dashql_react_browser_test_files.txt'), 'utf8').trim().split('\n').filter(Boolean)
            .map(file => path.relative(path.join(rootDir, 'src/tests'), path.join(REACT_PATH, 'src', file)).split(path.sep).join('/'))
        : null;
    const browserTestStylesheets = declaredTestInputs('browser_test_stylesheets.txt');

    // The pages deployment ships WebAssembly pre-compressed with Brotli, like hyperdb-wasm does: the bytes we deploy are
    // the bytes users download, no matter what the CDN decides to compress. Each `x.HASH.wasm` is replaced by
    // `x.HASH.wasm.br` in the same directory and the references in the JS are rewritten. `_headers` serves them with
    // `Content-Encoding: br`, so fetch() and WebAssembly.instantiateStreaming() see plain WebAssembly. The Electron
    // app protocol and the browser test server do the same for every `*.wasm.br`.
    // The build fails if a raw `.wasm` is left, or if a reference to a compressed file could not be rewritten.
    const precompressWasm = {
        name: 'dashql-precompress-wasm',
        enforce: 'post' as const,
        generateBundle(this: vite.Rollup.PluginContext, _options: unknown, bundle: vite.Rollup.OutputBundle): void {
            const renamed = new Map<string, string>();
            for (const [fileName, item] of Object.entries(bundle)) {
                if (item.type !== 'asset' || !fileName.endsWith('.wasm')) continue;
                const source = Buffer.from(item.source);
                const compressed = brotliCompressSync(source, {
                    params: {
                        [zlibConstants.BROTLI_PARAM_QUALITY]: zlibConstants.BROTLI_MAX_QUALITY,
                        // 16 MiB, the largest window that every decoder has to support
                        [zlibConstants.BROTLI_PARAM_LGWIN]: 24,
                        [zlibConstants.BROTLI_PARAM_SIZE_HINT]: source.length,
                    },
                });
                this.emitFile({ type: 'asset', fileName: `${fileName}.br`, source: compressed });
                delete bundle[fileName];
                renamed.set(path.posix.basename(fileName), path.posix.basename(`${fileName}.br`));
                console.info(`brotli ${fileName}: ${source.length} -> ${compressed.length} bytes`);
            }
            if (renamed.size === 0) {
                throw new Error('dashql-precompress-wasm found no WebAssembly to compress');
            }
            // Rewrite the references: chunks, and assets that are JS themselves (bundled workers)
            const unreferenced = new Set(renamed.keys());
            for (const [fileName, item] of Object.entries(bundle)) {
                let code: string | undefined;
                if (item.type === 'chunk') code = item.code;
                else if (/\.(m?js|html|css)$/.test(fileName)) code = Buffer.from(item.source).toString('utf8');
                if (code === undefined) continue;
                let rewritten = code;
                for (const [from, to] of renamed) {
                    if (!rewritten.includes(from)) continue;
                    rewritten = rewritten.split(from).join(to);
                    unreferenced.delete(from);
                }
                if (rewritten === code) continue;
                if (item.type === 'chunk') item.code = rewritten;
                else item.source = rewritten;
            }
            if (unreferenced.size > 0) {
                throw new Error(`dashql-precompress-wasm: nothing refers to ${[...unreferenced].join(', ')}`);
            }
        },
    };

    // Vite serves and watches the modules of the generated packages of the core module like sources, but no module
    // imports the Wasm: reload the page when ibazel syncs a new build of the core module into the sandbox.
    const reloadOnCoreWasm = {
        name: 'dashql-reload-on-core-wasm',
        apply: 'serve' as const,
        configureServer(server: vite.ViteDevServer): void {
            let reload: ReturnType<typeof setTimeout> | null = null;
            const onWasmChanged = (curr: nodeFs.Stats, prev: nodeFs.Stats) => {
                if (curr.mtimeMs === prev.mtimeMs) return;
                // A build replaces both modules and their glue, wait until it settles
                if (reload != null) clearTimeout(reload);
                reload = setTimeout(() => {
                    reload = null;
                    server.ws.send({ type: 'full-reload' });
                }, 500);
            };
            const watched = [path.join(DASHQL_WASM_PATH, 'dashql_core.wasm'), path.join(DASHQL_WASM_PATH, 'dashql_dataflow.wasm')];
            for (const file of watched) nodeFs.watchFile(file, { interval: 1000 }, onWasmChanged);
            server.httpServer?.on('close', () => {
                for (const file of watched) nodeFs.unwatchFile(file, onWasmChanged);
            });
        },
    };

    // The Content-Security-Policy of the html entry pages forbids inline scripts, every script is a file. A build fails
    // on an inline script, the browser would only block it at runtime. The dev server injects one, the React Refresh
    // preamble of @vitejs/plugin-react, so the pages it serves allow them.
    const inlineScripts = {
        name: 'dashql-inline-scripts',
        transformIndexHtml: {
            order: 'pre' as const,
            handler(html: string, ctx: vite.IndexHtmlTransformContext): string {
                if (ctx.server != null) {
                    return html.replace(/\bscript-src /g, "script-src 'unsafe-inline' ");
                }
                if (/\bscript-src [^;"]*'unsafe-inline'/.test(html)) {
                    throw new Error(`${ctx.path}: script-src allows 'unsafe-inline'`);
                }
                for (const [, attributes, body] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)) {
                    if (!/\bsrc\s*=/.test(attributes) && body.trim() !== '') {
                        throw new Error(`${ctx.path}: inline script, the Content-Security-Policy blocks it`);
                    }
                }
                return html;
            },
        },
    };

    // 'wasm-unsafe-eval' lets a page compile WebAssembly, CSP has no narrower source for it. Only script-src carries it,
    // and only on the pages whose bundle loads a Wasm module. A build fails on it in default-src, where script-src
    // overrides it, on a page without Wasm, and on a page with Wasm but without it in script-src. Pages without a policy
    // compile Wasm unrestricted and are skipped.
    const wasmCompilation = {
        name: 'dashql-wasm-compilation',
        transformIndexHtml: {
            order: 'post' as const,
            handler(html: string, ctx: vite.IndexHtmlTransformContext): string {
                if (/\bdefault-src [^;"]*'wasm-unsafe-eval'/.test(html)) {
                    throw new Error(`${ctx.path}: default-src allows 'wasm-unsafe-eval', only script-src needs it`);
                }
                if (ctx.bundle == null || ctx.chunk == null || !html.includes('Content-Security-Policy')) {
                    return html;
                }
                const allowed = /\bscript-src [^;"]*'wasm-unsafe-eval'/.test(html);
                const loaded = loadsWasm(ctx.chunk, ctx.bundle);
                if (allowed && !loaded) {
                    throw new Error(`${ctx.path}: script-src allows 'wasm-unsafe-eval', the page loads no Wasm module`);
                }
                if (!allowed && loaded) {
                    throw new Error(`${ctx.path}: the page loads a Wasm module, script-src lacks 'wasm-unsafe-eval'`);
                }
                return html;
            },
        },
    };

    // The engine of hyperdb-wasm starts the workers of the functions of extensions from `workers/udf_worker.js` next to
    // its script. A build puts the script into a folder of the version of hyperdb-wasm and the worker into it: the files
    // of /static/js are cached for good (_headers), a new version gets a new folder. The dev server serves both from
    // node_modules.
    const hyperdbUdfWorker = {
        name: 'dashql-hyperdb-udf-worker',
        apply: 'build' as const,
        generateBundle(this: vite.Rollup.PluginContext): void {
            this.emitFile({
                type: 'asset',
                fileName: `${HYPERDB_ENGINE_FOLDER}/workers/udf_worker.js`,
                source: nodeFs.readFileSync(path.resolve(rootDir, '../../node_modules/hyperdb-wasm/dist/workers/udf_worker.js')),
            });
        },
    };

    // The browser resolves the ../src and ../static of a page against its URL, /oauth.html points to /src, which the dev
    // server would look up in the root. The dev server reads files outside of the root under /@fs instead. A build
    // resolves them against the file of the page. A deployment serves static/ at /static, like /static/config.json, the
    // dev server does that too.
    const entrypointFiles = {
        name: 'dashql-entrypoint-files',
        apply: 'serve' as const,
        configureServer(server: vite.ViteDevServer): void {
            server.middlewares.use((req, res, next) => {
                if (req.url?.startsWith('/static/')) req.url = `/@fs${rootDir}${req.url}`;
                // The page with the picker of Google is not isolated, like in _headers
                if (req.url?.startsWith('/gdrive.html')) {
                    const setHeader = res.setHeader.bind(res);
                    res.setHeader = (name, value) =>
                        /^(cross-origin-(opener|embedder)|document-isolation)-policy$/i.test(name) ? res : setHeader(name, value);
                }
                next();
            });
        },
        transformIndexHtml: {
            order: 'pre' as const,
            handler(html: string): string {
                return html.replace(/(\s(?:src|href|content)=")\.\.\/(src|static)\//g, `$1/@fs${rootDir}/$2/`);
            },
        },
    };

    return {
        plugins: [
            react(),
            entrypointFiles,
            inlineScripts,
            wasmCompilation,
            ...(mode === 'pages' ? [precompressWasm] : []),
            hyperdbUdfWorker,
            reloadOnCoreWasm,
            // In the Bazel sandbox, HTML entry files are symlinks to the execroot. Rolldown
            // follows them during input resolution, causing vite:build-html to compute the
            // output fileName as a deep ../../execroot/... traversal, which Rolldown rejects.
            // Intercept absolute HTML resolution and return the id unchanged to preserve the
            // sandbox symlink path.
            {
                name: 'bazel-preserve-html-entry-symlinks',
                enforce: 'pre' as const,
                resolveId(id: string): string | undefined {
                    if (id.endsWith('.html') && path.isAbsolute(id)) {
                        return id;
                    }
                },
            },
            ...(includesBrowserTests ? [{
                name: 'bazel-browser-test-manifest',
                enforce: 'pre' as const,
                transform(code: string, id: string): string | undefined {
                    if (browserTestPatterns == null) return;
                    const cleanId = id.split('?', 1)[0]?.split(path.sep).join('/');
                    if (!cleanId || !/\/src\/tests\/(test_modules|test_bundle)\.ts$/.test(cleanId)) return;
                    return code
                        .replace("'../**/*.test.{ts,tsx}'", browserTestPatterns.map(file => JSON.stringify(file)).join(',\n'))
                        .replace("'../../../dashql/src/runtime/**/*.test.ts',\n    '../../../dashql/src/platform/**/*.test.ts'", (dashqlTestPatterns ?? []).map(file => JSON.stringify(file)).join(',\n'))
                        .replace("'../../../dashql-react/src/**/*.test.{ts,tsx}'", (dashqlReactTestPatterns ?? []).map(file => JSON.stringify(file)).join(',\n'));
                },
            }, {
                name: 'bazel-browser-test-stylesheets',
                enforce: 'pre' as const,
                transform(code: string, id: string): string | undefined {
                    if (browserTestStylesheets == null) return;
                    if (!id.split('?', 1)[0]?.split(path.sep).join('/').endsWith('/src/styles/theme.test.ts')) return;
                    return code.replace("'../**/*.css'", browserTestStylesheets.map(file => JSON.stringify(file)).join(',\n'));
                },
            }, {
                name: 'dashql-browser-test-file',
                enforce: 'pre' as const,
                transform(code: string, id: string): string | undefined {
                    const cleanId = id.split('?', 1)[0]?.split(path.sep).join('/');
                    if (!cleanId || !/\.test\.(ts|tsx)$/.test(cleanId)) return;
                    // The tests of @akohn/dashql are named dashql/src/<path>, those of @akohn/dashql-react
                    // dashql-react/src/<path>, see src/tests/test_modules.ts
                    const dashqlIndex = Math.max(cleanId.lastIndexOf('/dashql/src/'), cleanId.lastIndexOf('/dashql-react/src/'));
                    const sourceIndex = cleanId.lastIndexOf('/src/');
                    if (sourceIndex < 0) return;
                    const file = dashqlIndex >= 0 ? cleanId.slice(dashqlIndex + 1) : cleanId.slice(sourceIndex + 1);
                    return `globalThis.__DASHQL_SET_CURRENT_TEST_FILE__(${JSON.stringify(file)});\n${code}`;
                },
            }] : []),
            checker({
                enableBuild: false,
                // The tsconfig.json of the workspace maps the generated packages to bazel-bin, the sandbox has none
                typescript: { root: rootDir, tsconfigPath: 'tsconfig.bazel.json' },
            }),
        ],
        root: entrypointsDir,
        publicDir: false,
        base,
        build: {
            // The out dir is outside of the root, Vite would only warn and leave it as it is
            emptyOutDir: true,
            target: 'es2020',
            // The theme picks its colors with light-dark(), the browsers that support it natively keep it.
            // An older target would make the CSS minifier rewrite it, and the minified build would differ from dev.
            cssTarget: ['chrome123', 'edge123', 'firefox120', 'safari17.5'],
            rolldownOptions: {
                input: {
                    app: path.join(entrypointsDir, "index.html"),
                    shell: path.join(entrypointsDir, "shell.html"),
                    demos: path.join(entrypointsDir, "demos.html"),
                    embed: path.join(entrypointsDir, "embed.html"),
                    oauth_redirect: path.join(entrypointsDir, "oauth.html"),
                    tools: path.join(entrypointsDir, "tools.html"),
                    // The login and the picker of Google Drive, the native apps have no drives
                    ...(isNativeBuild ? {} : { gdrive: path.join(entrypointsDir, "gdrive.html") }),
                    ...(includesBrowserTests ? {
                        tests: path.join(entrypointsDir, "tests.html"),
                        tests_frame: path.join(entrypointsDir, "tests-frame.html"),
                    } : {}),
                },
                external: (id) => {
                    if (typeof id !== 'string') return false;
                    if (id.startsWith('node:')) return true;
                    const builtins = new Set(['stream', 'buffer', 'fs', 'path', 'util', 'os', 'crypto', 'url', 'assert', 'events', 'module', 'process']);
                    return builtins.has(id);
                },
                output: {
                    entryFileNames: 'static/js/[name].[hash].js',
                    chunkFileNames: 'static/js/[name].[hash].js',
                    assetFileNames: (assetInfo) => {
                        const name = (assetInfo?.names.length > 0 ? assetInfo.names[0] : '');
                        const ext = (assetInfo as { extname?: string }).extname ?? '';
                        if (/\.(css)$/.test(name) || ext === '.css') return 'static/css/[name].[hash][extname]';
                        if (/\.(wasm|wasm\.map)$/.test(name) || ext === '.wasm') return 'static/wasm/[name].[hash][extname]';
                        if (name === 'hyperdb-wasm.js') return `${HYPERDB_ENGINE_FOLDER}/[name][extname]`;
                        if (/\.(js|mjs)$/i.test(name) || ext === '.js' || ext === '.mjs') return 'static/js/[name].[hash][extname]';
                        if (/\.(sql)$/i.test(name) || /\.sql$/i.test(ext)) return 'static/scripts/[name].[hash][extname]';
                        if (/\.(png|jpe?g|gif|ico|svg)$/i.test(name)) return 'static/img/[name].[hash][extname]';
                        if (/\.(ttf)$/i.test(name) || ext === '.ttf') return 'static/fonts/[name].[hash][extname]';
                        return 'static/assets/[name].[hash][extname]';
                    },
                },
            },
            minify: mode !== 'development' && !isCoverageBuild ? 'oxc' : false,
            sourcemap: isCoverageBuild,
            cssCodeSplit: true,
            modulePreload: { polyfill: false },
        },
        define: {
            'process.env.DASHQL_BUILD_MODE': JSON.stringify(command === 'serve' ? 'development' : 'production'),
            'process.env.DASHQL_VERSION': JSON.stringify(DASHQL_VERSION),
            'process.env.DASHQL_GIT_COMMIT': JSON.stringify(DASHQL_COMMIT),
            'process.env.HYPERDB_WASM_VERSION': JSON.stringify(HYPERDB_WASM_VERSION),
            'process.env.DASHQL_APP_URL': JSON.stringify(process.env.DASHQL_APP_URL || 'https://dashql.app'),
            'process.env.DASHQL_RELATIVE_IMPORTS': JSON.stringify(isNativeBuild),
        },
        resolve: {
            // The exports of @akohn/dashql and @akohn/dashql-react resolve to their sources, e.g. the Wasm of the core
            conditions: ['@akohn/source', ...vite.defaultClientConditions],
            alias: [
                { find: /^@akohn\/dashql$/, replacement: path.join(DASHQL_PATH, 'src/core/index.ts') },
                { find: /^@akohn\/dashql\/buffers$/, replacement: path.join(DASHQL_PATH, 'src/core/buffers.ts') },
                { find: /^@akohn\/dashql\/runtime$/, replacement: path.join(DASHQL_PATH, 'src/runtime/runtime.ts') },
                { find: /^@akohn\/dashql\/browser-worker$/, replacement: path.join(DASHQL_PATH, 'src/core/browser_worker.ts') },
                // The script of the core batch worker, for pages that start it from a blob: URL (the embed)
                { find: /^@akohn\/dashql\/batch-worker(\?.*)?$/, replacement: path.join(DASHQL_PATH, 'src/core/batch_worker.ts') + '$1' },
                { find: /^@akohn\/dashql-react\/((?:fonts|styles)\/.*\.css(?:\?.*)?)$/, replacement: path.join(REACT_PATH, '$1') },
                // The components are .tsx with their stylesheets, the other modules .ts, like the exports of the package
                { find: /^@akohn\/dashql-react\/(components\/.+\.css(?:\?.*)?)$/, replacement: path.join(REACT_PATH, 'src/$1') },
                { find: /^@akohn\/dashql-react\/(components\/.+)$/, replacement: path.join(REACT_PATH, 'src/$1.tsx') },
                { find: /^@akohn\/dashql-react\/(.+)$/, replacement: path.join(REACT_PATH, 'src/$1.ts') },
                { find: /^@akohn\/dashql\/(runtime|platform)\/(.+)$/, replacement: path.join(DASHQL_PATH, 'src/$1/$2.ts') },
                { find: /^@akohn\/dashql-wasm\/(.+)$/, replacement: path.join(DASHQL_WASM_PATH, '$1') },
                { find: /^@akohn\/dashql-flatbuffers\/(.+)$/, replacement: path.join(DASHQL_GENERATED_PATH, 'dashql-flatbuffers/$1') },
                { find: /@akohn\/dashql-protobuf/, replacement: PROTOBUF_PATH },
                { find: /@akohn\/dashql-jsonschema/, replacement: JSONSCHEMA_PATH },
                {
                    find: /^@akohn\/dashql\/wasm(\?.*)?$/,
                    replacement: path.join(DASHQL_WASM_PATH, 'dashql_core.wasm') + "$1",
                },
                {
                    find: /^@akohn\/dashql\/dataflow-wasm(\?.*)?$/,
                    replacement: path.join(DASHQL_WASM_PATH, 'dashql_dataflow.wasm') + "$1",
                },
                {
                    find: /^@dashql\/hyperdb-wasm-worker\?url$/,
                    replacement: path.resolve(rootDir, '../../node_modules/hyperdb-wasm/dist/browser_worker.js') + '?url',
                }, {
                    find: /^@dashql\/hyperdb-wasm-js\?url$/,
                    replacement: path.resolve(rootDir, '../../node_modules/hyperdb-wasm/dist/hyperdb-wasm.js') + '?url',
                }, {
                    find: /^@dashql\/hyperdb-wasm\?url$/,
                    replacement: path.resolve(rootDir, '../../node_modules/hyperdb-wasm/dist/hyperdb-wasm.wasm.br') + '?url',
                },
                { find: /@akohn\/dashql-svg-symbols/, replacement: SVG_SYMBOLS_PATH },
                { find: /^@dashql\/snippets/, replacement: SNIPPETS_PATH },
                ...(includesBrowserTests ? [{
                    find: /^vitest$/,
                    replacement: path.resolve(rootDir, "src/tests/vitest_compat.ts"),
                }] : []),
            ],
        },
        css: {
            modules: {
                localsConvention: 'camelCase',
                generateScopedName: command === 'serve' ? '[local]_[hash:base64:5]' : '[hash:base64]',
            },
        },
        server: {
            port: 9002,
            strictPort: true,
            hmr: true,
            cors: true,
            // Enable Cross-Origin Isolation for SharedArrayBuffer (required for multi-threaded WASM),
            // the same headers as _headers, see docs/design/document_isolation_policy.md
            headers: {
                'Cross-Origin-Opener-Policy': 'same-origin',
                'Cross-Origin-Embedder-Policy': 'require-corp',
                'Document-Isolation-Policy': 'isolate-and-require-corp',
            },
            fs: {
                // Allow-list paths into the sandbox (resolves symlinks).
                allow: [
                    rootDir,
                ].concat((() => {
                    const paths = [
                        DASHQL_PATH,
                        DASHQL_GENERATED_PATH,
                        REACT_PATH,
                        PROTOBUF_PATH,
                        path.dirname(SVG_SYMBOLS_PATH),
                        SNIPPETS_PATH,
                        // The engine starts the workers of extensions from workers/udf_worker.js, no module imports it
                        path.resolve(rootDir, '../../node_modules/hyperdb-wasm/dist'),
                    ]
                        .map(p => { try { return nodeFs.realpathSync(p); } catch { return p; } });
                    return paths;
                })()),
            },
        },
        optimizeDeps: {
            include: ['react', 'react-dom', 'react-router-dom'],
            exclude: [
                '@dashql/hyperdb-wasm?url',
                '@dashql/hyperdb-wasm-js?url',
                '@dashql/hyperdb-wasm-worker?url',
            ],
        },
        worker: {
            format: 'es',
            rolldownOptions: {
                output: {
                    entryFileNames: 'static/js/[name].[hash].js',
                    chunkFileNames: 'static/js/[name].[hash].js',
                    assetFileNames: (assetInfo: vite.Rollup.PreRenderedAsset) => {
                        const name = (assetInfo.names?.length > 0 ? assetInfo.names[0] : '') || '';
                        const ext = (assetInfo as { extname?: string }).extname ?? '';
                        if (/\.(wasm|wasm\.map)$/.test(name) || ext === '.wasm') return 'static/wasm/[name].[hash][extname]';
                        if (/\.(js|mjs)$/i.test(name) || ext === '.js' || ext === '.mjs') return 'static/js/[name].[hash][extname]';
                        return 'static/assets/[name].[hash][extname]';
                    },
                },
            },
        },
    };
});
