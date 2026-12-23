# Homebridge Control D

Adds a switch to Apple Home for each of your [Control D](https://controld.com) profiles. The switch turns the profile's filtering on and off.

- **Off** pauses filtering for 24 hours. Control D then turns it back on by itself, and the switch follows.
- **On** turns filtering back on right away.

Changes made in Control D show up at the next refresh. A profile you add there gets a switch without a restart, and one you delete loses it after an hour.

## Requirements

- Homebridge 2.6 or later (2.x)
- Node.js 26.5 or later (26.x)
- macOS on Apple silicon, or Linux x64 with glibc (not Alpine)
- A Control D API token with **Write** permission. Create it under **API** in the [Control D dashboard](https://controld.com/dashboard).

## Install

On Linux x64, search for `homebridge-controld` in the Homebridge UI, or install it where Homebridge keeps its plugins:

```sh
npm install homebridge-controld
```

The package on npm is for Linux x64 only. On a Mac, [build it](#build), pack it with `npm pack ./out/darwin-arm64`, and install the resulting file.

With an older Node.js, stay on version 0.1.1, which is written in TypeScript.

The plugin, platform and accessory IDs are the same as in version 0.1, so existing switches and settings carry over.

## Configuration

Use the plugin's settings in the Homebridge UI, or edit `config.json`:

```json
{
  "platforms": [
    {
      "platform": "ControlDPlatform",
      "name": "Control D",
      "apiToken": "YOUR_API_TOKEN",
      "refreshInterval": 60
    }
  ]
}
```

| Key | Default | Meaning |
|---|---|---|
| `platform` | | Must be `ControlDPlatform`. |
| `name` | `Control D` | Name shown in the Homebridge log. |
| `apiToken` | | Your Control D API token. Required. |
| `refreshInterval` | `60` | Seconds between refreshes, from 5 to 3600. |
| `debug` | `false` | Log every request to Control D. |

## What the log says

| Message | Meaning |
|---|---|
| `Connected to Control D. Profiles: A, B (filtering off), C.` | The first refresh worked. |
| `A: filtering off for 24 hours` | Switched in Apple Home. |
| `A: filtering is now on in Control D` | Changed in Control D, or the 24 hours ended. |
| `Added a switch for A` | A new profile appeared. |
| `A is no longer in Control D. Its switch will be removed in an hour.` | HomeKit forgets the room and automations of a removed switch, so there is time to notice a mistake, such as the token of another account. |
| `Removed the switch for A, which is no longer in Control D` | The hour is over. |
| `Can't reach Control D (ENOTFOUND). …` | A network problem. The code in brackets says which. |
| `Control D took longer than 10 seconds to answer. …` | The refresh was given up. |
| `Control D answered with HTTP 503. …` | A problem at Control D, or too many requests (HTTP 429). |
| `Control D sent an unreadable answer. …` | The answer was not in the expected form. |
| `Control D listed no profiles. …` | The account has no profiles. No switch is removed. |
| `Control D is answering again` | The problem is over. |
| `A: filtering could not be turned off. …` | The change failed, for the reason that follows. The switch goes back to its real state. |
| `Control D refused the API token (HTTP 400). …` | The token is wrong, revoked or lacks Write permission. |
| `The API token is missing or malformed. …` | Enter a token in the settings and restart Homebridge. |

A problem is logged once, not at every refresh. The plugin keeps trying, and the switches keep their last state meanwhile. After a refused token it waits at least 5 minutes between tries.

With `debug` on, each request adds a line such as `GET /profiles: HTTP 200 in 84 ms`. The token is never logged.

## Build

You need Node.js 26.5+ and [Blood](https://blood-lang.org) 0.0.19. The scripts look for Blood in `$BLOOD_HOME`, then in `.toolchain/` in this folder, then on the `PATH`. macOS also needs the Xcode Command Line Tools; Linux needs Clang 16+ and GCC.

```sh
npm run build
```

This creates a complete npm package folder for the current computer: `out/darwin-arm64` or `out/linux-x64`.

A Mac can also do the compiling for Linux. This needs Homebrew's LLVM (`brew install llvm`):

```sh
sh scripts/build.sh linux-archive    # on the Mac, creates out/linux-x64.a
```

Copy `out/linux-x64.a`, `scripts`, `licenses`, `LICENSE`, `README.md`, `package.json` and `config.schema.json` to a folder on the Linux computer, and link it there. That step needs only GCC and Node.js:

```sh
sh scripts/build.sh link-linux       # on Linux, creates out/linux-x64
```

Linux builds run on any x64 processor, including those without AVX.

## Test

```sh
npm ci --ignore-scripts
npm run check    # Blood's checks, lint and unit tests
npm run build
npm test         # tests of the built plugin
npm run test:crash   # builds a copy with bugs in it, and checks what is left standing
```

The tests need no API token and send nothing to Control D.

## Limits

- HomeKit waits about 9 seconds for a change. One that Control D answers later can still take effect after the Home app showed an error. The switch shows the real state at the next refresh.
- Blood is an early pre-alpha language, and its makers advise against using it in production.
- HTTPS requests go through Node's built-in `fetch`, not through Blood's own networking.
- Node.js still calls loading native addons with `import()` experimental, and may print a warning about it.

## License

[Apache-2.0](LICENSE). The built plugin contains parts of Blood, under the licenses in [licenses/blood](licenses/blood).
