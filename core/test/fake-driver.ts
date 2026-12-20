export {}; // module
// Stand-in Cua driver for the tests (stateful, a few apps shaped like real Windows apps). Logs every call.
const log = (name: string, a: unknown) => { if (process.env.FAKE_DRIVER_LOG) require("fs").appendFileSync(process.env.FAKE_DRIVER_LOG, JSON.stringify({ name, a }) + "\n"); };
const text = (t: string) => ({ content: [{ type: "text", text: t }] });
const APPS = [
  { name: "Notepad", bundle_id: "test.notepad", pid: 100, running: true },
  { name: "Popper", bundle_id: "test.popper", pid: 101, running: true },
  { name: "Secret", bundle_id: "test.secret", pid: 102, running: true },
  { name: "Bangla", bundle_id: "test.bangla", pid: 103, running: true },
  { name: "Twin", bundle_id: "test.twin", pid: 104, running: true },
  { name: "Microsoft Edge", bundle_id: "test.edge", pid: 105, running: true },
  { name: "Chrome Cold", bundle_id: "test.coldchrome", pid: 106, running: true },
];
const B = (w: number, h: number) => ({ x: 0, y: 0, width: w, height: h });
const win = (window_id: number, title: string, w: number, h: number) => ({ window_id, title, is_on_screen: true, bounds: B(w, h) });
let tabs = 1; // Notepad: a click on "New tab" adds a tab AND replaces the window (id 7 -> 8); the old window is gone
const notepad = () => (tabs === 1
  ? [{ element_index: 0, role: "Window", label: "Notepad" }, { element_index: 1, role: "Button", label: "New tab" }, { element_index: 2, role: "Edit", label: "Text editor", value: "" }]
  : [{ element_index: 0, role: "Window", label: "Notepad" }, { element_index: 1, role: "Button", label: "New tab" }, { element_index: 2, role: "TabItem", label: "Untitled 2" }, { element_index: 3, role: "Edit", label: "Text editor", value: "" }]);
const LOGIN_WINDOW = [{ element_index: 0, role: "Window", label: "Login" }, { element_index: 1, role: "Text", label: "Dummy secret" }, { element_index: 2, role: "PasswordEdit", label: "Dummy secret" }, { element_index: 3, role: "Button", label: "Sign in" }];
let edgeReads = 0; // Edge: the FIRST read of a just-opened page has only the browser chrome; the page appears from the second read on
const EDGE_CHROME = [{ element_index: 0, role: "Window", label: "TieTest - Microsoft Edge" }, { element_index: 1, role: "TabItem", label: "TieTest ok1=0 ok2=0 - Memory usage - 20.1 MB" }, { element_index: 2, role: "Edit", label: "Address and search bar", value: "file:///tie.html" }, { element_index: 3, role: "Button", label: "Back" }];
const EDGE_PAGE = [{ element_index: 4, role: "Document", label: "TieTest" }, { element_index: 5, role: "Button", label: "OK" }, { element_index: 6, role: "Button", label: "OK" }, { element_index: 7, role: "Text", label: "Press a button" }, { element_index: 8, role: "Link", label: "Help" }, { element_index: 9, role: "Button", label: "Reset" }];
let went = false; // Popper: a click on "Go" adds a "Done" line in the same window
function call(name: string, a: any) {
  log(name, a);
  if (name === "list_apps") return text(JSON.stringify({ apps: APPS }));
  if (name === "list_windows") {
    if (a.pid === 100) return text(JSON.stringify({ windows: [win(tabs === 1 ? 7 : 8, "Notepad", 900, 600)] }));
    if (a.pid === 101) return text(JSON.stringify({ windows: [win(3, "PopupHost", 200, 40), win(4, "Ghost", 0, 0), win(6, "Tip", 80, 20), win(5, "Popper main", 900, 600), win(9, "Side", 300, 300)] }));
    return text(JSON.stringify({ windows: [win(7, "Secret", 800, 600)] }));
  }
  if (name === "get_window_state") {
    if (a.pid === 100 && a.window_id !== (tabs === 1 ? 7 : 8)) return { ...text(`window ${a.window_id} not found`), isError: true };
    // pid 103: the label is `query` x's followed by Bangla, so a test can sweep the cut over every byte of the Bangla word
    if (a.pid === 105 || a.pid === 106) { const els = a.pid === 105 && ++edgeReads > 1 ? [...EDGE_CHROME, ...EDGE_PAGE] : EDGE_CHROME; // pid 106 never gets a page
      return text(JSON.stringify({ pid: a.pid, window_id: a.window_id, app_name: "Edge", window_title: "T", element_count: els.length, elements: els })); }
    if (a.pid === 104) { const els = [{ element_index: 0, role: "Window", label: "Twin" }, { element_index: 1, role: "Button", label: "OK" }, { element_index: 2, role: "Button", label: "OK" }, { element_index: 3, role: "Button", label: "Send" }, { element_index: 4, role: "Button", label: "Add New Tab" }];
      return text(JSON.stringify({ pid: 104, window_id: a.window_id, app_name: "Twin", window_title: "T", element_count: els.length, elements: els })); }
    const els = a.pid === 100 ? notepad() : a.pid === 102 ? LOGIN_WINDOW : a.pid === 103 ? [{ element_index: 0, role: "Window", label: "B" }, { element_index: 1, role: "Button", label: "x".repeat(Number(a.query) || 0) + "তোমার".repeat(300) }]
      : [{ element_index: 0, role: "Window", label: "Popper" }, { element_index: 1, role: "Button", label: "Go" }, ...(went ? [{ element_index: 2, role: "Text", label: "Done" }] : [])];
    return text(JSON.stringify({ pid: a.pid, window_id: a.window_id, app_name: APPS.find(x => x.pid === a.pid)?.name, window_title: "T", element_count: els.length, elements: els }));
  }
  if (name === "click" && a.pid === 101 && a.element_index === 1) went = true;
  if (name === "click" && a.pid === 100 && a.element_index === 1) tabs = 2;
  return text(`ok:${name} ${JSON.stringify(a)}`);
}
const dec = new TextDecoder(); let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += dec.decode(chunk, { stream: true });
  let i: number;
  while ((i = buf.indexOf("\n")) >= 0) {
    const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
    if (m.id === undefined) continue;
    const result = m.method === "initialize" ? { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fake-goose-driver", version: "0" } } : m.method === "tools/call" ? call(m.params.name, m.params.arguments ?? {}) : {};
    console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }));
  }
}
