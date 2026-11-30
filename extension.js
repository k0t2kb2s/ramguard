/* RAM Guard — live memory meter for the GNOME top bar, plus a guard that
 * reacts to low memory before the desktop starts thrashing.
 */

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GLibUnix from 'gi://GLibUnix';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const KIB = 1024;
const MIB = 1024 * 1024;
const GIB = 1024 * 1024 * 1024;

const TOP_PROCESS_ROWS = 5;

/* Used if the stylesheet ever fails to give the panel meter a width. */
const FALLBACK_METER_WIDTH = 34;

/* Gap between the three segments of the menu meter, in logical pixels. */
const SEGMENT_GAP = 3;

/* A level has to survive this many consecutive ticks before the guard acts, so
 * that a short allocation spike (a build starting, a big page loading) is not
 * enough on its own. */
const LEVEL_HOLD_TICKS = 2;

/* Minimum gap between two guard actions, in microseconds. */
const ACTION_COOLDOWN = 60 * 1000 * 1000;

/* While memory is unremarkable and the menu is shut, sampling slows down by
 * this factor. A tick reads three small files and costs microseconds, but
 * waking the CPU out of a deep idle state costs more than the work does, and
 * on a laptop that difference is battery rather than throughput. Pressure and
 * an open menu both restore the configured cadence immediately. */
const IDLE_INTERVAL_FACTOR = 3;

/* The kernel can say when app.slice starts stalling on memory, rather than
 * being asked every few seconds. Two bounds were found by trying them:
 *
 *   - only the cgroup file works unprivileged. A trigger written to
 *     /proc/pressure/memory needs CAP_SYS_RESOURCE and is refused otherwise.
 *   - the window must be at least two seconds. 500 ms and 1 s are rejected
 *     outright, while 2/4/6/8/10 s are accepted.
 *
 * Two seconds is therefore both the floor and what we want: it beats the idle
 * sampling cadence, and until something happens it costs nothing at all. The
 * threshold inside that window follows the stall level the guard acts on, so
 * the kernel raises this exactly when there is a decision to make. */
const PSI_WINDOW_US = 2 * 1000 * 1000;

/* A primed "Confirm" button falls back to "Quit" if it is left alone. */
const CONFIRM_TIMEOUT_MS = 4000;

const Level = {NORMAL: 0, WARN: 1, CRITICAL: 2};

/* Video memory is the other ceiling this machine runs into, and on a 4 GB card
 * it is the one that gets hit first. When it fills, the graphics driver spills
 * textures into system RAM through raw page allocations: memory that shows up
 * in no process's RSS and is charged to no cgroup, so neither this guard's
 * process list nor a MemoryHigh= limit can see it or give it back.
 *
 * Reading it costs a process spawn, so it is only asked for while memory is
 * already tight or the menu is open, and at most this often. */
const VRAM_PROBE_INTERVAL = 10 * 1000 * 1000;

/* Below this much free video memory the driver is certainly spilling. */
const VRAM_EXHAUSTED = 128 * MIB;

/* Swap this full is worth saying out loud. Swap is what lets the machine run
 * past the point where RAM alone would have stopped it, so while it has room
 * pressure shows up as slowness. Once it is gone, the next allocation that
 * cannot be met has nowhere to go and something gets killed instead. */
const SWAP_TIGHT_FRACTION = 0.9;

/* How much to ask the kernel to push out of app.slice per request. Small
 * enough to finish quickly, large enough to be felt. */
const RECLAIM_BYTES = 512 * MIB;

/* One decoder for the whole module: these readings run in the hundreds, and a
 * fresh TextDecoder for each of them is pure overhead. */
const decoder = new TextDecoder();

function readFile(path) {
    try {
        const [ok, contents] = GLib.file_get_contents(path);
        if (!ok)
            return null;
        return decoder.decode(contents);
    } catch {
        return null;
    }
}

function formatSize(bytes, compact = false) {
    if (bytes >= GIB) {
        const gib = bytes / GIB;
        const digits = gib >= 10 ? 1 : 2;
        return compact ? `${gib.toFixed(1)}G` : `${gib.toFixed(digits)} GiB`;
    }
    const mib = Math.round(bytes / MIB);
    return compact ? `${mib}M` : `${mib} MiB`;
}

/* /proc/meminfo, reduced to three slices that add up to the total:
 *   apps  — memory the kernel cannot hand back without swapping or killing
 *   cache — reclaimable page cache, free for the taking
 *   free  — untouched
 * MemAvailable is the kernel's own estimate, which makes it the honest basis
 * for a "how close am I to trouble" number. */
function readMemory() {
    const raw = readFile('/proc/meminfo');
    if (!raw)
        return null;

    const values = new Map();
    for (const line of raw.split('\n')) {
        const match = /^(\w+):\s+(\d+)/.exec(line);
        if (match)
            values.set(match[1], parseInt(match[2], 10) * KIB);
    }

    const total = values.get('MemTotal') ?? 0;
    if (total === 0)
        return null;

    const free = values.get('MemFree') ?? 0;
    const available = Math.min(values.get('MemAvailable') ?? free, total);
    const swapTotal = values.get('SwapTotal') ?? 0;

    return {
        total,
        available,
        free,
        apps: total - available,
        cache: Math.max(available - free, 0),
        swapTotal,
        swapUsed: swapTotal - (values.get('SwapFree') ?? 0),
    };
}

/* Percentage of the last ten seconds in which every task was stalled waiting
 * for memory. This rises before free memory runs out and is what actually
 * predicts a freeze. */
function readStall() {
    const raw = readFile('/proc/pressure/memory');
    if (!raw)
        return 0;
    const match = /^full\s+avg10=([\d.]+)/m.exec(raw);
    return match ? parseFloat(match[1]) : 0;
}

/* Video memory totals from nvidia-smi, asked asynchronously so the shell never
 * blocks on a process spawn. Calls back with {total, free} in bytes, or null if
 * the card could not be read. */
function probeVram(cancellable, onResult) {
    let process;
    try {
        process = Gio.Subprocess.new(
            ['nvidia-smi', '--query-gpu=memory.total,memory.free',
                '--format=csv,noheader,nounits'],
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
    } catch (error) {
        onResult(null);
        return;
    }

    process.communicate_utf8_async(null, cancellable, (source, result) => {
        try {
            const [, stdout] = source.communicate_utf8_finish(result);
            const [total, free] = stdout.trim().split(',').map(field => parseInt(field, 10));
            const usable = Number.isFinite(total) && Number.isFinite(free);
            onResult(usable ? {total: total * MIB, free: free * MIB} : null);
        } catch (error) {
            onResult(null);
        }
    });
}

/* This session's app.slice, where everything started from the desktop lives,
 * or one of its control files. systemd delegates that cgroup to the user, so
 * its files are readable and writable without root.
 *
 * Derived from the shell's own cgroup rather than built from a uid: the shell
 * sits in session.slice beside app.slice under the same user manager, and that
 * layout is the thing worth trusting, not a guess at the path. */
function appSlicePath(name = '') {
    /* cgroup v2 reports the unified hierarchy on the line beginning "0::". */
    const match = /^0::(\/\S*)/m.exec(readFile('/proc/self/cgroup') ?? '');
    if (!match)
        return null;

    const manager = /^(.*\/user@\d+\.service)\//.exec(match[1]);
    if (!manager)
        return null;

    const slice = `/sys/fs/cgroup${manager[1]}/app.slice`;
    return name === '' ? slice : `${slice}/${name}`;
}

/* Asks the kernel to push this many bytes out of app.slice: cold anonymous
 * pages get compressed into swap, clean file pages are dropped. Unlike
 * quitting an application this loses no work, which makes it the right first
 * move when memory is tight but nothing has misbehaved.
 *
 * With swap full, anonymous pages have nowhere to go and asking for them is
 * wasted scanning. `swappiness=0` says so outright: give back clean file
 * pages only. That is still worth doing, because it is work the next
 * allocation would otherwise have to stop and do for itself. The argument
 * needs Linux 6.13; on an older kernel the request simply fails and the
 * caller reports that nothing was given back.
 *
 * Writing to memory.reclaim blocks until the kernel has finished walking the
 * cgroup, which can take seconds, so the write happens in a subprocess and
 * never on the thread that draws the desktop. */
function requestReclaim(bytes, cacheOnly, onDone) {
    const path = appSlicePath('memory.reclaim');
    if (!path) {
        onDone(false);
        return;
    }

    const amount = Math.round(bytes);
    const request = cacheOnly ? `${amount} swappiness=0` : `${amount}`;

    let process;
    try {
        process = Gio.Subprocess.new(
            ['sh', '-c', 'echo "$2" > "$1"', 'sh', path, request],
            Gio.SubprocessFlags.STDERR_SILENCE);
    } catch {
        onDone(false);
        return;
    }

    process.wait_check_async(null, (source, result) => {
        try {
            onDone(source.wait_check_finish(result));
        } catch {
            /* EAGAIN here means the kernel could not free the full amount,
             * which is a normal answer under pressure, not a failure to act. */
            onDone(false);
        }
    });
}

/* Compression ratio of the zram swap device, if there is one. */
function readZramRatio() {
    const raw = readFile('/sys/block/zram0/mm_stat');
    if (!raw)
        return 0;
    const [original, compressed] = raw.trim().split(/\s+/).map(Number);
    if (!compressed || !original)
        return 0;
    return original / compressed;
}

/* A unit name ends in the pid of whatever launched it: "…-277161.scope". */
const UNIT_LAUNCHER_PID = /-(\d+)\.(?:scope|service)$/;

/* systemd escapes characters it cannot put in a unit name, so a dash arrives
 * as "\x2d". */
function unescapeUnitName(name) {
    return name.replace(/\\x([0-9a-fA-F]{2})/g,
        (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

/* Last resort for naming a cgroup that has no processes left to ask:
 * "app-gnome-google\x2dchrome-277161.scope" becomes "google-chrome". */
function unitLabel(unit) {
    const label = unescapeUnitName(unit)
        .replace(/\.(?:scope|service)$/, '')
        .replace(/^app-/, '')
        .replace(/-\d+$/, '')
        .replace(/^gnome-/, '');
    return label === '' ? unit : label;
}

/* Shells name a cgroup badly: "bash" is true of a terminal scope and of
 * Steam's launcher script alike, and says nothing about what is holding the
 * memory. */
const SHELL_NAMES = new Set(['sh', 'bash', 'zsh', 'dash', 'fish', 'ksh', 'tcsh']);

/* Every process of a cgroup, including those in cgroups nested inside it.
 * Chrome's helpers each sit in a cgroup of their own below the scope that owns
 * the browser, which leaves that scope's own cgroup.procs empty, so a reading
 * that does not recurse finds nothing at all. */
function collectPids(path, into) {
    for (const line of (readFile(`${path}/cgroup.procs`) ?? '').split('\n')) {
        const pid = parseInt(line, 10);
        if (Number.isFinite(pid))
            into.push(pid);
    }

    /* GLib.Dir rather than Gio's enumerator: this walk is the expensive part
     * of reading a browser, and Gio builds a GFileInfo for every control file
     * it passes on the way. */
    let dir;
    try {
        dir = GLib.Dir.open(path, 0);
    } catch {
        return into;
    }

    let name;
    while ((name = dir.read_name()) !== null) {
        const child = `${path}/${name}`;
        if (GLib.file_test(child, GLib.FileTest.IS_DIR))
            collectPids(child, into);
    }
    dir.close();

    return into;
}

/* Resident pages of a process, in pages: field 2 of statm. Only used to decide
 * which process best names its group, so the unit never matters. */
function readRssPages(pid) {
    const raw = readFile(`/proc/${pid}/statm`);
    if (!raw)
        return -1;
    const pages = parseInt(raw.split(' ')[1], 10);
    return Number.isFinite(pages) ? pages : -1;
}

function readComm(pid) {
    return readFile(`/proc/${pid}/comm`)?.trim() || null;
}

/* The heaviest process names a group best, but finding it means reading every
 * process in it. Returns null when the answer would be a shell, which names
 * nothing useful. */
function heaviestName(pids) {
    let best = 0;
    let bestPages = -1;

    for (const pid of pids) {
        const pages = readRssPages(pid);
        if (pages > bestPages) {
            bestPages = pages;
            best = pid;
        }
    }

    const name = best !== 0 ? readComm(best) : null;
    return name !== null && !SHELL_NAMES.has(name) ? name : null;
}

/* The unit name ends in the pid of whatever launched the application, and for
 * anything started from a .desktop file that process is the application
 * itself. Two small reads then settle the name, which matters because the
 * alternative walks every cgroup the application nests inside its own.
 *
 * The pid is checked against the cgroup it should be in before it is trusted:
 * pids get reused, and a launcher that exited long ago could otherwise lend
 * its number to something unrelated. */
function launcherName(group) {
    if (group.launcherPid === 0)
        return null;

    const cgroup = readFile(`/proc/${group.launcherPid}/cgroup`);
    if (cgroup === null || !group.units.some(unit => cgroup.includes(unit)))
        return null;

    const name = readComm(group.launcherPid);
    return name !== null && !SHELL_NAMES.has(name) ? name : null;
}

/* What to call a group. Cheap in the ordinary case, and the guard needs
 * nothing else — it picks a target by name and then acts on it. */
function resolveName(group) {
    if (group.name !== '')
        return group;

    const launched = launcherName(group);
    if (launched !== null) {
        group.name = launched;
        return group;
    }

    /* Launched by a wrapper script, or by nothing with a name — the processes
     * themselves have to be read after all. */
    return resolveDetail(group);
}

/* How many processes a group holds and which ones to signal. Separate from the
 * name because naming usually needs none of it, and this is the part that
 * costs: a browser nests thirty-odd cgroups inside its own scope. */
function resolveDetail(group) {
    if (group.pids !== null)
        return group;

    const pids = [];
    for (const path of group.paths)
        collectPids(path, pids);
    pids.sort((a, b) => a - b);

    group.pids = pids;
    group.count = pids.length;
    if (group.name === '')
        group.name = heaviestName(pids) ?? unitLabel(group.unit);

    return group;
}

/* Applications as the kernel itself accounts for them, largest first.
 *
 * systemd gives everything launched from the desktop its own cgroup under
 * app.slice, which makes the kernel's own figures available directly.
 * memory.current counts each page once, where adding up RSS counts a page
 * shared between a browser's forty processes forty times over: measured here,
 * 4.96 GiB of summed RSS against the 3.54 GiB the browser actually held. It is
 * also the figure MemoryHigh= acts on, so it is the number the guard is judged
 * by.
 *
 * The guard's reading costs about a millisecond against ten for opening a file
 * in every one of four hundred process directories, because it needs only the
 * figures and one name. A reading for the menu is barely cheaper than the old
 * walk — the process counts it shows mean visiting the thirty-odd cgroups a
 * browser nests inside its own — but it is paid only while the menu is open,
 * and it buys figures that are right. It also yields something a process walk
 * cannot: how much of each application has already been pushed into swap. */
function readAppGroups() {
    const slice = appSlicePath();
    if (!slice)
        return [];

    let children;
    try {
        children = Gio.File.new_for_path(slice).enumerate_children(
            'standard::name,standard::type',
            Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
    } catch {
        return [];
    }

    const groups = new Map();
    let info;
    while ((info = children.next_file(null)) !== null) {
        if (info.get_file_type() !== Gio.FileType.DIRECTORY)
            continue;

        const unit = info.get_name();
        const path = `${slice}/${unit}`;
        const memory = parseInt(readFile(`${path}/memory.current`), 10);
        if (!Number.isFinite(memory) || memory === 0)
            continue;

        /* One application can own more than one cgroup — the scope its
         * .desktop launch created and the one its own processes moved into —
         * and each carries the pid of the launcher they share. */
        const launcher = UNIT_LAUNCHER_PID.exec(unit);
        const key = launcher ? launcher[1] : unit;

        let group = groups.get(key);
        if (!group) {
            group = {
                unit,
                units: [],
                launcherPid: launcher ? parseInt(launcher[1], 10) : 0,
                name: '',
                memory: 0,
                swap: 0,
                count: 0,
                pids: null,
                paths: [],
            };
            groups.set(key, group);
        }
        group.memory += memory;
        group.swap += parseInt(readFile(`${path}/memory.swap.current`), 10) || 0;
        group.paths.push(path);
        group.units.push(unit);
    }
    children.close(null);

    /* Names and process lists are left to resolveName and resolveDetail, which
     * the caller asks for only where one is actually about to be used. */
    return [...groups.values()].sort((a, b) => b.memory - a.memory);
}

const SECONDARY_OPACITY = 160;

function makeLabel(text, styleClass, opacity = 255) {
    const label = new St.Label({
        text,
        style_class: styleClass,
        y_align: Clutter.ActorAlign.CENTER,
    });
    label.opacity = opacity;
    return label;
}

const RamGuardIndicator = GObject.registerClass(
class RamGuardIndicator extends PanelMenu.Button {
    _init(extension) {
        super._init(0.0, 'RAM Guard');

        this._extension = extension;
        this._settings = extension.getSettings();
        this._tickId = 0;
        this._tickSeconds = 0;
        this._groups = null;
        this._notificationSource = null;
        this._processRows = [];
        this._meterFractions = {apps: 0, cache: 0};
        this._pendingLevel = Level.NORMAL;
        this._levelStreak = 0;
        this._actedLevel = Level.NORMAL;
        this._lastActionTime = 0;
        this._panelLevel = Level.NORMAL;

        /* Widths already written to the actors. Setting a width queues a
         * relayout even when the value has not changed, which is wasted work
         * every tick and makes the panel complain about stage views. */
        this._panelMeterWidth = 0;
        this._appliedWidths = new Map();

        this._vram = null;
        this._vramProbe = null;
        this._vramProbedAt = 0;
        this._hasNvidia = GLib.find_program_in_path('nvidia-smi') !== null;

        this._psiStream = null;
        this._psiWatchId = 0;

        this._reclaiming = false;
        /* Without a delegated app.slice there is nothing to reclaim from, so
         * the button is left out rather than offered and then failing. */
        this._canReclaim = appSlicePath('memory.reclaim') !== null;

        this._buildPanelButton();
        this._buildMenu();

        this._settings.connectObject(
            'changed::panel-text', () => this._applyPanelLayout(),
            'changed::show-meter', () => this._applyPanelLayout(),
            'changed::refresh-interval', () => this._startTicking(),
            'changed::guard-enabled', () => {
                this._resetGuardState();
                this._guardSwitch.setToggleState(this._settings.get_boolean('guard-enabled'));
            },
            /* The trigger is armed at the level the guard acts on, so it has
             * to be rewritten whenever that level changes. */
            'changed::stall-threshold', () => this._watchPressure(),
            this);

        /* Opening the menu takes a fresh sample, so it never shows the reading
         * from up to a full interval ago. The guard is left out of it: the
         * user looking at the numbers should not speed up its escalation. */
        this.menu.connect('open-state-changed', (_menu, isOpen) => {
            if (isOpen)
                this._sample(false);
            else
                this._disarmAllRows();

            /* An open menu gets the configured cadence for as long as somebody
             * is actually reading the numbers, and gives it up on close. */
            this._retimeIfNeeded();
        });

        this._applyPanelLayout();
    }

    /* Called once the button sits in the panel: resolving a theme node is only
     * valid on the stage. */
    start() {
        this._tick();
        this._startTicking();
        this._watchPressure();
    }

    /* Panel: the number carries the reading, the hairline underneath carries
     * the same reading as length, so the state survives colour blindness and a
     * quick glance alike. */
    _buildPanelButton() {
        this._panelBox = new St.BoxLayout({
            style_class: 'ramguard-panel',
            orientation: Clutter.Orientation.VERTICAL,
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._panelLabel = new St.Label({
            text: '···',
            style_class: 'ramguard-panel-label',
            x_align: Clutter.ActorAlign.CENTER,
        });
        this._panelLabel.clutter_text.set_x_align(Clutter.ActorAlign.CENTER);

        this._panelMeter = new St.Widget({
            style_class: 'ramguard-panel-meter',
            layout_manager: new Clutter.BinLayout(),
        });
        this._panelMeter.connect('style-changed', () => {
            this._panelMeterWidth = 0;
        });

        this._panelMeterFill = new St.Widget({
            style_class: 'ramguard-panel-meter-fill',
            x_align: Clutter.ActorAlign.START,
            y_align: Clutter.ActorAlign.FILL,
        });
        this._panelMeter.add_child(this._panelMeterFill);

        this._panelBox.add_child(this._panelLabel);
        this._panelBox.add_child(this._panelMeter);
        this.add_child(this._panelBox);
    }

    /* The meter's width comes from the stylesheet, so it can be read from the
     * theme node instead of measuring an actor that may not be allocated yet. */
    _panelMeterTrackWidth() {
        if (this._panelMeterWidth === 0) {
            const length = this._panelMeter.get_theme_node().get_length('width');
            this._panelMeterWidth = length > 0 ? length : FALLBACK_METER_WIDTH;
        }
        return this._panelMeterWidth;
    }

    _setWidth(actor, key, width) {
        if (this._appliedWidths.get(key) === width)
            return;
        this._appliedWidths.set(key, width);
        actor.set_width(width);
    }

    _applyPanelLayout() {
        const mode = this._settings.get_string('panel-text');
        const showMeter = this._settings.get_boolean('show-meter');

        this._panelLabel.visible = mode !== 'none';
        this._panelMeter.visible = showMeter || mode === 'none';
        this._panelMeter.style_class = mode === 'none'
            ? 'ramguard-panel-meter ramguard-panel-meter-wide'
            : 'ramguard-panel-meter';
    }

    _buildMenu() {
        const summary = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        const column = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'ramguard-summary',
        });

        const headline = new St.BoxLayout({style_class: 'ramguard-headline'});
        this._usedLabel = makeLabel('—', 'ramguard-used');
        this._totalLabel = makeLabel('', 'ramguard-used-context', SECONDARY_OPACITY);
        headline.add_child(this._usedLabel);
        headline.add_child(this._totalLabel);
        column.add_child(headline);

        /* Three capsules separated by a hairline gap rather than one divided
         * bar: the gaps make the proportions readable at a glance, and each
         * segment keeps its rounded ends whatever its size. */
        this._meterTrack = new St.BoxLayout({style_class: 'ramguard-track', x_expand: true});
        this._appsSegment = new St.Widget({style_class: 'ramguard-segment ramguard-segment-apps'});
        this._cacheSegment = new St.Widget({style_class: 'ramguard-segment ramguard-segment-cache'});
        this._freeSegment = new St.Widget({
            style_class: 'ramguard-segment ramguard-segment-free',
            x_expand: true,
        });
        this._meterTrack.add_child(this._appsSegment);
        this._meterTrack.add_child(this._cacheSegment);
        this._meterTrack.add_child(this._freeSegment);
        this._meterTrack.connect('notify::width', () => this._layoutMeter());
        column.add_child(this._meterTrack);

        const legend = new St.BoxLayout({style_class: 'ramguard-legend'});
        this._appsLegend = this._buildLegendEntry('Apps', 'ramguard-dot-apps', legend);
        this._cacheLegend = this._buildLegendEntry('Cache', 'ramguard-dot-cache', legend);
        this._freeLegend = this._buildLegendEntry('Free', 'ramguard-dot-free', legend);
        column.add_child(legend);

        /* One block of facts rather than three separate menu rows: menu-item
         * padding would space them out like actions you can click. */
        const facts = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            style_class: 'ramguard-facts',
        });
        this._availableValue = this._buildFactRow('Available', facts);
        this._vramValue = this._buildFactRow('Video memory', facts);
        this._swapValue = this._buildFactRow('Swap', facts);
        this._stallValue = this._buildFactRow('Stalled on memory', facts);
        column.add_child(facts);

        /* A machine without a discrete card has nothing to report here, and a
         * row reading "no NVIDIA card" is noise in a menu about memory. */
        this._vramValue.get_parent().visible = this._hasNvidia;

        /* Reclaiming costs no work, so it sits above the process list rather
         * than among the quit buttons: it is the move to try first. */
        this._reclaimButton = new St.Button({
            style_class: 'ramguard-reclaim',
            child: makeLabel('Free memory', 'ramguard-reclaim-label'),
            can_focus: true,
            x_expand: true,
        });
        this._reclaimButton.child.x_align = Clutter.ActorAlign.CENTER;
        this._reclaimButton.connect('clicked', () => this._onReclaimClicked());
        this._reclaimButton.visible = this._canReclaim;
        column.add_child(this._reclaimButton);

        this._reclaimStatus = makeLabel('', 'ramguard-hint', SECONDARY_OPACITY);
        this._reclaimStatus.clutter_text.line_wrap = true;
        this._reclaimStatus.visible = false;
        column.add_child(this._reclaimStatus);

        summary.add_child(column);
        this.menu.addMenuItem(summary);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem('Holding the most'));

        for (let i = 0; i < TOP_PROCESS_ROWS; i++)
            this._processRows.push(this._buildProcessRow());

        this._emptyRow = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        this._emptyRow.add_child(makeLabel('Reading process list…', 'ramguard-fact-key', SECONDARY_OPACITY));
        this.menu.addMenuItem(this._emptyRow);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this._guardSwitch = new PopupMenu.PopupSwitchMenuItem(
            'Memory guard', this._settings.get_boolean('guard-enabled'));
        this._guardSwitch.connect('toggled', (_item, state) =>
            this._settings.set_boolean('guard-enabled', state));
        this.menu.addMenuItem(this._guardSwitch);

        const hintRow = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        this._guardHint = makeLabel('', 'ramguard-hint', SECONDARY_OPACITY);
        this._guardHint.x_expand = true;
        this._guardHint.clutter_text.line_wrap = true;
        hintRow.add_child(this._guardHint);
        this.menu.addMenuItem(hintRow);

        const prefsItem = new PopupMenu.PopupMenuItem('Preferences');
        prefsItem.connect('activate', () => this._extension.openPreferences());
        this.menu.addMenuItem(prefsItem);
    }

    _buildLegendEntry(name, dotClass, parent) {
        const entry = new St.BoxLayout({style_class: 'ramguard-legend-entry'});
        entry.add_child(new St.Widget({
            style_class: `ramguard-dot ${dotClass}`,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        entry.add_child(makeLabel(name, 'ramguard-legend-name', SECONDARY_OPACITY));
        const value = makeLabel('', 'ramguard-legend-value');
        entry.add_child(value);
        parent.add_child(entry);
        return value;
    }

    _buildFactRow(key, parent) {
        const row = new St.BoxLayout({style_class: 'ramguard-fact', x_expand: true});
        row.add_child(makeLabel(key, 'ramguard-fact-key', SECONDARY_OPACITY));
        const value = makeLabel('—', 'ramguard-fact-value');
        value.x_expand = true;
        value.x_align = Clutter.ActorAlign.END;
        row.add_child(value);
        parent.add_child(row);
        return value;
    }

    _buildProcessRow() {
        const item = new PopupMenu.PopupBaseMenuItem({reactive: false, can_focus: false});
        item.add_style_class_name('ramguard-process');

        const name = makeLabel('', 'ramguard-process-name');
        const count = makeLabel('', 'ramguard-process-count', SECONDARY_OPACITY);
        const size = makeLabel('', 'ramguard-process-size');
        size.x_expand = true;
        size.x_align = Clutter.ActorAlign.END;

        const button = new St.Button({
            style_class: 'ramguard-quit',
            child: makeLabel('Quit', 'ramguard-quit-label', SECONDARY_OPACITY),
            can_focus: true,
            y_align: Clutter.ActorAlign.CENTER,
        });

        item.add_child(name);
        item.add_child(count);
        item.add_child(size);
        item.add_child(button);
        item.visible = false;
        this.menu.addMenuItem(item);

        const row = {item, name, count, size, button, group: null, armed: false, disarmId: 0};
        button.connect('clicked', () => this._onQuitClicked(row));
        return row;
    }

    /* Two steps, because a misclick here closes someone's browser. */
    _onQuitClicked(row) {
        if (!row.group)
            return;

        if (!row.armed) {
            this._armRow(row);
            return;
        }

        this._disarmRow(row);
        this._terminate(row.group);
        /* The cached list still contains what was just killed, and this is a
         * click rather than a tick, so nothing else will invalidate it. */
        this._groups = null;
        this._refreshProcessRows();
    }

    _armRow(row) {
        this._disarmAllRows();
        row.armed = true;
        row.button.add_style_class_name('ramguard-quit-armed');
        row.button.child.text = 'Confirm';
        row.button.child.opacity = 255;
        row.disarmId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, CONFIRM_TIMEOUT_MS, () => {
            row.disarmId = 0;
            this._disarmRow(row);
            return GLib.SOURCE_REMOVE;
        });
    }

    _disarmRow(row) {
        if (row.disarmId) {
            GLib.source_remove(row.disarmId);
            row.disarmId = 0;
        }
        row.armed = false;
        row.button.remove_style_class_name('ramguard-quit-armed');
        row.button.child.text = 'Quit';
        row.button.child.opacity = SECONDARY_OPACITY;
    }

    _disarmAllRows() {
        for (const row of this._processRows) {
            if (row.armed || row.disarmId)
                this._disarmRow(row);
        }
    }

    /* The configured cadence while there is something to watch, a multiple of
     * it while there is not. */
    _tickInterval() {
        const configured = this._settings.get_int('refresh-interval');
        const watching = this.menu.isOpen || this._panelLevel !== Level.NORMAL;
        return watching ? configured : configured * IDLE_INTERVAL_FACTOR;
    }

    _startTicking() {
        this._stopTicking();
        const seconds = this._tickInterval();
        this._tickSeconds = seconds;
        this._tickId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, seconds, () => {
            this._tick();

            if (this._tickSeconds === this._tickInterval())
                return GLib.SOURCE_CONTINUE;

            /* The cadence changed. Forget this source's id before starting the
             * replacement so _stopTicking leaves it alone: removing a source
             * from inside its own callback and then returning REMOVE makes
             * GLib complain about an id it has already dropped. */
            this._tickId = 0;
            this._startTicking();
            return GLib.SOURCE_REMOVE;
        });
    }

    /* Arms a pressure trigger on app.slice and lets the kernel raise it, in
     * place of asking repeatedly about the one thing worth hearing promptly.
     *
     * A failure here is not worth reporting: an older kernel refuses the
     * trigger, and without it the timer samples exactly as it did before.
     *
     * The trigger belongs to the file descriptor it was written to and is
     * dropped when that closes, so the stream is kept for as long as the watch
     * is wanted rather than left to the collector. */
    _watchPressure() {
        this._stopWatchingPressure();

        const path = appSlicePath('memory.pressure');
        if (!path)
            return;

        const percent = Math.min(Math.max(this._settings.get_int('stall-threshold'), 1), 100);
        const stallUs = Math.round(PSI_WINDOW_US * percent / 100);

        let stream;
        try {
            stream = Gio.File.new_for_path(path).open_readwrite(null);
            const fd = stream.get_input_stream().get_fd();
            stream.get_output_stream().write(
                new TextEncoder().encode(`full ${stallUs} ${PSI_WINDOW_US}`), null);

            this._psiWatchId = GLibUnix.fd_add_full(
                GLib.PRIORITY_DEFAULT, fd, GLib.IOCondition.PRI, () => {
                    this._onPressure();
                    return GLib.SOURCE_CONTINUE;
                });
            this._psiStream = stream;
        } catch {
            try {
                stream?.close(null);
            } catch {
                /* Nothing left to do about it. */
            }
        }
    }

    /* The kernel says the desktop is stalling. Takes the reading that the timer
     * would otherwise have got to seconds later, and leaves the decision to the
     * timer: the guard waits for a level to hold across two samples, and
     * letting an out-of-band event stand in for one of them would undo that.
     *
     * The reading itself is what escalates — a stall sets the panel level, and
     * the cadence follows the level as it always has. */
    _onPressure() {
        this._sample(false);
        this._retimeIfNeeded();
    }

    _stopWatchingPressure() {
        if (this._psiWatchId !== 0) {
            GLib.source_remove(this._psiWatchId);
            this._psiWatchId = 0;
        }

        if (this._psiStream !== null) {
            try {
                this._psiStream.close(null);
            } catch {
                /* Closing a file we only ever polled; nothing to recover. */
            }
            this._psiStream = null;
        }
    }

    /* For cadence changes that happen outside a tick, where removing the
     * pending source is safe. */
    _retimeIfNeeded() {
        if (this._tickId !== 0 && this._tickSeconds !== this._tickInterval())
            this._startTicking();
    }

    _stopTicking() {
        if (this._tickId) {
            GLib.source_remove(this._tickId);
            this._tickId = 0;
        }
    }

    _tick() {
        this._sample(true);
    }

    _sample(evaluateGuard) {
        const memory = readMemory();
        if (!memory)
            return;

        /* Dropped once per sample. The menu and the guard both want the
         * application list, and they share this single reading of it. */
        this._groups = null;

        const stall = readStall();
        const usedPercent = (memory.apps / memory.total) * 100;

        this._updatePanel(memory, usedPercent, stall);

        /* Video memory only ever explains a critical reading, and reading it
         * costs a process spawn. At WARN — which on a loaded desktop is most
         * of the day — the probe would run every ten seconds to tell nobody
         * anything. */
        if (this.menu.isOpen || this._levelFor(usedPercent, stall) === Level.CRITICAL)
            this._refreshVram();

        /* The rows cost several milliseconds, since a process count means
         * walking a browser's nested cgroups, so they wait for the menu. */
        if (this.menu.isOpen) {
            this._updateMenu(memory, stall);
            this._refreshProcessRows();
        }

        if (evaluateGuard)
            this._evaluateGuard(memory, usedPercent, stall);
    }

    /* The application list for this sample, read at most once. */
    _appGroups() {
        if (this._groups === null)
            this._groups = readAppGroups();
        return this._groups;
    }

    _updatePanel(memory, usedPercent, stall) {
        let text;
        switch (this._settings.get_string('panel-text')) {
        case 'used':
            text = formatSize(memory.apps, true);
            break;
        case 'available':
            text = formatSize(memory.available, true);
            break;
        case 'none':
            text = '';
            break;
        default:
            text = `${Math.round(usedPercent)}%`;
        }

        if (this._panelLabel.text !== text)
            this._panelLabel.text = text;

        const fraction = Math.min(memory.apps / memory.total, 1);
        const track = this._panelMeterTrackWidth();
        this._setWidth(this._panelMeterFill, 'panel', Math.max(1, Math.round(track * fraction)));

        const level = this._levelFor(usedPercent, stall);
        if (level !== this._panelLevel) {
            this._panelBox.remove_style_class_name('ramguard-warn');
            this._panelBox.remove_style_class_name('ramguard-critical');
            if (level === Level.WARN)
                this._panelBox.add_style_class_name('ramguard-warn');
            else if (level === Level.CRITICAL)
                this._panelBox.add_style_class_name('ramguard-critical');
            this._panelLevel = level;
        }
    }

    /* Keeps this._vram fresh enough to explain a warning. The answer arrives
     * asynchronously and is used by the next evaluation, a few seconds later,
     * which is soon enough for a notification and costs the shell nothing. */
    _refreshVram() {
        const now = GLib.get_monotonic_time();
        if (!this._hasNvidia || this._vramProbe ||
            now - this._vramProbedAt < VRAM_PROBE_INTERVAL)
            return;

        this._vramProbedAt = now;
        this._vramProbe = new Gio.Cancellable();
        probeVram(this._vramProbe, result => {
            this._vramProbe = null;
            this._vram = result;
        });
    }

    _vramIsFull() {
        return this._vram !== null && this._vram.free <= VRAM_EXHAUSTED;
    }

    _swapIsTight(memory) {
        return memory.swapTotal > 0 &&
            memory.swapUsed >= memory.swapTotal * SWAP_TIGHT_FRACTION;
    }

    /* Reports what the request actually achieved, measured rather than assumed.
     * Under real pressure the kernel often cannot free the full amount, and a
     * button that always claimed success would teach the user to ignore it. */
    _onReclaimClicked() {
        if (this._reclaiming)
            return;

        const before = readMemory();
        const cacheOnly = before !== null && this._swapIsTight(before);
        this._reclaiming = true;
        this._reclaimButton.reactive = false;
        /* Dimmed from here rather than through :insensitive, so the button
         * cannot end up looking live while the request is still running. */
        this._reclaimButton.opacity = SECONDARY_OPACITY;
        this._reclaimButton.child.text = 'Freeing…';
        this._reclaimStatus.visible = false;

        requestReclaim(RECLAIM_BYTES, cacheOnly, () => {
            this._reclaiming = false;
            this._reclaimButton.reactive = true;
            this._reclaimButton.opacity = 255;
            this._reclaimButton.child.text = 'Free memory';

            const after = readMemory();
            this._reclaimStatus.visible = true;

            if (!before || !after) {
                this._reclaimStatus.text = 'Could not read memory to confirm.';
                return;
            }

            this._reclaimStatus.text = cacheOnly
                ? this._describeCacheReclaim(before, after)
                : this._describeReclaim(before, after);

            this._sample(false);
        });
    }

    _describeReclaim(before, after) {
        const freed = after.available - before.available;
        return freed >= MIB
            ? `Freed ${formatSize(freed)} without closing anything.`
            : 'Nothing was cold enough to reclaim.';
    }

    /* Dropping cache does not raise MemAvailable, because reclaimable cache
     * was already counted in it. What it raises is MemFree: pages the next
     * allocation can simply have, instead of stalling while the kernel stops
     * to find them. That is the honest thing to report here — room now, not
     * more room overall. */
    _describeCacheReclaim(before, after) {
        const dropped = after.free - before.free;
        return dropped >= MIB
            ? `Dropped ${formatSize(dropped)} of cached files. Swap is full, so this ` +
              `is room the next allocation will not have to wait for.`
            : 'Swap is full and nothing cached was cold enough to drop.';
    }

    _updateMenu(memory, stall) {
        this._usedLabel.text = formatSize(memory.apps);
        this._totalLabel.text = `used of ${formatSize(memory.total)}`;

        this._meterFractions = {
            apps: memory.apps / memory.total,
            cache: memory.cache / memory.total,
        };
        this._layoutMeter();

        this._appsLegend.text = formatSize(memory.apps);
        this._cacheLegend.text = formatSize(memory.cache);
        this._freeLegend.text = formatSize(memory.free);

        this._availableValue.text = formatSize(memory.available);

        if (this._hasNvidia) {
            this._vramValue.text = this._vram === null
                ? 'reading…'
                : `${formatSize(this._vram.total - this._vram.free)} of ${formatSize(this._vram.total)}`;
            this._vramValue.opacity = this._vramIsFull() ? 255 : SECONDARY_OPACITY;
        }

        if (memory.swapTotal === 0) {
            this._swapValue.text = 'none';
            this._swapValue.opacity = SECONDARY_OPACITY;
        } else {
            /* How full swap is matters more than how well it compresses: a
             * good ratio is no comfort once there is no room left. */
            const share = memory.swapUsed / memory.swapTotal;
            const ratio = readZramRatio();
            const note = share >= 0.995 ? 'full'
                : share >= SWAP_TIGHT_FRACTION ? 'nearly full'
                : ratio > 1 ? `${ratio.toFixed(1)}× compressed`
                : null;

            const swap = `${formatSize(memory.swapUsed)} of ${formatSize(memory.swapTotal)}`;
            this._swapValue.text = note ? `${swap} · ${note}` : swap;
            this._swapValue.opacity = this._swapIsTight(memory) ? 255 : SECONDARY_OPACITY;
        }

        this._stallValue.text = `${stall.toFixed(1)}% of the last 10 s`;
        this._stallValue.opacity = stall >= this._settings.get_int('stall-threshold') ? 255 : SECONDARY_OPACITY;

        const action = this._settings.get_string('guard-action') === 'terminate'
            ? `quits the largest app at ${this._settings.get_int('critical-threshold')}%`
            : `asks before quitting anything at ${this._settings.get_int('critical-threshold')}%`;
        this._guardHint.text =
            `Warns at ${this._settings.get_int('warn-threshold')}% used, ${action} ` +
            `or when stalls pass ${this._settings.get_int('stall-threshold')}%.`;
    }

    /* Clutter's box layout has no notion of proportional children, so the two
     * measured segments are sized by hand and the remainder is left to expand. */
    _layoutMeter() {
        const width = this._meterTrack.get_width() - 2 * SEGMENT_GAP;
        if (width <= 0)
            return;
        this._setWidth(this._appsSegment, 'apps', Math.round(width * this._meterFractions.apps));
        this._setWidth(this._cacheSegment, 'cache', Math.round(width * this._meterFractions.cache));
    }

    _refreshProcessRows() {
        /* Rows show a process count, which needs the group's processes read;
         * the guard below settles for a name and does not. */
        const groups = this._appGroups().slice(0, TOP_PROCESS_ROWS).map(resolveDetail);

        this._emptyRow.visible = groups.length === 0;

        this._processRows.forEach((row, index) => {
            const group = groups[index];
            row.item.visible = group !== undefined;
            if (!group) {
                row.group = null;
                return;
            }

            if (row.group?.name !== group.name && row.armed)
                this._disarmRow(row);

            row.group = group;
            row.name.text = group.name;
            row.count.text = this._describeRow(group);
            row.size.text = formatSize(group.memory);
            row.button.visible = !this._isProtected(group.name);
        });
    }

    /* How much of an application is already in swap is worth a line of its
     * own: it is what explains a window that takes a moment to come back
     * after being left alone, and nothing else on the desktop reports it. */
    _describeRow(group) {
        const parts = [];
        if (group.count > 1)
            parts.push(`${group.count} processes`);
        if (group.swap >= MIB)
            parts.push(`${formatSize(group.swap, true)} swapped`);
        return parts.join(' · ');
    }

    _levelFor(usedPercent, stall) {
        if (usedPercent >= this._settings.get_int('critical-threshold') ||
            stall >= this._settings.get_int('stall-threshold'))
            return Level.CRITICAL;
        if (usedPercent >= this._settings.get_int('warn-threshold'))
            return Level.WARN;
        return Level.NORMAL;
    }

    _isProtected(name) {
        return this._settings.get_strv('protected-processes').some(
            entry => entry.endsWith('-') ? name.startsWith(entry) : name === entry);
    }

    _resetGuardState() {
        this._pendingLevel = Level.NORMAL;
        this._levelStreak = 0;
        this._actedLevel = Level.NORMAL;
    }

    _evaluateGuard(memory, usedPercent, stall) {
        if (!this._settings.get_boolean('guard-enabled')) {
            this._resetGuardState();
            return;
        }

        const level = this._levelFor(usedPercent, stall);

        if (level === this._pendingLevel) {
            this._levelStreak += 1;
        } else {
            this._pendingLevel = level;
            this._levelStreak = 1;
        }

        if (level === Level.NORMAL) {
            this._actedLevel = Level.NORMAL;
            return;
        }

        if (this._levelStreak < LEVEL_HOLD_TICKS)
            return;

        const now = GLib.get_monotonic_time();
        const repeating = level <= this._actedLevel;
        if (repeating && now - this._lastActionTime < ACTION_COOLDOWN)
            return;
        if (repeating && level === Level.WARN)
            return;

        this._actedLevel = level;
        this._lastActionTime = now;
        this._act(level, memory, usedPercent, stall);
    }

    _act(level, memory, usedPercent, stall) {
        /* Named one at a time until the first unprotected group, rather than
         * all at once: in practice that is the very first one. */
        const biggest = this._appGroups()
            .find(group => !this._isProtected(resolveName(group).name));
        const percent = Math.round(usedPercent);
        const vramFull = this._vramIsFull();
        const vramNote = vramFull
            ? ` Video memory is full (${formatSize(this._vram.free)} free of ` +
              `${formatSize(this._vram.total)}), so the graphics driver is spilling ` +
              `textures into RAM. Lower texture quality or resolution.`
            : '';

        /* Worth saying because it changes what happens next, not just how bad
         * things are: while swap has room, pressure arrives as slowness and
         * can be waited out. Once it is gone the kernel's only remaining move
         * is to kill something. */
        const swapNote = this._swapIsTight(memory)
            ? ` Swap is ${memory.swapUsed >= memory.swapTotal * 0.995 ? 'full' : 'nearly full'}, ` +
              `so there is nowhere left to put cold pages.`
            : '';

        if (level === Level.WARN) {
            const body = biggest
                ? `${formatSize(memory.available)} left. ${biggest.name} is holding ${formatSize(biggest.memory)}.`
                : `${formatSize(memory.available)} left.`;
            this._notify(`Memory is ${percent}% full`, body + vramNote + swapNote,
                MessageTray.Urgency.NORMAL);
            return;
        }

        const reason = stall >= this._settings.get_int('stall-threshold')
            ? `The desktop stalled on memory for ${stall.toFixed(0)}% of the last 10 seconds.`
            : `Memory is ${percent}% full and ${formatSize(memory.available)} is left.`;

        if (!biggest) {
            this._notify('Out of memory', reason + vramNote + swapNote,
                MessageTray.Urgency.CRITICAL);
            return;
        }

        /* Quitting the largest app is the right reflex when an app is hoarding.
         * It is the wrong one when the video card has overflowed: that memory is
         * the driver's, no process will hand it back, and killing something the
         * user was working in changes nothing. Explain it and let them choose. */
        if (this._settings.get_string('guard-action') === 'terminate' && !vramFull) {
            this._terminate(biggest);
            this._notify(
                `Quit ${biggest.name}`,
                `${reason} It was holding ${formatSize(biggest.memory)}.`,
                MessageTray.Urgency.CRITICAL);
            return;
        }

        const notification = this._notify(
            `Memory is ${percent}% full`,
            `${reason}${vramNote}${swapNote} ${biggest.name} is holding ${formatSize(biggest.memory)}.`,
            MessageTray.Urgency.CRITICAL);
        /* Offered ahead of quitting anything, because it loses no work. With
         * swap full it asks for clean file pages only, which is less than it
         * can do otherwise but still worth the click. */
        if (this._canReclaim) {
            notification?.addAction('Free memory', () =>
                requestReclaim(RECLAIM_BYTES, this._swapIsTight(memory), () => {}));
        }

        notification?.addAction(`Quit ${biggest.name}`, () => this._terminate(biggest));
    }

    /* SIGTERM to everything in the cgroup, oldest process first, so the
     * application gets to shut down and save rather than being cut off.
     *
     * The cgroup boundary is what makes this safe to do bluntly: it says
     * exactly which processes belong to the application, with no guessing at
     * parent links and no chance of signalling a neighbour. The same boundary
     * offers cgroup.kill, which would end the group in a single write — but
     * that is SIGKILL, and nothing gets to save first. */
    _terminate(group) {
        const pids = resolveDetail(group).pids;
        if (pids.length === 0)
            return;

        try {
            /* Gio.Subprocess.new takes the whole argv as one array here;
             * newv is GObject's constructor and not this. */
            Gio.Subprocess.new(
                ['kill', '-TERM', ...pids.map(pid => `${pid}`)],
                Gio.SubprocessFlags.NONE);
        } catch (error) {
            console.error(`[ramguard] could not terminate ${group.name}: ${error}`);
        }
    }

    _notify(title, body, urgency) {
        if (!this._notificationSource) {
            this._notificationSource = new MessageTray.Source({
                title: 'RAM Guard',
                icon: new Gio.ThemedIcon({name: 'utilities-system-monitor-symbolic'}),
            });
            this._notificationSource.connect('destroy', () => {
                this._notificationSource = null;
            });
            Main.messageTray.add(this._notificationSource);
        }

        const notification = new MessageTray.Notification({
            source: this._notificationSource,
            title,
            body,
        });
        notification.urgency = urgency;
        this._notificationSource.addNotification(notification);
        return notification;
    }

    destroy() {
        this._stopTicking();
        this._stopWatchingPressure();
        this._vramProbe?.cancel();
        this._vramProbe = null;
        this._disarmAllRows();
        this._settings.disconnectObject(this);
        this._notificationSource?.destroy();
        this._notificationSource = null;
        super.destroy();
    }
});

export default class RamGuardExtension extends Extension {
    enable() {
        this._indicator = new RamGuardIndicator(this);
        Main.panel.addToStatusArea(this.uuid, this._indicator);
        this._indicator.start();
    }

    disable() {
        this._indicator?.destroy();
        this._indicator = null;
    }
}
