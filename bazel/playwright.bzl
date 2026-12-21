"""Repository rule for the browsers of Playwright that the browser tests run: Chromium headless shell, Firefox and WebKit."""

_CHROMIUM_VERSION = "161.0.8219.4"
_FIREFOX_REVISION = "1589"
_WEBKIT_REVISION = "2413"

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
        "e83e1a940a6cda44cdc72a07c85da0452997723018761cf560de28cb7d3535c7",
        "chrome-headless-shell-mac-arm64/chrome-headless-shell",
    ),
    ("darwin", "x86_64"): (
        "mac-x64/chrome-headless-shell-mac-x64.zip",
        "92462e2436870bcefffb92ddcfc02d3f6132cd121761d48aa97819ba984b321a",
        "chrome-headless-shell-mac-x64/chrome-headless-shell",
    ),
    ("linux", "aarch64"): (
        "linux-arm64/chrome-headless-shell-linux-arm64.zip",
        "92677b97e77ff53aea4b4711b03521179adb880d199b90ba0b838e17273ec5e9",
        "chrome-headless-shell-linux-arm64/chrome-headless-shell",
    ),
    ("linux", "x86_64"): (
        "linux64/chrome-headless-shell-linux64.zip",
        "5a72bbd73f9031eaca95a604d8e0c2a88286bf35109f2036928ca28c0152a430",
        "chrome-headless-shell-linux64/chrome-headless-shell",
    ),
}

# (archive, sha256) per platform
_FIREFOX_PLATFORMS = {
    ("darwin", "aarch64"): (
        "firefox-mac-arm64.zip",
        "1d48210153238e1bee32531866cb920199d3acadc88abe8e17f3a8bdea9392e1",
    ),
    ("darwin", "x86_64"): (
        "firefox-mac.zip",
        "07b3298c2a51fdc8a7cb3816345f19005166f577b389df193c2f806468ec036c",
    ),
    ("linux", "aarch64"): (
        "firefox-ubuntu-24.04-arm64.zip",
        "a6cffa1eeff27aaffd44e5c46cb3fca571e5b16686967ddbaaaccfe69c458251",
    ),
    ("linux", "x86_64"): (
        "firefox-ubuntu-24.04.zip",
        "9f77ed29d3605342ea3af5d9a39b900ca6d187ab56bd7dd2f0fcbbadc7d06324",
    ),
}

# WebKit is built per OS release and links the libraries of the system: the platforms of macOS carry its major version,
# darwin15 and darwin26, the builds of Linux are those of Ubuntu 26.04, the runners of CI
_WEBKIT_PLATFORMS = {
    ("darwin15", "aarch64"): (
        "webkit-mac-15-arm64.zip",
        "2f8f07eee3a47d32d04631d8c1ee6eb45897634541bb374aedc33aff67bd770b",
    ),
    ("darwin15", "x86_64"): (
        "webkit-mac-15.zip",
        "2fc8ce6c7db5b61c428028486ff1976c68174913d6ab1df33e59fc7a995148b7",
    ),
    ("darwin26", "aarch64"): (
        "webkit-mac-26-arm64.zip",
        "33342756fbc4a5252ba0d0ca3a8d98fd6ede82f4abad7bdef6b3196b3832cecf",
    ),
    ("darwin26", "x86_64"): (
        "webkit-mac-26.zip",
        "ab42a5d279a4c283edee710c8d0211b6315ed24739e98ce62d14fc4387fc50b5",
    ),
    ("linux", "aarch64"): (
        "webkit-ubuntu-26.04-arm64.zip",
        "88a199d4d020b105b2fea3304d438970bbd15de3109a225cd31be856dcf2dc0d",
    ),
    ("linux", "x86_64"): (
        "webkit-ubuntu-26.04.zip",
        "bc42f3981a751908be69651e9e650471298db79e4c739222f591ed04fc3fcd08",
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
