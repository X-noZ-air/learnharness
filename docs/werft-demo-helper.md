# Demo browser helper on the Werft

Demos run model-written JavaScript, so LearnHarness tests each demo in a browser before delivery. Figures and PDFs never need one: they render natively. A server on plain Node, like the Werft standalone, has no Electron process to act as the browser, so the standalone ships Electron's runtime in `node_modules/electron` and starts it as a hidden, headless helper. The helper keeps Chromium's process sandbox on, and nothing in the product turns it off.

## Why the host needs a profile

Ubuntu 24.04 sets `kernel.apparmor_restrict_unprivileged_userns=1`. An unprivileged program may create the user namespaces that Chromium's sandbox relies on only if an AppArmor profile names it and allows `userns`. Google Chrome ships such a profile at `/etc/apparmor.d/chrome`. The bundled Electron binary has none, and its `chrome-sandbox` helper is not setuid root. Without a profile the helper aborts at startup with `The SUID sandbox helper binary was found, but is not configured correctly` in the server journal.

## Profile

The profile is attached to the one bundled Electron binary and grants one thing, `userns`. It restricts nothing else (`flags=(unconfined)`), exactly like the `chrome` profile. Save it as `/etc/apparmor.d/learnharness-electron`:

```
abi <abi/4.0>,
include <tunables/global>

profile learnharness-electron /home/janko/.local/share/learnharness/releases/*/node_modules/electron/dist/electron flags=(unconfined) {
  userns,

  include if exists <local/learnharness-electron>
}
```

AppArmor matches the resolved path of the binary. If releases resolve under `/data/learnharness/releases`, use `/data/learnharness/releases/*/node_modules/electron/dist/electron` as the profile attachment path.

## Install (once per host, as root)

```sh
sudo install -m 0644 learnharness-electron /etc/apparmor.d/learnharness-electron
sudo apparmor_parser -r /etc/apparmor.d/learnharness-electron
sudo aa-status | grep learnharness-electron
```

The profile is loaded at boot with the others. It needs no restart of `werft-learnharness`, and it covers every future release under the same path.

## Before switching releases

On the Werft, run this from the root of the newly unpacked, verified release:

```sh
ldd ./node_modules/electron/dist/electron
```

If the command fails or lists any library as `not found`, resolve the missing host dependencies and rerun the check before switching.

## Check

After rollout, create a demo in a session. If verification fails, run `journalctl --user -u werft-learnharness -n 100` and look for `Browser helper startup failed`. The journal records the startup error and, when available, the exit code or signal and the end of stderr. The demo displays a generic verification failure.

To remove the permission, run `sudo apparmor_parser -R /etc/apparmor.d/learnharness-electron` and delete the file. Figures keep working. Demo startup failures appear in the server journal.

## Release size

The runtime adds about 280 MB to each standalone release. Old releases under `releases/` follow the existing cleanup rule. The directory may live on a larger disk if the profile path above matches.
