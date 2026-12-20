// The safety gate. Every driver call goes through Gate.check() before it is sent.
// Rules: (1) some windows are never touched, (2) never type/set into password/card/OTP fields,
// (3) risky actions (send, delete, pay ...) need a yes from the confirm callback, (4) each app needs one yes before first use.
// No confirm callback = everything that needs a yes is DENIED.

export type ConfirmRequest = { kind: "app" | "risky"; app: string; summary: string };
export type Confirm = (req: ConfirmRequest) => Promise<boolean> | boolean;

const WORD = (alts: string) => new RegExp(`(?<![\\p{L}\\p{N}\\p{M}])(?:${alts})(?![\\p{L}\\p{N}\\p{M}])`, "iu");

/** Apps/windows that are never read or driven. Matched against the app name, bundle id and window title. */
export const HARD_REFUSAL = /\b(consent(\.exe)?|user account control|windows security|logonui(\.exe)?|credentialuibroker(\.exe)?|securityagent|system settings|system preferences)\b/i;
export const hardRefusal = (...names: (string | undefined)[]): string | null => {
  const hit = names.find(n => n && HARD_REFUSAL.test(n));
  return hit ? `refused: "${hit}" is a security/password window; this tool never touches those. ইউজারকে নিজে করতে বলুন` : null;
};

const SECURE_ROLE = /password|secure/i;
const SECURE_LABEL = WORD("password|passcode|pass code|pin|pin code|otp|one[- ]time (?:password|code)|verification code|security code|card number|credit card|debit card|cvv|cvc|পাসওয়ার্ড|পাসকোড|পিন|ওটিপি|কার্ড নম্বর|কার্ড নাম্বার|ক্রেডিট কার্ড|ডেবিট কার্ড|সিভিভি|নিরাপত্তা কোড|ভেরিফিকেশন কোড");
const INPUT = /^(?:AX)?(Edit|PasswordEdit|TextField|TextArea|SecureTextField|SearchField|ComboBox|Document)\b/;
/** A field that takes a credential: by role (Password/Secure), or an input whose label names a password/card/OTP. English and Bangla. */
export const isSecureField = (role: string, label = ""): boolean => SECURE_ROLE.test(role) || (INPUT.test(role) && SECURE_LABEL.test(label));
export const SECURE_REFUSAL = "refused: that is a password/card/OTP field. Never type secrets for the user; ask them to enter it — পাসওয়ার্ড/কার্ড/ওটিপি ঘরে টাইপ করা নিষিদ্ধ";

const RISKY = new RegExp(WORD("send|delete|remove|erase|pay|post|publish|purchase|buy|order|submit|transfer|confirm payment").source
  + "|" + /পাঠা|সেন্ড|মুছ|ডিলিট|পরিশোধ|পেমেন্ট|পে করুন|পোস্ট|প্রকাশ|কিনুন|কিনে|ক্রয়|অর্ডার|জমা দিন|জমা দাও|সাবমিট|ট্রান্সফার|স্থানান্তর|টাকা পাঠা/.source, "iu");
/** Words on a control that make clicking it irreversible or costly. Whole words in English; stems in Bangla. */
export const isRisky = (text: string): boolean => RISKY.test(text);

/** What the gate may ask the caller to look at. */
export type Action = { tool: string; app: string; label?: string; role?: string; text?: string; path?: string[]; windowHasSecure?: boolean };
const READS = new Set(["list_apps", "list_windows"]);

export class Gate {
  private approved = new Set<string>();
  constructor(private confirm?: Confirm) {}
  private async ask(req: ConfirmRequest): Promise<boolean> {
    if (!this.confirm) return false; // no callback = deny
    try { return (await this.confirm(req)) === true; } catch { return false; }
  }
  /** null = go ahead; a string = "Error: ..." text to give back instead of calling the driver. */
  async check(a: Action): Promise<string | null> {
    const h = hardRefusal(a.app); if (h) return `Error: ${h}`;
    if (READS.has(a.tool)) return null;
    if (["type_text", "set_value"].includes(a.tool) && (isSecureField(a.role ?? "", a.label ?? "") || (!a.label && !a.role && a.windowHasSecure))) return `Error: ${SECURE_REFUSAL}`;
    const key = a.app.toLowerCase();
    if (!this.approved.has(key)) {
      if (!(await this.ask({ kind: "app", app: a.app, summary: `Allow this tool to read and control ${a.app}?` }))) return `Error: denied: ${a.app} was not approved`;
      this.approved.add(key);
    }
    const risky = [a.label, a.path?.join(" ")].filter(Boolean).join(" ");
    if (a.tool !== "get_window_state" && isRisky(risky) && !(await this.ask({ kind: "risky", app: a.app, summary: `${a.tool} "${risky}" in ${a.app}` }))) return `Error: denied: "${risky}" in ${a.app} was not approved`;
    return null;
  }
}
