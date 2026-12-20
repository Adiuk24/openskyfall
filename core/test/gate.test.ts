import { describe, expect, test } from "bun:test";
import { Gate, hardRefusal, isRisky, isSecureField, type ConfirmRequest } from "../src/gate.js";

describe("hard refusals", () => {
  test("Windows security windows and macOS password panes are never touched", () => {
    for (const a of ["consent.exe", "Consent", "User Account Control", "Windows Security", "LogonUI.exe", "CredentialUIBroker.exe", "SecurityAgent", "System Settings", "System Preferences"]) expect(hardRefusal(a)).toMatch(/refused/);
    for (const a of ["Notepad", "Calculator"]) expect(hardRefusal(a)).toBeNull();
    expect(hardRefusal("Notepad", "Untitled")).toBeNull();
    expect(hardRefusal("Notepad", "User Account Control")).toMatch(/refused/); // by window title too
  });
});

describe("secret fields: by role and by label, English and Bangla", () => {
  test("role", () => { expect(isSecureField("PasswordEdit", "x")).toBe(true); expect(isSecureField("AXSecureTextField", "")).toBe(true); });
  test("label on an input", () => {
    for (const l of ["Password", "Enter your PIN", "OTP", "One-time code", "Card number", "CVV", "পাসওয়ার্ড", "ওটিপি", "কার্ড নম্বর", "নিরাপত্তা কোড", "পিন"]) expect(isSecureField("Edit", l)).toBe(true);
    for (const l of ["Search", "Spinner", "Name", "নাম", "Pinterest"]) expect(isSecureField("Edit", l)).toBe(false);
  });
  test("a button labelled Password is not an input", () => expect(isSecureField("Button", "Password")).toBe(false));
});

describe("risky words", () => {
  test("English whole words and Bangla stems", () => {
    for (const l of ["Send", "send message", "Delete all", "Pay now", "Post", "Purchase", "Submit", "Transfer funds", "পাঠান", "মুছে ফেলুন", "পেমেন্ট করুন", "জমা দিন", "কিনুন", "ট্রান্সফার"]) expect(isRisky(l)).toBe(true);
    for (const l of ["Sender name", "Postcode", "Bold", "Open", "Payload", "Save", "সংরক্ষণ"]) expect(isRisky(l)).toBe(false);
  });
});

describe("Gate", () => {
  const act = (tool: string, extra: object = {}) => ({ tool, app: "Notepad", ...extra });
  test("default with no callback: everything but listing is DENIED", async () => {
    const g = new Gate();
    expect(await g.check(act("list_apps"))).toBeNull();
    expect(await g.check(act("get_window_state"))).toMatch(/^Error: denied/);
    expect(await g.check(act("click", { label: "Bold" }))).toMatch(/^Error: denied/);
  });
  test("first use of an app asks once; a no stays a no", async () => {
    const asked: ConfirmRequest[] = [];
    const g = new Gate(r => { asked.push(r); return true; });
    expect(await g.check(act("click", { label: "Bold" }))).toBeNull();
    expect(await g.check(act("click", { label: "Italic" }))).toBeNull();
    expect(asked.map(a => a.kind)).toEqual(["app"]);
    const no = new Gate(() => false);
    expect(await no.check(act("click"))).toMatch(/^Error: denied/);
    expect(await no.check(act("click"))).toMatch(/^Error: denied/);
  });
  test("a callback that throws or answers non-true is a no", async () => {
    expect(await new Gate(() => { throw new Error("x"); }).check(act("click"))).toMatch(/denied/);
    expect(await new Gate((() => "yes") as never).check(act("click"))).toMatch(/denied/);
  });
  test("a risky click asks every time; denial blocks only that click", async () => {
    let risky = 0, answer = false;
    const g = new Gate(r => { if (r.kind === "risky") { risky++; return answer; } return true; });
    expect(await g.check(act("click", { label: "Send" }))).toMatch(/^Error: denied/);
    answer = true;
    expect(await g.check(act("click", { label: "Send" }))).toBeNull();
    expect(await g.check(act("click", { label: "Bold" }))).toBeNull();
    expect(risky).toBe(2);
    expect(await g.check(act("invoke_menu", { path: ["File", "Delete"] }))).toBeNull();
    expect(risky).toBe(3);
  });
  test("typing into a secret field is refused even when the user approves everything", async () => {
    const g = new Gate(() => true);
    for (const tool of ["type_text", "set_value"]) {
      expect(await g.check(act(tool, { role: "PasswordEdit", label: "x" }))).toMatch(/password\/card\/OTP/);
      expect(await g.check(act(tool, { role: "Edit", label: "পাসওয়ার্ড" }))).toMatch(/পাসওয়ার্ড/);
      expect(await g.check(act(tool, { windowHasSecure: true }))).toMatch(/refused/); // no target, window has a password field
      expect(await g.check(act(tool, { role: "Edit", label: "Notes" }))).toBeNull();
    }
  });
  test("a hard-refused app is refused before the callback is even asked", async () => {
    let asked = 0;
    const g = new Gate(() => { asked++; return true; });
    expect(await g.check({ tool: "launch_app", app: "consent.exe" })).toMatch(/^Error: refused/);
    expect(asked).toBe(0);
  });
});
