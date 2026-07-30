import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

function bindCombo(settings, key, row, values) {
    row.selected = Math.max(values.indexOf(settings.get_string(key)), 0);
    row.connect('notify::selected', () => settings.set_string(key, values[row.selected]));
    settings.connect(`changed::${key}`, () => {
        const index = values.indexOf(settings.get_string(key));
        if (index >= 0 && index !== row.selected)
            row.selected = index;
    });
}

function spinRow(settings, key, title, subtitle, lower, upper, step = 1) {
    const row = new Adw.SpinRow({
        title,
        subtitle,
        adjustment: new Gtk.Adjustment({lower, upper, step_increment: step}),
    });
    settings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
    return row;
}

export default class RamGuardPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        const page = new Adw.PreferencesPage();

        const panel = new Adw.PreferencesGroup({title: 'Top bar'});

        const textRow = new Adw.ComboRow({
            title: 'Reading',
            subtitle: 'Which number sits next to the meter',
            model: new Gtk.StringList({
                strings: ['Percent used', 'Memory used', 'Memory available', 'Meter only'],
            }),
        });
        bindCombo(settings, 'panel-text', textRow, ['percent', 'used', 'available', 'none']);
        panel.add(textRow);

        const meterRow = new Adw.SwitchRow({
            title: 'Meter',
            subtitle: 'The fill bar under the reading',
        });
        settings.bind('show-meter', meterRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        panel.add(meterRow);

        panel.add(spinRow(settings, 'refresh-interval', 'Refresh',
            'Seconds between readings', 1, 15));
        page.add(panel);

        const guard = new Adw.PreferencesGroup({
            title: 'Guard',
            description: 'The shell can only react while it is still being scheduled. ' +
                'Keep earlyoom installed as the backstop for a hard freeze.',
        });

        const guardRow = new Adw.SwitchRow({
            title: 'Memory guard',
            subtitle: 'Watch for low memory and step in',
        });
        settings.bind('guard-enabled', guardRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        guard.add(guardRow);

        guard.add(spinRow(settings, 'warn-threshold', 'Warn at',
            'Percent of memory used', 50, 99));
        guard.add(spinRow(settings, 'critical-threshold', 'Act at',
            'Percent of memory used', 60, 100));
        guard.add(spinRow(settings, 'stall-threshold', 'Stall limit',
            'Percent of the last ten seconds spent stalled on memory', 1, 100));

        const actionRow = new Adw.ComboRow({
            title: 'When it acts',
            model: new Gtk.StringList({
                strings: ['Notify with a quit button', 'Quit the largest app'],
            }),
        });
        bindCombo(settings, 'guard-action', actionRow, ['notify', 'terminate']);
        guard.add(actionRow);
        page.add(guard);

        const protection = new Adw.PreferencesGroup({
            title: 'Never quit',
            description: 'Comma-separated process names. A trailing dash matches any ' +
                'name starting with it, so gsd- covers every settings daemon.',
        });

        const protectedRow = new Adw.EntryRow({title: 'Protected', show_apply_button: true});
        protectedRow.text = settings.get_strv('protected-processes').join(', ');
        protectedRow.connect('apply', () => {
            const names = protectedRow.text
                .split(',')
                .map(name => name.trim())
                .filter(name => name.length > 0);
            settings.set_strv('protected-processes', names);
        });
        protection.add(protectedRow);
        page.add(protection);

        window.add(page);
    }
}
