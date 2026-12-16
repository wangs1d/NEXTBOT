const fs = require("fs");
const vm = require("vm");
for (const f of process.argv.slice(1)) {
  const html = fs.readFileSync(f, "utf8");
  const re = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
  let m, i = 0, bad = 0;
  while ((m = re.exec(html))) {
    i++;
    try { new vm.Script(m[1], { filename: f + "#" + i }); }
    catch (e) { bad++; console.log("ERROR", f, "block", i, e.message); }
  }
  console.log(f, "blocks=" + i, bad ? "FAIL" : "OK");
}
