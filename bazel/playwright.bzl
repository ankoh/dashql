"""Repository rule for the browsers of Playwright that the browser tests run: Chromium headless shell, Firefox and WebKit."""

_CHROMIUM_VERSION = "160.0.8195.19"
_FIREFOX_REVISION = "1586"
_WEBKIT_REVISION = "2405"

# Mirrors of Firefox and WebKit in the order Playwright's own installer tries them. The first one
# redirects to playwright.download.prss.microsoft.com, which does not always
# resolve, so fall back to the storage bucket behind cdn.playwright.dev.
_MIRRORS = [
    "https://cdn.playwright.dev/dbazure/download/playwright",
    "https://playwright.download.prss.microsoft.com/dbazure/download/playwright",
    "https://cdn.playwright.dev",
]

# The executable of Firefox in its archive per OS, the browser tests find it in //bazel:playwright_firefox
FIREFOX_EXECUTABLES = {
    "darwin": "firefox/Nightly.app/Contents/MacOS/firefox",
    "linux": "firefox/firefox",
}

# The launcher of WebKit, the same on every OS: it finds the MiniBrowser of Linux or the Playwright.app of macOS next to
# it. The archives have no folder of their own, the repository extracts them into webkit/.
WEBKIT_EXECUTABLE = "webkit/pw_run.sh"

# (archive, sha256, executable) per platform
_CHROMIUM_PLATFORMS = {
    ("darwin", "aarch64"): (
        "mac-arm64/chrome-headless-shell-mac-arm64.zip",
        "b3d3f679305164de15141ae6d47ee77684aeaf27df18385e0e511601e38ca3da",
        "chrome-headless-shell-mac-arm64/chrome-headless-shell",
    ),
    ("darwin", "x86_64"): (
        "mac-x64/chrome-headless-shell-mac-x64.zip",
        "629f2a6151218b408261348f195c113d604ef6483b8f0d687b725c8f998b14fb",
        "chrome-headless-shell-mac-x64/chrome-headless-shell",
    ),
    ("linux", "aarch64"): (
        "linux-arm64/chrome-headless-shell-linux-arm64.zip",
        "ed459b696ed0f854e19facbd7f231b2282f1d707fe0c48d153e8ba4e872c846b",
        "chrome-headless-shell-linux-arm64/chrome-headless-shell",
    ),
    ("linux", "x86_64"): (
        "linux64/chrome-headless-shell-linux64.zip",
        "0809928b7d89fff5fbb0f135afd93b950be8d4260631eda83f9ab7bda23e5e2b",
        "chrome-headless-shell-linux64/chrome-headless-shell",
    ),
}

# (archive, sha256) per platform
_FIREFOX_PLATFORMS = {
    ("darwin", "aarch64"): (
        "firefox-mac-arm64.zip",
        "8fdd2cf6edf2ca57e8fdab139440ae58b35f94c589d5bbcfd6c5e640aef85d9c",
    ),
    ("darwin", "x86_64"): (
        "firefox-mac.zip",
        "7049f9814861e21b10221b22f8b5140e219661938ff0624808d8936a70f85da8",
    ),
    ("linux", "aarch64"): (
        "firefox-ubuntu-24.04-arm64.zip",
        "041469fd5fed736721a12e6cc813fa65296a5cae56e81d7205bce8008eb6a107",
    ),
    ("linux", "x86_64"): (
        "firefox-ubuntu-24.04.zip",
        "3a677e1bbb2e1f600d2156baeb2e1fe03e5a61a086268f25db42349a6f4ca0c1",
    ),
}

# WebKit is built per OS release and links the libraries of the system: the platforms of macOS carry its major version,
# darwin15 and darwin26, the builds of Linux are those of Ubuntu 26.04, the runners of CI
_WEBKIT_PLATFORMS = {
    ("darwin15", "aarch64"): (
        "webkit-mac-15-arm64.zip",
        "d4ea090c0f29370f14871503e221960756897bc22819765f6501459b10c41de1",
    ),
    ("darwin15", "x86_64"): (
        "webkit-mac-15.zip",
        "a49b0681769c2b550479e9fd766bc662339678ec494791156148506b46f96268",
    ),
    ("darwin26", "aarch64"): (
        "webkit-mac-26-arm64.zip",
        "47c13c36aac8a562a388ae52caadfcfa9974f4e868310c7fd364178caa6145cb",
    ),
    ("darwin26", "x86_64"): (
        "webkit-mac-26.zip",
        "88e845df6ce0551a265b1ab7324312a015234cde39fb253e84ba11c98fcc3cb3",
    ),
    ("linux", "aarch64"): (
        "webkit-ubuntu-26.04-arm64.zip",
        "1ccf57c082f861efe164789320d802dd9bce8b3f997689e2826e54d210970257",
    ),
    ("linux", "x86_64"): (
        "webkit-ubuntu-26.04.zip",
        "9ab766b89700546892aca23c6bfd44a702f32a0fd3bd6cc4003e37e0fdcd20de",
    ),
}

# The URLs of the archives of a browser (`{}` is the archive), its platforms, and the folder of the repository that its
# archive is extracted into: the archives of Chromium and Firefox hold a folder of their own, those of WebKit don't
_BROWSERS = {
    "chromium": struct(
        urls = ["https://cdn.playwright.dev/builds/cft/" + _CHROMIUM_VERSION + "/{}"],
        platforms = _CHROMIUM_PLATFORMS,
        output = "",
    ),
    "firefox": struct(
        urls = [mirror + "/builds/firefox/" + _FIREFOX_REVISION + "/{}" for mirror in _MIRRORS],
        platforms = _FIREFOX_PLATFORMS,
        output = "",
    ),
    "webkit": struct(
        urls = [mirror + "/builds/webkit/" + _WEBKIT_REVISION + "/{}" for mirror in _MIRRORS],
        platforms = _WEBKIT_PLATFORMS,
        output = "webkit",
    ),
}

_ARCH_ALIASES = {
    "amd64": "x86_64",
    "arm64": "aarch64",
}

def _playwright_repository_impl(repository_ctx):
    browser = repository_ctx.attr.browser
    spec = _BROWSERS[browser]
    os_name = repository_ctx.os.name
    os_key = "darwin" if os_name == "mac os x" else os_name
    arch = _ARCH_ALIASES.get(repository_ctx.os.arch, repository_ctx.os.arch)
    if os_key == "darwin" and browser == "webkit":
        # The build of WebKit follows the major version of macOS, an update of macOS fetches it again
        repository_ctx.watch("/System/Library/CoreServices/SystemVersion.plist")
        version = repository_ctx.execute(["sw_vers", "-productVersion"]).stdout.strip()
        os_key += version.split(".")[0]
    platform = spec.platforms.get((os_key, arch))
    if not platform:
        fail("Playwright {} is not available for {}-{}".format(browser, os_key, arch))
    repository_ctx.download_and_extract(
        url = [url.format(platform[0]) for url in spec.urls],
        sha256 = platform[1],
        output = spec.output,
    )
    # The browser tests run Chromium from here, Firefox and WebKit from one folder of their runtime
    # (//bazel:playwright_firefox, //bazel:playwright_webkit). The runtime is the folder of the browser, the files of the
    # repository itself are at its top.
    alias = 'alias(name = "chromium", actual = "{}")'.format(platform[2]) if browser == "chromium" else ""
    repository_ctx.file("BUILD.bazel", content = """
package(default_visibility = ["//visibility:public"])
{alias}
filegroup(name = "runtime", srcs = glob(["*/**"]))
""".format(alias = alias))

playwright_repository = repository_rule(
    implementation = _playwright_repository_impl,
    attrs = {"browser": attr.string(mandatory = True, values = _BROWSERS.keys())},
    doc = "Downloads the Playwright-compatible build of a browser for the host platform: chromium, firefox or webkit.",
)
