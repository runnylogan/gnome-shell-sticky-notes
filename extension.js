// SPDX-License-Identifier: GPL-2.0-or-later
// SPDX-FileCopyrightText: 2026 runnylogan
// Sticky Notes — GNOME Shell 50–51 (with Markdown rendering)
// Notes live in a layer above windows and below the top panel (or, with Keep
// On Top off, on the desktop beneath every window), are hidden in
// the Overview, and are stored in ~/.local/share/sticky-notes/notes.json (or
// a folder chosen in Preferences, which a sync tool can share).

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import Pango from 'gi://Pango';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import {Extension, InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';

import {fromLiveBullets, liveSpans, render, toLiveBullets, toggleTask} from './markdown.js';

const COLOURS = ['yellow', 'green', 'blue', 'pink', 'purple', 'grey'];
const MIN_W = 160;
const MIN_H = 110;
const DEFAULT_W = 240;
const DEFAULT_H = 200;
const SAVE_DELAY_MS = 600;
const CONFIRM_DELETE_MS = 3000;
const GAP = 16;            // spacing between notes when placing/arranging
const TILE_MAX_W = 420;    // tiled notes never grow beyond this
const TILE_MAX_H = 360;
const CASCADE_STEP = 36;
const HEADER_H = 28;      // note title bar: buttons and drag handle
const SELECT_MIN = 24;    // smallest uncovered patch that still takes a click
const HEADER_LEFT = 56;   // colour and new-note buttons, left of the drag handle
const HEADER_RIGHT = 32;  // close button, right of the drag handle
const BAR_CLEAR = 6;      // gap left below a title bar a note is gathered over
const ANIM_MS = 220;
const TRASH_MAX = 10;     // closed notes kept for 'Restore Closed'
const SYNC_DELAY_MS = 300; // wait for a sync tool to finish writing
const TOMBSTONE_DAYS = 60; // how long other computers are told a note was deleted

function workArea() {
    const index = Main.layoutManager.primaryIndex;
    return global.workspace_manager.get_active_workspace().get_work_area_for_monitor(index);
}

function intersects(a, b, gap = 0) {
    return a.x < b.x + b.w + gap && b.x < a.x + a.w + gap &&
           a.y < b.y + b.h + gap && b.y < a.y + a.h + gap;
}

function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(v, hi));
}

function monitorWorkAreas() {
    return Main.layoutManager.monitors.map((_, i) => Main.layoutManager.getWorkAreaForMonitor(i));
}

function fitNoteToWorkAreas(note, areas) {
    let bestVisible = 0;
    let bestDistance = Infinity;
    let best = null;
    for (const area of areas) {
        const x = clamp(note.x, area.x, area.x + area.width - note.w);
        const y = clamp(note.y, area.y, area.y + area.height - note.h);
        const visible = Math.min(note.w, area.width) * Math.min(note.h, area.height);
        const distance = (x - note.x) ** 2 + (y - note.y) ** 2;
        if (visible > bestVisible || (visible === bestVisible && distance < bestDistance)) {
            bestVisible = visible;
            bestDistance = distance;
            best = {x, y, w: Math.min(note.w, area.width), h: Math.min(note.h, area.height)};
        }
    }
    if (best)
        Object.assign(note, best);
}

function bounds(rects) {
    const x = Math.min(...rects.map(r => r.x));
    const y = Math.min(...rects.map(r => r.y));
    const x2 = Math.max(...rects.map(r => r.x + r.w));
    const y2 = Math.max(...rects.map(r => r.y + r.h));
    return {x, y, w: x2 - x, h: y2 - y};
}

// Stage coordinates of a gesture's first point, from its event (the
// gesture classes' own coordinate getters differ between GNOME versions).
function gesturePoint(gesture) {
    const [x, y] = gesture.get_point_event(0).get_coords();
    return {x, y};
}

// Character position in a ClutterText nearest the actor-relative point
// (lx, ly). coords_to_position() returns a byte offset on GNOME 50, while
// positions everywhere else count characters; read it both ways and keep
// whichever lands closer to the point, so either behaviour works.
function textPositionAt(ct, lx, ly) {
    const raw = ct.coords_to_position(lx, ly);
    if (raw <= 0)
        return raw;
    const bytes = new TextEncoder().encode(ct.get_text());
    const fromBytes = [...new TextDecoder().decode(bytes.slice(0, raw))].length;
    if (fromBytes === raw)
        return raw;
    const distance = pos => {
        const [ok, x, y, lineHeight] = ct.position_to_coords(pos);
        return ok ? Math.abs(y + lineHeight / 2 - ly) * 1000 + Math.abs(x - lx) : Infinity;
    };
    return distance(raw) < distance(fromBytes) ? raw : fromBytes;
}

// '<Super><Alt>n' -> 'Super+Alt+N', for showing a keybinding in the menu.
function shortcutLabel(accel) {
    if (!accel)
        return '';
    const names = {Primary: 'Ctrl', Control: 'Ctrl', Ctrl: 'Ctrl', Shift: 'Shift',
        Alt: 'Alt', Super: 'Super', Meta: 'Meta', Hyper: 'Hyper'};
    // Same modifier order as the preferences window (GTK's).
    const order = ['Shift', 'Ctrl', 'Alt', 'Super', 'Hyper', 'Meta'];
    const mods = [...accel.matchAll(/<(\w+)>/g)].map(m => names[m[1]] ?? m[1])
        .sort((x, y) => order.indexOf(x) - order.indexOf(y));
    let key = accel.replace(/<\w+>/g, '');
    key = key.length === 1 ? key.toUpperCase() : key.charAt(0).toUpperCase() + key.slice(1);
    return [...mods, key].join('+');
}

// Byte offset of every UTF-16 index in text (Pango attributes use bytes).
// A one-line layout of text in a ClutterText's font, without its styling.
// Rounding every glyph to a whole logical pixel spaces letters unevenly at
// fractional scales such as 125%; let them sit at their true positions.
function smoothText(ct) {
    ct.get_pango_context()?.set_round_glyph_positions?.(false);
}

function plainLayout(ct, text) {
    const layout = ct.get_layout()?.copy();
    if (!layout)
        return null;
    layout.set_attributes(null);
    layout.set_width(-1);
    layout.set_text(text, -1);
    return layout;
}

function pangoRect(x, y, width, height) {
    return Object.assign(new Pango.Rectangle(), {x, y, width, height});
}

function byteOffsets(text) {
    const offsets = new Array(text.length + 1);
    let bytes = 0;
    for (let i = 0; i < text.length; i++) {
        offsets[i] = bytes;
        const c = text.charCodeAt(i);
        if (c >= 0xd800 && c < 0xdc00 && i + 1 < text.length) {
            offsets[++i] = bytes;   // surrogate pair: one 4-byte character
            bytes += 4;
        } else {
            bytes += c < 0x80 ? 1 : c < 0x800 ? 2 : 3;
        }
    }
    offsets[text.length] = bytes;
    return offsets;
}

// Mix two Cogl/Clutter colours; t = 0 gives a, 1 gives b. 16-bit channels.
function mixColour(a, b, t) {
    return ['red', 'green', 'blue'].map(c => Math.round((a[c] + (b[c] - a[c]) * t) * 257));
}

// Restyling costs grow with the note; past this, long notes edit as plain
// source so typing stays responsive.
const LIVE_MAX_CHARS = 5000;
const LIVE_HEADING_SCALE = [1.44, 1.2, 1, 1, 1, 1];   // as x-large, large, medium
const LIVE_LINK = [0x1a, 0x5f, 0xb4].map(c => c * 257);
const LIVE_BOX_SCALE = 1.5;   // checkboxes, as BOX_SIZE in markdown.js

// ---- snapping

const SNAP_DISTANCE = 16;   // how close an edge must be to snap to a target
const SNAP_NEAR = 64;       // notes this close on the other axis are targets

// Snap a note's rect r (moved, or resized from its bottom-right corner) to
// other notes and, if edges, the work area's edges. Each axis snaps on its
// own to the nearest target within SNAP_DISTANCE: alongside another note
// (GAP apart), or lined up with one of its edges. Returns the snapped rect
// and the guide lines to show for it.
function snapRect(r, others, area, {resize = false, edges = true} = {}) {
    const out = {...r};
    const guides = [];
    const axes = [
        {pos: 'x', size: 'w', cross: 'y', crossSize: 'h'},
        {pos: 'y', size: 'h', cross: 'x', crossSize: 'w'},
    ];
    for (const {pos, size, cross, crossSize} of axes) {
        const min = size === 'w' ? MIN_W : MIN_H;
        // The edge being placed: the start when moving, the end when resizing.
        const edge = resize ? r[pos] + r[size] : r[pos];
        const targets = [];   // {edge, line, from} — line is where to draw the guide
        for (const o of others) {
            const gap = Math.max(o[cross] - (r[cross] + r[crossSize]), r[cross] - (o[cross] + o[crossSize]));
            if (gap > SNAP_NEAR)
                continue;
            const start = o[pos], end = o[pos] + o[size];
            if (resize) {
                targets.push({edge: end, line: end, from: o});
                targets.push({edge: start - GAP, line: start - GAP / 2, from: o});
            } else {
                targets.push({edge: start, line: start, from: o});
                targets.push({edge: end - r[size], line: end, from: o});
                targets.push({edge: end + GAP, line: end + GAP / 2, from: o});
                targets.push({edge: start - GAP - r[size], line: start - GAP / 2, from: o});
            }
        }
        if (edges) {
            // Guides for screen edges sit just inside the edge, so they show.
            const start = area[pos], end = area[pos] + area[size];
            targets.push({edge: resize ? end : end - r[size], line: end - 1, from: null});
            if (!resize)
                targets.push({edge: start, line: start + 1, from: null});
        }
        let best = null;
        for (const t of targets) {
            const d = Math.abs(t.edge - edge);
            if (d <= SNAP_DISTANCE && (!best || d < Math.abs(best.edge - edge)))
                best = t;
        }
        if (!best)
            continue;
        if (resize)
            out[size] = Math.max(min, Math.round(best.edge - r[pos]));
        else
            out[pos] = Math.round(best.edge);
        best.axis = {pos, size, cross, crossSize};
        guides.push(best);
    }
    // Draw each guide along the other axis, spanning both notes (or the
    // whole work area for a screen edge), using the snapped rect.
    const lines = guides.map(({line, from, axis: {pos, cross, crossSize}}) => {
        const a = from ? Math.min(out[cross], from[cross]) : area[cross];
        const b = from
            ? Math.max(out[cross] + out[crossSize], from[cross] + from[crossSize])
            : area[cross] + area[crossSize];
        return pos === 'x'
            ? {x: Math.round(line), y: a, w: 0, h: b - a}
            : {x: a, y: Math.round(line), w: b - a, h: 0};
    });
    return {rect: out, lines};
}

function setActorCursor(actor, ...names) {
    // Per-actor cursors (as St.Entry uses for its text cursor). Names are
    // tried in order; fail quietly if this Clutter lacks them.
    try {
        for (const name of names) {
            const type = Clutter.CursorType?.[name];
            if (type !== undefined) {
                actor.set_cursor_type(type);
                return;
            }
        }
    } catch (_e) {}
}

// ---------------------------------------------------------------- storage

// The notes themselves (title, text, colour, font) are kept in notes.json, in a folder
// that may be shared between computers by a sync tool (Syncthing, Nextcloud
// and the like). Everything about how they're laid out on this computer's
// screens (positions, sizes, stacking, shown or hidden) is kept beside it in
// a layout.json that always stays local.

const SHARED_FIELDS = ['id', 'title', 'text', 'colour', 'monospace', 'modified'];
// Copies a sync tool leaves when two computers changed notes.json at once:
// Syncthing's notes.sync-conflict-….json, Nextcloud's and Dropbox's
// 'notes (… conflicted copy …).json'.
const CONFLICT_RE = /^notes[ .].*conflict.*\.json$/i;

function sharedNote(data) {
    return Object.fromEntries(SHARED_FIELDS.map(k => [k, data[k]]));
}

function closedTime(data) {
    return Date.parse(data.closedAt ?? '') || 0;
}

// Combine two copies of the shared notes. Each note keeps whichever copy was
// changed last (this computer's on a tie), and a note deleted on either goes
// unless it was changed after that. Closed notes are pooled, minus any that
// were reopened. Order follows `local`, with notes new to it at the end.
function mergeShared(local, other) {
    const deleted = {...local.deleted};
    for (const [id, time] of Object.entries(other.deleted))
        deleted[id] = Math.max(deleted[id] ?? 0, time);
    const cutoff = Date.now() - TOMBSTONE_DAYS * 24 * 3600 * 1000;
    for (const [id, time] of Object.entries(deleted)) {
        if (time < cutoff)
            delete deleted[id];
    }

    const latest = new Map();
    for (const n of [...local.notes, ...other.notes]) {
        const prev = latest.get(n.id);
        if (!prev || (n.modified ?? 0) > (prev.modified ?? 0))
            latest.set(n.id, n);
    }
    const notes = [...latest.values()].filter(n => !((deleted[n.id] ?? -1) >= (n.modified ?? 0)));
    const open = new Set(notes.map(n => n.id));

    const closed = new Map();
    for (const t of [...local.trash, ...other.trash]) {
        const prev = closed.get(t.id);
        if (!open.has(t.id) && (!prev || closedTime(t) > closedTime(prev)))
            closed.set(t.id, t);
    }
    const trash = [...closed.values()]
        .sort((a, b) => closedTime(a) - closedTime(b))
        .slice(-TRASH_MAX);
    return {notes, trash, deleted};
}

// The shared file's contents in a fixed order, so two computers holding the
// same notes write the same bytes (and a sync tool sees nothing to send).
function sharedText(shared) {
    const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    const deleted = Object.fromEntries(Object.entries(shared.deleted).sort());
    return JSON.stringify({
        notes: shared.notes.map(sharedNote).sort(byId),
        trash: shared.trash,
        deleted,
    }, null, 2);
}

function normaliseShared(raw) {
    const list = v => (Array.isArray(v) ? v.filter(n => n && typeof n.id === 'string') : []);
    return {
        notes: list(raw.notes),
        trash: list(raw.trash),
        deleted: raw.deleted && typeof raw.deleted === 'object' ? raw.deleted : {},
        raw,
    };
}

class NoteStore {
    constructor(dir) {
        const local = GLib.build_filenamev([GLib.get_user_data_dir(), 'sticky-notes']);
        this._localDir = local;
        this._layoutPath = GLib.build_filenamev([local, 'layout.json']);
        this._dir = dir || local;
        this._path = GLib.build_filenamev([this._dir, 'notes.json']);
        this._seen = null;         // notes.json as last read or written here
        this._layoutSeen = null;
        this._monitor = null;
    }

    load() {
        const shared = this.readShared() ?? normaliseShared({});
        const layout = this._readJson(this._layoutPath) ?? {};
        // Before layout.json, notes.json held everything: take the layout
        // from it until the first save splits them.
        const from = Array.isArray(layout.notes) ? layout : shared.raw;
        const geometry = new Map((Array.isArray(from.notes) ? from.notes : [])
            .filter(g => g && typeof g.id === 'string')
            .map((g, i) => [g.id, {x: g.x, y: g.y, w: g.w, h: g.h, i}]));
        const order = n => geometry.get(n.id)?.i ?? Infinity;
        const notes = [...shared.notes]
            .sort((a, b) => order(a) - order(b))
            .map(n => {
                const {i: _i, ...g} = geometry.get(n.id) ?? {};
                return {...sharedNote(n), ...g};
            });
        return {
            visible: typeof from.visible === 'boolean' ? from.visible : true,
            arranged: from.arranged,
            savedLayout: from.savedLayout,
            lastColour: from.lastColour,
            notes,
            trash: shared.trash,
            deleted: shared.deleted,
        };
    }

    // notes.json as {notes, trash, deleted}, or null if there's none (or
    // it was unreadable, in which case it's moved aside). With
    // `changedOnly`, also null if it's what was last read or written here.
    readShared(changedOnly = false) {
        const text = this._readText(this._path);
        if (text === null || (changedOnly && text === this._seen))
            return null;
        this._seen = text;
        try {
            return normaliseShared(JSON.parse(text));
        } catch (e) {
            // Keep the unreadable file rather than overwriting it.
            const backup = `${this._path}.corrupt-${GLib.DateTime.new_now_local().format('%Y%m%d-%H%M%S')}`;
            GLib.rename(this._path, backup);
            console.error(`[sticky-notes] Could not read notes, moved to ${backup}: ${e}`);
            return null;
        }
    }

    // Conflicting copies of notes.json beside it, as [path, contents].
    // Unreadable ones are left alone.
    readConflicts() {
        const found = [];
        try {
            const dir = Gio.File.new_for_path(this._dir);
            const children = dir.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
            let info;
            while ((info = children.next_file(null))) {
                const name = info.get_name();
                if (!CONFLICT_RE.test(name))
                    continue;
                const path = GLib.build_filenamev([this._dir, name]);
                try {
                    found.push([path, normaliseShared(JSON.parse(this._readText(path)))]);
                } catch (e) {
                    console.error(`[sticky-notes] Could not read ${path}: ${e}`);
                }
            }
            children.close(null);
        } catch (_e) {}   // no folder yet
        return found;
    }

    // Write notes.json if it has changed. Returns false if it couldn't be.
    writeShared(shared) {
        const text = sharedText(shared);
        if (text === this._seen)
            return true;
        if (!this._write(this._dir, this._path, text))
            return false;
        this._seen = text;
        return true;
    }

    writeLayout(state) {
        const text = JSON.stringify({
            visible: state.visible,
            arranged: state.arranged,
            savedLayout: state.savedLayout,
            lastColour: state.lastColour,
            notes: state.notes.map(({id, x, y, w, h}) => ({id, x, y, w, h})),
        }, null, 2);
        if (text !== this._layoutSeen && this._write(this._localDir, this._layoutPath, text))
            this._layoutSeen = text;
    }

    // Call `callback` when notes.json, or a conflicting copy of it, appears
    // or changes. Only sees changes made through this computer's file
    // system (a sync tool writing the folder), not ones made on a network
    // share by another computer.
    monitor(callback) {
        try {
            GLib.mkdir_with_parents(this._dir, 0o700);
            this._monitor = Gio.File.new_for_path(this._dir)
                .monitor_directory(Gio.FileMonitorFlags.WATCH_MOVES, null);
        } catch (e) {
            console.error(`[sticky-notes] Can't watch ${this._dir} for changes: ${e}`);
            return;
        }
        const ours = file => {
            const name = file?.get_basename();
            return name === 'notes.json' || CONFLICT_RE.test(name ?? '');
        };
        this._monitor.connect('changed', (_m, file, other) => {
            if (ours(file) || ours(other))
                callback();
        });
    }

    destroy() {
        this._monitor?.cancel();
        this._monitor = null;
    }

    _readText(path) {
        try {
            const [, bytes] = GLib.file_get_contents(path);
            return new TextDecoder().decode(bytes);
        } catch (_e) {
            return null;   // not there (yet)
        }
    }

    _readJson(path) {
        try {
            const text = this._readText(path);
            return text === null ? null : JSON.parse(text);
        } catch (e) {
            console.error(`[sticky-notes] Could not read ${path}: ${e}`);
            return null;
        }
    }

    _write(dir, path, text) {
        try {
            GLib.mkdir_with_parents(dir, 0o700);
            GLib.file_set_contents(path, text);
            return true;
        } catch (e) {
            console.error(`[sticky-notes] Could not save ${path}: ${e}`);
            return false;
        }
    }
}

// ------------------------------------------------------------------- note

class Note {
    constructor(manager, data) {
        this._manager = manager;
        this.data = data;
        this._drag = null;
        this._grab = null;
        this._confirmId = 0;

        this.actor = new St.BoxLayout({
            style_class: 'sticky-note',
            orientation: Clutter.Orientation.VERTICAL,
            reactive: true,
            x: data.x,
            y: data.y,
            width: data.w,
            height: data.h,
        });
        this._applyColour();
        this.applyFont();

        // Header: [colour][font][new][title]  drag area  [delete]
        const header = new St.BoxLayout({style_class: 'sticky-note-header', x_expand: true});

        const colourBtn = this._button('color-select-symbolic', 'Change colour');
        colourBtn.connect('clicked', () => this._cycleColour());

        const newBtn = this._button('list-add-symbolic', 'New note');
        newBtn.connect('clicked', () => this._manager.newNote(this));

        const titleBtn = this._button('document-edit-symbolic', 'Set title');
        titleBtn.connect('clicked', () => this._editTitle());

        const fontBtn = this._button('font-x-generic-symbolic', 'Switch between monospace and normal font');
        fontBtn.connect('clicked', () => this._toggleFont());

        const dragArea = new St.BoxLayout({
            style_class: 'sticky-note-drag',
            reactive: true,
            x_expand: true,
        });
        this._dragArea = dragArea;
        this._title = new St.Label({
            style_class: 'sticky-note-title',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._title.clutter_text.set_ellipsize(Pango.EllipsizeMode.END);
        dragArea.add_child(this._title);
        this._syncTitle();
        setActorCursor(dragArea, 'MOVE', 'GRAB', 'FLEUR');
        this._makeDraggable(dragArea, (dx, dy, s) => {
            const areas = monitorWorkAreas();
            const px = s.px + dx, py = s.py + dy;
            const target = areas.find(a => px >= a.x && px < a.x + a.width &&
                py >= a.y && py < a.y + a.height);
            this._fitGeometry({x: s.x + dx, y: s.y + dy, w: s.w, h: s.h}, target ? [target] : areas);
        }, false);

        this._deleteBtn = this._button('window-close-symbolic', 'Delete note');
        this._deleteBtn.connect('clicked', () => this._onDelete());

        header.add_child(colourBtn);
        header.add_child(fontBtn);
        header.add_child(newBtn);
        header.add_child(titleBtn);
        header.add_child(dragArea);
        header.add_child(this._deleteBtn);

        // Body: scrollable multi-line entry
        this._entry = new St.Entry({
            style_class: 'sticky-note-text',
            can_focus: true,
            x_expand: true,
        });
        const ct = this._entry.clutter_text;
        smoothText(ct);
        ct.set_single_line_mode(false);
        ct.set_activatable(false);
        ct.set_line_wrap(true);
        ct.set_line_wrap_mode(Pango.WrapMode.WORD_CHAR);
        ct.set_text(data.text ?? '');
        ct.connect('text-changed', () => {
            if (this._swappingBullets)
                return;
            // Live bullets (•) are only for show: always save plain '-'.
            const text = fromLiveBullets(ct.get_text());
            if (text !== this.data.text) {
                this.data.text = text;
                this.data.modified = Date.now();
            }
            this._syncHint();
            this._syncLiveStyle(true);
            this._syncTextHeight();
            this.restartBlink();
            this._manager.scheduleSave();
        });
        ct.connect('cursor-changed', () => {
            if (this._swappingBullets)
                return;
            this.restartBlink();
            if (this._syncLiveStyle())
                this._syncTextHeight();
        });
        const keys = new Clutter.KeyController();
        keys.connect('key-press', () => {
            const [, symbol] = keys.get_key();
            if (symbol === Clutter.KEY_Escape) {
                this._manager.releaseFocus();
                return Clutter.EVENT_STOP;
            }
            // GNOME 51's ClutterText no longer inserts a newline for Enter
            // (it now skips control characters), so insert it here on both.
            if (symbol === Clutter.KEY_Return || symbol === Clutter.KEY_KP_Enter ||
                symbol === Clutter.KEY_ISO_Enter) {
                ct.delete_selection();
                ct.insert_unichar('\n');
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        ct.add_action(keys);

        // Rendered Markdown, shown whenever the note isn't being edited.
        this._view = new St.Label({
            style_class: 'sticky-note-view',
            x_expand: true,
            reactive: true,
        });
        const vt = this._view.clutter_text;
        smoothText(vt);
        vt.set_line_wrap(true);
        vt.set_line_wrap_mode(Pango.WrapMode.WORD_CHAR);
        vt.set_ellipsize(Pango.EllipsizeMode.NONE);
        const viewClick = new Clutter.ClickGesture({
            required_button: Clutter.BUTTON_PRIMARY,
            recognize_on_press: true,
        });
        viewClick.connect('recognize', () => this._onViewClick(viewClick));
        this._view.add_action(viewClick);
        this._tasks = new Map();

        const content = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        // The placeholder sits over the top of the text area and ignores
        // clicks, so they reach the text underneath.
        this._hint = new St.Label({
            style_class: 'sticky-note-hint',
            text: 'Write something…',
            reactive: false,
            // BinLayout only honours alignment for expanding children.
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.START,
            y_align: Clutter.ActorAlign.START,
        });
        const editor = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            x_expand: true,
        });
        editor.add_child(this._entry);
        editor.add_child(this._hint);
        this._editor = editor;
        content.add_child(editor);
        content.add_child(this._view);

        this._scroll = new St.ScrollView({
            style_class: 'sticky-note-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            x_expand: true,
            y_expand: true,
            reactive: true,
        });
        // GNOME 51 adds touch drag-to-scroll, which competes with text
        // selection. Plain assignment is a harmless no-op on GNOME 50, where
        // the property doesn't exist (as a constructor property it throws).
        this._scroll.enable_touch_scrolling = false;
        this._scroll.set_child(content);
        // ClutterText only takes clicks on its characters, so clicks on the
        // empty space around them (all of an empty note) land here: focus
        // the note with the cursor nearest the click. Clicks on the text
        // itself are left to the entry.
        const offText = gesture => {
            const event = gesture.get_point_event(0);
            const target = event ? global.stage.get_event_actor(event) : null;
            const ct = this._entry.clutter_text;
            return !(target && (target === ct || this._view.contains(target)));
        };
        const click = new Clutter.ClickGesture();
        click.connect('may-recognize', () => offText(click));
        click.connect('recognize', () => this._onBodyClick(click));
        this._scroll.add_action(click);
        // Likewise, a drag that starts in that space selects text, from the
        // position nearest where it started to the one nearest the pointer.
        const drag = new Clutter.PanGesture();
        drag.connect('may-recognize', () => this.isEditing && offText(drag));
        drag.connect('recognize', () => {
            const pos = this._textPositionAt(drag.get_begin_centroid_abs());
            this.raise();
            ct.grab_key_focus();
            ct.set_cursor_position(pos);
            ct.set_selection_bound(pos);
        });
        drag.connect('pan-update', () => {
            ct.set_cursor_position(this._textPositionAt(drag.get_centroid_abs()));
        });
        this._scroll.add_action(drag);
        // Stretch the text to fill the visible body, so clicking or starting a
        // selection drag anywhere in the note lands in the text itself.
        const vadj = this._scroll.vadjustment;
        vadj.connect('notify::page-size', () => this._syncTextHeight());
        this._entry.connect('style-changed', () => this._syncTextHeight());
        // St resets the text's attributes on every style change (focus,
        // hover, zoom), so put the live styling back after it has.
        this._entry.connect_after('style-changed', () => this._syncLiveStyle(true));
        ct.connect('notify::width', () => {
            this._syncTextHeight();
            this._queueRules();
        });
        this._view.clutter_text.connect('notify::width', () => this._queueRules());

        // Keep the cursor in view while typing or moving through a long note.
        ct.connect('cursor-changed', () => this._ensureCursorVisible());
        vadj.connect('changed', () => this._ensureCursorVisible());

        // Footer: resize grip
        const footer = new St.BoxLayout({x_expand: true});
        footer.add_child(new St.Widget({x_expand: true}));
        const grip = new St.Label({
            style_class: 'sticky-note-grip',
            text: '◢',
            reactive: true,
        });
        setActorCursor(grip, 'SE_RESIZE', 'BOTTOM_RIGHT_CORNER');
        this._makeDraggable(grip, (dx, dy, s) => {
            this.actor.set_size(Math.max(MIN_W, s.w + dx), Math.max(MIN_H, s.h + dy));
        }, true);
        footer.add_child(grip);

        this.actor.add_child(header);
        this.actor.add_child(this._scroll);
        this.actor.add_child(footer);

        if (this.data.text?.trim())
            this.showRendered();
        else
            this._showEditor();
    }

    // ---- Markdown view / editor switching

    get isEditing() {
        return this._editor.visible;
    }

    _showEditor() {
        this._view.hide();
        this._editor.show();
        this._syncHint();
        this._syncLiveStyle(true);
    }

    // Live bullets: list markers on lines other than the cursor's are shown
    // as • / ◦ while Live Markdown is on, and as '-' otherwise. The text is
    // never changed from inside ClutterText's own signals (that breaks an
    // insert in progress, e.g. Enter), so the swap waits for an idle moment.
    _queueBullets() {
        if (this._bulletsId)
            return;
        this._bulletsId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._bulletsId = 0;
            const ct = this._entry.clutter_text;
            const text = ct.get_text();
            let target = fromLiveBullets(text);
            if (this._manager.liveMarkdown && this.isEditing && text.length <= LIVE_MAX_CHARS) {
                const pos = ct.get_cursor_position();
                const chars = [...text];
                const cursorLine = (pos < 0 ? chars : chars.slice(0, pos))
                    .filter(c => c === '\n').length;
                target = toLiveBullets(text, cursorLine);
            }
            if (this._setBullets(target)) {
                this._syncLiveStyle(true);
                this._syncTextHeight();
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    // Swap list markers in the editor's text to match target, which differs
    // from it only by single-character marker swaps (- and • / ◦), so the
    // cursor and selection stay where they are. Returns true if it changed.
    _setBullets(target) {
        const ct = this._entry.clutter_text;
        const current = [...ct.get_text()];
        const wanted = [...target];
        if (current.length !== wanted.length || current.join('') === target)
            return false;
        const cursor = ct.get_cursor_position();
        const bound = ct.get_selection_bound();
        this._swappingBullets = true;
        try {
            current.forEach((c, i) => {
                if (c !== wanted[i]) {
                    ct.delete_text(i, i + 1);
                    ct.insert_text(wanted[i], i);
                }
            });
            ct.set_cursor_position(cursor);
            ct.set_selection_bound(bound);
        } finally {
            this._swappingBullets = false;
        }
        return true;
    }

    // ---- Live Markdown: while editing, style the source in place (lines
    // other than the cursor's look rendered, with the syntax tucked away).
    // Returns true if the styling changed.
    _syncLiveStyle(force = false) {
        const ct = this._entry.clutter_text;
        if (!this._manager.liveMarkdown || !this.isEditing ||
            ct.get_text().length > LIVE_MAX_CHARS) {
            this._queueBullets();
            if (!this._liveKey)
                return false;
            this._liveKey = null;
            // Back to plain text in the theme's colour, as St had it.
            try {
                const fg = this._entry.get_theme_node().get_foreground_color();
                const list = new Pango.AttrList();
                list.insert(Pango.attr_foreground_new(...mixColour(fg, fg, 0)));
                ct.set_attributes(list);
            } catch (_e) {
                ct.set_attributes(null);
            }
            return true;
        }
        const pos = ct.get_cursor_position();
        const chars = [...ct.get_text()];
        const before = pos < 0 ? chars : chars.slice(0, pos);
        const cursorLine = before.filter(c => c === '\n').length;
        this._queueBullets();
        const text = ct.get_text();
        const key = `${cursorLine}\n${Math.round(ct.width)}\n${text}`;
        if (!force && key === this._liveKey)
            return false;
        this._liveKey = key;

        let fg, bg;
        try {
            fg = this._entry.get_theme_node().get_foreground_color();
            bg = this.actor.get_theme_node().get_background_color();
        } catch (_e) {
            return false;
        }
        const bytes = byteOffsets(text);
        const list = new Pango.AttrList();
        const add = (attr, start, end) => {
            attr.start_index = bytes[start];
            attr.end_index = bytes[end];
            list.insert(attr);
        };
        const colour = (rgb, start, end) => add(Pango.attr_foreground_new(...rgb), start, end);
        // Replacing the attributes drops St's text colour, so restate it.
        colour(mixColour(fg, fg, 0), 0, text.length);
        const muted = mixColour(fg, bg, 0.55);
        // An invisible twin of the first character (see markdown.js) is
        // left at full size; the 2 is its UTF-16 length.
        const twin = text.codePointAt(0) >= 0xE0000 ? 2 : 0;
        this._liveRules = false;
        for (const span of liveSpans(text, new Set([cursorLine]))) {
            let {start, style} = span;
            const {end} = span;
            if (style === 'hide' && start === 0)
                start = twin;
            // Pango sizes every empty line (and the cursor on it) from the
            // styling at the very start of the text, so syntax there that
            // isn't a twin yet is muted rather than shrunk, or empty lines
            // get a dot of a cursor.
            if (style === 'hide' && start === 0)
                style = 'muted';
            switch (style) {
            case 'hide':
                // Shrink to almost nothing, in the note's own colour.
                add(Pango.attr_scale_new(0.05), start, end);
                colour(mixColour(bg, bg, 0), start, end);
                break;
            case 'muted':
                colour(muted, start, end);
                break;
            case 'bold':
                add(Pango.attr_weight_new(Pango.Weight.BOLD), start, end);
                break;
            case 'italic':
                add(Pango.attr_style_new(Pango.Style.ITALIC), start, end);
                break;
            case 'strike':
                add(Pango.attr_strikethrough_new(true), start, end);
                break;
            case 'code':
                add(Pango.attr_family_new('monospace'), start, end);
                add(Pango.attr_background_new(...mixColour(bg, {red: 0, green: 0, blue: 0}, 0.08)), start, end);
                break;
            case 'link':
                colour(LIVE_LINK, start, end);
                add(Pango.attr_underline_new(Pango.Underline.SINGLE), start, end);
                break;
            case 'box':
                // Drawn larger, as in the rendered view.
                add(Pango.attr_scale_new(LIVE_BOX_SCALE), start, end);
                break;
            case 'done':
                add(Pango.attr_strikethrough_new(true), start, end);
                colour(muted, start, end);
                break;
            case 'rule': {
                // A line across the note: the characters (all ASCII) become
                // empty boxes sharing its width, with a line struck through
                // them. The last box is left empty, as the line stops short
                // of it. (Letter spacing can't do this: Pango wraps the line
                // well before the spaced characters reach the edge.)
                const plain = plainLayout(ct, 'x');
                if (!plain || !(ct.width > 2)) {
                    colour(muted, start, end);
                    break;
                }
                const [, logical] = plain.get_extents();
                const box = width => pangoRect(0, -plain.get_baseline(), width, logical.height);
                const none = pangoRect(0, 0, 0, 0);
                const each = Math.floor((ct.width - 2) * Pango.SCALE / (end - start - 1));
                add(Pango.attr_shape_new(none, box(each)), start, end - 1);
                add(Pango.attr_shape_new(none, box(0)), end - 1, end);
                add(Pango.attr_strikethrough_new(true), start, end);
                add(Pango.attr_strikethrough_color_new(...muted), start, end);
                this._liveRules = true;
                break;
            }
            case 'quote':
                add(Pango.attr_style_new(Pango.Style.ITALIC), start, end);
                colour(muted, start, end);
                break;
            default: {
                const level = Number(style.slice(1));
                add(Pango.attr_weight_new(Pango.Weight.BOLD), start, end);
                add(Pango.attr_scale_new(LIVE_HEADING_SCALE[level - 1]), start, end);
            }
            }
        }
        ct.set_attributes(list);
        return true;
    }

    _syncHint() {
        this._hint.visible = !this._entry.clutter_text.get_text();
    }

    _syncTextHeight() {
        const page = Math.floor(this._scroll.vadjustment.page_size);
        if (!(page > 0))
            return;
        let vpad = 4;
        try {
            const node = this._entry.get_theme_node();
            vpad = node.get_vertical_padding() +
                node.get_border_width(St.Side.TOP) + node.get_border_width(St.Side.BOTTOM);
        } catch (_e) {}
        // Size the entry and its text together: at least the visible body,
        // and tall enough for all the text so the view can scroll. St.Entry
        // otherwise sizes itself to one line and centres the taller text on
        // it, pushing the top of the text out of view.
        const ct = this._entry.clutter_text;
        const h = Math.max(0, page - vpad);
        if (ct.min_height !== h)
            ct.min_height = h;
        const width = ct.width > 0 ? ct.width : -1;
        const [, textH] = ct.get_preferred_height(width);
        const entryH = Math.ceil(Math.max(h, textH) + vpad);
        if (this._entry.min_height !== entryH)
            this._entry.min_height = entryH;
    }

    _ensureCursorVisible() {
        const ct = this._entry.clutter_text;
        if (this._animating || !this.isEditing || !ct.has_key_focus())
            return;
        const vadj = this._scroll.vadjustment;
        let pos = ct.get_cursor_position();
        if (pos < 0)
            pos = [...ct.get_text()].length;
        const [ok, , cy, lineHeight] = ct.position_to_coords(pos);
        if (!ok)
            return;
        // Cursor position in the scrolled content's coordinates.
        const [, ctY] = ct.get_transformed_position();
        const [, viewY] = this._scroll.get_transformed_position();
        const top = ctY - viewY + vadj.value + cy;
        const bottom = top + lineHeight;
        if (top < vadj.value)
            vadj.value = Math.max(0, top);
        else if (bottom > vadj.value + vadj.page_size)
            vadj.value = Math.min(vadj.upper - vadj.page_size, bottom - vadj.page_size);
    }

    // ---- focus indication: darker border plus a blinking cursor

    setFocused(focused, zoom = false) {
        if (focused === this._focused)
            return;
        this._focused = focused;
        if (focused) {
            this.actor.add_style_class_name('focused');
            this.restartBlink();
            if (zoom)
                this._zoomLater();
        } else {
            this.actor.remove_style_class_name('focused');
            this._stopBlink();
            this._cancelZoomLater();
            this.zoomOut();
        }
    }

    // ---- Focus On Edit: temporarily enlarge and centre the note while
    // editing. Its saved position and size are left untouched.

    get zoomed() {
        return !!this._zoomed;
    }

    // Zoom once the click (or menu close) that gave the note focus has been
    // fully handled, so it doesn't race the text's own press handling.
    _zoomLater() {
        this._cancelZoomLater();
        this._zoomId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._zoomId = 0;
            if (this._focused && this._manager.zoomOnEdit)
                this.zoomIn();
            return GLib.SOURCE_REMOVE;
        });
    }

    _cancelZoomLater() {
        if (this._zoomId) {
            GLib.source_remove(this._zoomId);
            this._zoomId = 0;
        }
    }

    zoomIn() {
        if (this._zoomed)
            return;
        this._zoomed = true;
        this._setMovable(false);
        this.raise();
        const area = workArea();
        const w = Math.round(Math.min(area.width * 0.6, Math.max(this.data.w * 1.8, 560)));
        const h = Math.round(Math.min(area.height * 0.7, Math.max(this.data.h * 1.8, 420)));
        // Grow first, then switch to the larger text, so the text is never
        // laid out against a half-resized note.
        this._animateTo({
            x: Math.round(area.x + (area.width - w) / 2),
            y: Math.round(area.y + (area.height - h) / 2),
            width: w,
            height: h,
        }, () => {
            if (this._zoomed)
                this.actor.add_style_class_name('zoomed');
        });
    }

    zoomOut() {
        if (!this._zoomed)
            return;
        this._clearZoom();
        this._animateTo({x: this.data.x, y: this.data.y, width: this.data.w, height: this.data.h});
    }

    _clearZoom() {
        this._zoomed = false;
        this._setMovable(true);
        this.actor.remove_style_class_name('zoomed');
    }

    _setMovable(movable) {
        for (const pan of this._pans ?? [])
            pan.enabled = movable;
    }

    // While the note is animating, its text sizing and scroll-to-cursor
    // are paused; both are brought up to date once it has settled.
    _animateTo(target, onDone = null) {
        const gen = (this._animGen ?? 0) + 1;
        this._animGen = gen;
        this._animating = true;
        this.actor.remove_all_transitions();
        this.actor.ease({
            ...target,
            duration: ANIM_MS,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onStopped: () => {
                if (gen !== this._animGen)
                    return;
                this._animating = false;
                onDone?.();
                this._settle();
            },
        });
    }

    _setGeometry(target) {
        this._animGen = (this._animGen ?? 0) + 1;
        this._animating = false;
        this.actor.remove_all_transitions();
        this.actor.set(target);
        this._settle();
    }

    _settle() {
        this._syncTextHeight();
        if (!this.isEditing)
            return;
        // Scroll back to the top, then bring the cursor into view.
        this._scroll.vadjustment.value = 0;
        this._ensureCursorVisible();
        this.restartBlink();
    }

    restartBlink() {
        this._stopBlink();
        if (!this._focused)
            return;
        const ct = this._entry.clutter_text;
        ct.cursor_visible = true;
        const blink = this._manager.blinkSettings;
        if (!blink.enabled)
            return;
        const half = Math.max(100, Math.round(blink.time / 2));
        const deadline = GLib.get_monotonic_time() + blink.timeout * 1000000;
        this._blinkId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, half, () => {
            if (GLib.get_monotonic_time() > deadline) {
                ct.cursor_visible = true;
                this._blinkId = 0;
                return GLib.SOURCE_REMOVE;
            }
            // ClutterText paints the selection with the cursor, so hold
            // steady while something is selected. (Positions can't be
            // compared for this: -1 means the end of the text in both.)
            if (ct.get_selection())
                ct.cursor_visible = true;
            else
                ct.cursor_visible = !ct.cursor_visible;
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopBlink() {
        if (this._blinkId) {
            GLib.source_remove(this._blinkId);
            this._blinkId = 0;
        }
    }

    showRendered() {
        const text = this.data.text ?? '';
        if (!text.trim()) {
            // Nothing to render: leave the empty editor (with its hint) showing.
            this._showEditor();
            return;
        }
        this._ruleCount = this._ruleChars();
        const {markup, tasks, rules} = render(text, this._ruleCount);
        this._viewRules = rules;
        this._tasks = tasks;
        let ok = false;
        try {
            // Validate first; malformed markup would blank the label.
            [ok] = Pango.parse_markup(markup, -1, '_');
        } catch (_e) {}
        if (ok) {
            this._view.clutter_text.set_markup(markup);
        } else {
            this._tasks = new Map();
            this._view.clutter_text.set_text(text);
        }
        this._editor.hide();
        this._view.show();
        this._syncLiveStyle();
    }

    // How many '─' fit across the rendered view, so a rule spans the note.
    _ruleChars() {
        const vt = this._view.clutter_text;
        const w = (plainLayout(vt, '─'.repeat(10))?.get_pixel_size()[0] ?? 0) / 10;
        return vt.width > 0 && w > 0 ? Math.max(3, Math.floor((vt.width - 2) / w)) : 24;
    }

    // Rules span the note, so redraw them when its width changes (once
    // allocation is over).
    _queueRules() {
        if (this._rulesId || !(this.isEditing ? this._liveRules : this._viewRules))
            return;
        this._rulesId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._rulesId = 0;
            if (!this.isEditing) {
                if (this._ruleChars() !== this._ruleCount)
                    this.showRendered();
            } else if (this._syncLiveStyle()) {
                this._syncTextHeight();
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    // Text position nearest a stage point (-1, the end, if it can't be mapped).
    _textPositionAt(point) {
        const ct = this._entry.clutter_text;
        try {
            const [ok, lx, ly] = ct.transform_stage_point(point.x, point.y);
            if (ok)
                return textPositionAt(ct, lx, ly);
        } catch (e) {
            console.debug(`[sticky-notes] point mapping failed: ${e}`);
        }
        return -1;
    }

    _onBodyClick(gesture) {
        if (!this.isEditing) {
            this.focus();
            return;
        }
        const ct = this._entry.clutter_text;
        const pos = this._textPositionAt(gesturePoint(gesture));
        this.raise();
        ct.grab_key_focus();
        ct.set_cursor_position(pos);
        ct.set_selection_bound(pos);
    }

    _onViewClick(gesture) {
        // Work out which displayed line/column was clicked.
        let line = -1, column = -1;
        try {
            const point = gesturePoint(gesture);
            const vt = this._view.clutter_text;
            const [ok, lx, ly] = vt.transform_stage_point(point.x, point.y);
            if (ok) {
                const pos = textPositionAt(vt, lx, ly);
                const before = [...vt.get_text()].slice(0, pos).join('').split('\n');
                line = before.length - 1;
                column = [...before[before.length - 1]].length;
            }
        } catch (e) {
            console.debug(`[sticky-notes] click mapping failed: ${e}`);
        }

        // Clicking a checkbox ticks it without leaving the rendered view.
        const task = this._tasks.get(line);
        if (task && column >= task.column && column <= task.column + 1) {
            this._entry.clutter_text.set_text(toggleTask(this.data.text, task.line));
            this.showRendered();
            return;
        }
        this.focus(line);
    }

    // A note without its own choice follows the "Monospace font" setting.
    applyFont() {
        if (this.data.monospace ?? this._manager.monospace)
            this.actor.add_style_class_name('monospace');
        else
            this.actor.remove_style_class_name('monospace');
    }

    _toggleFont() {
        this.data.monospace = !(this.data.monospace ?? this._manager.monospace);
        this.data.modified = Date.now();
        this.applyFont();
        this._syncTextHeight();
        this._manager.scheduleSave();
    }

    _button(iconName, label) {
        return new St.Button({
            style_class: 'sticky-note-button',
            can_focus: true,
            accessible_name: label,
            child: new St.Icon({icon_name: iconName, style_class: 'sticky-note-icon'}),
        });
    }

    _makeDraggable(handle, onMove, resize) {
        const pan = new Clutter.PanGesture();
        pan.set_begin_threshold(0);
        this._pans ??= [];
        this._pans.push(pan);
        // Work in absolute stage coordinates: the handle moves with the
        // note, so actor-relative deltas would stay near zero.
        pan.connect('recognize', () => {
            this.raise();
            const start = pan.get_begin_centroid_abs();
            const [w, h] = this.actor.get_size();
            this._drag = {px: start.x, py: start.y, x: this.actor.x, y: this.actor.y, w, h};
            this._grab = global.stage.grab(handle);
        });
        pan.connect('pan-update', () => {
            if (!this._drag)
                return;
            const now = pan.get_centroid_abs();
            onMove(now.x - this._drag.px, now.y - this._drag.py, this._drag);
            this._manager.previewSnap(this, resize);
        });
        const finish = () => {
            if (!this._drag)
                return;
            this._endDrag();
            this._manager.applySnap(this, resize);
            this.clampToScreen();
            this._syncGeometry();
            this._manager.noteMovedByHand();
        };
        pan.connect('end', finish);
        try {
            pan.connect('cancel', finish);
        } catch (_e) {}
        handle.add_action(pan);
    }

    _syncTitle() {
        const title = this.data.title ?? '';
        this._title.text = title;
        this._title.visible = !!title;
    }

    // Replace the title with an entry until Enter, Esc or leaving it.
    _editTitle() {
        if (this._titleEntry)
            return;
        this.raise();
        const entry = new St.Entry({
            style_class: 'sticky-note-title-entry',
            can_focus: true,
            x_expand: true,
            text: this.data.title ?? '',
            hint_text: 'Title',
        });
        const ct = entry.clutter_text;
        let done = false;
        const finish = (save, release) => {
            if (done)
                return;
            done = true;
            if (save)
                this._setTitle(ct.get_text().trim());
            this._titleEntry = null;
            entry.destroy();
            this._title.visible = !!this.data.title;
            if (release)
                this._manager.releaseFocus();
        };
        ct.connect('key-focus-out', () => finish(true, false));
        const keys = new Clutter.KeyController();
        keys.connect('key-press', () => {
            const [, symbol] = keys.get_key();
            if (symbol === Clutter.KEY_Escape) {
                finish(false, true);
                return Clutter.EVENT_STOP;
            }
            if (symbol === Clutter.KEY_Return || symbol === Clutter.KEY_KP_Enter ||
                symbol === Clutter.KEY_ISO_Enter) {
                finish(true, true);
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        ct.add_action(keys);
        this._titleEntry = entry;
        this._title.hide();
        this._dragArea.insert_child_below(entry, null);
        ct.grab_key_focus();
        ct.set_selection(0, -1);
    }

    _setTitle(title) {
        if (title === (this.data.title ?? ''))
            return;
        this.data.title = title || undefined;
        this.data.modified = Date.now();
        this._syncTitle();
        this._manager.scheduleSave();
    }

    _endDrag() {
        this._drag = null;
        this._grab?.dismiss();
        this._grab = null;
    }

    _syncGeometry() {
        const [w, h] = this.actor.get_size();
        Object.assign(this.data, {
            x: Math.round(this.actor.x),
            y: Math.round(this.actor.y),
            w: Math.round(w),
            h: Math.round(h),
        });
        this._manager.scheduleSave();
    }

    _fitGeometry(rect, areas) {
        fitNoteToWorkAreas(rect, areas);
        this.actor.set_size(rect.w, rect.h);
        this.actor.set_position(rect.x, rect.y);
    }

    clampToScreen() {
        if (!this._zoomed) {
            const [w, h] = this.actor.get_size();
            this._fitGeometry({x: this.actor.x, y: this.actor.y, w, h}, monitorWorkAreas());
        }
    }

    _applyColour() {
        for (const c of COLOURS)
            this.actor.remove_style_class_name(`sticky-note-${c}`);
        if (!COLOURS.includes(this.data.colour))
            this.data.colour = COLOURS[0];
        this.actor.add_style_class_name(`sticky-note-${this.data.colour}`);
    }

    _cycleColour() {
        const i = COLOURS.indexOf(this.data.colour);
        this.data.colour = COLOURS[(i + 1) % COLOURS.length];
        this.data.modified = Date.now();
        this._applyColour();
        this._manager.scheduleSave();
    }

    // Take the text, colour and font from a newer copy of the note (from
    // another computer), keeping the cursor where it was if it's being edited.
    setContent({title, text, colour, monospace, modified}) {
        this.data.modified = modified;
        this.data.colour = colour;
        this._applyColour();
        this.data.monospace = monospace;
        this.applyFont();
        this._syncTextHeight();
        if (title !== this.data.title) {
            this.data.title = title;
            this._syncTitle();
        }
        if (text === this.data.text)
            return;
        // Set first, so the editor's change doesn't count as a new edit.
        this.data.text = text ?? '';
        const ct = this._entry.clutter_text;
        const cursor = ct.get_cursor_position();
        ct.set_text(this.data.text);
        const length = [...this.data.text].length;
        if (cursor >= 0 && cursor <= length) {
            ct.set_cursor_position(cursor);
            ct.set_selection_bound(cursor);
        }
        if (!this.isEditing || !ct.has_key_focus())
            this.showRendered();
    }

    _onDelete() {
        // Empty notes go immediately; others need a second click within 3 s.
        if (!this.data.text?.trim() || this._confirmId) {
            this._manager.deleteNote(this);
            return;
        }
        this._deleteBtn.add_style_class_name('confirm');
        this._confirmId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, CONFIRM_DELETE_MS, () => {
            this._confirmId = 0;
            this._deleteBtn.remove_style_class_name('confirm');
            return GLib.SOURCE_REMOVE;
        });
    }

    moveTo(geom, animate = true) {
        if (this._zoomed)
            this._clearZoom();
        Object.assign(this.data, {
            x: Math.round(geom.x), y: Math.round(geom.y),
            w: Math.round(geom.w), h: Math.round(geom.h),
        });
        const target = {x: this.data.x, y: this.data.y, width: this.data.w, height: this.data.h};
        if (animate)
            this._animateTo(target);
        else
            this._setGeometry(target);
    }

    raise() {
        this.actor.get_parent()?.set_child_above_sibling(this.actor, null);
    }

    // Switch to the editor; with a line number, put the cursor at its end.
    focus(line = -1) {
        this.raise();
        this._showEditor();
        const ct = this._entry.clutter_text;
        ct.grab_key_focus();
        let pos = -1;
        if (line >= 0) {
            const lines = (this.data.text ?? '').split('\n');
            if (line < lines.length) {
                pos = 0;
                for (let i = 0; i <= line; i++)
                    pos += [...lines[i]].length + (i < line ? 1 : 0);
            }
        }
        ct.set_cursor_position(pos);
        ct.set_selection_bound(pos);
    }

    destroy() {
        this._endDrag();
        this._stopBlink();
        if (this._bulletsId) {
            GLib.source_remove(this._bulletsId);
            this._bulletsId = 0;
        }
        if (this._rulesId) {
            GLib.source_remove(this._rulesId);
            this._rulesId = 0;
        }
        this._cancelZoomLater();
        this._titleEntry = null;
        this._animGen = (this._animGen ?? 0) + 1;
        if (this._confirmId) {
            GLib.source_remove(this._confirmId);
            this._confirmId = 0;
        }
        this.actor.destroy();
    }
}

// -------------------------------------------------------------- indicator

const Indicator = GObject.registerClass(
class StickyNotesIndicator extends PanelMenu.Button {
    _init(ext) {
        super._init(0.0, 'Sticky Notes');
        // Replace the default "any click opens the menu" behaviour:
        // left click shows/hides notes, right click opens the menu.
        this.remove_action(this._clickGesture);

        this._icon = new St.Icon({
            gicon: Gio.icon_new_for_string(`${ext.path}/icons/sticky-notes-symbolic.svg`),
            style_class: 'system-status-icon',
        });
        this.add_child(this._icon);

        const left = new Clutter.ClickGesture({required_button: Clutter.BUTTON_PRIMARY});
        left.connect('recognize', () => {
            this.menu.close();
            ext.togglePanel();
        });
        this.add_action(left);

        const right = new Clutter.ClickGesture({
            required_button: Clutter.BUTTON_SECONDARY,
            recognize_on_press: true,
        });
        right.connect('recognize', () => this.menu.toggle());
        this.add_action(right);

        this._newNote = this._addShortcutItem('New Note', () => ext.newNote());
        this._toggle = this._addShortcutItem('Show/Hide Notes',
            () => ext.setVisible(!ext.visible));
        this._undelete = this.menu.addAction('Restore Closed', () => ext.restoreClosed());
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem('Arrange'));
        this.menu.addAction('Tile', () => ext.arrange('tile'));
        this.menu.addAction('Cascade', () => ext.arrange('cascade'));
        this.menu.addAction('Gather', () => ext.arrange('gather'));
        this._restore = this.menu.addAction('Restore Layout', () => ext.restoreLayout());
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem('Options'));
        this._zoom = new PopupMenu.PopupSwitchMenuItem('Focus On Edit', false);
        this._zoom.connect('toggled', (_item, state) => {
            ext.zoomOnEdit = state;
        });
        this.menu.addMenuItem(this._zoom);
        this._live = new PopupMenu.PopupSwitchMenuItem('Live Markdown', false);
        this._live.connect('toggled', (_item, state) => {
            ext.liveMarkdown = state;
        });
        this.menu.addMenuItem(this._live);
        this._top = new PopupMenu.PopupSwitchMenuItem('Keep On Top', true);
        this._top.connect('toggled', (_item, state) => {
            ext.keepOnTop = state;
        });
        this.menu.addMenuItem(this._top);
        this._snap = new PopupMenu.PopupSwitchMenuItem('Snap Notes', false);
        this._snap.connect('toggled', (_item, state) => {
            ext.snapNotes = state;
        });
        this.menu.addMenuItem(this._snap);
        this.menu.addAction('Preferences…', () => ext.openPreferences());

        this.menu.connect('open-state-changed', (_m, open) => {
            if (open) {
                this._newNote.shortcut.text = ext.shortcut('new-note');
                this._toggle.shortcut.text = ext.shortcut('toggle-notes');
                this._restore.setSensitive(ext.canRestore);
                const n = ext.closedCount;
                this._undelete.label.text = n > 0
                    ? `Restore Closed (${n})`
                    : 'Restore Closed';
                this._undelete.setSensitive(n > 0);
                this._zoom.setToggleState(ext.zoomOnEdit);
                this._live.setToggleState(ext.liveMarkdown);
                this._top.setToggleState(ext.keepOnTop);
                this._snap.setToggleState(ext.snapNotes);
            }
        });
    }

    // A menu item with its keyboard shortcut shown on the right.
    _addShortcutItem(label, callback) {
        const item = this.menu.addAction(label, callback);
        item.shortcut = new St.Label({
            style_class: 'sticky-notes-shortcut',
            x_expand: true,
            x_align: Clutter.ActorAlign.END,
            y_align: Clutter.ActorAlign.CENTER,
            opacity: 150,   // dimmed, in whichever colour the menu text is
        });
        item.add_child(item.shortcut);
        return item;
    }

    sync(visible) {
        this._icon.opacity = visible ? 255 : 120;
    }
});

// -------------------------------------------------------------- extension

export default class StickyNotesExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._store = new NoteStore(this._storageDir());
        this._state = this._store.load();
        this._notes = new Map();
        this._saveId = 0;
        this._syncId = 0;
        this._signals = [];

        // Layer for all notes: above windows and below the top panel and its
        // menus, or on the desktop. Non-reactive, so clicks between notes
        // fall through to whatever is behind.
        this._layer = new Clutter.Actor({name: 'sticky-notes-layer', reactive: false});
        this._layerOnTop = null;
        this._placeLayer();

        const areas = monitorWorkAreas();
        for (const data of this._state.notes)
            this._addNote(data, areas);

        this._indicator = new Indicator(this);
        Main.panel.addToStatusArea(this.uuid, this._indicator);
        this._indicator.sync(this.visible);

        this._interface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        this._prevWindow = null;
        const mode = Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW;
        Main.wm.addKeybinding('toggle-notes', this._settings,
            Meta.KeyBindingFlags.NONE, mode, () => this.setVisible(!this.visible));
        Main.wm.addKeybinding('new-note', this._settings,
            Meta.KeyBindingFlags.NONE, mode, () => {
                if (Main.overview.visible)
                    Main.overview.hide();
                this.newNote();
            });

        // Bring a note to the front when its text gets focus.
        // Notes that lose focus go back to rendered Markdown.
        this._connect(global.stage, 'notify::key-focus', () => this._onKeyFocusChanged());
        this._connect(this._settings, 'changed::zoom-on-edit', () => this._onZoomSettingChanged());
        this._connect(this._settings, 'changed::keep-on-top', () => this._placeLayer());
        this._connect(this._settings, 'changed::monospace-font', () => {
            for (const note of this._notes.values()) {
                note.applyFont();
                note._syncTextHeight();
            }
        });
        // Windows opened, raised or lowered move the desktop layer's place.
        this._connect(global.display, 'restacked', () => this._restackDesktopLayer());
        this._windowOwner = {};
        for (const child of global.window_group.get_children())
            this._watchWindow(child);
        this._connect(global.window_group, 'child-added', (_group, child) => {
            this._watchWindow(child);
            this._restackDesktopLayer();
        });
        this._connect(this._settings, 'changed::live-markdown', () => {
            for (const note of this._notes.values()) {
                note._syncLiveStyle(true);
                note._syncTextHeight();
            }
        });
        // Clicking into any window hands the keyboard back to it.
        this._connect(global.display, 'notify::focus-window', () => {
            if (global.display.focus_window && this._focusedNote())
                global.stage.set_key_focus(null);
        });
        // Clicking anywhere else outside the notes (the desktop, the panel)
        // leaves the note, as Esc does. The click itself carries on.
        this._connect(global.stage, 'captured-event', (_stage, event) => {
            const type = event.type();
            if ((type === Clutter.EventType.BUTTON_PRESS ||
                 type === Clutter.EventType.TOUCH_BEGIN) && this._focusedNote()) {
                const target = global.stage.get_event_actor(event);
                if (!target || !this._layer.contains(target))
                    this.releaseFocus();
            }
            return Clutter.EVENT_PROPAGATE;
        });
        this._connect(Main.overview, 'showing', () => {
            this._overviewWorkspace = global.workspace_manager.get_active_workspace();
            this._syncLayer();
        });
        this._connect(Main.overview, 'hidden', () => {
            this._overviewWorkspace = null;
            this._syncLayer();
        });
        // In the Overview the notes layer is hidden; instead every workspace
        // preview and workspace thumbnail carries a live copy of it. GNOME
        // rebuilds those often (each time the Overview opens, and on every
        // touchpad gesture), so a copy is attached as each one is created.
        // Both classes are the same in GNOME 50 and 51, and are loaded lazily
        // so a change to either can only switch its copies off.
        this._previews = new Map();   // preview or thumbnail -> its copy
        this._injections = new InjectionManager();
        this._injectPreviews('workspace.js', 'WorkspaceBackground',
            bg => this._addBackgroundCopy(bg));
        this._injectPreviews('workspaceThumbnail.js', 'WorkspaceThumbnail',
            thumbnail => this._addThumbnailCopy(thumbnail));
        this._connect(Main.layoutManager, 'monitors-changed', () => {
            for (const note of this._notes.values())
                note.clampToScreen();
        });

        // Changes from other computers, via a sync tool or a moved folder.
        this._store.monitor(() => this._syncSoon());
        this._connect(this._settings, 'changed::storage-dir', () => this._moveStorage());
        this._syncSoon();   // conflicting copies left while logged out

        this._syncLayer();
    }

    disable() {
        Main.wm.removeKeybinding('toggle-notes');
        Main.wm.removeKeybinding('new-note');

        for (const [obj, id] of this._signals)
            obj.disconnect(id);
        this._signals = [];
        for (const child of global.window_group.get_children()) {
            if (child instanceof Meta.WindowActor && child.meta_window)
                child.meta_window.disconnectObject(this._windowOwner);
        }
        this._windowOwner = null;

        if (this._saveId) {
            GLib.source_remove(this._saveId);
            this._saveId = 0;
        }
        if (this._syncId) {
            GLib.source_remove(this._syncId);
            this._syncId = 0;
        }
        if (this._focusLaterId) {
            GLib.source_remove(this._focusLaterId);
            this._focusLaterId = 0;
        }
        this._saveNow();

        for (const note of this._notes.values()) {
            Main.layoutManager.untrackChrome(note.actor);
            note.destroy();
        }
        this._notes.clear();
        this._notes = null;

        this._injections.clear();
        this._injections = null;
        this._overviewWorkspace = null;
        if (this._syncLaterId) {
            GLib.source_remove(this._syncLaterId);
            this._syncLaterId = 0;
        }
        for (const copy of [...this._previews.values()])
            copy.destroy();
        this._previews = null;

        if (this._layerOnTop)
            Main.layoutManager.removeChrome(this._layer);
        this._layer.destroy();
        this._layer = null;
        this._guides = null;

        this._indicator.destroy();
        this._indicator = null;

        this._settings = null;
        this._interface = null;
        this._prevWindow = null;
        this._state = null;
        this._store.destroy();
        this._store = null;
    }

    get visible() {
        return this._state.visible;
    }

    shortcut(key) {
        return shortcutLabel(this._settings.get_strv(key)[0]);
    }

    get snapNotes() {
        return this._settings?.get_boolean('snap-notes') ?? false;
    }

    set snapNotes(value) {
        this._settings.set_boolean('snap-notes', value);
    }

    // ---- snapping (Snap Notes): guides while a note is dragged or
    // resized, and the snap itself when it's let go.

    _snapFor(note, resize) {
        if (!this.snapNotes || (resize && !this._settings.get_boolean('snap-resize')))
            return null;
        const [x, y] = note.actor.get_position();
        const [w, h] = note.actor.get_size();
        const others = [...this._notes.values()]
            .filter(n => n !== note && n.actor.visible)
            .map(n => {
                const [ox, oy] = n.actor.get_position();
                const [ow, oh] = n.actor.get_size();
                return {x: ox, y: oy, w: ow, h: oh};
            });
        const index = Main.layoutManager.findIndexForActor(note.actor);
        const workArea = Main.layoutManager.getWorkAreaForMonitor(index);
        const area = {x: workArea.x, y: workArea.y, w: workArea.width, h: workArea.height};
        return snapRect({x, y, w, h}, others, area,
            {resize, edges: this._settings.get_boolean('snap-screen-edges')});
    }

    previewSnap(note, resize) {
        const snap = this._settings.get_boolean('snap-guides') ? this._snapFor(note, resize) : null;
        this._showGuides(snap?.lines ?? []);
    }

    applySnap(note, resize) {
        this._showGuides([]);
        const snap = this._snapFor(note, resize);
        if (!snap)
            return;
        const {x, y, w, h} = snap.rect;
        if (resize)
            note.actor.set_size(w, h);
        else
            note.actor.set_position(x, y);
    }

    _showGuides(lines) {
        this._guides ??= [];
        while (this._guides.length < lines.length) {
            const guide = new St.Widget({style_class: 'sticky-notes-guide', reactive: false});
            this._layer.add_child(guide);
            this._guides.push(guide);
        }
        this._guides.forEach((guide, i) => {
            const line = lines[i];
            guide.visible = !!line;
            if (!line)
                return;
            // 2 px wide, centred on the line.
            guide.set_position(line.w ? line.x : line.x - 1, line.h ? line.y : line.y - 1);
            guide.set_size(line.w || 2, line.h || 2);
            this._layer.set_child_above_sibling(guide, null);
        });
    }

    get liveMarkdown() {
        return this._settings?.get_boolean('live-markdown') ?? false;
    }

    set liveMarkdown(value) {
        this._settings.set_boolean('live-markdown', value);
    }

    get keepOnTop() {
        return this._settings?.get_boolean('keep-on-top') ?? true;
    }

    set keepOnTop(value) {
        this._settings.set_boolean('keep-on-top', value);
    }

    get monospace() {
        return this._settings.get_boolean('monospace-font');
    }

    set monospace(value) {
        this._settings.set_boolean('monospace-font', value);
    }

    get zoomOnEdit() {
        return this._settings.get_boolean('zoom-on-edit');
    }

    set zoomOnEdit(value) {
        this._settings.set_boolean('zoom-on-edit', value);
    }

    _onZoomSettingChanged() {
        const focused = this._focusedNote();
        for (const note of this._notes.values()) {
            if (this.zoomOnEdit && note === focused)
                note.zoomIn();
            else
                note.zoomOut();
        }
    }

    get blinkSettings() {
        return {
            enabled: this._interface.get_boolean('cursor-blink'),
            time: this._interface.get_int('cursor-blink-time'),
            timeout: this._interface.get_int('cursor-blink-timeout'),
        };
    }

    _focusedNote() {
        const focus = global.stage.get_key_focus();
        if (!focus)
            return null;
        for (const note of this._notes.values()) {
            if (note.actor.contains(focus))
                return note;
        }
        return null;
    }

    _onKeyFocusChanged() {
        const focused = this._focusedNote();
        for (const note of this._notes.values()) {
            if (note === focused) {
                note.raise();
                note.setFocused(true, this.zoomOnEdit);
            } else {
                note.setFocused(false);
                if (note.isEditing)
                    note.showRendered();
            }
        }
        // Typing goes to the note while it has focus, so show the app as
        // inactive; remember it so Esc can return to it.
        if (focused && global.display.focus_window) {
            this._prevWindow = global.display.focus_window;
            global.display.unset_input_focus(global.get_current_time());
        }
    }

    // Leave the note (Esc) and give the keyboard back to the previous app.
    releaseFocus() {
        const win = this._prevWindow;
        this._prevWindow = null;
        global.stage.set_key_focus(null);
        if (win) {
            try {
                win.activate(global.get_current_time());
            } catch (_e) {}
        }
    }

    setVisible(visible) {
        this._state.visible = visible;
        this._indicator?.sync(visible);
        this._syncLayer();
        this.scheduleSave();
    }

    togglePanel() {
        if (this._notes.size === 0)
            this.newNote();
        else
            this.setVisible(!this.visible);
    }

    newNote(fromNote = null) {
        const colour = this._nextColour();
        const pos = this._freeSpot(DEFAULT_W, DEFAULT_H, fromNote);
        const data = {
            id: GLib.uuid_string_random(),
            x: pos.x,
            y: pos.y,
            w: DEFAULT_W,
            h: DEFAULT_H,
            colour,
            monospace: this.monospace,
            text: '',
            modified: Date.now(),
        };
        this._state.notes.push(data);
        const note = this._addNote(data);
        if (!this.visible)
            this.setVisible(true);
        note.focus();
        // Closing the panel menu hands focus back to whatever had it before,
        // so focus the new note again once that has happened.
        if (this._focusLaterId)
            GLib.source_remove(this._focusLaterId);
        this._focusLaterId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 150, () => {
            this._focusLaterId = 0;
            if (this._notes.has(data.id) && this._focusedNote() !== note)
                note.focus();
            return GLib.SOURCE_REMOVE;
        });
        this.scheduleSave();
    }

    _nextColour() {
        const last = this._state.lastColour ??
            this._state.notes[this._state.notes.length - 1]?.colour;
        const i = COLOURS.indexOf(last);
        const colour = COLOURS[(i + 1) % COLOURS.length];
        this._state.lastColour = colour;
        return colour;
    }

    // First position (nearest the preferred point) that overlaps no note.
    _freeSpot(w, h, fromNote) {
        const area = workArea();
        const rects = this._state.notes
            .filter(n => n.x != null && n.y != null)
            .map(n => ({x: n.x, y: n.y, w: n.w, h: n.h}));
        const pref = fromNote
            ? {x: fromNote.data.x + fromNote.data.w + GAP, y: fromNote.data.y}
            : {x: area.x + (area.width - w) / 2, y: area.y + (area.height - h) / 3};

        const step = 24;
        const candidates = [];
        for (let y = area.y + GAP; y + h <= area.y + area.height - GAP; y += step) {
            for (let x = area.x + GAP; x + w <= area.x + area.width - GAP; x += step)
                candidates.push({x, y, d: (x - pref.x) ** 2 + (y - pref.y) ** 2});
        }
        candidates.sort((a, b) => a.d - b.d);
        for (const c of candidates) {
            const r = {x: c.x, y: c.y, w, h};
            if (!rects.some(o => intersects(r, o, GAP)))
                return r;
        }
        // Screen full: cascade from the preferred point.
        const offset = (this._notes.size % 8) * 28;
        return {
            x: Math.round(Math.min(pref.x, area.x + area.width - w) + offset),
            y: Math.round(Math.min(pref.y, area.y + area.height - h) + offset),
        };
    }

    // ---- arrangement

    get canRestore() {
        return Array.isArray(this._state.savedLayout) && this._state.savedLayout.length > 0;
    }

    noteMovedByHand() {
        this._state.arranged = false;
    }

    arrange(kind) {
        const notes = this._state.notes.map(d => this._notes.get(d.id)).filter(Boolean);
        if (notes.length === 0)
            return;
        // Keep the hand-made layout from before the first of a run of
        // arrangements, so Tile → Cascade → Restore returns to it.
        if (!this._state.arranged) {
            this._state.savedLayout = notes.map(n => ({
                id: n.data.id, x: n.data.x, y: n.data.y, w: n.data.w, h: n.data.h,
            }));
        } else if (kind !== 'tile' && this.canRestore) {
            // Only Tile resizes notes: the others use the sizes from before
            // the run, not ones an earlier Tile left behind.
            const saved = new Map(this._state.savedLayout.map(g => [g.id, g]));
            for (const n of notes) {
                const g = saved.get(n.data.id);
                if (g) {
                    n.data.w = g.w;
                    n.data.h = g.h;
                }
            }
        }
        this._state.arranged = true;

        const area = workArea();
        let placed;
        if (kind === 'gather') {
            placed = this._gatherLayout(notes, area);
        } else {
            const geoms = kind === 'tile'
                ? this._tileLayout(notes.length, area)
                : this._cascadeLayout(notes, area);
            placed = notes.map((note, i) => ({note, g: geoms[i]}));
        }
        // Stack in layout order, and keep that order across restarts.
        for (const {note, g} of placed) {
            note.moveTo(g);
            note.raise();
        }
        const ids = new Set(placed.map(p => p.note.data.id));
        this._state.notes = [
            ...this._state.notes.filter(d => !ids.has(d.id)),
            ...placed.map(p => p.note.data),
        ];
        if (!this.visible)
            this.setVisible(true);
        this.scheduleSave();
    }

    restoreLayout() {
        if (!this.canRestore)
            return;
        for (const g of this._state.savedLayout) {
            const note = this._notes.get(g.id);
            if (note)
                note.moveTo(g);
        }
        this._state.savedLayout = null;
        this._state.arranged = false;
        if (!this.visible)
            this.setVisible(true);
        this.scheduleSave();
    }

    _tileLayout(n, area) {
        const W = area.width - GAP;
        const H = area.height - GAP;
        // Pick the column count whose cells are closest to a note's shape.
        const target = DEFAULT_W / DEFAULT_H;
        let best = 1, bestScore = Infinity;
        for (let cols = 1; cols <= n; cols++) {
            const rows = Math.ceil(n / cols);
            const ratio = (W / cols) / (H / rows);
            const score = Math.abs(Math.log(ratio / target));
            if (score < bestScore) {
                bestScore = score;
                best = cols;
            }
        }
        const cols = best;
        const rows = Math.ceil(n / cols);
        const cw = Math.max(MIN_W, Math.min(TILE_MAX_W, Math.floor(W / cols) - GAP));
        const ch = Math.max(MIN_H, Math.min(TILE_MAX_H, Math.floor(H / rows) - GAP));
        // Centre the grid in the work area.
        const gridW = cols * (cw + GAP) - GAP;
        const gridH = rows * (ch + GAP) - GAP;
        const x0 = area.x + Math.max(GAP, (area.width - gridW) / 2);
        const y0 = area.y + Math.max(GAP, (area.height - gridH) / 2);
        return Array.from({length: n}, (_, i) => ({
            x: x0 + (i % cols) * (cw + GAP),
            y: y0 + Math.floor(i / cols) * (ch + GAP),
            w: cw,
            h: ch,
        }));
    }

    // Cascade from the top-left, with the step shrunk to fit the screen. If
    // that would leave a note unclickable, fall back to overlapping rows.
    _cascadeLayout(notes, area) {
        const stack = this._centredCascade(notes, area, area.x, area.y);
        if (stack && this._allSelectable(stack.map(p => p.g), area))
            return stack.map(p => p.g);
        return this._stairLayout(notes, area).map(p => p.g);
    }

    // Plain cascade that wraps back to the top-left when it runs out of room.
    _wrapCascade(notes, area) {
        let x = area.x + GAP, y = area.y + GAP;
        return notes.map(n => {
            const w = n.data.w, h = n.data.h;
            if (x + w > area.x + area.width || y + h > area.y + area.height) {
                x = area.x + GAP;
                y = area.y + GAP;
            }
            const g = {x, y, w, h};
            x += CASCADE_STEP;
            y += CASCADE_STEP;
            return g;
        });
    }

    // Gather: keep every note's size and pack them, largest first, as close
    // to the centre as they go without overlapping. When they don't all fit
    // on screen, notes round the edge of the group may run partly off it,
    // keeping at least half of each note (and all of its title bar) showing.
    // Any still left over are gathered the same way in a layer on top, which
    // may cover the notes below but never their title bars, and so on until
    // every note is placed. So each note can always be clicked and dragged.
    _gatherLayout(notes, area) {
        const cx = area.x + area.width / 2;
        const cy = area.y + area.height / 2;
        const bySize = [...notes].sort((a, b) => b.data.w * b.data.h - a.data.w * a.data.h);
        let {placed, overflow} = this._pack(bySize, [], area, cx, cy, false);

        // Centre the group as a whole (it fits, so the shift stays on screen).
        if (placed.length > 0) {
            const b = bounds(placed.map(p => p.g));
            const dx = Math.round(clamp(cx - (b.x + b.w / 2),
                area.x + GAP - b.x, area.x + area.width - GAP - (b.x + b.w)));
            const dy = Math.round(clamp(cy - (b.y + b.h / 2),
                area.y + GAP - b.y, area.y + area.height - GAP - (b.y + b.h)));
            placed = placed.map(({note, g}) => ({note, g: {...g, x: g.x + dx, y: g.y + dy}}));
        }
        if (overflow.length === 0)
            return placed;

        // Too many to fit on screen. Either fill in round the centred group,
        // or pack the whole group again letting the outer notes run off the
        // edges; keep whichever leaves fewer notes to cascade.
        const around = this._pack(overflow, placed, area, cx, cy, true);
        const spread = this._pack(bySize, [], area, cx, cy, true);
        ({placed, overflow} = spread.overflow.length < around.overflow.length ? spread : around);
        if (overflow.length === 0)
            return placed;

        // Gather the rest in layers on top, leaving every title bar below
        // uncovered; if they don't fit, leave just the left end of each
        // (buttons and drag handle) uncovered, as Cascade does.
        for (const bar of [w => w, w => Math.min(w, HEADER_LEFT + 2 * SELECT_MIN)]) {
            const layered = this._gatherLayers(placed, overflow, area, cx, cy, bar);
            if (layered && this._allSelectable(layered.map(p => p.g), area))
                return layered;
        }

        // No room even for that: cascade the rest on top, over the centre
        // if that leaves every note clickable, otherwise beside the group.
        const stack = this._centredCascade(overflow, area, cx, cy);
        if (stack) {
            const s = bounds(stack.map(p => p.g));
            const b = placed.length > 0 ? bounds(placed.map(p => p.g)) : null;
            const anchors = [[cx, cy]];
            if (b) {
                anchors.push(
                    [b.x + b.w + GAP + s.w / 2, cy],
                    [b.x - GAP - s.w / 2, cy],
                    [cx, b.y + b.h + GAP + s.h / 2],
                    [cx, b.y - GAP - s.h / 2]);
            }
            for (const [ax, ay] of anchors) {
                const result = [...placed, ...this._centredCascade(overflow, area, ax, ay)];
                if (this._allSelectable(result.map(p => p.g), area))
                    return result;
            }
        }

        // Too crowded to mix: cascade every note from the centre instead.
        const all = this._centredCascade(bySize, area, cx, cy);
        if (all && this._allSelectable(all.map(p => p.g), area))
            return all;

        // Last resort: rows of overlapping notes, each drag handle uncovered.
        return this._stairLayout(bySize, area);
    }

    // Lay notes out in rows and columns, overlapping only as much as the
    // space requires: each note's drag handle stays clear of the notes to
    // its right and the rows below. When even that won't fit, notes may run
    // off the right or bottom edge, but their handles stay on screen.
    _stairLayout(notes, area) {
        const n = notes.length;
        const handle = HEADER_LEFT + SELECT_MIN;
        const maxW = Math.max(...notes.map(note => note.data.w));
        const maxH = Math.max(...notes.map(note => note.data.h));
        const W = area.width - 2 * GAP, H = area.height - 2 * GAP;
        for (const [spanW, spanH] of [[maxW, maxH], [handle, HEADER_H]]) {
            for (let rows = 1; rows <= n; rows++) {
                const cols = Math.ceil(n / rows);
                const sx = cols > 1 ? Math.floor((W - spanW) / (cols - 1)) : 0;
                const sy = rows > 1 ? Math.floor((H - spanH) / (rows - 1)) : 0;
                if ((cols > 1 && sx < handle) || (rows > 1 && sy < HEADER_H) ||
                    spanW > W || spanH > H)
                    continue;
                const dx = Math.min(sx, maxW + GAP), dy = Math.min(sy, maxH + GAP);
                const gridW = (cols - 1) * dx + maxW, gridH = (rows - 1) * dy + maxH;
                const x0 = area.x + Math.max(GAP, Math.round((area.width - gridW) / 2));
                const y0 = area.y + Math.max(GAP, Math.round((area.height - gridH) / 2));
                return notes.map((note, i) => ({
                    note,
                    g: {
                        x: x0 + (i % cols) * dx,
                        y: y0 + Math.floor(i / cols) * dy,
                        w: note.data.w,
                        h: note.data.h,
                    },
                }));
            }
        }
        // Hundreds of notes on a tiny screen: plain cascade.
        const geoms = this._wrapCascade(notes, area);
        return notes.map((note, i) => ({note, g: geoms[i]}));
    }

    // Gather `rest` in layers over `placed`, each packed like Gather and
    // kept clear of the title bars below it (the first `bar(width)` pixels
    // of each). Returns every note placed, or null if some won't fit.
    _gatherLayers(placed, rest, area, cx, cy, bar) {
        const layered = [...placed];
        while (rest.length > 0) {
            const bars = layered.map(({g}) => ({x: g.x, y: g.y, w: bar(g.w), h: HEADER_H + BAR_CLEAR}));
            const layer = this._pack(rest, [], area, cx, cy, true, bars);
            if (layer.placed.length === 0)
                return null;
            layered.push(...layer.placed);
            rest = layer.overflow;
        }
        return layered;
    }

    // Place each note (in order) at its free spot nearest (cx, cy), after
    // the ones already placed and clear of the `keepClear` rectangles.
    // Returns the placed notes and those that found no room.
    _pack(notes, placed, area, cx, cy, partial, keepClear = []) {
        placed = [...placed];
        const overflow = [];
        for (const note of notes) {
            const g = this._nearestFree(note.data.w, note.data.h, placed.map(p => p.g), area, cx, cy,
                partial, keepClear);
            if (g)
                placed.push({note, g});
            else
                overflow.push(note);
        }
        return {placed, overflow};
    }

    // Free spot for a w×h note nearest (cx, cy), or null if none. Besides a
    // coarse grid, tries spots flush against the notes already placed, so
    // the group packs tightly. With `partial`, the note may run off the
    // left, right or bottom edge as long as half of it stays on screen;
    // its title bar always stays on screen so it can be dragged back. The
    // note may touch, but not overlap, the `keepClear` rectangles.
    _nearestFree(w, h, rects, area, cx, cy, partial = false, keepClear = []) {
        const x0 = partial ? area.x - Math.floor(w / 2) : area.x + GAP;
        const x1 = partial ? area.x + area.width - Math.ceil(w / 2) : area.x + area.width - GAP - w;
        const y0 = area.y + GAP;
        const y1 = partial ? area.y + area.height - Math.ceil(h / 2) : area.y + area.height - GAP - h;
        if (x1 < x0 || y1 < y0)
            return null;
        const xs = new Set([x0, x1, Math.round(cx - w / 2)]);
        const ys = new Set([y0, y1, Math.round(cy - h / 2)]);
        const step = 32;
        // Measure distance in screen proportions, so the group spreads to
        // the screen's shape rather than into a tall column.
        const aspect = area.width / area.height;
        for (let x = x0; x < x1; x += step)
            xs.add(x);
        for (let y = y0; y < y1; y += step)
            ys.add(y);
        for (const r of rects) {
            for (const x of [r.x + r.w + GAP, r.x - GAP - w, r.x, r.x + r.w - w])
                xs.add(x);
            for (const y of [r.y + r.h + GAP, r.y - GAP - h, r.y, r.y + r.h - h])
                ys.add(y);
        }
        for (const r of keepClear) {
            for (const x of [r.x + r.w, r.x - w])
                xs.add(x);
            ys.add(r.y + r.h);
        }
        // Column by column: the y spans blocked by notes in the way, then the
        // free y nearest the centre. Keeps big gathers quick.
        const ty = cy - h / 2;
        const ysSorted = [...ys].filter(y => y >= y0 && y <= y1).sort((a, b) => a - b);
        let best = null, bestD = Infinity;
        for (const x of xs) {
            if (x < x0 || x > x1)
                continue;
            const dx2 = (x + w / 2 - cx) ** 2;
            if (dx2 >= bestD)
                continue;
            // A note at y overlaps r (with the gap) when start < y < end.
            const blocked = [
                ...rects
                    .filter(r => x < r.x + r.w + GAP && r.x < x + w + GAP)
                    .map(r => [r.y - h - GAP, r.y + r.h + GAP]),
                ...keepClear
                    .filter(r => x < r.x + r.w && r.x < x + w)
                    .map(r => [r.y - h, r.y + r.h]),
            ].sort((a, b) => a[0] - b[0]);
            let i = 0, reach = -Infinity;
            for (const y of ysSorted) {
                // Spans starting before y; is y inside any of them?
                while (i < blocked.length && blocked[i][0] < y)
                    reach = Math.max(reach, blocked[i++][1]);
                if (y < reach)
                    continue;
                const d = dx2 + ((y - ty) * aspect) ** 2;
                if (d < bestD) {
                    best = {x, y, w, h};
                    bestD = d;
                }
            }
        }
        return best;
    }

    // Cascade centred on (ax, ay), with steps shrunk to fit the screen but
    // never below a title bar's height, so each title bar stays uncovered.
    // Returns null if the notes can't be spread that far.
    _centredCascade(notes, area, ax, ay) {
        const n = notes.length;
        const maxW = Math.max(...notes.map(note => note.data.w));
        const maxH = Math.max(...notes.map(note => note.data.h));
        let sx = 0, sy = 0;
        if (n > 1) {
            sx = clamp(Math.floor((area.width - 2 * GAP - maxW) / (n - 1)), 0, CASCADE_STEP);
            sy = Math.min(CASCADE_STEP, Math.floor((area.height - 2 * GAP - maxH) / (n - 1)));
            if (sy < HEADER_H)
                return null;
        }
        const spanW = (n - 1) * sx + maxW;
        const spanH = (n - 1) * sy + maxH;
        // Prefer the top-left edge if the stack is wider than the screen.
        const x0 = Math.round(Math.max(area.x + GAP,
            Math.min(ax - spanW / 2, area.x + area.width - GAP - spanW)));
        const y0 = Math.round(Math.max(area.y + GAP,
            Math.min(ay - spanH / 2, area.y + area.height - GAP - spanH)));
        return notes.map((note, i) => ({
            note,
            g: {x: x0 + i * sx, y: y0 + i * sy, w: note.data.w, h: note.data.h},
        }));
    }

    // True if every note (listed bottom to top) keeps an on-screen patch,
    // uncovered by the notes above it, that a click would land on: its drag
    // handle or its body (not just a header button).
    _allSelectable(geoms, area) {
        const c = SELECT_MIN;
        return geoms.every((g, i) => {
            const above = geoms.slice(i + 1);
            const free = r => !above.some(o => intersects(r, o));
            // The left end of the drag handle first, then anywhere else.
            const grip = {x: g.x + HEADER_LEFT, y: g.y, w: c, h: c};
            if (grip.x >= area.x && grip.x + c <= area.x + area.width &&
                grip.y >= area.y && grip.y + c <= area.y + area.height && free(grip))
                return true;
            const left = Math.max(g.x, area.x), right = Math.min(g.x + g.w, area.x + area.width);
            const top = Math.max(g.y, area.y), bottom = Math.min(g.y + g.h, area.y + area.height);
            for (let y = top; y + c <= bottom; y += c / 2) {
                for (let x = left; x + c <= right; x += c / 2) {
                    // Colour and new buttons on the left, close on the right.
                    if (y < g.y + HEADER_H && (x < g.x + HEADER_LEFT || x + c > g.x + g.w - HEADER_RIGHT))
                        continue;
                    if (free({x, y, w: c, h: c}))
                        return true;
                }
            }
            return false;
        });
    }

    get closedCount() {
        return Array.isArray(this._state.trash) ? this._state.trash.length : 0;
    }

    get canUndelete() {
        return this.closedCount > 0;
    }

    // Bring back the most recently closed note, where it was.
    restoreClosed() {
        if (!this.canUndelete)
            return;
        const data = this._state.trash.pop();
        delete data.closedAt;
        data.modified = Date.now();   // newer than its deletion, for other computers
        this._state.notes.push(data);
        const note = this._addNote(data);
        if (!this.visible)
            this.setVisible(true);
        note.raise();
        this.scheduleSave();
    }

    deleteNote(note) {
        // Keep every closed note so a mis-click can always be undone.
        this._state.trash ??= [];
        this._state.trash.push({...note.data, closedAt: GLib.DateTime.new_now_local().format_iso8601()});
        this._state.trash = this._state.trash.slice(-TRASH_MAX);
        this._state.deleted ??= {};
        this._state.deleted[note.data.id] = Date.now();
        this._removeNote(note);
        this.scheduleSave();
    }

    _removeNote(note) {
        this._notes.delete(note.data.id);
        this._state.notes = this._state.notes.filter(n => n.id !== note.data.id);
        Main.layoutManager.untrackChrome(note.actor);
        note.destroy();
    }

    scheduleSave() {
        if (this._saveId)
            return;
        this._saveId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SAVE_DELAY_MS, () => {
            this._saveId = 0;
            this._saveNow();
            return GLib.SOURCE_REMOVE;
        });
    }

    // Save, first merging in any changes from other computers: notes.json
    // if it has changed since it was last read or written here, and any
    // conflicting copies of it, which are removed once merged.
    _saveNow() {
        if (!this._store || !this._state)
            return;
        const theirs = this._store.readShared(true);
        if (theirs)
            this._merge(theirs);
        const conflicts = this._store.readConflicts();
        for (const [, copy] of conflicts)
            this._merge(copy);
        const saved = this._store.writeShared({
            notes: this._state.notes,
            trash: this._state.trash ?? [],
            deleted: this._state.deleted ?? {},
        });
        if (saved) {
            for (const [path] of conflicts)
                GLib.unlink(path);
        }
        this._store.writeLayout(this._state);
    }

    _syncSoon() {
        if (this._syncId)
            GLib.source_remove(this._syncId);
        this._syncId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SYNC_DELAY_MS, () => {
            this._syncId = 0;
            this._saveNow();
            return GLib.SOURCE_REMOVE;
        });
    }

    // Bring another copy of the shared notes into this one, and onto the
    // screen: new notes are placed in free space, keeping this computer's
    // layout for the rest.
    _merge(other) {
        const merged = mergeShared({
            notes: this._state.notes,
            trash: this._state.trash ?? [],
            deleted: this._state.deleted ?? {},
        }, other);
        const keep = new Set(merged.notes.map(n => n.id));
        for (const note of [...this._notes.values()]) {
            if (!keep.has(note.data.id))
                this._removeNote(note);
        }
        for (const n of merged.notes) {
            const note = this._notes.get(n.id);
            if (!note) {
                const data = {...sharedNote(n)};
                this._state.notes.push(data);
                this._addNote(data);
            } else if (n.modified !== note.data.modified) {
                note.setContent(n);
            }
        }
        this._state.trash = merged.trash;
        this._state.deleted = merged.deleted;
    }

    _storageDir() {
        const dir = this._settings.get_string('storage-dir').trim();
        if (!dir)
            return null;
        const home = GLib.get_home_dir();
        if (dir === '~' || dir.startsWith('~/'))
            return GLib.build_filenamev([home, dir.slice(1)]);
        return GLib.path_is_absolute(dir) ? dir : GLib.build_filenamev([home, dir]);
    }

    // Save to the old folder, then merge with whatever is in the new one.
    _moveStorage() {
        this._saveNow();
        this._store.destroy();
        this._store = new NoteStore(this._storageDir());
        this._store.monitor(() => this._syncSoon());
        this._saveNow();
    }

    _addNote(data, areas = monitorWorkAreas()) {
        data.id ??= GLib.uuid_string_random();
        data.w = Math.max(MIN_W, data.w ?? DEFAULT_W);
        data.h = Math.max(MIN_H, data.h ?? DEFAULT_H);
        if (data.x == null || data.y == null)
            Object.assign(data, this._freeSpot(data.w, data.h, null));
        fitNoteToWorkAreas(data, areas);
        const note = new Note(this, data);
        this._layer.add_child(note.actor);
        Main.layoutManager.trackChrome(note.actor, {trackFullscreen: true});
        this._notes.set(data.id, note);
        return note;
    }

    // Put the layer where Keep On Top says. On top it is chrome in the UI
    // group; otherwise it sits among the windows, above the wallpaper and any
    // desktop-icons window but below every other window.
    _placeLayer() {
        const onTop = this.keepOnTop;
        if (onTop === this._layerOnTop)
            return;
        if (this._layerOnTop === true)
            Main.layoutManager.removeChrome(this._layer);
        else if (this._layerOnTop === false)
            global.window_group.remove_child(this._layer);
        this._layerOnTop = onTop;

        if (onTop) {
            Main.layoutManager.addChrome(this._layer);
            const ui = Main.layoutManager.uiGroup;
            if (Main.layoutManager.panelBox.get_parent() === ui)
                ui.set_child_below_sibling(this._layer, Main.layoutManager.panelBox);
        } else {
            global.window_group.add_child(this._layer);
            this._restackDesktopLayer();
        }
    }

    // A desktop-icons window: of DESKTOP type, or (for the GTK4 Desktop Icons
    // extension, which only types its window DESKTOP some time after mapping
    // it) titled "@!x,y;FLAGS" with the keep-at-bottom flag B and no T.
    _isDesktopWindow(win) {
        if (!win)
            return false;
        if (win.get_window_type() === Meta.WindowType.DESKTOP)
            return true;
        const flags = /^@!-?\d+,-?\d+;([A-Z]*)/.exec(win.get_title() ?? '')?.[1];
        return !!flags && flags.includes('B') && !flags.includes('T');
    }

    // Watch a window actor for the changes that make it a desktop window, so
    // the layer is placed above it as soon as it becomes one.
    _watchWindow(actor) {
        const win = actor instanceof Meta.WindowActor ? actor.meta_window : null;
        if (!win)
            return;
        win.disconnectObject(this._windowOwner);
        win.connectObject(
            'notify::window-type', () => this._restackDesktopLayer(),
            'notify::title', () => this._restackDesktopLayer(),
            this._windowOwner);
    }

    _restackDesktopLayer() {
        if (this._layerOnTop !== false || !this._layer)
            return;
        const group = global.window_group;
        let below = Main.layoutManager._backgroundGroup;
        for (const child of group.get_children()) {
            if (child instanceof Meta.WindowActor && this._isDesktopWindow(child.meta_window))
                below = child;
        }
        if (below && this._layer.get_previous_sibling() !== below)
            group.set_child_above_sibling(this._layer, below);
    }

    _syncLayer() {
        this._layer.visible = this._state.visible && !Main.overview.visible;
        for (const [target, copy] of this._previews)
            copy.visible = this._copyShown(target);
    }

    // In the Overview, notes are shown on the workspace that was active when
    // it opened (or the active one, before that's known).
    _copyShown(target) {
        if (!this._state.visible)
            return false;
        const workspace = target.metaWorkspace ?? target.get_parent()?.metaWorkspace;
        const shown = this._overviewWorkspace ?? global.workspace_manager.get_active_workspace();
        return !!workspace && workspace === shown;   // hidden until known
    }

    _syncLayerLater() {
        if (this._syncLaterId)
            return;
        this._syncLaterId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._syncLaterId = 0;
            this._syncLayer();
            return GLib.SOURCE_REMOVE;
        });
    }

    // Give every instance of an Overview class a copy of the notes: those
    // created from now on (by wrapping _init) and any that already exist.
    _injectPreviews(file, className, addCopy) {
        import(`resource:///org/gnome/shell/ui/${file}`).then(module => {
            const klass = module[className];
            if (!this._layer || !klass)
                return;
            const ext = this;
            this._injections.overrideMethod(klass.prototype, '_init', original =>
                function (...args) {
                    original.apply(this, args);
                    ext._addCopy(this, addCopy);
                });
            const find = actor => {
                if (actor instanceof klass)
                    this._addCopy(actor, addCopy);
                else
                    actor.get_children().forEach(find);
            };
            find(Main.layoutManager.overviewGroup);
        }).catch(e => console.warn(`[sticky-notes] No notes in the Overview's ${className}: ${e}`));
    }

    _addCopy(target, addCopy) {
        if (!this._previews || this._previews.has(target))
            return;
        try {
            const copy = addCopy(target);
            if (!copy)
                return;
            copy.connect('destroy', () => this._previews?.delete(target));
            this._previews.set(target, copy);
            // A workspace preview is added to its workspace before that's
            // told which workspace it is, so decide once building is done.
            copy.visible = this._copyShown(target);
            this._syncLayerLater();
        } catch (e) {
            console.warn(`[sticky-notes] Couldn't show notes in the Overview: ${e}`);
        }
    }

    // A workspace preview: its background group stands for the whole
    // monitor (top bar cropped off above) but is stretched to the preview's
    // shape, so fit the monitor inside it at one scale, centred, keeping the
    // notes' shape and all of them in view.
    _addBackgroundCopy(bg) {
        const monitor = Main.layoutManager.monitors[bg._monitorIndex];
        if (!monitor || !bg._bin || !bg._backgroundGroup)
            return null;
        // The copy must not ask for any size of its own: the preview would
        // grow to fit the notes layer (making the app grid's workspace
        // previews one long strip). It's placed by sync() and clipped.
        const holder = new Clutter.Actor({
            name: 'sticky-notes-preview',
            x_expand: true,
            y_expand: true,
            min_width: 0,
            natural_width: 0,
            min_height: 0,
            natural_height: 0,
        });
        const clone = new Clutter.Clone({source: this._layer});
        holder.add_child(clone);
        const sync = () => {
            const box = bg._backgroundGroup.get_allocation_box();
            const width = box.x2 - box.x1, height = box.y2 - box.y1;
            if (!(width > 0 && height > 0))
                return;   // not laid out yet (e.g. an off-screen workspace)
            const scale = Math.min(width / monitor.width, height / monitor.height);
            clone.set_scale(scale, scale);
            clone.set_position(
                box.x1 + (width - monitor.width * scale) / 2 - monitor.x * scale,
                box.y1 + (height - monitor.height * scale) / 2 - monitor.y * scale);
        };
        bg._backgroundGroup.connectObject('notify::allocation', sync, holder);
        bg._bin.add_child(holder);
        sync();
        return holder;
    }

    // A workspace thumbnail: its contents are laid out in stage coordinates
    // (offset to the work area) inside a scaled viewport, like the window
    // copies in it, so the notes go on top of them at the same offset.
    _addThumbnailCopy(thumbnail) {
        const contents = thumbnail._contents;
        if (!contents || !thumbnail._viewport)
            return null;
        const clone = new Clutter.Clone({
            source: this._layer,
            name: 'sticky-notes-preview',
            min_width: 0,
            natural_width: 0,
            min_height: 0,
            natural_height: 0,
        });
        const sync = () => clone.set_position(contents.x, contents.y);
        contents.connectObject('notify::x', sync, 'notify::y', sync, clone);
        thumbnail._viewport.add_child(clone);
        sync();
        return clone;
    }

    _connect(obj, signal, cb) {
        this._signals.push([obj, obj.connect(signal, cb)]);
    }
}
