# dsh-termore

Connects DeepSeek Harness to terminal sessions owned by the Termore Electron
application. Termore must be running before the tools are used.

```sh
dsh plugin --profile web add dsh-termore
```

The plugin exposes terminal list, active-session, read, send, and interrupt
tools. Sending input and interrupting a session still require approval in the
Termore window.
