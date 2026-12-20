// Computer-use accelerator in Goose (Mac arm64 + Windows x86_64).
// Zero-heap, single-pass AX/UIA tree compactor, state differ, and semantic target resolver.
// Speaks NDJSON over stdin/stdout (1 request line -> 1 response line) for sub-millisecond RPC.

import std;
import os;
import json;

const VERSION = "0.1.0";
const ROLE_CAP: i64 = 48;
const TEXT_CAP: i64 = 160;
const LINE_CAP: i64 = 384;
const KEY_CAP: i64 = 64;
const DEFAULT_MAX_LINES: i64 = 80;
const MAX_WINDOWS: i64 = 32;

struct Element {
    idx: i64,
    parent_idx: i64,
    interactive: bool,
    pressable: bool,
    secure: bool,
    enabled: bool,
    admin_hit: bool,
    role: u8[..48],
    label: u8[..160],
    value: u8[..160],
    line: u8[..384],
}

struct WindowMeta {
    key: u8[..64],
    start: i64,
    len: i64,
}

root struct CacheStore {
    windows: WindowMeta[>..],
    els: Element[>..],
}

root struct ParsedState {
    pid: i64,
    window_id: i64,
    element_count: i64,
    truncated: bool,
    has_secure: bool,
    is_admin: bool,
    app_name: u8[..96],
    window_title: u8[..96],
    elements: Element[>..],
}

// ── ASCII / case-insensitive / bounded helpers ──────────────────────────────

fn to_lower_ascii(c: u8) -> u8 {
    if c >= 'A' && c <= 'Z' { return c + 32; }
    return c;
}

fn eq_ci(a: const u8[:], b: const u8[:]) -> bool {
    if a.len != b.len { return false; }
    for i in 0..a.len {
        if to_lower_ascii(a[i]) != to_lower_ascii(b[i]) { return false; }
    }
    return true;
}

fn starts_with_ci(s: const u8[:], p: const u8[:]) -> bool {
    if s.len < p.len { return false; }
    for i in 0..p.len {
        if to_lower_ascii(s[i]) != to_lower_ascii(p[i]) { return false; }
    }
    return true;
}

fn contains_ci(hay: const u8[:], needle: const u8[:]) -> bool {
    if needle.len == 0 { return true; }
    if hay.len < needle.len { return false; }
    let limit = hay.len - needle.len + 1;
    for i in 0..limit {
        var ok = true;
        for j in 0..needle.len {
            if to_lower_ascii(hay[i + j]) != to_lower_ascii(needle[j]) {
                ok = false;
                break;
            }
        }
        if ok { return true; }
    }
    return false;
}

// Bengali combining marks (candrabindu/anusvara/visarga U+0981-0983, nukta U+09BC, vowel signs U+09BE-09CC, hasanta U+09CD,
// U+09D7) and ZWNJ/ZWJ (U+200C/D): a cut must never land right before one, nor right after a hasanta/joiner.
fn is_mark_at(s: const u8[:], i: i64) -> bool {
    if i + 2 >= s.len { return false; }
    let a = s[i]; let b = s[i + 1]; let c = s[i + 2];
    if a == 224 && b == 166 { return (c >= 129 && c <= 131) || c == 188 || c == 190 || c == 191; }
    if a == 224 && b == 167 { return (c >= 128 && c <= 141) || c == 151; }
    return a == 226 && b == 128 && (c == 140 || c == 141);
}

fn is_joiner_at(s: const u8[:], i: i64) -> bool {
    if i + 2 >= s.len { return false; }
    let a = s[i]; let b = s[i + 1]; let c = s[i + 2];
    return (a == 224 && b == 167 && c == 141) || (a == 226 && b == 128 && (c == 140 || c == 141));
}

// out ends where the text is cut; next_is_mark = the character cut off is a combining mark. Drop whole characters from the end until
// the cut is clean (never splits consonant+vowel sign, nor a conjunct held together by a hasanta).
fn cut_clean(out: u8[>..]&, next_is_mark: bool) {
    var nm = next_is_mark;
    while out.len > 0 {
        var j = out.len - 1;
        while j > 0 && (out[j] & 192) == 128 { j--; }
        if !(nm || is_joiner_at(out, j)) { break; }
        nm = is_mark_at(out, j);
        while out.len > j { out.pop(); }
    }
}

fn copy_clean(src: const u8[:], max_len: i64, out: u8[>..]&) {
    var prev_space = true;
    var written: i64 = 0;
    let hard = if max_len > 4 { max_len - 3 } else { max_len };
    var si: i64 = -1;
    for c in src {
        si++;
        let is_sp = (c == ' ' || c == '\t' || c == '\n' || c == '\r');
        if is_sp {
            if !prev_space && written < hard {
                out.push(' ');
                written++;
                prev_space = true;
            }
        } else {
            if written >= hard {
                // never cut inside a UTF-8 character (Bangla is 3 bytes per letter): drop the partial one, then mark the cut
                var at = si;
                if (c & 192) == 128 {
                    while at > 0 && (src[at] & 192) == 128 { at--; }
                    var k = si - at; // bytes of the torn character already written
                    while k > 0 { out.pop(); k--; }
                }
                cut_clean(out, is_mark_at(src, at));
                out.append("…");
                return;
            }
            out.push(c);
            written++;
            prev_space = false;
        }
    }
    if out.len > 0 && out[out.len - 1] == ' ' {
        out.pop();
    }
}

fn clamp_slice(s: const u8[:], cap: i64) -> const u8[:] {
    if s.len <= cap { return s; }
    var n = cap;
    while n > 0 && (s[n] & 192) == 128 { n--; } // back off to a UTF-8 character boundary
    // ... and never before a combining mark / right after a hasanta (Bangla): step back one whole character at a time
    while n > 0 && (is_mark_at(s, n) || (n >= 3 && is_joiner_at(s, n - 3))) {
        n--;
        while n > 0 && (s[n] & 192) == 128 { n--; }
    }
    return s[0..n];
}

fn strip_ax(role: const u8[:]) -> const u8[:] {
    if starts_with(role, "AX") { return role[2..]; }
    return role;
}

fn is_mac_interactive(r: const u8[:]) -> bool {
    return r == "Button" || r == "TextField" || r == "TextArea" || r == "CheckBox" ||
           r == "RadioButton" || r == "PopUpButton" || r == "MenuButton" || r == "ComboBox" ||
           r == "Slider" || r == "Link" || r == "Tab" || r == "TabGroup" || r == "Switch" ||
           r == "DisclosureTriangle" || r == "SecureTextField" || r == "SearchField" || r == "Stepper";
}

fn is_win_interactive(r: const u8[:]) -> bool {
    return r == "Button" || r == "Edit" || r == "PasswordEdit" || r == "Document" ||
           r == "CheckBox" || r == "RadioButton" || r == "ComboBox" || r == "Slider" ||
           r == "Hyperlink" || r == "TabItem" || r == "ListItem" || r == "TreeItem" ||
           r == "MenuItem" || r == "SplitButton" || r == "Spinner" || r == "DataItem";
}

fn is_interactive(role: const u8[:], on_win: bool) -> bool {
    if on_win { return is_win_interactive(role); }
    return is_mac_interactive(role);
}

fn is_secure_field(raw_role: const u8[:], label: const u8[:]) -> bool {
    if contains_ci(raw_role, "SecureTextField") || contains_ci(raw_role, "PasswordEdit") {
        return true;
    }
    if contains_ci(label, "password") || contains_ci(label, "passcode") || contains_ci(label, "pin code") {
        let r = strip_ax(raw_role);
        if r == "TextField" || r == "Edit" || r == "SecureTextField" || r == "PasswordEdit" {
            return true;
        }
    }
    return false;
}

fn is_admin_prompt(label: const u8[:], value: const u8[:]) -> bool {
    if contains_ci(label, "administrator") || contains_ci(value, "administrator") { return true; }
    if contains_ci(label, "wants to make changes") || contains_ci(value, "wants to make changes") { return true; }
    if contains_ci(label, "touch id or") || contains_ci(value, "touch id or") { return true; }
    if contains_ci(label, "enter your password") || contains_ci(value, "enter your password") { return true; }
    return false;
}

fn is_text_input_role(role: const u8[:]) -> bool {
    return role == "TextField" || role == "TextArea" || role == "SearchField" ||
           role == "Edit" || role == "Document" || role == "ComboBox";
}

// a field a person types into, password boxes included (so a typing step that names one lands ON it and the gate can refuse it)
fn is_input_role(role: const u8[:]) -> bool {
    return is_text_input_role(role) || role == "PasswordEdit" || role == "SecureTextField";
}

fn append_int(out: u8[>..]&, v: i64) {
    json::format_int(out, v);
}

fn format_element_line(el: const Element&, out: u8[>..]&) {
    out.push('[');
    append_int(out, el.idx);
    out.append("] ");
    if el.pressable {
        out.append("Button (");
        out.append(el.role);
        out.push(')');
    } else {
        out.append(el.role);
    }
    if el.label.len > 0 {
        out.append(" \"");
        out.append(el.label);
        out.push('"');
    }
    if el.value.len > 0 && el.value != el.label {
        out.append(" value=\"");
        out.append(el.value);
        out.push('"');
    }
    if !el.enabled {
        out.append(" (disabled)");
    }
}

// ── Parse & compact a driver get_window_state JSON ──────────────────────────

struct ParentLabel {
    idx: i64,
    label: u8[..160],
}

fn parse_window_state(r: json::Reader&, on_win: bool, out: ParsedState&) {
    var scratch: u8[>..] = [];
    var tmp: u8[>..] = [];
    var line_buf: u8[>..] = [];
    let press_action = if on_win { "invoke" } else { "AXPress" };
    var admin_text = false;
    var secure_any = false;
    var seen: ParentLabel[>..] = [];

    json::each_member(r) { key =>
        if key == "pid" { out.pid = json::read_int(r); }
        else if key == "window_id" { out.window_id = json::read_int(r); }
        else if key == "element_count" { out.element_count = json::read_int(r); }
        else if key == "truncated" { out.truncated = json::read_bool(r); }
        else if key == "app_name" {
            scratch.clear();
            let s = json::read_string(r, scratch);
            out.app_name.append(clamp_slice(s, 96));
        }
        else if key == "window_title" {
            scratch.clear();
            tmp.clear();
            let s = json::read_string(r, scratch);
            copy_clean(s, 80, tmp);
            out.window_title.append(clamp_slice(tmp, 96));
        }
        else if key == "elements" {
            json::each_element(r) {
                var e_idx: i64 = -1;
                var e_parent: i64 = -1;
                var raw_role: u8[>..] = [];
                var raw_label: u8[>..] = [];
                var raw_value: u8[>..] = [];
                var has_press = false;
                var enabled = true;

                json::each_member(r) { ek =>
                    if ek == "element_index" { e_idx = json::read_int(r); }
                    else if ek == "parent_index" {
                        if json::peek(r) == 'n' { json::skip(r); }
                        else { e_parent = json::read_int(r); }
                    }
                    else if ek == "role" {
                        scratch.clear();
                        if json::peek(r) == '"' { raw_role.append(json::read_string(r, scratch)); }
                        else { json::skip(r); }
                    }
                    else if ek == "label" {
                        scratch.clear();
                        if json::peek(r) == '"' { raw_label.append(json::read_string(r, scratch)); }
                        else { json::skip(r); }
                    }
                    else if ek == "value" {
                        scratch.clear();
                        if json::peek(r) == '"' { raw_value.append(json::read_string(r, scratch)); }
                        else { json::skip(r); }
                    }
                    else if ek == "enabled" {
                        if json::peek(r) == 't' || json::peek(r) == 'f' { enabled = json::read_bool(r); }
                        else { json::skip(r); }
                    }
                    else if ek == "actions" {
                        if json::peek(r) == '[' {
                            json::each_element(r) {
                                scratch.clear();
                                if json::peek(r) == '"' {
                                    let act = json::read_string(r, scratch);
                                    if act == press_action { has_press = true; }
                                } else {
                                    json::skip(r);
                                }
                            };
                        } else {
                            json::skip(r);
                        }
                    }
                    else { json::skip(r); }
                };

                var clean_lbl: u8[>..] = [];
                copy_clean(raw_label, TEXT_CAP, clean_lbl);
                var clean_val: u8[>..] = [];
                copy_clean(raw_value, TEXT_CAP, clean_val);

                let sec = is_secure_field(raw_role, clean_lbl);
                let adm = is_admin_prompt(clean_lbl, clean_val);
                if sec { secure_any = true; clean_val.clear(); } // a password field's value is never shown, whatever the driver sent
                if adm { admin_text = true; }

                var pl = ParentLabel { idx: e_idx, label: [] };
                pl.label.append(clamp_slice(clean_lbl, TEXT_CAP));
                seen.push(pl);

                if starts_with(raw_role, "AXMenu") || starts_with(raw_role, "AXRuler") {
                    // skip menu bar & ruler noise
                } else {
                    let short_role = strip_ax(raw_role);
                    let inter = is_interactive(short_role, on_win);
                    let press = !inter && has_press;
                    let empty_wrap = (clean_lbl.len == 0 && clean_val.len == 0 && !inter && !press);

                    var dup_parent = false;
                    if !inter && !press && clean_val.len == 0 && e_parent >= 0 && clean_lbl.len > 0 {
                        for pi in 0..seen.len {
                            if seen[pi].idx == e_parent {
                                if seen[pi].label == clean_lbl { dup_parent = true; }
                                break;
                            }
                        }
                    }

                    if !empty_wrap && !dup_parent {
                        var el = Element {
                            idx: e_idx,
                            parent_idx: e_parent,
                            interactive: inter,
                            pressable: press,
                            secure: sec,
                            enabled: enabled,
                            admin_hit: adm,
                            role: [],
                            label: [],
                            value: [],
                            line: [],
                        };
                        el.role.append(clamp_slice(short_role, ROLE_CAP));
                        el.label.append(clamp_slice(clean_lbl, TEXT_CAP));
                        el.value.append(clamp_slice(clean_val, TEXT_CAP));
                        line_buf.clear();
                        format_element_line(el, line_buf);
                        el.line.append(clamp_slice(line_buf, LINE_CAP));
                        out.elements.push(el);
                    }
                }
            };
        }
        else { json::skip(r); }
    };

    out.has_secure = secure_any;
    out.is_admin = admin_text && secure_any;
}

// ── Cache management ────────────────────────────────────────────────────────

fn find_cache(store: const CacheStore&, key: const u8[:]) -> i64 {
    for i in 0..store.windows.len {
        if store.windows[i].key == key { return i; }
    }
    return -1;
}

fn store_cache(store: CacheStore&, key: const u8[:], els: const Element[>..]& ) {
    // If flat pool gets large, reset pool to keep memory tight (zero heap!)
    if store.els.len + els.len > 16384 {
        store.windows.clear();
        store.els.clear();
    }
    let start = store.els.len;
    for e in els { store.els.push(e); }
    let idx = find_cache(store, key);
    if idx >= 0 {
        store.windows[idx].start = start;
        store.windows[idx].len = els.len;
    } else {
        var meta = WindowMeta { key: [], start: start, len: els.len };
        meta.key.append(clamp_slice(key, KEY_CAP));
        if store.windows.len >= MAX_WINDOWS {
            // oldest window out (FIFO): the one slot is not reused for every newcomer, so stale windows do not stay pinned
            for i in 1..store.windows.len { store.windows[i - 1] = store.windows[i]; }
            store.windows[store.windows.len - 1] = meta;
        } else {
            store.windows.push(meta);
        }
    }
}

// ── Format compact text with smart token budget ─────────────────────────────

fn build_compact_text(st: const ParsedState&, query: const u8[:], max_lines: i64, out: u8[>..]&) -> i64 {
    out.append("window ");
    append_int(out, st.window_id);
    out.append(" of ");
    out.append(st.app_name);
    out.append(" (pid ");
    append_int(out, st.pid);
    out.append(") \"");
    out.append(st.window_title);
    out.append("\" — ");
    append_int(out, st.elements.len);
    out.append(" of ");
    append_int(out, st.element_count);
    out.append(" elements");
    if st.truncated { out.append(" (truncated)"); }
    out.append("; menu bar hidden, use invoke_menu");

    var emitted: i64 = 0;
    let cap_n = if max_lines > 0 { max_lines } else { DEFAULT_MAX_LINES };

    // Pass 1: interactive/pressable controls first
    for e in st.elements {
        if emitted >= cap_n { break; }
        let q_ok = (query.len == 0) || contains_ci(e.label, query) || contains_ci(e.value, query) || contains_ci(e.role, query);
        if q_ok && (e.interactive || e.pressable) {
            out.push('\n');
            out.append(e.line);
            emitted++;
        }
    }

    // Pass 2: non-interactive informative elements up to cap_n
    for e in st.elements {
        if emitted >= cap_n { break; }
        let q_ok = (query.len == 0) || contains_ci(e.label, query) || contains_ci(e.value, query) || contains_ci(e.role, query);
        if q_ok && !e.interactive && !e.pressable {
            out.push('\n');
            out.append(e.line);
            emitted++;
        }
    }

    let hidden = st.elements.len - emitted;
    if hidden > 0 && query.len == 0 {
        out.append("\n(+");
        append_int(out, hidden);
        out.append(" more non-interactive elements omitted; pass query to filter)");
    }
    return emitted;
}

// ── State Diff (old vs new) ─────────────────────────────────────────────────

fn same_identity(a: const Element&, b: const Element&) -> bool {
    return a.role == b.role && a.label == b.label;
}

fn build_diff_text(prev: const Element[:], cur: const ParsedState&, out: u8[>..]&) -> bool {
    var added: i64 = 0;
    var changed: i64 = 0;
    var removed: i64 = 0;
    var body: u8[>..] = [];

    for c in cur.elements {
        var found = false;
        for p in prev {
            if c.idx == p.idx && same_identity(c, p) {
                found = true;
                if c.value != p.value || c.enabled != p.enabled {
                    body.append("\n~ ");
                    body.append(c.line);
                    changed++;
                }
                break;
            }
        }
        // a control that kept its text but moved to another number is NOT "unchanged": the model would click the old number
        if !found {
            body.append("\n+ ");
            body.append(c.line);
            added++;
        }
    }

    for p in prev {
        if !p.interactive && !p.pressable && p.label.len == 0 { continue; }
        var still_there = false;
        for c in cur.elements {
            if same_identity(c, p) {
                still_there = true;
                break;
            }
        }
        if !still_there {
            body.append("\n- ");
            body.append(p.role);
            if p.label.len > 0 {
                body.append(" \"");
                body.append(p.label);
                body.push('"');
            }
            removed++;
        }
    }

    let total_changes = added + changed + removed;
    if cur.elements.len > 0 && total_changes * 10 > cur.elements.len * 6 && total_changes > 12 {
        return false;
    }

    out.append("diff window ");
    append_int(out, cur.window_id);
    out.append(" of ");
    out.append(cur.app_name);
    out.append(" (pid ");
    append_int(out, cur.pid);
    out.append(")");
    if total_changes == 0 {
        out.append(": (no visible changes)");
    } else {
        out.append(" (+");
        append_int(out, added);
        out.append(" ~");
        append_int(out, changed);
        out.append(" -");
        append_int(out, removed);
        out.push(')');
        out.append(body);
    }
    return true;
}

// ── Semantic Target Resolver ────────────────────────────────────────────────

fn is_generic_input_target(t: const u8[:]) -> bool {
    return eq_ci(t, "body") || eq_ci(t, "editor") || eq_ci(t, "input") ||
           eq_ci(t, "text") || eq_ci(t, "textfield") || eq_ci(t, "textarea") ||
           eq_ci(t, "document") || eq_ci(t, "note") || eq_ci(t, "message");
}

// case, whitespace and punctuation do not matter ("Send ", "SEND!", "send" are one thing); non-ASCII bytes (Bangla) pass through
fn norm_text(src: const u8[:], out: u8[>..]&) {
    var sp = true;
    for c in src {
        let l = to_lower_ascii(c);
        let word = (l >= 'a' && l <= 'z') || (l >= '0' && l <= '9') || l >= 128;
        if word { out.push(l); sp = false; }
        else if !sp { out.push(' '); sp = true; }
    }
    if out.len > 0 && out[out.len - 1] == ' ' { out.pop(); }
}

// the (normalized) phrase occurs in the (normalized) text on WORD boundaries: "ok" is in "press ok now", not in "ok1", "bookmark" or "okay"
fn has_phrase(hay: const u8[:], phrase: const u8[:]) -> bool {
    if phrase.len == 0 || hay.len < phrase.len { return false; }
    var i: i64 = 0;
    while i + phrase.len <= hay.len {
        var same = true;
        for j in 0..phrase.len {
            if hay[i + j] != phrase[j] { same = false; break; }
        }
        if same {
            let before_ok = i == 0 || hay[i - 1] == ' ';
            let after_ok = i + phrase.len == hay.len || hay[i + phrase.len] == ' ';
            if before_ok && after_ok { return true; }
        }
        i++;
    }
    return false;
}

// EVERY word of the (normalized) target is somewhere in the (normalized) label; one shared word is not enough
fn all_words_in(hay: const u8[:], target: const u8[:]) -> bool {
    if hay.len == 0 || target.len == 0 { return false; }
    var i: i64 = 0;
    var any = false;
    while i < target.len {
        while i < target.len && target[i] == ' ' { i++; }
        let start = i;
        while i < target.len && target[i] != ' ' { i++; }
        if i > start {
            any = true;
            if !has_phrase(hay, target[start..i]) { return false; }
        }
    }
    return any;
}

fn score_element(e: const Element&, target: const u8[:], role_hint: const u8[:], want_input: bool) -> i64 {
    if !e.enabled { return 0; }
    var score: i64 = 0;
    let is_act = e.interactive || e.pressable;

    if role_hint.len > 0 {
        if eq_ci(e.role, role_hint) || contains_ci(e.role, role_hint) {
            score += 120;
        } else {
            return 0;
        }
    }

    if target.len == 0 {
        if role_hint.len > 0 { return score; }
        return 0;
    }

    var nl: u8[>..] = [];
    norm_text(e.label, nl);
    var nv: u8[>..] = [];
    norm_text(e.value, nv);
    if eq_ci(nl, target) {
        score += if is_act { 1000 } else { 800 };
    } else if eq_ci(nv, target) {
        score += if is_act { 900 } else { 700 };
    } else if nl.len > target.len && starts_with_ci(nl, target) && nl[target.len] == ' ' {
        score += if is_act { 720 } else { 550 };
    } else if has_phrase(nl, target) {
        score += if is_act { 600 } else { 450 };
    } else if has_phrase(nv, target) {
        score += if is_act { 500 } else { 350 };
    } else if all_words_in(nl, target) {
        score += if is_act { 500 } else { 400 };
    } else if is_generic_input_target(target) && is_text_input_role(e.role) {
        score += 480;
    }

    // type/set steps: an input field beats a static label with the same text
    if want_input && score > 0 && is_input_role(e.role) { score += 400; }

    return score;
}

fn write_resolve_response(store: const CacheStore&, key: const u8[:], target: const u8[:], role_hint: const u8[:], want_input: bool, resp: u8[>..]&) {
    let cidx = find_cache(store, key);
    if cidx < 0 {
        resp.append("{\"ok\":false,\"error\":\"no cached snapshot for window\"}");
        return;
    }

    var best_score: i64 = 0;
    var best_pos: i64 = -1;
    var second_score: i64 = 0;
    var second_pos: i64 = -1;

    let meta = store.windows[cidx];
    let slice = store.els[meta.start..meta.start + meta.len];
    for i in 0..slice.len {
        let s = score_element(slice[i], target, role_hint, want_input);
        if s > best_score {
            second_score = best_score;
            second_pos = best_pos;
            best_score = s;
            best_pos = i;
        } else if s > second_score {
            second_score = s;
            second_pos = i;
        }
    }

    if best_pos < 0 || best_score < 200 {
        resp.append("{\"ok\":false,\"error\":\"no matching element\"}");
        return;
    }

    var ties: i64 = 0;
    for i in 0..slice.len {
        if score_element(slice[i], target, role_hint, want_input) == best_score { ties++; }
    }
    if ties > 1 {
        // equal best matches: never guess; hand back up to 5 so the caller can pass element_index
        resp.append("{\"ok\":false,\"error\":\"ambiguous\",\"candidates\":[");
        var shown: i64 = 0;
        for i in 0..slice.len {
            if shown < 5 && score_element(slice[i], target, role_hint, want_input) == best_score {
                if shown > 0 { resp.push(','); }
                resp.push('{');
                json::format_key(resp, "element_index"); json::format_int(resp, slice[i].idx); resp.push(',');
                json::format_key(resp, "role"); json::format_string(resp, slice[i].role); resp.push(',');
                json::format_key(resp, "label"); json::format_string(resp, slice[i].label);
                resp.push('}');
                shown++;
            }
        }
        resp.append("]}");
        return;
    }

    let best = slice[best_pos];
    resp.append("{\"ok\":true,");
    json::format_key(resp, "element_index"); json::format_int(resp, best.idx); resp.push(',');
    json::format_key(resp, "role"); json::format_string(resp, best.role); resp.push(',');
    json::format_key(resp, "label"); json::format_string(resp, best.label); resp.push(',');
    json::format_key(resp, "score"); json::format_int(resp, best_score); resp.push(',');
    json::format_key(resp, "secure"); json::format_bool(resp, best.secure);
    resp.push('}');
}

// ── Request dispatcher (NDJSON line-in -> line-out) ─────────────────────────

fn handle_line(line: const u8[:], store: CacheStore&, resp: u8[>..]&) {
    resp.clear();
    var r = json::reader(line);
    var scratch: u8[>..] = [];

    var cmd: u8[>..] = [];
    var key: u8[>..] = [];
    var query: u8[>..] = [];
    var target: u8[>..] = [];
    var role_hint: u8[>..] = [];
    var want_input = false;
    var on_win = false;
    var max_lines: i64 = DEFAULT_MAX_LINES;
    var has_state = false;
    var state_start: i64 = 0;
    var state_end: i64 = 0;

    json::each_member(r) { k =>
        if k == "cmd" { scratch.clear(); cmd.append(json::read_string(r, scratch)); }
        else if k == "key" { scratch.clear(); key.append(json::read_string(r, scratch)); }
        else if k == "query" { scratch.clear(); query.append(json::read_string(r, scratch)); }
        else if k == "target" { scratch.clear(); target.append(json::read_string(r, scratch)); }
        else if k == "input" { want_input = json::read_bool(r); }
        else if k == "role" { scratch.clear(); role_hint.append(json::read_string(r, scratch)); }
        else if k == "platform" {
            scratch.clear();
            let p = json::read_string(r, scratch);
            on_win = (p == "win32" || p == "windows");
        }
        else if k == "max_lines" { max_lines = json::read_int(r); }
        else if k == "state" {
            json::peek(r);
            state_start = r.pos;
            json::skip(r);
            state_end = r.pos;
            has_state = true;
        }
        else { json::skip(r); }
    };

    if !json::finish(r) {
        resp.append("{\"ok\":false,\"error\":");
        json::format_string(resp, json::message(r));
        resp.push('}');
        return;
    }

    if cmd == "ping" {
        resp.append("{\"ok\":true,\"version\":");
        json::format_string(resp, VERSION);
        resp.push('}');
        return;
    }

    if cmd == "reset" {
        store.windows.clear();
        store.els.clear();
        resp.append("{\"ok\":true}");
        return;
    }

    if cmd == "resolve" {
        var nt: u8[>..] = [];
        norm_text(target, nt);
        write_resolve_response(store, key, nt, role_hint, want_input, resp);
        return;
    }

    if cmd == "compact" || cmd == "diff" {
        if !has_state || state_end <= state_start {
            resp.append("{\"ok\":false,\"error\":\"missing state\"}");
            return;
        }
        var sr = json::reader(line[state_start..state_end]);
        var st = ParsedState {
            pid: 0, window_id: 0, element_count: 0, truncated: false,
            has_secure: false, is_admin: false,
            app_name: [], window_title: [], elements: [],
        };
        parse_window_state(sr, on_win, st);
        if !json::finish(sr) {
            resp.append("{\"ok\":false,\"error\":");
            json::format_string(resp, json::message(sr));
            resp.push('}');
            return;
        }

        var wkey: u8[>..] = [];
        if key.len > 0 {
            wkey.append(key);
        } else {
            append_int(wkey, st.pid);
            wkey.push(':');
            append_int(wkey, st.window_id);
        }

        var out_text: u8[>..] = [];
        var is_diff = false;
        var line_count: i64 = 0;

        if cmd == "diff" {
            let prev_idx = find_cache(store, wkey);
            if prev_idx >= 0 {
                let m = store.windows[prev_idx];
                is_diff = build_diff_text(store.els[m.start..m.start + m.len], st, out_text);
            }
            if !is_diff {
                out_text.clear();
                line_count = build_compact_text(st, query, max_lines, out_text);
            }
        } else {
            line_count = build_compact_text(st, query, max_lines, out_text);
        }

        store_cache(store, wkey, st.elements);

        resp.append("{\"ok\":true,");
        json::format_key(resp, "key"); json::format_string(resp, wkey); resp.push(',');
        json::format_key(resp, "is_diff"); json::format_bool(resp, is_diff); resp.push(',');
        json::format_key(resp, "element_count"); json::format_int(resp, st.elements.len); resp.push(',');
        json::format_key(resp, "line_count"); json::format_int(resp, line_count); resp.push(',');
        json::format_key(resp, "has_secure"); json::format_bool(resp, st.has_secure); resp.push(',');
        json::format_key(resp, "is_admin"); json::format_bool(resp, st.is_admin); resp.push(',');
        json::format_key(resp, "text"); json::format_string(resp, out_text);
        resp.push('}');
        return;
    }

    resp.append("{\"ok\":false,\"error\":\"unknown cmd\"}");
}

// ── Self-test & main loop ───────────────────────────────────────────────────

fn run_self_test() -> bool {
    var store = CacheStore { windows: [], els: [] };
    var resp: u8[>..] = [];

    let sample1 = "{\"cmd\":\"compact\",\"platform\":\"darwin\",\"state\":{\"pid\":100,\"window_id\":7,\"app_name\":\"Notes\",\"window_title\":\"Meeting\",\"element_count\":4,\"elements\":[{\"element_index\":1,\"role\":\"AXButton\",\"label\":\"Save\",\"enabled\":true},{\"element_index\":2,\"role\":\"AXTextArea\",\"label\":\"Body\",\"value\":\"Hello\",\"enabled\":true},{\"element_index\":3,\"role\":\"AXMenuBarItem\",\"label\":\"File\",\"enabled\":true},{\"element_index\":4,\"role\":\"AXGroup\",\"label\":\"\",\"enabled\":true}]}}";
    handle_line(sample1, store, resp);
    if !contains_ci(resp, "\"ok\":true") || !contains_ci(resp, "[1] Button \\\"Save\\\"") {
        write_stderr("self-test failed: compact\n");
        return false;
    }

    let sample2 = "{\"cmd\":\"resolve\",\"key\":\"100:7\",\"target\":\"save\"}";
    handle_line(sample2, store, resp);
    if !contains_ci(resp, "\"element_index\":1") {
        write_stderr("self-test failed: resolve\n");
        return false;
    }

    let sample3 = "{\"cmd\":\"diff\",\"platform\":\"darwin\",\"state\":{\"pid\":100,\"window_id\":7,\"app_name\":\"Notes\",\"window_title\":\"Meeting\",\"element_count\":4,\"elements\":[{\"element_index\":1,\"role\":\"AXButton\",\"label\":\"Save\",\"enabled\":true},{\"element_index\":2,\"role\":\"AXTextArea\",\"label\":\"Body\",\"value\":\"Hello World\",\"enabled\":true}]}}";
    handle_line(sample3, store, resp);
    if !contains_ci(resp, "\"is_diff\":true") || !contains_ci(resp, "Hello World") {
        write_stderr("self-test failed: diff\n");
        return false;
    }

    // Windows UIA test
    let sample4 = "{\"cmd\":\"compact\",\"platform\":\"win32\",\"state\":{\"pid\":200,\"window_id\":9,\"app_name\":\"Notepad\",\"window_title\":\"Untitled\",\"element_count\":2,\"elements\":[{\"element_index\":1,\"role\":\"Edit\",\"label\":\"Text Editor\",\"value\":\"\",\"enabled\":true},{\"element_index\":2,\"role\":\"Button\",\"label\":\"Save\",\"enabled\":true}]}}";
    handle_line(sample4, store, resp);
    if !contains_ci(resp, "\"ok\":true") || !contains_ci(resp, "[1] Edit") {
        write_stderr("self-test failed: win32 compact\n");
        return false;
    }

    let sample5 = "{\"cmd\":\"resolve\",\"key\":\"200:9\",\"target\":\"editor\"}";
    handle_line(sample5, store, resp);
    if !contains_ci(resp, "\"element_index\":1") {
        write_stderr("self-test failed: win32 resolve\n");
        return false;
    }

    write_stdout("{\"ok\":true,\"self_test\":\"passed\",\"version\":\"0.1.0\"}\n");
    flush_stdout();
    return true;
}

fn main() {
    let argc = arg_count();
    if argc > 1 {
        var a1: u8[>..] = [];
        arg(1, a1);
        if a1 == "--version" {
            write_stdout("cu-goose ");
            write_stdout(VERSION);
            write_stdout("\n");
            flush_stdout();
            return;
        }
        if a1 == "--self-test" {
            if !run_self_test() { abort("self-test failed"); }
            return;
        }
    }

    var store = CacheStore { windows: [], els: [] };
    var line: u8[>..] = [];
    var resp: u8[>..] = [];
    loop {
        line.clear();
        if !read_line(line) { break; }
        if line.len == 0 { continue; }
        handle_line(line, store, resp);
        resp.push('\n');
        write_stdout(resp);
        flush_stdout();
    }
}
