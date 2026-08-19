# dsh-termore

Standard host-side DSH plugin that connects DeepSeek Harness to terminal
sessions owned by the Termore Electron application. It does not ship Web UI.

Termore and DSH must run on the same machine as the same user. Termore must be
running before the tools are used.

## Install

Install the published package into whichever DSH profile needs the tools:

```sh
dsh plugin --profile <profile> add dsh-termore
```

Install from this monorepo on GitHub:

```sh
dsh plugin --profile <profile> add 'github:JokerNg/termore#path:packages/dsh-termore'
```

For local development from the repository root:

```sh
dsh plugin --profile <profile> add ./packages/dsh-termore
```

The plugin exposes terminal list, active-session, read, send, and interrupt
tools. Sending input and interrupting a session still require approval in the
Termore window.
