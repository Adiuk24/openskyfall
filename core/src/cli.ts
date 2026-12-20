// bun src/cli.ts act --app Notepad --steps steps.json     |     bun src/cli.ts list-apps
// Confirmations are asked on the terminal (y/N). Without a terminal everything that needs a yes is denied.
import { createInterface } from "readline/promises";
import { readFileSync } from "fs";
import { runAct } from "./act.js";
import { Computer } from "./computer.js";
import { connectDriver } from "./driver.js";
import { stopGoose } from "./goose.js";

const [cmd, ...rest] = process.argv.slice(2);
const flag = (n: string) => { const i = rest.indexOf(`--${n}`); return i >= 0 ? rest[i + 1] : undefined; };
if (cmd !== "act" && cmd !== "list-apps") { console.error("usage: bun src/cli.ts act --app <name> --steps <steps.json>\n       bun src/cli.ts list-apps"); process.exit(2); }

const confirm = async (req: { summary: string }) => {
  if (!process.stdin.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const a = await rl.question(`${req.summary} [y/N] `); rl.close();
  return /^y(es)?$/i.test(a.trim());
};
const driver = await connectDriver();
const computer = new Computer(driver, confirm);
let code = 0;
try {
  if (cmd === "list-apps") console.log(await computer.call("list_apps", {}));
  else {
    const app = flag("app"), file = flag("steps");
    if (!app || !file) { console.error("act needs --app and --steps"); code = 2; }
    else { const out = await runAct(computer, { app, steps: JSON.parse(readFileSync(file, "utf8")) }); console.log(out); code = out.startsWith("Error:") ? 1 : 0; }
  }
} finally { stopGoose(); await driver.close(); }
process.exit(code);
