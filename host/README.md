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
and stops before it uses your link.

A release carries the host. This installs the newest one and links the
machine. Make a one-time link in your Marfa, then give it to the installer
within 15 minutes:

```sh
marfa hosts add "Studio Mac"
curl -fsSL https://github.com/withmarfa/plugins/releases/latest/download/install-host.sh | sh -s -- '<link>'
```

The script downloads that same release's archive for this machine
(`darwin-arm64`, `darwin-x64`, `linux-x64` or `linux-arm64`), checks its
SHA-256, unpacks it into a folder of its own beside any older copy, puts it
in place and links `marfa-connector-host`
on your `PATH` (`~/.local/bin`). It then runs
`marfa-connector-host install '<link>'`.

On macOS this loads the LaunchAgent `so.marfa.connector-host`; on Linux it
enables the systemd user unit `marfa-connector-host.service` and prints the
`loginctl enable-linger` command that keeps it running while you're logged
out. The service runs `current/bin/marfa-connector-host`, so a later update
does not rewrite the service file. `install` sets up a service only from an
installed release; from any other copy it refuses and names `--no-service`.
With `--no-service`, it installs no service, and you run
`marfa-connector-host run` under your own supervisor. To pass it to the
installer, put it after the link: `... | sh -s -- '<link>' --no-service`. On
Linux, where `systemctl --user` doesn't work, such as in a container,
`install` refuses before it uses the link and names `--no-service`. After `run` installs an
update it exits with code `75`, so have your supervisor restart it on that
code to start the new release.
The service's name is fixed, so one user runs one host as a service. A host
acts only on its own service: a job that launchd or systemd shows running its
own folder's `current/bin/marfa-connector-host`, loaded from its own service
file. The service file alone never makes a job the host's own, and a job whose
program the service manager doesn't show is never the host's own. When
another service holds the name, `install` refuses before it uses the link and
names `--no-service`. That service can be another host's, loaded or with its
file in place, this host's, loaded from a service file under another home, or
one whose program the service manager doesn't show.
Installing again with a new link replaces the host's identity and deletes
every connector's key and code. `"updates": false` in `host.json` is kept.
While a `run` the service doesn't own uses the host's folder, `install`
and `uninstall` refuse with "Stop the running host first"; the service's own
`run` they stop themselves. Either one says it's stopping the service, then
waits for that `run` to stop before it uses the link or removes anything,
which can take up to 70 seconds while the host stops its connectors. On
macOS, `launchctl bootout` returns before the process exits, so they wait
until launchd no longer lists the job. If it hasn't stopped within 75
seconds, nothing changes: the link stays unused, the service is started
again if it was running, and the message says what to run once the `run` has
stopped. If `launchctl bootout` failed and the job is still loaded, the
service is left as it is and the message names the `launchctl bootout`
command to run.

## Updates

Once a day the running host asks which release is newest, while it goes on
running your connectors. When a newer one exists, it checks that release's
archive, unpacks it beside the copy that is running, points `current` at it
and exits. The service starts the new one. `marfa-connector-host update` does
this when you run it.

A failed or stalled download, or a checksum that does not match, changes
nothing. Only one update puts a release in place at a time. An update keeps
the two newest copies, the one `current` names and the one a running host
uses, and deletes the others.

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

## Status, logs and uninstall

```sh
marfa-connector-host status          # the host, and each connector it runs and how often
marfa-connector-host logs [<plugin>] # the host's log, or one connector's
marfa-connector-host update          # install a newer release beside this one
marfa-connector-host update --check  # say whether there is one, and change nothing
marfa-connector-host updates off     # turn the daily update check off (or on)
marfa-connector-host uninstall       # removes the service, the command and every file
```

Uninstall removes the `~/.local/bin/marfa-connector-host` link when it points
at this install. It stops and removes only this host's own service. After it
unloads that service, it asks launchd or systemd again, and if the service is
still loaded it fails, names the service and the command to run, and removes
nothing more. It does this even when the host's folder, the command and the
service file are already gone.

Another service under the same name stays loaded, and its file stays in
place. `uninstall` says so in one line. That happens when the host you remove
was installed with `--no-service` or keeps its files in another folder. The
same holds for this host's service when it was loaded from a service file
under another home: to remove it, run `uninstall` with the `HOME` it was
installed under. When the service manager doesn't show the service's program,
the line also gives the command that unloads it, for you to run if it is
yours.

Uninstall removes nothing while the host's folder is in use, and its message
names what uses it:

- A loaded service, under the host's name, runs a program from the folder, or
  doesn't show its program.
- An update is unpacking a release into the folder or putting one in place.
- Another process names the folder on its command line, such as a connector
  that runs from it or a command that reads one of its files.

Uninstall holds the update lock until the folder is gone, so no update puts a
release in place while it deletes. If it stopped the host's own service before
it found the folder in use, it starts the service again only when the service
was running. A service you had stopped stays stopped; on macOS it's left
unloaded, and launchd loads it again when you next log in.

If the folder can't be deleted completely, uninstall says what it removed,
what is left in the folder, and the command that finishes the job.

After you uninstall, remove the host from your Marfa with
`marfa hosts remove <host>` so its connectors can run elsewhere.

## JSON output

For a script or an app, `status` and `update --check` take `--json` and print
one JSON object.

`marfa-connector-host status --json` exits `0` whether or not the host is
linked or running. It exits `1`, and prints nothing on standard output, if it
can't read the host's files.

| Field           | Value                                                                                                     |
| --------------- | --------------------------------------------------------------------------------------------------------- |
| `linked`        | Whether this machine is linked to a Marfa.                                                                |
| `name`, `id`    | The host's name and ID, or `null` when not linked.                                                        |
| `origin`        | The address of the Marfa it is linked to, or `null`.                                                      |
| `release`       | The installed release that answers, or `null` for a copy built from source.                               |
| `files`         | The host's folder.                                                                                        |
| `daily_updates` | Whether `host.json` leaves the daily update check on.                                                     |
| `service`       | This host's own service: `installed`, and its `file` or `null`. `null` on a system with no known service. |
| `running`       | Whether a `run` is using the folder and has written its status.                                           |
| `pid`           | The process ID of that `run`, or `null`.                                                                  |
| `polled_at`     | When the running host last got an answer from Marfa (ISO 8601), or `null`.                                |
| `poll_error`    | Why its latest request to Marfa failed, or `null`.                                                        |

`service.installed` is `true` when launchd or systemd shows this host's own
service loaded, or when this host's service file is in place and nothing is
loaded under the service's name.

`marfa-connector-host update --check --json` asks which release is newest,
and installs nothing.

| Field       | Value                                                   |
| ----------- | ------------------------------------------------------- |
| `release`   | The installed release that answers, or `null`.          |
| `newest`    | The newest published release.                           |
| `available` | Whether `update` would install a newer release than it. |

If the check fails, it writes a message to standard error, prints nothing on
standard output and exits `1`.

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
- `host.json`: the Marfa address, the host's name and ID, and `"updates": false`
  when the daily check is off.
- `host.key`: the host's own key, mode 600.
- `run.lock`: the process ID of the `run` that uses the folder, the boot it
  started in and the release it runs, so only one does and no update deletes
  that release.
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
- `POST /connector-hosts/self/connectors/<plugin>/key`, to mint a connector's
  key when it has none, after Marfa refused it, or for a new version.
- `PUT /connector-hosts/self/connectors/<plugin>/sandbox`, to report the launch mode with the host's key. For a cached connector key, the host first confirms its ID with `GET /keys/current` using that credential.
- Each connector's code, from the `https` address its plugin names. The host
  stops a download that passes the plugin's stated size and keeps the file
  only when its SHA-256 matches.
- Once a day, unless the check is off: `https://github.com/withmarfa/plugins/releases/latest`,
  to learn the newest release's version, and, only when it is newer, that
  release's archive for this machine and its `checksums.txt`. These requests
  carry no key and no name of the host, your Marfa or its connectors. Turn the
  check off with `marfa-connector-host updates off`.
- When a connector fails before it registers, the host registers it with the
  connector's own key and reports one failed run, so you see the failure in
  Marfa.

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
public files Node needs to start. Outbound TCP and UDP can reach any
address, including services on the same machine. The connector can't read
your other files or another process's environment. It can't signal another
process, with one exception on macOS: the kernel can still send `SIGIO` or
`SIGURG` for it. macOS ignores both unless the receiving program handles
them, so they can't end a process. The sandbox blocks outside Unix sockets
except those the system's resolver needs.
On Linux, the sandbox also stops a connector from starting another process or
making a namespace. It can still start threads.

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

Install only plugins you trust. That's why
installing a plugin with a connector needs the `connectors.manage`
permission.
