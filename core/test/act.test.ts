// act + Computer against a fake Cua driver (test/fake-driver.ts). No model, no keys, no network.
// "both paths": once with the Goose helper off (TypeScript only) and, when native/cu-goose/build exists, once with it on.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { coldPage, lineDiff, normText, pickWindow, runAct, tsResolve } from "../src/act.js";
import { Computer } from "../src/computer.js";
import { connectDriver } from "../src/driver.js";
import { gooseBin, gooseCompactOrDiff, gooseResolve, resetGooseHealth, stopGoose } from "../src/goose.js";
import { SECURE_REFUSAL } from "../src/gate.js";
import { callTool } from "../src/mcp-server.js";

const dir = mkdtempSync(join(tmpdir(), "cu-test-"));
const logFile = join(dir, "driver.log");
const BUILT = gooseBin({}, process.platform);
const withGoose = test.if(!!BUILT);
const log = () => (existsSync(logFile) ? readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l) as { name: string; a: Record<string, any> }) : []);
const reached = (n: string) => log().filter(c => c.name === n);
const open: { close(): Promise<void> }[] = [];
afterAll(async () => { for (const d of open) await d.close(); stopGoose(); });

async function mk(confirm: (r: any) => boolean = () => true) {
  writeFileSync(logFile, "");
  const driver = await connectDriver({ command: process.execPath, args: [join(import.meta.dir, "fake-driver.ts")], env: { FAKE_DRIVER_LOG: logFile } });
  open.push(driver);
  return new Computer(driver, confirm);
}
const act = async (app: string, steps: Record<string, unknown>[], confirm?: (r: any) => boolean) => runAct(await mk(confirm), { app, steps });
async function bothPaths(fn: (run: (app: string, steps: Record<string, unknown>[]) => Promise<string>) => Promise<void>) {
  for (const helper of ["", BUILT].filter((h, i) => i === 0 || h) as string[]) {
    process.env.CU_GOOSE_BIN = helper; resetGooseHealth();
    await fn((app, steps) => act(app, steps));
  }
  delete process.env.CU_GOOSE_BIN;
}

describe("act goes through the gate", () => {
  test("a risky click is asked about; a denial reaches no driver click and skips the rest", async () => {
    const asked: string[] = [];
    const r = await act("Twin", [{ do: "click", target: "Send" }, { do: "click", target: "Add New Tab" }], q => { asked.push(q.kind); return q.kind === "app"; });
    expect(asked).toEqual(["app", "risky"]);
    expect(r).toMatch(/^Error: act Twin .*failed at step 1\/2/s);
    expect(r).toMatch(/#2 click: Not executed/);
    expect(reached("click")).toEqual([]);
  });
  test("an approved risky click goes through exactly once", async () => {
    const r = await act("Twin", [{ do: "click", target: "Send" }]);
    expect(r).toMatch(/1\/1 steps ok/);
    expect(reached("click").length).toBe(1);
  });
  test("no callback: nothing is read or clicked", async () => {
    const c = await mk(); const none = new Computer(c.driver);
    expect(await runAct(none, { app: "Notepad", steps: [{ do: "click", target: "New tab" }] })).toMatch(/^Error: denied/);
    expect(reached("get_window_state")).toEqual([]);
  });
  test("typing into a password field is refused, whatever the user approved; nothing reaches the driver", async () => {
    for (const steps of [[{ do: "type", target: "Dummy secret", text: "hunter2" }], [{ do: "type", text: "hunter2" }], [{ do: "set", target: "Dummy secret", value: "x" }]]) {
      const r = await act("Secret", steps);
      expect(r).toMatch(/^Error:/);
      expect(r).toContain("পাসওয়ার্ড");
      expect(reached("type_text").length + reached("set_value").length).toBe(0);
    }
    expect(SECURE_REFUSAL).toContain("password");
  });
  test("a blocked app is refused by name: no launch, no read", async () => {
    for (const app of ["System Settings", "SecurityAgent", "consent.exe"]) {
      expect(await act(app, [{ do: "click", target: "x" }])).toMatch(/^Error:.*refused/s);
      expect(reached("launch_app")).toEqual([]);
      expect(reached("get_window_state")).toEqual([]);
    }
  });
  test("an unknown step and a missing app are plain errors", async () => {
    expect(await act("Notepad", [{ do: "explode" }])).toMatch(/^Error:.*unknown act step/s);
    expect(await act("", [{ do: "wait" }])).toMatch(/^Error: app is required/);
  });
});

describe("act reads the window again when a step changed it", () => {
  test("new tab then type: the type goes to the NEW Edit index in the NEW window", async () => {
    await bothPaths(async run => {
      const r = await run("Notepad", [{ do: "click", target: "New tab" }, { do: "type", target: "Text editor", text: "hi" }]);
      expect(r).toMatch(/2\/2 steps ok/);
      const typed = reached("type_text");
      expect(typed.length).toBe(1);
      expect(typed[0].a).toMatchObject({ element_index: 3, window_id: 8, text: "hi" });
    });
  });
  test("a click that adds one line returns a diff against the state before step 1", async () => {
    await bothPaths(async run => {
      const r = await run("Popper", [{ do: "click", target: "Go" }]);
      expect(r).toMatch(/1\/1 steps ok/);
      expect(r).toContain('+ [2] Text "Done"');
      expect(r).not.toMatch(/^\[1\] Button/m);
    });
  });
  test("nothing changed: the full window text comes back", async () => {
    await bothPaths(async run => expect(await run("Notepad", [{ do: "type", target: "Text editor", text: "x" }])).toContain('[2] Edit "Text editor"'));
  });
  test("the main window is picked, not a popup host, tooltip or zero-size window", async () => {
    await bothPaths(async run => {
      await run("Popper", [{ do: "click", target: "Go" }]);
      for (const w of reached("get_window_state").map(c => c.a.window_id)) expect(w).toBe(5);
    });
  });
  test("pickWindow", () => {
    expect(pickWindow('window_id=3 "PopupHost" 200x40, window_id=4 "Ghost" 0x0\nwindow_id=5 "Main" 900x600\nwindow_id=6 "Tip" 80x20')).toBe(5);
  });
});

describe("a target that is not there is an error, never the nearest word", () => {
  test("'Close Tab' with only 'Add New Tab': error, nothing clicked", async () => {
    await bothPaths(async run => {
      expect(await run("Twin", [{ do: "click", target: "Close Tab" }])).toMatch(/^Error:.*Close Tab.*not found/s);
      expect(reached("click")).toEqual([]);
    });
  });
  test("a tie lists the candidates and clicks nothing; 'Send ' is exact", async () => {
    await bothPaths(async run => {
      const r = await run("Twin", [{ do: "click", target: "OK" }]);
      expect(r).toMatch(/^Error:/); expect(r).toContain('[1] Button "OK"'); expect(r).toContain('[2] Button "OK"');
      expect(reached("click")).toEqual([]);
      expect(await run("Twin", [{ do: "click", target: "Send " }])).toMatch(/1\/1 steps ok/);
      expect(reached("click")[0].a.element_index).toBe(3);
    });
  });
});

describe("a browser page that is still loading", () => {
  test("first read has only the chrome: act re-reads, then reports the tie on the page buttons", async () => {
    await bothPaths(async run => {
      const r = await run("Microsoft Edge", [{ do: "click", target: "OK" }]);
      expect(r).toMatch(/^Error:/); expect(r).toContain('[5] Button "OK"'); expect(r).toContain('[6] Button "OK"');
      expect(r).not.toMatch(/matches several[^\n]*TabItem/);
      expect(reached("click")).toEqual([]);
    });
  });
  test("a page that never appears: names found only in the tab title or address bar are NOT FOUND", async () => {
    await bothPaths(async run => {
      for (const target of ["Memory usage", "ok1", "TieTest", "search bar"]) expect(await run("Chrome Cold", [{ do: "click", target }])).toMatch(/^Error:.*not found/s);
      expect(reached("click")).toEqual([]);
    });
  });
  test("coldPage", () => {
    expect(coldPage('[0] Window "w"\n[1] TabItem "t"')).toBe(true);
    expect(coldPage('[1] Document "d"\n[2] Button "a"\n[3] Button "b"\n[4] Button "c"\n[5] Link "l"\n[6] Edit "e"')).toBe(false);
  });
});

describe("MCP tools", () => {
  test("window_state diff:true: first read is full, the second only what changed (no helper)", async () => {
    process.env.CU_GOOSE_BIN = ""; resetGooseHealth();
    const c = await mk();
    const first = await callTool(c, "window_state", { pid: 101, window_id: 5, diff: true });
    expect(first).toContain('[1] Button "Go"');
    expect(await callTool(c, "act", { app: "Popper", steps: [{ do: "click", target: "Go" }] })).toContain("1/1 steps ok");
    expect(await callTool(c, "window_state", { pid: 101, window_id: 5, diff: true })).toContain('+ [2] Text "Done"');
    expect(await callTool(c, "list_apps", {})).toContain("Notepad pid=100");
    expect(await callTool(c, "nope", {})).toMatch(/^Error: unknown tool/);
    delete process.env.CU_GOOSE_BIN;
  });
  test("window_state of a blocked window is refused", async () => {
    const c = await mk(() => true);
    expect(await callTool(c, "window_state", { pid: 100, window_id: 99 })).toMatch(/^Error/);
  });
});

describe("pure helpers", () => {
  test("tsResolve matches by text and role", () => {
    const t = `window 7\n[3] Button "Send"\n[4] Button (Row) "Bold"\n[5] TextArea "body" value="x"`;
    expect(tsResolve(t, "bold").element_index).toBe(4);
    expect(tsResolve(t, "", "textarea").element_index).toBe(5);
    expect(tsResolve(t, "nope").ok).toBe(false);
  });
  const win = `window 7 of X\n[0] Window "Notepad"\n[1] Button "Add New Tab"\n[2] Button "Send"\n[3] Button "Send me"\n[4] Edit "ব্যবহারকারী নাম লিখুন"`;
  test("phrases, words in any order, case and punctuation", () => {
    for (const t of ["send", "Send ", " SEND! "]) expect(tsResolve(win, t).element_index).toBe(2);
    expect(tsResolve(win, "new tab").element_index).toBe(1);
    expect(tsResolve(win, "tab new").element_index).toBe(1);
    expect(tsResolve(win, "লিখুন নাম").element_index).toBe(4);
    expect(tsResolve(win, "ঠিকানা নাম").ok).toBe(false);
    expect(normText("  Send!! ")).toBe("send");
  });
  test("a two-way tie lists the candidates", () => {
    const r = tsResolve(`[1] Button "OK"\n[2] Button "OK"\n[3] Button "Cancel"`, "ok");
    expect(r.error).toBe("ambiguous"); expect(r.candidates?.map(c => c.element_index)).toEqual([1, 2]);
  });
  const only = (l: string) => `[1] Button "${l}"`;
  test("word boundaries: OK is not ok1=0, Bookmark or OKAY; Bangla whole words", () => {
    for (const l of ["OK", "Ok!", "Press OK now"]) expect(tsResolve(only(l), "OK").element_index).toBe(1);
    for (const l of ["ok1=0", "Bookmark", "OKAY"]) expect(tsResolve(only(l), "OK").ok).toBe(false);
    expect(tsResolve(only("নামকরণ"), "নাম").ok).toBe(false);
    expect(tsResolve(only("তোমার"), "তোম").ok).toBe(false);
    expect(tsResolve(only("তোমার"), "তোমার").element_index).toBe(1);
    expect(tsResolve(`[1] Button "Press OK now"\n[2] Button "OK"`, "ok").element_index).toBe(2);
  });
  test("for type/set an input beats a label with the same text", () => {
    const t = `[1] Text "Name"\n[2] Edit "Name"`;
    expect(tsResolve(t, "name", "", true).element_index).toBe(2);
    expect(tsResolve(t, "name").ok).toBe(true);
  });
  const line = (n: number, rest: string) => `[${n}] ${rest}`, head = "window 7 of X";
  const before = [head, line(0, 'Window "W"'), line(1, 'Button "A"'), line(2, 'Button "B"'), line(3, 'Edit "Body" value="hi"')].join("\n");
  test("lineDiff compares by identity, not number", () => {
    const after = [head, line(0, 'Window "W"'), line(1, 'TabItem "New"'), line(2, 'Button "A"'), line(3, 'Button "B"'), line(4, 'Edit "Body" value="hi there"')].join("\n");
    const d = lineDiff(before, after)!;
    expect(d).toContain('+ [1] TabItem "New"'); expect(d).toContain('~ [4] Edit "Body" value="hi there"'); expect(d).not.toContain('Button "A"');
    expect(d.split("\n").filter(l => /^[+~-] /.test(l)).length).toBe(2);
    expect(lineDiff(before, [head, line(0, 'Window "W"'), line(5, 'Button "A"'), line(6, 'Button "B"'), line(7, 'Edit "Body" value="hi"')].join("\n"))).toMatch(/^no visible change[\s\S]*changed number/);
    expect(lineDiff(before, before)).toBeNull();
    expect(lineDiff(before, before.replace(/\n\[2\].*/, ""))).toContain('- [2] Button "B"');
  });
});

describe("Goose helper (only when built)", () => {
  const S = (els: Record<string, unknown>[]) => ({ pid: 1, window_id: 2, app_name: "Notes", window_title: "Doc", element_count: els.length, elements: els.map((e, i) => ({ element_index: i, enabled: true, ...e })) });
  withGoose("compact, diff, resolve", async () => {
    resetGooseHealth();
    const a = S([{ role: "Button", label: "Send" }, { role: "Edit", label: "Body", value: "x" }]);
    const full = await gooseCompactOrDiff("compact", a, { key: "1:2", bin: BUILT });
    expect(full?.text).toContain('[0] Button "Send"');
    const d = await gooseCompactOrDiff("diff", S([{ role: "Button", label: "Send" }, { role: "Edit", label: "Body", value: "xy" }]), { key: "1:2", bin: BUILT });
    expect(d?.is_diff).toBe(true);
    expect((await gooseResolve("1:2", "body", "", true, BUILT))?.element_index).toBe(1);
    expect((await gooseResolve("1:2", "OKAY", "", false, BUILT))?.ok).toBe(false);
  });
  test("a missing or empty helper path is null, not a crash", async () => {
    expect(gooseBin({ CU_GOOSE_BIN: "" })).toBeNull();
    expect(gooseBin({ CU_GOOSE_BIN: "/nonexistent/cu-goose" })).toBeNull();
    expect(await gooseCompactOrDiff("compact", {}, { bin: null })).toBeNull();
  });
});
