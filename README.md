# RAM Guard

A memory indicator for the GNOME top bar, and a guard that reacts to memory
pressure before the desktop stops responding.

GNOME Shell 48–51. Wayland and X11.

*Also available in [Russian](README.ru.md).*

---

## Why this exists

A machine with 16 GB of RAM and zram as its only swap would lock up solid when
memory filled — a browser with forty-odd processes was enough — and only a
reboot brought it back. The browser was not the problem. This was:

```
vm.swappiness = 10        # a value tuned for swap on a disk
```

With swap on a disk, a low swappiness is right: writing a page out is
expensive, so the kernel should drop file cache instead. With swap in zram,
that reasoning inverts. Compressing a page costs microseconds, while dropping
cache means re-reading the binary from an encrypted disk moments later. The
kernel was choosing the expensive option every time: zram sat nearly empty, the
disk thrashed, and the cursor stopped moving.

`systemd-oomd` was running, but at its defaults it intervenes once pressure has
already been sustained — after the desktop is gone, not before.

Two things came out of that. One is the [system
configuration](#the-system-side), which is what actually prevents the freeze.
The other is this extension, which makes the state visible early enough to do
something about it. **The extension alone does not fix freezes** — it shows
them coming.

---

## What it shows

**In the panel:** the share of memory in use, with a hairline meter beneath it.
The state is carried by the meter's length as well as its colour, so it
survives both colour blindness and a glance too quick to read a number.
Neutral below 80%, amber past it, red and bold past 92%.

**In the menu:**

| Row | What it is |
| --- | --- |
| Headline | how much is held, out of how much exists |
| Meter | three capsules — apps / reclaimable cache / free — in proportion |
| Available | the kernel's own `MemAvailable`, not `MemFree` |
| Video memory | used and total VRAM, when an NVIDIA card is present |
| Swap | how much swap is in use, and how full it is |
| Stalled on memory | `full avg10` from `/proc/pressure/memory` |
| Free memory | asks the kernel to reclaim, without closing anything |
| Holding the most | the top five applications, and how much of each is in swap |
| Memory guard | the guard's switch and its current thresholds |

**`Stalled on memory` is the row worth watching.** It is the share of the last
ten seconds in which *every* task was blocked waiting for memory. It rises
before free memory runs out, which makes it a better predictor of a freeze than
any percentage of memory used.

**`Swap` reports how full it is, not how well it compresses.** A good
compression ratio is no comfort once there is no room left — and the difference
matters, because it decides what happens next. While swap has room, memory
pressure arrives as slowness and can be waited out. Once swap is gone, the
kernel's only remaining move is to kill something.

**Applications are grouped the way the kernel accounts for them.** systemd
gives everything launched from the desktop its own cgroup, so a browser is one
row covering all forty of its processes, and the figure is that cgroup's
`memory.current` rather than a sum of RSS. The difference is not cosmetic: RSS
counts a page shared between forty processes forty times over, which here
reported 4.96 GiB for a browser that was holding 3.54 GiB. `memory.current` is
also the figure `MemoryHigh=` acts on, so it is the number the guard is judged
by.

Each row also reports how much of that application is **already in swap**,
which is what explains a window that takes a moment to come back after being
left alone. Nothing else on the desktop shows it per application.

A group is named after the heaviest process inside it rather than after the
unit that owns it. A terminal's scope is then named after whatever is running
in it instead of `bash`, and Steam — whose desktop entry launches a shell
script — is named after Steam.

Quitting an application sends `SIGTERM` to every process in its cgroup, oldest
first, so it shuts down and saves rather than being cut off. The cgroup
boundary is what makes that safe to do bluntly: it says exactly which processes
belong to the application, with no guessing at parent links. The same boundary
offers `cgroup.kill`, which would end the group in a single write — but that is
`SIGKILL`, and nothing gets to save first.

### Free memory

The menu's `Free memory` button asks the kernel to reclaim from this session's
`app.slice`: cold anonymous pages are compressed into swap, clean file pages are
dropped. Unlike quitting an application, **this loses no work**, which makes it
the right thing to try first.

It reports what it actually achieved, measured either side of the request
rather than assumed — under real pressure the kernel often cannot free the full
amount, and a button that always claimed success would teach you to ignore it.

With swap full, cold anonymous pages have nowhere to go, so the request asks
for clean file pages only — `swappiness=0`, which needs Linux 6.13. That is
less than it can otherwise do but still worth the click, and it is reported in
the terms that are actually true: dropping cache does not raise `MemAvailable`,
because reclaimable cache was already counted there. What it raises is
`MemFree` — room the next allocation can simply have, instead of stalling while
the kernel stops to find it.

One limit remains: it needs a delegated `app.slice`, which is how systemd user
sessions are normally set up. Where there isn't one, the button is not shown at
all.

### Video memory

On a machine whose graphics card fills before system RAM does, the driver
spills textures into system memory through raw page allocations. That memory
appears in no process's RSS and is charged to no cgroup — so the process list
here cannot see it, and neither can a `MemoryHigh=` limit.

The result is a desktop that stalls while every number looks reasonable. When
an NVIDIA card is present, free VRAM is read from `nvidia-smi` so a warning the
process list cannot explain has a visible cause. The probe costs a process
spawn, so it runs asynchronously, at most once every ten seconds, and only
while memory is already tight or the menu is open. Without `nvidia-smi` the row
is simply absent.

---

## What the guard does

Every tick — two seconds by default — it takes the share of memory in use and
the stall figure:

- **80%** — a notification naming whatever is holding the most.
- **92%, or a stall above 15%** — either a notification offering to act, or
  quitting the largest unprotected process outright. Which one is a setting.

A threshold has to hold for two consecutive ticks, and there is a minute
between actions, so a spike from a build starting or a heavy page loading does
not trigger anything.

Where the notification offers an action, freeing memory is offered ahead of
quitting anything, because it loses no work. With swap full it falls back to
dropping cache only, which is less than it can otherwise do but not nothing.

**The kernel does the waiting.** Rather than only asking every few seconds,
the extension arms a pressure trigger on `app.slice` and lets the kernel raise
it once stalls pass the level the guard acts on. The reading then happens at
once instead of up to an interval later, and a quiet machine costs nothing at
all. Two bounds are worth knowing before touching this:

- **Only the cgroup file works unprivileged.** A trigger written to
  `/proc/pressure/memory` needs `CAP_SYS_RESOURCE` and is refused otherwise,
  whatever the parameters.
- **The window must be at least two seconds.** 500 ms and 1 s are rejected
  outright; 2, 4, 6, 8 and 10 s are accepted. The threshold inside that window
  can be as small as 50 ms.

The event takes a reading but does not cast a vote: the guard still waits for a
level to hold across two samples, and letting an out-of-band event stand in for
one of them would undo the spike filter.

**A limit worth understanding:** this is JavaScript inside `gnome-shell`. When
the system genuinely thrashes, the shell stops getting scheduled and its timers
do not fire. So treat this as eyes and an early reaction — the real backstop is
`earlyoom`, below.

---

## Install

```sh
make install   # copy into ~/.local/share/gnome-shell/extensions
# or
make link      # symlink this directory, for development
```

Then **log out and back in** — on Wayland the shell cannot be restarted in
place, and locking the screen does not count — and:

```sh
gnome-extensions enable ramguard@obs1d1an.tech
```

## Settings

`gnome-extensions prefs ramguard@obs1d1an.tech`, or from the menu.

| Key | Default | Meaning |
| --- | --- | --- |
| `panel-text` | `percent` | what the panel shows: percent / used / available / meter only |
| `show-meter` | `true` | show the hairline meter under the number |
| `refresh-interval` | `2` | seconds between samples while something is happening |
| `guard-enabled` | `true` | guard is active |
| `warn-threshold` | `80` | percent used that warrants a warning |
| `critical-threshold` | `92` | percent used that warrants action |
| `stall-threshold` | `15` | stall percent that warrants action, whatever the usage |
| `guard-action` | `notify` | `notify` (ask first) or `terminate` (act directly) |
| `protected-processes` | session processes | never touch these; a trailing dash matches a prefix |

`refresh-interval` is the cadence while there is something to watch — a warning
or critical level, or an open menu. With memory unremarkable and the menu shut,
sampling slows to a multiple of it. A tick costs about 0.02 ms, so the work was
never the issue; waking the CPU out of a deep idle state to do it costs more
than the work does, and on a laptop that difference is battery. Pressure and an
open menu both restore the configured cadence immediately, and a stall does not
wait for the next sample at all — the kernel raises it.

---

## The system side

The extension is the top layer. Everything below it keeps working when the
shell does not, and this is the part that actually prevents freezes. These are
the author's values for a 16 GB laptop with zram-only swap — the reasoning
generalises, the numbers should be adapted.

**1. `/etc/sysctl.d/90-zram-tuning.conf`** — the main fix:

```
vm.swappiness = 120            # prefer compressing pages over dropping cache
vm.page-cluster = 0            # zram has no seek cost; read-ahead only wastes
vm.watermark_scale_factor = 125  # start reclaiming earlier
```

Above 100, swappiness lets the kernel prefer swap over cache eviction, which is
the right bias when swap is compressed memory. **This value only makes sense
for zram-only swap** — with a disk swapfile in the mix it drives pages onto the
slow device.

**2. `/etc/systemd/zram-generator.conf`** — `zstd`, and a device large enough
that swap does not run dry:

```
zram-size = 24576
zram-resident-limit = 6144
compression-algorithm = zstd
```

`zram-resident-limit` is the safety net. zram holds compressed pages in RAM, so
a device sized optimistically can consume the memory it exists to conserve if a
workload compresses badly. The limit caps the *real* memory it may hold: past
that it refuses pages, swap reports full, and `earlyoom` takes over — a
predictable failure rather than a slow one.

**3. `~/.config/systemd/user/app.slice.d/50-ramguard.conf`** — a soft ceiling
on everything launched from the desktop:

```
[Slice]
MemoryHigh=10G
```

`MemoryHigh` throttles rather than kills: past it, the kernel reclaims and
swaps `app.slice` hard instead of squeezing the shell and system services out
of RAM. "The machine froze" becomes "the browser got slow". It works because
`user@.service` has `Delegate=cpu io memory`.

Leave real headroom. The kernel, the shell and zram's own compressed pages all
need room, and a ceiling set too close to total RAM only engages once the
machine is already swapping — which is too late to help.

Note that `systemctl show app.slice` reports the *system* slice, which always
says `MemoryHigh=infinity`. The one that matters is
`systemctl --user show app.slice`.

**4. `earlyoom`** with `/etc/systemd/system/earlyoom.service.d/50-ramguard.conf`:

```
ExecStart=
ExecStart=/usr/bin/earlyoom -r 3600 -m 8,4 -s 100,100 -n \
  --avoid "^(systemd.*|gnome-shell|gnome-session.*|gdm.*|Xwayland|pipewire.*|wireplumber|dbus-.*|sshd)$" \
  --prefer "^(chrome|firefox|Discord|vesktop.bin|electron|code)$"
```

This is the backstop that works when the shell cannot run. Three things are
easy to get wrong:

- **earlyoom ANDs its memory and swap conditions.** `-s 15,5` means "act only
  once swap is also 85% full", and with a large swap that moment may never
  arrive in time — the guard stays silent through the entire freeze. `-s
  100,100` makes the swap condition always true, leaving `-m` in charge.
- **Set the arguments through a drop-in, not `/etc/default/earlyoom`.** systemd
  does not split a quoted string inside an expanded variable, so the regexes
  break on their spaces.
- **earlyoom 1.9 takes its percentages from "user mem total"**, not `MemTotal`
  — unreclaimable kernel memory is excluded first, which on one machine meant
  12318 MiB rather than 15767.

`systemd-oomd` is left alone. It works on cgroup pressure and complements
earlyoom, which looks at absolute figures. Lowering its limit from the default
`80%` is worth considering: by then the session is usually unusable already.

---

## Development

The shell caches a `.js` module for the lifetime of the process, so JavaScript
changes need a re-login. `stylesheet.css` is re-read on enable, so
`make disable && make enable` is enough for styling.

Errors from a running instance:

```sh
journalctl -b 0 --user --since "-10 min" | grep -i ramguard
```

To test before logging out, use a nested session. GNOME 50 replaced `--nested`
with `--devkit`:

```sh
dbus-daemon --session --address=unix:path=/tmp/nested-bus --fork
DBUS_SESSION_BUS_ADDRESS=unix:path=/tmp/nested-bus gnome-shell --devkit
```

Whether it loaded there:

```sh
DBUS_SESSION_BUS_ADDRESS=unix:path=/tmp/nested-bus \
gdbus call --session --dest org.gnome.Shell.Extensions \
  --object-path /org/gnome/Shell/Extensions \
  --method org.gnome.Shell.Extensions.GetExtensionInfo ramguard@obs1d1an.tech
```

`state: 1` means enabled, with `error` empty. Screenshots cannot be taken from
a nested session: `org.gnome.Shell.Screenshot` returns `AccessDenied`,
Screencast reports the area as off-screen, and there is no X11 fallback left.

---

## License

GPL-2.0-or-later. See [LICENSE](LICENSE).
