# marfa-connector-host

`marfa-connector-host` runs the connectors your Marfa assigns to a machine. It
links the machine to your Marfa once, then runs as a background service: it
asks Marfa which connectors to run, fetches their code, gives each one a key
of its own and starts, restarts, pauses or removes them as you choose in Marfa.
A connector you pause finishes the run under way and then stops itself.

## Install

On Linux, the Node the host carries needs the system libraries
`libatomic.so.1`, `libstdc++.so.6`, `libgcc_s.so.1` and the C library. Minimal
images often lack the first: on Debian and Ubuntu, run
`apt-get install libatomic1`. If a library is missing, the installer names it
and stops before it uses your link. It also stops if the Node or the host it
unpacked fails to start for another reason, or doesn't end within 60 seconds.

A release carries the host. This installs the newest one and links the
machine. Making the one-time link needs a sign-in from the last 15 minutes.
Give the link to the installer within 15 minutes:

```sh
marfa login --fresh-sign-in
marfa hosts add "Studio Mac"
curl -fsSL https://raw.githubusercontent.com/withmarfa/plugins/main/host/install.sh | sh -s -- '<link>'
```

This runs the installer from this repository's default branch. It asks
GitHub for the newest release, or takes the one
`MARFA_CONNECTOR_HOST_VERSION` names, such as `0.0.42`. It downloads that
release's archive for this machine (`darwin-arm64`, `darwin-x64`,
`linux-x64` or `linux-arm64`) and its `attestation.sigstore.json`. It checks
that GitHub's build attestation proves this repository's release workflow
built the archive at that release's tag, and prints so in the words
`marfa plugins install` uses, such as `GitHub's proof holds: the
withmarfa/plugins release workflow built
marfa-connector-host-0.0.44-darwin-arm64.tar.gz at v0.0.44`. Then it unpacks
the archive into a folder of its own beside any older copy, puts it in place,
links `marfa-connector-host` on your `PATH` (`~/.local/bin`) and runs
`marfa-connector-host install '<link>'`.

The check needs one of these tools:

- The [GitHub CLI](https://cli.github.com), version 2.68 or later. It
  doesn't need to be signed in.
- [cosign](https://docs.sigstore.dev/cosign/system_config/installation/),
  version 2.4.0 or later.

If neither can run, the installer installs nothing, doesn't use your link
and names each tool it found, the version it found and why that version
can't make the check. It also refuses a release with no attestation bundle,
such as v0.0.41 and every release before it, and a release whose check
fails.

An app that checks a release's attestation itself can run the installer that
release publishes instead: `install-host.sh`, which is `host/install.sh` at
the release's tag, and which the release's `attestation.sigstore.json`
names, as it names `checksums.txt`. Set `MARFA_CONNECTOR_HOST_VERSION` to
the release and `MARFA_CONNECTOR_HOST_CHECKSUMS_SHA256` to the SHA-256 of
its `checksums.txt`. The installer then needs neither tool: it refuses a
`checksums.txt` with another SHA-256, and an archive whose SHA-256 isn't the
one `checksums.txt` lists, and otherwise installs, or updates with
`--update`, as above, without the line that says GitHub's proof holds, since
it checked no proof itself. It refuses a value that isn't 64 lowercase hexadecimal
digits before it downloads anything.

### Replace a linked host

A machine is linked when the host's folder has a `host.json` that can be read
and a `host.key` that isn't empty. There, `install` changes nothing, doesn't
use the new link, names the host and the Marfa it is linked to, and exits with
code `73`. The installer does the same before it downloads a release, so the
installed release stays as it is, and it prints the command to run again.

To replace the link, add `--replace` after it:

```sh
curl -fsSL https://raw.githubusercontent.com/withmarfa/plugins/main/host/install.sh | sh -s -- '<link>' --replace
```

The host gets a new identity, and every connector's key and code are deleted.
`"updates": false` in `host.json` is kept. To keep the link and only update the
host, see [Update a host in place](#update-a-host-in-place).

A host that your Marfa has removed still counts as linked, and so does one
whose Marfa you have replaced. Use `--replace` to link it again.

### Update a host in place

When `status` or `update` says that GitHub's proof of a newer release
doesn't hold, the host may be too old to know the keys Sigstore signs with
now. Update it with the installer instead of a new link:

```sh
curl -fsSL https://raw.githubusercontent.com/withmarfa/plugins/main/host/install.sh | sh -s -- --update
```

This checks and puts in place the newest release, or the one
`MARFA_CONNECTOR_HOST_VERSION` names, for the host in the host's folder (see
[Files](#files)), as an update does. The host keeps its link, its key,
each connector's key and its service. A running host stops for the new
release, and its service starts it. The installer refuses when no host is
installed in the folder.

On macOS this loads the LaunchAgent `so.marfa.connector-host`; on Linux it
enables the systemd user unit `marfa-connector-host.service` and prints the
`loginctl enable-linger` command that keeps it running while you're logged
out. Those names belong only to the host in the default folder of your
account's own home folder: `~/Library/Application Support/Marfa/Connector Host`
on macOS and `~/.local/share/marfa/connector-host` on Linux. A host in any
other folder, such as one that `MARFA_CONNECTOR_HOST_HOME`, `XDG_DATA_HOME` or
another `HOME` gives it, gets a service of its own: `so.marfa.connector-host.<hash>` or
`marfa-connector-host-<hash>.service`, where `<hash>` is the first 12
hexadecimal digits of the SHA-256 of the folder's real path. So hosts in
different folders never share, replace or remove each other's service. The
service runs `current/bin/marfa-connector-host` in the host's folder, so a
later update does not rewrite the service file. `install` sets up a service only from an
installed release; from any other copy it refuses and names `--no-service`.
With `--no-service`, it installs no service, and you run
`marfa-connector-host run` under your own supervisor. To pass it to the
installer, put it after the link: `... | sh -s -- '<link>' --no-service`. On
Linux, where `systemctl --user` doesn't work, such as in a container,
`install` refuses before it uses the link and names `--no-service`. After `run` installs an
update it exits with code `75`, so have your supervisor restart it on that
code to start the new release.
While a `run` the service doesn't own uses the host's folder, `install`
and `uninstall` refuse with "Stop the running host first"; the service's own
`run` they stop themselves. Either one waits until that `run` has stopped and
its process has exited before it uses the link or removes anything. If it
doesn't stop within 75 seconds, nothing changes: the link stays unused,
`install` starts the service again, and the message says what to run once the
`run` has stopped. If launchd or systemd refuses to stop the service,
`install` and `uninstall` change nothing, exit with code `1` and print the
command that stops it. If the service doesn't load or start once the link is
used, `install` puts the service file and `service.json` back as they were,
or records no service when it had already removed the service it replaced. The
machine is then linked with no service running: install again with a new link
and `--replace`, or run `marfa-connector-host run` under your own supervisor.
Replacing a host's link with `--no-service` removes the service it had.

### Which service a host owns

A host stops, replaces or deletes a service only when both of these hold:

- Its folder's `service.json` names that service, or the host is in the
  default folder and has no `service.json`.
- The service's file names this folder as the one it runs.

The host also reads the service files for the default name and for this
folder's own name. While either one runs this folder and `service.json`
doesn't name it, such as a service that an install from before each host had
its own name left behind, `install` and `uninstall` change nothing, even when
`service.json` records no service. Before it uses the link, `install` also
refuses when launchd already has a job with the service's label, or systemd
knows the unit from another file, and no service file says that job runs this
folder. A service that `service.json` names and whose file is gone is still
this folder's, unless launchd has a job with its label or systemd knows the
unit from another file. On macOS, `install` refuses before it uses the link
when there's no logged-in session, as over SSH, because a LaunchAgent loads
only in one: log in, or install with `--no-service`.

When the host can't tell which service is its own, `install` and `uninstall`
change nothing, exit with code `1` and say why and what to do; `status`
reports the service as unknown and says why. A host outside the default
folder with no `service.json`, or in the default folder with no
`service.json` and no service file, owns no service.

Moving a host's folder isn't supported, because its service still runs the old
path. Uninstall a host before you move it. If you've moved one, move it back
and uninstall it there.

Each refusal names one of these ways out. After it, run the same command
again:

- **`service.json` can't be read, or names a service whose file is gone:**
  delete the folder's `service.json`. When a job still runs with that
  service's label and no host should run as it, stop it as the next item
  says.
- **The folder is a copy of a host that's still there:** delete the copy's
  `service.json`, or delete the copy. The original keeps its service.
- **A service file runs this folder but `service.json` doesn't name it, runs
  a folder that's gone, or doesn't say which folder it runs:** if no host
  should run as that service, stop it and remove its file. Another host, such
  as yours beside a test `HOME`, can hold the same label, so stop the job only
  when it was loaded from that file. The refusal prints the line to run. On
  macOS, it runs `launchctl bootout gui/$(id -u)/<label>` only when
  `launchctl print gui/$(id -u)/<label>` names the file as its `path`, then
  removes `~/Library/LaunchAgents/<label>.plist`. On Linux, it runs
  `systemctl --user disable --now <unit>` only when
  `systemctl --user show --property=FragmentPath --value <unit>` is the file,
  then removes the unit file and runs `systemctl --user daemon-reload`.
- **launchd already has a job with the label:** if no host should run as it,
  run `launchctl bootout gui/$(id -u)/<label>`.
- **systemd knows the unit from another file:** if no host should run as it,
  run `systemctl --user disable --now <unit>`, remove that file, then run
  `systemctl --user daemon-reload`.

## Updates

Once a day the running host asks which release is newest, while it goes on
running your connectors. When a newer one exists, it downloads the release's
`attestation.sigstore.json` and checks it against the Sigstore trusted root
the host carries, so the check itself contacts nothing: the bundle must be
signed by this repository's release workflow at that release's tag, from a
push, on a GitHub-hosted runner, with an entry in Sigstore's transparency log,
and it must name the archive for this machine by its file name and SHA-256.
Only then does the host unpack the archive beside the copy that is running.
It starts the new release's Node and the new host once, with a limit of
60 seconds each, points `current` at the new release and exits. The service
starts the new one. `marfa-connector-host update` does this when you run it.

If the new release can't start on this machine, it's refused: `current` stays,
the host that's running goes on, and `status` says why, with the name of a
missing system library and how to install it. The daily check tries again a day
later. To try again at once, run `marfa-connector-host update`.

A release with no attestation bundle, or one that doesn't hold, is refused.
When a proof doesn't hold, the message names the command that
[updates the host in place](#update-a-host-in-place), for a host too old to
know the keys Sigstore signs with now. When the bundle can't be downloaded,
for example because the machine is offline, the update waits. Either way the
running release stays in place and nothing changes. A failed or stalled
download changes nothing either. When a check doesn't go through, the running
host tries again after an hour, or after a day when the release can't start on
this machine, and `status` says why it didn't (`update_error` in
`status --json`). `marfa-connector-host update` refuses for the same reasons.
Only one update puts a release in place at a time. An update keeps the two
newest copies, the one `current` names and the one a running host uses, and
deletes the others.

Turn the daily check off or on again with:

```sh
marfa-connector-host updates off
marfa-connector-host updates on
```

This writes `"updates"` in `host.json`, which the running host reads before
each check. `update` still works while the check is off.
`MARFA_CONNECTOR_HOST_NO_UPDATE=1` also turns it off, but only for a `run`
you start under your own supervisor: the service does not take it from your
shell.

## The Apple bridge

Apple's plugins, such as `apple-reminders`, reach Apple's apps through the
[Apple bridge](https://github.com/withmarfa/apple-bridge), a program that runs
beside the host on the same Mac. The host can install, update and remove it. The
bridge needs macOS 27 or later. The host doesn't have to be linked.

```sh
marfa-connector-host bridge install  # install the newest bridge, or update to it
marfa-connector-host bridge remove   # turn the bridge off and remove it
```

`bridge install` never turns the bridge on. When the bridge is off, the command
prints the command that turns it on. It installs the bridge in
`~/Library/Application Support/WithMarfa/Apple Bridge`, where an app that
carries the bridge also installs it, so it updates a bridge that an app
installed. An update keeps the bridge's permissions and approvals. A bridge that
is on restarts as the new version, and one that is off stays off.

Before anything of a release runs, the host checks all of these:

- GitHub's proof that the release workflow of withmarfa/apple-bridge built the
  file at that release's tag, as it checks [its own updates](#updates).
- The app's signature, with `codesign`: it must hold, and be the Developer ID
  of WithMarfa's team for `so.marfa.apple-bridge`.
- The app's version, which must be the release's.
- The macOS that the app needs.

The host then runs the app's own `install` command, which swaps the copy,
restarts a bridge that is on, and puts the previous copy back if the new one
doesn't start. The host gives it 4 minutes.

The [daily check](#updates) updates the bridge too, after the host's own update,
and `updates off` turns both off. It runs only while a linked host runs, so
without one, run `bridge install` to update. When the host updates itself, the new release
checks the bridge as it starts. The daily check never installs a bridge where
there is none, and a failure with the bridge doesn't affect the host's own
update or a connector. When the check can't go through, such as when GitHub
doesn't answer, the host tries again after an hour. When the release is refused,
or the bridge put its previous copy back, it tries again after a day.
`status` says why. To try again at once, run
`marfa-connector-host bridge install`.

The host leaves alone a bridge that WithMarfa's team didn't sign, and one newer
than the newest release, and `status` says so.

`bridge remove` runs the bridge's own `uninstall` command, which also asks macOS
to forget the bridge's permissions. The bridge's approvals and settings stay in
its folder.

### Exit codes of `bridge`

| Code | Meaning                                                                                                                                                                                                                               |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | Done. This includes a bridge that was already the newest, or newer, and a `remove` with nothing to remove.                                                                                                                            |
| `1`  | It failed, or there is no release to install yet. The message says why.                                                                                                                                                               |
| `2`  | The command wasn't understood.                                                                                                                                                                                                        |
| `69` | The bridge can't run here: this isn't a Mac, or its macOS is older than the bridge needs. Nothing changed.                                                                                                                            |
| `76` | The new version didn't start, so the previous one is back. The message says whether that one runs.                                                                                                                                    |
| `77` | Refused, and nothing changed: the release's proof, signature or version doesn't check out, the bridge that is installed isn't one that WithMarfa's team signed, or the bridge refused to install over another app's or team's bridge. |

## How often a connector runs

Each connector runs on the interval Marfa gives it: the owner's choice from
`marfa plugins interval <plugin> <minutes>`, or the interval the plugin declares,
which is 15 minutes when it declares none. The host starts the connector with
that interval and checks it at every poll. When it changes, the host stops the
connector the way it stops one for a new version, letting a run under way
finish within 30 seconds, and starts it again at once on the new interval. A
paused connector isn't started for the change; it starts on the new interval
when you resume it.

A Marfa older than v0.0.129 doesn't say how often a connector runs. The host
starts no connector for it, and `status` tells you to update Marfa. The
connector starts at the next poll after Marfa gives an interval.

After the computer sleeps, the host waits until it has been awake for a minute,
then asks Marfa what to run and wakes each running connector to run. A run that
succeeds clears an earlier failure and its longer wait. A connector whose own
run came due during the sleep also runs as soon as the computer wakes, even
briefly.

## Status, logs and uninstall

```sh
marfa-connector-host status          # the host, and each connector it runs and how often
marfa-connector-host logs [<plugin>] # the host's log, or one connector's
marfa-connector-host update          # install a newer release beside this one
marfa-connector-host update --check  # say whether there is one, and change nothing
marfa-connector-host updates off     # turn the daily update check off (or on)
marfa-connector-host bridge install  # install or update the Apple bridge on a Mac
marfa-connector-host uninstall       # removes the service, the command and every file
```

`status` and `uninstall` name the service the host owns (see
[Which service a host owns](#which-service-a-host-owns)). For a host installed
with `--no-service`, or that owns no service, they say that there is none, and
they stop or remove no service. When `MARFA_CONNECTOR_HOST_HOME`
is a link to the host's folder, `uninstall` deletes the folder it links to and
leaves the link.

Uninstall removes the `~/.local/bin/marfa-connector-host` link when it points
at this install. After you uninstall, remove the host from your Marfa with
`marfa hosts remove <host>` so its connectors can run elsewhere.

Uninstall leaves the [Apple bridge](#the-apple-bridge) on the Mac, and prints the
command that removes it. In a terminal, it asks whether to remove the bridge too.
With `--yes` it doesn't ask; add `--bridge` to remove the bridge as well. If the
bridge can't be removed, the host isn't removed either, and the command exits with
a [code of `bridge`](#exit-codes-of-bridge).

### When something fails

`logs` keeps each reason below. While the host runs, `status` also says why it
can't reach Marfa, why a connector is stopped, or why a new version of a running
connector waits. The host waits longer after each failed try. A new version of
the plugin, or a run you ask for, ends the connector's wait once.

- **Something other than Marfa answers at Marfa's address:** the host keeps
  its connectors and every key, asks again after 10 seconds, doubling to
  5 minutes, and says what answered. Only a `401 unauthorized` that carries
  Marfa's `X-Marfa-Contract` header, from the Marfa the host is linked to,
  removes the host. A proxy that asks for its own sign-in, or that removes that
  header, reads as "answered 401, but not as Marfa": let this machine reach
  Marfa without that proxy or sign-in. The host needs the header on every
  answer, so it can't run behind a proxy that removes it.
- **Another Marfa answers at your Marfa's address,** for example because the
  server started on an empty data folder while a disk wasn't mounted: it
  refuses every key, but the host keeps its own and its connectors', and their
  code. A connector that the other Marfa refuses stops, and the host starts
  none. `status` says that another Marfa answers. The host asks again after
  10 seconds, doubling to 5 minutes. Start your Marfa on its own data again,
  and the connectors go on with the keys they had. If the new Marfa is meant to
  be there, as after you restore a backup into a new Marfa, which brings no
  host and no key, add the host there and install again with its link and
  `--replace`.

  The host tells the two apart by the `instance_id` that Marfa gives at `GET /`,
  which it keeps the first time Marfa accepts its key. If its key is refused
  before then, or the address doesn't say which Marfa answers, the host can't
  tell whether it was removed, so it keeps everything and says so in `status`.
  If you did remove it, uninstall it.

- **Your Marfa refuses the host's key:** the host was removed from your Marfa,
  or linked again on another machine. It stops its connectors, deletes their
  keys and code, and exits. Install again with a new link and `--replace`.

  The same happens when your Marfa starts on a copy of its data directory from
  before the host was linked, or with another `MARFA_KEY_SALT`. If that was a
  mistake, make no new link: a key given then is refused once the data or the
  salt is right again. Put that right, then log in to the host's machine again,
  or run `marfa-connector-host run` for a host with no service. The host kept its
  own key, so its connectors start again on new keys.

- **A connector's folder can't be written to or read,** for example because
  the host was once run with `sudo`: that connector doesn't start, and the
  others do. The host checks the folder before it asks Marfa for a key, and
  tries again after 5 seconds, doubling to 5 minutes. When it's the connector's
  code that can't be kept there, as for a connector new to this machine, it
  tries again after a minute, doubling to an hour. To mend it, give the host's
  folder back to your user:
  `sudo chown -R "$(id -un)" "<the host's folder>"`.
- **A connector's code is refused:** its address isn't `https`, answers with a
  refusal such as `404`, or gives code that is too large or doesn't have the
  SHA-256 its plugin names. A version already running keeps running, and
  `status` says why the new one waits. If none is running, Marfa shows a failed
  run with the reason. The host tries again after a minute, doubling to an hour.
- **The host can't check the operating-system sandbox:** the connector isn't
  started, and Marfa shows a failed run with a short reason that names no path
  of this machine. `status` has the full reason. The host tries again after
  5 seconds, doubling to 5 minutes.

  For both of these, the failed run appears only when a later try has failed
  after the host's next check with Marfa. Code that the network keeps from the
  host, or a server's own failure (`5xx`), is in `status` only.

  When nothing has registered with the connector's current key, as for each new
  version, the host registers it to report on. A connector has one registration
  in Marfa, so this keeps its ID, its earlier runs and its webhook endpoints.
  The host gives it the name, the description and the read-only types that the
  version before registered. If it couldn't read them, it gives the last ones it
  read since it started, or else the plugin's name and no description, until the
  connector starts.

- **A connector ends with an error that it didn't report itself,** whether or
  not it registered first, and also when its earlier runs succeeded: Marfa shows
  a failed run that names the version and says how the process ended, with the
  last error the connector logged. What Node or a library writes can name a path
  of this machine, so only `logs` shows it. The failed run appears if the
  connector is still stopped after the host's next check with Marfa. The host
  reports nothing for a connector that it stops, or that stops for a pause.

  If the connector reported a failed run of its own since it last registered,
  and then ends before it registers again, Marfa keeps showing that failed run
  and the host adds none.

  The host reports each reason once for a version until a run succeeds, also
  when the host restarts, and reports it again for another version.

  A failed run leaves `marfa attention` once the connector's latest run
  succeeds. Don't delete the connector's registration to clear it: Marfa deletes
  the connector's runs, its webhook endpoints and their deliveries with it.

- **A folder left by a connector the host no longer runs can't be deleted:**
  the log says so once, and every connector still starts. Delete the folder
  yourself.
- **The host itself fails:** it logs why, stops its connectors and exits with
  code `1`, and its service starts it again.

## Exit codes of `install`

A script or an app that runs `marfa-connector-host install` or the installer can
tell these apart:

| Code | Meaning                                                                                                     |
| ---- | ----------------------------------------------------------------------------------------------------------- |
| `0`  | The machine is linked.                                                                                      |
| `73` | The machine already has a link and `--replace` wasn't given. Nothing changed, and the new link wasn't used. |
| `1`  | Another refusal or a failure. The message says why.                                                         |
| `2`  | The command wasn't understood.                                                                              |

## JSON output

For a script or an app, `status`, `update --check`, `bridge install` and
`bridge remove` take `--json` and print one JSON object.

`marfa-connector-host status --json` exits `0` whether or not the host is
linked or running. It exits `1`, and prints nothing on standard output, if it
can't read the host's files.

| Field           | Value                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `linked`        | Whether this machine is linked to a Marfa.                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `name`, `id`    | The host's name and ID, or `null` when not linked.                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `origin`        | The address of the Marfa it is linked to, or `null`.                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `release`       | The installed release that answers, or `null` for a copy built from source.                                                                                                                                                                                                                                                                                                                                                                                                                |
| `files`         | The host's folder.                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `daily_updates` | Whether `host.json` leaves the daily update check on.                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `service`       | `installed`, the service's `file` or `null`, its `label` (the launchd label or systemd unit) or `null` when the host owns no service, and `unknown`: why the host can't tell which service is its own, or `null`. `null` on a system with no known service.                                                                                                                                                                                                                                |
| `running`       | Whether a `run` is using the folder and has written its status.                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `pid`           | The process ID of that `run`, or `null`.                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `polled_at`     | When the running host last got an answer from Marfa (ISO 8601), or `null`.                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `poll_error`    | Why its latest request to Marfa failed, such as another Marfa answering at its address, or `null`.                                                                                                                                                                                                                                                                                                                                                                                         |
| `degraded`      | `null` while every connector that runs is in the operating-system sandbox, that sandbox keeps this machine closed and hostname lookups work in it. Otherwise `connectors`, the plugins concerned; `sandboxed`, `false` when they run without the sandbox and `true` when the sandbox doesn't keep this machine closed or lookups fail in it; and `reason`, why, or `null` when the running host didn't say. When any connector runs without the sandbox, only those connectors are listed. |
| `update_error`  | Why the latest update check, daily or `marfa-connector-host update`, didn't go through: the release was refused or the update waits. `null` when it went through or none has run.                                                                                                                                                                                                                                                                                                          |
| `bridge`        | The Apple bridge on this Mac, as the next table describes, or `null` when there is none.                                                                                                                                                                                                                                                                                                                                                                                                   |

The fields of `bridge`:

| Field                 | Value                                                                                                                                                                                |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `version`             | The installed version, or `null` when the copy names none.                                                                                                                           |
| `path`                | The installed app.                                                                                                                                                                   |
| `signed_by_withmarfa` | Whether WithMarfa's team signed it. `null` when that couldn't be checked.                                                                                                            |
| `service`             | What the bridge says of its service: `on`, `off`, `turnedOffInLoginItems` or `anotherProgram`. A later bridge can add others. `null` for version 0.0.7 and earlier, which don't say. |
| `running`             | Whether the bridge runs, or `null` when that couldn't be told.                                                                                                                       |
| `newest`              | The newest release when the host last looked, or `null`.                                                                                                                             |
| `update_error`        | Why the latest update of the bridge, daily or `bridge install`, didn't go through, or `null`.                                                                                        |

`marfa-connector-host update --check --json` asks which release is newest,
and installs nothing.

| Field       | Value                                                   |
| ----------- | ------------------------------------------------------- |
| `release`   | The installed release that answers, or `null`.          |
| `newest`    | The newest published release.                           |
| `available` | Whether `update` would install a newer release than it. |

If the check fails, it writes a message to standard error, prints nothing on
standard output and exits `1`.

`marfa-connector-host bridge install --json` prints this once the command has
succeeded:

| Field     | Value                                              |
| --------- | -------------------------------------------------- |
| `release` | The version that is installed now.                 |
| `newest`  | The newest published release.                      |
| `updated` | Whether the command changed the installed version. |

`marfa-connector-host bridge remove --json` prints `removed`: whether there was a
bridge to remove. If either command fails, it writes a message to standard error,
prints nothing on standard output and exits with a
[code of `bridge`](#exit-codes-of-bridge).

## Files

The host keeps its files in `~/Library/Application Support/Marfa/Connector Host/`
on macOS, `$XDG_DATA_HOME/marfa/connector-host/` (by default
`~/.local/share/marfa/connector-host/`) on Linux, or the folder
`MARFA_CONNECTOR_HOST_HOME` names:

- `versions/<version>/`: one installed release. `current` points at the one
  the service runs.
- `versions/.stage-<process>-<random>/`: a release being unpacked, removed
  once it is in place or the update fails.
- `update.lock`: present while an update puts a release in place, so only one
  does.
- `update-error`: why the latest update check didn't go through, mode 600,
  removed once a check goes through.
- `apple-bridge.json`: on a Mac with an Apple bridge, when it was last checked,
  the newest release then, why the latest update didn't go through, and a release
  whose install isn't known to have ended. Mode 600.
- `apple-bridge.lock` and `apple-bridge-stage/`: present while the host installs
  or removes the bridge, so only one command does, and while it checks the
  release it downloaded.
- `host.json`: the Marfa address, the host's name and ID, and `"updates": false`
  when the daily check is off.
- `host.key`: the host's own key, mode 600.
- `instance-id`: the `instance_id` of the Marfa the host is linked to, kept the
  first time that Marfa accepts the host's key. `install` deletes it when it
  links the host.
- `service.json`: the label and file of the service `install` set up, or
  `"none"` after `--no-service`. A copy in another folder doesn't make that folder own
  the service (see [Which service a host owns](#which-service-a-host-owns)).
- `run.lock`: the process ID of the `run` that uses the folder, the boot it
  started in, when it started and the release it runs, so only one does and no
  update deletes that release. A `run` in one container can't see a process in
  another, and takes the lock over. The `run` that held it then stops and exits
  with `0`.
- `status.json`: what `status` prints, mode 600, present only while `run` is
  going.
- `connectors/<plugin>/key`: each connector's key, mode 600.
- `connectors/<plugin>/minted` holds the version the key was minted for and the last reserved launch sequence.
- `connectors/<plugin>/code/<sha256>.mjs`: each connector's code.
- `logs/host.log` and `logs/<plugin>.log`: each capped at 4 MiB, with one
  older file kept.

No key is printed, logged or passed on a command line.

## What it fetches

- `GET /connector-hosts/self` from your Marfa every minute, with the host's
  key: which connectors to run, and how.
- `GET /` from your Marfa, with no key, to learn which Marfa answers: the first
  time it accepts the host's key, and each time it refuses it. The host then
  asks for its connectors once more, since another Marfa can take its place
  between two requests.
- `POST /connector-hosts/self/connectors/<plugin>/key`, to mint a connector's
  key when it has none, after Marfa refused it, or for a new version.
- `PUT /connector-hosts/self/connectors/<plugin>/sandbox`, to report the launch mode with the host's key. For a cached connector key, the host first confirms its ID with `GET /keys/current` using that credential.
- While it holds a connector that exited `4`, `GET /connectors/<id>/settings`
  with that connector's own key, once after each check of what to run, and, for a
  connector that signs in, `POST /connectors/<id>/access-token` (see
  [Exit codes and what the host does](#exit-codes-and-what-the-host-does)).
- On macOS, `GET /connectors/<id>/settings` with a connector's own key, when
  its plugin declares a private-hosts setting, to learn whether that setting
  names this machine (see
  [What a connector can reach on this machine](#what-a-connector-can-reach-on-this-machine)).
- Each connector's code, from the `https` address its plugin names. The host
  stops a download that passes the plugin's stated size and keeps the file
  only when its SHA-256 matches.
- Once a day, unless the check is off, and an hour after a check that didn't
  go through for a reason other than a release that can't start: `https://github.com/withmarfa/plugins/releases/latest`, to learn
  the newest release's version. Only when it is newer, that release's
  `attestation.sigstore.json` and its archive for this machine. The update
  check contacts only GitHub. These requests carry no key and no name of the
  host, your Marfa or its connectors. Turn the check off with
  `marfa-connector-host updates off`.
- Only on a Mac that has an [Apple bridge](#the-apple-bridge) that WithMarfa's
  team signed, in the same daily check and with the same setting:
  `https://github.com/withmarfa/apple-bridge/releases/latest`, and only when it is
  newer, or its install isn't known to have ended, that release's
  `attestation.sigstore.json` and its `marfa-apple-bridge-<version>.zip`. A check
  that can't go through asks again after an hour. `bridge install` makes the same
  requests when you run it, also on a Mac that has no bridge. They go only to GitHub, and carry no key and no name of the
  host, your Marfa, its connectors or the bridge's plugins.
- When a connector ends with an error, or can't be started because its
  code is refused or its sandbox can't be checked, the host uses the connector's
  own key to read its registration and runs (`GET /keys/current`,
  `GET /connectors` and `GET /connectors/<id>/runs`), to register it if nothing
  has (`POST /connectors`) and to report one failed run
  (`POST /connectors/<id>/runs`), so you see the failure in Marfa.
- Before it asks for a key that replaces another, the host uses the old key to
  read what the connector registered (`GET /connectors/<id>`), so that such a
  report keeps it.

## What a connector can do

Each connector runs in a process of its own under Node's permission model. It
reads only its own code file, through Node's file APIs, and it can reach the
network. It can't use SQLite or FFI, write files, start child processes or
workers, or load native add-ons. It gets only `MARFA_API_URL`, `MARFA_API_KEY`,
`PATH`, `HOME`, the locale and time zone, and the `OTEL_*` and `MARFA_OTEL_*`
settings when the host has `OTEL_EXPORTER_OTLP_ENDPOINT` set.

Node doesn't treat its permission model as a boundary. On macOS the host
starts the connector with `sandbox-exec`, and on Linux with `lib/sandbox`.
The connector keeps the same Node flags. It can read its own code and the
public files Node needs to start. Outbound TCP can reach other machines, and
on macOS so can UDP. On Linux the sandbox refuses UDP and other datagrams to
internet addresses, so a connector looks up hostnames over TCP. The connector can't read
your other files or another process's environment. It can't signal another
process, with one exception on macOS: the kernel can still send `SIGIO` or
`SIGURG` for it. macOS ignores both unless the receiving program handles
them, so they can't end a process. The sandbox blocks outside Unix sockets
except those the system's resolver needs.
On Linux, a connector can see whether a file it names exists, and its size and
dates, but not what the file holds.
On Linux, the sandbox also stops a connector from starting another process or
making a namespace, and from listening for or accepting a connection. It can
still start threads. Unless the connector's
private-hosts setting opens this machine to it, `lib/sandbox` stays running
beside the connector and decides each connection the connector opens, so `ps`
shows both processes; the connector ends when `lib/sandbox` does.

### What a connector can reach on this machine

On macOS and Linux, the sandbox lets a connector reach only these ports of
the machine it runs on. An address is on this machine when it's `localhost`, a
loopback address, this machine's hostname or one of its network addresses, or
a name that resolves to one of those, such as its LAN, Tailscale or MagicDNS
name.

- **Your Marfa's port,** when the address the host is linked to is on this
  machine: the port in that address, or 443 for `https` and 80 for `http`
  when the address names none. If the host can't resolve the name when it
  starts a connector, it allows the port anyway, so the connector can still
  reach Marfa. A Marfa on another machine needs no port here.
- **The Apple bridge's port,** on macOS: the port in the bridge's settings file,
  `~/Library/Application Support/WithMarfa/Apple Bridge/bridge.json`, or
  47219 when that file is missing or doesn't name a port from 1024 to 65535.
  Every connector can reach this port; the key the bridge gives each plugin
  is what keeps one connector away from another's data. The host also tells
  this port to each connector whose plugin takes a key from the bridge, so
  the port is set in the bridge alone.
- **The port of a telemetry collector on this machine:** when the host's
  environment sets `OTEL_EXPORTER_OTLP_ENDPOINT`, the port of each endpoint
  a connector sends to, `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` and
  `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` where they're set and
  `OTEL_EXPORTER_OTLP_ENDPOINT` otherwise, if its address is on this
  machine. A collector whose name the host can't resolve gets no port.
- **Port 53 of a nameserver on this machine,** on Linux: each `nameserver` in
  `/etc/resolv.conf` that is on this machine, such as systemd-resolved's
  `127.0.0.53` or Docker's `127.0.0.11`, or `127.0.0.1` when the file names
  no nameserver, as glibc then asks it, so a connector can look up hostnames
  over TCP.

The host works out these ports each time it starts a connector. A connector
that's already running keeps the ports it started with. When the port in the
bridge's settings file changes, the host starts each connector that uses the
bridge again, 5 seconds later, including one that it holds after exit `4`.

A plugin can't add a port. Any other connection to this machine, to
`localhost`, `127.0.0.1`, `::1` or one of the machine's own network
addresses, is refused, even one the connector itself would make, such as an
RSS feed whose address names `127.0.0.1`.

The sandbox knows this machine only by its own addresses, so a connector
can still reach these:

- **Containers and virtual machines on this machine,** such as those that
  OrbStack, Docker or UTM run. The sandbox counts them as other machines, so
  a connector can reach them at their own addresses. A port one of them
  publishes on this machine's own addresses is refused like any other.
- **This Mac's own UDP services, through broadcast and multicast,** on macOS:
  a datagram sent to a broadcast address, such as `255.255.255.255` or your
  network's broadcast address, or to a multicast group, such as
  `224.0.0.251`, `239.255.255.250` or `ff02::1`, reaches the services on this
  Mac that listen for it. On Linux the sandbox refuses these datagrams with
  every other, and TCP can't reach a broadcast or multicast address.
- **Machines on your local network and your tailnet:** the sandbox doesn't
  keep a connector away from them. Only the connector's own checks do: the
  kit's guarded fetch refuses an address that is, or resolves to, a private
  network unless the connector's private-hosts setting names its host.

A connector with a private-hosts setting named for its source, such as
`rss_private_hosts` for RSS or `podcasts_private_hosts` for Podcasts, can
reach all of this machine once that setting names an address on this
machine. A setting that names only other machines, such as `nas.home.arpa`,
leaves this machine closed. The host reads the setting, with the
connector's own key, each time it starts the connector, so a change applies
at the connector's next start. To apply it now, pause the connector, and
resume it once `marfa-connector-host status` on this machine shows it
`paused by the owner`, no longer followed by `finishing the run under way`:

```sh
marfa plugins pause rss
marfa-connector-host status
marfa plugins resume rss
```

If the host can't read the setting, the connector starts with this machine
closed to it, and the host's log says why. The host then reads the setting
again each time it asks Marfa what to run, every 60 seconds, until a read
gets an answer, and starts the connector again if that answer names this
machine. A name in the setting that the host can't resolve, while no other
entry names this machine, counts the same way: the host logs the name once,
looks it up again each time it asks Marfa what to run, and starts the
connector again once the name resolves to this machine. After the host
gives a connector a new key, such as for a new version, it reads the
setting once the connector has registered with that key, and starts the
connector again if the setting names this machine.

On Linux, `lib/sandbox` checks each connection the connector opens to an
internet address. It reads the address once, decides on that copy, and makes
the connection itself, so the connector can't change the address after the
check. For each connection it asks the kernel whether that connection would
reach this machine: an address of one of its network interfaces, an address
in a `local` route, such as one a cloud provider's guest agent adds, or any
address routed out of the loopback device. It also counts `0.0.0.0` and `::`,
the loopback addresses, and their IPv4-mapped and IPv4-compatible forms. A
refused connection fails with `EPERM`, as on macOS.

On Linux, a connector looks up hostnames over TCP, so each nameserver in
`/etc/resolv.conf` must answer over TCP, as RFC 7766 requires. When the first
nameserver doesn't answer a connection within 5 seconds, the lookup moves on
to the next. If lookups fail in the sandbox while they work outside it,
`marfa-connector-host status` says that the host is degraded and names the
nameservers. To fix it, turn on DNS over TCP in your DNS server, or name a
nameserver in `/etc/resolv.conf` that answers over TCP, such as
systemd-resolved's `127.0.0.53`.

On Linux, a connector looks up hostnames with the services that the `hosts`
line in `/etc/nsswitch.conf` names, so it finds the same names as your other
programs. The sandbox allows each service's library and, for `resolve` and
the `mdns` services, the one socket the service uses. That needs a kernel
with Landlock ABI 9 or later. With `myhostname`, a connector can also read
this computer's network addresses and routes. With `mymachines`, a connector
can't look up a container's name, and other names still work. The sandbox
can't start with any other service that's installed.

The host checks that the sandbox works before each start. When this computer
can't run it, the connector runs under the same Node limits, and the host's
log says why. The host checks again after a minute, then waits longer each
time, up to an hour. Once the sandbox works, it stops the connector, as it
does for a new version, and starts it in the sandbox. When the host can't
tell before a start, for example because no port or memory
is free, it doesn't start the connector. It logs why and checks again after
5 seconds, then waits longer each time, up to 5 minutes.

On Linux, a running connector can't read a system file that replaced one its
sandbox was given, such as a new `/etc/resolv.conf` when you change networks.
The host restarts the connector once those files have stayed the same for
five seconds. If they keep being replaced, it waits longer between restarts,
from one minute up to 15, until an hour passes without one. It doesn't restart
a connector for a file that's changed in place, except
`/etc/nsswitch.conf`.

The assigned host reports each start to Marfa. Run `marfa plugins status <plugin>` before registration or `marfa connectors get <id>` after registration. Marfa describes the last start it heard about. For a fallback start it says "At its last reported start, this connector ran without the operating-system sandbox. The host's usual limits still applied." A later sandboxed start clears the warning.

On the machine running the connector, `marfa-connector-host status` reports the current process. When it runs in fallback, it prints the following message.

"This connector is running without the operating-system sandbox, because it could not be started on this machine. It still has the host's usual limits."

While any connector runs without the operating-system sandbox, `status`
also says that the host is degraded, names those connectors and gives the
reason the sandbox couldn't start. `status --json` gives the same in
`degraded`.

The host also checks that the sandbox refuses this machine's ports. If it
doesn't, the host still starts connectors in the sandbox, which keeps your
files and other processes away from them, and `status` says that the host is
degraded, names the connectors and gives the reason. On macOS that can happen
when macOS changes what the profile matches. On Linux it happens where
`lib/sandbox` can't check each connection: where a container's seccomp
profile, Yama's `ptrace_scope` or a security module refuses `pidfd_getfd` or
`process_vm_readv`, or where another seccomp listener is already in place.
Datagrams stay refused there too. To keep this machine closed in a Docker
container, start the container with `--cap-add SYS_PTRACE`, or with a seccomp
profile that is Docker's default plus `pidfd_getfd`, which Docker's default
profile refuses without that capability. Where Yama refuses it,
`ptrace_scope` must be 1 or less.

Inside a container, this machine is the container's own network: its
loopback and its own addresses. A container that shares the host's network,
such as one started with `--network host`, has the machine's own addresses,
so this machine is then the machine itself.

Install only plugins you trust. That's why
installing a plugin with a connector needs the `connectors.manage`
permission.

## How the host works

This section is the reference for maintainers of the host. How an owner uses it is above.

### What it runs and how it supervises

It links a machine to a Marfa with a one-time link, runs as a LaunchAgent (`so.marfa.connector-host`) or a systemd user unit (`marfa-connector-host.service`), each with a hash of the folder's real path added for any folder but the default one under the account's home from the password database (`os.userInfo()`, not `HOME`, and on Linux not `XDG_DATA_HOME`; the same folder is told by device and inode, not by path), asks `GET /connector-hosts/self` every 60 seconds what to run, fetches each connector's code from the `connector.code` its plugin names (https only, cut past `size`, kept only when its SHA-256 matches), mints each connector's key through `POST /connector-hosts/self/connectors/{plugin}/key` once it has written and deleted a file in the connector's folder (a key Marfa will not mint, or that cannot be kept, puts the start off by 5 seconds, doubling to 5 minutes), and supervises one process per connector: started as `<node> --permission --allow-fs-read=<code> --allow-net --disable-warning=ExperimentalWarning --no-experimental-sqlite --no-experimental-ffi --max-old-space-size=512 <code> --every <run_every_minutes>m` (`src/permission-flags.ts`, with the interval `GET /connector-hosts/self` answers for the connector) with only `MARFA_API_URL`, `MARFA_API_KEY`, `PATH`, `HOME`, `TZ`, `LANG`, `LC_*` and, when the host has `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_*` and `MARFA_OTEL_*` in its environment, restarted or held by its exit code (`host/src/supervisor.ts`), woken with `SIGUSR2` for run now, after a sleep and once for a pause, which the connector ends by stopping itself after the run under way (it sends `SIGTERM` only when a connector leaves the host, its version or code changes, its `run_every_minutes` changes (at once, with no back-off, and never for a paused connector, which starts on the new interval once resumed), a file its sandbox was given is replaced, the sandbox can start again, or the host stops), and its key and code deleted when it leaves the host. A `run_every_minutes` that is not an integer from 5 to 1440 starts no connector (a Marfa older than v0.0.129 omits it): the host logs once for each plugin and value that Marfa must be updated to v0.0.129 or later, `status` says the same, and the connector starts when a later poll brings a valid value. On macOS the process is `sandbox-exec` with the profile in `host/src/macos-profile.ts`, and on Linux it is `lib/sandbox`. The macOS profile allows outbound IP to `*:*`, then denies `localhost:*`, then allows `localhost:<port>` for each port `src/this-machine.ts` gives, passed as the parameters `PORT_<n>` once each is checked to be an integer from 1 to 65535. A host is this machine (`isThisMachine`) when it's `localhost`, `os.hostname()`, a loopback, unspecified or `os.networkInterfaces()` address, or a name that `dns.lookup` resolves, within 5 seconds, to one of those; a name that fails or outlasts that is unknown. The ports, worked out at each start: Marfa's (the origin's explicit port, else 443 for `https` and 80 for `http`) unless the origin's host is another machine, so an unknown one keeps it; on macOS the Apple bridge's (`port` in `bridge.json` under the account's home from `os.userInfo()`, else 47219 when the file is missing or unreadable, isn't JSON or names no port from 1024 to 65535); and, when the host's `OTEL_EXPORTER_OTLP_ENDPOINT` is set, the port of the traces and the logs endpoint the kit sends to (`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` and `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT`, each else the general one) whose host is this machine. In a network address `sandbox-exec` takes only `*` or `localhost` as the host, and `localhost` matches every address of this machine (loopback, `0.0.0.0`, IPv4-mapped loopback, its LAN and VPN addresses), so the profile can't name another machine's private range; that stays with the connector's own guarded fetch. The host leaves this machine open (the profile's deny left out, or `--this-machine` for `lib/sandbox`) only when the connector's `settings` declare `<connector.source>_private_hosts`, the poll names a `registration_id` for the key the connector starts on, and `GET /connectors/{registration_id}/settings`, read with that key within 10 seconds, shows that setting `set` with a value that isn't empty and that names this machine, read with the kit's `privateHostSet` (a value it refuses names nothing); it keeps only that answer. A read whose entries include no name of this machine but an unknown name counts as failed, and the host logs each unknown name once for each plugin. A failed read leaves this machine closed, is logged once for each reason, and is tried again once after each later poll until a read answers. When the key was minted after the poll that named the registration, or there is none, the connector starts with this machine closed. Once a poll names a registration for that key, or after a failed read, the host reads the setting and, if it names this machine, stops the connector and starts it again. On Linux, `lib/sandbox <node> <code> [--port <port>]... [--this-machine] -- <argv>` takes the same ports (`src/sandbox-plan.ts`). With `--this-machine` it starts the connector itself, under Landlock and its seccomp filter. Otherwise it forks the connector, which sets `PR_SET_PDEATHSIG` to `SIGKILL` and checks its parent is still there, and stays as its supervisor (`host/sandbox/src/supervise.rs`): it passes `SIGHUP`, `SIGINT`, `SIGQUIT`, `SIGUSR1`, `SIGUSR2` and `SIGTERM` on and ends with the connector's exit code or signal. Before the connector applies its rules, the supervisor checks that it can open the child with `pidfd_open`, take one of its descriptors with `pidfd_getfd` and read its memory with `process_vm_readv`; the connector then installs its filter with `connect` and `bind` sent to the supervisor through seccomp user notification (`SECCOMP_FILTER_FLAG_NEW_LISTENER`) and hands it the listener over a socket pair before `exec`. Each `connect` and `bind` is answered on a thread of its own: the supervisor takes the socket with `pidfd_getfd`, reads its family with `SO_DOMAIN`, copies the address (at most 128 bytes), checks `SECCOMP_IOCTL_NOTIF_ID_VALID`, decides on its copy and makes the call on the socket itself, answering with that result. `bind` binds only a netlink socket, which the filter allows only as route netlink, and is `EPERM` for any other. For `connect`, an internet socket that isn't TCP gets `EPERM`; an internet address on this machine gets `EPERM` unless its port is one given, or it is port 53 of a `nameserver` in `/etc/resolv.conf` (`127.0.0.1` when the file names none, as glibc 2.36 does); a Unix socket is connected only at one of the resolver's paths the connector's Landlock rules allow, `EPERM` for an abstract one and `EACCES` for any other; a route netlink socket is connected as asked. A blocking connect to a nameserver's address waits at most 5 seconds, glibc's default `timeout`, since glibc's TCP path sets none: the supervisor connects with `O_NONBLOCK` set on the shared file and put back after, and on the deadline disconnects the socket (`AF_UNSPEC`) and answers `ETIMEDOUT`, so glibc asks the next nameserver. This machine is `0.0.0.0`, `::`, the loopback addresses, their IPv4-mapped and IPv4-compatible forms, and any address for which an `RTM_GETROUTE`, asked at each decision with what the kernel's `connect` routes by, answers `RTN_LOCAL` or an output device that is the loopback (index 1). The query carries the socket's bound device (or a link-local address's scope) as `RTA_OIF`, its `SO_MARK` as `RTA_MARK`, its `IP_TOS` as `rtm_tos` (for IPv6, its `IPV6_TCLASS`, with the class and flow label of the address when `IPV6_FLOWINFO_SEND` is set), its bound address and port as `RTA_SRC` and `RTA_SPORT`, TCP and the port. For an IPv4 socket with no bound address, the supervisor asks again from the source address the first answer names (`RTA_PREFSRC`), as `connect` does, and either answer counts. A query that fails refuses the connection, and so does `SO_DONTROUTE` on an IPv4 connection, since `connect` then looks up link routes only. Where `pidfd_open`, `pidfd_getfd` or `process_vm_readv` is refused with `ENOSYS`, `EPERM` or `EACCES`, or the listener fails with `EBUSY` or `EINVAL`, the connector installs the same filter with `connect` and `bind` allowed, and the supervisor prints `sandbox: this machine stays open: <reason>` to standard error, which the probe takes as its reason; the reason for a refused call names a container's seccomp profile, Yama's `ptrace_scope` and a security module, and Docker's `--cap-add SYS_PTRACE` or a profile adding `pidfd_getfd`. Any other error from those calls kills the child and exits `1`, so the start fails and the host checks again. The filter allows an `AF_INET` or `AF_INET6` socket only as `SOCK_STREAM` (masking `SOCK_NONBLOCK` and `SOCK_CLOEXEC`) with protocol 0 or `IPPROTO_TCP`, refuses `MSG_FASTOPEN` on `sendto`, `sendmsg` and `sendmmsg` and `PR_SET_PDEATHSIG`, and leaves `listen`, `accept`, `accept4` and `io_uring_setup` refused, with `--this-machine` too; the launcher appends `use-vc` to the connector's `RES_OPTIONS`, so glibc asks nameservers over TCP. The host records the executable it spawned as `launch`. Both modes keep the Node flags. The host probes the sandbox for each start (`src/sandbox.ts`, one probe shared by starts at the same time, no answer kept), passes that answer to that start, and logs why it is not `on` once for each change; an exit never decides it. The probe starts its program with the profile connectors get, with the same ports, and requires that a connection to a listener on another port of `127.0.0.1` (and of `::1`, where the machine has it) is refused while the unsandboxed control connects; it then reaches a listener of its own through that profile with the listener's port added. It also looks up a random name under `.invalid.` both ways, each within 12 seconds: when that gets an answer outside (found, or `ENOTFOUND`) and none inside, the answer stays `on`, with a reason that on Linux names the nameservers in `/etc/resolv.conf`. The answer is `off` only for `SandboxUnavailable` (`src/sandbox-plan.ts`), which names what no connector can cause: no launcher or one that cannot run, the launcher's exit `69` (it decides by the kernel's error), `sandbox-exec` refused or its profile not understood, or something the sandbox must refuse left open. A port of this machine left open is the exception: the answer stays `on` with that reason, so connectors keep the rest of the sandbox, and each one started on it carries the reason into `status`. Any other failure, a timeout or a lack of ports, memory, processes or descriptors included, is `unknown`: the connector is not started, and the host checks again after 5 seconds, doubling to 5 minutes. Code that cannot be the plugin's (`CodeRefused` in `src/code.ts`; a network fault, `408`, `425`, `429` and `5xx` are `CodeUnavailable`) and `unknown` are reported as a failed run (`reportNotStarted`) at the first failure after a poll later than the first one, on the connector's key, minted when it holds none. A process that ended with an error is reported the same way (`reportPending`), unless its connector reported a run after the registration's `updated_at`, which each start moves. The host tells its own runs by their fixed `summary` (`reportedByHost` in `src/marfa.ts`), and an error already among the runs since the last success isn't told again. Registering takes the source's one registration over from the last key and replaces what it says, and Marfa shows it only to the key it is under. So before a mint replaces a key, the host reads the registration with that key and keeps its name, description and `read_only_types` in memory, to register with if the next start fails; a read that fails doesn't hold the mint back. While a connector runs with `off`, the host checks again after a minute, doubling to an hour until a start is `on`, and once the answer is `on` stops it with `SIGTERM` and starts it again. A Landlock rule holds a file, not its path, so on Linux the host takes the identity (device, inode and birth time, since a file system reuses inode numbers) of each path `lib/sandbox --inputs <node>` prints before the probe (`src/inputs.ts`), and restarts a sandboxed connector once one is replaced and they have then stayed the same for 5 seconds. A write in place counts only for `/etc/nsswitch.conf`, which the rules are made from. At least a minute passes between these restarts, doubling to 15 minutes, until an hour passes without one. The launcher allows the libraries of each service on the `hosts:` line of `/etc/nsswitch.conf` and the one Unix socket `resolve` or an `mdns` service uses (Landlock ABI 9), and allows route netlink sockets for `myhostname`; keeps the fence with `mymachines` and lets only the names of registered machines fail; it refuses to start for an installed service it does not know. Its filter lets `clone` start only a thread, with no namespace flag, and answers `clone3` with `ENOSYS`, so glibc uses `clone`. It is a static musl binary (`host/sandbox/.cargo/config.toml`). The host durably reserves a sequence before each launch and reports that sequence and mode with the current connector key ID to `PUT /connector-hosts/self/connectors/{plugin}/sandbox`. `marfa-connector-host status` prints "This connector is running without the operating-system sandbox, because it could not be started on this machine. It still has the host's usual limits." and still says the connector is running; while any connector runs so, or runs on an `on` answer that left this machine open or found lookups failing, `status` reads as degraded, with the probe's reason, and `status --json` gives `degraded`. The owner reads this report as `host_sandbox`, independently of connector state and problems. To notice a sleep, the host reads the wall clock every 5 seconds on a timer of its own: more than 30 seconds since the last reading means the process didn't run. Once readings have come on time for a minute, it polls and wakes each connector. A wall clock set forward by more than that looks the same. `src/supervisor.ts` holds the loop and its waits, `src/code.ts` the fetch, `src/child.ts` the command line and environment, `src/service.ts` the service files and `src/commands.ts` the commands. Under the permission model Node never delivers `SIGUSR1` to a listener, so the wake signal is `SIGUSR2`. The service runs `<home>/current/bin/marfa-connector-host`, a shell script that starts the Node beside it (`../lib/node ../lib/host.mjs`) with no extra flags, and `run` listens for `SIGUSR1` itself, because `SIGUSR1` from any process of the same user opens a Node process's inspector. An update points `current` at `versions/<version>/` and `run` exits `75`, which the service restarts on; a clean stop stays `0`. `marfa-connector-host update` installs a newer release the same way (`update --check` only says whether there is one; it and `status` take `--json`, which apps read, with the fields `host/README.md` lists), and `run` checks once a day, off its loop and one check at a time, unless `host.json` holds `"updates": false` (`marfa-connector-host updates on|off` writes it) or a `run` the owner supervises has `MARFA_CONNECTOR_HOST_NO_UPDATE=1`; the service does not take that variable from a shell. Every fetch has a deadline (30 seconds to the first byte, 60 seconds in all, 10 minutes for the archive) and stops when the host stops. Before it places a release, an update runs `install.sh --check-start <folder>` from the running release's own archive on the unpacked copy (`src/start-check.ts`): the same check the installer makes, and that the release makes on macOS before it publishes, which runs `lib/node --version` and `bin/marfa-connector-host --help` for at most 60 seconds each and exits `3` with the reason when either fails. A release refused there is tried again by the daily check after a day. Any other check that fails is tried again after an hour while `run` keeps running (`retryMs` in `src/update.ts`). Its reason is kept in `update-error` until one goes through. The repository it updates from, and GitHub's numbers for that repository and its owner, are written into the bundle at build time from `scripts/release/repository.ts` (the numbers from `GITHUB_REPOSITORY_ID` and `GITHUB_REPOSITORY_OWNER_ID` in the release run), so a fork's release updates from the fork, and a copy built outside a release cannot update. `install.sh`, served from the default branch and published with each release as `install-host.sh`, names its repository in its `REPOSITORY` line, and a release refuses to publish until that line names the repository it is for, in both, so a fork changes it first. Before it downloads the archive, an update fetches the release's `attestation.sigstore.json` (cut past 1 MiB, with the same deadlines) and verifies it with `@sigstore/verify` (`src/proof.ts`) against Sigstore's production trusted root as the pinned `@sigstore/tuf` ships it in its TUF seeds, read at build time, so a newer `@sigstore/tuf` brings a newer root and a check sends nothing. Every claim must be present and exact: the certificate's identity, build signer URI and build config URI are `https://github.com/<repository>/.github/workflows/release.yml@refs/tags/v<version>`, the issuer `https://token.actions.githubusercontent.com`, the source repository URI, repository ID and owner ID the ones built in, the source ref `refs/tags/v<version>`, the trigger `push` and the runner `github-hosted`; every transparency log entry carries an inclusion proof; the DSSE statement is `https://in-toto.io/Statement/v1` with predicate `https://slsa.dev/provenance/v1`; and the statement names the archive by its file name and the SHA-256 downloaded. A 404 for the bundle or a check that fails refuses the release, and a refusal because the check fails names `install.sh --update`; a bundle that can't be fetched makes the update wait. `marfa-connector-host check-proof <version> <bundle> <file>...`, left out of the usage, runs the same check on files; the release runs it before it publishes (`scripts/README.md`). Each stager (the daily check, `update`, `install.sh`) unpacks into its own `versions/.stage-<pid>-*` folder; placing a release (`src/update.ts`, and `marfa-connector-host activate <version>`, which `install.sh` runs from the staged copy) holds `update.lock`, taken like `run.lock`, sets an existing copy of that version aside and puts it back if anything after fails, and switches `current` by renaming a new link over it. Every step that changes the tree at `versions/<version>` or at a copy set aside is one rename, and nothing is deleted under either name: a copy to delete (a failed copy, a copy set aside that is no longer needed, a pruned release) is first renamed to a name of its own, `.discard-<random>`, so a stop at any point leaves a whole copy there or none. The next placement puts back a copy set aside when none is there, deletes it when one is, and deletes any copy to discard. Pruning removes only finished version folders and keeps the two newest, the one `current` names and the one a live `run` holds `run.lock` for. It also holds `node.json`, the Node 26 release the host carries: its version and, for `darwin-arm64`, `darwin-x64`, `linux-arm64` and `linux-x64`, the archive's file name and SHA-256, copied from that release's `SHASUMS256.txt` after its signature was checked against the Node.js release keys. Nothing else names the version: CI and the release read it from here.

### Keys, locks and stopping

The connector host keeps its own key in `host.key` and each connector's key in `connectors/<plugin>/key`, mode 600, in its folder (macOS `~/Library/Application Support/Marfa/Connector Host/`, Linux `$XDG_DATA_HOME/marfa/connector-host/`, or `MARFA_CONNECTOR_HOST_HOME`; an installed release is `versions/<version>/` and `current` names the one in use); it passes a connector's key only in that connector's `MARFA_API_KEY`, never on a command line or in `status`, and deletes the connectors' keys when the Marfa it is linked to refuses its own (a `401 unauthorized` with `X-Marfa-Contract`; `src/marfa.ts` takes any answer without that header for no answer of Marfa's), when `install` links it again and when a connector leaves it. `install` refuses a folder that holds a link (`linkedHost` in `src/commands.ts`), unless `--replace` is given, before it stops the service and again once it holds the lock; `install.sh` reads `host.json` and `host.key` to make the same refusal before it downloads a release. `self` in `src/marfa.ts` alone decides whose refusal it is: it reads `instance_id` at `GET /` between two refusals, and answers `unlinked` only when that is the ID in `instance-id`. Any other refusal is a `stranger`'s: the poll counts as failed, and `src/supervisor.ts` then starts, mints and deletes nothing. Once a poll is accepted, it forgets what each connector's exit `3` meant, so each starts on the key it had. A refused mint deletes nothing and polls at once. The ID is kept only when `GET /` gives it between two polls that accept the key. One `run` uses a folder at a time: `run.lock` holds its process ID, the release it runs and the boot it started in (the boot ID on Linux, `kern.bootsessionuuid` on macOS, which no step of the wall clock moves, and the boot time only as a fallback elsewhere) and when its process started (field 22 of `/proc/<pid>/stat` on Linux, `ps -o lstart=` on macOS), linked into place whole, and a lock whose process is gone, whose process ID another program now has or which another boot wrote is taken over. Hosts in two containers that share the folder can't see each other's process, so the second takes the lock over: at each step `run` looks whether the lock is still its own, and if another holds it, stops its connectors and exits `0`, which its service doesn't restart. `install` and `uninstall` refuse with "Stop the running host first" while a `run` the service would not stop uses the folder. They stop the service's own `run` first (changing nothing if the service manager refuses) and wait, on the monotonic clock, until they hold the lock themselves and that `run`'s process has exited: only then does `install` redeem the link (which ends the old host key and gives the new one only in its answer) and `uninstall` remove the service's file and the folder. If the wait runs out, nothing changes and the message names the command to run. The LaunchAgent (`ExitTimeOut`) and the unit (`KillMode=mixed`, `TimeoutStopSec`) give `run` 70 seconds to stop, so a poll under way ends first, within the one 30-second deadline all its requests share, and `run` then stops its connectors itself within their 30-second grace.

A host acts on a service only by the rule in [Which service a host owns](#which-service-a-host-owns) (`ownedService` in `src/service.ts`), because a label is global to the user's launchd domain or systemd manager and `service.json` moves with a copied, restored or renamed folder, so neither alone proves a service is this folder's. The service file is the host's own: every one names the folder's real path in `MARFA_CONNECTOR_HOST_HOME`, and one written before that names it only in the program it starts, which the host reads instead. Folders are compared by device and inode. The one service acted on with no file to read is a recorded one whose label is this folder's own, whose file is gone, and only while launchd has no job of that label (the exit status of `launchctl print`) and systemd's `FragmentPath` for it names no other file. `launchctl print` is never parsed to decide ownership; the line a refusal prints for a person compares its `path` with the file before it runs `bootout`. `ownedService` also reads the files of the default label and of this folder's hashed label, and refuses while either runs this folder and is not the service it owns, so nothing is deleted or loaded beside a service file that still runs the folder. `install` writes a service file only where none is or where the service this folder owns is (`claimRefusal`). Before it redeems the link, it refuses when the label is loaded (the exit status of `launchctl print`, never its output) or systemd's `FragmentPath` for the unit is another file, unless the service is the one this folder owns, by label, so a reinstall under another `HOME` or `XDG_CONFIG_HOME` is not refused. `launchctl print` exit 112, no `gui` domain, refuses before the link is used. It runs no `bootout` before `bootstrap`. When `bootstrap` (or `daemon-reload`, `enable` or `restart`) fails, it puts back the service file and `service.json` as they were (`{"service":"none"}` when it had removed the service it replaced), so a retry is judged as the first attempt was and stops nothing. `launchctl bootout` exit 112, a `gui` domain with no login session, counts as not loaded. Every refusal names a way out the owner can take without the host.

### Exit codes and what the host does

The kit's README ([Exit codes](../kit/README.md#exit-codes)) says what each code means and what mends it. The connector host acts on them: it starts a connector again after `1`, waiting 5 seconds and doubling to 5 minutes (the wait resets after 10 minutes running); a connector it did not stop exits `0` only when its run start read a pause, so the host starts it again, with no wait, at the first look that shows it not paused, and never sooner, since a connector started again would register and exit before its run; holds one that exited `2` until its version, fingerprint or code changes, mints a new key once after `3` and then holds until its version, fingerprint or key changes or the owner asks for a run, which tries the same key, unless Marfa refused it, and then a new one, and holds one that exited `4` until its settings, secrets or sign-in change, the owner asks for a run or the version changes, or, for one told the Apple bridge's port, the bridge's settings name another, trying again every 30 minutes. Another version or other code ends any wait of the connector's and starts its count again, each run the owner asks for ends a wait once, and a connector that starts after put-offs starts its count of crashes at none.

To see a change, the host reads the settings of a connector held after `4` with
the connector's own key: once after the check that follows the exit, and once
after each later check, which is every minute. It starts the connector when what
it reads differs from the first read. If a run that it started for a change
exits `4` within 10 minutes, the host compares with what it read before that run
instead, so a change saved in the meantime starts the connector at the first
read. It keeps only a SHA-256 of each setting's name, value and whether it is set
and readable, in memory, and writes it nowhere. A read that fails changes
nothing. The host reads nothing while the connector is paused.

Signing in again can leave the settings as they were, so for a connector that
signs in the host also asks Marfa for its access token once. Where Marfa answers
that the owner has to sign in or set the client, the host asks again after each
check, and starts the connector when the answer changes. It keeps no token, and
once Marfa gives one, it doesn't ask again.

Some changes don't show, and wait for the owner to ask for a run or for the next
try in 30 minutes:

- A change made after the connector read its settings at the start of its last
  run, and before the host's first read after the exit. A changed setting still
  shows if the host started that run because it saw a change, the run exited
  within 10 minutes, and the owner didn't ask for a run in the meantime.
- A new sign-in while Marfa still gave a token, such as signing in with another
  account after the connector refused the first one.
